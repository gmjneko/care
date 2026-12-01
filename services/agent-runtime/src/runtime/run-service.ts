import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { ExtensionFactory } from '@mariozechner/pi-coding-agent'
import type {
    InteractionMode,
    InteractionResponse,
    ModelEndpointInput,
    ParsedStartRunRequest,
    RunSnapshot,
    RuntimeEvent,
    RuntimeMode,
    SessionSummary,
    ThinkingLevel
} from '@care/protocol'
import { InvalidInputError, NotFoundError, StateConflictError } from '../errors.ts'
import { classifyFailure, PiEventNormalizer } from '../pi/event-bridge.ts'
import { redactSensitiveText } from '../redaction.ts'
import { loadLocalSettings, resolveProfileEndpoint } from '../settings.ts'
import type { PiSessionHistoryStore, RuntimeStore } from '../storage/types.ts'
import { RunRegistry, toRunSnapshot, type ActiveRunRecord } from './run-registry.ts'
import { HotSessionPool, type CachedHotSession } from './session-pool.ts'

export interface RunServiceOptions {
    mode: RuntimeMode
    careHome?: string
    allowedExtensionRoots?: readonly string[]
    store: RuntimeStore
    historyStore: PiSessionHistoryStore
    builtinExtensionFactories?: readonly ExtensionFactory[]
    hotSessionTtlMs?: number
    maxFinishedRuns?: number
}

function buildTitle(prompt: string): string {
    const singleLine = prompt.replace(/\s+/g, ' ').trim()
    if (singleLine.length <= 64) return singleLine
    return `${singleLine.slice(0, 61)}...`
}

function resolveCanonicalPath(rawPath: string): string {
    const abs = resolve(rawPath)
    if (existsSync(abs)) {
        try {
            return realpathSync(abs)
        } catch {
            return abs
        }
    }
    return abs
}

function isWithinAllowedRoots(targetPath: string, allowedRoots: readonly string[]): boolean {
    const canonicalTarget = resolveCanonicalPath(targetPath)
    for (const root of allowedRoots) {
        const canonicalRoot = resolveCanonicalPath(root)
        const rel = relative(canonicalRoot, canonicalTarget)
        if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
            return true
        }
    }
    return false
}

function stripHistoryRef(rec: { history_ref: string | null } & SessionSummary): SessionSummary {
    return {
        session_id: rec.session_id,
        workspace_dir: rec.workspace_dir,
        title: rec.title,
        status: rec.status,
        active_run_id: rec.active_run_id,
        last_run_id: rec.last_run_id,
        created_at: rec.created_at,
        updated_at: rec.updated_at
    }
}

/**
 * Application coordinator for sessions and runs: enforces per-session concurrency locks,
 * resolves local/cloud config & security policies, and orchestrates `HotSessionPool`,
 * `RunRegistry`, and `RuntimeStore`.
 */
export class RunService {
    private readonly mode: RuntimeMode
    private readonly careHome?: string
    private readonly allowedExtensionRoots: readonly string[]
    private readonly store: RuntimeStore
    private readonly historyStore: PiSessionHistoryStore
    private readonly sessionPool: HotSessionPool
    private readonly runRegistry: RunRegistry

    private readonly activeRunBySession = new Map<string, string>()
    private readonly startingRunIds = new Set<string>()

    constructor(options: RunServiceOptions) {
        this.mode = options.mode
        this.careHome = options.careHome
        this.allowedExtensionRoots = (options.allowedExtensionRoots ?? []).map((r) => resolve(r))
        this.store = options.store
        this.historyStore = options.historyStore

        this.sessionPool = new HotSessionPool({
            careHome: options.careHome,
            historyStore: options.historyStore,
            builtinExtensionFactories: options.builtinExtensionFactories,
            idleTtlMs: options.hotSessionTtlMs
        })
        this.runRegistry = new RunRegistry({
            maxFinishedRuns: options.maxFinishedRuns,
            onPersistEvent: (event) => this.store.appendEvent(event)
        })

        this.store.reconcileInterruptedSessions()
    }

    public listSessions(options?: {
        workspaceDir?: string | null
        limit?: number
    }): SessionSummary[] {
        return this.store.listSessions(options).map(stripHistoryRef)
    }

    public getSession(sessionId: string): SessionSummary {
        const rec = this.store.getSession(sessionId)
        if (!rec) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return stripHistoryRef(rec)
    }

    public getSessionEvents(sessionId: string): RuntimeEvent[] {
        const rec = this.store.getSession(sessionId)
        if (!rec) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return this.store.listSessionEvents(sessionId)
    }

    public async deleteSession(sessionId: string): Promise<void> {
        if (this.activeRunBySession.has(sessionId)) {
            throw new StateConflictError(
                `Cannot delete session '${sessionId}' while a run is active`
            )
        }
        const existing = this.store.getSession(sessionId)
        if (!existing) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        this.sessionPool.evict(sessionId)
        this.store.deleteSession(sessionId)
        if (this.historyStore.delete) {
            await this.historyStore.delete({ sessionId, historyRef: existing.history_ref })
        }
    }

    public listRuns(): RunSnapshot[] {
        return this.runRegistry.listSnapshots()
    }

    public getRun(runId: string): RunSnapshot {
        return this.runRegistry.getSnapshot(runId)
    }

    public subscribe(
        runId: string,
        afterSeq = 0,
        signal?: AbortSignal
    ): AsyncIterable<RuntimeEvent> {
        return this.runRegistry.subscribe(runId, afterSeq, signal)
    }

    public async start(req: ParsedStartRunRequest): Promise<RunSnapshot> {
        const sessionId = req.session_id ?? `sess-${randomUUID().slice(0, 12)}`
        const runId = req.run_id ?? `run-${randomUUID().slice(0, 12)}`

        if (this.runRegistry.has(runId) || this.startingRunIds.has(runId)) {
            throw new StateConflictError(`Run '${runId}' already exists`)
        }
        if (this.activeRunBySession.has(sessionId)) {
            throw new StateConflictError(`Session '${sessionId}' already has an active run`)
        }

        // Synchronously reserve both session and run slots before any await to prevent TOCTOU races.
        this.activeRunBySession.set(sessionId, runId)
        this.startingRunIds.add(runId)

        let cached: CachedHotSession
        let existingSession: ReturnType<RuntimeStore['getSession']>
        try {
            const { endpoint, thinkingLevel, skills, extensions } = this.resolveRunConfig(req)

            existingSession = this.store.getSession(sessionId)
            if (existingSession && existingSession.workspace_dir !== req.workspace_dir) {
                throw new InvalidInputError(
                    `Session '${sessionId}' is bound to workspace '${existingSession.workspace_dir}' and cannot switch to '${req.workspace_dir}'`
                )
            }

            cached = await this.sessionPool.acquire({
                sessionId,
                workspaceDir: req.workspace_dir,
                existingHistoryRef: existingSession?.history_ref ?? null,
                endpoint,
                thinkingLevel,
                toolPolicy: req.tool_policy,
                runFlags: { approvalEnabled: req.approval_enabled },
                skills,
                extensions
            })
        } catch (err) {
            this.activeRunBySession.delete(sessionId)
            this.startingRunIds.delete(runId)
            throw err
        }

        const now = new Date().toISOString()
        this.store.upsertSession({
            session_id: sessionId,
            workspace_dir: req.workspace_dir,
            title: existingSession?.title ?? buildTitle(req.prompt),
            status: 'running',
            active_run_id: runId,
            last_run_id: runId,
            history_ref: cached.managed.historyRef,
            created_at: existingSession?.created_at ?? now,
            updated_at: now
        })

        const entry = this.runRegistry.create(runId, sessionId, cached.managed)
        this.startingRunIds.delete(runId)

        this.runRegistry.emit(entry, { type: 'run.started', prompt: req.prompt })

        entry.taskPromise = this.runInBackground(entry, cached, req.prompt, req.interaction_mode)
        return toRunSnapshot(entry)
    }

    public async steer(runId: string, message: string): Promise<void> {
        const entry = this.runRegistry.requireActive(runId)
        await entry.managed!.session.steer(message)
    }

    public async followUp(runId: string, message: string): Promise<void> {
        const entry = this.runRegistry.requireActive(runId)
        await entry.managed!.session.followUp(message)
    }

    public async abort(runId: string): Promise<void> {
        const entry = this.runRegistry.requireActive(runId)
        entry.abortedByUser = true
        entry.managed!.uiBridge.cancelAll('Run aborted by user')
        entry.managed!.session.clearQueue()
        await entry.managed!.session.abort()
    }

    public respondInteraction(runId: string, response: InteractionResponse): void {
        const entry = this.runRegistry.requireActive(runId)
        entry.managed!.uiBridge.respond(response)
    }

    public async shutdown(): Promise<void> {
        const activeEntries = this.runRegistry.listActive()
        await Promise.allSettled(
            activeEntries.map(async (entry) => {
                try {
                    await this.abort(entry.runId)
                } catch {
                    // Ignore abort errors during shutdown
                }
                if (entry.taskPromise) {
                    await entry.taskPromise
                }
            })
        )

        this.sessionPool.disposeAll()
        this.store.close()
    }

    private resolveRunConfig(req: ParsedStartRunRequest): {
        endpoint: ModelEndpointInput | null
        thinkingLevel: ThinkingLevel | null
        skills: string[]
        extensions: string[]
    } {
        if (this.mode === 'cloud') {
            if (req.profile) {
                throw new InvalidInputError('Named local profiles are not available in cloud mode')
            }
            const requestedExtensions = [...(req.extensions ?? [])]
            if (requestedExtensions.length > 0) {
                if (this.allowedExtensionRoots.length === 0) {
                    throw new InvalidInputError('Custom extension paths are disabled in cloud mode')
                }
                for (const extPath of requestedExtensions) {
                    if (!isWithinAllowedRoots(extPath, this.allowedExtensionRoots)) {
                        throw new InvalidInputError(
                            `Extension path '${extPath}' is outside allowed cloud extension roots`
                        )
                    }
                }
            }
            return {
                endpoint: req.endpoint ?? null,
                thinkingLevel: req.thinking_level ?? null,
                skills: [...(req.skills ?? [])],
                extensions: requestedExtensions
            }
        }

        const settings = loadLocalSettings(this.careHome)
        let endpoint = req.endpoint ?? null
        let thinkingLevel = req.thinking_level ?? null

        if (!endpoint) {
            const resolved = resolveProfileEndpoint(settings, req.profile)
            endpoint = resolved.endpoint
            thinkingLevel = thinkingLevel ?? resolved.thinkingLevel
        }

        return {
            endpoint,
            thinkingLevel,
            skills: req.skills !== undefined ? [...req.skills] : [...settings.skills],
            extensions:
                req.extensions !== undefined ? [...req.extensions] : [...settings.extensions]
        }
    }

    private async runInBackground(
        entry: ActiveRunRecord,
        cached: CachedHotSession,
        prompt: string,
        interactionMode: InteractionMode
    ): Promise<void> {
        const managed = cached.managed
        const normalizer = new PiEventNormalizer()

        managed.uiBridge.attachRun(interactionMode, {
            onEmit: (payload) => {
                this.runRegistry.emit(entry, payload)
            },
            onWaitingChange: (waiting) => {
                if (!entry.finished) {
                    this.store.updateSessionStatus(entry.sessionId, {
                        status: waiting ? 'waiting_interaction' : 'running',
                        active_run_id: entry.runId
                    })
                }
            }
        })

        managed.setExtensionErrorHandler((msg) => {
            normalizer.recordExternalError(msg, 'extension_error')
        })

        const unsubscribe = managed.session.subscribe((ev) => {
            for (const payload of normalizer.process(ev)) {
                this.runRegistry.emit(entry, payload)
            }
        })

        try {
            await managed.session.prompt(prompt)

            const finalStatus: 'completed' | 'aborted' | 'failed' =
                entry.abortedByUser || normalizer.wasAborted
                    ? 'aborted'
                    : normalizer.failure
                      ? 'failed'
                      : 'completed'

            entry.status = finalStatus
            entry.error = normalizer.failure?.message ?? null

            this.runRegistry.emit(entry, {
                type: 'run.completed',
                status: finalStatus,
                final_text: normalizer.finalText,
                usage: normalizer.usage,
                failure: normalizer.failure
            })

            this.store.updateSessionStatus(entry.sessionId, {
                status: finalStatus === 'completed' ? 'idle' : finalStatus,
                active_run_id: null,
                last_run_id: entry.runId,
                history_ref: managed.session.sessionFile ?? managed.historyRef
            })
        } catch (err) {
            const rawMessage = err instanceof Error ? err.message : String(err)
            if (entry.abortedByUser) {
                entry.status = 'aborted'
                this.runRegistry.emit(entry, {
                    type: 'run.completed',
                    status: 'aborted',
                    final_text: normalizer.finalText,
                    usage: normalizer.usage,
                    failure: null
                })
                this.store.updateSessionStatus(entry.sessionId, {
                    status: 'aborted',
                    active_run_id: null,
                    last_run_id: entry.runId
                })
            } else {
                const failure = classifyFailure(rawMessage)
                entry.status = 'failed'
                entry.error = failure.message
                this.runRegistry.emit(entry, {
                    type: 'run.completed',
                    status: 'failed',
                    final_text: normalizer.finalText,
                    usage: normalizer.usage,
                    failure
                })
                this.store.updateSessionStatus(entry.sessionId, {
                    status: 'failed',
                    active_run_id: null,
                    last_run_id: entry.runId
                })
            }
        } finally {
            unsubscribe()
            managed.setExtensionErrorHandler(null)
            managed.uiBridge.detachRun()
            if (this.historyStore.flush) {
                try {
                    await this.historyStore.flush({
                        sessionId: entry.sessionId,
                        historyRef: managed.session.sessionFile ?? managed.historyRef,
                        sessionManager: cached.sessionManager
                    })
                } catch (flushErr) {
                    const msg = redactSensitiveText(
                        flushErr instanceof Error ? flushErr.message : String(flushErr)
                    )
                    this.runRegistry.emit(entry, {
                        type: 'runtime.error',
                        code: 'internal_error',
                        message: `Failed to flush session history: ${msg}`
                    })
                }
            }

            this.activeRunBySession.delete(entry.sessionId)
            this.runRegistry.markFinished(entry)
            this.sessionPool.scheduleEviction(entry.sessionId, () =>
                this.activeRunBySession.has(entry.sessionId)
            )
        }
    }
}
