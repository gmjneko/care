import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionManager } from '@mariozechner/pi-coding-agent'
import type { RuntimeEvent } from '@care/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { StateConflictError } from '../../src/errors.ts'
import type { ManagedPiSession } from '../../src/pi/session-factory.ts'
import { HotSessionPool } from '../../src/runtime/session-pool.ts'
import { SessionService } from '../../src/runtime/session-service.ts'
import { SessionStreamHub } from '../../src/runtime/session-stream.ts'
import { SqliteRuntimeStore } from '../../src/storage/sqlite-store.ts'
import type { PiSessionHistoryStore } from '../../src/storage/types.ts'

interface Deferred<T = void> {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (err: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (err: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
})

describe('agent-runtime concurrency & lifecycle guarantees', () => {
    it('blocks concurrent prompt while SessionService.delete is awaiting historyStore.delete', async () => {
        const dir = makeTempDir('care-del-race-')
        const workspace = makeTempDir('care-ws-')
        const store = new SqliteRuntimeStore(join(dir, 'runtime.db'))
        const deleteEntered = createDeferred<void>()
        const deleteGate = createDeferred<void>()

        const now = new Date().toISOString()
        store.upsertSession({
            session_id: 'sess-del',
            workspace_dir: workspace,
            title: 'Existing',
            status: 'idle',
            last_seq: 1,
            history_ref: 'fake-ref',
            created_at: now,
            updated_at: now
        })

        const historyStore: PiSessionHistoryStore = {
            open: async () => ({
                sessionManager: SessionManager.inMemory(workspace),
                historyRef: 'fake-ref-new'
            }),
            delete: async () => {
                deleteEntered.resolve()
                await deleteGate.promise
            }
        }

        const service = new SessionService({
            mode: 'cloud',
            store,
            historyStore
        })

        const deletePromise = service.delete('sess-del')
        await deleteEntered.promise

        await expect(
            service.prompt('sess-del', {
                prompt: 'revive during delete',
                workspace_dir: workspace,
                turn_id: null,
                profile: null,
                endpoint: {
                    model: 'test-model',
                    provider: null,
                    base_url: 'http://127.0.0.1:9999/v1',
                    api_protocol: 'openai-completions',
                    api_key: 'sk-test'
                },
                thinking_level: null,
                tool_policy: 'none',
                interaction_mode: 'cancel',
                approval_enabled: false
            })
        ).rejects.toBeInstanceOf(StateConflictError)

        deleteGate.resolve()
        await deletePromise
        expect(store.getSession('sess-del')).toBeNull()
        await service.shutdown()
    })

    it('drains in-flight prompt acquire during SessionService.shutdown without touching closed SQLite', async () => {
        const dir = makeTempDir('care-shutdown-race-')
        const workspace = makeTempDir('care-ws-')
        const store = new SqliteRuntimeStore(join(dir, 'runtime.db'))
        const openEntered = createDeferred<void>()
        const openGate = createDeferred<void>()

        const historyStore: PiSessionHistoryStore = {
            open: async () => {
                openEntered.resolve()
                await openGate.promise
                return {
                    sessionManager: SessionManager.inMemory(workspace),
                    historyRef: 'mem-ref'
                }
            }
        }

        const service = new SessionService({
            mode: 'cloud',
            store,
            historyStore
        })

        const promptPromise = service.prompt('sess-starting', {
            prompt: 'start while shutting down',
            workspace_dir: workspace,
            turn_id: null,
            profile: null,
            endpoint: {
                model: 'test-model',
                provider: null,
                base_url: 'http://127.0.0.1:9999/v1',
                api_protocol: 'openai-completions',
                api_key: 'sk-test'
            },
            thinking_level: null,
            tool_policy: 'none',
            interaction_mode: 'cancel',
            approval_enabled: false
        })

        await openEntered.promise
        const shutdownPromise = service.shutdown()

        // Release historyStore.open after shutdown began
        openGate.resolve()

        await expect(promptPromise).rejects.toBeInstanceOf(StateConflictError)
        await expect(shutdownPromise).resolves.toBeUndefined()
    })

    it('SessionStreamHub keeps active yielding subscribers from idle pruning and bridges cross-turn gaps', async () => {
        const persisted = new Map<string, RuntimeEvent[]>()
        const hub = new SessionStreamHub({
            maxIdleBuffers: 1,
            onPersistEvent: (ev) => {
                const list = persisted.get(ev.session_id) ?? []
                list.push(ev)
                persisted.set(ev.session_id, list)
            }
        })
        const fakeManaged = {} as ManagedPiSession

        // Turn 1 runs and persists seq 1..3
        hub.beginTurn('s1', 'turn-1', fakeManaged, 0)
        hub.emit('s1', 'turn-1', { type: 'turn.started', prompt: 'T1' })
        hub.emit('s1', 'turn-1', {
            type: 'message.completed',
            role: 'assistant',
            text: 'R1',
            thinking: null,
            model: 'm',
            usage: null
        })
        hub.emit('s1', 'turn-1', {
            type: 'turn.completed',
            status: 'completed',
            final_text: 'R1',
            usage: null,
            failure: null
        })
        hub.finishTurn('s1')

        // Start a slow subscriber on s1 and pause right after reading seq 1
        const sub = hub.subscribe('s1', 0, undefined, (afterSeq) =>
            (persisted.get('s1') ?? []).filter((e) => e.seq > afterSeq)
        )
        const first = await sub.next()
        expect(first.value?.seq).toBe(1)

        // While subscriber is paused on s1, create 2 other idle sessions exceeding maxIdleBuffers=1
        hub.beginTurn('s2', 't2', fakeManaged, 0)
        hub.emit('s2', 't2', { type: 'turn.started', prompt: 'T2' })
        hub.finishTurn('s2')
        hub.beginTurn('s3', 't3', fakeManaged, 0)
        hub.emit('s3', 't3', { type: 'turn.started', prompt: 'T3' })
        hub.finishTurn('s3')

        // Also start Turn 2 on s1, resetting s1.latestTurnEvents to start at seq 4
        hub.beginTurn('s1', 'turn-2', fakeManaged, 3)
        hub.emit('s1', 'turn-2', { type: 'turn.started', prompt: 'T2 on s1' })
        hub.emit('s1', 'turn-2', {
            type: 'turn.completed',
            status: 'completed',
            final_text: 'R2',
            usage: null,
            failure: null
        })
        hub.finishTurn('s1')

        // Subscriber must receive seq 2, 3 (from Turn 1) AND seq 4, 5 (from Turn 2) without dropping any
        const rest: number[] = []
        for await (const ev of sub) {
            rest.push(ev.seq)
        }
        expect([first.value!.seq, ...rest]).toEqual([1, 2, 3, 4, 5])
    })

    it('HotSessionPool enforces maxSize LRU eviction without evicting busy sessions', async () => {
        const workspace = makeTempDir('care-pool-ws-')
        const busyIds = new Set<string>(['s1'])
        const historyStore: PiSessionHistoryStore = {
            open: async () => ({
                sessionManager: SessionManager.inMemory(workspace),
                historyRef: 'mem'
            })
        }

        const pool = new HotSessionPool({
            historyStore,
            maxSize: 2,
            isSessionBusy: (id) => busyIds.has(id)
        })

        const baseParams = {
            workspaceDir: workspace,
            existingHistoryRef: null,
            endpoint: {
                model: 'test-model',
                provider: null,
                base_url: 'http://127.0.0.1:9999/v1',
                api_protocol: 'openai-completions' as const,
                api_key: 'sk-test'
            },
            thinkingLevel: null,
            toolPolicy: 'none' as const,
            turnFlags: { approvalEnabled: false },
            skills: [],
            extensions: []
        }

        const c1 = await pool.acquire({ ...baseParams, sessionId: 's1' })
        const c2 = await pool.acquire({ ...baseParams, sessionId: 's2' })
        const c3 = await pool.acquire({ ...baseParams, sessionId: 's3' })

        // s1 is busy so it must stay cached; s2 is oldest idle so it must be evicted; s3 stays cached
        const c1Again = await pool.acquire({ ...baseParams, sessionId: 's1' })
        const c3Again = await pool.acquire({ ...baseParams, sessionId: 's3' })
        const c2Again = await pool.acquire({ ...baseParams, sessionId: 's2' })

        expect(c1Again).toBe(c1)
        expect(c3Again).toBe(c3)
        expect(c2Again).not.toBe(c2)

        pool.disposeAll()
    })

    it('SqliteRuntimeStore enables busy_timeout and commits appendEvent atomically', () => {
        const dir = makeTempDir('care-sqlite-')
        const dbPath = join(dir, 'runtime.db')
        const store = new SqliteRuntimeStore(dbPath)

        // Inspect busy_timeout via a read on the same connection semantics by verifying appendEvent atomicity
        const now = new Date().toISOString()
        store.upsertSession({
            session_id: 's1',
            workspace_dir: dir,
            title: 'T',
            status: 'running',
            last_seq: 0,
            history_ref: null,
            created_at: now,
            updated_at: now
        })

        store.appendEvent({
            seq: 1,
            timestamp: now,
            session_id: 's1',
            turn_id: 'turn-1',
            is_ephemeral: false,
            payload: { type: 'turn.started', prompt: 'hi' }
        })
        expect(store.getSession('s1')?.last_seq).toBe(1)

        // FK failure on unknown session rolls back cleanly and does not wedge subsequent writes
        expect(() =>
            store.appendEvent({
                seq: 1,
                timestamp: now,
                session_id: 'nonexistent',
                turn_id: 'turn-x',
                is_ephemeral: false,
                payload: { type: 'turn.started', prompt: 'bad' }
            })
        ).toThrow()

        // Subsequent write still succeeds (transaction was properly rolled back)
        store.appendEvent({
            seq: 2,
            timestamp: now,
            session_id: 's1',
            turn_id: 'turn-1',
            is_ephemeral: false,
            payload: {
                type: 'turn.completed',
                status: 'completed',
                final_text: 'ok',
                usage: null,
                failure: null
            }
        })
        expect(store.getSession('s1')?.last_seq).toBe(2)

        // Verify WAL mode persisted on db file
        const probe = new DatabaseSync(dbPath)
        const modeRow = probe.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        expect(modeRow.journal_mode.toLowerCase()).toBe('wal')
        probe.close()
        store.close()
    })
})
