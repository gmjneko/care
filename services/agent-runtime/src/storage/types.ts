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
    last_seq: number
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
    updateSession(
        sessionId: string,
        patch: {
            status?: SessionStatus
            last_seq?: number
            history_ref?: string | null
            updated_at?: string
        }
    ): void
    deleteSession(sessionId: string): boolean

    appendEvent(event: RuntimeEvent): void
    listSessionEvents(sessionId: string, afterSeq?: number): RuntimeEvent[]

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
    open(params: { sessionId: string; workspaceDir: string; existingRef: string | null }): Promise<{
        sessionManager: SessionManager
        historyRef: string
    }>

    flush?(params: {
        sessionId: string
        historyRef: string
        sessionManager: SessionManager
    }): Promise<void>

    delete?(params: { sessionId: string; historyRef: string | null }): Promise<void>
}
