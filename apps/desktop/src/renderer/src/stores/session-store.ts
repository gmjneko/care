import { create } from 'zustand'
import { mergeCanonicalEvents } from '@renderer/sdk/event-projection'
import type { InteractionResponse, RuntimeEvent, SessionSummary } from '@renderer/sdk/runtime-types'
import { useRuntimeStore } from './runtime-store'
import { useWorkbenchStore } from './workbench-store'

interface SessionStoreState {
  sessions: SessionSummary[]
  loadingSessions: boolean

  activeSessionId: string | null
  activeWorkspaceDir: string | null
  activeRunId: string | null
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
  abortActiveRun: () => Promise<void>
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

  const attachRunStream = (runId: string, sessionId: string, afterSeq = 0): void => {
    cancelActiveStream()
    const client = useRuntimeStore.getState().client
    if (!client) return

    const controller = new AbortController()
    activeAbortController = controller
    set({ activeRunId: runId, error: null })

    void client.streamRunEvents(runId, {
      afterSeq,
      signal: controller.signal,
      onEvent: (ev) => {
        if (get().activeSessionId !== sessionId) return
        enqueueEvent(ev)
      },
      onError: (err) => {
        if (get().activeSessionId !== sessionId) return
        flushBufferedEvents()
        set({ error: err.message, activeRunId: null })
        void get().refreshSessions()
      },
      onDone: async () => {
        if (get().activeSessionId !== sessionId) return
        flushBufferedEvents()
        try {
          const latest = await client.getSession(sessionId)
          if (get().activeSessionId === sessionId) {
            set({ activeRunId: latest.active_run_id })
          }
        } catch {
          if (get().activeSessionId === sessionId) {
            set({ activeRunId: null })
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
    activeRunId: null,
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
        activeRunId: null,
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
        activeRunId: session.active_run_id,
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
        set({
          events,
          activeRunId: latest.active_run_id,
          loadingSession: false
        })

        if (latest.active_run_id) {
          const runEvents = events.filter((e) => e.run_id === latest.active_run_id)
          const lastSeq = runEvents.length > 0 ? runEvents[runEvents.length - 1].seq : 0
          attachRunStream(latest.active_run_id, session.session_id, lastSeq)
        }
      } catch (err) {
        if (get().activeSessionId !== session.session_id) return
        set({
          loadingSession: false,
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

      set({
        submitting: true,
        error: null,
        activeSessionId: sessionId,
        activeWorkspaceDir: workspaceDir
      })

      try {
        const snap = await client.startRun({
          prompt: trimmed,
          workspace_dir: workspaceDir,
          session_id: sessionId,
          profile: wb.selectedProfile,
          thinking_level: wb.selectedThinkingLevel,
          approval_enabled: wb.approvalEnabled,
          interaction_mode: 'wait'
        })
        wb.addWorkspace(workspaceDir)
        set({ submitting: false })
        attachRunStream(snap.run_id, snap.session_id, 0)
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
      const { activeRunId } = get()
      const client = useRuntimeStore.getState().client
      if (!trimmed || !activeRunId || !client) return
      try {
        await client.followUpRun(activeRunId, trimmed)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    },

    sendSteer: async (message) => {
      const trimmed = message.trim()
      const { activeRunId } = get()
      const client = useRuntimeStore.getState().client
      if (!trimmed || !activeRunId || !client) return
      try {
        await client.steerRun(activeRunId, trimmed)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    },

    abortActiveRun: async () => {
      const { activeRunId } = get()
      const client = useRuntimeStore.getState().client
      if (!activeRunId || !client) return
      try {
        await client.abortRun(activeRunId)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    },

    respondInteraction: async (response) => {
      const { activeRunId } = get()
      const client = useRuntimeStore.getState().client
      if (!client || !activeRunId) return
      set({ error: null })
      try {
        await client.respondInteraction(activeRunId, response)
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
})
