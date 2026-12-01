import { z } from 'zod'

export const TokenUsageSchema = z.object({
    input_tokens: z.number().int().nonnegative().default(0),
    output_tokens: z.number().int().nonnegative().default(0),
    cached_input_tokens: z.number().int().nonnegative().default(0),
    total_tokens: z.number().int().nonnegative().default(0)
})
export type TokenUsage = z.infer<typeof TokenUsageSchema>

export const FailureClassSchema = z.enum([
    'provider_error',
    'transport_error',
    'permission_error',
    'protocol_error',
    'usage_limit',
    'unknown'
])
export type FailureClass = z.infer<typeof FailureClassSchema>

export const AgentFailureSchema = z.object({
    failure_class: FailureClassSchema,
    message: z.string(),
    code: z.string().nullable().default(null),
    retryable: z.boolean().default(false)
})
export type AgentFailure = z.infer<typeof AgentFailureSchema>

export const InteractionDecisionSchema = z.enum(['approve', 'deny', 'cancel'])
export type InteractionDecision = z.infer<typeof InteractionDecisionSchema>

export const InteractionResponseSchema = z.object({
    request_id: z.string().min(1),
    decision: InteractionDecisionSchema,
    feedback: z.string().nullable().optional().default(null),
    value: z.string().nullable().optional().default(null)
})
export type InteractionResponse = z.infer<typeof InteractionResponseSchema>

export const TurnStartedEventSchema = z.object({
    type: z.literal('turn.started'),
    prompt: z.string()
})
export type TurnStartedEvent = z.infer<typeof TurnStartedEventSchema>

export const TurnCompletedEventSchema = z.object({
    type: z.literal('turn.completed'),
    status: z.enum(['completed', 'aborted', 'failed']),
    final_text: z.string().default(''),
    usage: TokenUsageSchema.nullable().default(null),
    failure: AgentFailureSchema.nullable().default(null)
})
export type TurnCompletedEvent = z.infer<typeof TurnCompletedEventSchema>

export const RuntimeErrorEventSchema = z.object({
    type: z.literal('runtime.error'),
    code: z.enum(['agent_error', 'internal_error']),
    message: z.string()
})
export type RuntimeErrorEvent = z.infer<typeof RuntimeErrorEventSchema>

export const TextDeltaEventSchema = z.object({
    type: z.literal('text.delta'),
    delta: z.string(),
    content_index: z.number().int().nonnegative().default(0)
})
export type TextDeltaEvent = z.infer<typeof TextDeltaEventSchema>

export const ThinkingDeltaEventSchema = z.object({
    type: z.literal('thinking.delta'),
    delta: z.string(),
    content_index: z.number().int().nonnegative().default(0)
})
export type ThinkingDeltaEvent = z.infer<typeof ThinkingDeltaEventSchema>

export const MessageCompletedEventSchema = z.object({
    type: z.literal('message.completed'),
    role: z.enum(['user', 'assistant']),
    text: z.string().default(''),
    thinking: z.string().nullable().default(null),
    model: z.string().nullable().default(null),
    usage: TokenUsageSchema.nullable().default(null)
})
export type MessageCompletedEvent = z.infer<typeof MessageCompletedEventSchema>

export const ToolStartedEventSchema = z.object({
    type: z.literal('tool.started'),
    tool_call_id: z.string(),
    tool_name: z.string(),
    arguments: z.record(z.string(), z.unknown()).default({}),
    parent_tool_call_id: z.string().nullable().default(null)
})
export type ToolStartedEvent = z.infer<typeof ToolStartedEventSchema>

export const ToolOutputDeltaEventSchema = z.object({
    type: z.literal('tool.output_delta'),
    tool_call_id: z.string(),
    tool_name: z.string(),
    chunk: z.string()
})
export type ToolOutputDeltaEvent = z.infer<typeof ToolOutputDeltaEventSchema>

export const ToolCompletedEventSchema = z.object({
    type: z.literal('tool.completed'),
    tool_call_id: z.string(),
    tool_name: z.string(),
    output: z.string().default(''),
    is_error: z.boolean().default(false),
    duration_ms: z.number().int().nonnegative().nullable().default(null)
})
export type ToolCompletedEvent = z.infer<typeof ToolCompletedEventSchema>

export const CompactionEventSchema = z.object({
    type: z.literal('compaction'),
    phase: z.enum(['started', 'completed']),
    reason: z.string().nullable().default(null),
    summary: z.string().nullable().default(null)
})
export type CompactionEvent = z.infer<typeof CompactionEventSchema>

export const RetryEventSchema = z.object({
    type: z.literal('retry'),
    phase: z.enum(['started', 'completed']),
    attempt: z.number().int().nonnegative().nullable().default(null),
    max_attempts: z.number().int().nonnegative().nullable().default(null),
    error: z.string().nullable().default(null),
    succeeded: z.boolean().nullable().default(null)
})
export type RetryEvent = z.infer<typeof RetryEventSchema>

export const UsageUpdatedEventSchema = z.object({
    type: z.literal('usage.updated'),
    usage: TokenUsageSchema
})
export type UsageUpdatedEvent = z.infer<typeof UsageUpdatedEventSchema>

export const InteractionRequestEventSchema = z.object({
    type: z.literal('interaction.request'),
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

export const RuntimeEventPayloadSchema = z.discriminatedUnion('type', [
    TurnStartedEventSchema,
    TurnCompletedEventSchema,
    RuntimeErrorEventSchema,
    TextDeltaEventSchema,
    ThinkingDeltaEventSchema,
    MessageCompletedEventSchema,
    ToolStartedEventSchema,
    ToolOutputDeltaEventSchema,
    ToolCompletedEventSchema,
    CompactionEventSchema,
    RetryEventSchema,
    UsageUpdatedEventSchema,
    InteractionRequestEventSchema,
    InteractionResolvedEventSchema
])
export type RuntimeEventPayload = z.infer<typeof RuntimeEventPayloadSchema>

export const EPHEMERAL_EVENT_TYPES = new Set<RuntimeEventPayload['type']>([
    'text.delta',
    'thinking.delta',
    'tool.output_delta',
    'usage.updated'
])

export const TERMINAL_EVENT_TYPES = new Set<RuntimeEventPayload['type']>([
    'turn.completed',
    'runtime.error'
])

export function isEphemeralEventType(type: RuntimeEventPayload['type']): boolean {
    return EPHEMERAL_EVENT_TYPES.has(type)
}

export const RuntimeEventSchema = z.object({
    seq: z.number().int().positive(),
    timestamp: z.string(),
    session_id: z.string(),
    turn_id: z.string(),
    is_ephemeral: z.boolean(),
    payload: RuntimeEventPayloadSchema
})
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>
