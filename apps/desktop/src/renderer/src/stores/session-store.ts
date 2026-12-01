import { create } from 'zustand'
import { mergeCanonicalEvents } from '@renderer/sdk/event-projection'
import type {
  InteractionResponse,
  RuntimeEvent,
  SessionStatus,
  SessionSummary
} from '@renderer/sdk/runtime-types'
import { useRuntimeStore } from './runtime-store'
import { useWorkbenchStore } from './workbench-store'

const BACKGROUND_POLL_INTERVAL_MS = 2000

type FrameHandle = number | ReturnType<typeof setTimeout>

interface SessionStoreState {
  sessions: SessionSummary[]

  activeSessionId: string | null
  activeWorkspaceDir: string | null
  isStreaming: boolean
  events: RuntimeEvent[]
  loadingSession: boolean
  submittingSessionIds: Record<string, true>
  error: string | null

  refreshSessions: () => Promise<void>
  startNewTask: () => void
  openSession: (session: SessionSummary) => Promise<void>
  submitPrompt: (prompt: string) => Promise<void>
  sendFollowUp: (message: string) => Promise<void>
  sendSteer: (message: string) => Promise<void>
  abortActiveTurn: () => Promise<void>
  respondInteraction: (response: InteractionResponse) => Promise<void>
  clearError: () => void
}

function createSessionId(): string {
  return `sess-${crypto.randomUUID().slice(0, 12)}`
}

function isActiveStatus(status: SessionStatus): boolean {
  return status === 'running' || status === 'waiting_interaction'
}

function omitSessionFlag(flags: Record<string, true>, sessionId: string): Record<string, true> {
  if (!(sessionId in flags)) return flags
  const next = { ...flags }
  delete next[sessionId]
  return next
}

function upsertSessionSummary(
  sessions: readonly SessionSummary[],
  latest: SessionSummary
): SessionSummary[] {
  const index = sessions.findIndex((s) => s.session_id === latest.session_id)
  if (index === -1) return [latest, ...sessions]
  const next = sessions.slice()
  next[index] = latest
  return next
}

/**
 * Resolve the SSE resume cursor for an active session whose persisted events were just
 * fetched from SQLite. Rewinding to just before the unfinished turn's `turn.started`
 * lets the runtime replay all buffered ephemeral deltas (`text.delta`, `thinking.delta`,
 * `tool.output_delta`) even when persisted events occurred mid-turn.
 */
function resolveActiveStreamAfterSeq(events: readonly RuntimeEvent[]): number {
  const completedTurnIds = new Set<string>()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev.payload.type === 'turn.completed' || ev.payload.type === 'runtime.error') {
      completedTurnIds.add(ev.turn_id)
    } else if (ev.payload.type === 'turn.started' && !completedTurnIds.has(ev.turn_id)) {
      return Math.max(0, ev.seq - 1)
    }
  }
  return events.length > 0 ? events[events.length - 1].seq : 0
}

function scheduleFrame(cb: () => void): FrameHandle {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(cb)
  }
  return setTimeout(cb, 0)
}

function cancelFrame(handle: FrameHandle): void {
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle as number)
  } else {
    clearTimeout(handle)
  }
}

export const useSessionStore = create<SessionStoreState>((set, get) => {
  let viewEpoch = 0
  let refreshSeq = 0
  let activeAbortController: AbortController | null = null
  let pendingEventsBuffer: RuntimeEvent[] = []
  let pendingBufferEpoch = 0
  let frameHandle: FrameHandle | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null

  const isCurrentView = (epoch: number, sessionId: string): boolean =>
    viewEpoch === epoch && get().activeSessionId === sessionId

  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  const hasActiveSessions = (): boolean => {
    const state = get()
    return (
      state.isStreaming ||
      Object.keys(state.submittingSessionIds).length > 0 ||
      state.sessions.some((s) => isActiveStatus(s.status))
    )
  }

  const syncBackgroundPolling = (): void => {
    const client = useRuntimeStore.getState().client
    if (!client || !hasActiveSessions()) {
      clearPollTimer()
      return
    }
    if (pollTimer !== null) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      void fetchSessions(false)
    }, BACKGROUND_POLL_INTERVAL_MS)
  }

  const cancelActiveStream = (): void => {
    if (activeAbortController) {
      activeAbortController.abort()
      activeAbortController = null
    }
    if (frameHandle !== null) {
      cancelFrame(frameHandle)
      frameHandle = null
    }
    pendingEventsBuffer = []
  }

  const flushBufferedEvents = (epoch: number, sessionId: string): void => {
    if (frameHandle !== null) {
      cancelFrame(frameHandle)
      frameHandle = null
    }
    if (pendingBufferEpoch !== epoch || !isCurrentView(epoch, sessionId)) {
      if (pendingBufferEpoch === epoch) {
        pendingEventsBuffer = []
      }
      return
    }
    if (pendingEventsBuffer.length === 0) return
    const batch = pendingEventsBuffer
    pendingEventsBuffer = []
    set((s) =>
      isCurrentView(epoch, sessionId) ? { events: mergeCanonicalEvents(s.events, batch) } : s
    )
  }

  const enqueueEvent = (epoch: number, sessionId: string, ev: RuntimeEvent): void => {
    if (!isCurrentView(epoch, sessionId) || ev.session_id !== sessionId) return
    pendingBufferEpoch = epoch
    pendingEventsBuffer.push(ev)
    if (!ev.is_ephemeral) {
      flushBufferedEvents(epoch, sessionId)
      return
    }
    if (frameHandle === null) {
      frameHandle = scheduleFrame(() => flushBufferedEvents(epoch, sessionId))
    }
  }

  const fetchSessions = async (reportError: boolean): Promise<void> => {
    const client = useRuntimeStore.getState().client
    if (!client) {
      clearPollTimer()
      return
    }
    const seq = ++refreshSeq
    try {
      const sessions = await client.listSessions({ limit: 100 })
      if (seq !== refreshSeq) return
      set({ sessions })
      const dirs = sessions.map((s) => s.workspace_dir).filter(Boolean)
      if (dirs.length > 0) {
        useWorkbenchStore.getState().registerWorkspaces(dirs)
      }
    } catch (err) {
      if (reportError && seq === refreshSeq) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      syncBackgroundPolling()
    }
  }

  const attachSessionStream = (sessionId: string, epoch: number, afterSeq = 0): void => {
    if (!isCurrentView(epoch, sessionId)) return
    cancelActiveStream()
    const client = useRuntimeStore.getState().client
    if (!client) return

    const controller = new AbortController()
    activeAbortController = controller
    set({ isStreaming: true, error: null })
    syncBackgroundPolling()

    void client.streamSessionEvents(sessionId, {
      afterSeq,
      signal: controller.signal,
      onEvent: (ev) => {
        if (!isCurrentView(epoch, sessionId)) return
        enqueueEvent(epoch, sessionId, ev)
        if (
          (ev.payload.type === 'interaction.request' && ev.payload.blocking) ||
          ev.payload.type === 'interaction.resolved'
        ) {
          void fetchSessions(false)
        }
      },
      onError: (err) => {
        if (!isCurrentView(epoch, sessionId)) return
        flushBufferedEvents(epoch, sessionId)
        set({ error: err.message, isStreaming: false })
        void fetchSessions(false)
      },
      onDone: async () => {
        if (!isCurrentView(epoch, sessionId)) return
        flushBufferedEvents(epoch, sessionId)
        try {
          const latest = await client.getSession(sessionId)
          if (!isCurrentView(epoch, sessionId)) return
          const active = isActiveStatus(latest.status)
          const curEvents = get().events
          const lastLocalSeq = curEvents.length > 0 ? curEvents[curEvents.length - 1].seq : 0

          if (!active && latest.last_seq > lastLocalSeq) {
            const tail = await client.getSessionEvents(sessionId, lastLocalSeq)
            if (!isCurrentView(epoch, sessionId)) return
            set((s) => ({
              events: mergeCanonicalEvents(s.events, tail),
              isStreaming: false,
              sessions: upsertSessionSummary(s.sessions, latest)
            }))
          } else {
            set((s) => ({
              isStreaming: active,
              sessions: upsertSessionSummary(s.sessions, latest)
            }))
          }
        } catch {
          if (isCurrentView(epoch, sessionId)) {
            set({ isStreaming: false })
          }
        }
        await fetchSessions(false)
      }
    })
  }

  return {
    sessions: [],

    activeSessionId: null,
    activeWorkspaceDir: null,
    isStreaming: false,
    events: [],
    loadingSession: false,
    submittingSessionIds: {},
    error: null,

    clearError: () => set({ error: null }),

    refreshSessions: () => fetchSessions(true),

    startNewTask: () => {
      viewEpoch += 1
      cancelActiveStream()
      useWorkbenchStore.getState().setActivePage('chat')
      set({
        activeSessionId: null,
        activeWorkspaceDir: null,
        isStreaming: false,
        loadingSession: false,
        events: [],
        error: null
      })
      syncBackgroundPolling()
    },

    openSession: async (session) => {
      const client = useRuntimeStore.getState().client
      if (!client) return
      viewEpoch += 1
      const epoch = viewEpoch
      cancelActiveStream()

      const wb = useWorkbenchStore.getState()
      wb.setActivePage('chat')
      wb.setSelectedWorkspace(session.workspace_dir)

      set({
        activeSessionId: session.session_id,
        activeWorkspaceDir: session.workspace_dir,
        isStreaming: isActiveStatus(session.status),
        loadingSession: true,
        events: [],
        error: null
      })

      try {
        let [events, latest] = await Promise.all([
          client.getSessionEvents(session.session_id),
          client.getSession(session.session_id)
        ])
        if (!isCurrentView(epoch, session.session_id)) return

        let active = isActiveStatus(latest.status)
        let lastSeq = events.length > 0 ? events[events.length - 1].seq : 0

        // Reconcile snapshot skew between concurrent getSessionEvents and getSession calls.
        if (!active && lastSeq > latest.last_seq) {
          latest = await client.getSession(session.session_id)
          if (!isCurrentView(epoch, session.session_id)) return
          active = isActiveStatus(latest.status)
        }
        if (!active && latest.last_seq > lastSeq) {
          const tail = await client.getSessionEvents(session.session_id, lastSeq)
          if (!isCurrentView(epoch, session.session_id)) return
          events = mergeCanonicalEvents(events, tail)
          lastSeq = events.length > 0 ? events[events.length - 1].seq : 0
        }

        set((s) => ({
          events,
          isStreaming: active,
          loadingSession: false,
          sessions: upsertSessionSummary(s.sessions, latest)
        }))

        if (active) {
          attachSessionStream(session.session_id, epoch, resolveActiveStreamAfterSeq(events))
        } else {
          syncBackgroundPolling()
        }
      } catch (err) {
        if (!isCurrentView(epoch, session.session_id)) return
        set({
          loadingSession: false,
          isStreaming: false,
          error: err instanceof Error ? err.message : String(err)
        })
        syncBackgroundPolling()
      }
    },

    submitPrompt: async (prompt) => {
      const trimmed = prompt.trim()
      if (!trimmed) return
      const client = useRuntimeStore.getState().client
      if (!client) {
        set({ error: '本地 Runtime 尚未就绪' })
        return
      }

      const wb = useWorkbenchStore.getState()
      const state = get()

      const workspaceDir = state.activeWorkspaceDir || wb.selectedWorkspaceDir
      if (!workspaceDir) {
        set({ error: '请先在下方选择一个本地项目目录' })
        return
      }

      const isNewSession = !state.activeSessionId
      const sessionId = state.activeSessionId || createSessionId()
      if (state.submittingSessionIds[sessionId]) return

      const prevLastSeq =
        !isNewSession && state.events.length > 0 ? state.events[state.events.length - 1].seq : 0

      if (isNewSession) {
        viewEpoch += 1
        cancelActiveStream()
      }
      const epoch = viewEpoch

      set((s) => ({
        submittingSessionIds: { ...s.submittingSessionIds, [sessionId]: true },
        error: null,
        activeSessionId: sessionId,
        activeWorkspaceDir: workspaceDir,
        ...(isNewSession ? { events: [], isStreaming: false, loadingSession: false } : {})
      }))
      syncBackgroundPolling()

      try {
        await client.promptSession(sessionId, {
          prompt: trimmed,
          workspace_dir: workspaceDir,
          profile: wb.selectedProfile,
          thinking_level: wb.selectedThinkingLevel,
          approval_enabled: wb.approvalEnabled,
          interaction_mode: 'wait'
        })
        wb.registerWorkspaces([workspaceDir])
        set((s) => ({
          submittingSessionIds: omitSessionFlag(s.submittingSessionIds, sessionId)
        }))
        if (isCurrentView(epoch, sessionId)) {
          attachSessionStream(sessionId, epoch, prevLastSeq)
        }
        void fetchSessions(false)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        set((s) => ({
          submittingSessionIds: omitSessionFlag(s.submittingSessionIds, sessionId),
          ...(isCurrentView(epoch, sessionId) ? { error: message } : {})
        }))
        syncBackgroundPolling()
      }
    },

    sendFollowUp: async (message) => {
      const trimmed = message.trim()
      const { activeSessionId, isStreaming } = get()
      const client = useRuntimeStore.getState().client
      if (!trimmed || !activeSessionId || !isStreaming || !client) return
      const sessionId = activeSessionId
      const epoch = viewEpoch
      try {
        await client.followUpSession(sessionId, trimmed)
      } catch (err) {
        if (isCurrentView(epoch, sessionId)) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      }
    },

    sendSteer: async (message) => {
      const trimmed = message.trim()
      const { activeSessionId, isStreaming } = get()
      const client = useRuntimeStore.getState().client
      if (!trimmed || !activeSessionId || !isStreaming || !client) return
      const sessionId = activeSessionId
      const epoch = viewEpoch
      try {
        await client.steerSession(sessionId, trimmed)
      } catch (err) {
        if (isCurrentView(epoch, sessionId)) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      }
    },

    abortActiveTurn: async () => {
      const { activeSessionId, isStreaming } = get()
      const client = useRuntimeStore.getState().client
      if (!activeSessionId || !isStreaming || !client) return
      const sessionId = activeSessionId
      const epoch = viewEpoch
      try {
        await client.abortSession(sessionId)
      } catch (err) {
        if (isCurrentView(epoch, sessionId)) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      }
    },

    respondInteraction: async (response) => {
      const { activeSessionId } = get()
      const client = useRuntimeStore.getState().client
      if (!client || !activeSessionId) return
      const sessionId = activeSessionId
      const epoch = viewEpoch
      set({ error: null })
      try {
        await client.respondInteraction(sessionId, response)
      } catch (err) {
        if (isCurrentView(epoch, sessionId)) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      }
    }
  }
})
