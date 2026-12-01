import type { SessionManager } from '@mariozechner/pi-coding-agent'
import type { RuntimeEvent, SessionStatus, SessionSummary } from '@care/protocol'

export interface SessionRecord extends SessionSummary {
    /** Storage handle for the underlying Pi session history (file path in Strategy A, or opaque key in Strategy B). */
    history_ref: string | null
}

export interface UpsertSessionInput {
    session_id: string
    workspace_dir: string
    title: string
    status: SessionStatus
    active_run_id: string | null
    last_run_id: string | null
    history_ref: string | null
    created_at: string
    updated_at: string
}

/**
 * Application-level persistence for session metadata and non-ephemeral canonical events.
 * Local mode uses Node native SQLite; cloud mode can swap in PostgreSQL / API store.
 */
export interface RuntimeStore {
    getSession(sessionId: string): SessionRecord | null
    listSessions(options?: { workspaceDir?: string | null; limit?: number }): SessionRecord[]
    upsertSession(record: UpsertSessionInput): void
    updateSessionStatus(
        sessionId: string,
        patch: {
            status: SessionStatus
            active_run_id?: string | null
            last_run_id?: string | null
            history_ref?: string | null
            updated_at?: string
        }
    ): void
    deleteSession(sessionId: string): boolean

    appendEvent(event: RuntimeEvent): void
    listSessionEvents(sessionId: string): RuntimeEvent[]

    /** Marks stale `running` / `waiting_interaction` sessions from a previous crash as `aborted`. */
    reconcileInterruptedSessions(nowIso?: string): number

    close(): void
}

/**
 * Pluggable persistence boundary for Pi's native conversation tree (`SessionManager`).
 *
 * Strategy A (default local): `FileSessionHistoryStore` writes standard JSONL files under
 * `~/.care/sessions/<sessionId>.jsonl` via `SessionManager.open()`.
 *
 * Strategy B (cloud / unified DB): implement this interface over `SessionManager.inMemory()`
 * and serialize/hydrate entries directly from SQLite/PostgreSQL/OSS without touching local files.
 */
export interface PiSessionHistoryStore {
    /**
     * Prepare a `SessionManager` instance for the given session.
     * Returns both the manager passed into `createAgentSession` and an opaque `historyRef`
     * stored alongside the session record.
     */
    open(params: { sessionId: string; workspaceDir: string; existingRef: string | null }): Promise<{
        sessionManager: SessionManager
        historyRef: string
    }>

    /**
     * Optional flush hook invoked after a turn settles (no-op for Strategy A file-backed
     * SessionManager; persists in-memory JSONL entries to DB/OSS in Strategy B).
     */
    flush?(params: {
        sessionId: string
        historyRef: string
        sessionManager: SessionManager
    }): Promise<void>

    /** Optional cleanup hook invoked when a session is deleted. */
    delete?(params: { sessionId: string; historyRef: string | null }): Promise<void>
}
