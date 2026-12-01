import type { ExtensionFactory } from '@mariozechner/pi-coding-agent'
import type { PiUiBridge } from '../ui-bridge.ts'
import { createApprovalGateExtension } from './approval-gate.ts'

/**
 * Per-turn dynamic flags readable by built-in extensions on hot-cached Pi sessions
 * without rebuilding the underlying `AgentSession`.
 */
export interface CareTurnFlags {
    approvalEnabled: boolean
}

/**
 * Shared runtime context injected into every built-in CARE Pi extension factory.
 */
export interface CareExtensionContext {
    sessionId: string
    workspaceDir: string
    uiBridge: PiUiBridge
    getTurnFlags: () => Readonly<CareTurnFlags>
}

export type CareExtensionFactory = (ctx: CareExtensionContext) => ExtensionFactory

const DEFAULT_CARE_EXTENSIONS: readonly CareExtensionFactory[] = [createApprovalGateExtension]

/**
 * Single assembly point for built-in CARE extensions + caller-injected `pi-sdk` factories.
 * Adding a new built-in plugin (MCP bridge, audit log, subagent tool, etc.) only requires
 * appending a `CareExtensionFactory` to `DEFAULT_CARE_EXTENSIONS`.
 */
export function assembleBuiltinExtensions(
    ctx: CareExtensionContext,
    extraFactories: readonly ExtensionFactory[] = []
): ExtensionFactory[] {
    return [...DEFAULT_CARE_EXTENSIONS.map((factory) => factory(ctx)), ...extraFactories]
}

export { createApprovalGateExtension }
