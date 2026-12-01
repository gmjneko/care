import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { streamSSE } from 'hono/streaming'
import {
    MessageControlRequestSchema,
    PromptSessionRequestSchema,
    RespondInteractionRequestSchema,
    type HealthResponse
} from '@care/protocol'
import { ZodError } from 'zod'
import type { ServerConfig } from './config.ts'
import { InvalidInputError, RuntimeAppError, UnauthorizedError } from './errors.ts'
import { redactSensitiveText } from './redaction.ts'
import type { SessionService } from './runtime/session-service.ts'
import {
    loadLocalSettings,
    mergeSettingsUpdate,
    saveLocalSettings,
    toSettingsResponse
} from './settings.ts'
import { discoverLocalSkills } from './skills.ts'

export interface CreateRuntimeAppOptions {
    config: ServerConfig
    sessionService: SessionService
}

function safeTokenEquals(actual: string, expected: string): boolean {
    const a = Buffer.from(actual, 'utf-8')
    const b = Buffer.from(expected, 'utf-8')
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
}

function resolveAfterSeq(queryVal: string | undefined, headerVal: string | undefined): number {
    const raw = queryVal ?? headerVal
    if (raw === undefined || raw.trim() === '') {
        return 0
    }
    const parsed = Number.parseInt(raw.trim(), 10)
    if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
        throw new InvalidInputError(
            `Invalid cursor value '${raw}': expected a non-negative integer`
        )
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

export function createRuntimeApp({ config, sessionService }: CreateRuntimeAppOptions): Hono {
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
                {
                    error: {
                        code: err.code,
                        message: redactSensitiveText(err.message)
                    }
                },
                err.statusCode as 400 | 401 | 404 | 409
            )
        }
        if (err instanceof ZodError) {
            const msg = err.issues
                .map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message))
                .join('; ')
            return c.json(
                { error: { code: 'validation_error', message: redactSensitiveText(msg) } },
                422
            )
        }
        const fallback = err instanceof Error ? err.message : String(err)
        return c.json(
            { error: { code: 'internal_error', message: redactSensitiveText(fallback) } },
            500
        )
    })

    // Unauthenticated health probe
    app.get('/healthz', (c) => {
        const body: HealthResponse = {
            status: 'ok',
            mode: config.mode,
            version: config.version,
            engine: 'pi-sdk'
        }
        return c.json(body)
    })

    // Bearer token auth middleware for all operational endpoints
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
    app.get('/sessions', (c) => {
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
        return c.json(sessionService.list({ workspaceDir, limit }))
    })

    app.get('/sessions/:sessionId', (c) => {
        return c.json(sessionService.get(c.req.param('sessionId')))
    })

    app.delete('/sessions/:sessionId', async (c) => {
        await sessionService.delete(c.req.param('sessionId'))
        return c.body(null, 204)
    })

    app.get('/sessions/:sessionId/events', (c) => {
        const afterSeq = resolveAfterSeq(c.req.query('after_seq'), undefined)
        return c.json(sessionService.getEvents(c.req.param('sessionId'), afterSeq))
    })

    app.get('/sessions/:sessionId/stream', (c) => {
        const sessionId = c.req.param('sessionId')
        const afterSeq = resolveAfterSeq(c.req.query('after_seq'), c.req.header('Last-Event-ID'))
        const controller = new AbortController()
        const stream = sessionService.subscribe(sessionId, afterSeq, controller.signal)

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
                        event: ev.payload.type,
                        data: JSON.stringify(ev)
                    })
                }
            } finally {
                clearInterval(keepalive)
            }
        })
    })

    app.post('/sessions/:sessionId/prompt', async (c) => {
        const raw = await readJsonBody(c)
        const parsed = PromptSessionRequestSchema.parse(raw)
        const accepted = await sessionService.prompt(c.req.param('sessionId'), parsed)
        return c.json(accepted, 202)
    })

    app.post('/sessions/:sessionId/steer', async (c) => {
        const body = MessageControlRequestSchema.parse(await readJsonBody(c))
        await sessionService.steer(c.req.param('sessionId'), body.message)
        return c.body(null, 204)
    })

    app.post('/sessions/:sessionId/follow-up', async (c) => {
        const body = MessageControlRequestSchema.parse(await readJsonBody(c))
        await sessionService.followUp(c.req.param('sessionId'), body.message)
        return c.body(null, 204)
    })

    app.post('/sessions/:sessionId/abort', async (c) => {
        await sessionService.abort(c.req.param('sessionId'))
        return c.body(null, 204)
    })

    app.post('/sessions/:sessionId/interactions', async (c) => {
        const body = RespondInteractionRequestSchema.parse(await readJsonBody(c))
        sessionService.respondInteraction(c.req.param('sessionId'), body.response)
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

    let settingsWriteQueue: Promise<void> = Promise.resolve()

    app.get('/settings', (c) => {
        requireLocalMode()
        return c.json(toSettingsResponse(loadLocalSettings(config.careHome)))
    })

    app.put('/settings', async (c) => {
        requireLocalMode()
        const raw = await readJsonBody(c)
        let savedResponse: ReturnType<typeof toSettingsResponse> | null = null
        const task = settingsWriteQueue.then(() => {
            const existing = loadLocalSettings(config.careHome)
            const updated = mergeSettingsUpdate(existing, raw)
            saveLocalSettings(updated, config.careHome)
            savedResponse = toSettingsResponse(updated)
        })
        settingsWriteQueue = task.catch(() => undefined)
        await task
        return c.json(savedResponse!)
    })

    return app
}
