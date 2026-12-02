import type {
  InteractionRequestEvent,
  RuntimeEvent,
  StoredSessionEntry,
  TokenUsage
} from './runtime-types'

export type ToolCategory = 'read' | 'command' | 'action'

export interface ProjectedToolCall {
  toolCallId: string
  toolName: string
  category: ToolCategory
  arguments: Record<string, unknown>
  output: string
  status: 'running' | 'completed' | 'error'
  durationMs: number | null
}

export interface ToolSummaryCounts {
  actions: number
  reads: number
  commands: number
}

export type ProjectedTurnItem =
  | {
      id: string
      kind: 'thinking'
      text: string
      streaming: boolean
      durationMs: number | null
    }
  | {
      id: string
      kind: 'text'
      text: string
      streaming: boolean
    }
  | {
      id: string
      kind: 'tool_group'
      toolCalls: ProjectedToolCall[]
      counts: ToolSummaryCounts
    }
  | {
      id: string
      kind: 'notice'
      noticeKind: 'compaction' | 'retry'
      text: string
    }

export interface ProjectedTurn {
  id: string
  userText: string | null
  items: ProjectedTurnItem[]
  status: 'running' | 'completed' | 'failed' | 'aborted'
  startedAt: string
  completedAt: string | null
  durationMs: number | null
  usage: TokenUsage | null
  error: string | null
}

export interface ProjectedTimeline {
  turns: ProjectedTurn[]
  liveInteractions: InteractionRequestEvent[]
  latestUsage: TokenUsage | null
  isRunning: boolean
}

const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'glob', 'list_dir', 'search'])
const COMMAND_TOOLS = new Set(['bash', 'shell', 'exec', 'terminal', 'run_command'])

export function formatDurationZh(ms: number | null): string {
  if (ms === null || ms < 0) return ''
  const secs = Math.max(1, Math.round(ms / 1000))
  if (secs < 60) return `${secs}秒`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem > 0 ? `${mins}分 ${rem}秒` : `${mins}分`
}

export function classifyTool(toolName: string): ToolCategory {
  const lower = toolName.toLowerCase()
  if (READ_TOOLS.has(lower) || lower.startsWith('read_') || lower.startsWith('search_')) {
    return 'read'
  }
  if (COMMAND_TOOLS.has(lower) || lower.includes('bash') || lower.includes('shell')) {
    return 'command'
  }
  return 'action'
}

export function mergeRuntimeEvents(
  base: readonly RuntimeEvent[],
  incoming: readonly RuntimeEvent[]
): RuntimeEvent[] {
  const seen = new Set<number>()
  const merged: RuntimeEvent[] = []
  let needsSort = false
  let prevSeq = 0

  const append = (ev: RuntimeEvent): void => {
    if (seen.has(ev.seq)) return
    seen.add(ev.seq)
    if (ev.seq < prevSeq) {
      needsSort = true
    }
    prevSeq = ev.seq
    merged.push(ev)
  }

  for (const ev of base) append(ev)
  for (const ev of incoming) append(ev)

  if (needsSort) {
    merged.sort((a, b) => a.seq - b.seq)
  }
  return merged
}

function extractUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as Record<string, unknown>
  const input = Math.max(0, Math.round(typeof u.input === 'number' ? u.input : 0))
  const output = Math.max(0, Math.round(typeof u.output === 'number' ? u.output : 0))
  const cacheRead = Math.max(0, Math.round(typeof u.cacheRead === 'number' ? u.cacheRead : 0))
  const cacheWrite = Math.max(0, Math.round(typeof u.cacheWrite === 'number' ? u.cacheWrite : 0))
  const totalTokens = Math.max(
    0,
    Math.round(
      typeof u.totalTokens === 'number' ? u.totalTokens : input + output + cacheRead + cacheWrite
    )
  )
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 && totalTokens === 0) {
    return null
  }
  return { input, output, cacheRead, cacheWrite, totalTokens }
}

function extractPlainText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && typeof block === 'object') {
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') return b.text
      }
      return ''
    })
    .join('')
}

function extractToolText(result: unknown): string {
  if (typeof result === 'string') return result
  if (!result || typeof result !== 'object') return ''
  const obj = result as Record<string, unknown>
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((item) => {
        if (typeof item === 'string') return item
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          return (item as { text: string }).text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (typeof obj.output === 'string') return obj.output
  return ''
}

function pushToolCall(
  turn: ProjectedTurn,
  toolIndex: Map<string, ProjectedToolCall>,
  params: {
    idPrefix: string
    toolCallId: string
    toolName: string
    args: unknown
    status: 'running' | 'completed' | 'error'
  }
): ProjectedToolCall {
  const existing = toolIndex.get(params.toolCallId)
  if (existing) return existing

  const category = classifyTool(params.toolName)
  const item: ProjectedToolCall = {
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    category,
    arguments:
      params.args && typeof params.args === 'object' && !Array.isArray(params.args)
        ? (params.args as Record<string, unknown>)
        : {},
    output: '',
    status: params.status,
    durationMs: null
  }
  toolIndex.set(params.toolCallId, item)

  const last = turn.items[turn.items.length - 1]
  if (last && last.kind === 'tool_group') {
    last.toolCalls.push(item)
    if (category === 'read') last.counts.reads += 1
    else if (category === 'command') last.counts.commands += 1
    else last.counts.actions += 1
  } else {
    turn.items.push({
      id: `${params.idPrefix}:tools:${params.toolCallId}`,
      kind: 'tool_group',
      toolCalls: [item],
      counts: {
        actions: category === 'action' ? 1 : 0,
        reads: category === 'read' ? 1 : 0,
        commands: category === 'command' ? 1 : 0
      }
    })
  }
  return item
}

function toIsoFromTimestamp(ts: unknown, fallback: string): string {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return new Date(ts).toISOString()
  }
  if (typeof ts === 'string' && ts) return ts
  return fallback
}

/**
 * Pure deterministic projection from:
 * 1) Persisted `pi-sdk` `SessionEntry[]` (single source of truth in SQLite/MySQL)
 * 2) Live `RuntimeEvent[]` (verbatim Pi `AgentSessionEvent` + HITL events for an active run)
 */
export function projectSessionToTimeline(
  entries: readonly StoredSessionEntry[],
  liveEvents: readonly RuntimeEvent[] = []
): ProjectedTimeline {
  const turns: ProjectedTurn[] = []
  const toolIndex = new Map<string, ProjectedToolCall>()
  const pendingInteractions = new Map<string, InteractionRequestEvent>()
  let latestUsage: TokenUsage | null = null
  let isRunning = false

  // --- Phase 1: Project durable Pi SessionEntry history ---
  let currentTurn: ProjectedTurn | null = null

  const ensurePersistedTurn = (id: string, startedAt: string): ProjectedTurn => {
    if (!currentTurn) {
      currentTurn = {
        id,
        userText: null,
        items: [],
        status: 'completed',
        startedAt,
        completedAt: startedAt,
        durationMs: null,
        usage: null,
        error: null
      }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (const row of entries) {
    const entry = row.entry
    const ts = entry.timestamp || new Date().toISOString()

    if (entry.type === 'message') {
      const msg = entry.message as Record<string, unknown> | undefined
      if (!msg || typeof msg !== 'object') continue
      const role = msg.role

      if (role === 'user') {
        const msgTs = toIsoFromTimestamp(msg.timestamp, ts)
        currentTurn = {
          id: `entry:${entry.id}`,
          userText: extractPlainText(msg.content),
          items: [],
          status: 'completed',
          startedAt: msgTs,
          completedAt: msgTs,
          durationMs: null,
          usage: null,
          error: null
        }
        turns.push(currentTurn)
      } else if (role === 'assistant') {
        const turn = ensurePersistedTurn(`entry:${entry.id}`, ts)
        const content = msg.content
        if (typeof content === 'string' && content) {
          turn.items.push({
            id: `${entry.id}:text:0`,
            kind: 'text',
            text: content,
            streaming: false
          })
        } else if (Array.isArray(content)) {
          content.forEach((rawBlock, idx) => {
            if (!rawBlock || typeof rawBlock !== 'object') return
            const block = rawBlock as Record<string, unknown>
            if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
              turn.items.push({
                id: `${entry.id}:think:${idx}`,
                kind: 'thinking',
                text: block.thinking,
                streaming: false,
                durationMs: null
              })
            } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
              turn.items.push({
                id: `${entry.id}:text:${idx}`,
                kind: 'text',
                text: block.text,
                streaming: false
              })
            } else if (block.type === 'toolCall' && typeof block.id === 'string') {
              pushToolCall(turn, toolIndex, {
                idPrefix: entry.id,
                toolCallId: block.id,
                toolName: typeof block.name === 'string' ? block.name : 'tool',
                args: block.arguments,
                status: 'completed'
              })
            }
          })
        }

        const usage = extractUsage(msg.usage)
        if (usage) {
          turn.usage = usage
          latestUsage = usage
        }

        const msgEndTs = toIsoFromTimestamp(msg.timestamp, ts)
        turn.completedAt = msgEndTs
        const startMs = Date.parse(turn.startedAt)
        const endMs = Date.parse(msgEndTs)
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
          turn.durationMs = endMs - startMs
        }

        const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : null
        if (stopReason === 'aborted') {
          turn.status = 'aborted'
        } else if (stopReason === 'error') {
          turn.status = 'failed'
          turn.error =
            typeof msg.errorMessage === 'string' && msg.errorMessage.trim()
              ? msg.errorMessage
              : 'Provider returned an error stop reason'
        }
      } else if (role === 'toolResult') {
        const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : null
        if (callId) {
          const tool = toolIndex.get(callId)
          if (tool) {
            tool.output = extractToolText(msg)
            tool.status = msg.isError ? 'error' : 'completed'
          }
        }
      }
    } else if (entry.type === 'compaction') {
      const turn = ensurePersistedTurn(`entry:${entry.id}`, ts)
      const summary = typeof entry.summary === 'string' ? entry.summary : ''
      turn.items.push({
        id: `${entry.id}:compaction`,
        kind: 'notice',
        noticeKind: 'compaction',
        text: `上下文已压缩${summary ? `：${summary}` : ''}`
      })
    } else if (entry.type === 'branch_summary') {
      const turn = ensurePersistedTurn(`entry:${entry.id}`, ts)
      const summary = typeof entry.summary === 'string' ? entry.summary : ''
      turn.items.push({
        id: `${entry.id}:branch`,
        kind: 'notice',
        noticeKind: 'compaction',
        text: `分支摘要${summary ? `：${summary}` : ''}`
      })
    }
  }

  // --- Phase 2: Overlay live verbatim Pi AgentSessionEvent stream ---
  let liveTurn: ProjectedTurn | null = null
  let openThinking: Extract<ProjectedTurnItem, { kind: 'thinking' }> | null = null
  let openThinkingStartMs: number | null = null
  let openText: Extract<ProjectedTurnItem, { kind: 'text' }> | null = null
  const toolStartTimes = new Map<string, number>()

  const closeOpenStep = (eventTs: string): void => {
    if (openThinking && openThinking.streaming) {
      openThinking.streaming = false
      if (openThinking.durationMs === null && openThinkingStartMs !== null) {
        openThinking.durationMs = Math.max(0, Date.parse(eventTs) - openThinkingStartMs)
      }
    }
    if (openText) {
      openText.streaming = false
    }
    openThinking = null
    openThinkingStartMs = null
    openText = null
  }

  const ensureLiveTurn = (ev: RuntimeEvent, userText: string | null = null): ProjectedTurn => {
    if (!liveTurn) {
      liveTurn = {
        id: `live:${ev.seq}`,
        userText,
        items: [],
        status: 'running',
        startedAt: ev.timestamp,
        completedAt: null,
        durationMs: null,
        usage: null,
        error: null
      }
      turns.push(liveTurn)
    } else if (userText && !liveTurn.userText) {
      liveTurn.userText = userText
    }
    return liveTurn
  }

  for (const ev of liveEvents) {
    const p = ev.event
    const eventTs = ev.timestamp

    switch (p.type) {
      case 'agent.started': {
        isRunning = true
        pendingInteractions.clear()
        ensureLiveTurn(ev)
        break
      }

      case 'message.started': {
        const role = p.message?.role
        if (role === 'user') {
          const text = extractPlainText(p.message.content)
          // Start a fresh turn if the previous turn already had a user prompt (e.g. steer/followUp)
          const existingTurn = liveTurn as ProjectedTurn | null
          if (existingTurn && existingTurn.userText && existingTurn.items.length > 0) {
            closeOpenStep(eventTs)
            existingTurn.status = 'completed'
            existingTurn.completedAt = eventTs
            liveTurn = null
          }
          ensureLiveTurn(ev, text)
        }
        break
      }

      case 'thinking.delta': {
        const turn = ensureLiveTurn(ev)
        if (!openThinking) {
          openThinking = {
            id: `live:think:${ev.seq}`,
            kind: 'thinking',
            text: p.delta,
            streaming: true,
            durationMs: null
          }
          openThinkingStartMs = Date.parse(eventTs)
          turn.items.push(openThinking)
        } else {
          openThinking.text += p.delta
        }
        const usage = extractUsage(p.message?.usage)
        if (usage) {
          turn.usage = usage
          latestUsage = usage
        }
        break
      }

      case 'text.delta': {
        const turn = ensureLiveTurn(ev)
        if (openThinking && openThinking.streaming) {
          openThinking.streaming = false
          if (openThinkingStartMs !== null) {
            openThinking.durationMs = Math.max(0, Date.parse(eventTs) - openThinkingStartMs)
          }
        }
        if (!openText) {
          openText = {
            id: `live:text:${ev.seq}`,
            kind: 'text',
            text: p.delta,
            streaming: true
          }
          turn.items.push(openText)
        } else {
          openText.text += p.delta
        }
        const usage = extractUsage(p.message?.usage)
        if (usage) {
          turn.usage = usage
          latestUsage = usage
        }
        break
      }

      case 'toolcall.delta':
      case 'message.updated': {
        const turn = ensureLiveTurn(ev)
        const usage = extractUsage(p.message?.usage)
        if (usage) {
          turn.usage = usage
          latestUsage = usage
        }
        break
      }

      case 'message.ended': {
        const msg = p.message
        const role = msg?.role
        if (role === 'user') {
          ensureLiveTurn(ev, extractPlainText(msg.content))
        } else if (role === 'assistant') {
          const turn = ensureLiveTurn(ev)
          const content = msg.content
          let fullThinking = ''
          let fullText = ''
          if (typeof content === 'string') {
            fullText = content
          } else if (Array.isArray(content)) {
            for (const rawBlock of content) {
              if (!rawBlock || typeof rawBlock !== 'object') continue
              const block = rawBlock as Record<string, unknown>
              if (block.type === 'thinking' && typeof block.thinking === 'string') {
                fullThinking += block.thinking
              } else if (block.type === 'text' && typeof block.text === 'string') {
                fullText += block.text
              }
            }
          }

          if (openThinking) {
            openThinking.streaming = false
            if (openThinking.durationMs === null && openThinkingStartMs !== null) {
              openThinking.durationMs = Math.max(0, Date.parse(eventTs) - openThinkingStartMs)
            }
            if (fullThinking) openThinking.text = fullThinking
          } else if (fullThinking) {
            turn.items.push({
              id: `live:think:${ev.seq}`,
              kind: 'thinking',
              text: fullThinking,
              streaming: false,
              durationMs: null
            })
          }

          if (openText) {
            openText.streaming = false
            if (fullText) openText.text = fullText
          } else if (fullText) {
            turn.items.push({
              id: `live:text:${ev.seq}`,
              kind: 'text',
              text: fullText,
              streaming: false
            })
          }

          openThinking = null
          openThinkingStartMs = null
          openText = null

          const usage = extractUsage(msg.usage)
          if (usage) {
            turn.usage = usage
            latestUsage = usage
          }

          if (msg.stopReason === 'error') {
            turn.error =
              typeof msg.errorMessage === 'string' && msg.errorMessage.trim()
                ? msg.errorMessage
                : 'Provider returned an error stop reason'
          }
        }
        break
      }

      case 'tool.started': {
        closeOpenStep(eventTs)
        const turn = ensureLiveTurn(ev)
        toolStartTimes.set(p.toolCallId, Date.parse(eventTs))
        pushToolCall(turn, toolIndex, {
          idPrefix: `live:${ev.seq}`,
          toolCallId: p.toolCallId,
          toolName: p.toolName,
          args: p.args,
          status: 'running'
        })
        break
      }

      case 'tool.updated': {
        const tool = toolIndex.get(p.toolCallId)
        if (tool) {
          const text = extractToolText(p.partialResult)
          if (text) tool.output = text
        }
        break
      }

      case 'tool.ended': {
        const tool = toolIndex.get(p.toolCallId)
        const startedAt = toolStartTimes.get(p.toolCallId)
        toolStartTimes.delete(p.toolCallId)
        if (tool) {
          tool.output = extractToolText(p.result)
          tool.status = p.isError ? 'error' : 'completed'
          tool.durationMs =
            startedAt !== undefined && Number.isFinite(startedAt)
              ? Math.max(0, Date.parse(eventTs) - startedAt)
              : null
        }
        break
      }

      case 'compaction.started': {
        closeOpenStep(eventTs)
        const turn = ensureLiveTurn(ev)
        turn.items.push({
          id: `live:compaction:${ev.seq}`,
          kind: 'notice',
          noticeKind: 'compaction',
          text: '正在压缩对话上下文...'
        })
        break
      }

      case 'compaction.ended': {
        closeOpenStep(eventTs)
        const turn = ensureLiveTurn(ev)
        const summary =
          (typeof p.result?.summary === 'string' ? p.result.summary : null) ?? p.errorMessage ?? ''
        turn.items.push({
          id: `live:compaction:${ev.seq}`,
          kind: 'notice',
          noticeKind: 'compaction',
          text: `上下文已压缩${summary ? `：${summary}` : ''}`
        })
        break
      }

      case 'retry.started': {
        closeOpenStep(eventTs)
        const turn = ensureLiveTurn(ev)
        turn.items.push({
          id: `live:retry:${ev.seq}`,
          kind: 'notice',
          noticeKind: 'retry',
          text: `正在自动重试（第 ${p.attempt} 次）...`
        })
        break
      }

      case 'retry.ended': {
        closeOpenStep(eventTs)
        const turn = ensureLiveTurn(ev)
        turn.items.push({
          id: `live:retry:${ev.seq}`,
          kind: 'notice',
          noticeKind: 'retry',
          text: p.success
            ? `第 ${p.attempt} 次重试已恢复`
            : `重试失败${p.finalError ? `：${p.finalError}` : ''}`
        })
        break
      }

      case 'interaction.requested': {
        if (p.blocking) {
          pendingInteractions.set(p.request_id, p)
        }
        break
      }

      case 'interaction.resolved': {
        pendingInteractions.delete(p.request_id)
        break
      }

      case 'extension.error': {
        const turn = ensureLiveTurn(ev)
        turn.error = p.message
        break
      }

      case 'run.ended': {
        isRunning = false
        pendingInteractions.clear()
        closeOpenStep(eventTs)
        const turn = ensureLiveTurn(ev)
        turn.status = p.status
        turn.completedAt = eventTs
        turn.durationMs = Math.max(0, Date.parse(eventTs) - Date.parse(turn.startedAt))
        if (p.error) {
          turn.error = p.error
        }
        break
      }
    }
  }

  return {
    turns,
    liveInteractions: Array.from(pendingInteractions.values()),
    latestUsage,
    isRunning
  }
}
