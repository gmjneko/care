import { randomUUID } from 'node:crypto'
import type {
    ExtensionUIContext,
    ExtensionUIDialogOptions,
    Theme
} from '@earendil-works/pi-coding-agent'
import type {
    InteractionMode,
    InteractionRequestEvent,
    InteractionResponse,
    RuntimeStreamEvent
} from '@care/protocol'
import { NotFoundError } from '../server/errors.ts'

interface PendingInteractionEntry {
    requestId: string
    resolve: (response: InteractionResponse) => void
    cancel: () => void
}

export interface UiBridgeCallbacks {
    onEmit: (event: RuntimeStreamEvent) => void
    onWaitingChange?: (waiting: boolean) => void
}

export interface ToolApprovalResult {
    approved: boolean
    feedback: string | null
}

/**
 * In-process bridge implementing Pi's `ExtensionUIContext` over Promise-based HITL interactions.
 */
export class PiUiBridge {
    private readonly pending = new Map<string, PendingInteractionEntry>()
    private readonly interactionMode: InteractionMode
    private callbacks: UiBridgeCallbacks | null

    constructor(mode: InteractionMode, callbacks: UiBridgeCallbacks) {
        this.interactionMode = mode
        this.callbacks = callbacks
    }

    public detach(): void {
        this.cancelAll('Run ended before interaction was resolved')
        this.callbacks = null
    }

    public respond(response: InteractionResponse): void {
        const entry = this.pending.get(response.request_id)
        if (!entry) {
            throw new NotFoundError(
                `No pending interaction found for request_id '${response.request_id}'`
            )
        }
        this.pending.delete(response.request_id)
        this.callbacks?.onEmit({
            type: 'interaction.resolved',
            request_id: response.request_id,
            decision: response.decision,
            value: response.value ?? null,
            feedback: response.feedback ?? null
        })
        this.callbacks?.onWaitingChange?.(this.pending.size > 0)
        entry.resolve(response)
    }

    public cancelAll(reason?: string): void {
        if (this.pending.size === 0) return
        const entries = Array.from(this.pending.values())
        this.pending.clear()
        this.callbacks?.onWaitingChange?.(false)
        for (const entry of entries) {
            this.callbacks?.onEmit({
                type: 'interaction.resolved',
                request_id: entry.requestId,
                decision: 'cancel',
                value: null,
                feedback: reason ?? null
            })
            entry.cancel()
        }
    }

    public async requestToolApproval(params: {
        toolCallId: string
        toolName: string
        arguments: Record<string, unknown>
        title: string
        message: string
        signal?: AbortSignal
    }): Promise<ToolApprovalResult> {
        if (this.interactionMode === 'cancel' || !this.callbacks) {
            return {
                approved: false,
                feedback: 'Headless interaction_mode=cancel rejected tool approval'
            }
        }
        const resp = await this.awaitInteraction(
            {
                kind: 'approval',
                blocking: true,
                title: params.title,
                message: params.message,
                tool_call_id: params.toolCallId,
                tool_name: params.toolName,
                arguments: params.arguments,
                input_mode: null,
                options: []
            },
            { signal: params.signal }
        )
        return {
            approved: resp.decision === 'approve',
            feedback: resp.feedback ?? null
        }
    }

    private awaitInteraction(
        descriptor: Omit<InteractionRequestEvent, 'type' | 'request_id'>,
        opts?: ExtensionUIDialogOptions
    ): Promise<InteractionResponse> {
        const requestId = `req-${randomUUID().slice(0, 12)}`
        if (this.interactionMode === 'cancel' || !this.callbacks || opts?.signal?.aborted) {
            return Promise.resolve({
                request_id: requestId,
                decision: 'cancel',
                feedback: null,
                value: null
            })
        }

        return new Promise<InteractionResponse>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined
            let settled = false

            const finish = (response: InteractionResponse, emitResolved: boolean): void => {
                if (settled) return
                settled = true
                if (timer !== undefined) clearTimeout(timer)
                opts?.signal?.removeEventListener('abort', onAbort)
                this.pending.delete(requestId)
                if (emitResolved) {
                    this.callbacks?.onEmit({
                        type: 'interaction.resolved',
                        request_id: response.request_id,
                        decision: response.decision,
                        value: response.value ?? null,
                        feedback: response.feedback ?? null
                    })
                }
                this.callbacks?.onWaitingChange?.(this.pending.size > 0)
                resolve(response)
            }

            const onAbort = (): void => {
                finish(
                    {
                        request_id: requestId,
                        decision: 'cancel',
                        feedback: 'Aborted',
                        value: null
                    },
                    true
                )
            }

            opts?.signal?.addEventListener('abort', onAbort, { once: true })

            if (opts?.timeout && opts.timeout > 0) {
                timer = setTimeout(() => {
                    finish(
                        {
                            request_id: requestId,
                            decision: 'cancel',
                            feedback: 'Timed out',
                            value: null
                        },
                        true
                    )
                }, opts.timeout)
            }

            this.pending.set(requestId, {
                requestId,
                resolve: (resp) => finish(resp, false),
                cancel: () =>
                    finish(
                        {
                            request_id: requestId,
                            decision: 'cancel',
                            feedback: 'Cancelled',
                            value: null
                        },
                        false
                    )
            })

            this.callbacks?.onWaitingChange?.(true)
            this.callbacks?.onEmit({
                type: 'interaction.requested',
                request_id: requestId,
                ...descriptor
            })
        })
    }

    public createExtensionUIContext(): ExtensionUIContext {
        const noopTheme = {} as Theme
        return {
            select: async (title, options, opts) => {
                const resp = await this.awaitInteraction(
                    {
                        kind: 'user_input',
                        blocking: true,
                        title,
                        message: '',
                        tool_call_id: null,
                        tool_name: null,
                        arguments: null,
                        input_mode: 'select',
                        options: [...options]
                    },
                    opts
                )
                return resp.decision === 'approve' ? (resp.value ?? undefined) : undefined
            },

            confirm: async (title, message, opts) => {
                const resp = await this.awaitInteraction(
                    {
                        kind: 'approval',
                        blocking: true,
                        title,
                        message,
                        tool_call_id: null,
                        tool_name: null,
                        arguments: null,
                        input_mode: null,
                        options: []
                    },
                    opts
                )
                return resp.decision === 'approve'
            },

            input: async (title, placeholder, opts) => {
                const resp = await this.awaitInteraction(
                    {
                        kind: 'user_input',
                        blocking: true,
                        title,
                        message: placeholder ?? '',
                        tool_call_id: null,
                        tool_name: null,
                        arguments: null,
                        input_mode: 'text',
                        options: []
                    },
                    opts
                )
                return resp.decision === 'approve' ? (resp.value ?? undefined) : undefined
            },

            editor: async (title, prefill) => {
                const resp = await this.awaitInteraction({
                    kind: 'user_input',
                    blocking: true,
                    title,
                    message: prefill ?? '',
                    tool_call_id: null,
                    tool_name: null,
                    arguments: null,
                    input_mode: 'text',
                    options: []
                })
                return resp.decision === 'approve' ? (resp.value ?? undefined) : undefined
            },

            notify: (message, _type) => {
                this.callbacks?.onEmit({
                    type: 'interaction.requested',
                    request_id: `notify-${randomUUID().slice(0, 8)}`,
                    kind: 'notify',
                    blocking: false,
                    title: null,
                    message,
                    tool_call_id: null,
                    tool_name: null,
                    arguments: null,
                    input_mode: null,
                    options: []
                })
            },

            onTerminalInput: () => () => undefined,
            setStatus: () => undefined,
            setWorkingMessage: () => undefined,
            setWorkingVisible: () => undefined,
            setWorkingIndicator: () => undefined,
            setHiddenThinkingLabel: () => undefined,
            setWidget: () => undefined,
            setFooter: () => undefined,
            setHeader: () => undefined,
            setTitle: () => undefined,
            custom: async () => undefined as never,
            pasteToEditor: () => undefined,
            setEditorText: () => undefined,
            getEditorText: () => '',
            addAutocompleteProvider: () => undefined,
            setEditorComponent: () => undefined,
            getEditorComponent: () => undefined,
            theme: noopTheme,
            getAllThemes: () => [],
            getTheme: () => undefined,
            setTheme: () => ({
                success: false,
                error: 'Themes are not supported in headless runtime'
            }),
            getToolsExpanded: () => false,
            setToolsExpanded: () => undefined
        }
    }
}
