import { z } from 'zod'
import { InteractionResponseSchema } from './events'

export const RuntimeModeSchema = z.enum(['local', 'cloud'])
export type RuntimeMode = z.infer<typeof RuntimeModeSchema>

export const ThinkingLevelSchema = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>

export const ApiProtocolSchema = z.enum([
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'google-generative-ai'
])
export type ApiProtocol = z.infer<typeof ApiProtocolSchema>

export const ToolPolicySchema = z.enum(['full', 'read_only', 'none'])
export type ToolPolicy = z.infer<typeof ToolPolicySchema>

export const InteractionModeSchema = z.enum(['wait', 'cancel'])
export type InteractionMode = z.infer<typeof InteractionModeSchema>

export const RunStatusSchema = z.enum(['running', 'completed', 'failed', 'aborted'])
export type RunStatus = z.infer<typeof RunStatusSchema>

export const SessionStatusSchema = z.enum([
    'idle',
    'running',
    'waiting_interaction',
    'failed',
    'aborted'
])
export type SessionStatus = z.infer<typeof SessionStatusSchema>

export const HealthResponseSchema = z.object({
    status: z.literal('ok'),
    mode: RuntimeModeSchema,
    version: z.string(),
    engine: z.literal('pi-sdk')
})
export type HealthResponse = z.infer<typeof HealthResponseSchema>

const HttpBaseUrlSchema = z
    .string()
    .trim()
    .refine((v) => v.startsWith('http://') || v.startsWith('https://'), {
        message: 'base_url must start with http:// or https://'
    })

function hasValidProviderOrBaseUrl(p: {
    api_key?: string | null
    base_url?: string | null
    provider?: string | null
}): boolean {
    return !(p.api_key && !p.base_url && !p.provider)
}

const PROVIDER_OR_BASE_URL_ERROR = {
    message: 'provider is required when api_key is set without base_url'
}

export const ModelEndpointInputSchema = z
    .object({
        model: z.string().trim().min(1, 'model is required'),
        provider: z.string().trim().min(1).nullable().optional().default(null),
        base_url: HttpBaseUrlSchema.nullable().optional().default(null),
        api_protocol: ApiProtocolSchema.optional().default('openai-completions'),
        api_key: z.string().min(1).nullable().optional().default(null)
    })
    .refine(hasValidProviderOrBaseUrl, PROVIDER_OR_BASE_URL_ERROR)
export type ModelEndpointInput = z.infer<typeof ModelEndpointInputSchema>

export const StoredModelProfileSchema = z
    .object({
        model: z.string().trim().min(1, 'model is required'),
        provider: z.string().trim().min(1).nullable().optional().default(null),
        base_url: HttpBaseUrlSchema.nullable().optional().default(null),
        api_protocol: ApiProtocolSchema.optional().default('openai-completions'),
        api_key: z.string().min(1).nullable().optional().default(null),
        thinking_level: ThinkingLevelSchema.nullable().optional().default(null)
    })
    .refine(hasValidProviderOrBaseUrl, PROVIDER_OR_BASE_URL_ERROR)
export type StoredModelProfile = z.infer<typeof StoredModelProfileSchema>

export const SessionSummarySchema = z.object({
    session_id: z.string(),
    workspace_dir: z.string(),
    title: z.string(),
    status: SessionStatusSchema,
    active_run_id: z.string().nullable(),
    last_run_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string()
})
export type SessionSummary = z.infer<typeof SessionSummarySchema>

export const RunSnapshotSchema = z.object({
    run_id: z.string(),
    session_id: z.string(),
    status: RunStatusSchema,
    last_seq: z.number().int().nonnegative(),
    error: z.string().nullable()
})
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>

export const StartRunRequestSchema = z.object({
    prompt: z.string().trim().min(1, 'prompt is required'),
    workspace_dir: z.string().trim().min(1, 'workspace_dir is required'),
    session_id: z.string().trim().min(1).nullable().optional().default(null),
    run_id: z.string().trim().min(1).nullable().optional().default(null),
    profile: z.string().trim().min(1).nullable().optional().default(null),
    endpoint: ModelEndpointInputSchema.nullable().optional().default(null),
    thinking_level: ThinkingLevelSchema.nullable().optional().default(null),
    tool_policy: ToolPolicySchema.optional().default('full'),
    interaction_mode: InteractionModeSchema.optional().default('wait'),
    approval_enabled: z.boolean().optional().default(false),
    skills: z.array(z.string().trim().min(1)).optional(),
    extensions: z.array(z.string().trim().min(1)).optional()
})
export type StartRunRequest = z.input<typeof StartRunRequestSchema>
export type ParsedStartRunRequest = z.infer<typeof StartRunRequestSchema>

export const MessageControlRequestSchema = z.object({
    message: z.string().trim().min(1, 'message is required')
})
export type MessageControlRequest = z.infer<typeof MessageControlRequestSchema>

export const RespondInteractionRequestSchema = z.object({
    response: InteractionResponseSchema
})
export type RespondInteractionRequest = z.infer<typeof RespondInteractionRequestSchema>

export const ModelProfileViewSchema = z.object({
    model: z.string(),
    provider: z.string().nullable(),
    base_url: z.string().nullable(),
    api_protocol: ApiProtocolSchema,
    thinking_level: ThinkingLevelSchema.nullable(),
    has_api_key: z.boolean()
})
export type ModelProfileView = z.infer<typeof ModelProfileViewSchema>

export const ModelProfileInputSchema = z
    .object({
        model: z.string().trim().min(1, 'model is required'),
        provider: z.string().trim().min(1).nullable().optional(),
        base_url: HttpBaseUrlSchema.nullable().optional(),
        api_protocol: ApiProtocolSchema.optional().default('openai-completions'),
        /** Omit to preserve existing stored key; pass null to clear; pass string to set/rotate. */
        api_key: z.string().min(1).nullable().optional(),
        thinking_level: ThinkingLevelSchema.nullable().optional()
    })
    .refine(hasValidProviderOrBaseUrl, PROVIDER_OR_BASE_URL_ERROR)
export type ModelProfileInput = z.input<typeof ModelProfileInputSchema>

export const LocalSettingsResponseSchema = z.object({
    active_profile: z.string().nullable(),
    profiles: z.record(z.string(), ModelProfileViewSchema),
    skills: z.array(z.string()),
    extensions: z.array(z.string())
})
export type LocalSettingsResponse = z.infer<typeof LocalSettingsResponseSchema>

export const LocalSettingsUpdateSchema = z.object({
    active_profile: z.string().trim().min(1).nullable().optional().default(null),
    profiles: z.record(z.string().min(1), ModelProfileInputSchema).default({}),
    skills: z.array(z.string().trim().min(1)).optional().default([]),
    extensions: z.array(z.string().trim().min(1)).optional().default([])
})
export type LocalSettingsUpdate = z.input<typeof LocalSettingsUpdateSchema>

export const SkillInfoSchema = z.object({
    name: z.string(),
    description: z.string(),
    path: z.string(),
    source: z.enum(['global', 'workspace', 'configured'])
})
export type SkillInfo = z.infer<typeof SkillInfoSchema>

export const ErrorResponseSchema = z.object({
    error: z.object({
        code: z.string(),
        message: z.string()
    })
})
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>
