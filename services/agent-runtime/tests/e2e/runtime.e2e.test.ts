import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import type { ExtensionFactory } from '@mariozechner/pi-coding-agent'
import type {
    LocalSettingsResponse,
    RuntimeEvent,
    RuntimeMode,
    RunSnapshot,
    SessionSummary,
    SkillInfo
} from '@care/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { loadServerConfig } from '../../src/config.ts'
import { runtimeDbPath, sessionsDirPath } from '../../src/paths.ts'
import { RunService } from '../../src/runtime/run-service.ts'
import { createRuntimeApp } from '../../src/server.ts'
import { FileSessionHistoryStore } from '../../src/storage/file-history-store.ts'
import { SqliteRuntimeStore } from '../../src/storage/sqlite-store.ts'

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
    const store = new SqliteRuntimeStore(runtimeDbPath(config.careHome))
    const historyStore = new FileSessionHistoryStore(config.careHome)
    const runService = new RunService({
        mode: config.mode,
        careHome: config.careHome,
        allowedExtensionRoots: config.allowedExtensionRoots,
        builtinExtensionFactories: options.builtinExtensionFactories,
        store,
        historyStore
    })
    const app = createRuntimeApp({ config, runService })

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
            await runService.shutdown()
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

describe('TS agent-runtime E2E (Hono + node:sqlite + pi-sdk)', () => {
    it('enforces auth, streams SSE with replay, persists history .jsonl, and continues across restart', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const fakeLlm = await startFakeOpenAiServer([
            { kind: 'text', chunks: ['Hello ', 'from pi-sdk!'] },
            { kind: 'text', chunks: ['Remembered turn 1.'] }
        ])

        let rt = await startTestRuntime({ careHome })
        try {
            // Unauthenticated healthz succeeds; protected endpoints reject missing token
            const health = await fetch(`${rt.baseUrl}/healthz`)
            expect(health.status).toBe(200)
            expect(await health.json()).toMatchObject({
                status: 'ok',
                mode: 'local',
                engine: 'pi-sdk'
            })

            const unauth = await fetch(`${rt.baseUrl}/sessions`)
            expect(unauth.status).toBe(401)

            // Turn 1
            const startRes = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Say hi',
                    workspace_dir: workspace,
                    session_id: 'sess-continuity',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            expect(startRes.status).toBe(201)
            const snap1 = (await startRes.json()) as RunSnapshot
            expect(snap1.session_id).toBe('sess-continuity')

            const events1 = await readSseEvents(
                `${rt.baseUrl}/runs/${snap1.run_id}/events`,
                rt.authHeaders
            )
            const types1 = events1.map((e) => e.payload.type)
            expect(types1[0]).toBe('run.started')
            expect(types1).toContain('text.delta')
            expect(types1).toContain('message.completed')
            expect(types1[types1.length - 1]).toBe('run.completed')

            const final1 = events1[events1.length - 1].payload
            expect(final1.type === 'run.completed' && final1.final_text).toBe('Hello from pi-sdk!')

            // Replay with Last-Event-ID returns strictly later events
            const replay = await readSseEvents(`${rt.baseUrl}/runs/${snap1.run_id}/events`, {
                ...rt.authHeaders,
                'Last-Event-ID': String(events1[0].seq)
            })
            expect(replay.every((e) => e.seq > events1[0].seq)).toBe(true)

            // Persisted session events exclude ephemeral deltas
            const persistedRes = await fetch(`${rt.baseUrl}/sessions/sess-continuity/events`, {
                headers: rt.authHeaders
            })
            const persisted = (await persistedRes.json()) as RuntimeEvent[]
            expect(persisted.some((e) => e.is_ephemeral)).toBe(false)
            expect(persisted.some((e) => e.payload.type === 'run.completed')).toBe(true)

            // Strategy A wrote a real .jsonl history file under <CARE_HOME>/sessions/
            const sessionFiles = readdirSync(sessionsDirPath(careHome)).filter((f) =>
                f.endsWith('.jsonl')
            )
            expect(sessionFiles.length).toBeGreaterThanOrEqual(1)
        } finally {
            await rt.close()
        }

        // Restart runtime completely and continue the same session
        rt = await startTestRuntime({ careHome })
        try {
            const start2 = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'What did I say earlier?',
                    workspace_dir: workspace,
                    session_id: 'sess-continuity',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            expect(start2.status).toBe(201)
            const snap2 = (await start2.json()) as RunSnapshot
            const events2 = await readSseEvents(
                `${rt.baseUrl}/runs/${snap2.run_id}/events`,
                rt.authHeaders
            )
            expect(events2[events2.length - 1].payload).toMatchObject({
                type: 'run.completed',
                status: 'completed',
                final_text: 'Remembered turn 1.'
            })

            // Verify Turn 2 LLM request carried Turn 1's user+assistant messages from the restored .jsonl file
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
            // Run 1: request write -> approved -> final reply
            {
                kind: 'tool_call',
                callId: 'call_write_1',
                name: 'write',
                arguments: { path: approvedFile, content: 'approved content' }
            },
            { kind: 'text', chunks: ['Wrote approved file.'] },
            // Run 2: request write -> denied -> final reply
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
            // Run 1: Approve
            const res1 = await fetch(`${rt.baseUrl}/runs`, {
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
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            const snap1 = (await res1.json()) as RunSnapshot
            const events1 = await readSseEvents(
                `${rt.baseUrl}/runs/${snap1.run_id}/events`,
                rt.authHeaders,
                async (ev) => {
                    if (ev.payload.type === 'interaction.request' && ev.payload.blocking) {
                        expect(ev.payload.kind).toBe('approval')
                        expect(ev.payload.tool_name).toBe('write')
                        const reply = await fetch(
                            `${rt.baseUrl}/runs/${snap1.run_id}/interactions`,
                            {
                                method: 'POST',
                                headers: rt.authHeaders,
                                body: JSON.stringify({
                                    response: {
                                        request_id: ev.payload.request_id,
                                        decision: 'approve'
                                    }
                                })
                            }
                        )
                        expect(reply.status).toBe(204)
                    }
                }
            )

            expect(events1.some((e) => e.payload.type === 'interaction.resolved')).toBe(true)
            expect(existsSync(approvedFile)).toBe(true)
            expect(readFileSync(approvedFile, 'utf-8')).toBe('approved content')

            // Run 2: Deny with feedback
            const res2 = await fetch(`${rt.baseUrl}/runs`, {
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
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            const snap2 = (await res2.json()) as RunSnapshot
            const events2 = await readSseEvents(
                `${rt.baseUrl}/runs/${snap2.run_id}/events`,
                rt.authHeaders,
                async (ev) => {
                    if (ev.payload.type === 'interaction.request' && ev.payload.blocking) {
                        await fetch(`${rt.baseUrl}/runs/${snap2.run_id}/interactions`, {
                            method: 'POST',
                            headers: rt.authHeaders,
                            body: JSON.stringify({
                                response: {
                                    request_id: ev.payload.request_id,
                                    decision: 'deny',
                                    feedback: 'Do not write that file'
                                }
                            })
                        })
                    }
                }
            )

            expect(existsSync(deniedFile)).toBe(false)
            const toolDone = events2.find((e) => e.payload.type === 'tool.completed')
            expect(toolDone?.payload.type === 'tool.completed' && toolDone.payload.is_error).toBe(
                true
            )
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('supports three-state settings api_key updates, skill discovery, and crash reconciliation', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')

        // Create a workspace skill and a global skill
        const wsSkillDir = join(workspace, '.agents', 'skills', 'demo-skill')
        mkdirSync(wsSkillDir, { recursive: true })
        writeFileSync(
            join(wsSkillDir, 'SKILL.md'),
            '---\nname: demo-skill\ndescription: Workspace demo skill\n---\nInstructions\n'
        )

        // Pre-seed a crashed session in SQLite before starting runtime
        const seedStore = new SqliteRuntimeStore(runtimeDbPath(careHome))
        seedStore.upsertSession({
            session_id: 'sess-crashed',
            workspace_dir: workspace,
            title: 'Interrupted task',
            status: 'running',
            active_run_id: 'run-stale',
            last_run_id: 'run-stale',
            history_ref: null,
            created_at: '2026-12-01T00:00:00.000Z',
            updated_at: '2026-12-01T00:00:00.000Z'
        })
        seedStore.close()

        const rt = await startTestRuntime({ careHome })
        try {
            // Crash reconciliation marks stale running session as aborted
            const sessionsRes = await fetch(`${rt.baseUrl}/sessions`, { headers: rt.authHeaders })
            const sessions = (await sessionsRes.json()) as SessionSummary[]
            expect(sessions[0]).toMatchObject({
                session_id: 'sess-crashed',
                status: 'aborted',
                active_run_id: null
            })

            // Skill discovery finds workspace skill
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

            // Three-state API key settings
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

            // Omit api_key -> preserve existing key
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

            // Explicit null -> clear key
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

    it('rejects concurrent startRun on the same session_id without TOCTOU race', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const fakeLlm = await startFakeOpenAiServer([{ kind: 'text', chunks: ['Single winner'] }])

        const rt = await startTestRuntime({ careHome })
        try {
            const payload = JSON.stringify({
                prompt: 'Concurrent test',
                workspace_dir: workspace,
                session_id: 'sess-race',
                endpoint: {
                    model: 'test-model',
                    base_url: fakeLlm.baseUrl,
                    api_protocol: 'openai-completions',
                    api_key: 'sk-race-key-0123456789abcdef'
                }
            })

            const [r1, r2] = await Promise.all([
                fetch(`${rt.baseUrl}/runs`, {
                    method: 'POST',
                    headers: rt.authHeaders,
                    body: payload
                }),
                fetch(`${rt.baseUrl}/runs`, {
                    method: 'POST',
                    headers: rt.authHeaders,
                    body: payload
                })
            ])

            const statuses = [r1.status, r2.status].sort()
            expect(statuses).toEqual([201, 409])

            const winnerRes = r1.status === 201 ? r1 : r2
            const snap = (await winnerRes.json()) as RunSnapshot
            const events = await readSseEvents(
                `${rt.baseUrl}/runs/${snap.run_id}/events`,
                rt.authHeaders
            )
            expect(events[events.length - 1].payload).toMatchObject({
                type: 'run.completed',
                status: 'completed'
            })
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('invalidates hot session cache when api_key rotates on the same session', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const fakeLlm = await startFakeOpenAiServer([
            {
                kind: 'error',
                status: 401,
                body: '{"error":{"message":"Invalid API key sk-bad-key-0123456789abcdef"}}'
            },
            { kind: 'text', chunks: ['Rotated key works!'] }
        ])

        const rt = await startTestRuntime({ careHome })
        try {
            // Turn 1 with bad key
            const r1 = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'First attempt',
                    workspace_dir: workspace,
                    session_id: 'sess-rotate',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-bad-key-0123456789abcdef'
                    }
                })
            })
            const snap1 = (await r1.json()) as RunSnapshot
            const events1 = await readSseEvents(
                `${rt.baseUrl}/runs/${snap1.run_id}/events`,
                rt.authHeaders
            )
            const done1 = events1[events1.length - 1].payload
            expect(done1.type).toBe('run.completed')
            if (done1.type === 'run.completed') {
                expect(done1.status).toBe('failed')
                expect(done1.failure?.message).not.toContain('sk-bad-key-0123456789abcdef')
            }

            // Turn 2 on same hot session with new key -> must rebuild session & send new key
            const r2 = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Second attempt',
                    workspace_dir: workspace,
                    session_id: 'sess-rotate',
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-good-key-fedcba9876543210'
                    }
                })
            })
            const snap2 = (await r2.json()) as RunSnapshot
            const events2 = await readSseEvents(
                `${rt.baseUrl}/runs/${snap2.run_id}/events`,
                rt.authHeaders
            )
            expect(events2[events2.length - 1].payload).toMatchObject({
                type: 'run.completed',
                status: 'completed',
                final_text: 'Rotated key works!'
            })

            expect(fakeLlm.requests).toHaveLength(2)
            expect(fakeLlm.requests[0].authorization).toBe('Bearer sk-bad-key-0123456789abcdef')
            expect(fakeLlm.requests[1].authorization).toBe('Bearer sk-good-key-fedcba9876543210')
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('surfaces Pi extension runtime errors instead of silently completing the run', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const fakeLlm = await startFakeOpenAiServer([{ kind: 'text', chunks: ['Should fail run'] }])

        const brokenExtension: ExtensionFactory = (pi) => {
            pi.on('agent_start', async () => {
                throw new Error('Synthetic extension crash with sk-leak-1234567890abcdef')
            })
        }

        const rt = await startTestRuntime({
            careHome,
            builtinExtensionFactories: [brokenExtension]
        })
        try {
            const res = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Trigger broken extension',
                    workspace_dir: workspace,
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            expect(res.status).toBe(201)
            const snap = (await res.json()) as RunSnapshot
            const events = await readSseEvents(
                `${rt.baseUrl}/runs/${snap.run_id}/events`,
                rt.authHeaders
            )
            const done = events[events.length - 1].payload
            expect(done.type).toBe('run.completed')
            if (done.type === 'run.completed') {
                expect(done.status).toBe('failed')
                expect(done.failure?.code).toBe('extension_error')
                expect(done.failure?.message).toContain('Synthetic extension crash')
                expect(done.failure?.message).not.toContain('sk-leak-1234567890abcdef')
            }
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })

    it('enforces cloud extension path allowlist and blocks arbitrary paths', async () => {
        const careHome = makeTempDir('care-home-')
        const workspace = makeTempDir('care-ws-')
        const allowedDir = makeTempDir('care-ext-allowed-')
        const outsideDir = makeTempDir('care-ext-outside-')

        const allowedExt = join(allowedDir, 'noop-ext.js')
        const outsideExt = join(outsideDir, 'evil-ext.js')
        writeFileSync(allowedExt, 'export default function () {}\n')
        writeFileSync(outsideExt, 'export default function () {}\n')

        const fakeLlm = await startFakeOpenAiServer([{ kind: 'text', chunks: ['Cloud ok'] }])
        const rt = await startTestRuntime({
            careHome,
            mode: 'cloud',
            allowedExtensionRoots: [allowedDir]
        })

        try {
            const blocked = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Try outside ext',
                    workspace_dir: workspace,
                    extensions: [outsideExt],
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            expect(blocked.status).toBe(400)

            const permitted = await fetch(`${rt.baseUrl}/runs`, {
                method: 'POST',
                headers: rt.authHeaders,
                body: JSON.stringify({
                    prompt: 'Try allowed ext',
                    workspace_dir: workspace,
                    extensions: [allowedExt],
                    endpoint: {
                        model: 'test-model',
                        base_url: fakeLlm.baseUrl,
                        api_protocol: 'openai-completions',
                        api_key: 'sk-test-secret-0123456789abcdef'
                    }
                })
            })
            expect(permitted.status).toBe(201)
            const snap = (await permitted.json()) as RunSnapshot
            const events = await readSseEvents(
                `${rt.baseUrl}/runs/${snap.run_id}/events`,
                rt.authHeaders
            )
            expect(events[events.length - 1].payload).toMatchObject({
                type: 'run.completed',
                status: 'completed',
                final_text: 'Cloud ok'
            })
        } finally {
            await rt.close()
            await fakeLlm.close()
        }
    })
})
