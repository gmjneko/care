import { existsSync, realpathSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { AgentSession, ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type {
    ModelEndpointInput,
    ParsedStartSessionRequest,
    RuntimeEvent,
    RuntimeMode,
    SessionStatus,
    SessionSummary,
    StartSessionResponse,
    StoredSessionEntry,
    ThinkingLevel
} from '@care/protocol'
import { loadLocalSettings, resolveProfileEndpoint } from '../local/settings.ts'
import { InvalidInputError, NotFoundError, StateConflictError } from '../server/errors.ts'
import { createDbSessionManager } from '../store/db-session-manager.ts'
import type { SessionRecord, SessionStore } from '../store/types.ts'
import { mapPiEvent } from './event-mapper.ts'
import { createPiSession } from './pi-session.ts'
import { SessionStreamHub, type SessionStream } from './session-stream.ts'
import { PiUiBridge } from './ui-bridge.ts'

export interface AgentRuntimeOptions {
    mode: RuntimeMode
    careHome?: string
    allowedExtensionRoots?: readonly string[]
    store: SessionStore
    builtinExtensionFactories?: readonly ExtensionFactory[]
}

interface ActiveSession {
    baseEntrySeq: number
    session: AgentSession | null
    uiBridge: PiUiBridge | null
    stream: SessionStream | null
    abortedByUser: boolean
    readyPromise: Promise<void>
    taskPromise: Promise<void> | null
}

function nowIso(): string {
    return new Date().toISOString()
}

function deriveTitle(prompt: string): string {
    const cleaned = prompt.replace(/\s+/g, ' ').trim()
    return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
    try {
        const rel = relative(realpathSync(rootPath), realpathSync(targetPath))
        return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))
    } catch {
        return false
    }
}

/**
 * Thin event-driven runtime coordinating durable sessions (`SessionStore`),
 * active `pi-sdk` sessions (`createPiSession`), HITL interactions (`PiUiBridge`),
 * and live SSE streaming (`SessionStreamHub`).
 */
export class AgentRuntime {
    private readonly mode: RuntimeMode
    private readonly careHome?: string
    private readonly allowedExtensionRoots: readonly string[]
    private readonly store: SessionStore
    private readonly builtinExtensionFactories: readonly ExtensionFactory[]
    private readonly activeSessions = new Map<string, ActiveSession>()
    private readonly streamHub = new SessionStreamHub()
    private shuttingDown = false

    constructor(options: AgentRuntimeOptions) {
        this.mode = options.mode
        this.careHome = options.careHome
        this.allowedExtensionRoots = options.allowedExtensionRoots ?? []
        this.store = options.store
        this.builtinExtensionFactories = options.builtinExtensionFactories ?? []
    }

    public async init(): Promise<void> {
        await this.store.reconcileInterruptedSessions()
    }

    public async list(options?: {
        workspaceDir?: string | null
        limit?: number
    }): Promise<SessionSummary[]> {
        const records = await this.store.listSessions(options)
        return records.map((r) => this.toSummary(r))
    }

    public async get(sessionId: string): Promise<SessionSummary> {
        const record = await this.store.getSession(sessionId)
        if (!record) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return this.toSummary(record)
    }

    public async getEntries(
        sessionId: string,
        options?: { afterSeq?: number; beforeSeq?: number }
    ): Promise<StoredSessionEntry[]> {
        if (!(await this.store.getSession(sessionId))) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        return this.store.listEntries(sessionId, options)
    }

    public async delete(sessionIdRaw: string): Promise<void> {
        const sessionId = sessionIdRaw.trim()
        if (this.shuttingDown) {
            throw new StateConflictError('Runtime is shutting down')
        }
        if (this.activeSessions.has(sessionId)) {
            throw new StateConflictError(`Session '${sessionId}' cannot be deleted while active`)
        }
        if (!(await this.store.getSession(sessionId))) {
            throw new NotFoundError(`Session '${sessionId}' not found`)
        }
        this.streamHub.delete(sessionId)
        await this.store.deleteSession(sessionId)
    }

    public async start(
        sessionIdRaw: string,
        request: ParsedStartSessionRequest
    ): Promise<StartSessionResponse> {
        const sessionId = sessionIdRaw.trim()
        if (!sessionId) throw new InvalidInputError('session_id is required')
        if (this.shuttingDown) throw new StateConflictError('Runtime is shutting down')
        if (this.activeSessions.has(sessionId)) {
            throw new StateConflictError(
                `Session '${sessionId}' is already running; use steer, follow-up, or abort instead`
            )
        }

        // Reserve slot synchronously before any await to prevent concurrent prompt races.
        let resolveReady!: () => void
        const activeSession: ActiveSession = {
            baseEntrySeq: 0,
            session: null,
            uiBridge: null,
            stream: null,
            abortedByUser: false,
            readyPromise: new Promise<void>((res) => {
                resolveReady = res
            }),
            taskPromise: null
        }
        this.activeSessions.set(sessionId, activeSession)

        try {
            const existing = await this.store.getSession(sessionId)
            const workspaceDir = this.resolveWorkspaceDir(sessionId, existing, request.workspace_dir)
            const config = this.resolveSessionConfig(request)

            const [storedEntries, baseEntrySeq] = existing
                ? await Promise.all([
                      this.store.listEntries(sessionId),
                      this.store.getLastEntrySeq(sessionId)
                  ])
                : [[], 0]
            activeSession.baseEntrySeq = baseEntrySeq

            const dbSession = createDbSessionManager({
                sessionId,
                workspaceDir,
                existingEntries: storedEntries.map((row) => row.entry),
                leafId: existing?.leaf_id ?? null,
                store: this.store
            })

            const stream = this.streamHub.create(sessionId)
            const uiBridge = new PiUiBridge(request.interaction_mode, {
                onEmit: (ev) => this.streamHub.emit(stream, ev),
                onWaitingChange: (waiting) => {
                    void this.store
                        .updateSession(sessionId, {
                            status: waiting ? 'waiting_interaction' : 'running',
                            updated_at: nowIso()
                        })
                        .catch(() => undefined)
                }
            })

            let extensionError: string | null = null
            const session = await createPiSession({
                sessionId,
                workspaceDir,
                careHome: this.careHome,
                sessionManager: dbSession.sessionManager,
                endpoint: config.endpoint,
                thinkingLevel: config.thinkingLevel,
                toolPolicy: request.tool_policy,
                approvalEnabled: request.approval_enabled,
                skills: config.skills,
                extensions: config.extensions,
                builtinExtensionFactories: this.builtinExtensionFactories,
                uiBridge,
                onExtensionError: (message) => {
                    extensionError = message
                    this.streamHub.emit(stream, { type: 'extension.error', message })
                }
            })

            if (this.shuttingDown) {
                session.dispose()
                throw new StateConflictError('Runtime is shutting down')
            }

            const now = nowIso()
            if (existing) {
                await this.store.updateSession(sessionId, { status: 'running', updated_at: now })
            } else {
                await this.store.upsertSession({
                    session_id: sessionId,
                    workspace_dir: workspaceDir,
                    title: deriveTitle(request.prompt),
                    status: 'running',
                    leaf_id: null,
                    created_at: now,
                    updated_at: now
                })
            }

            dbSession.enablePersistence()
            activeSession.session = session
            activeSession.uiBridge = uiBridge
            activeSession.stream = stream
            this.streamHub.activate(stream)
            resolveReady()

            activeSession.taskPromise = this.executeSession({
                sessionId,
                prompt: request.prompt,
                activeSession,
                session,
                uiBridge,
                stream,
                dbSession,
                getExtensionError: () => extensionError
            })

            return { session_id: sessionId, status: 'running' }
        } catch (err) {
            this.activeSessions.delete(sessionId)
            resolveReady()
            throw err
        }
    }

    public async subscribe(
        sessionId: string,
        afterSeq = 0,
        signal?: AbortSignal
    ): Promise<AsyncGenerator<RuntimeEvent>> {
        const pendingRun = this.activeSessions.get(sessionId)
        if (pendingRun && !pendingRun.stream) {
            await pendingRun.readyPromise
        }

        const stream = this.streamHub.get(sessionId)
        if (!stream) {
            if (!(await this.store.getSession(sessionId))) {
                throw new NotFoundError(`Session '${sessionId}' not found`)
            }
            return (async function* empty() {
                // Idle session with no in-memory stream buffer
            })()
        }

        return this.streamHub.iterate(stream, afterSeq, signal)
    }

    public async steer(sessionId: string, message: string): Promise<void> {
        const active = await this.requireActiveSession(sessionId)
        await active.session.steer(message)
    }

    public async followUp(sessionId: string, message: string): Promise<void> {
        const active = await this.requireActiveSession(sessionId)
        await active.session.followUp(message)
    }

    public async abort(sessionId: string): Promise<void> {
        const active = await this.requireActiveSession(sessionId)
        active.run.abortedByUser = true
        active.uiBridge.cancelAll('Run aborted by user')
        await active.session.abort()
    }

    public async respondInteraction(
        sessionId: string,
        response: Parameters<PiUiBridge['respond']>[0]
    ): Promise<void> {
        const active = await this.requireActiveSession(sessionId)
        active.uiBridge.respond(response)
    }

    public async shutdown(): Promise<void> {
        this.shuttingDown = true
        const runs = Array.from(this.activeSessions.values())
        await Promise.allSettled(runs.map((r) => r.readyPromise))

        const tasks: Promise<void>[] = []
        for (const run of this.activeSessions.values()) {
            run.abortedByUser = true
            run.uiBridge?.cancelAll('Runtime shutting down')
            if (run.session) void run.session.abort().catch(() => undefined)
            if (run.taskPromise) tasks.push(run.taskPromise)
        }
        if (tasks.length > 0) {
            await Promise.allSettled(tasks)
        }
        await this.store.close()
    }

    private toSummary(record: SessionRecord): SessionSummary {
        const active = this.activeSessions.get(record.session_id)
        return {
            session_id: record.session_id,
            workspace_dir: record.workspace_dir,
            title: record.title,
            status: record.status,
            leaf_id: record.leaf_id,
            active_base_entry_seq: active ? active.baseEntrySeq : null,
            created_at: record.created_at,
            updated_at: record.updated_at
        }
    }

    private resolveWorkspaceDir(
        sessionId: string,
        existing: SessionRecord | null,
        requested: string | null
    ): string {
        let workspaceDir: string
        if (existing) {
            if (requested && resolve(requested) !== existing.workspace_dir) {
                throw new StateConflictError(
                    `Session '${sessionId}' is bound to workspace '${existing.workspace_dir}' and cannot switch to '${resolve(requested)}'`
                )
            }
            workspaceDir = existing.workspace_dir
        } else {
            if (!requested) {
                throw new InvalidInputError(
                    `workspace_dir is required when creating new session '${sessionId}'`
                )
            }
            workspaceDir = resolve(requested)
        }
        if (!existsSync(workspaceDir)) {
            throw new InvalidInputError(`Workspace directory does not exist: ${workspaceDir}`)
        }
        return workspaceDir
    }

    private async requireActiveSession(sessionId: string): Promise<{
        run: ActiveSession
        session: AgentSession
        uiBridge: PiUiBridge
    }> {
        const run = this.activeSessions.get(sessionId)
        if (run && !run.session) {
            await run.readyPromise
        }
        const current = this.activeSessions.get(sessionId)
        if (!current?.session || !current.uiBridge) {
            if (!(await this.store.getSession(sessionId))) {
                throw new NotFoundError(`Session '${sessionId}' not found`)
            }
            throw new StateConflictError(`Session '${sessionId}' is not currently running`)
        }
        return { run: current, session: current.session, uiBridge: current.uiBridge }
    }

    private resolveSessionConfig(request: ParsedStartSessionRequest): {
        endpoint: ModelEndpointInput | null
        thinkingLevel: ThinkingLevel | null
        skills: string[]
        extensions: string[]
    } {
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
                    if (!this.allowedExtensionRoots.some((root) => isPathInsideRoot(ext, root))) {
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

    private async executeSession(params: {
        sessionId: string
        prompt: string
        activeSession: ActiveSession
        session: AgentSession
        uiBridge: PiUiBridge
        stream: SessionStream
        dbSession: ReturnType<typeof createDbSessionManager>
        getExtensionError: () => string | null
    }): Promise<void> {
        const {
            sessionId,
            prompt,
            activeSession,
            session,
            uiBridge,
            stream,
            dbSession,
            getExtensionError
        } = params

        let piAborted = false
        let piError: string | null = null

        const unsubscribe = session.subscribe((piEvent) => {
            this.streamHub.emit(stream, mapPiEvent(piEvent))

            if (piEvent.type === 'message_end') {
                const msg = piEvent.message as unknown as Record<string, unknown>
                if (msg?.role === 'assistant') {
                    if (msg.stopReason === 'aborted') {
                        piAborted = true
                    } else if (msg.stopReason === 'error') {
                        piError =
                            typeof msg.errorMessage === 'string' && msg.errorMessage.trim()
                                ? msg.errorMessage
                                : 'Provider returned an error stop reason'
                    } else {
                        piError = null
                    }
                }
            } else if (piEvent.type === 'auto_retry_end') {
                if (piEvent.success) piError = null
                else if (piEvent.finalError) piError = piEvent.finalError
            }
        })

        let thrownError: string | null = null
        try {
            await session.prompt(prompt)
        } catch (err) {
            thrownError = err instanceof Error ? err.message : String(err)
        }

        let flushError: string | null = null
        try {
            await dbSession.flush()
        } catch (err) {
            flushError = err instanceof Error ? err.message : String(err)
        }

        try {
            const aborted = activeSession.abortedByUser || piAborted
            const errorMessage = aborted
                ? null
                : (flushError ?? thrownError ?? getExtensionError() ?? piError)
            const runStatus: 'completed' | 'aborted' | 'failed' = aborted
                ? 'aborted'
                : errorMessage
                  ? 'failed'
                  : 'completed'
            const sessionStatus: SessionStatus = runStatus === 'completed' ? 'idle' : runStatus

            await this.store
                .updateSession(sessionId, { status: sessionStatus, updated_at: nowIso() })
                .catch(() => undefined)

            this.streamHub.emit(stream, {
                type: 'run.ended',
                status: runStatus,
                error: errorMessage
            })
        } finally {
            unsubscribe()
            uiBridge.detach()
            try {
                session.dispose()
            } catch {
                // Ignore disposal errors
            }
            this.activeSessions.delete(sessionId)
            this.streamHub.finish(stream)
        }
    }
}
