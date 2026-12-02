import { resolve } from 'node:path'
import { RuntimeModeSchema, type RuntimeMode } from '@care/protocol'
import { InvalidInputError } from './errors.ts'

export interface ServerConfig {
    mode: RuntimeMode
    host: string
    port: number
    authToken: string | null
    careHome?: string
    corsOrigins: string[]
    allowedExtensionRoots: string[]
    sseKeepaliveMs: number
    version: string
}

export function loadServerConfig(
    argv: readonly string[] = process.argv.slice(2),
    env: NodeJS.ProcessEnv = process.env
): ServerConfig {
    let modeRaw = env.MODE?.trim() || 'local'
    let host = env.HOST?.trim() || '127.0.0.1'
    let portRaw = env.PORT?.trim() || '8765'

    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i]
        if (arg === '--mode' && argv[i + 1]) {
            modeRaw = argv[++i]
        } else if (arg === '--host' && argv[i + 1]) {
            host = argv[++i]
        } else if (arg === '--port' && argv[i + 1]) {
            portRaw = argv[++i]
        }
    }

    const parsedMode = RuntimeModeSchema.safeParse(modeRaw)
    if (!parsedMode.success) {
        throw new InvalidInputError(`Invalid MODE '${modeRaw}'. Expected 'local' or 'cloud'.`)
    }

    const port = Number.parseInt(portRaw, 10)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new InvalidInputError(`Invalid PORT '${portRaw}'`)
    }

    const corsRaw = env.CARE_CORS_ORIGINS?.trim()
    const corsOrigins = corsRaw
        ? corsRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
        : ['http://localhost:5173', 'http://127.0.0.1:5173', 'null']

    const extRootsRaw = env.CARE_ALLOWED_EXTENSION_ROOTS?.trim()
    const allowedExtensionRoots = extRootsRaw
        ? extRootsRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => resolve(s))
        : []

    const keepaliveRaw = Number.parseFloat(env.SSE_KEEPALIVE_MS ?? '15000')
    const sseKeepaliveMs =
        Number.isFinite(keepaliveRaw) && keepaliveRaw >= 1000 ? Math.round(keepaliveRaw) : 15_000

    return {
        mode: parsedMode.data,
        host,
        port,
        authToken: env.RUNTIME_AUTH_TOKEN?.trim() || null,
        careHome: env.CARE_HOME?.trim() || undefined,
        corsOrigins,
        allowedExtensionRoots,
        sseKeepaliveMs,
        version: '0.1.0'
    }
}
