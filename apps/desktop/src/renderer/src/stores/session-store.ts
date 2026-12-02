import { create } from 'zustand'
import { mergeRuntimeEvents } from '@renderer/sdk/event-projection'
import type {
  InteractionResponse,
  RuntimeEvent,
  SessionStatus,
  SessionSummary,
  StoredSessionEntry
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
  entries: StoredSessionEntry[]
  liveEvents: RuntimeEvent[]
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

const HIGH_FREQUENCY_EVENTS = new Set<string>([
  'text.delta',
  'thinking.delta',
  'toolcall.delta',
  'message.updated',
  'tool.updated',
  'tool.bash_delta'
])

function isHighFrequencyEvent(ev: RuntimeEvent): boolean {
  return HIGH_FREQUENCY_EVENTS.has(ev.event.type)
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
      isCurrentView(epoch, sessionId) ? { liveEvents: mergeRuntimeEvents(s.liveEvents, batch) } : s
    )
  }

  const enqueueEvent = (epoch: number, sessionId: string, ev: RuntimeEvent): void => {
    if (!isCurrentView(epoch, sessionId) || ev.session_id !== sessionId) return
    pendingBufferEpoch = epoch
    pendingEventsBuffer.push(ev)
    if (!isHighFrequencyEvent(ev)) {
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

  const attachSessionStream = (sessionId: string, epoch: number): void => {
    if (!isCurrentView(epoch, sessionId)) return
    cancelActiveStream()
    const client = useRuntimeStore.getState().client
    if (!client) return

    const controller = new AbortController()
    activeAbortController = controller
    set({ isStreaming: true, liveEvents: [], error: null })
    syncBackgroundPolling()

    void client.streamSessionEvents(sessionId, {
      afterSeq: 0,
      signal: controller.signal,
      onEvent: (ev) => {
        if (!isCurrentView(epoch, sessionId)) return
        enqueueEvent(epoch, sessionId, ev)
        if (
          (ev.event.type === 'interaction.requested' && ev.event.blocking) ||
          ev.event.type === 'interaction.resolved'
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
          const [latest, freshEntries] = await Promise.all([
            client.getSession(sessionId),
            client.getSessionEntries(sessionId)
          ])
          if (!isCurrentView(epoch, sessionId)) return
          const active = isActiveStatus(latest.status)
          set((s) => ({
            entries:
              active && latest.active_base_entry_seq !== null
                ? freshEntries.filter((row) => row.seq <= latest.active_base_entry_seq!)
                : freshEntries,
            liveEvents: active ? s.liveEvents : [],
            isStreaming: active,
            sessions: upsertSessionSummary(s.sessions, latest)
          }))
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
    entries: [],
    liveEvents: [],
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
        entries: [],
        liveEvents: [],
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
        entries: [],
        liveEvents: [],
        error: null
      })

      try {
        const latest = await client.getSession(session.session_id)
        if (!isCurrentView(epoch, session.session_id)) return

        const active = isActiveStatus(latest.status)
        const entries = await client.getSessionEntries(
          session.session_id,
          active && latest.active_base_entry_seq !== null
            ? { beforeSeq: latest.active_base_entry_seq }
            : undefined
        )
        if (!isCurrentView(epoch, session.session_id)) return

        set((s) => ({
          entries,
          liveEvents: [],
          isStreaming: active,
          loadingSession: false,
          sessions: upsertSessionSummary(s.sessions, latest)
        }))

        if (active) {
          attachSessionStream(session.session_id, epoch)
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
        ...(isNewSession
          ? { entries: [], liveEvents: [], isStreaming: false, loadingSession: false }
          : {})
      }))
      syncBackgroundPolling()

      try {
        await client.startSession(sessionId, {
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
          attachSessionStream(sessionId, epoch)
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
