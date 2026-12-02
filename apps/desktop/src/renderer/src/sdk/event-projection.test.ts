import { describe, expect, it } from 'vitest'
import { ContributionRegistry } from '@renderer/shell/registries'
import { classifyTool, mergeRuntimeEvents, projectSessionToTimeline } from './event-projection'
import type { RuntimeEvent, StoredSessionEntry } from './runtime-types'

function makeEvent(
  seq: number,
  event: RuntimeEvent['event'],
  overrides?: Partial<RuntimeEvent>
): RuntimeEvent {
  return {
    seq,
    timestamp: `2026-12-01T07:00:${String(seq).padStart(2, '0')}.000Z`,
    session_id: overrides?.session_id ?? 'sess-1',
    event
  }
}

function makeEntry(seq: number, entry: StoredSessionEntry['entry']): StoredSessionEntry {
  return { seq, entry }
}

describe('event-projection & ContributionRegistry', () => {
  it('deduplicates and orders merged live SSE events by seq', () => {
    const e1 = makeEvent(1, { type: 'agent.started' })
    const e2 = makeEvent(2, {
      type: 'text.delta',
      delta: 'Hi',
      contentIndex: 0,
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', delta: 'Hi', contentIndex: 0 }
    })
    const e3 = makeEvent(3, { type: 'run.ended', status: 'completed', error: null })
    const merged = mergeRuntimeEvents([e1, e2], [e2, e3])
    expect(merged.map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it('projects persisted Pi SessionEntry[] with chronological thinking, text, tool calls, and tool results', () => {
    const entries: StoredSessionEntry[] = [
      makeEntry(1, {
        id: 'e1',
        parentId: null,
        timestamp: '2026-12-01T07:00:01.000Z',
        type: 'message',
        message: { role: 'user', content: 'Check git status', timestamp: 1764572401000 }
      }),
      makeEntry(2, {
        id: 'e2',
        parentId: 'e1',
        timestamp: '2026-12-01T07:00:02.000Z',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Inspecting repo...' },
            { type: 'text', text: '我先看一下 Git 状态。' },
            { type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'git status' } }
          ],
          usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 0, totalTokens: 160 },
          stopReason: 'toolUse',
          timestamp: 1764572402000
        }
      }),
      makeEntry(3, {
        id: 'e3',
        parentId: 'e2',
        timestamp: '2026-12-01T07:00:03.000Z',
        type: 'message',
        message: {
          role: 'toolResult',
          toolCallId: 'tc-1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'On branch main' }],
          isError: false,
          timestamp: 1764572403000
        }
      }),
      makeEntry(4, {
        id: 'e4',
        parentId: 'e3',
        timestamp: '2026-12-01T07:00:04.000Z',
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '全部检查完成。' }],
          usage: { input: 120, output: 30, cacheRead: 20, cacheWrite: 0, totalTokens: 170 },
          stopReason: 'stop',
          timestamp: 1764572404000
        }
      })
    ]

    const timeline = projectSessionToTimeline(entries)
    expect(timeline.turns).toHaveLength(1)
    const turn = timeline.turns[0]
    expect(turn.userText).toBe('Check git status')
    expect(turn.status).toBe('completed')
    expect(turn.items.map((item) => item.kind)).toEqual(['thinking', 'text', 'tool_group', 'text'])

    const toolGroup = turn.items[2]
    expect(toolGroup.kind).toBe('tool_group')
    if (toolGroup.kind === 'tool_group') {
      expect(toolGroup.counts).toEqual({ actions: 0, reads: 0, commands: 1 })
      expect(toolGroup.toolCalls[0].output).toBe('On branch main')
      expect(toolGroup.toolCalls[0].status).toBe('completed')
    }

    expect(timeline.latestUsage).toEqual({
      input: 120,
      output: 30,
      cacheRead: 20,
      cacheWrite: 0,
      totalTokens: 170
    })
  })

  it('projects verbatim live Pi events including streaming deltas, tools, and HITL interactions', () => {
    const live: RuntimeEvent[] = [
      makeEvent(1, { type: 'agent.started' }),
      makeEvent(2, {
        type: 'message.started',
        message: { role: 'user', content: 'Run tests' }
      }),
      makeEvent(3, {
        type: 'thinking.delta',
        delta: 'Planning...',
        contentIndex: 0,
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'thinking_delta', delta: 'Planning...', contentIndex: 0 }
      }),
      makeEvent(4, {
        type: 'text.delta',
        delta: 'Running now.',
        contentIndex: 1,
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta: 'Running now.', contentIndex: 1 }
      }),
      makeEvent(5, {
        type: 'tool.started',
        toolCallId: 'tc-1',
        toolName: 'bash',
        args: { command: 'pnpm test' }
      }),
      makeEvent(6, {
        type: 'interaction.requested',
        request_id: 'req-1',
        kind: 'approval',
        blocking: true,
        title: 'Allow bash?',
        message: 'pnpm test',
        tool_call_id: 'tc-1',
        tool_name: 'bash',
        arguments: { command: 'pnpm test' },
        input_mode: null,
        options: []
      })
    ]

    const active = projectSessionToTimeline([], live)
    expect(active.isRunning).toBe(true)
    expect(active.liveInteractions).toHaveLength(1)
    expect(active.liveInteractions[0].request_id).toBe('req-1')

    const resolved = projectSessionToTimeline(
      [],
      [
        ...live,
        makeEvent(7, {
          type: 'interaction.resolved',
          request_id: 'req-1',
          decision: 'approve',
          value: null,
          feedback: null
        }),
        makeEvent(8, {
          type: 'tool.ended',
          toolCallId: 'tc-1',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'All tests passed' }] },
          isError: false
        }),
        makeEvent(9, { type: 'run.ended', status: 'completed', error: null })
      ]
    )
    expect(resolved.isRunning).toBe(false)
    expect(resolved.liveInteractions).toHaveLength(0)
    expect(resolved.turns[0].status).toBe('completed')
  })

  it('classifies read, command, and action tools deterministically', () => {
    expect(classifyTool('read')).toBe('read')
    expect(classifyTool('grep')).toBe('read')
    expect(classifyTool('bash')).toBe('command')
    expect(classifyTool('write')).toBe('action')
    expect(classifyTool('edit')).toBe('action')
  })

  it('registers ordered contributions and prevents duplicate ids', () => {
    const reg = new ContributionRegistry<{ id: string; order: number; label: string }>()
    reg.register({ id: 'b', order: 20, label: 'B' })
    reg.register({ id: 'a', order: 10, label: 'A' })
    expect(reg.list().map((x) => x.id)).toEqual(['a', 'b'])
    expect(() => reg.register({ id: 'a', order: 5, label: 'dup' })).toThrow()
  })
})
