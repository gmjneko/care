import { isEphemeralEventType, type RuntimeEvent, type RuntimeEventPayload } from '@care/protocol'
import type { ManagedPiSession } from '../pi/session-factory.ts'

export interface ActiveTurnState {
    turnId: string
    managed: ManagedPiSession
    abortedByUser: boolean
    taskPromise: Promise<void> | null
}

interface SessionStreamEntry {
    seq: number
    activeTurn: ActiveTurnState | null
    latestTurnEvents: RuntimeEvent[]
    waiters: Set<() => void>
}

export interface SessionStreamHubOptions {
    onPersistEvent?: (event: RuntimeEvent) => void
    maxIdleBuffers?: number
}

/**
 * Coordinates live per-session SSE fan-out, monotonic session-scoped event sequencing,
 * and active-turn buffering/replay across reconnects.
 */
export class SessionStreamHub {
    private readonly entries = new Map<string, SessionStreamEntry>()
    private readonly onPersistEvent?: (event: RuntimeEvent) => void
    private readonly maxIdleBuffers: number

    constructor(options: SessionStreamHubOptions = {}) {
        this.onPersistEvent = options.onPersistEvent
        this.maxIdleBuffers = options.maxIdleBuffers ?? 64
    }

    public isBusy(sessionId: string): boolean {
        return this.entries.get(sessionId)?.activeTurn != null
    }

    public getActiveTurn(sessionId: string): ActiveTurnState | null {
        return this.entries.get(sessionId)?.activeTurn ?? null
    }

    public listActiveTurns(): Array<{ sessionId: string; turn: ActiveTurnState }> {
        const result: Array<{ sessionId: string; turn: ActiveTurnState }> = []
        for (const [sessionId, entry] of this.entries) {
            if (entry.activeTurn) {
                result.push({ sessionId, turn: entry.activeTurn })
            }
        }
        return result
    }

    public beginTurn(
        sessionId: string,
        turnId: string,
        managed: ManagedPiSession,
        persistedLastSeq: number
    ): ActiveTurnState {
        let entry = this.entries.get(sessionId)
        if (!entry) {
            entry = {
                seq: persistedLastSeq,
                activeTurn: null,
                latestTurnEvents: [],
                waiters: new Set()
            }
            this.entries.set(sessionId, entry)
        } else {
            entry.seq = Math.max(entry.seq, persistedLastSeq)
            entry.latestTurnEvents = []
        }

        const activeTurn: ActiveTurnState = {
            turnId,
            managed,
            abortedByUser: false,
            taskPromise: null
        }
        entry.activeTurn = activeTurn
        return activeTurn
    }

    public attachTask(sessionId: string, taskPromise: Promise<void>): void {
        const entry = this.entries.get(sessionId)
        if (entry?.activeTurn) {
            entry.activeTurn.taskPromise = taskPromise
        }
    }

    public emit(sessionId: string, turnId: string, payload: RuntimeEventPayload): RuntimeEvent {
        const entry = this.entries.get(sessionId)
        if (!entry) {
            throw new Error(`No stream state initialized for session '${sessionId}'`)
        }
        entry.seq += 1
        const event: RuntimeEvent = {
            seq: entry.seq,
            timestamp: new Date().toISOString(),
            session_id: sessionId,
            turn_id: turnId,
            is_ephemeral: isEphemeralEventType(payload.type),
            payload
        }
        entry.latestTurnEvents.push(event)
        if (!event.is_ephemeral) {
            this.onPersistEvent?.(event)
        }
        this.notifyWaiters(entry)
        return event
    }

    public finishTurn(sessionId: string): void {
        const entry = this.entries.get(sessionId)
        if (!entry) return
        entry.activeTurn = null
        this.notifyWaiters(entry)
        this.pruneIdleBuffers()
    }

    public deleteSession(sessionId: string): void {
        const entry = this.entries.get(sessionId)
        if (!entry) return
        entry.activeTurn = null
        this.entries.delete(sessionId)
        this.notifyWaiters(entry)
    }

    public async *subscribe(
        sessionId: string,
        afterSeq: number,
        signal: AbortSignal | undefined,
        loadPersistedAfterSeq: (afterSeq: number) => RuntimeEvent[]
    ): AsyncGenerator<RuntimeEvent> {
        let cursor = afterSeq
        const entry = this.entries.get(sessionId)

        // 1. Replay persisted events that precede the in-memory latest-turn buffer.
        const firstBufferedSeq = entry?.latestTurnEvents[0]?.seq ?? Number.POSITIVE_INFINITY
        if (cursor < firstBufferedSeq) {
            const persisted = loadPersistedAfterSeq(cursor)
            for (const ev of persisted) {
                if (signal?.aborted) return
                if (ev.seq >= firstBufferedSeq) break
                if (ev.seq > cursor) {
                    cursor = ev.seq
                    yield ev
                }
            }
        }

        if (!entry) {
            return
        }

        // 2. Drain in-memory buffer and stream live events while the active turn runs.
        while (!signal?.aborted) {
            for (const ev of entry.latestTurnEvents) {
                if (signal?.aborted) return
                if (ev.seq > cursor) {
                    cursor = ev.seq
                    yield ev
                }
            }

            if (entry.activeTurn === null || !this.entries.has(sessionId)) {
                return
            }

            await this.waitForUpdate(entry, signal)
        }
    }

    private notifyWaiters(entry: SessionStreamEntry): void {
        const current = Array.from(entry.waiters)
        entry.waiters.clear()
        for (const wake of current) {
            wake()
        }
    }

    private waitForUpdate(entry: SessionStreamEntry, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted || entry.activeTurn === null) {
            return Promise.resolve()
        }
        return new Promise<void>((resolve) => {
            const onWake = (): void => {
                signal?.removeEventListener('abort', onAbort)
                resolve()
            }
            const onAbort = (): void => {
                entry.waiters.delete(onWake)
                resolve()
            }
            entry.waiters.add(onWake)
            signal?.addEventListener('abort', onAbort, { once: true })
        })
    }

    private pruneIdleBuffers(): void {
        let idleCount = 0
        for (const entry of this.entries.values()) {
            if (entry.activeTurn === null && entry.waiters.size === 0) {
                idleCount += 1
            }
        }
        if (idleCount <= this.maxIdleBuffers) return

        let toRemove = idleCount - this.maxIdleBuffers
        for (const [sessionId, entry] of this.entries) {
            if (toRemove <= 0) break
            if (entry.activeTurn === null && entry.waiters.size === 0) {
                this.entries.delete(sessionId)
                toRemove -= 1
            }
        }
    }
}
