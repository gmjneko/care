import type {
  AgentFailure,
  InteractionRequestEvent,
  RuntimeEvent,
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
  turnId: string
  userText: string | null
  items: ProjectedTurnItem[]
  status: 'running' | 'completed' | 'failed' | 'aborted'
  startedAt: string
  completedAt: string | null
  durationMs: number | null
  usage: TokenUsage | null
  failure: AgentFailure | null
  runtimeError: { code: string; message: string } | null
}

export interface ProjectedTimeline {
  turns: ProjectedTurn[]
  liveInteractions: InteractionRequestEvent[]
  latestUsage: TokenUsage | null
  isRunning: boolean
}

interface OpenAssistantStep {
  thinkingItem: Extract<ProjectedTurnItem, { kind: 'thinking' }> | null
  thinkingStartedAtMs: number | null
  textItem: Extract<ProjectedTurnItem, { kind: 'text' }> | null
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

export function mergeCanonicalEvents(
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

/**
 * Pure deterministic projection turning persisted + live RuntimeEvents into chronological
 * turn items (interleaving thinking, model text, tool groups, and notices) and active
 * blocking interactions.
 */
export function projectEventsToTimeline(events: readonly RuntimeEvent[]): ProjectedTimeline {
  const turns: ProjectedTurn[] = []
  const turnById = new Map<string, ProjectedTurn>()
  const toolIndex = new Map<string, ProjectedToolCall>()
  const openSteps = new Map<string, OpenAssistantStep>()
  const pendingInteractions = new Map<string, InteractionRequestEvent>()
  let latestUsage: TokenUsage | null = null
  let isRunning = false

  const getOrCreateTurn = (
    ev: RuntimeEvent,
    eventTs: string,
    initialUserText: string | null = null
  ): ProjectedTurn => {
    const existing = turnById.get(ev.turn_id)
    if (existing) {
      if (initialUserText && !existing.userText) {
        existing.userText = initialUserText
      }
      return existing
    }
    const created: ProjectedTurn = {
      id: ev.turn_id,
      turnId: ev.turn_id,
      userText: initialUserText,
      items: [],
      status: 'running',
      startedAt: eventTs,
      completedAt: null,
      durationMs: null,
      usage: null,
      failure: null,
      runtimeError: null
    }
    turnById.set(ev.turn_id, created)
    turns.push(created)
    return created
  }

  const getOrCreateStep = (turnId: string): OpenAssistantStep => {
    let step = openSteps.get(turnId)
    if (!step) {
      step = { thinkingItem: null, thinkingStartedAtMs: null, textItem: null }
      openSteps.set(turnId, step)
    }
    return step
  }

  const closeOpenStep = (turnId: string, eventTs: string): void => {
    const step = openSteps.get(turnId)
    if (!step) return
    if (step.thinkingItem && step.thinkingItem.streaming) {
      step.thinkingItem.streaming = false
      if (step.thinkingItem.durationMs === null && step.thinkingStartedAtMs !== null) {
        step.thinkingItem.durationMs = Math.max(0, Date.parse(eventTs) - step.thinkingStartedAtMs)
      }
    }
    if (step.textItem) {
      step.textItem.streaming = false
    }
    openSteps.delete(turnId)
  }

  const ensureFallbackText = (
    turn: ProjectedTurn,
    fallback: string | undefined,
    id: string
  ): void => {
    if (!fallback) return
    const hasText = turn.items.some((item) => item.kind === 'text' && item.text.length > 0)
    if (!hasText) {
      turn.items.push({ id, kind: 'text', text: fallback, streaming: false })
    }
  }

  for (const ev of events) {
    const p = ev.payload
    const eventTs = ev.timestamp ?? new Date().toISOString()

    switch (p.type) {
      case 'turn.started': {
        isRunning = true
        pendingInteractions.clear()
        getOrCreateTurn(ev, eventTs, p.prompt)
        break
      }

      case 'thinking.delta': {
        const turn = getOrCreateTurn(ev, eventTs)
        const step = getOrCreateStep(ev.turn_id)
        if (!step.thinkingItem) {
          const item: Extract<ProjectedTurnItem, { kind: 'thinking' }> = {
            id: `${ev.turn_id}:think:${ev.seq}`,
            kind: 'thinking',
            text: p.delta,
            streaming: true,
            durationMs: null
          }
          step.thinkingItem = item
          step.thinkingStartedAtMs = Date.parse(eventTs)
          turn.items.push(item)
        } else {
          step.thinkingItem.text += p.delta
        }
        break
      }

      case 'text.delta': {
        const turn = getOrCreateTurn(ev, eventTs)
        const step = getOrCreateStep(ev.turn_id)
        if (step.thinkingItem && step.thinkingItem.streaming) {
          step.thinkingItem.streaming = false
          if (step.thinkingStartedAtMs !== null) {
            step.thinkingItem.durationMs = Math.max(
              0,
              Date.parse(eventTs) - step.thinkingStartedAtMs
            )
          }
        }
        if (!step.textItem) {
          const item: Extract<ProjectedTurnItem, { kind: 'text' }> = {
            id: `${ev.turn_id}:text:${ev.seq}`,
            kind: 'text',
            text: p.delta,
            streaming: true
          }
          step.textItem = item
          turn.items.push(item)
        } else {
          step.textItem.text += p.delta
        }
        break
      }

      case 'message.completed': {
        const turn = getOrCreateTurn(ev, eventTs)
        if (p.role === 'user') {
          if (!turn.userText) {
            turn.userText = p.text
          }
        } else {
          const step = openSteps.get(ev.turn_id)
          if (step?.thinkingItem) {
            step.thinkingItem.streaming = false
            if (step.thinkingItem.durationMs === null && step.thinkingStartedAtMs !== null) {
              step.thinkingItem.durationMs = Math.max(
                0,
                Date.parse(eventTs) - step.thinkingStartedAtMs
              )
            }
            if (p.thinking) {
              step.thinkingItem.text = p.thinking
            }
          } else if (p.thinking) {
            turn.items.push({
              id: `${ev.turn_id}:think:${ev.seq}`,
              kind: 'thinking',
              text: p.thinking,
              streaming: false,
              durationMs: null
            })
          }

          if (step?.textItem) {
            step.textItem.streaming = false
            if (p.text) {
              step.textItem.text = p.text
            }
          } else if (p.text) {
            turn.items.push({
              id: `${ev.turn_id}:text:${ev.seq}`,
              kind: 'text',
              text: p.text,
              streaming: false
            })
          }

          openSteps.delete(ev.turn_id)

          if (p.usage) {
            turn.usage = p.usage
            latestUsage = p.usage
          }
        }
        break
      }

      case 'tool.started': {
        const turn = getOrCreateTurn(ev, eventTs)
        closeOpenStep(ev.turn_id, eventTs)
        const category = classifyTool(p.tool_name)
        const key = `${ev.turn_id}:${p.tool_call_id}`
        if (!toolIndex.has(key)) {
          const item: ProjectedToolCall = {
            toolCallId: p.tool_call_id,
            toolName: p.tool_name,
            category,
            arguments: p.arguments ?? {},
            output: '',
            status: 'running',
            durationMs: null
          }
          toolIndex.set(key, item)

          const last = turn.items[turn.items.length - 1]
          if (last && last.kind === 'tool_group') {
            last.toolCalls.push(item)
            if (category === 'read') last.counts.reads += 1
            else if (category === 'command') last.counts.commands += 1
            else last.counts.actions += 1
          } else {
            turn.items.push({
              id: `${ev.turn_id}:tools:${ev.seq}`,
              kind: 'tool_group',
              toolCalls: [item],
              counts: {
                actions: category === 'action' ? 1 : 0,
                reads: category === 'read' ? 1 : 0,
                commands: category === 'command' ? 1 : 0
              }
            })
          }
        }
        break
      }

      case 'tool.output_delta': {
        const key = `${ev.turn_id}:${p.tool_call_id}`
        const item = toolIndex.get(key)
        if (item) {
          item.output += p.chunk
        }
        break
      }

      case 'tool.completed': {
        const key = `${ev.turn_id}:${p.tool_call_id}`
        const item = toolIndex.get(key)
        if (item) {
          item.output = p.output
          item.status = p.is_error ? 'error' : 'completed'
          item.durationMs = p.duration_ms ?? null
        }
        break
      }

      case 'compaction': {
        closeOpenStep(ev.turn_id, eventTs)
        const turn = getOrCreateTurn(ev, eventTs)
        turn.items.push({
          id: `${ev.turn_id}:notice:${ev.seq}`,
          kind: 'notice',
          noticeKind: 'compaction',
          text:
            p.phase === 'started'
              ? '正在压缩对话上下文...'
              : `上下文已压缩${p.summary ? `：${p.summary}` : ''}`
        })
        break
      }

      case 'retry': {
        closeOpenStep(ev.turn_id, eventTs)
        const turn = getOrCreateTurn(ev, eventTs)
        turn.items.push({
          id: `${ev.turn_id}:notice:${ev.seq}`,
          kind: 'notice',
          noticeKind: 'retry',
          text:
            p.phase === 'started'
              ? `正在自动重试（第 ${p.attempt ?? 1} 次）...`
              : p.succeeded
                ? `第 ${p.attempt ?? 1} 次重试已恢复`
                : `重试失败${p.error ? `：${p.error}` : ''}`
        })
        break
      }

      case 'usage.updated': {
        const turn = getOrCreateTurn(ev, eventTs)
        turn.usage = p.usage
        latestUsage = p.usage
        break
      }

      case 'interaction.request': {
        if (p.blocking) {
          pendingInteractions.set(p.request_id, p)
        }
        break
      }

      case 'interaction.resolved': {
        pendingInteractions.delete(p.request_id)
        break
      }

      case 'turn.completed': {
        isRunning = false
        pendingInteractions.clear()
        closeOpenStep(ev.turn_id, eventTs)
        const turn = getOrCreateTurn(ev, eventTs)
        turn.status = p.status
        turn.completedAt = eventTs
        turn.durationMs = Math.max(0, Date.parse(eventTs) - Date.parse(turn.startedAt))
        ensureFallbackText(turn, p.final_text, `${ev.turn_id}:final:${ev.seq}`)
        if (p.usage) {
          turn.usage = p.usage
          latestUsage = p.usage
        }
        if (p.failure) {
          turn.failure = p.failure
        }
        break
      }

      case 'runtime.error': {
        isRunning = false
        pendingInteractions.clear()
        closeOpenStep(ev.turn_id, eventTs)
        const turn = getOrCreateTurn(ev, eventTs)
        turn.status = 'failed'
        turn.completedAt = eventTs
        turn.durationMs = Math.max(0, Date.parse(eventTs) - Date.parse(turn.startedAt))
        turn.runtimeError = { code: p.code, message: p.message }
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
