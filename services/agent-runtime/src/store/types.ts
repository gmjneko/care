import type { PiSessionEntry, SessionStatus, StoredSessionEntry } from '@care/protocol'

export interface SessionRecord {
    session_id: string
    workspace_dir: string
    title: string
    status: SessionStatus
    leaf_id: string | null
    created_at: string
    updated_at: string
}

/**
 * Single-source-of-truth session persistence interface.
 * Fully async so SQLite (local) and MySQL / PostgreSQL (server/cloud) are drop-in implementations.
 * Replaces Pi's `.jsonl` files and eliminates any duplicate event table.
 */
export interface SessionStore {
    getSession(sessionId: string): Promise<SessionRecord | null>
    listSessions(options?: {
        workspaceDir?: string | null
        limit?: number
    }): Promise<SessionRecord[]>
    upsertSession(record: SessionRecord): Promise<void>
    updateSession(
        sessionId: string,
        patch: {
            status?: SessionStatus
            title?: string
            leaf_id?: string | null
            updated_at?: string
        }
    ): Promise<void>
    deleteSession(sessionId: string): Promise<boolean>

    appendEntry(sessionId: string, entry: PiSessionEntry): Promise<number>
    listEntries(
        sessionId: string,
        options?: { afterSeq?: number; beforeSeq?: number }
    ): Promise<StoredSessionEntry[]>
    getLastEntrySeq(sessionId: string): Promise<number>

    /** Marks stale `running` / `waiting_interaction` sessions from a previous crash as `aborted`. */
    reconcileInterruptedSessions(nowIso?: string): Promise<number>

    close(): Promise<void> | void
}
