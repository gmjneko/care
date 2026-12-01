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

interface SessionStoreState {
  sessions: SessionSummary[]
  loadingSessions: boolean

  activeSessionId: string | null
  activeWorkspaceDir: string | null
  isStreaming: boolean
  events: RuntimeEvent[]
  loadingSession: boolean
  submitting: boolean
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

let activeAbortController: AbortController | null = null
let pendingEventsBuffer: RuntimeEvent[] = []
let rafScheduled = false

function cancelActiveStream(): void {
  if (activeAbortController) {
    activeAbortController.abort()
    activeAbortController = null
  }
  pendingEventsBuffer = []
  rafScheduled = false
}

function createSessionId(): string {
  return `sess-${crypto.randomUUID().slice(0, 12)}`
}

function isActiveStatus(status: SessionStatus): boolean {
  return status === 'running' || status === 'waiting_interaction'
}

export const useSessionStore = create<SessionStoreState>((set, get) => {
  const flushBufferedEvents = (): void => {
    rafScheduled = false
    if (pendingEventsBuffer.length === 0) return
    const batch = pendingEventsBuffer
    pendingEventsBuffer = []
    set((s) => ({ events: mergeCanonicalEvents(s.events, batch) }))
  }

  const enqueueEvent = (ev: RuntimeEvent): void => {
    pendingEventsBuffer.push(ev)
    if (!ev.is_ephemeral) {
      flushBufferedEvents()
      return
    }
    if (!rafScheduled) {
      rafScheduled = true
      requestAnimationFrame(flushBufferedEvents)
    }
  }

  const attachSessionStream = (sessionId: string, afterSeq = 0): void => {
    cancelActiveStream()
    const client = useRuntimeStore.getState().client
    if (!client) return

    const controller = new AbortController()
    activeAbortController = controller
    set({ isStreaming: true, error: null })

    void client.streamSessionEvents(sessionId, {
      afterSeq,
      signal: controller.signal,
      onEvent: (ev) => {
        if (get().activeSessionId !== sessionId) return
        enqueueEvent(ev)
      },
      onError: (err) => {
        if (get().activeSessionId !== sessionId) return
        flushBufferedEvents()
        set({ error: err.message, isStreaming: false })
        void get().refreshSessions()
      },
      onDone: async () => {
        if (get().activeSessionId !== sessionId) return
        flushBufferedEvents()
        try {
          const latest = await client.getSession(sessionId)
          if (get().activeSessionId === sessionId) {
            set({ isStreaming: isActiveStatus(latest.status) })
          }
        } catch {
          if (get().activeSessionId === sessionId) {
            set({ isStreaming: false })
          }
        }
        await get().refreshSessions()
      }
    })
  }

  return {
    sessions: [],
    loadingSessions: false,

    activeSessionId: null,
    activeWorkspaceDir: null,
    isStreaming: false,
    events: [],
    loadingSession: false,
    submitting: false,
    error: null,

    clearError: () => set({ error: null }),

    refreshSessions: async () => {
      const client = useRuntimeStore.getState().client
      if (!client) return
      set({ loadingSessions: true })
      try {
        const sessions = await client.listSessions({ limit: 100 })
        set({ sessions, loadingSessions: false })
        const wb = useWorkbenchStore.getState()
        for (const s of sessions) {
          if (s.workspace_dir && !wb.savedWorkspaces.includes(s.workspace_dir)) {
            wb.addWorkspace(s.workspace_dir)
          }
        }
      } catch (err) {
        set({
          loadingSessions: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    },

    startNewTask: () => {
      cancelActiveStream()
      useWorkbenchStore.getState().setActivePage('chat')
      set({
        activeSessionId: null,
        activeWorkspaceDir: null,
        isStreaming: false,
        events: [],
        error: null
      })
    },

    openSession: async (session) => {
      const client = useRuntimeStore.getState().client
      if (!client) return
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
        const [events, latest] = await Promise.all([
          client.getSessionEvents(session.session_id),
          client.getSession(session.session_id)
        ])
        if (get().activeSessionId !== session.session_id) return
        const active = isActiveStatus(latest.status)
        set({
          events,
          isStreaming: active,
          loadingSession: false
        })

        if (active) {
          const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0
          attachSessionStream(session.session_id, lastSeq)
        }
      } catch (err) {
        if (get().activeSessionId !== session.session_id) return
        set({
          loadingSession: false,
          isStreaming: false,
          error: err instanceof Error ? err.message : String(err)
        })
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

      const sessionId = state.activeSessionId || createSessionId()
      const prevLastSeq = state.events.length > 0 ? state.events[state.events.length - 1].seq : 0

      set({
        submitting: true,
        error: null,
        activeSessionId: sessionId,
        activeWorkspaceDir: workspaceDir
      })

      try {
        await client.promptSession(sessionId, {
          prompt: trimmed,
          workspace_dir: workspaceDir,
          profile: wb.selectedProfile,
          thinking_level: wb.selectedThinkingLevel,
          approval_enabled: wb.approvalEnabled,
          interaction_mode: 'wait'
        })
        wb.addWorkspace(workspaceDir)
        set({ submitting: false })
        attachSessionStream(sessionId, prevLastSeq)
        void get().refreshSessions()
      } catch (err) {
        set({
          submitting: false,
          error: err instanceof Error ? err.message : String(err)
        })
      }
    },

    sendFollowUp: async (message) => {
      const trimmed = message.trim()
      const { activeSessionId, isStreaming } = get()
      const client = useRuntimeStore.getState().client
      if (!trimmed || !activeSessionId || !isStreaming || !client) return
      try {
        await client.followUpSession(activeSessionId, trimmed)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    },

    sendSteer: async (message) => {
      const trimmed = message.trim()
      const { activeSessionId, isStreaming } = get()
      const client = useRuntimeStore.getState().client
      if (!trimmed || !activeSessionId || !isStreaming || !client) return
      try {
        await client.steerSession(activeSessionId, trimmed)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    },

    abortActiveTurn: async () => {
      const { activeSessionId, isStreaming } = get()
      const client = useRuntimeStore.getState().client
      if (!activeSessionId || !isStreaming || !client) return
      try {
        await client.abortSession(activeSessionId)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    },

    respondInteraction: async (response) => {
      const { activeSessionId } = get()
      const client = useRuntimeStore.getState().client
      if (!client || !activeSessionId) return
      set({ error: null })
      try {
        await client.respondInteraction(activeSessionId, response)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
})
