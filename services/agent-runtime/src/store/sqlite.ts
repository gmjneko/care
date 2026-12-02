import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { PiSessionEntry, SessionStatus, StoredSessionEntry } from '@care/protocol'
import type { SessionRecord, SessionStore } from './types.ts'

interface SessionRow {
    session_id: string
    workspace_dir: string
    title: string
    status: string
    leaf_id: string | null
    created_at: string
    updated_at: string
}

interface EntryRow {
    seq: number
    payload_json: string
}

export class SqliteSessionStore implements SessionStore {
    private readonly db: DatabaseSync
    private readonly insertEntryStmt: StatementSync
    private readonly advanceLeafStmt: StatementSync

    constructor(dbPath: string) {
        if (dbPath !== ':memory:') {
            mkdirSync(dirname(dbPath), { recursive: true })
        }
        this.db = new DatabaseSync(dbPath)
        this.db.exec(
            'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;'
        )
        this.ensureSchema()
        this.insertEntryStmt = this.db.prepare(
            `INSERT INTO session_entries (
                session_id, entry_id, parent_id, type, payload_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        this.advanceLeafStmt = this.db.prepare(
            `UPDATE sessions
             SET leaf_id = ?, updated_at = ?
             WHERE session_id = ?`
        )
    }

    private ensureSchema(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                session_id TEXT PRIMARY KEY,
                workspace_dir TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                leaf_id TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_updated
                ON sessions (updated_at DESC);

            CREATE TABLE IF NOT EXISTS session_entries (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                entry_id TEXT NOT NULL,
                parent_id TEXT,
                type TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE (session_id, entry_id),
                FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_session_entries_session_seq
                ON session_entries (session_id, seq ASC);
        `)
    }

    public async getSession(sessionId: string): Promise<SessionRecord | null> {
        const row = this.db
            .prepare('SELECT * FROM sessions WHERE session_id = ?')
            .get(sessionId) as SessionRow | undefined
        return row ? mapSessionRow(row) : null
    }

    public async listSessions(options?: {
        workspaceDir?: string | null
        limit?: number
    }): Promise<SessionRecord[]> {
        const limit = Math.max(1, Math.min(200, options?.limit ?? 50))
        const rows = options?.workspaceDir
            ? (this.db
                  .prepare(
                      'SELECT * FROM sessions WHERE workspace_dir = ? ORDER BY updated_at DESC LIMIT ?'
                  )
                  .all(options.workspaceDir, limit) as unknown as SessionRow[])
            : (this.db
                  .prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?')
                  .all(limit) as unknown as SessionRow[])
        return rows.map(mapSessionRow)
    }

    public async upsertSession(record: SessionRecord): Promise<void> {
        this.db
            .prepare(
                `INSERT INTO sessions (
                    session_id, workspace_dir, title, status, leaf_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    workspace_dir = excluded.workspace_dir,
                    title = excluded.title,
                    status = excluded.status,
                    leaf_id = COALESCE(excluded.leaf_id, sessions.leaf_id),
                    updated_at = excluded.updated_at`
            )
            .run(
                record.session_id,
                record.workspace_dir,
                record.title,
                record.status,
                record.leaf_id,
                record.created_at,
                record.updated_at
            )
    }

    public async updateSession(
        sessionId: string,
        patch: {
            status?: SessionStatus
            title?: string
            leaf_id?: string | null
            updated_at?: string
        }
    ): Promise<void> {
        const current = await this.getSession(sessionId)
        if (!current) return
        this.db
            .prepare(
                `UPDATE sessions
                 SET status = ?, title = ?, leaf_id = ?, updated_at = ?
                 WHERE session_id = ?`
            )
            .run(
                patch.status ?? current.status,
                patch.title ?? current.title,
                patch.leaf_id !== undefined ? patch.leaf_id : current.leaf_id,
                patch.updated_at ?? new Date().toISOString(),
                sessionId
            )
    }

    public async deleteSession(sessionId: string): Promise<boolean> {
        const result = this.db
            .prepare('DELETE FROM sessions WHERE session_id = ?')
            .run(sessionId)
        return Number(result.changes) > 0
    }

    public async appendEntry(sessionId: string, entry: PiSessionEntry): Promise<number> {
        this.db.exec('BEGIN IMMEDIATE')
        try {
            const res = this.insertEntryStmt.run(
                sessionId,
                entry.id,
                entry.parentId,
                entry.type,
                JSON.stringify(entry),
                entry.timestamp
            )
            this.advanceLeafStmt.run(entry.id, entry.timestamp, sessionId)
            this.db.exec('COMMIT')
            return Number(res.lastInsertRowid)
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
    }

    public async listEntries(
        sessionId: string,
        options?: { afterSeq?: number; beforeSeq?: number }
    ): Promise<StoredSessionEntry[]> {
        const afterSeq = Math.max(0, options?.afterSeq ?? 0)
        const rows =
            options?.beforeSeq !== undefined
                ? (this.db
                      .prepare(
                          `SELECT seq, payload_json FROM session_entries
                           WHERE session_id = ? AND seq > ? AND seq <= ?
                           ORDER BY seq ASC`
                      )
                      .all(sessionId, afterSeq, options.beforeSeq) as unknown as EntryRow[])
                : (this.db
                      .prepare(
                          `SELECT seq, payload_json FROM session_entries
                           WHERE session_id = ? AND seq > ?
                           ORDER BY seq ASC`
                      )
                      .all(sessionId, afterSeq) as unknown as EntryRow[])
        return rows.map((row) => ({
            seq: Number(row.seq),
            entry: JSON.parse(row.payload_json) as PiSessionEntry
        }))
    }

    public async getLastEntrySeq(sessionId: string): Promise<number> {
        const row = this.db
            .prepare('SELECT MAX(seq) AS max_seq FROM session_entries WHERE session_id = ?')
            .get(sessionId) as { max_seq: number | null } | undefined
        return Number(row?.max_seq ?? 0)
    }

    public async reconcileInterruptedSessions(nowIso = new Date().toISOString()): Promise<number> {
        const res = this.db
            .prepare(
                `UPDATE sessions
                 SET status = 'aborted', updated_at = ?
                 WHERE status IN ('running', 'waiting_interaction')`
            )
            .run(nowIso)
        return Number(res.changes)
    }

    public close(): void {
        this.db.close()
    }
}

function mapSessionRow(row: SessionRow): SessionRecord {
    return {
        session_id: row.session_id,
        workspace_dir: row.workspace_dir,
        title: row.title,
        status: row.status as SessionStatus,
        leaf_id: row.leaf_id,
        created_at: row.created_at,
        updated_at: row.updated_at
    }
}
