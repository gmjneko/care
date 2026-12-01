import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RuntimeEvent, SessionStatus } from '@care/protocol'
import type { RuntimeStore, SessionRecord, UpsertSessionInput } from './types.ts'

interface SessionRow {
    session_id: string
    workspace_dir: string
    title: string
    status: string
    active_run_id: string | null
    last_run_id: string | null
    history_ref: string | null
    created_at: string
    updated_at: string
}

interface EventRow {
    event_json: string
}

export class SqliteRuntimeStore implements RuntimeStore {
    private readonly db: DatabaseSync

    constructor(dbPath: string) {
        if (dbPath !== ':memory:') {
            mkdirSync(dirname(dbPath), { recursive: true })
        }
        this.db = new DatabaseSync(dbPath)
        this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS care_sessions (
        session_id TEXT PRIMARY KEY,
        workspace_dir TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        active_run_id TEXT,
        last_run_id TEXT,
        history_ref TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_care_sessions_updated
        ON care_sessions (updated_at DESC);

      CREATE TABLE IF NOT EXISTS care_session_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (run_id, seq),
        FOREIGN KEY (session_id) REFERENCES care_sessions(session_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_care_session_events_session
        ON care_session_events (session_id, id ASC);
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
          session_id, workspace_dir, title, status, active_run_id, last_run_id,
          history_ref, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          workspace_dir = excluded.workspace_dir,
          title = excluded.title,
          status = excluded.status,
          active_run_id = excluded.active_run_id,
          last_run_id = excluded.last_run_id,
          history_ref = COALESCE(excluded.history_ref, care_sessions.history_ref),
          updated_at = excluded.updated_at`
            )
            .run(
                record.session_id,
                record.workspace_dir,
                record.title,
                record.status,
                record.active_run_id,
                record.last_run_id,
                record.history_ref,
                record.created_at,
                record.updated_at
            )
    }

    public updateSessionStatus(
        sessionId: string,
        patch: {
            status: SessionStatus
            active_run_id?: string | null
            last_run_id?: string | null
            history_ref?: string | null
            updated_at?: string
        }
    ): void {
        const current = this.getSession(sessionId)
        if (!current) return
        this.db
            .prepare(
                `UPDATE care_sessions
         SET status = ?, active_run_id = ?, last_run_id = ?, history_ref = ?, updated_at = ?
         WHERE session_id = ?`
            )
            .run(
                patch.status,
                patch.active_run_id !== undefined ? patch.active_run_id : current.active_run_id,
                patch.last_run_id !== undefined ? patch.last_run_id : current.last_run_id,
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
        this.db
            .prepare(
                `INSERT OR IGNORE INTO care_session_events (
          session_id, run_id, seq, event_json, created_at
        ) VALUES (?, ?, ?, ?, ?)`
            )
            .run(event.session_id, event.run_id, event.seq, JSON.stringify(event), event.timestamp)
    }

    public listSessionEvents(sessionId: string): RuntimeEvent[] {
        const rows = this.db
            .prepare(
                'SELECT event_json FROM care_session_events WHERE session_id = ? ORDER BY id ASC'
            )
            .all(sessionId) as unknown as EventRow[]
        return rows.map((row) => JSON.parse(row.event_json) as RuntimeEvent)
    }

    public reconcileInterruptedSessions(nowIso = new Date().toISOString()): number {
        const stale = this.db
            .prepare(
                `SELECT * FROM care_sessions
         WHERE status IN ('running', 'waiting_interaction') OR active_run_id IS NOT NULL`
            )
            .all() as unknown as SessionRow[]

        for (const row of stale) {
            if (row.active_run_id) {
                const lastSeqRow = this.db
                    .prepare('SELECT MAX(seq) AS max_seq FROM care_session_events WHERE run_id = ?')
                    .get(row.active_run_id) as { max_seq: number | null } | undefined
                const nextSeq = (lastSeqRow?.max_seq ?? 0) + 1
                const abortEvent: RuntimeEvent = {
                    seq: nextSeq,
                    timestamp: nowIso,
                    run_id: row.active_run_id,
                    session_id: row.session_id,
                    is_ephemeral: false,
                    payload: {
                        type: 'run.completed',
                        status: 'aborted',
                        final_text: '',
                        usage: null,
                        failure: {
                            failure_class: 'transport_error',
                            message: 'Runtime restarted before the previous run completed.',
                            code: 'runtime_restarted',
                            retryable: true
                        }
                    }
                }
                this.appendEvent(abortEvent)
            }

            this.db
                .prepare(
                    `UPDATE care_sessions
           SET status = 'aborted', active_run_id = NULL, updated_at = ?
           WHERE session_id = ?`
                )
                .run(nowIso, row.session_id)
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
        active_run_id: row.active_run_id,
        last_run_id: row.last_run_id,
        history_ref: row.history_ref,
        created_at: row.created_at,
        updated_at: row.updated_at
    }
}
