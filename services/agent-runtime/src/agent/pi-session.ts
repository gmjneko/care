import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    ModelRuntime,
    SettingsManager,
    type AgentSession,
    type CreateModelRuntimeOptions,
    type ExtensionFactory,
    type SessionManager
} from '@earendil-works/pi-coding-agent'
import type { ModelEndpointInput, ThinkingLevel, ToolPolicy } from '@care/protocol'
import { globalSkillsDirPath } from '../local/paths.ts'
import { InvalidInputError } from '../server/errors.ts'
import { assembleBuiltinExtensions } from './extensions/index.ts'
import type { PiUiBridge } from './ui-bridge.ts'

const CUSTOM_PROVIDER_ID = 'care-custom'
const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls']

export interface CreatePiSessionOptions {
    sessionId: string
    workspaceDir: string
    careHome?: string
    sessionManager: SessionManager
    endpoint: ModelEndpointInput | null
    thinkingLevel: ThinkingLevel | null
    toolPolicy: ToolPolicy
    approvalEnabled: boolean
    skills: readonly string[]
    extensions: readonly string[]
    builtinExtensionFactories?: readonly ExtensionFactory[]
    uiBridge: PiUiBridge
    onExtensionError: (message: string) => void
}

function createInMemoryCredentials(): NonNullable<CreateModelRuntimeOptions['credentials']> {
    return {
        async read() {
            return undefined
        },
        async list() {
            return []
        },
        async modify(_providerId, fn) {
            return fn(undefined)
        },
        async delete() {
            // Pure in-memory no-op
        }
    }
}

async function resolveModelRuntime(
    endpoint: ModelEndpointInput | null,
    thinkingLevel: ThinkingLevel | null
): Promise<{
    modelRuntime: ModelRuntime
    model: ReturnType<ModelRuntime['getModel']>
}> {
    if (!endpoint) {
        const modelRuntime = await ModelRuntime.create({
            refreshOnCreate: false,
            allowModelNetwork: false
        })
        return { modelRuntime, model: undefined }
    }

    const modelRuntime = await ModelRuntime.create({
        credentials: createInMemoryCredentials(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false
    })

    if (endpoint.base_url) {
        const providerName = endpoint.provider ?? CUSTOM_PROVIDER_ID
        const effectiveKey = endpoint.api_key ?? 'no-key'
        await modelRuntime.setRuntimeApiKey(providerName, effectiveKey)

        modelRuntime.registerProvider(providerName, {
            baseUrl: endpoint.base_url,
            apiKey: effectiveKey,
            api: endpoint.api_protocol,
            models: [
                {
                    id: endpoint.model,
                    name: endpoint.model,
                    api: endpoint.api_protocol,
                    baseUrl: endpoint.base_url,
                    reasoning: thinkingLevel !== null && thinkingLevel !== 'off',
                    input: ['text', 'image'],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 128_000,
                    maxTokens: 16_384
                }
            ]
        })

        const resolved = modelRuntime.getModel(providerName, endpoint.model)
        if (!resolved) {
            throw new InvalidInputError(
                `Failed to register custom model '${endpoint.model}' for provider '${providerName}'`
            )
        }
        return { modelRuntime, model: resolved }
    }

    const providerName = endpoint.provider
    if (!providerName) {
        throw new InvalidInputError(
            `Model '${endpoint.model}' requires either 'base_url' or a built-in 'provider'`
        )
    }
    if (endpoint.api_key) {
        await modelRuntime.setRuntimeApiKey(providerName, endpoint.api_key)
    }
    const resolved = modelRuntime.getModel(providerName, endpoint.model)
    if (!resolved) {
        throw new InvalidInputError(
            `Unknown model '${endpoint.model}' for provider '${providerName}'`
        )
    }
    return { modelRuntime, model: resolved }
}

function collectSkillPaths(
    careHome: string | undefined,
    workspaceDir: string,
    configuredSkills: readonly string[]
): string[] {
    const paths: string[] = []
    const seen = new Set<string>()
    const pushIfExists = (p: string): void => {
        if (!seen.has(p) && existsSync(p)) {
            seen.add(p)
            paths.push(p)
        }
    }

    pushIfExists(globalSkillsDirPath(careHome))
    pushIfExists(join(workspaceDir, '.agents', 'skills'))
    for (const s of configuredSkills) {
        if (!existsSync(s)) {
            throw new InvalidInputError(`Configured skill path does not exist: ${s}`)
        }
        pushIfExists(s)
    }
    return paths
}

/**
 * Assembles an isolated in-process `pi-sdk` `AgentSession` with in-memory credentials,
 * built-in CARE extensions, and bound UI/error callbacks.
 */
export async function createPiSession(options: CreatePiSessionOptions): Promise<AgentSession> {
    for (const extPath of options.extensions) {
        if (!existsSync(extPath)) {
            throw new InvalidInputError(`Configured extension path does not exist: ${extPath}`)
        }
    }

    const { modelRuntime, model } = await resolveModelRuntime(
        options.endpoint,
        options.thinkingLevel
    )

    const extensionFactories = assembleBuiltinExtensions(
        {
            sessionId: options.sessionId,
            workspaceDir: options.workspaceDir,
            approvalEnabled: options.approvalEnabled,
            uiBridge: options.uiBridge
        },
        options.builtinExtensionFactories
    )

    const settingsManager = options.endpoint
        ? SettingsManager.inMemory()
        : SettingsManager.create(options.workspaceDir, getAgentDir())

    const resourceLoader = new DefaultResourceLoader({
        cwd: options.workspaceDir,
        agentDir: getAgentDir(),
        settingsManager,
        noExtensions: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories,
        additionalExtensionPaths: [...options.extensions],
        additionalSkillPaths: collectSkillPaths(
            options.careHome,
            options.workspaceDir,
            options.skills
        )
    })
    await resourceLoader.reload()

    const toolConfig: { noTools?: 'all'; tools?: string[] } =
        options.toolPolicy === 'none'
            ? { noTools: 'all' }
            : options.toolPolicy === 'read_only'
              ? { tools: READ_ONLY_TOOLS }
              : {}

    const { session } = await createAgentSession({
        cwd: options.workspaceDir,
        modelRuntime,
        model,
        thinkingLevel: options.thinkingLevel ?? undefined,
        sessionManager: options.sessionManager,
        settingsManager,
        resourceLoader,
        ...toolConfig
    })

    await session.bindExtensions({
        uiContext: options.uiBridge.createExtensionUIContext(),
        onError: (err) => {
            options.onExtensionError(err?.error ? String(err.error) : 'Unknown extension error')
        }
    })

    return session
}
