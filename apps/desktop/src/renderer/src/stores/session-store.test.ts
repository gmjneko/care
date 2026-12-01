import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectEventsToTimeline } from '@renderer/sdk/event-projection'
import { RuntimeClient } from '@renderer/sdk/runtime-client'
import type { RuntimeEvent, SessionSummary } from '@renderer/sdk/runtime-types'
import { useRuntimeStore } from './runtime-store'
import { useSessionStore } from './session-store'
import { useWorkbenchStore } from './workbench-store'

interface Deferred<T = void> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSummary(sessionId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: sessionId,
    workspace_dir: overrides.workspace_dir ?? `/workspace/${sessionId}`,
    title: overrides.title ?? `Task ${sessionId}`,
    status: overrides.status ?? 'idle',
    last_seq: overrides.last_seq ?? 0,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    ...overrides
  }
}

function makeEvent(
  sessionId: string,
  seq: number,
  payload: RuntimeEvent['payload'],
  turnId = 'turn-1'
): RuntimeEvent {
  return {
    seq,
    timestamp: `2026-12-01T10:00:${String(seq).padStart(2, '0')}.000Z`,
    session_id: sessionId,
    turn_id: turnId,
    is_ephemeral:
      payload.type === 'text.delta' ||
      payload.type === 'thinking.delta' ||
      payload.type === 'tool.output_delta',
    payload
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

interface SseChannel {
  response: Response
  push: (ev: RuntimeEvent) => void
  close: () => void
  isAborted: () => boolean
}

function createSseChannel(signal?: AbortSignal | null): SseChannel {
  const encoder = new TextEncoder()
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
  let closed = false
  let aborted = Boolean(signal?.aborted)

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true
            if (!closed) {
              closed = true
              try {
                controller.error(new DOMException('Aborted', 'AbortError'))
              } catch {
                // Ignore if already closed
              }
            }
          },
          { once: true }
        )
      }
    },
    cancel() {
      closed = true
    }
  })

  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    }),
    push(ev) {
      if (closed || !controllerRef) return
      const frame = `id: ${ev.seq}\nevent: ${ev.payload.type}\ndata: ${JSON.stringify(ev)}\n\n`
      controllerRef.enqueue(encoder.encode(frame))
    },
    close() {
      if (closed || !controllerRef) return
      closed = true
      controllerRef.close()
    },
    isAborted: () => aborted
  }
}

type FakeFetchHandler = (
  method: string,
  url: URL,
  init?: RequestInit
) => Response | Promise<Response>

function installFakeRuntimeFetch(handler: FakeFetchHandler): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(rawUrl)
    const method = (init?.method ?? 'GET').toUpperCase()
    return handler(method, url, init)
  })
  useRuntimeStore.setState({
    client: new RuntimeClient({ baseUrl: 'http://127.0.0.1:9999', authToken: null })
  })
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

beforeEach(() => {
  useSessionStore.setState({
    sessions: [],
    activeSessionId: null,
    activeWorkspaceDir: null,
    isStreaming: false,
    events: [],
    loadingSession: false,
    submittingSessionIds: {},
    error: null
  })
  useSessionStore.getState().startNewTask()
  useWorkbenchStore.setState({
    activePageId: 'chat',
    savedWorkspaces: [],
    selectedWorkspaceDir: null,
    selectedProfile: null,
    selectedThinkingLevel: null,
    approvalEnabled: false
  })
  useRuntimeStore.setState({ client: null })
})

afterEach(() => {
  useSessionStore.setState({
    sessions: [],
    isStreaming: false,
    submittingSessionIds: {}
  })
  useSessionStore.getState().startNewTask()
  useRuntimeStore.setState({ client: null })
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('useSessionStore multi-session concurrency', () => {
  it('switching to session B while session A submitPrompt is in-flight must not hijack B stream, workspace, or error', async () => {
    const promptAGate = createDeferred<void>()
    const streamBConnected = createDeferred<void>()
    let streamBChannel: SseChannel | null = null
    let streamAConnectCount = 0

    const sessionA = makeSummary('sess-a', { workspace_dir: '/ws/a', status: 'idle' })
    const sessionB = makeSummary('sess-b', {
      workspace_dir: '/ws/b',
      status: 'running',
      last_seq: 1
    })

    installFakeRuntimeFetch(async (method, url, init) => {
      if (method === 'GET' && url.pathname === '/sessions') {
        return jsonResponse([sessionA, sessionB])
      }
      if (method === 'POST' && url.pathname === '/sessions/sess-a/prompt') {
        await promptAGate.promise
        sessionA.status = 'running'
        sessionA.last_seq = 1
        return jsonResponse(
          { session_id: 'sess-a', turn_id: 'turn-a1', status: 'running', last_seq: 1 },
          202
        )
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b') {
        return jsonResponse(sessionB)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b/events') {
        return jsonResponse([makeEvent('sess-b', 1, { type: 'turn.started', prompt: 'Run B' })])
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b/stream') {
        streamBChannel = createSseChannel(init?.signal)
        streamBConnected.resolve()
        return streamBChannel.response
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a/stream') {
        streamAConnectCount += 1
        const ch = createSseChannel(init?.signal)
        ch.close()
        return ch.response
      }
      return jsonResponse({ error: { code: 'not_found', message: url.pathname } }, 404)
    })

    useWorkbenchStore.getState().setSelectedWorkspace('/ws/a')
    useSessionStore.setState({
      activeSessionId: 'sess-a',
      activeWorkspaceDir: '/ws/a',
      sessions: [sessionA, sessionB]
    })

    // Start submitting prompt in session A (slow response held by promptAGate)
    const submitAPromise = useSessionStore.getState().submitPrompt('Hello from A')

    // User switches to running session B while A is still submitting
    await useSessionStore.getState().openSession(sessionB)
    await streamBConnected.promise

    // Now session A's prompt HTTP response arrives
    promptAGate.resolve()
    await submitAPromise

    // Session B must remain active, with its workspace intact and its SSE stream alive
    expect(useSessionStore.getState().activeSessionId).toBe('sess-b')
    expect(useWorkbenchStore.getState().selectedWorkspaceDir).toBe('/ws/b')
    expect(streamAConnectCount).toBe(0)
    expect(streamBChannel!.isAborted()).toBe(false)

    // Session B's live SSE stream must still receive subsequent events
    streamBChannel!.push(
      makeEvent('sess-b', 2, {
        type: 'message.completed',
        role: 'assistant',
        text: 'Answer from B',
        thinking: null,
        model: 'test',
        usage: null
      })
    )
    await waitForCondition(() => useSessionStore.getState().events.some((e) => e.seq === 2))
    expect(useSessionStore.getState().events.map((e) => e.seq)).toEqual([1, 2])
    streamBChannel!.close()
  })

  it('prevents ABA stale overwrite when rapidly switching A -> B -> A', async () => {
    const firstOpenAGate = createDeferred<void>()
    let openACount = 0

    const sessionA = makeSummary('sess-a', { status: 'idle', last_seq: 2 })
    const sessionB = makeSummary('sess-b', { status: 'idle', last_seq: 1 })

    installFakeRuntimeFetch(async (method, url) => {
      if (method === 'GET' && url.pathname === '/sessions/sess-a/events') {
        openACount += 1
        if (openACount === 1) {
          await firstOpenAGate.promise
          return jsonResponse([makeEvent('sess-a', 1, { type: 'turn.started', prompt: 'Stale A' })])
        }
        return jsonResponse([
          makeEvent('sess-a', 1, { type: 'turn.started', prompt: 'Fresh A' }),
          makeEvent('sess-a', 2, {
            type: 'turn.completed',
            status: 'completed',
            final_text: 'Fresh reply',
            usage: null,
            failure: null
          })
        ])
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a') {
        return jsonResponse(sessionA)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b/events') {
        return jsonResponse([makeEvent('sess-b', 1, { type: 'turn.started', prompt: 'B' })])
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b') {
        return jsonResponse(sessionB)
      }
      return jsonResponse({ error: { code: 'not_found', message: url.pathname } }, 404)
    })

    const firstOpenA = useSessionStore.getState().openSession(sessionA)
    await useSessionStore.getState().openSession(sessionB)
    await useSessionStore.getState().openSession(sessionA)

    // Second openSession(A) finished with fresh seq [1, 2]
    expect(useSessionStore.getState().events.map((e) => e.seq)).toEqual([1, 2])

    // Now the stale first openSession(A) finally resolves — it must be ignored
    firstOpenAGate.resolve()
    await firstOpenA

    expect(useSessionStore.getState().activeSessionId).toBe('sess-a')
    expect(useSessionStore.getState().events.map((e) => e.seq)).toEqual([1, 2])
  })

  it('converges to completed timeline when session finishes between getSessionEvents and getSession in openSession', async () => {
    const summaryGate = createDeferred<void>()
    let eventsCalls = 0

    const sessionRunning = makeSummary('sess-race', { status: 'running', last_seq: 1 })

    installFakeRuntimeFetch(async (method, url) => {
      if (method === 'GET' && url.pathname === '/sessions/sess-race/events') {
        eventsCalls += 1
        const afterSeq = Number(url.searchParams.get('after_seq') ?? '0')
        if (eventsCalls === 1 && afterSeq === 0) {
          summaryGate.resolve()
          return jsonResponse([
            makeEvent('sess-race', 1, { type: 'turn.started', prompt: 'Quick task' })
          ])
        }
        const tail = [
          makeEvent('sess-race', 2, {
            type: 'message.completed',
            role: 'assistant',
            text: 'All done!',
            thinking: null,
            model: 'test',
            usage: null
          }),
          makeEvent('sess-race', 3, {
            type: 'turn.completed',
            status: 'completed',
            final_text: 'All done!',
            usage: null,
            failure: null
          })
        ].filter((e) => e.seq > afterSeq)
        return jsonResponse(tail)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-race') {
        await summaryGate.promise
        return jsonResponse(makeSummary('sess-race', { status: 'idle', last_seq: 3 }))
      }
      return jsonResponse({ error: { code: 'not_found', message: url.pathname } }, 404)
    })

    await useSessionStore.getState().openSession(sessionRunning)

    const state = useSessionStore.getState()
    const timeline = projectEventsToTimeline(state.events)
    expect(state.isStreaming).toBe(false)
    expect(timeline.isRunning).toBe(false)
    expect(state.events.map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('refreshSessions registers discovered workspaces without hijacking selectedWorkspaceDir', async () => {
    installFakeRuntimeFetch((method, url) => {
      if (method === 'GET' && url.pathname === '/sessions') {
        return jsonResponse([
          makeSummary('sess-1', { workspace_dir: '/ws/one', status: 'idle' }),
          makeSummary('sess-2', { workspace_dir: '/ws/two', status: 'idle' })
        ])
      }
      return jsonResponse({}, 404)
    })

    useWorkbenchStore.getState().addWorkspace('/ws/user-picked')
    expect(useWorkbenchStore.getState().selectedWorkspaceDir).toBe('/ws/user-picked')

    await useSessionStore.getState().refreshSessions()

    expect(useWorkbenchStore.getState().selectedWorkspaceDir).toBe('/ws/user-picked')
    expect(useWorkbenchStore.getState().savedWorkspaces).toEqual(
      expect.arrayContaining(['/ws/user-picked', '/ws/one', '/ws/two'])
    )
  })

  it('syncs background session status transitions (e.g. waiting_interaction) while viewing another session', async () => {
    vi.useFakeTimers()
    let listCalls = 0
    const sessionA = makeSummary('sess-a', { status: 'running', last_seq: 1 })
    const sessionB = makeSummary('sess-b', { status: 'idle', last_seq: 2 })

    installFakeRuntimeFetch((method, url) => {
      if (method === 'GET' && url.pathname === '/sessions') {
        listCalls += 1
        if (listCalls >= 2) {
          sessionA.status = 'waiting_interaction'
        }
        return jsonResponse([sessionA, sessionB])
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b') {
        return jsonResponse(sessionB)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b/events') {
        return jsonResponse([
          makeEvent('sess-b', 1, { type: 'turn.started', prompt: 'B' }),
          makeEvent('sess-b', 2, {
            type: 'turn.completed',
            status: 'completed',
            final_text: 'B done',
            usage: null,
            failure: null
          })
        ])
      }
      return jsonResponse({}, 404)
    })

    // Initial load sees session A running; user opens idle session B
    await useSessionStore.getState().refreshSessions()
    await useSessionStore.getState().openSession(sessionB)

    // Advance virtual clock so background sync runs without touching session A
    await vi.advanceTimersByTimeAsync(2500)

    expect(useSessionStore.getState().sessions.find((s) => s.session_id === 'sess-a')?.status).toBe(
      'waiting_interaction'
    )
  })

  it('does not leak error from a previous session control request after switching sessions', async () => {
    const steerAGate = createDeferred<void>()
    const sessionA = makeSummary('sess-a', { status: 'running', last_seq: 1 })
    const sessionB = makeSummary('sess-b', { status: 'idle', last_seq: 2 })

    installFakeRuntimeFetch(async (method, url) => {
      if (method === 'POST' && url.pathname === '/sessions/sess-a/steer') {
        await steerAGate.promise
        return jsonResponse({ error: { code: 'conflict', message: 'Turn already ended' } }, 409)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b') {
        return jsonResponse(sessionB)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b/events') {
        return jsonResponse([
          makeEvent('sess-b', 1, { type: 'turn.started', prompt: 'B' }),
          makeEvent('sess-b', 2, {
            type: 'turn.completed',
            status: 'completed',
            final_text: 'Done',
            usage: null,
            failure: null
          })
        ])
      }
      return jsonResponse({}, 404)
    })

    useSessionStore.setState({
      activeSessionId: 'sess-a',
      activeWorkspaceDir: '/ws/a',
      isStreaming: true,
      sessions: [sessionA, sessionB]
    })

    const steerPromise = useSessionStore.getState().sendSteer('change direction')
    await useSessionStore.getState().openSession(sessionB)

    steerAGate.resolve()
    await steerPromise

    expect(useSessionStore.getState().activeSessionId).toBe('sess-b')
    expect(useSessionStore.getState().error).toBeNull()
  })

  it('scopes submitting state per session and discards buffered ephemeral deltas on session switch', async () => {
    const promptAGate = createDeferred<void>()
    const streamAConnected = createDeferred<void>()
    let streamAChannel: SseChannel | null = null
    let scheduledFrame: (() => void) | null = null
    let cancelledFrame = false

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      scheduledFrame = () => cb(0)
      return 42
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id === 42) {
        cancelledFrame = true
        scheduledFrame = null
      }
    })

    const sessionA = makeSummary('sess-a', { status: 'running', last_seq: 1 })
    const sessionB = makeSummary('sess-b', { status: 'idle', last_seq: 1 })

    installFakeRuntimeFetch(async (method, url, init) => {
      if (method === 'GET' && url.pathname === '/sessions') {
        return jsonResponse([sessionA, sessionB])
      }
      if (method === 'POST' && url.pathname === '/sessions/sess-a/prompt') {
        await promptAGate.promise
        return jsonResponse(
          { session_id: 'sess-a', turn_id: 'turn-2', status: 'running', last_seq: 2 },
          202
        )
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a') {
        return jsonResponse(sessionA)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a/events') {
        return jsonResponse([makeEvent('sess-a', 1, { type: 'turn.started', prompt: 'A' })])
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a/stream') {
        streamAChannel = createSseChannel(init?.signal)
        streamAConnected.resolve()
        return streamAChannel.response
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b') {
        return jsonResponse(sessionB)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-b/events') {
        return jsonResponse([makeEvent('sess-b', 1, { type: 'turn.started', prompt: 'B' })])
      }
      return jsonResponse({}, 404)
    })

    // Open streaming session A and push an ephemeral delta (queued in RAF)
    await useSessionStore.getState().openSession(sessionA)
    await streamAConnected.promise
    streamAChannel!.push(
      makeEvent('sess-a', 2, { type: 'text.delta', delta: 'from A', content_index: 0 })
    )
    await waitForCondition(() => scheduledFrame !== null)

    // Switch to session B before RAF fires — A's frame must be cancelled and never leak into B
    const openBPromise = useSessionStore.getState().openSession(sessionB)
    expect(cancelledFrame).toBe(true)
    await openBPromise
    expect(useSessionStore.getState().events.map((e) => e.session_id)).toEqual(['sess-b'])

    // Verify per-session submitting isolation: submitting A does not mark B as submitting
    useSessionStore.setState({
      activeSessionId: 'sess-a',
      activeWorkspaceDir: '/ws/a',
      isStreaming: false
    })
    const submitAPromise = useSessionStore.getState().submitPrompt('next A')
    expect(useSessionStore.getState().submittingSessionIds['sess-a']).toBe(true)
    expect(useSessionStore.getState().submittingSessionIds['sess-b']).toBeUndefined()

    await useSessionStore.getState().openSession(sessionB)
    expect(useSessionStore.getState().submittingSessionIds['sess-b']).toBeUndefined()
    expect(useSessionStore.getState().submittingSessionIds['sess-a']).toBe(true)

    promptAGate.resolve()
    await submitAPromise
    expect(useSessionStore.getState().submittingSessionIds['sess-a']).toBeUndefined()
  })

  it('stops background polling once all sessions settle to non-active statuses', async () => {
    vi.useFakeTimers()
    let listCalls = 0
    const sessionA = makeSummary('sess-a', { status: 'running', last_seq: 1 })

    installFakeRuntimeFetch((method, url) => {
      if (method === 'GET' && url.pathname === '/sessions') {
        listCalls += 1
        if (listCalls >= 2) {
          sessionA.status = 'idle'
        }
        return jsonResponse([sessionA])
      }
      return jsonResponse({}, 404)
    })

    await useSessionStore.getState().refreshSessions()
    expect(listCalls).toBe(1)

    // First background tick observes idle -> stops polling
    await vi.advanceTimersByTimeAsync(2500)
    expect(listCalls).toBe(2)

    // No more background polls once all sessions are idle
    await vi.advanceTimersByTimeAsync(10_000)
    expect(listCalls).toBe(2)
  })

  it('replays prior ephemeral text deltas when switching back to a streaming session even after mid-turn persisted events', async () => {
    const streamAConnected = createDeferred<void>()
    let streamAChannel: SseChannel | null = null
    let receivedLastEventId: string | null = null

    // Turn 1 completed (seq 1..2); Turn 2 is actively streaming Markdown (seq 3..7)
    // where a mid-turn persisted event (e.g. non-blocking notify / usage / retry) landed at seq 6.
    const persistedEvents: RuntimeEvent[] = [
      makeEvent('sess-a', 1, { type: 'turn.started', prompt: 'Turn 1' }, 'turn-1'),
      makeEvent(
        'sess-a',
        2,
        {
          type: 'turn.completed',
          status: 'completed',
          final_text: 'Turn 1 done',
          usage: null,
          failure: null
        },
        'turn-1'
      ),
      makeEvent('sess-a', 3, { type: 'turn.started', prompt: 'Write TS snippet' }, 'turn-2'),
      makeEvent(
        'sess-a',
        6,
        {
          type: 'interaction.request',
          request_id: 'notify-1',
          kind: 'notify',
          blocking: false,
          title: null,
          message: 'checkpoint',
          tool_call_id: null,
          tool_name: null,
          arguments: null,
          input_mode: null,
          options: []
        },
        'turn-2'
      )
    ]

    const inMemoryTurn2Buffer: RuntimeEvent[] = [
      persistedEvents[2], // seq 3: turn.started
      makeEvent('sess-a', 4, { type: 'text.delta', delta: '```ts\n', content_index: 0 }, 'turn-2'),
      makeEvent(
        'sess-a',
        5,
        { type: 'text.delta', delta: 'const a = 1\n', content_index: 0 },
        'turn-2'
      ),
      persistedEvents[3] // seq 6: persisted mid-turn event
    ]

    const sessionA = makeSummary('sess-a', { status: 'running', last_seq: 6 })

    installFakeRuntimeFetch((method, url, init) => {
      if (method === 'GET' && url.pathname === '/sessions/sess-a') {
        return jsonResponse(sessionA)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a/events') {
        return jsonResponse(persistedEvents)
      }
      if (method === 'GET' && url.pathname === '/sessions/sess-a/stream') {
        const headers = new Headers(init?.headers)
        receivedLastEventId = headers.get('Last-Event-ID')
        const afterSeq = receivedLastEventId ? Number(receivedLastEventId) : 0
        streamAChannel = createSseChannel(init?.signal)
        for (const ev of inMemoryTurn2Buffer) {
          if (ev.seq > afterSeq) {
            streamAChannel.push(ev)
          }
        }
        streamAConnected.resolve()
        return streamAChannel.response
      }
      return jsonResponse({}, 404)
    })

    // User switches back to streaming session A
    await useSessionStore.getState().openSession(sessionA)
    await streamAConnected.promise

    // Must resume from just before Turn 2's turn.started (seq 2), NOT from seq 6
    expect(receivedLastEventId).toBe('2')

    // Subsequent live delta arrives after re-attaching
    streamAChannel!.push(
      makeEvent(
        'sess-a',
        7,
        { type: 'text.delta', delta: 'const b = 2\n```', content_index: 0 },
        'turn-2'
      )
    )

    await waitForCondition(() => useSessionStore.getState().events.some((e) => e.seq === 7))

    const timeline = projectEventsToTimeline(useSessionStore.getState().events)
    const turn2 = timeline.turns.find((t) => t.turnId === 'turn-2')
    const textItem = turn2?.items.find((i) => i.kind === 'text')
    expect(textItem?.kind === 'text' ? textItem.text : '').toBe(
      '```ts\nconst a = 1\nconst b = 2\n```'
    )
    streamAChannel!.close()
  })
})
