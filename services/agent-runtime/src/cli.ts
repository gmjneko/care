import { serve } from '@hono/node-server'
import { loadServerConfig } from './config.ts'
import { runtimeDbPath } from './paths.ts'
import { SessionService } from './runtime/session-service.ts'
import { createRuntimeApp } from './server.ts'
import { FileSessionHistoryStore } from './storage/file-history-store.ts'
import { SqliteRuntimeStore } from './storage/sqlite-store.ts'

async function main(): Promise<void> {
    const config = loadServerConfig()
    const store = new SqliteRuntimeStore(runtimeDbPath(config.careHome))
    const historyStore = new FileSessionHistoryStore(config.careHome)
    const sessionService = new SessionService({
        mode: config.mode,
        careHome: config.careHome,
        allowedExtensionRoots: config.allowedExtensionRoots,
        store,
        historyStore
    })

    const app = createRuntimeApp({ config, sessionService })

    const server = serve(
        {
            fetch: app.fetch,
            hostname: config.host,
            port: config.port
        },
        (info) => {
            console.log(
                `[care-runtime] Listening on http://${config.host}:${info.port} (mode=${config.mode}, engine=pi-sdk)`
            )
        }
    )

    let shuttingDown = false
    const handleShutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return
        shuttingDown = true
        console.log(`[care-runtime] Received ${signal}, shutting down...`)
        await sessionService.shutdown()
        server.close(() => {
            process.exit(0)
        })
        setTimeout(() => process.exit(0), 2000).unref()
    }

    process.on('SIGINT', () => void handleShutdown('SIGINT'))
    process.on('SIGTERM', () => void handleShutdown('SIGTERM'))
}

main().catch((err) => {
    console.error('[care-runtime] Fatal startup error:', err)
    process.exit(1)
})
