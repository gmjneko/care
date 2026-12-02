import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import {
    MessageControlRequestSchema,
    RespondInteractionRequestSchema,
    StartSessionRequestSchema,
    type HealthResponse
} from '@care/protocol'
import { ZodError } from 'zod'
import type { AgentRuntime } from '../agent/runtime.ts'
import {
    loadLocalSettings,
    mergeSettingsUpdate,
    saveLocalSettings,
    toSettingsResponse
} from '../local/settings.ts'
import { discoverLocalSkills } from '../local/skills.ts'
import type { ServerConfig } from './config.ts'
import { InvalidInputError, RuntimeAppError, UnauthorizedError } from './errors.ts'

export interface CreateRuntimeAppOptions {
    config: ServerConfig
    runtime: AgentRuntime
}

function safeTokenEquals(actual: string, expected: string): boolean {
    const a = Buffer.from(actual, 'utf-8')
    const b = Buffer.from(expected, 'utf-8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
}

function parseOptionalSeq(raw: string | undefined, name: string): number | undefined {
    if (raw === undefined || raw.trim() === '') return undefined
    const parsed = Number.parseInt(raw.trim(), 10)
    if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
        throw new InvalidInputError(`Invalid ${name} '${raw}': expected a non-negative integer`)
    }
    return parsed
}

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
    try {
        return await c.req.json()
    } catch {
        throw new InvalidInputError('Request body must be valid JSON')
    }
}

export function createRuntimeApp({ config, runtime }: CreateRuntimeAppOptions): Hono {
    const app = new Hono()

    app.use(
        '*',
        cors({
            origin: (origin) => {
                if (!origin) return config.corsOrigins[0] ?? '*'
                if (config.corsOrigins.includes('*') || config.corsOrigins.includes(origin)) {
                    return origin
                }
                return ''
            },
            allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
            allowHeaders: ['Authorization', 'Content-Type', 'Last-Event-ID'],
            exposeHeaders: ['Content-Type']
        })
    )

    app.onError((err, c) => {
        if (err instanceof RuntimeAppError) {
            return c.json(
                { error: { code: err.code, message: err.message } },
                err.statusCode as 400 | 401 | 404 | 409
            )
        }
        if (err instanceof ZodError) {
            const msg = err.issues
                .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
                .join('; ')
            return c.json({ error: { code: 'validation_error', message: msg } }, 422)
        }
        const message = err instanceof Error ? err.message : String(err)
        return c.json({ error: { code: 'internal_error', message } }, 500)
    })

    app.get('/healthz', (c) => {
        const body: HealthResponse = {
            status: 'ok',
            mode: config.mode,
            version: config.version,
            engine: 'pi-sdk'
        }
        return c.json(body)
    })

    app.use('*', async (c, next) => {
        if (c.req.path === '/healthz' || c.req.method === 'OPTIONS') {
            return next()
        }
        if (config.authToken) {
            const auth = c.req.header('Authorization') ?? ''
            const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
            if (!match || !safeTokenEquals(match[1], config.authToken)) {
                throw new UnauthorizedError('Missing or invalid Bearer token')
            }
        }
        return next()
    })

    // --- Sessions ---
    app.get('/sessions', async (c) => {
        const workspaceDir = c.req.query('workspace_dir') ?? null
        const limitRaw = c.req.query('limit')
        let limit = 50
        if (limitRaw !== undefined) {
            const parsed = Number.parseInt(limitRaw, 10)
            if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
                throw new InvalidInputError('limit must be an integer between 1 and 200')
            }
            limit = parsed
        }
        return c.json(await runtime.list({ workspaceDir, limit }))
    })

    app.get('/sessions/:sessionId', async (c) => {
        return c.json(await runtime.get(c.req.param('sessionId')))
    })

    app.delete('/sessions/:sessionId', async (c) => {
        await runtime.delete(c.req.param('sessionId'))
        return c.body(null, 204)
    })

    app.get('/sessions/:sessionId/entries', async (c) => {
        const afterSeq = parseOptionalSeq(c.req.query('after_seq'), 'after_seq')
        const beforeSeq = parseOptionalSeq(c.req.query('before_seq'), 'before_seq')
        return c.json(
            await runtime.getEntries(c.req.param('sessionId'), { afterSeq, beforeSeq })
        )
    })

    app.get('/sessions/:sessionId/stream', async (c) => {
        const sessionId = c.req.param('sessionId')
        const afterSeq =
            parseOptionalSeq(c.req.query('after_seq') ?? c.req.header('Last-Event-ID'), 'after_seq') ??
            0
        const controller = new AbortController()
        const stream = await runtime.subscribe(sessionId, afterSeq, controller.signal)

        return streamSSE(c, async (sse) => {
            sse.onAbort(() => controller.abort())
            const keepalive = setInterval(() => {
                if (!controller.signal.aborted) {
                    void sse.write(': keepalive\n\n').catch(() => controller.abort())
                }
            }, config.sseKeepaliveMs)

            try {
                for await (const ev of stream) {
                    if (controller.signal.aborted) break
                    await sse.writeSSE({
                        id: String(ev.seq),
                        event: ev.event.type,
                        data: JSON.stringify(ev)
                    })
                }
            } finally {
                clearInterval(keepalive)
            }
        })
    })

    app.post('/sessions/:sessionId/start', async (c) => {
        const parsed = StartSessionRequestSchema.parse(await readJsonBody(c))
        const accepted = await runtime.start(c.req.param('sessionId'), parsed)
        return c.json(accepted, 202)
    })

    app.post('/sessions/:sessionId/steer', async (c) => {
        const body = MessageControlRequestSchema.parse(await readJsonBody(c))
        await runtime.steer(c.req.param('sessionId'), body.message)
        return c.body(null, 204)
    })

    app.post('/sessions/:sessionId/follow-up', async (c) => {
        const body = MessageControlRequestSchema.parse(await readJsonBody(c))
        await runtime.followUp(c.req.param('sessionId'), body.message)
        return c.body(null, 204)
    })

    app.post('/sessions/:sessionId/abort', async (c) => {
        await runtime.abort(c.req.param('sessionId'))
        return c.body(null, 204)
    })

    app.post('/sessions/:sessionId/interactions', async (c) => {
        const body = RespondInteractionRequestSchema.parse(await readJsonBody(c))
        await runtime.respondInteraction(c.req.param('sessionId'), body.response)
        return c.body(null, 204)
    })

    // --- Discovery & Local Settings ---
    app.get('/skills', (c) => {
        const workspaceDir = c.req.query('workspace_dir') ?? null
        const configuredSkills =
            config.mode === 'local' ? loadLocalSettings(config.careHome).skills : []
        return c.json(
            discoverLocalSkills({
                careHome: config.careHome,
                workspaceDir,
                configuredSkills
            })
        )
    })

    const requireLocalMode = (): void => {
        if (config.mode !== 'local') {
            throw new InvalidInputError('Local settings API is only supported in local mode')
        }
    }

    app.get('/settings', (c) => {
        requireLocalMode()
        return c.json(toSettingsResponse(loadLocalSettings(config.careHome)))
    })

    app.put('/settings', async (c) => {
        requireLocalMode()
        const raw = await readJsonBody(c)
        const existing = loadLocalSettings(config.careHome)
        const updated = mergeSettingsUpdate(existing, raw)
        saveLocalSettings(updated, config.careHome)
        return c.json(toSettingsResponse(updated))
    })

    return app
}
