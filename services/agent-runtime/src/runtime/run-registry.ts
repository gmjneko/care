import {
    isEphemeralEventType,
    type RunSnapshot,
    type RunStatus,
    type RuntimeEvent,
    type RuntimeEventPayload
} from '@care/protocol'
import { NotFoundError, StateConflictError } from '../errors.ts'
import type { ManagedPiSession } from '../pi/session-factory.ts'

export interface ActiveRunRecord {
    runId: string
    sessionId: string
    status: RunStatus
    error: string | null
    lastSeq: number
    events: RuntimeEvent[]
    finished: boolean
    abortedByUser: boolean
    managed: ManagedPiSession | null
    waiters: Set<() => void>
    subscribers: number
    taskPromise: Promise<void> | null
}

/**
 * In-memory registry of active and recently finished runs, owning monotonic `seq`
 * allocation, multi-subscriber SSE fan-out, and bounded history eviction.
 */
export class RunRegistry {
    private readonly maxFinishedRuns: number
    private readonly runs = new Map<string, ActiveRunRecord>()
    private readonly finishedRunOrder: string[] = []
    private readonly onPersistEvent: (event: RuntimeEvent) => void

    constructor(options: {
        maxFinishedRuns?: number
        onPersistEvent: (event: RuntimeEvent) => void
    }) {
        this.maxFinishedRuns = options.maxFinishedRuns ?? 100
        this.onPersistEvent = options.onPersistEvent
    }

    public has(runId: string): boolean {
        return this.runs.has(runId)
    }

    public create(runId: string, sessionId: string, managed: ManagedPiSession): ActiveRunRecord {
        const entry: ActiveRunRecord = {
            runId,
            sessionId,
            status: 'running',
            error: null,
            lastSeq: 0,
            events: [],
            finished: false,
            abortedByUser: false,
            managed,
            waiters: new Set(),
            subscribers: 0,
            taskPromise: null
        }
        this.runs.set(runId, entry)
        return entry
    }

    public listSnapshots(): RunSnapshot[] {
        return Array.from(this.runs.values()).map(toRunSnapshot)
    }

    public getSnapshot(runId: string): RunSnapshot {
        const entry = this.runs.get(runId)
        if (!entry) {
            throw new NotFoundError(`Run '${runId}' not found`)
        }
        return toRunSnapshot(entry)
    }

    public listActive(): ActiveRunRecord[] {
        return Array.from(this.runs.values()).filter((r) => !r.finished)
    }

    public requireActive(runId: string): ActiveRunRecord {
        const entry = this.runs.get(runId)
        if (!entry) {
            throw new NotFoundError(`Run '${runId}' not found`)
        }
        if (entry.finished || !entry.managed) {
            throw new StateConflictError(
                `Run '${runId}' is no longer active (status=${entry.status})`
            )
        }
        return entry
    }

    public emit(entry: ActiveRunRecord, payload: RuntimeEventPayload): RuntimeEvent {
        entry.lastSeq += 1
        const event: RuntimeEvent = {
            seq: entry.lastSeq,
            timestamp: new Date().toISOString(),
            run_id: entry.runId,
            session_id: entry.sessionId,
            is_ephemeral: isEphemeralEventType(payload.type),
            payload
        }
        entry.events.push(event)
        if (!event.is_ephemeral) {
            this.onPersistEvent(event)
        }
        this.notifyWaiters(entry)
        return event
    }

    public markFinished(entry: ActiveRunRecord): void {
        entry.finished = true
        entry.managed = null
        this.notifyWaiters(entry)
        this.recordFinishedRun(entry.runId)
    }

    public subscribe(
        runId: string,
        afterSeq = 0,
        signal?: AbortSignal
    ): AsyncIterable<RuntimeEvent> {
        const entry = this.runs.get(runId)
        if (!entry) {
            throw new NotFoundError(`Run '${runId}' not found`)
        }

        entry.subscribers += 1
        let cursor = Math.max(0, afterSeq)
        let closed = false

        const release = (): void => {
            if (closed) return
            closed = true
            entry.subscribers = Math.max(0, entry.subscribers - 1)
        }

        return {
            async *[Symbol.asyncIterator](): AsyncIterator<RuntimeEvent> {
                try {
                    while (!signal?.aborted) {
                        let emittedAny = false
                        for (const ev of entry.events) {
                            if (ev.seq > cursor) {
                                cursor = ev.seq
                                emittedAny = true
                                yield ev
                            }
                        }
                        if (entry.finished) {
                            return
                        }
                        if (!emittedAny) {
                            await waitForUpdate(entry, signal)
                        }
                    }
                } finally {
                    release()
                }
            }
        }
    }

    private notifyWaiters(entry: ActiveRunRecord): void {
        for (const wake of entry.waiters) {
            wake()
        }
        entry.waiters.clear()
    }

    private recordFinishedRun(runId: string): void {
        this.finishedRunOrder.push(runId)
        while (this.finishedRunOrder.length > this.maxFinishedRuns) {
            const oldest = this.finishedRunOrder[0]
            const candidate = this.runs.get(oldest)
            if (candidate && candidate.subscribers > 0) {
                break
            }
            this.finishedRunOrder.shift()
            this.runs.delete(oldest)
        }
    }
}

export function toRunSnapshot(entry: ActiveRunRecord): RunSnapshot {
    return {
        run_id: entry.runId,
        session_id: entry.sessionId,
        status: entry.status,
        last_seq: entry.lastSeq,
        error: entry.error
    }
}

function waitForUpdate(entry: ActiveRunRecord, signal?: AbortSignal): Promise<void> {
    if (entry.finished || signal?.aborted) {
        return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
        const onDone = (): void => {
            entry.waiters.delete(onDone)
            signal?.removeEventListener('abort', onDone)
            resolve()
        }
        entry.waiters.add(onDone)
        signal?.addEventListener('abort', onDone, { once: true })
    })
}
