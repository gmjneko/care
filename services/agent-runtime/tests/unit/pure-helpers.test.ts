import { isEphemeralEventType } from '@care/protocol'
import { describe, expect, it } from 'vitest'
import {
    classifyFailure,
    computeIncrementalChunk,
    PiEventNormalizer
} from '../../src/pi/event-bridge.ts'
import { redactSensitiveText } from '../../src/redaction.ts'

describe('pure helpers failure modes', () => {
    it('computes incremental tool output chunks across growth, duplicate frames, and rolling windows', () => {
        expect(computeIncrementalChunk('', 'line1\n')).toBe('line1\n')
        expect(computeIncrementalChunk('line1\n', 'line1\n')).toBe('')
        expect(computeIncrementalChunk('line1\n', 'line1\nline2\n')).toBe('line2\n')
        // Rolling window shifted off the front
        expect(computeIncrementalChunk('aaa\nbbb\nccc\n', 'bbb\nccc\nddd\n')).toBe('ddd\n')
        // Completely disjoint replacement
        expect(computeIncrementalChunk('old', 'new')).toBe('new')
    })

    it('redacts bearer tokens, URL credentials, sk- keys, JSON secrets, and control chars', () => {
        const raw =
            'Auth failed: Bearer tok_1234567890abcd https://alice:s3cret@host/api sk-ant-1234567890abcdef1234 {"api_key":"my-secret"}\x00'
        const redacted = redactSensitiveText(raw)
        expect(redacted).not.toContain('tok_1234567890abcd')
        expect(redacted).not.toContain('s3cret')
        expect(redacted).not.toContain('sk-ant-1234567890abcdef1234')
        expect(redacted).not.toContain('my-secret')
        expect(redacted).toContain('Bearer [REDACTED]')
        expect(redacted).toContain('[REDACTED_KEY]')
        expect(redacted).not.toContain('\x00')
    })

    it('classifies failures and redacts embedded credentials', () => {
        const rateLimited = classifyFailure(
            'HTTP 429 rate limit exceeded for sk-1234567890abcdef1234'
        )
        expect(rateLimited.failure_class).toBe('usage_limit')
        expect(rateLimited.retryable).toBe(true)
        expect(rateLimited.message).not.toContain('sk-1234567890abcdef1234')

        const perm = classifyFailure('401 Invalid API key')
        expect(perm.failure_class).toBe('permission_error')
        expect(perm.retryable).toBe(false)
    })

    it('marks usage.updated as ephemeral and deduplicates identical streaming usage snapshots', () => {
        expect(isEphemeralEventType('usage.updated')).toBe(true)

        const normalizer = new PiEventNormalizer()
        const sharedUsage = { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100 }

        const first = normalizer.process({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', delta: 'Hello', contentIndex: 0 },
            message: { role: 'assistant', usage: sharedUsage }
        } as never)
        const second = normalizer.process({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', delta: ' world', contentIndex: 0 },
            message: { role: 'assistant', usage: sharedUsage }
        } as never)
        const third = normalizer.process({
            type: 'message_update',
            assistantMessageEvent: { type: 'text_delta', delta: '!', contentIndex: 0 },
            message: {
                role: 'assistant',
                usage: { input: 100, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 112 }
            }
        } as never)

        expect(first.map((p) => p.type)).toEqual(['text.delta', 'usage.updated'])
        expect(second.map((p) => p.type)).toEqual(['text.delta'])
        expect(third.map((p) => p.type)).toEqual(['text.delta', 'usage.updated'])
    })
})
