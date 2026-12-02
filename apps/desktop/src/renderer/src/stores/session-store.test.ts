import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectSessionToTimeline } from '@renderer/sdk/event-projection'
import { RuntimeClient } from '@renderer/sdk/runtime-client'
import type { RuntimeEvent, SessionSummary, StoredSessionEntry } from '@renderer/sdk/runtime-types'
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
    leaf_id: overrides.leaf_id ?? null,
    active_base_entry_seq: overrides.active_base_entry_seq ?? null,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    ...overrides
  }
}

function makeEntry(
  seq: number,
  id: string,
  role: 'user' | 'assistant',
  text: string
): StoredSessionEntry {
  return {
    seq,
    entry: {
      id,
      parentId: null,
      timestamp: `2026-12-01T10:00:${String(seq).padStart(2, '0')}.000Z`,
      type: 'message',
      message:
        role === 'user'
          ? { role: 'user', content: text, timestamp: 1764583200000 + seq * 1000 }
          : {
              role: 'assistant',
              content: [{ type: 'text', text }],
              stopReason: 'stop',
              timestamp: 1764583200000 + seq * 1000
            }
    }
  }
}

function makeEvent(sessionId: string, seq: number, event: RuntimeEvent['event']): RuntimeEvent {
  return {
    seq,
    timestamp: `2026-12-01T10:00:${String(seq).padStart(2, '0')}.000Z`,
    session_id: sessionId,
    event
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
                // Ignore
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
      const frame = `id: ${ev.seq}\nevent: ${ev.event.type}\ndata: ${JSON.stringify(ev)}\n\n`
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((r) => setTimeout(r, 15))
}

describe('useSessionStore async races, session switching, and live stream sync', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    useSessionStore.getState().startNewTask()
    useSessionStore.setState({
      sessions: [],
      activeSessionId: null,
      activeWorkspaceDir: null,
      isStreaming: false,
      entries: [],
      liveEvents: [],
      loadingSession: false,
      submittingSessionIds: {},
      error: null
    })
    useWorkbenchStore.setState({
      selectedWorkspaceDir: null,
      savedWorkspaces: [],
      selectedProfile: null,
      selectedThinkingLevel: null,
      approvalEnabled: false,
      activePageId: 'chat'
    })
    useRuntimeStore.setState({
      client: new RuntimeClient({ baseUrl: 'http://127.0.0.1:9999', authToken: 'tok' }),
      connection: {
        baseUrl: 'http://127.0.0.1:9999',
        authToken: 'tok',
        status: 'ready',
        mode: 'managed',
        error: null
      }
    })
  })

  afterEach(() => {
    useSessionStore.getState().startNewTask()
    globalThis.fetch = originalFetch
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('switching to session B while session A submitPrompt is in-flight must not hijack B stream, workspace, or error', async () => {
    const promptADeferred = createDeferred<Response>()
    const streamCalls: string[] = []
    const entriesB: StoredSessionEntry[] = [makeEntry(1, 'eb-1', 'user', 'Hello B')]

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'

      if (url.endsWith('/sessions/sess-A/start') && method === 'POST') {
        return promptADeferred.promise
      }
      if (url.includes('/sessions/sess-B/entries')) {
        return jsonResponse(entriesB)
      }
      if (url.endsWith('/sessions/sess-B') && method === 'GET') {
        return jsonResponse(makeSummary('sess-B'))
      }
      if (url.includes('/stream')) {
        streamCalls.push(url)
        const ch = createSseChannel(init?.signal)
        ch.close()
        return ch.response
      }
      if (url.includes('/sessions?limit=')) {
        return jsonResponse([makeSummary('sess-A', { status: 'running' }), makeSummary('sess-B')])
      }
      return jsonResponse({})
    }) as typeof fetch

    useSessionStore.setState({
      activeSessionId: 'sess-A',
      activeWorkspaceDir: '/workspace/sess-A',
      entries: [],
      liveEvents: []
    })

    const submitAPromise = useSessionStore.getState().submitPrompt('Prompt for A')
    await flushMicrotasks()

    await useSessionStore.getState().openSession(makeSummary('sess-B'))
    expect(useSessionStore.getState().activeSessionId).toBe('sess-B')
    expect(useSessionStore.getState().entries).toEqual(entriesB)

    promptADeferred.resolve(jsonResponse({ session_id: 'sess-A', status: 'running' }, 202))
    await submitAPromise
    await flushMicrotasks()

    const state = useSessionStore.getState()
    expect(state.activeSessionId).toBe('sess-B')
    expect(state.activeWorkspaceDir).toBe('/workspace/sess-B')
    expect(state.entries).toEqual(entriesB)
    expect(state.submittingSessionIds).toEqual({})
    expect(streamCalls).toEqual([])
  })

  it('prevents ABA stale overwrite when rapidly switching A -> B -> A', async () => {
    const firstGetA = createDeferred<Response>()
    const secondGetA = createDeferred<Response>()
    let getACallCount = 0

    const staleEntriesA: StoredSessionEntry[] = [makeEntry(1, 'ea-old', 'user', 'Stale A')]
    const freshEntriesA: StoredSessionEntry[] = [
      makeEntry(1, 'ea-1', 'user', 'Fresh A'),
      makeEntry(2, 'ea-2', 'assistant', 'Fresh reply')
    ]
    const entriesB: StoredSessionEntry[] = [makeEntry(1, 'eb-1', 'user', 'Task B')]

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/sessions/sess-A')) {
        getACallCount += 1
        return getACallCount === 1 ? firstGetA.promise : secondGetA.promise
      }
      if (url.includes('/sessions/sess-A/entries')) {
        return jsonResponse(getACallCount === 1 ? staleEntriesA : freshEntriesA)
      }
      if (url.endsWith('/sessions/sess-B')) {
        return jsonResponse(makeSummary('sess-B'))
      }
      if (url.includes('/sessions/sess-B/entries')) {
        return jsonResponse(entriesB)
      }
      return jsonResponse([])
    }) as typeof fetch

    const openA1 = useSessionStore.getState().openSession(makeSummary('sess-A'))
    const openB = useSessionStore.getState().openSession(makeSummary('sess-B'))
    const openA2 = useSessionStore.getState().openSession(makeSummary('sess-A'))

    secondGetA.resolve(jsonResponse(makeSummary('sess-A')))
    await openA2
    expect(useSessionStore.getState().entries).toEqual(freshEntriesA)

    firstGetA.resolve(jsonResponse(makeSummary('sess-A')))
    await Promise.all([openA1, openB])

    expect(useSessionStore.getState().activeSessionId).toBe('sess-A')
    expect(useSessionStore.getState().entries).toEqual(freshEntriesA)
  })

  it('loads prior entries up to active_base_entry_seq and replays live run stream when opening an active session', async () => {
    const priorEntries: StoredSessionEntry[] = [
      makeEntry(1, 'e1', 'user', 'Turn 1'),
      makeEntry(2, 'e2', 'assistant', 'Reply 1')
    ]
    const requestedEntryUrls: string[] = []
    let activeChannel: SseChannel | null = null

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/sessions/sess-live')) {
        return jsonResponse(
          makeSummary('sess-live', { status: 'running', active_base_entry_seq: 2 })
        )
      }
      if (url.includes('/sessions/sess-live/entries')) {
        requestedEntryUrls.push(url)
        return jsonResponse(priorEntries)
      }
      if (url.includes('/sessions/sess-live/stream')) {
        activeChannel = createSseChannel(init?.signal)
        return activeChannel.response
      }
      if (url.includes('/sessions?limit=')) {
        return jsonResponse([
          makeSummary('sess-live', { status: 'running', active_base_entry_seq: 2 })
        ])
      }
      return jsonResponse({})
    }) as typeof fetch

    await useSessionStore
      .getState()
      .openSession(makeSummary('sess-live', { status: 'running', active_base_entry_seq: 2 }))
    await flushMicrotasks()

    expect(requestedEntryUrls[0]).toContain('before_seq=2')
    expect(activeChannel).not.toBeNull()

    activeChannel!.push(makeEvent('sess-live', 1, { type: 'agent.started' }))
    activeChannel!.push(
      makeEvent('sess-live', 2, {
        type: 'message.started',
        message: { role: 'user', content: 'Turn 2' }
      })
    )
    activeChannel!.push(
      makeEvent('sess-live', 3, {
        type: 'text.delta',
        delta: 'Streaming...',
        contentIndex: 0,
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta: 'Streaming...', contentIndex: 0 }
      })
    )
    await flushMicrotasks()

    const { entries, liveEvents } = useSessionStore.getState()
    const timeline = projectSessionToTimeline(entries, liveEvents)
    expect(timeline.turns).toHaveLength(2)
    expect(timeline.turns[0].userText).toBe('Turn 1')
    expect(timeline.turns[1].userText).toBe('Turn 2')
    expect(timeline.isRunning).toBe(true)
  })

  it('refreshSessions registers discovered workspaces without hijacking selectedWorkspaceDir', async () => {
    useWorkbenchStore.setState({
      selectedWorkspaceDir: '/workspace/chosen',
      savedWorkspaces: ['/workspace/chosen']
    })

    globalThis.fetch = vi.fn(async () =>
      jsonResponse([
        makeSummary('s1', { workspace_dir: '/workspace/discovered-1' }),
        makeSummary('s2', { workspace_dir: '/workspace/discovered-2' })
      ])
    ) as typeof fetch

    await useSessionStore.getState().refreshSessions()
    const wb = useWorkbenchStore.getState()
    expect(wb.selectedWorkspaceDir).toBe('/workspace/chosen')
    expect(wb.savedWorkspaces).toContain('/workspace/discovered-1')
    expect(wb.savedWorkspaces).toContain('/workspace/discovered-2')
  })

  it('syncs background session status transitions and stops polling once all sessions settle', async () => {
    vi.useFakeTimers()
    let pollCount = 0

    globalThis.fetch = vi.fn(async () => {
      pollCount += 1
      if (pollCount === 1) {
        return jsonResponse([makeSummary('sess-bg', { status: 'running' })])
      }
      return jsonResponse([makeSummary('sess-bg', { status: 'idle' })])
    }) as typeof fetch

    await useSessionStore.getState().refreshSessions()
    expect(useSessionStore.getState().sessions[0].status).toBe('running')

    await vi.advanceTimersByTimeAsync(2050)
    expect(useSessionStore.getState().sessions[0].status).toBe('idle')
    expect(pollCount).toBe(2)

    await vi.advanceTimersByTimeAsync(6000)
    expect(pollCount).toBe(2)
  })

  it('does not leak error from a previous session control request after switching sessions', async () => {
    const abortDeferred = createDeferred<Response>()

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/sessions/sess-A/abort') && init?.method === 'POST') {
        return abortDeferred.promise
      }
      if (url.endsWith('/sessions/sess-B')) {
        return jsonResponse(makeSummary('sess-B'))
      }
      if (url.includes('/sessions/sess-B/entries')) {
        return jsonResponse([])
      }
      return jsonResponse([])
    }) as typeof fetch

    useSessionStore.setState({
      activeSessionId: 'sess-A',
      activeWorkspaceDir: '/workspace/sess-A',
      isStreaming: true
    })

    const abortPromise = useSessionStore.getState().abortActiveTurn()
    await useSessionStore.getState().openSession(makeSummary('sess-B'))

    abortDeferred.resolve(
      jsonResponse({ error: { code: 'state_conflict', message: 'Not running' } }, 409)
    )
    await abortPromise

    expect(useSessionStore.getState().activeSessionId).toBe('sess-B')
    expect(useSessionStore.getState().error).toBeNull()
  })
})
