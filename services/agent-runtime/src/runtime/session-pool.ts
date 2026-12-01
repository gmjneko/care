import { createHash } from 'node:crypto'
import type { ExtensionFactory, SessionManager } from '@mariozechner/pi-coding-agent'
import type { ModelEndpointInput, ThinkingLevel, ToolPolicy } from '@care/protocol'
import type { CareTurnFlags } from '../pi/extensions/index.ts'
import { createManagedPiSession, type ManagedPiSession } from '../pi/session-factory.ts'
import type { PiSessionHistoryStore } from '../storage/types.ts'

export interface CachedHotSession {
    managed: ManagedPiSession
    fingerprint: string
    sessionManager: SessionManager
    idleTimer: ReturnType<typeof setTimeout> | null
}

export interface AcquireSessionParams {
    sessionId: string
    workspaceDir: string
    existingHistoryRef: string | null
    endpoint: ModelEndpointInput | null
    thinkingLevel: ThinkingLevel | null
    toolPolicy: ToolPolicy
    turnFlags: CareTurnFlags
    skills: readonly string[]
    extensions: readonly string[]
}

export interface HotSessionPoolOptions {
    careHome?: string
    historyStore: PiSessionHistoryStore
    builtinExtensionFactories?: readonly ExtensionFactory[]
    idleTtlMs?: number
    maxSize?: number
    isSessionBusy?: (sessionId: string) => boolean
}

function hashSecret(value: string | null | undefined): string | null {
    if (!value) return null
    return createHash('sha256').update(value).digest('hex')
}

function buildSessionFingerprint(params: AcquireSessionParams): string {
    return JSON.stringify({
        workspaceDir: params.workspaceDir,
        endpoint: params.endpoint
            ? {
                  model: params.endpoint.model,
                  provider: params.endpoint.provider,
                  base_url: params.endpoint.base_url,
                  api_protocol: params.endpoint.api_protocol,
                  key_hash: hashSecret(params.endpoint.api_key)
              }
            : null,
        thinkingLevel: params.thinkingLevel,
        toolPolicy: params.toolPolicy,
        skills: params.skills,
        extensions: params.extensions
    })
}

/**
 * Manages hot in-memory `ManagedPiSession` instances keyed by `sessionId`,
 * invalidating on configuration/key changes and disposing idle sessions after TTL.
 */
export class HotSessionPool {
    private readonly careHome?: string
    private readonly historyStore: PiSessionHistoryStore
    private readonly builtinExtensionFactories: readonly ExtensionFactory[]
    private readonly idleTtlMs: number
    private readonly maxSize: number
    private readonly isSessionBusyFn?: (sessionId: string) => boolean
    private readonly sessions = new Map<string, CachedHotSession>()

    constructor(options: HotSessionPoolOptions) {
        this.careHome = options.careHome
        this.historyStore = options.historyStore
        this.builtinExtensionFactories = options.builtinExtensionFactories ?? []
        this.idleTtlMs = options.idleTtlMs ?? 15 * 60_000
        this.maxSize = options.maxSize ?? 32
        this.isSessionBusyFn = options.isSessionBusy
    }

    public async acquire(params: AcquireSessionParams): Promise<CachedHotSession> {
        const fingerprint = buildSessionFingerprint(params)
        const existing = this.sessions.get(params.sessionId)
        if (existing && existing.fingerprint === fingerprint) {
            if (existing.idleTimer !== null) {
                clearTimeout(existing.idleTimer)
                existing.idleTimer = null
            }
            // Refresh LRU order on cache hit
            this.sessions.delete(params.sessionId)
            this.sessions.set(params.sessionId, existing)
            existing.managed.setTurnFlags(params.turnFlags)
            return existing
        }

        if (existing) {
            this.evict(params.sessionId)
        }

        const opened = await this.historyStore.open({
            sessionId: params.sessionId,
            workspaceDir: params.workspaceDir,
            existingRef: params.existingHistoryRef
        })

        const managed = await createManagedPiSession({
            sessionId: params.sessionId,
            workspaceDir: params.workspaceDir,
            careHome: this.careHome,
            sessionManager: opened.sessionManager,
            historyRef: opened.historyRef,
            endpoint: params.endpoint,
            thinkingLevel: params.thinkingLevel,
            toolPolicy: params.toolPolicy,
            turnFlags: params.turnFlags,
            skills: params.skills,
            extensions: params.extensions,
            builtinExtensionFactories: this.builtinExtensionFactories
        })

        const cached: CachedHotSession = {
            managed,
            fingerprint,
            sessionManager: opened.sessionManager,
            idleTimer: null
        }
        this.sessions.set(params.sessionId, cached)
        this.evictOverflow(params.sessionId)
        return cached
    }

    public scheduleEviction(sessionId: string, isSessionBusy: () => boolean): void {
        const cached = this.sessions.get(sessionId)
        if (!cached) return
        if (cached.idleTimer !== null) {
            clearTimeout(cached.idleTimer)
        }
        if (this.idleTtlMs <= 0) {
            this.evict(sessionId)
            return
        }
        cached.idleTimer = setTimeout(() => {
            if (!isSessionBusy()) {
                this.evict(sessionId)
            }
        }, this.idleTtlMs)
        cached.idleTimer.unref()
        this.evictOverflow()
    }

    private evictOverflow(protectSessionId?: string): void {
        if (this.maxSize <= 0 || this.sessions.size <= this.maxSize) return
        for (const sessionId of Array.from(this.sessions.keys())) {
            if (this.sessions.size <= this.maxSize) break
            if (sessionId === protectSessionId) continue
            if (this.isSessionBusyFn?.(sessionId)) continue
            this.evict(sessionId)
        }
    }

    public evict(sessionId: string): void {
        const cached = this.sessions.get(sessionId)
        if (!cached) return
        if (cached.idleTimer !== null) {
            clearTimeout(cached.idleTimer)
        }
        this.sessions.delete(sessionId)
        try {
            cached.managed.dispose()
        } catch {
            // Ignore disposal errors
        }
    }

    public disposeAll(): void {
        for (const sessionId of Array.from(this.sessions.keys())) {
            this.evict(sessionId)
        }
    }
}
