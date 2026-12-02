import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { PiSessionEntry, PiStreamEvent } from '@care/protocol'

/**
 * Lossless 1:1 mapping from `pi-sdk` `AgentSessionEvent` to CARE's dotted `domain.event`
 * namespace. Expands `message_update` streaming deltas to `text.delta`, `thinking.delta`, and
 * `toolcall.delta` while keeping every native Pi field intact.
 */
export function mapPiEvent(ev: AgentSessionEvent): PiStreamEvent {
    switch (ev.type) {
        case 'agent_start':
            return { type: 'agent.started' }
        case 'agent_end':
            return { type: 'agent.ended', messages: ev.messages, willRetry: ev.willRetry }
        case 'agent_settled':
            return { type: 'agent.settled', aborted: ev.aborted }
        case 'turn_start':
            return { type: 'turn.started' }
        case 'turn_end':
            return { type: 'turn.ended', message: ev.message, toolResults: ev.toolResults }
        case 'message_start':
            return {
                type: 'message.started',
                message: ev.message as unknown as Record<string, unknown>
            }
        case 'message_end':
            return {
                type: 'message.ended',
                message: ev.message as unknown as Record<string, unknown>
            }
        case 'message_update': {
            const message = ev.message as unknown as Record<string, unknown>
            const sub = ev.assistantMessageEvent as unknown as Record<string, unknown>
            const contentIndex = typeof sub.contentIndex === 'number' ? sub.contentIndex : 0
            if (sub.type === 'text_delta' && typeof sub.delta === 'string') {
                return {
                    type: 'text.delta',
                    delta: sub.delta,
                    contentIndex,
                    message,
                    assistantMessageEvent: sub
                }
            }
            if (sub.type === 'thinking_delta' && typeof sub.delta === 'string') {
                return {
                    type: 'thinking.delta',
                    delta: sub.delta,
                    contentIndex,
                    message,
                    assistantMessageEvent: sub
                }
            }
            if (sub.type === 'toolcall_delta' && typeof sub.delta === 'string') {
                return {
                    type: 'toolcall.delta',
                    delta: sub.delta,
                    contentIndex,
                    message,
                    assistantMessageEvent: sub
                }
            }
            return { type: 'message.updated', message, assistantMessageEvent: sub }
        }
        case 'tool_execution_start':
            return {
                type: 'tool.started',
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                args: ev.args,
                ...(ev.parentToolCallId !== undefined
                    ? { parentToolCallId: ev.parentToolCallId }
                    : {})
            }
        case 'tool_execution_update':
            return {
                type: 'tool.updated',
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                args: ev.args,
                partialResult: ev.partialResult,
                ...(ev.parentToolCallId !== undefined
                    ? { parentToolCallId: ev.parentToolCallId }
                    : {})
            }
        case 'tool_execution_end':
            return {
                type: 'tool.ended',
                toolCallId: ev.toolCallId,
                toolName: ev.toolName,
                result: ev.result,
                isError: ev.isError,
                ...(ev.parentToolCallId !== undefined
                    ? { parentToolCallId: ev.parentToolCallId }
                    : {})
            }
        case 'bash_execution_update':
            return {
                type: 'tool.bash_delta',
                ...(ev.id !== undefined ? { id: ev.id } : {}),
                delta: ev.delta
            }
        case 'entry_appended':
            return {
                type: 'session.entry_appended',
                entry: ev.entry as unknown as PiSessionEntry
            }
        case 'queue_update':
            return {
                type: 'session.queue_updated',
                steering: ev.steering,
                followUp: ev.followUp
            }
        case 'session_info_changed':
            return {
                type: 'session.info_changed',
                ...(ev.name !== undefined ? { name: ev.name } : {})
            }
        case 'thinking_level_changed':
            return { type: 'session.thinking_changed', level: ev.level }
        case 'compaction_start':
            return { type: 'compaction.started', reason: ev.reason }
        case 'compaction_end':
            return {
                type: 'compaction.ended',
                reason: ev.reason,
                ...(ev.result !== undefined
                    ? { result: ev.result as unknown as Record<string, unknown> }
                    : {}),
                aborted: ev.aborted,
                willRetry: ev.willRetry,
                ...(ev.errorMessage !== undefined ? { errorMessage: ev.errorMessage } : {})
            }
        case 'auto_retry_start':
            return {
                type: 'retry.started',
                attempt: ev.attempt,
                maxAttempts: ev.maxAttempts,
                delayMs: ev.delayMs,
                errorMessage: ev.errorMessage
            }
        case 'auto_retry_end':
            return {
                type: 'retry.ended',
                success: ev.success,
                attempt: ev.attempt,
                ...(ev.finalError !== undefined ? { finalError: ev.finalError } : {})
            }
        case 'summarization_retry_scheduled':
            return {
                type: 'retry.summary_scheduled',
                attempt: ev.attempt,
                maxAttempts: ev.maxAttempts,
                delayMs: ev.delayMs,
                errorMessage: ev.errorMessage
            }
        case 'summarization_retry_attempt_start':
            return {
                type: 'retry.summary_started',
                source: ev.source,
                ...('reason' in ev && ev.reason !== undefined ? { reason: ev.reason } : {})
            }
        case 'summarization_retry_finished':
            return { type: 'retry.summary_ended' }
    }
}
