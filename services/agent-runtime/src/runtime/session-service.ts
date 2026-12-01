import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { ExtensionFactory } from '@mariozechner/pi-coding-agent'
import type {
    InteractionMode,
    InteractionResponse,
    ModelEndpointInput,
    ParsedPromptSessionRequest,
    PromptAcceptedResponse,
    RuntimeEvent,
    RuntimeMode,
    SessionStatus,
    SessionSummary,
    ThinkingLevel
} from '@care/protocol'
import { InvalidInputError, NotFoundError, StateConflictError } from '../errors.ts'
import { classifyFailure, PiEventNormalizer } from '../pi/event-bridge.ts'
import type { ManagedPiSession } from '../pi/session-factory.ts'
import { redactSensitiveText } from '../redaction.ts'
import { loadLocalSettings, resolveProfileEndpoint } from '../settings.ts'
import type { PiSessionHistoryStore, RuntimeStore, SessionRecord } from '../storage/types.ts'
import { HotSessionPool } from './session-pool.ts'
import { SessionStreamHub } from './session-stream.ts'

export interface SessionServiceOptions {
    mode: RuntimeMode
    careHome?: string
    allowedExtensionRoots?: readonly string[]
    store: RuntimeStore
    historyStore: PiSessionHistoryStore
    builtinExtensionFactories?: readonly ExtensionFactory[]
    sessionIdleTtlMs?: number
    maxHotSessions?: number
}

interface ResolvedTurnConfig {
    endpoint: ModelEndpointInput | null
    thinkingLevel: ThinkingLevel | null
    skills: string[]
    extensions: string[]
}

function deriveTitle(prompt: string): string {
    const cleaned = prompt.replace(/\s+/g, ' ').trim()
    return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned
}

function nowIso(): string {
    return new Date().toISOString()
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
    let resolvedTarget: string
    let resolvedRoot: string
    try {
        resolvedTarget = realpathSync(targetPath)
        resolvedRoot = realpathSync(rootPath)
    } catch {
        return false
    }
    const rel = relative(resolvedRoot, resolvedTarget)
    return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))
}

function toSessionSummary(record: SessionRecord): SessionSummary {
    return {
        session_id: record.session_id,
        workspace_dir: record.workspace_dir,
        title: record.title,
        status: record.status,
        last_seq: record.last_seq,
        created_at: record.created_at,
        updated_at: record.updated_at
    }
}

/**
 * Top-level runtime service managing durable sessions, active turn execution,
 * hot `pi-sdk` session caching, HITL interactions, and SSE event streaming.
 */
export class SessionService {
    private readonly mode: RuntimeMode
    private readonly careHome?: string
    private readonly allowedExtensionRoots: readonly string[]
    private readonly store: RuntimeStore
    private readonly historyStore: PiSessionHistoryStore
    private readonly streamHub: SessionStreamHub
    private readonly sessionPool: HotSessionPool
    private readonly startingSessions = new Map<string, Promise<void>>()
    private readonly deletingSessions = new Map<string, Promise<void>>()
    private shuttingDown = false

    constructor(options: SessionServiceOptions) {
        this.mode = options.mode
        this.careHome = options.careHome
        this.allowedExtensionRoots = options.allowedExtensionRoots ?? []
        this.store = options.store
        this.historyStore = options.historyStore
        this.streamHub = new SessionStreamHub({
            onPersistEvent: (ev) => this.store.appendEvent(ev)
        })
        this.sessionPool = new HotSessionPool({
            careHome: options.careHome,
            historyStore: options.historyStore,
            builtinExtensionFactories: options.builtinExtensionFactories,
            idleTtlMs: options.sessionIdleTtlMs,
            maxSize: options.maxHotSessions,
            isSessionBusy: (id) => this.isSessionBusy(id)
        })

        this.store.reconcileInterruptedSessions()
    }

    public list(options?: { workspaceDir?: string | null; limit?: number }): SessionSummary[] {
        return this.store.listSessions(options).map(toSessionSummary)
    }

    public get(sessionId: string): SessionSummary {
        const record = this.store.getSession(sessionId)
        if (!record) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return toSessionSummary(record)
    }

    public getEvents(sessionId: string, afterSeq = 0): RuntimeEvent[] {
        if (!this.store.getSession(sessionId)) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return this.store.listSessionEvents(sessionId, afterSeq)
    }

    public async delete(sessionIdRaw: string): Promise<void> {
        const sessionId = sessionIdRaw.trim()
        if (this.shuttingDown) {
            throw new StateConflictError('Runtime is shutting down')
        }
        if (this.isSessionBusy(sessionId)) {
            throw new StateConflictError(
                `Session '${sessionId}' cannot be deleted while a turn or lifecycle operation is active`
            )
        }
        const existing = this.store.getSession(sessionId)
        if (!existing) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }

        let resolveDelete!: () => void
        const deleteDone = new Promise<void>((res) => {
            resolveDelete = res
        })
        this.deletingSessions.set(sessionId, deleteDone)
        try {
            this.sessionPool.evict(sessionId)
            this.streamHub.deleteSession(sessionId)
            await this.historyStore.delete?.({
                sessionId,
                historyRef: existing.history_ref
            })
            this.store.deleteSession(sessionId)
        } finally {
            this.deletingSessions.delete(sessionId)
            resolveDelete()
        }
    }

    public async prompt(
        sessionIdRaw: string,
        request: ParsedPromptSessionRequest
    ): Promise<PromptAcceptedResponse> {
        const sessionId = sessionIdRaw.trim()
        if (!sessionId) {
            throw new InvalidInputError('session_id is required')
        }
        if (this.shuttingDown) {
            throw new StateConflictError('Runtime is shutting down')
        }

        if (this.isSessionBusy(sessionId)) {
            throw new StateConflictError(
                `Session '${sessionId}' already has an active turn or lifecycle operation; use steer, follow-up, or abort instead`
            )
        }

        const existingSession = this.store.getSession(sessionId)
        let workspaceDir: string
        if (existingSession) {
            if (request.workspace_dir) {
                const requestedDir = resolve(request.workspace_dir)
                if (requestedDir !== existingSession.workspace_dir) {
                    throw new StateConflictError(
                        `Session '${sessionId}' is bound to workspace '${existingSession.workspace_dir}' and cannot switch to '${requestedDir}'`
                    )
                }
            }
            workspaceDir = existingSession.workspace_dir
        } else {
            if (!request.workspace_dir) {
                throw new InvalidInputError(
                    `workspace_dir is required when creating new session '${sessionId}'`
                )
            }
            workspaceDir = resolve(request.workspace_dir)
        }

        const resolvedConfig = this.resolveTurnConfig(request)

        // Synchronously reserve the session slot before any await to prevent TOCTOU races.
        let resolveStart!: () => void
        const startDone = new Promise<void>((res) => {
            resolveStart = res
        })
        this.startingSessions.set(sessionId, startDone)

        let managed: ManagedPiSession
        try {
            const cached = await this.sessionPool.acquire({
                sessionId,
                workspaceDir,
                existingHistoryRef: existingSession?.history_ref ?? null,
                endpoint: resolvedConfig.endpoint,
                thinkingLevel: resolvedConfig.thinkingLevel,
                toolPolicy: request.tool_policy,
                turnFlags: { approvalEnabled: request.approval_enabled },
                skills: resolvedConfig.skills,
                extensions: resolvedConfig.extensions
            })
            if (this.shuttingDown) {
                this.sessionPool.evict(sessionId)
                throw new StateConflictError('Runtime is shutting down')
            }
            managed = cached.managed
        } catch (err) {
            this.startingSessions.delete(sessionId)
            resolveStart()
            throw err
        }

        const turnId = request.turn_id ?? `turn-${randomUUID().slice(0, 12)}`
        const now = nowIso()

        try {
            if (existingSession) {
                this.store.updateSession(sessionId, {
                    status: 'running',
                    history_ref: managed.historyRef,
                    updated_at: now
                })
            } else {
                this.store.upsertSession({
                    session_id: sessionId,
                    workspace_dir: workspaceDir,
                    title: deriveTitle(request.prompt),
                    status: 'running',
                    last_seq: 0,
                    history_ref: managed.historyRef,
                    created_at: now,
                    updated_at: now
                })
            }

            this.streamHub.beginTurn(sessionId, turnId, managed, existingSession?.last_seq ?? 0)
        } finally {
            this.startingSessions.delete(sessionId)
            resolveStart()
        }

        const startedEvent = this.streamHub.emit(sessionId, turnId, {
            type: 'turn.started',
            prompt: request.prompt
        })

        const taskPromise = this.executeTurn({
            sessionId,
            turnId,
            prompt: request.prompt,
            interactionMode: request.interaction_mode,
            managed
        })
        this.streamHub.attachTask(sessionId, taskPromise)

        return {
            session_id: sessionId,
            turn_id: turnId,
            status: 'running',
            last_seq: startedEvent.seq
        }
    }

    public subscribe(
        sessionId: string,
        afterSeq = 0,
        signal?: AbortSignal
    ): AsyncGenerator<RuntimeEvent> {
        if (!this.store.getSession(sessionId) && !this.streamHub.isBusy(sessionId)) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return this.streamHub.subscribe(sessionId, afterSeq, signal, (seq) =>
            this.store.listSessionEvents(sessionId, seq)
        )
    }

    public async steer(sessionId: string, message: string): Promise<void> {
        const active = this.requireActiveTurn(sessionId)
        await active.managed.session.steer(message)
    }

    public async followUp(sessionId: string, message: string): Promise<void> {
        const active = this.requireActiveTurn(sessionId)
        await active.managed.session.followUp(message)
    }

    public async abort(sessionId: string): Promise<void> {
        const active = this.requireActiveTurn(sessionId)
        active.abortedByUser = true
        active.managed.uiBridge.cancelAll('Turn aborted by user')
        await active.managed.session.abort()
    }

    public respondInteraction(sessionId: string, response: InteractionResponse): void {
        const active = this.requireActiveTurn(sessionId)
        active.managed.uiBridge.respond(response)
    }

    public async shutdown(): Promise<void> {
        this.shuttingDown = true

        const inFlightTransitions = [
            ...this.startingSessions.values(),
            ...this.deletingSessions.values()
        ]
        if (inFlightTransitions.length > 0) {
            await Promise.allSettled(inFlightTransitions)
        }

        const activeTurns = this.streamHub.listActiveTurns()
        const promises: Promise<void>[] = []
        for (const { turn } of activeTurns) {
            turn.abortedByUser = true
            turn.managed.uiBridge.cancelAll('Runtime shutting down')
            void turn.managed.session.abort().catch(() => undefined)
            if (turn.taskPromise) {
                promises.push(turn.taskPromise)
            }
        }
        if (promises.length > 0) {
            await Promise.allSettled(promises)
        }
        this.sessionPool.disposeAll()
        this.store.close()
    }

    private isSessionBusy(sessionId: string): boolean {
        return (
            this.startingSessions.has(sessionId) ||
            this.deletingSessions.has(sessionId) ||
            this.streamHub.isBusy(sessionId)
        )
    }

    private requireActiveTurn(sessionId: string) {
        const active = this.streamHub.getActiveTurn(sessionId)
        if (!active) {
            if (!this.store.getSession(sessionId)) {
                throw new NotFoundError(`Session '${sessionId}' not found`)
            }
            throw new StateConflictError(`Session '${sessionId}' has no active turn`)
        }
        return active
    }

    private resolveTurnConfig(request: ParsedPromptSessionRequest): ResolvedTurnConfig {
        if (this.mode === 'cloud') {
            if (request.profile) {
                throw new InvalidInputError(
                    'Named local profiles are not supported in cloud mode; pass endpoint explicitly'
                )
            }
            if (!request.endpoint) {
                throw new InvalidInputError('Cloud mode requires an explicit model endpoint')
            }
            const extensions = request.extensions ?? []
            if (extensions.length > 0) {
                if (this.allowedExtensionRoots.length === 0) {
                    throw new InvalidInputError(
                        'Custom extensions are disabled in cloud mode unless CARE_ALLOWED_EXTENSION_ROOTS is configured'
                    )
                }
                for (const ext of extensions) {
                    const permitted = this.allowedExtensionRoots.some((root) =>
                        isPathInsideRoot(ext, root)
                    )
                    if (!permitted) {
                        throw new InvalidInputError(
                            `Extension path '${ext}' is outside the allowed cloud extension roots`
                        )
                    }
                }
            }
            return {
                endpoint: request.endpoint,
                thinkingLevel: request.thinking_level ?? null,
                skills: request.skills ?? [],
                extensions
            }
        }

        const settings = loadLocalSettings(this.careHome)
        let endpoint: ModelEndpointInput | null = request.endpoint ?? null
        let thinkingLevel: ThinkingLevel | null = request.thinking_level ?? null

        if (!endpoint) {
            const resolved = resolveProfileEndpoint(settings, request.profile)
            endpoint = resolved.endpoint
            thinkingLevel = thinkingLevel ?? resolved.thinkingLevel
        }

        return {
            endpoint,
            thinkingLevel,
            skills: request.skills ?? settings.skills,
            extensions: request.extensions ?? settings.extensions
        }
    }

    private async executeTurn(params: {
        sessionId: string
        turnId: string
        prompt: string
        interactionMode: InteractionMode
        managed: ManagedPiSession
    }): Promise<void> {
        const { sessionId, turnId, prompt, interactionMode, managed } = params
        const normalizer = new PiEventNormalizer()

        const setSessionStatus = (status: SessionStatus): void => {
            this.store.updateSession(sessionId, {
                status,
                updated_at: nowIso()
            })
        }

        managed.setExtensionErrorHandler((msg) => {
            normalizer.recordExternalError(msg, 'extension_error')
        })

        managed.uiBridge.attachTurn(interactionMode, {
            onEmit: (payload) => {
                this.streamHub.emit(sessionId, turnId, payload)
            },
            onWaitingChange: (waiting) => {
                setSessionStatus(waiting ? 'waiting_interaction' : 'running')
            }
        })

        const unsubscribe = managed.session.subscribe((piEvent) => {
            const payloads = normalizer.process(piEvent)
            for (const payload of payloads) {
                this.streamHub.emit(sessionId, turnId, payload)
            }
        })

        try {
            await managed.session.prompt(prompt)

            const active = this.streamHub.getActiveTurn(sessionId)
            const aborted = Boolean(active?.abortedByUser) || normalizer.wasAborted
            const failure = aborted ? null : normalizer.failure

            const turnStatus: 'completed' | 'aborted' | 'failed' = aborted
                ? 'aborted'
                : failure
                  ? 'failed'
                  : 'completed'

            const sessionStatus: SessionStatus = turnStatus === 'completed' ? 'idle' : turnStatus

            setSessionStatus(sessionStatus)

            this.streamHub.emit(sessionId, turnId, {
                type: 'turn.completed',
                status: turnStatus,
                final_text: normalizer.finalText,
                usage: normalizer.usage,
                failure
            })
        } catch (err) {
            const active = this.streamHub.getActiveTurn(sessionId)
            const aborted = Boolean(active?.abortedByUser) || normalizer.wasAborted
            if (aborted) {
                setSessionStatus('aborted')
                this.streamHub.emit(sessionId, turnId, {
                    type: 'turn.completed',
                    status: 'aborted',
                    final_text: normalizer.finalText,
                    usage: normalizer.usage,
                    failure: null
                })
            } else {
                const rawMsg = err instanceof Error ? err.message : String(err)
                const sanitized = redactSensitiveText(rawMsg)
                const classified = classifyFailure(sanitized)
                setSessionStatus('failed')
                this.streamHub.emit(sessionId, turnId, {
                    type: 'runtime.error',
                    code: classified.failure_class === 'unknown' ? 'internal_error' : 'agent_error',
                    message: sanitized
                })
            }
        } finally {
            unsubscribe()
            managed.setExtensionErrorHandler(null)
            managed.uiBridge.detachTurn()

            try {
                await this.historyStore.flush?.({
                    sessionId,
                    historyRef: managed.historyRef,
                    sessionManager: managed.session.sessionManager
                })
            } catch {
                // Best-effort flush; do not mask turn outcome
            }

            this.streamHub.finishTurn(sessionId)
            this.sessionPool.scheduleEviction(sessionId, () => this.isSessionBusy(sessionId))
        }
    }
}
