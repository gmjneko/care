import { SessionManager, type FileEntry, type SessionEntry } from '@earendil-works/pi-coding-agent'
import type { PiSessionEntry } from '@care/protocol'
import type { SessionStore } from './types.ts'

interface SessionManagerInternals {
    fileEntries: FileEntry[]
    _buildIndex(): void
    _persist(entry: SessionEntry): void
}

export interface DbBackedSessionManager {
    sessionManager: SessionManager
    /** Start writing buffered and subsequent entries into the database. */
    enablePersistence: () => void
    /** Await all queued database writes and surface any persistence failure. */
    flush: () => Promise<void>
}

/**
 * Hydrates an in-memory `pi-sdk` `SessionManager` from `SessionStore` rows and routes
 * every appended `SessionEntry` directly into SQLite / MySQL — zero `.jsonl` files touched.
 */
export function createDbSessionManager(params: {
    sessionId: string
    workspaceDir: string
    existingEntries: readonly PiSessionEntry[]
    leafId: string | null
    store: SessionStore
}): DbBackedSessionManager {
    const { sessionId, workspaceDir, existingEntries, leafId, store } = params

    const sessionManager = SessionManager.inMemory(workspaceDir)
    sessionManager.newSession({ id: sessionId })

    const internal = sessionManager as unknown as SessionManagerInternals

    // Hydrate exact tree entries (preserving id, parentId, timestamp, compaction anchors, etc.)
    if (existingEntries.length > 0) {
        const header = internal.fileEntries[0]
        internal.fileEntries = [header, ...(existingEntries as unknown as SessionEntry[])]
        internal._buildIndex()
        if (leafId && sessionManager.getEntry(leafId)) {
            sessionManager.branch(leafId)
        }
    }

    let enabled = false
    const bufferedOps: Array<() => Promise<void>> = []
    let writeChain: Promise<void> = Promise.resolve()
    let writeError: unknown = null

    const enqueue = (op: () => Promise<void>): void => {
        if (!enabled) {
            bufferedOps.push(op)
            return
        }
        writeChain = writeChain.then(op).catch((err) => {
            if (!writeError) {
                writeError = err
            }
        })
    }

    // Intercept every SessionManager append* mutation (messages, compaction, model/thinking changes, custom entries, etc.)
    internal._persist = (entry: SessionEntry): void => {
        const cloned = structuredClone(entry) as unknown as PiSessionEntry
        enqueue(async () => {
            await store.appendEntry(sessionId, cloned)
        })
    }

    // Keep leaf_id in sync if extensions or callers navigate the session tree
    const origBranch = sessionManager.branch.bind(sessionManager)
    sessionManager.branch = (branchFromId: string): void => {
        origBranch(branchFromId)
        enqueue(async () => {
            await store.updateSession(sessionId, { leaf_id: branchFromId })
        })
    }

    const origResetLeaf = sessionManager.resetLeaf.bind(sessionManager)
    sessionManager.resetLeaf = (): void => {
        origResetLeaf()
        enqueue(async () => {
            await store.updateSession(sessionId, { leaf_id: null })
        })
    }

    return {
        sessionManager,
        enablePersistence: () => {
            if (enabled) return
            enabled = true
            while (bufferedOps.length > 0) {
                const op = bufferedOps.shift()!
                writeChain = writeChain.then(op).catch((err) => {
                    if (!writeError) {
                        writeError = err
                    }
                })
            }
        },
        flush: async () => {
            await writeChain
            if (writeError) {
                const err = writeError
                writeError = null
                throw err
            }
        }
    }
}
