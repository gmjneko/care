import { describe, expect, it } from 'vitest'
import { ContributionRegistry } from '@renderer/shell/registries'
import { classifyTool, mergeCanonicalEvents, projectEventsToTimeline } from './event-projection'
import type { RuntimeEvent } from './runtime-types'

function makeEvent(
  seq: number,
  payload: RuntimeEvent['payload'],
  overrides?: Partial<RuntimeEvent>
): RuntimeEvent {
  return {
    seq,
    timestamp: `2026-12-01T07:00:${String(seq).padStart(2, '0')}.000Z`,
    session_id: overrides?.session_id ?? 'sess-1',
    turn_id: overrides?.turn_id ?? 'turn-1',
    is_ephemeral:
      payload.type === 'text.delta' ||
      payload.type === 'thinking.delta' ||
      payload.type === 'tool.output_delta',
    payload
  }
}

describe('event-projection & ContributionRegistry', () => {
  it('deduplicates and orders merged history + live SSE events by session seq', () => {
    const e1 = makeEvent(1, { type: 'turn.started', prompt: 'Hello' })
    const e2 = makeEvent(2, { type: 'text.delta', delta: 'Hi', content_index: 0 })
    const e3 = makeEvent(3, {
      type: 'turn.completed',
      status: 'completed',
      final_text: 'Hi',
      usage: null,
      failure: null
    })
    const merged = mergeCanonicalEvents([e1, e2], [e2, e3])
    expect(merged.map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('preserves chronological interleaving of thinking, narration, tool groups, and final reply (live & replay)', () => {
    const fullEvents: RuntimeEvent[] = [
      makeEvent(1, { type: 'turn.started', prompt: 'Check git status' }),
      makeEvent(2, { type: 'thinking.delta', delta: 'Inspecting repo...', content_index: 0 }),
      makeEvent(3, { type: 'text.delta', delta: '我先看一下 Git 状态。', content_index: 0 }),
      makeEvent(4, {
        type: 'message.completed',
        role: 'assistant',
        text: '我先看一下 Git 状态。',
        thinking: 'Inspecting repo...',
        model: 'test-model',
        usage: null
      }),
      makeEvent(5, {
        type: 'tool.started',
        tool_call_id: 'tc-1',
        tool_name: 'bash',
        arguments: { command: 'git status' },
        parent_tool_call_id: null
      }),
      makeEvent(6, {
        type: 'tool.completed',
        tool_call_id: 'tc-1',
        tool_name: 'bash',
        output: 'On branch main',
        is_error: false,
        duration_ms: 80
      }),
      makeEvent(7, { type: 'text.delta', delta: '接下来核对规则。', content_index: 0 }),
      makeEvent(8, {
        type: 'message.completed',
        role: 'assistant',
        text: '接下来核对规则。',
        thinking: null,
        model: 'test-model',
        usage: null
      }),
      makeEvent(9, {
        type: 'tool.started',
        tool_call_id: 'tc-2',
        tool_name: 'read',
        arguments: { path: 'README.md' },
        parent_tool_call_id: null
      }),
      makeEvent(10, {
        type: 'tool.started',
        tool_call_id: 'tc-3',
        tool_name: 'bash',
        arguments: { command: 'pnpm test' },
        parent_tool_call_id: null
      }),
      makeEvent(11, {
        type: 'tool.completed',
        tool_call_id: 'tc-2',
        tool_name: 'read',
        output: '# CARE',
        is_error: false,
        duration_ms: 50
      }),
      makeEvent(12, {
        type: 'tool.completed',
        tool_call_id: 'tc-3',
        tool_name: 'bash',
        output: 'ok',
        is_error: false,
        duration_ms: 60
      }),
      makeEvent(13, {
        type: 'text.delta',
        delta: '全部检查完成。',
        content_index: 0
      }),
      makeEvent(14, {
        type: 'message.completed',
        role: 'assistant',
        text: '全部检查完成。',
        thinking: null,
        model: 'test-model',
        usage: { input_tokens: 100, output_tokens: 40, cached_input_tokens: 20, total_tokens: 140 }
      }),
      makeEvent(15, {
        type: 'turn.completed',
        status: 'completed',
        final_text: '全部检查完成。',
        usage: { input_tokens: 100, output_tokens: 40, cached_input_tokens: 20, total_tokens: 140 },
        failure: null
      })
    ]

    const liveTimeline = projectEventsToTimeline(fullEvents)
    const replayTimeline = projectEventsToTimeline(fullEvents.filter((e) => !e.is_ephemeral))

    for (const timeline of [liveTimeline, replayTimeline]) {
      expect(timeline.isRunning).toBe(false)
      expect(timeline.turns).toHaveLength(1)
      const items = timeline.turns[0].items
      expect(items.map((i) => i.kind)).toEqual([
        'thinking',
        'text',
        'tool_group',
        'text',
        'tool_group',
        'text'
      ])
      expect(items[4].kind === 'tool_group' && items[4].counts).toEqual({
        actions: 0,
        reads: 1,
        commands: 1
      })
      expect(timeline.latestUsage?.total_tokens).toBe(140)
    }
  })

  it('tracks blocking interaction.request and clears it upon interaction.resolved', () => {
    const reqEvent = makeEvent(2, {
      type: 'interaction.request',
      request_id: 'req-1',
      kind: 'approval',
      blocking: true,
      title: '允许执行 bash？',
      message: 'rm -rf tmp',
      tool_call_id: 'tc-1',
      tool_name: 'bash',
      arguments: { command: 'rm -rf tmp' },
      input_mode: null,
      options: []
    })

    const waiting = projectEventsToTimeline([
      makeEvent(1, { type: 'turn.started', prompt: 'Clean tmp' }),
      reqEvent
    ])
    expect(waiting.isRunning).toBe(true)
    expect(waiting.liveInteractions).toHaveLength(1)
    expect(waiting.liveInteractions[0].request_id).toBe('req-1')

    const resolved = projectEventsToTimeline([
      makeEvent(1, { type: 'turn.started', prompt: 'Clean tmp' }),
      reqEvent,
      makeEvent(3, {
        type: 'interaction.resolved',
        request_id: 'req-1',
        decision: 'approve',
        value: null,
        feedback: null
      })
    ])
    expect(resolved.liveInteractions).toHaveLength(0)
    expect(classifyTool('edit')).toBe('action')
  })

  it('orders contributions deterministically and fails fast on duplicate ids', () => {
    const reg = new ContributionRegistry<{ id: string; order: number }>()
    reg.register({ id: 'b', order: 20 })
    reg.register({ id: 'a', order: 10 })
    expect(reg.list().map((i) => i.id)).toEqual(['a', 'b'])
    expect(() => reg.register({ id: 'a', order: 30 })).toThrow(/Duplicate contribution id/)
  })
})
