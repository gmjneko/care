import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
    AuthStorage,
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    ModelRegistry,
    SettingsManager,
    type AgentSession,
    type ExtensionFactory,
    type SessionManager
} from '@mariozechner/pi-coding-agent'
import type { ModelEndpointInput, ThinkingLevel, ToolPolicy } from '@care/protocol'
import { InvalidInputError } from '../errors.ts'
import { globalSkillsDirPath } from '../paths.ts'
import { assembleBuiltinExtensions, type CareTurnFlags } from './extensions/index.ts'
import { PiUiBridge } from './ui-bridge.ts'

export interface ManagedPiSession {
    session: AgentSession
    uiBridge: PiUiBridge
    historyRef: string
    setTurnFlags: (patch: Partial<CareTurnFlags>) => void
    setExtensionErrorHandler: (handler: ((message: string) => void) | null) => void
    dispose: () => void
}

export interface CreateManagedPiSessionOptions {
    sessionId: string
    workspaceDir: string
    careHome?: string
    sessionManager: SessionManager
    historyRef: string
    endpoint: ModelEndpointInput | null
    thinkingLevel: ThinkingLevel | null
    toolPolicy: ToolPolicy
    turnFlags: CareTurnFlags
    skills: readonly string[]
    extensions: readonly string[]
    builtinExtensionFactories?: readonly ExtensionFactory[]
    onExtensionError?: (message: string) => void
}

const CUSTOM_PROVIDER_ID = 'care-custom'
const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls']

function resolveModelAndRegistry(
    endpoint: ModelEndpointInput | null,
    thinkingLevel: ThinkingLevel | null
): {
    authStorage: AuthStorage
    modelRegistry: ModelRegistry
    model: ReturnType<ModelRegistry['find']>
} {
    if (!endpoint) {
        // Fall back to host Pi credentials/models when caller leaves endpoint unspecified.
        const authStorage = AuthStorage.create()
        const modelRegistry = ModelRegistry.create(authStorage)
        return { authStorage, modelRegistry, model: undefined }
    }

    const authStorage = AuthStorage.inMemory()
    const modelRegistry = ModelRegistry.inMemory(authStorage)

    // Case 1: Custom base_url (proxy / gateway / Ollama) -> register isolated in-memory provider
    if (endpoint.base_url) {
        const providerName = endpoint.provider ?? CUSTOM_PROVIDER_ID
        const effectiveKey = endpoint.api_key ?? 'no-key'
        authStorage.setRuntimeApiKey(providerName, effectiveKey)

        const enableReasoning = thinkingLevel !== null && thinkingLevel !== 'off'
        modelRegistry.registerProvider(providerName, {
            baseUrl: endpoint.base_url,
            apiKey: effectiveKey,
            api: endpoint.api_protocol,
            models: [
                {
                    id: endpoint.model,
                    name: endpoint.model,
                    api: endpoint.api_protocol,
                    baseUrl: endpoint.base_url,
                    reasoning: enableReasoning,
                    input: ['text', 'image'],
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                    contextWindow: 128_000,
                    maxTokens: 16_384
                }
            ]
        })

        const resolved = modelRegistry.find(providerName, endpoint.model)
        if (!resolved) {
            throw new InvalidInputError(
                `Failed to register custom model '${endpoint.model}' for provider '${providerName}'`
            )
        }
        return { authStorage, modelRegistry, model: resolved }
    }

    // Case 2: Built-in provider with optional runtime API key override
    const providerName = endpoint.provider
    if (!providerName) {
        throw new InvalidInputError(
            `Model '${endpoint.model}' requires either 'base_url' or a built-in 'provider'`
        )
    }
    if (endpoint.api_key) {
        authStorage.setRuntimeApiKey(providerName, endpoint.api_key)
    }
    const resolved = modelRegistry.find(providerName, endpoint.model)
    if (!resolved) {
        throw new InvalidInputError(
            `Unknown model '${endpoint.model}' for provider '${providerName}'`
        )
    }
    return { authStorage, modelRegistry, model: resolved }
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

export async function createManagedPiSession(
    options: CreateManagedPiSessionOptions
): Promise<ManagedPiSession> {
    if (!existsSync(options.workspaceDir)) {
        throw new InvalidInputError(`Workspace directory does not exist: ${options.workspaceDir}`)
    }

    for (const extPath of options.extensions) {
        if (!existsSync(extPath)) {
            throw new InvalidInputError(`Configured extension path does not exist: ${extPath}`)
        }
    }

    const { authStorage, modelRegistry, model } = resolveModelAndRegistry(
        options.endpoint,
        options.thinkingLevel
    )

    const uiBridge = new PiUiBridge()
    let turnFlags: CareTurnFlags = { ...options.turnFlags }
    let extensionErrorHandler: ((message: string) => void) | null = null

    const extensionFactories = assembleBuiltinExtensions(
        {
            sessionId: options.sessionId,
            workspaceDir: options.workspaceDir,
            uiBridge,
            getTurnFlags: () => turnFlags
        },
        options.builtinExtensionFactories
    )

    // When no CARE endpoint is configured, honor host ~/.pi/agent/settings.json defaultProvider/defaultModel.
    const settingsManager = options.endpoint
        ? SettingsManager.inMemory({
              enableInstallTelemetry: false
          })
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
        authStorage,
        modelRegistry,
        model,
        thinkingLevel: options.thinkingLevel ?? undefined,
        sessionManager: options.sessionManager,
        settingsManager,
        resourceLoader,
        ...toolConfig
    })

    await session.bindExtensions({
        uiContext: uiBridge.createExtensionUIContext(),
        onError: (err) => {
            const msg = err?.error ? String(err.error) : 'Unknown extension error'
            if (extensionErrorHandler) {
                extensionErrorHandler(msg)
            } else {
                options.onExtensionError?.(msg)
            }
        }
    })

    return {
        session,
        uiBridge,
        historyRef: options.historyRef,
        setTurnFlags: (patch) => {
            turnFlags = { ...turnFlags, ...patch }
        },
        setExtensionErrorHandler: (handler) => {
            extensionErrorHandler = handler
        },
        dispose: () => {
            extensionErrorHandler = null
            uiBridge.detachTurn()
            session.dispose()
        }
    }
}
