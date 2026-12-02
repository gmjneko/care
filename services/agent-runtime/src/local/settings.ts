import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import {
    LocalSettingsUpdateSchema,
    StoredModelProfileSchema,
    type LocalSettingsResponse,
    type LocalSettingsUpdate,
    type ModelEndpointInput,
    type ModelProfileView,
    type StoredModelProfile,
    type ThinkingLevel
} from '@care/protocol'
import { z } from 'zod'
import { InvalidInputError, NotFoundError } from '../server/errors.ts'
import { DEFAULT_SETTINGS_FILENAME, resolveCareHome, settingsPath } from './paths.ts'

export type { StoredModelProfile }

export interface StoredLocalSettings {
    active_profile: string | null
    profiles: Record<string, StoredModelProfile>
    skills: string[]
    extensions: string[]
}

const StoredLocalSettingsSchema = z
    .object({
        active_profile: z.string().trim().min(1).nullable().optional().default(null),
        profiles: z
            .record(z.string().trim().min(1), StoredModelProfileSchema)
            .optional()
            .default({}),
        skills: z.array(z.string().trim().min(1)).optional().default([]),
        extensions: z.array(z.string().trim().min(1)).optional().default([])
    })
    .superRefine((val, ctx) => {
        if (val.active_profile && !(val.active_profile in val.profiles)) {
            ctx.addIssue({
                code: 'custom',
                path: ['active_profile'],
                message: `active_profile '${val.active_profile}' is not defined in 'profiles'`
            })
        }
    })

export function emptySettings(): StoredLocalSettings {
    return {
        active_profile: null,
        profiles: {},
        skills: [],
        extensions: []
    }
}

export function loadLocalSettings(careHome?: string): StoredLocalSettings {
    const target = settingsPath(careHome)
    if (!existsSync(target)) {
        return emptySettings()
    }
    let raw: unknown
    try {
        raw = JSON.parse(readFileSync(target, 'utf-8'))
    } catch (err) {
        throw new InvalidInputError(
            `Invalid JSON in ${target}: ${err instanceof Error ? err.message : String(err)}`
        )
    }
    const parsed = StoredLocalSettingsSchema.safeParse(raw)
    if (!parsed.success) {
        throw new InvalidInputError(
            `Invalid settings in ${target}: ${parsed.error.issues.map((i) => i.message).join('; ')}`
        )
    }
    return parsed.data
}

export function saveLocalSettings(settings: StoredLocalSettings, careHome?: string): string {
    const validated = StoredLocalSettingsSchema.safeParse(settings)
    if (!validated.success) {
        throw new InvalidInputError(validated.error.issues.map((i) => i.message).join('; '))
    }
    const homeDir = resolveCareHome(careHome)
    mkdirSync(homeDir, { recursive: true })
    if (process.platform !== 'win32') {
        try {
            chmodSync(homeDir, 0o700)
        } catch {
            // Ignore chmod failures on restricted filesystems
        }
    }

    const target = join(homeDir, DEFAULT_SETTINGS_FILENAME)
    const tmpFile = join(homeDir, `.settings-${randomBytes(6).toString('hex')}.tmp`)
    const serialized = `${JSON.stringify(serializeSettings(validated.data), null, 2)}\n`

    try {
        writeFileSync(tmpFile, serialized, { encoding: 'utf-8', mode: 0o600 })
        if (process.platform !== 'win32') {
            chmodSync(tmpFile, 0o600)
        }
        renameSync(tmpFile, target)
    } catch (err) {
        try {
            unlinkSync(tmpFile)
        } catch {
            // Ignore cleanup errors
        }
        throw err
    }
    return target
}

function serializeSettings(settings: StoredLocalSettings): Record<string, unknown> {
    const profiles: Record<string, Record<string, unknown>> = {}
    for (const [name, p] of Object.entries(settings.profiles)) {
        const entry: Record<string, unknown> = {
            model: p.model,
            api_protocol: p.api_protocol
        }
        if (p.provider !== null) {
            entry.provider = p.provider
        }
        if (p.base_url !== null) {
            entry.base_url = p.base_url
        }
        if (p.api_key !== null) {
            entry.api_key = p.api_key
        }
        if (p.thinking_level !== null) {
            entry.thinking_level = p.thinking_level
        }
        profiles[name] = entry
    }

    const out: Record<string, unknown> = {
        active_profile: settings.active_profile,
        profiles
    }
    if (settings.skills.length > 0) {
        out.skills = settings.skills
    }
    if (settings.extensions.length > 0) {
        out.extensions = settings.extensions
    }
    return out
}

export function toSettingsResponse(settings: StoredLocalSettings): LocalSettingsResponse {
    const profiles: Record<string, ModelProfileView> = {}
    for (const [name, p] of Object.entries(settings.profiles)) {
        profiles[name] = {
            model: p.model,
            provider: p.provider,
            base_url: p.base_url,
            api_protocol: p.api_protocol,
            thinking_level: p.thinking_level,
            has_api_key: p.api_key !== null && p.api_key.length > 0
        }
    }
    return {
        active_profile: settings.active_profile,
        profiles,
        skills: [...settings.skills],
        extensions: [...settings.extensions]
    }
}

export function mergeSettingsUpdate(
    existing: StoredLocalSettings,
    rawUpdate: unknown
): StoredLocalSettings {
    const parsed = LocalSettingsUpdateSchema.safeParse(rawUpdate)
    if (!parsed.success) {
        throw new InvalidInputError(parsed.error.issues.map((i) => i.message).join('; '))
    }
    const update: LocalSettingsUpdate = parsed.data
    const rawProfiles =
        typeof rawUpdate === 'object' &&
        rawUpdate !== null &&
        'profiles' in rawUpdate &&
        typeof (rawUpdate as { profiles?: unknown }).profiles === 'object' &&
        (rawUpdate as { profiles?: unknown }).profiles !== null
            ? ((rawUpdate as { profiles: Record<string, Record<string, unknown>> }).profiles ?? {})
            : {}

    const mergedProfiles: Record<string, StoredModelProfile> = {}
    for (const [name, incoming] of Object.entries(update.profiles ?? {})) {
        const cleanName = name.trim()
        if (!cleanName) {
            throw new InvalidInputError('Profile names must be non-empty strings')
        }
        const rawEntry = rawProfiles[name]
        const apiKeyExplicitlyProvided =
            rawEntry !== undefined && Object.hasOwn(rawEntry, 'api_key')
        const preservedKey = !apiKeyExplicitlyProvided
            ? (existing.profiles[cleanName]?.api_key ?? null)
            : null

        mergedProfiles[cleanName] = {
            model: incoming.model,
            provider: incoming.provider ?? null,
            base_url: incoming.base_url ?? null,
            api_protocol: incoming.api_protocol ?? 'openai-completions',
            api_key: apiKeyExplicitlyProvided ? (incoming.api_key ?? null) : preservedKey,
            thinking_level: incoming.thinking_level ?? null
        }
    }

    const candidate: StoredLocalSettings = {
        active_profile: update.active_profile ?? null,
        profiles: mergedProfiles,
        skills: dedupeStrings(update.skills ?? []),
        extensions: dedupeStrings(update.extensions ?? [])
    }

    const validated = StoredLocalSettingsSchema.safeParse(candidate)
    if (!validated.success) {
        throw new InvalidInputError(validated.error.issues.map((i) => i.message).join('; '))
    }
    return validated.data
}

export function resolveProfileEndpoint(
    settings: StoredLocalSettings,
    profileName: string | null | undefined
): {
    profile: string | null
    endpoint: ModelEndpointInput | null
    thinkingLevel: ThinkingLevel | null
} {
    const target = profileName ?? settings.active_profile
    if (!target) {
        return { profile: null, endpoint: null, thinkingLevel: null }
    }
    const found = settings.profiles[target]
    if (!found) {
        const available = Object.keys(settings.profiles).sort().join(', ') || '<none>'
        throw new NotFoundError(
            `Unknown model profile '${target}'. Configured profiles: ${available}`
        )
    }
    return {
        profile: target,
        endpoint: {
            model: found.model,
            provider: found.provider,
            base_url: found.base_url,
            api_protocol: found.api_protocol,
            api_key: found.api_key
        },
        thinkingLevel: found.thinking_level
    }
}

function dedupeStrings(items: readonly string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of items) {
        const trimmed = item.trim()
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed)
            out.push(trimmed)
        }
    }
    return out
}
