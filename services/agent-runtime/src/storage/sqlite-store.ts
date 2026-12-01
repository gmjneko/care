import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { RuntimeEvent, SessionStatus } from '@care/protocol'
import type { RuntimeStore, SessionRecord, UpsertSessionInput } from './types.ts'

interface SessionRow {
    session_id: string
    workspace_dir: string
    title: string
    status: string
    last_seq: number
    history_ref: string | null
    created_at: string
    updated_at: string
}

interface EventRow {
    event_json: string
}

export class SqliteRuntimeStore implements RuntimeStore {
    private readonly db: DatabaseSync
    private readonly insertEventStmt: StatementSync
    private readonly advanceSessionSeqStmt: StatementSync

    constructor(dbPath: string) {
        if (dbPath !== ':memory:') {
            mkdirSync(dirname(dbPath), { recursive: true })
        }
        this.db = new DatabaseSync(dbPath)
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
        this.ensureSchema()
        this.insertEventStmt = this.db.prepare(
            `INSERT OR IGNORE INTO care_session_events (
                session_id, turn_id, seq, event_json, created_at
            ) VALUES (?, ?, ?, ?, ?)`
        )
        this.advanceSessionSeqStmt = this.db.prepare(
            `UPDATE care_sessions
             SET last_seq = MAX(last_seq, ?), updated_at = ?
             WHERE session_id = ?`
        )
    }

    private ensureSchema(): void {
        const cols = this.db.prepare('PRAGMA table_info(care_sessions)').all() as Array<{
            name?: string
        }>
        if (cols.length > 0 && !cols.some((c) => c.name === 'last_seq')) {
            // Reset pre-v2 development tables whose schema used run_id instead of session-level seq.
            this.db.exec(
                'DROP TABLE IF EXISTS care_session_events; DROP TABLE IF EXISTS care_sessions;'
            )
        }

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS care_sessions (
                session_id TEXT PRIMARY KEY,
                workspace_dir TEXT NOT NULL,
                title TEXT NOT NULL,
                status TEXT NOT NULL,
                last_seq INTEGER NOT NULL DEFAULT 0,
                history_ref TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_care_sessions_updated
                ON care_sessions (updated_at DESC);

            CREATE TABLE IF NOT EXISTS care_session_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                turn_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                event_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                UNIQUE (session_id, seq),
                FOREIGN KEY (session_id) REFERENCES care_sessions(session_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_care_session_events_session
                ON care_session_events (session_id, seq ASC);
        `)
    }

    public getSession(sessionId: string): SessionRecord | null {
        const row = this.db
            .prepare('SELECT * FROM care_sessions WHERE session_id = ?')
            .get(sessionId) as SessionRow | undefined
        return row ? mapSessionRow(row) : null
    }

    public listSessions(options?: {
        workspaceDir?: string | null
        limit?: number
    }): SessionRecord[] {
        const limit = Math.max(1, Math.min(200, options?.limit ?? 50))
        const rows = options?.workspaceDir
            ? (this.db
                  .prepare(
                      'SELECT * FROM care_sessions WHERE workspace_dir = ? ORDER BY updated_at DESC LIMIT ?'
                  )
                  .all(options.workspaceDir, limit) as unknown as SessionRow[])
            : (this.db
                  .prepare('SELECT * FROM care_sessions ORDER BY updated_at DESC LIMIT ?')
                  .all(limit) as unknown as SessionRow[])
        return rows.map(mapSessionRow)
    }

    public upsertSession(record: UpsertSessionInput): void {
        this.db
            .prepare(
                `INSERT INTO care_sessions (
                    session_id, workspace_dir, title, status, last_seq,
                    history_ref, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(session_id) DO UPDATE SET
                    workspace_dir = excluded.workspace_dir,
                    title = excluded.title,
                    status = excluded.status,
                    last_seq = MAX(care_sessions.last_seq, excluded.last_seq),
                    history_ref = COALESCE(excluded.history_ref, care_sessions.history_ref),
                    updated_at = excluded.updated_at`
            )
            .run(
                record.session_id,
                record.workspace_dir,
                record.title,
                record.status,
                record.last_seq,
                record.history_ref,
                record.created_at,
                record.updated_at
            )
    }

    public updateSession(
        sessionId: string,
        patch: {
            status?: SessionStatus
            last_seq?: number
            history_ref?: string | null
            updated_at?: string
        }
    ): void {
        const current = this.getSession(sessionId)
        if (!current) return
        this.db
            .prepare(
                `UPDATE care_sessions
                 SET status = ?, last_seq = ?, history_ref = ?, updated_at = ?
                 WHERE session_id = ?`
            )
            .run(
                patch.status ?? current.status,
                patch.last_seq !== undefined
                    ? Math.max(current.last_seq, patch.last_seq)
                    : current.last_seq,
                patch.history_ref !== undefined ? patch.history_ref : current.history_ref,
                patch.updated_at ?? new Date().toISOString(),
                sessionId
            )
    }

    public deleteSession(sessionId: string): boolean {
        const result = this.db
            .prepare('DELETE FROM care_sessions WHERE session_id = ?')
            .run(sessionId)
        return Number(result.changes) > 0
    }

    public appendEvent(event: RuntimeEvent): void {
        if (event.is_ephemeral) return
        this.db.exec('BEGIN IMMEDIATE')
        try {
            this.insertEventStmt.run(
                event.session_id,
                event.turn_id,
                event.seq,
                JSON.stringify(event),
                event.timestamp
            )
            this.advanceSessionSeqStmt.run(event.seq, event.timestamp, event.session_id)
            this.db.exec('COMMIT')
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
    }

    public listSessionEvents(sessionId: string, afterSeq = 0): RuntimeEvent[] {
        const rows = this.db
            .prepare(
                'SELECT event_json FROM care_session_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC'
            )
            .all(sessionId, Math.max(0, afterSeq)) as unknown as EventRow[]
        return rows.map((row) => JSON.parse(row.event_json) as RuntimeEvent)
    }

    public reconcileInterruptedSessions(nowIso = new Date().toISOString()): number {
        const stale = this.db
            .prepare(
                `SELECT * FROM care_sessions
                 WHERE status IN ('running', 'waiting_interaction')`
            )
            .all() as unknown as SessionRow[]

        for (const row of stale) {
            const lastEventRow = this.db
                .prepare(
                    'SELECT turn_id, seq FROM care_session_events WHERE session_id = ? ORDER BY seq DESC LIMIT 1'
                )
                .get(row.session_id) as { turn_id: string; seq: number } | undefined

            const nextSeq = Math.max(row.last_seq, lastEventRow?.seq ?? 0) + 1
            const abortEvent: RuntimeEvent = {
                seq: nextSeq,
                timestamp: nowIso,
                session_id: row.session_id,
                turn_id: lastEventRow?.turn_id ?? 'turn-reconciled',
                is_ephemeral: false,
                payload: {
                    type: 'turn.completed',
                    status: 'aborted',
                    final_text: '',
                    usage: null,
                    failure: {
                        failure_class: 'transport_error',
                        message: 'Runtime restarted before the previous turn completed.',
                        code: 'runtime_restarted',
                        retryable: true
                    }
                }
            }
            this.appendEvent(abortEvent)

            this.db
                .prepare(
                    `UPDATE care_sessions
                     SET status = 'aborted', last_seq = ?, updated_at = ?
                     WHERE session_id = ?`
                )
                .run(nextSeq, nowIso, row.session_id)
        }

        return stale.length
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
        last_seq: Number(row.last_seq ?? 0),
        history_ref: row.history_ref,
        created_at: row.created_at,
        updated_at: row.updated_at
    }
}
