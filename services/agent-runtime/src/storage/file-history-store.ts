import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { SessionManager } from '@mariozechner/pi-coding-agent'
import { sessionsDirPath } from '../paths.ts'
import type { PiSessionHistoryStore } from './types.ts'

/**
 * Strategy A: stores Pi's native append-only session trees as `.jsonl` files under
 * `<CARE_HOME>/sessions/`.
 *
 * Implements `PiSessionHistoryStore` so cloud deployments can later swap in a Strategy B
 * implementation backed by SQLite / PostgreSQL / OSS without changing SessionService or PiSessionFactory.
 */
export class FileSessionHistoryStore implements PiSessionHistoryStore {
    private readonly sessionsDir: string

    constructor(careHome?: string) {
        this.sessionsDir = sessionsDirPath(careHome)
    }

    public async open(params: {
        sessionId: string
        workspaceDir: string
        existingRef: string | null
    }): Promise<{ sessionManager: SessionManager; historyRef: string }> {
        mkdirSync(this.sessionsDir, { recursive: true })

        if (params.existingRef && existsSync(params.existingRef)) {
            const sessionManager = SessionManager.open(
                params.existingRef,
                this.sessionsDir,
                params.workspaceDir
            )
            return {
                sessionManager,
                historyRef: sessionManager.getSessionFile() ?? params.existingRef
            }
        }

        const sessionManager = SessionManager.create(params.workspaceDir, this.sessionsDir)
        const sessionFile = sessionManager.getSessionFile()
        if (!sessionFile) {
            throw new Error('FileSessionHistoryStore expected a persisted session file path')
        }
        return {
            sessionManager,
            historyRef: sessionFile
        }
    }

    public async delete(params: { sessionId: string; historyRef: string | null }): Promise<void> {
        if (params.historyRef && existsSync(params.historyRef)) {
            try {
                unlinkSync(params.historyRef)
            } catch {
                // Ignore cleanup failures for already-removed files
            }
        }
    }
}
