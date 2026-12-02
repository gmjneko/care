import { TERMINAL_EVENT_TYPES } from '@care/protocol'
import { SseFrameParser } from './sse-parser'
import type {
  HealthResponse,
  InteractionResponse,
  LocalSettingsResponse,
  LocalSettingsUpdate,
  RuntimeEvent,
  SessionSummary,
  SkillInfo,
  StartSessionRequest,
  StartSessionResponse,
  StoredSessionEntry
} from './runtime-types'

export class RuntimeApiError extends Error {
  public readonly status: number
  public readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'RuntimeApiError'
    this.status = status
    this.code = code
  }
}

export interface RuntimeClientConfig {
  baseUrl: string
  authToken: string | null
}

export interface StreamSessionOptions {
  afterSeq?: number
  signal?: AbortSignal
  onEvent: (event: RuntimeEvent) => void
  onError?: (error: Error) => void
  onDone?: () => void
}

export class RuntimeClient {
  private baseUrl: string
  private authToken: string | null

  constructor(config: RuntimeClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.authToken = config.authToken
  }

  public configure(config: RuntimeClientConfig): void {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.authToken = config.authToken
  }

  public healthz(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/healthz', { auth: false })
  }

  public listSessions(params?: {
    workspaceDir?: string
    limit?: number
  }): Promise<SessionSummary[]> {
    const query = new URLSearchParams()
    if (params?.workspaceDir) query.set('workspace_dir', params.workspaceDir)
    if (params?.limit !== undefined) query.set('limit', String(params.limit))
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return this.request<SessionSummary[]>('GET', `/sessions${suffix}`)
  }

  public getSession(sessionId: string): Promise<SessionSummary> {
    return this.request<SessionSummary>('GET', `/sessions/${encodeURIComponent(sessionId)}`)
  }

  public deleteSession(sessionId: string): Promise<void> {
    return this.request<void>('DELETE', `/sessions/${encodeURIComponent(sessionId)}`)
  }

  public getSessionEntries(
    sessionId: string,
    options?: { afterSeq?: number; beforeSeq?: number }
  ): Promise<StoredSessionEntry[]> {
    const query = new URLSearchParams()
    if (options?.afterSeq !== undefined && options.afterSeq > 0) {
      query.set('after_seq', String(options.afterSeq))
    }
    if (options?.beforeSeq !== undefined) {
      query.set('before_seq', String(options.beforeSeq))
    }
    const suffix = query.toString() ? `?${query.toString()}` : ''
    return this.request<StoredSessionEntry[]>(
      'GET',
      `/sessions/${encodeURIComponent(sessionId)}/entries${suffix}`
    )
  }

  public startSession(sessionId: string, body: StartSessionRequest): Promise<StartSessionResponse> {
    return this.request<StartSessionResponse>(
      'POST',
      `/sessions/${encodeURIComponent(sessionId)}/start`,
      { body }
    )
  }

  public steerSession(sessionId: string, message: string): Promise<void> {
    return this.request<void>('POST', `/sessions/${encodeURIComponent(sessionId)}/steer`, {
      body: { message }
    })
  }

  public followUpSession(sessionId: string, message: string): Promise<void> {
    return this.request<void>('POST', `/sessions/${encodeURIComponent(sessionId)}/follow-up`, {
      body: { message }
    })
  }

  public abortSession(sessionId: string): Promise<void> {
    return this.request<void>('POST', `/sessions/${encodeURIComponent(sessionId)}/abort`)
  }

  public respondInteraction(sessionId: string, response: InteractionResponse): Promise<void> {
    return this.request<void>('POST', `/sessions/${encodeURIComponent(sessionId)}/interactions`, {
      body: { response }
    })
  }

  public listSkills(workspaceDir?: string | null): Promise<SkillInfo[]> {
    const suffix = workspaceDir ? `?workspace_dir=${encodeURIComponent(workspaceDir)}` : ''
    return this.request<SkillInfo[]>('GET', `/skills${suffix}`)
  }

  public getSettings(): Promise<LocalSettingsResponse> {
    return this.request<LocalSettingsResponse>('GET', '/settings')
  }

  public updateSettings(body: LocalSettingsUpdate): Promise<LocalSettingsResponse> {
    return this.request<LocalSettingsResponse>('PUT', '/settings', { body })
  }

  /**
   * Subscribe to a session's SSE event stream using fetch + ReadableStream so Authorization
   * headers and Last-Event-ID replay work reliably in Electron.
   */
  public async streamSessionEvents(
    sessionId: string,
    options: StreamSessionOptions
  ): Promise<void> {
    let lastSeq = options.afterSeq ?? 0
    let attempts = 0
    const maxRetries = 3

    while (!options.signal?.aborted) {
      const headers: Record<string, string> = {
        Accept: 'text/event-stream'
      }
      if (this.authToken) {
        headers.Authorization = `Bearer ${this.authToken}`
      }
      if (lastSeq > 0) {
        headers['Last-Event-ID'] = String(lastSeq)
      }

      const url = `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/stream`
      let sawTerminal = false

      try {
        const response = await fetch(url, {
          method: 'GET',
          headers,
          signal: options.signal
        })

        if (!response.ok) {
          throw await this.parseHttpError(response)
        }
        if (!response.body) {
          throw new Error('SSE response body is empty')
        }

        attempts = 0
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const parser = new SseFrameParser()

        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const text = decoder.decode(value, { stream: true })
            for (const frame of parser.feed(text)) {
              const ev = JSON.parse(frame.data) as RuntimeEvent
              if (ev.seq > lastSeq) lastSeq = ev.seq
              if (TERMINAL_EVENT_TYPES.has(ev.event.type)) sawTerminal = true
              options.onEvent(ev)
            }
          }
          const remaining = decoder.decode()
          for (const frame of [...parser.feed(remaining), ...parser.flush()]) {
            const ev = JSON.parse(frame.data) as RuntimeEvent
            if (ev.seq > lastSeq) lastSeq = ev.seq
            if (TERMINAL_EVENT_TYPES.has(ev.event.type)) sawTerminal = true
            options.onEvent(ev)
          }
        } finally {
          reader.releaseLock()
        }

        options.onDone?.()
        return
      } catch (err) {
        if (options.signal?.aborted) {
          return
        }
        if (err instanceof RuntimeApiError && err.status >= 400 && err.status < 500) {
          options.onError?.(err)
          return
        }
        if (sawTerminal) {
          options.onDone?.()
          return
        }
        attempts += 1
        if (attempts > maxRetries) {
          options.onError?.(err instanceof Error ? err : new Error(String(err)))
          return
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 400 * attempts))
      }
    }
  }

  private async request<T>(
    method: string,
    path: string,
    options?: { body?: unknown; auth?: boolean }
  ): Promise<T> {
    const headers: Record<string, string> = {}
    if (options?.auth !== false && this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`
    }
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined
    })

    if (!response.ok) {
      throw await this.parseHttpError(response)
    }
    if (response.status === 204) {
      return undefined as T
    }
    return (await response.json()) as T
  }

  private async parseHttpError(response: Response): Promise<RuntimeApiError> {
    try {
      const data = (await response.json()) as {
        error?: { code?: string; message?: string }
      }
      if (data?.error?.message) {
        return new RuntimeApiError(
          response.status,
          data.error.code ?? `http_${response.status}`,
          data.error.message
        )
      }
    } catch {
      // Fall through to status text
    }
    return new RuntimeApiError(
      response.status,
      `http_${response.status}`,
      response.statusText || `HTTP ${response.status}`
    )
  }
}
