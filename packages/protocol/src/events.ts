import { z } from 'zod'

export const InteractionDecisionSchema = z.enum(['approve', 'deny', 'cancel'])
export type InteractionDecision = z.infer<typeof InteractionDecisionSchema>

export const InteractionResponseSchema = z.object({
    request_id: z.string().min(1),
    decision: InteractionDecisionSchema,
    feedback: z.string().nullable().optional().default(null),
    value: z.string().nullable().optional().default(null)
})
export type InteractionResponse = z.infer<typeof InteractionResponseSchema>

export const InteractionRequestEventSchema = z.object({
    type: z.literal('interaction.requested'),
    request_id: z.string(),
    kind: z.enum(['approval', 'user_input', 'notify']),
    blocking: z.boolean().default(true),
    title: z.string().nullable().default(null),
    message: z.string().default(''),
    tool_call_id: z.string().nullable().default(null),
    tool_name: z.string().nullable().default(null),
    arguments: z.record(z.string(), z.unknown()).nullable().default(null),
    input_mode: z.enum(['select', 'text']).nullable().default(null),
    options: z.array(z.string()).default([])
})
export type InteractionRequestEvent = z.infer<typeof InteractionRequestEventSchema>

export const InteractionResolvedEventSchema = z.object({
    type: z.literal('interaction.resolved'),
    request_id: z.string(),
    decision: InteractionDecisionSchema,
    value: z.string().nullable().default(null),
    feedback: z.string().nullable().default(null)
})
export type InteractionResolvedEvent = z.infer<typeof InteractionResolvedEventSchema>

export const ExtensionErrorEventSchema = z.object({
    type: z.literal('extension.error'),
    message: z.string()
})
export type ExtensionErrorEvent = z.infer<typeof ExtensionErrorEventSchema>

export const RunEndedEventSchema = z.object({
    type: z.literal('run.ended'),
    status: z.enum(['completed', 'aborted', 'failed']),
    error: z.string().nullable().default(null)
})
export type RunEndedEvent = z.infer<typeof RunEndedEventSchema>

/**
 * Lossless representation of `pi-sdk`'s `SessionEntry` persisted in SQLite / MySQL.
 * Preserves exact `id`, `parentId`, `timestamp`, `type`, and all native Pi entry fields.
 */
export interface PiSessionEntry {
    id: string
    parentId: string | null
    timestamp: string
    type: string
    [key: string]: unknown
}

export interface StoredSessionEntry {
    seq: number
    entry: PiSessionEntry
}

/**
 * Dotted `domain.event` stream contract mapped 1:1 from `@earendil-works/pi-coding-agent` 1.7+
 * with zero semantic loss (all native Pi fields preserved verbatim; streaming deltas expanded to
 * `text.delta` / `thinking.delta` / `toolcall.delta` while retaining full `message` and
 * `assistantMessageEvent`).
 */
export type PiStreamEvent =
    | { type: 'agent.started' }
    | { type: 'agent.ended'; messages: unknown[]; willRetry?: boolean }
    | { type: 'agent.settled'; aborted: boolean }
    | { type: 'turn.started' }
    | { type: 'turn.ended'; message: unknown; toolResults: unknown[] }
    | { type: 'message.started'; message: Record<string, unknown> }
    | {
          type: 'message.updated'
          message: Record<string, unknown>
          assistantMessageEvent: Record<string, unknown>
      }
    | { type: 'message.ended'; message: Record<string, unknown> }
    | {
          type: 'text.delta'
          delta: string
          contentIndex: number
          message: Record<string, unknown>
          assistantMessageEvent: Record<string, unknown>
      }
    | {
          type: 'thinking.delta'
          delta: string
          contentIndex: number
          message: Record<string, unknown>
          assistantMessageEvent: Record<string, unknown>
      }
    | {
          type: 'toolcall.delta'
          delta: string
          contentIndex: number
          message: Record<string, unknown>
          assistantMessageEvent: Record<string, unknown>
      }
    | {
          type: 'tool.started'
          toolCallId: string
          toolName: string
          args: unknown
          parentToolCallId?: string
      }
    | {
          type: 'tool.updated'
          toolCallId: string
          toolName: string
          args: unknown
          partialResult: unknown
          parentToolCallId?: string
      }
    | {
          type: 'tool.ended'
          toolCallId: string
          toolName: string
          result: unknown
          isError: boolean
          parentToolCallId?: string
      }
    | { type: 'tool.bash_delta'; id?: string; delta: string }
    | { type: 'session.entry_appended'; entry: PiSessionEntry }
    | {
          type: 'session.queue_updated'
          steering: readonly string[]
          followUp: readonly string[]
      }
    | { type: 'session.info_changed'; name?: string }
    | { type: 'session.thinking_changed'; level: string }
    | { type: 'compaction.started'; reason: string }
    | {
          type: 'compaction.ended'
          reason: string
          result?: Record<string, unknown>
          aborted: boolean
          willRetry: boolean
          errorMessage?: string
      }
    | {
          type: 'retry.started'
          attempt: number
          maxAttempts: number
          delayMs: number
          errorMessage: string
      }
    | {
          type: 'retry.ended'
          success: boolean
          attempt: number
          finalError?: string
      }
    | {
          type: 'retry.summary_scheduled'
          attempt: number
          maxAttempts: number
          delayMs: number
          errorMessage: string
      }
    | {
          type: 'retry.summary_started'
          source: 'branchSummary' | 'compaction'
          reason?: string
      }
    | { type: 'retry.summary_ended' }

export type RuntimeStreamEvent =
    | PiStreamEvent
    | InteractionRequestEvent
    | InteractionResolvedEvent
    | ExtensionErrorEvent
    | RunEndedEvent

export interface RuntimeEvent {
    seq: number
    timestamp: string
    session_id: string
    event: RuntimeStreamEvent
}

export const TERMINAL_EVENT_TYPES = new Set<string>(['run.ended'])

export interface TokenUsage {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
}
