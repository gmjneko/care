const MAX_FAILURE_MESSAGE_CHARS = 4096

const REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
    [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
    [/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1[REDACTED]:[REDACTED]@'],
    [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]'],
    [
        /("(?:api[_-]?key|token|access[_-]?token|secret|password|authorization)"\s*:\s*")([^"]+)(")/gi,
        '$1[REDACTED]$3'
    ]
]

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g

export function redactSensitiveText(text: string, maxChars = MAX_FAILURE_MESSAGE_CHARS): string {
    let sanitized = text
    for (const [pattern, replacement] of REDACTION_PATTERNS) {
        sanitized = sanitized.replace(pattern, replacement)
    }
    sanitized = sanitized.replace(CONTROL_CHARS_RE, '').trim()
    if (sanitized.length > maxChars) {
        return `${sanitized.slice(0, maxChars - 3)}...`
    }
    return sanitized
}
