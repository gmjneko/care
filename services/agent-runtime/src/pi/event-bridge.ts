import type { AgentSessionEvent } from '@mariozechner/pi-coding-agent'
import type { AgentFailure, FailureClass, RuntimeEventPayload, TokenUsage } from '@care/protocol'
import { redactSensitiveText } from '../redaction.ts'

export function classifyFailure(message: string, code: string | null = null): AgentFailure {
    const sanitized = redactSensitiveText(message || 'Agent execution failed')
    const lower = `${code ?? ''} ${sanitized}`.toLowerCase()

    let failureClass: FailureClass = 'unknown'
    let retryable = false

    if (
        lower.includes('429') ||
        lower.includes('rate limit') ||
        lower.includes('quota') ||
        lower.includes('too many requests')
    ) {
        failureClass = 'usage_limit'
        retryable = true
    } else if (
        lower.includes('401') ||
        lower.includes('403') ||
        lower.includes('unauthorized') ||
        lower.includes('forbidden') ||
        lower.includes('invalid api key') ||
        lower.includes('permission denied')
    ) {
        failureClass = 'permission_error'
    } else if (
        lower.includes('econnrefused') ||
        lower.includes('enotfound') ||
        lower.includes('etimedout') ||
        lower.includes('fetch failed') ||
        lower.includes('socket hang up') ||
        lower.includes('network')
    ) {
        failureClass = 'transport_error'
        retryable = true
    } else if (
        lower.includes('500') ||
        lower.includes('502') ||
        lower.includes('503') ||
        lower.includes('overloaded') ||
        lower.includes('provider') ||
        lower.includes('model')
    ) {
        failureClass = 'provider_error'
        retryable =
            lower.includes('500') ||
            lower.includes('502') ||
            lower.includes('503') ||
            lower.includes('overloaded')
    }

    return {
        failure_class: failureClass,
        message: sanitized,
        code,
        retryable
    }
}

function extractUsage(raw: unknown): TokenUsage | null {
    if (!raw || typeof raw !== 'object') return null
    const u = raw as Record<string, unknown>
    const inputRaw =
        typeof u.inputTokens === 'number'
            ? u.inputTokens
            : typeof u.input === 'number'
              ? u.input
              : 0
    const cacheRead =
        typeof u.cachedInputTokens === 'number'
            ? u.cachedInputTokens
            : typeof u.cacheRead === 'number'
              ? u.cacheRead
              : 0
    const cacheWrite = typeof u.cacheWrite === 'number' ? u.cacheWrite : 0
    const output =
        typeof u.outputTokens === 'number'
            ? u.outputTokens
            : typeof u.output === 'number'
              ? u.output
              : 0
    const input = Math.max(0, Math.round(inputRaw))
    const cached = Math.max(0, Math.round(cacheRead + cacheWrite))
    const out = Math.max(0, Math.round(output))
    const totalRaw =
        typeof u.totalTokens === 'number'
            ? u.totalTokens
            : typeof u.total === 'number'
              ? u.total
              : input + cached + out
    const total = Math.max(0, Math.round(totalRaw))
    if (input === 0 && out === 0 && cached === 0 && total === 0) return null
    return {
        input_tokens: input,
        output_tokens: out,
        cached_input_tokens: cached,
        total_tokens: total
    }
}

function usageEquals(a: TokenUsage | null, b: TokenUsage): boolean {
    return (
        a !== null &&
        a.input_tokens === b.input_tokens &&
        a.output_tokens === b.output_tokens &&
        a.cached_input_tokens === b.cached_input_tokens &&
        a.total_tokens === b.total_tokens
    )
}

function extractContentParts(content: unknown): { text: string; thinking: string | null } {
    if (typeof content === 'string') {
        return { text: content, thinking: null }
    }
    if (!Array.isArray(content)) {
        return { text: '', thinking: null }
    }
    const textParts: string[] = []
    const thinkingParts: string[] = []
    for (const part of content) {
        if (!part || typeof part !== 'object') continue
        const block = part as Record<string, unknown>
        if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text)
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
            thinkingParts.push(block.thinking)
        }
    }
    return {
        text: textParts.join(''),
        thinking: thinkingParts.length > 0 ? thinkingParts.join('') : null
    }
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

/**
 * Computes only the newly appended suffix when a tool streams cumulative/rolling output.
 */
export function computeIncrementalChunk(previous: string, current: string): string {
    if (!current || current === previous) return ''
    if (!previous) return current
    if (current.startsWith(previous)) {
        return current.slice(previous.length)
    }
    // Sliding window overlap fallback: find longest suffix of previous that matches a prefix of current.
    const maxOverlap = Math.min(previous.length, current.length)
    for (let len = maxOverlap; len > 0; len -= 1) {
        if (previous.endsWith(current.slice(0, len))) {
            return current.slice(len)
        }
    }
    return current
}

/**
 * Per-run stateful normalizer translating `pi-sdk` `AgentSessionEvent` values into
 * canonical `RuntimeEventPayload` items.
 */
export class PiEventNormalizer {
    private readonly toolStartTimes = new Map<string, number>()
    private readonly toolBuffers = new Map<string, string>()
    private latestText = ''
    private latestUsage: TokenUsage | null = null
    private latestFailure: AgentFailure | null = null
    private aborted = false

    public get finalText(): string {
        return this.latestText
    }

    public get usage(): TokenUsage | null {
        return this.latestUsage
    }

    public get failure(): AgentFailure | null {
        return this.latestFailure
    }

    public get wasAborted(): boolean {
        return this.aborted
    }

    public recordExternalError(message: string, code: string | null = null): void {
        this.latestFailure = classifyFailure(message, code)
    }

    public process(event: AgentSessionEvent): RuntimeEventPayload[] {
        const out: RuntimeEventPayload[] = []

        switch (event.type) {
            case 'message_update': {
                const sub = event.assistantMessageEvent
                if (sub.type === 'text_delta') {
                    this.latestText += sub.delta
                    out.push({
                        type: 'text.delta',
                        delta: sub.delta,
                        content_index: sub.contentIndex ?? 0
                    })
                } else if (sub.type === 'thinking_delta') {
                    out.push({
                        type: 'thinking.delta',
                        delta: sub.delta,
                        content_index: sub.contentIndex ?? 0
                    })
                }
                const msg = event.message as unknown as Record<string, unknown> | undefined
                const usage = extractUsage(msg?.usage)
                if (usage && !usageEquals(this.latestUsage, usage)) {
                    this.latestUsage = usage
                    out.push({ type: 'usage.updated', usage })
                }
                break
            }

            case 'message_end': {
                const msg = event.message as unknown as Record<string, unknown>
                const role = msg?.role
                if (role === 'user' || role === 'assistant') {
                    const { text, thinking } = extractContentParts(msg.content)
                    const usage = extractUsage(msg.usage)
                    if (usage) {
                        this.latestUsage = usage
                    }
                    if (role === 'assistant') {
                        if (text) {
                            this.latestText = text
                        }
                        const stopReason =
                            typeof msg.stopReason === 'string' ? msg.stopReason : null
                        if (stopReason === 'aborted') {
                            this.aborted = true
                        } else if (stopReason === 'error') {
                            const errMsg =
                                typeof msg.errorMessage === 'string' && msg.errorMessage.trim()
                                    ? msg.errorMessage
                                    : 'Provider returned an error stop reason'
                            this.latestFailure = classifyFailure(errMsg, 'stop_reason_error')
                        }
                    }
                    out.push({
                        type: 'message.completed',
                        role,
                        text,
                        thinking,
                        model: typeof msg.model === 'string' ? msg.model : null,
                        usage
                    })
                }
                break
            }

            case 'tool_execution_start': {
                this.toolStartTimes.set(event.toolCallId, Date.now())
                this.toolBuffers.set(event.toolCallId, '')
                out.push({
                    type: 'tool.started',
                    tool_call_id: event.toolCallId,
                    tool_name: event.toolName,
                    arguments:
                        event.args && typeof event.args === 'object' && !Array.isArray(event.args)
                            ? (event.args as Record<string, unknown>)
                            : {},
                    parent_tool_call_id: null
                })
                break
            }

            case 'tool_execution_update': {
                const current = extractToolText(event.partialResult)
                const previous = this.toolBuffers.get(event.toolCallId) ?? ''
                const chunk = computeIncrementalChunk(previous, current)
                if (current) {
                    this.toolBuffers.set(event.toolCallId, current)
                }
                if (chunk) {
                    out.push({
                        type: 'tool.output_delta',
                        tool_call_id: event.toolCallId,
                        tool_name: event.toolName,
                        chunk
                    })
                }
                break
            }

            case 'tool_execution_end': {
                const startedAt = this.toolStartTimes.get(event.toolCallId)
                this.toolStartTimes.delete(event.toolCallId)
                this.toolBuffers.delete(event.toolCallId)
                const durationMs =
                    startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : null
                out.push({
                    type: 'tool.completed',
                    tool_call_id: event.toolCallId,
                    tool_name: event.toolName,
                    output: redactSensitiveText(extractToolText(event.result), 32_768),
                    is_error: Boolean(event.isError),
                    duration_ms: durationMs
                })
                break
            }

            case 'compaction_start': {
                out.push({
                    type: 'compaction',
                    phase: 'started',
                    reason: event.reason ?? null,
                    summary: null
                })
                break
            }

            case 'compaction_end': {
                out.push({
                    type: 'compaction',
                    phase: 'completed',
                    reason: event.reason ?? null,
                    summary: event.result?.summary ?? event.errorMessage ?? null
                })
                break
            }

            case 'auto_retry_start': {
                out.push({
                    type: 'retry',
                    phase: 'started',
                    attempt: event.attempt,
                    max_attempts: event.maxAttempts,
                    error: event.errorMessage ? redactSensitiveText(event.errorMessage) : null,
                    succeeded: null
                })
                break
            }

            case 'auto_retry_end': {
                if (event.success) {
                    this.latestFailure = null
                } else if (event.finalError) {
                    this.latestFailure = classifyFailure(event.finalError, 'auto_retry_exhausted')
                }
                out.push({
                    type: 'retry',
                    phase: 'completed',
                    attempt: event.attempt,
                    max_attempts: null,
                    error: event.finalError ? redactSensitiveText(event.finalError) : null,
                    succeeded: event.success
                })
                break
            }

            default:
                break
        }

        return out
    }
}
