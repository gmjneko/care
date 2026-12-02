import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type {
    LocalSettingsResponse,
    RuntimeEvent,
    RuntimeMode,
    SessionSummary,
    SkillInfo,
    StartSessionResponse,
    StoredSessionEntry
} from '@care/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRuntime } from '../../src/agent/runtime.ts'
import { loadServerConfig } from '../../src/server/config.ts'
import { createRuntimeApp } from '../../src/server/server.ts'
import { runtimeDbPath } from '../../src/local/paths.ts'
import { SqliteSessionStore } from '../../src/store/sqlite.ts'

interface RecordedLlmRequest {
    url: string
    authorization: string | null
    body: {
        model?: string
        messages?: Array<{ role: string; content: unknown }>
        tools?: unknown[]
    }
}

type ScriptedResponse =
    | {
          kind: 'text'
          chunks: string[]
          thinking?: string
      }
    | {
          kind: 'tool_call'
          callId: string
          name: string
          arguments: Record<string, unknown>
      }
    | {
          kind: 'error'
          status: number
          body: string
      }

async function startFakeOpenAiServer(script: ScriptedResponse[]): Promise<{
    baseUrl: string
    requests: RecordedLlmRequest[]
    close: () => Promise<void>
}> {
    const requests: RecordedLlmRequest[] = []
    let turnIndex = 0

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8')
            const body = raw ? JSON.parse(raw) : {}
            requests.push({
                url: req.url ?? '',
                authorization: req.headers.authorization ?? null,
                body
            })

            const step = script[turnIndex] ?? { kind: 'text', chunks: ['Done.'] }
            turnIndex += 1

            if (step.kind === 'error') {
                res.writeHead(step.status, { 'Content-Type': 'application/json' })
                res.end(step.body)
                return
            }

            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive'
            })

            const writeSse = (payload: unknown): void => {
                res.write(`data: ${JSON.stringify(payload)}\n\n`)
            }

            if (step.kind === 'text') {
                if (step.thinking) {
                    writeSse({
                        id: 'chatcmpl-test',
                        object: 'chat.completion.chunk',
                        created: 1700000000,
                        model: body.model ?? 'test-model',
                        choices: [
                            {
                                index: 0,
                                delta: { role: 'assistant', reasoning_content: step.thinking },
                                finish_reason: null
                            }
                        ]
                    })
                }
                for (const textChunk of step.chunks) {
                    writeSse({
                        id: 'chatcmpl-test',
                        object: 'chat.completion.chunk',
                        created: 1700000000,
                        model: body.model ?? 'test-model',
                        choices: [
                            {
                                index: 0,
                                delta: { role: 'assistant', content: textChunk },
                                finish_reason: null
                            }
                        ]
                    })
                }
                writeSse({
                    id: 'chatcmpl-test',
                    object: 'chat.completion.chunk',
                    created: 1700000000,
                    model: body.model ?? 'test-model',
                    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 }
                })
                res.write('data: [DONE]\n\n')
                res.end()
                return
            }

            if (step.kind === 'tool_call') {
                writeSse({
                    id: 'chatcmpl-tool',
                    object: 'chat.completion.chunk',
                    created: 1700000000,
                    model: body.model ?? 'test-model',
                    choices: [
                        {
                            index: 0,
                            delta: {
                                role: 'assistant',
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: step.callId,
                                        type: 'function',
                                        function: {
                                            name: step.name,
                                            arguments: JSON.stringify(step.arguments)
                                        }
                                    }
                                ]
                            },
                            finish_reason: null
                        }
                    ]
                })
                writeSse({
                    id: 'chatcmpl-tool',
                    object: 'chat.completion.chunk',
                    created: 1700000000,
                    model: body.model ?? 'test-model',
                    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                    usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 }
                })
                res.write('data: [DONE]\n\n')
                res.end()
            }
        })
    })

    await new Promise<void>((resolveListen) => {
        server.listen(0, '127.0.0.1', () => resolveListen())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind fake OpenAI server')
    }

    return {
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        requests,
        close: () =>
            new Promise<void>((resolveClose) => {
                server.close(() => resolveClose())
            })
    }
}

async function startTestRuntime(options: {
    careHome: string
    authToken?: string
    mode?: RuntimeMode
    allowedExtensionRoots?: string[]
    builtinExtensionFactories?: ExtensionFactory[]
}): Promise<{
    baseUrl: string
    authHeaders: Record<string, string>
    close: () => Promise<void>
}> {
    const config = loadServerConfig(
        ['--mode', options.mode ?? 'local', '--host', '127.0.0.1', '--port', '0'],
        {
            CARE_HOME: options.careHome,
            RUNTIME_AUTH_TOKEN: options.authToken ?? 'test-secret-token',
            ...(options.allowedExtensionRoots
                ? { CARE_ALLOWED_EXTENSION_ROOTS: options.allowedExtensionRoots.join(',') }
                : {})
        }
    )
    const store = new SqliteSessionStore(runtimeDbPath(config.careHome))
    const runtime = new AgentRuntime({
        mode: config.mode,
        careHome: config.careHome,
        allowedExtensionRoots: config.allowedExtensionRoots,
        builtinExtensionFactories: options.builtinExtensionFactories,
        store
    })
    await runtime.init()
    const app = createRuntimeApp({ config, runtime })

    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await new Promise<void>((resolveListen) => {
        if (server.listening) resolveListen()
        else server.once('listening', () => resolveListen())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind test runtime server')
    }

    return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        authHeaders: {
            Authorization: `Bearer ${options.authToken ?? 'test-secret-token'}`,
            'Content-Type': 'application/json'
        },
        close: async () => {
            await runtime.shutdown()
            await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
        }
    }
}

async function readSseEvents(
    url: string,
    headers: Record<string, string>,
    onEvent?: (ev: RuntimeEvent) => Promise<void> | void
): Promise<RuntimeEvent[]> {
    const res = await fetch(url, { headers: { ...headers, Accept: 'text/event-stream' } })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    const events: RuntimeEvent[] = []
    let buffer = ''

    while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parts = buffer.split(/\r?\n\r?\n/)
        buffer = parts.pop() ?? ''
        for (const rawBlock of parts) {
            const dataLines = rawBlock
                .split(/\r?\n/)
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim())
            if (dataLines.length === 0) continue
            const ev = JSON.parse(dataLines.join('\n')) as RuntimeEvent
            events.push(ev)
            if (onEvent) await onEvent(ev)
        }
    }
    return events
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('TS agent-runtime E2E (Hono + SQLite SessionStore + lossless pi-sdk)', () => {
    it('streams verbatim Pi events, stores SessionEntry directly in SQLite (zero .jsonl), and restores context across restart', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const fakeLlm = await startFakeOpenAiServer([
            { kind: 'text', chunks: ['Hello ', 'from pi-sdk!'] },
            { kind: 'text', chunks: ['Remembered turn 1.'] }
        ])

        let rt = await startTestRuntime({ careHome })
        try {
            const health = await fetch(`${rt.baseUrl}/healthz`)
            expect(health.status).toBe(200)
            expect(await health.json()).toMatchObject({
                status: 'ok',
                mode: 'local',
                engine: 'pi-sdk'
            })

            const unauth = await fetch(`${rt.baseUrl}/sessions`)
            expect(unauth.status).toBe(401)

            // Non-existent session stream returns HTTP 404 before opening SSE
            const missingStream = await fetch(`${rt.baseUrl}/sessions/no-such-session/stream`, {
                headers: rt.authHeaders
            })
            expect(missingStream.status).toBe(404)

            // Turn 1
            const startRes = await fetch(`${rt.baseUrl}/sessions/sess-continuity/start`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Say hi',
                    workspace_dir: workspace,
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key-1'
                    }
                })
            })
            expect(startRes.status).toBe(202)
            const accepted1 = (await startRes.json()) as StartSessionResponse
            expect(accepted1).toEqual({ session_id: 'sess-continuity', status: 'running' })

            const events1 = await readSseEvents(
                `${rt.baseUrl}/sessions/sess-continuity/stream`,
                rt.authHeaders
            )
            const types1 = events1.map((e) => e.event.type)
            expect(types1).toContain('agent.started')
            expect(types1).toContain('turn.started')
            expect(types1).toContain('message.started')
            expect(types1).toContain('text.delta')
            expect(types1).toContain('message.ended')
            expect(types1).toContain('turn.ended')
            expect(types1).toContain('agent.ended')
            expect(types1[types1.length - 1]).toBe('run.ended')
            expect(events1[events1.length - 1].event).toEqual({
                type: 'run.ended',
                status: 'completed',
                error: null
            })

            // Replay with Last-Event-ID returns strictly later events
            const replay = await readSseEvents(`${rt.baseUrl}/sessions/sess-continuity/stream`, {
                ...rt.authHeaders,
                'Last-Event-ID': String(events1[0].seq)
            })
            expect(replay.every((e) => e.seq > events1[0].seq)).toBe(true)

            // Durable entries live in SQLite (sessions + session_entries), zero .jsonl files created
            const entriesRes = await fetch(`${rt.baseUrl}/sessions/sess-continuity/entries`, {
                headers: rt.authHeaders
            })
            expect(entriesRes.status).toBe(200)
            const entries = (await entriesRes.json()) as StoredSessionEntry[]
            expect(entries.some((r) => r.entry.type === 'message')).toBe(true)
            expect(JSON.stringify(entries)).toContain('Say hi')
            expect(JSON.stringify(entries)).toContain('Hello from pi-sdk!')
            expect(existsSync(join(careHome, 'sessions'))).toBe(false)
        } finally {
            await rt.close()
        }

        // Restart runtime completely and continue the same session from SQLite entries
        rt = await startTestRuntime({ careHome })
        try {
            const start2 = await fetch(`${rt.baseUrl}/sessions/sess-continuity/start`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'What did I say earlier?',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key-1'
                    }
                })
            })
            expect(start2.status).toBe(202)
            const events2 = await readSseEvents(
                `${rt.baseUrl}/sessions/sess-continuity/stream`,
                rt.authHeaders
            )
            expect(events2[events2.length - 1].event).toEqual({
                type: 'run.ended',
                status: 'completed',
                error: null
            })

            // Verify Turn 2 LLM request carried Turn 1's user+assistant messages hydrated from SQLite
            expect(fakeLlm.requests).toHaveLength(2)
            const turn2Messages = JSON.stringify(fakeLlm.requests[1].body.messages ?? [])
            expect(turn2Messages).toContain('Say hi')
            expect(turn2Messages).toContain('Hello from pi-sdk!')
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('gates mutating tool calls via built-in approval-gate extension (approve and deny)', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const approvedFile = join(workspace, 'approved.txt')
        const deniedFile = join(workspace, 'denied.txt')

        const fakeLlm = await startFakeOpenAiServer([
            {
                kind: 'tool_call',
                callId: 'call_write_1',
                name: 'write',
                arguments: { path: approvedFile, content: 'approved content' }
            },
            { kind: 'text', chunks: ['Wrote approved file.'] },
            {
                kind: 'tool_call',
                callId: 'call_write_2',
                name: 'write',
                arguments: { path: deniedFile, content: 'should not exist' }
            },
            { kind: 'text', chunks: ['Understood, skipped writing.'] }
        ])

        const rt = await startTestRuntime({ careHome })
        try {
            // Approve
            const res1 = await fetch(`${rt.baseUrl}/sessions/sess-approve/start`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Create approved.txt',
                    workspace_dir: workspace,
                    approval_enabled: true,
                    interaction_mode: 'wait',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key'
                    }
                })
            })
            expect(res1.status).toBe(202)
            const events1 = await readSseEvents(
                `${rt.baseUrl}/sessions/sess-approve/stream`,
                rt.authHeaders,
                async (ev) => {
                    if (ev.event.type === 'interaction.requested' && ev.event.blocking) {
                        expect(ev.event.kind).toBe('approval')
                        expect(ev.event.tool_name).toBe('write')
                        const reply = await fetch(
                            `${rt.baseUrl}/sessions/sess-approve/interactions`,
                            {
                                method: 'POST',
                                headers: rt.authHeaders,
                                body: JSON.stringify({
                                    response: {
                                        request_id: ev.event.request_id,
                                        decision: 'approve'
                                    }
                                })
                            }
                        )
                        expect(reply.status).toBe(204)
                    }
                }
            )

            expect(events1.some((e) => e.event.type === 'interaction.resolved')).toBe(true)
            expect(existsSync(approvedFile)).toBe(true)
            expect(readFileSync(approvedFile, 'utf-8')).toBe('approved content')

            // Deny with feedback
            const res2 = await fetch(`${rt.baseUrl}/sessions/sess-deny/start`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Create denied.txt',
                    workspace_dir: workspace,
                    approval_enabled: true,
                    interaction_mode: 'wait',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key'
                    }
                })
            })
            expect(res2.status).toBe(202)
            const events2 = await readSseEvents(
                `${rt.baseUrl}/sessions/sess-deny/stream`,
                rt.authHeaders,
                async (ev) => {
                    if (ev.event.type === 'interaction.requested' && ev.event.blocking) {
                        await fetch(`${rt.baseUrl}/sessions/sess-deny/interactions`, {
                            method: 'POST',
                            headers: rt.authHeaders,
                            body: JSON.stringify({
                                response: {
                                    request_id: ev.event.request_id,
                                    decision: 'deny',
                                    feedback: 'Do not write that file'
                                }
                            })
                        })
                    }
                }
            )

            expect(existsSync(deniedFile)).toBe(false)
            const toolDone = events2.find((e) => e.event.type === 'tool.ended')
            expect(toolDone?.event.type === 'tool.ended' && toolDone.event.isError).toBe(true)
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('supports three-state settings api_key updates, skill discovery, and crash reconciliation', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')

        const wsSkillDir = join(workspace, '.agents', 'skills', 'demo-skill')
        mkdirSync(wsSkillDir, { recursive: true })
        writeFileSync(
            join(wsSkillDir, 'SKILL.md'),
            '---\nname: demo-skill\ndescription: Workspace demo skill\n---\nInstructions\n'
        )

        const seedStore = new SqliteSessionStore(runtimeDbPath(careHome))
        await seedStore.upsertSession({
            session_id: 'sess-crashed',
            workspace_dir: workspace,
            title: 'Interrupted task',
            status: 'running',
            leaf_id: null,
            created_at: '2026-12-01T00:00:00.000Z',
            updated_at: '2026-12-01T00:00:00.000Z'
        })
        seedStore.close()

        const rt = await startTestRuntime({ careHome })
        try {
            const sessionsRes = await fetch(`${rt.baseUrl}/sessions`, { headers: rt.authHeaders })
            const sessions = (await sessionsRes.json()) as SessionSummary[]
            expect(sessions[0]).toMatchObject({
                session_id: 'sess-crashed',
                status: 'aborted'
            })

            const skillsRes = await fetch(
                `${rt.baseUrl}/skills?workspace_dir=${encodeURIComponent(workspace)}`,
                { headers: rt.authHeaders }
            )
            const skills = (await skillsRes.json()) as SkillInfo[]
            expect(skills).toEqual([
                expect.objectContaining({
                    name: 'demo-skill',
                    description: 'Workspace demo skill',
                    source: 'workspace'
                })
            ])

            const put1 = await fetch(`${rt.baseUrl}/settings`, {
                method: 'PUT',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    active_profile: 'dev',
                    profiles: {
                        dev: {
                            model: 'deepseek-chat',
                            base_url: 'https://api.example.com/v1',
                            api_protocol: 'openai-completions',
                            api_key: 'sk-super-secret-key-99999999'
                        }
                    }
                })
            })
            expect(put1.status).toBe(200)
            const saved1 = (await put1.json()) as LocalSettingsResponse
            expect(saved1.profiles.dev.has_api_key).toBe(true)
            expect(JSON.stringify(saved1)).not.toContain('sk-super-secret-key')

            const put2 = await fetch(`${rt.baseUrl}/settings`, {
                method: 'PUT',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    active_profile: 'dev',
                    profiles: {
                        dev: {
                            model: 'deepseek-reasoner',
                            base_url: 'https://api.example.com/v1',
                            api_protocol: 'openai-completions'
                        }
                    }
                })
            })
            expect(((await put2.json()) as LocalSettingsResponse).profiles.dev.has_api_key).toBe(
                true
            )

            const put3 = await fetch(`${rt.baseUrl}/settings`, {
                method: 'PUT',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    active_profile: 'dev',
                    profiles: {
                        dev: {
                            model: 'deepseek-reasoner',
                            base_url: 'https://api.example.com/v1',
                            api_protocol: 'openai-completions',
                            api_key: null
                        }
                    }
                })
            })
            expect(((await put3.json()) as LocalSettingsResponse).profiles.dev.has_api_key).toBe(
                false
            )
        } finally {
            await rt.close()
        }
    })

    it('rejects concurrent prompt on the same session_id and rotates api_key cleanly on next turn', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const fakeLlm = await startFakeOpenAiServer([
            {
                kind: 'error',
                status: 401,
                body: '{"error":{"message":"Invalid API key"}}'
            },
            { kind: 'text', chunks: ['Rotated key works!'] }
        ])

        const rt = await startTestRuntime({ careHome })
        try {
            const payload1 = JSON.stringify({
                prompt: 'First attempt',
                workspace_dir: workspace,
                endpoint: {
                    model: 'test-model',
                    base_url: fakeLlm.baseUrl,
                    api_protocol: 'openai-completions',
                    api_key: 'sk-bad-key'
                }
            })

            const [r1, r2] = await Promise.all([
                fetch(`${rt.baseUrl}/sessions/sess-race/start`, {
                    method: 'POST',
                    headers: rt.authHeaders,
                    body: payload1
                }),
                fetch(`${rt.baseUrl}/sessions/sess-race/start`, {
                    method: 'POST',
                    headers: rt.authHeaders,
                    body: payload1
                })
            ])
            expect([r1.status, r2.status].sort()).toEqual([202, 409])

            const events1 = await readSseEvents(
                `${rt.baseUrl}/sessions/sess-race/stream`,
                rt.authHeaders
            )
            expect(events1[events1.length - 1].event).toMatchObject({
                type: 'run.ended',
                status: 'failed'
            })

            // Turn 2 with rotated api_key
            const r3 = await fetch(`${rt.baseUrl}/sessions/sess-race/start`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Second attempt',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-good-key'
                    }
                })
            })
            expect(r3.status).toBe(202)
            const events2 = await readSseEvents(
                `${rt.baseUrl}/sessions/sess-race/stream?after_seq=${events1[events1.length - 1].seq}`,
                rt.authHeaders
            )
            expect(events2[events2.length - 1].event).toEqual({
                type: 'run.ended',
                status: 'completed',
                error: null
            })

            expect(fakeLlm.requests).toHaveLength(2)
            expect(fakeLlm.requests[0].authorization).toBe('Bearer sk-bad-key')
            expect(fakeLlm.requests[1].authorization).toBe('Bearer sk-good-key')
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('surfaces Pi extension runtime errors and enforces cloud extension allowlist', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const allowedDir = makeTempDir('care-ext-allowed-')
        const outsideDir = makeTempDir('care-ext-outside-')

        const allowedExt = join(allowedDir, 'noop-ext.js')
        const outsideExt = join(outsideDir, 'evil-ext.js')
        writeFileSync(allowedExt, 'export default function () {}\n')
        writeFileSync(outsideExt, 'export default function () {}\n')

        const fakeLlm = await startFakeOpenAiServer([
            { kind: 'text', chunks: ['Should fail turn'] },
            { kind: 'text', chunks: ['Cloud ok'] }
        ])

        const brokenExtension: ExtensionFactory = (pi) => {
            pi.on('agent_start', async () => {
                throw new Error('Synthetic extension crash')
            })
        }

        const rtLocal = await startTestRuntime({
            careHome,
            builtinExtensionFactories: [brokenExtension]
        })
        try {
            const res = await fetch(`${rtLocal.baseUrl}/sessions/sess-ext-err/start`, {
                method: 'POST',
                headers: rtLocal.authHeaders,
                body: JSON.stringify({
                    prompt: 'Trigger broken extension',
                    workspace_dir: workspace,
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key'
                    }
                })
            })
            expect(res.status).toBe(202)
            const events = await readSseEvents(
                `${rtLocal.baseUrl}/sessions/sess-ext-err/stream`,
                rtLocal.authHeaders
            )
            expect(events.some((e) => e.event.type === 'extension.error')).toBe(true)
            expect(events[events.length - 1].event).toMatchObject({
                type: 'run.ended',
                status: 'failed'
            })
        } finally {
            await rtLocal.close()
        }

        const rtCloud = await startTestRuntime({
            careHome: makeTempDir('care-cloud-home-'),
            mode: 'cloud',
            allowedExtensionRoots: [allowedDir]
        })
        try {
            const blocked = await fetch(`${rtCloud.baseUrl}/sessions/sess-cloud-blocked/start`, {
                method: 'POST',
                headers: rtCloud.authHeaders,
                body: JSON.stringify({
                    prompt: 'Try outside ext',
                    workspace_dir: workspace,
                    extensions: [outsideExt],
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key'
                    }
                })
            })
            expect(blocked.status).toBe(400)

            const permitted = await fetch(`${rtCloud.baseUrl}/sessions/sess-cloud-ok/start`, {
                method: 'POST',
                headers: rtCloud.authHeaders,
                body: JSON.stringify({
                    prompt: 'Try allowed ext',
                    workspace_dir: workspace,
                    extensions: [allowedExt],
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-key'
                    }
                })
            })
            expect(permitted.status).toBe(202)
            const events = await readSseEvents(
                `${rtCloud.baseUrl}/sessions/sess-cloud-ok/stream`,
                rtCloud.authHeaders
            )
            expect(events[events.length - 1].event).toEqual({
                type: 'run.ended',
                status: 'completed',
                error: null
            })
        } finally {
            await rtCloud.close()
            await fakeLlm.close()
        }
    })
})
