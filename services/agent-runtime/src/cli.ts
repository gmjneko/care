import { serve } from '@hono/node-server'
import { AgentRuntime } from './agent/runtime.ts'
import { loadServerConfig } from './server/config.ts'
import { createRuntimeApp } from './server/server.ts'
import { runtimeDbPath } from './local/paths.ts'
import { SqliteSessionStore } from './store/sqlite.ts'

async function main(): Promise<void> {
    const config = loadServerConfig()
    const store = new SqliteSessionStore(runtimeDbPath(config.careHome))
    const runtime = new AgentRuntime({
        mode: config.mode,
        careHome: config.careHome,
        allowedExtensionRoots: config.allowedExtensionRoots,
        store
    })
    await runtime.init()

    const app = createRuntimeApp({ config, runtime })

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
        await runtime.shutdown()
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
