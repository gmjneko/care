import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import type { PiUiBridge } from '../ui-bridge.ts'
import { createApprovalGateExtension } from './approval-gate.ts'

/**
 * Shared runtime context injected into every built-in CARE Pi extension factory.
 */
export interface CareExtensionContext {
    sessionId: string
    workspaceDir: string
    approvalEnabled: boolean
    uiBridge: PiUiBridge
}

export type CareExtensionFactory = (ctx: CareExtensionContext) => ExtensionFactory

const DEFAULT_CARE_EXTENSIONS: readonly CareExtensionFactory[] = [createApprovalGateExtension]

/**
 * Single assembly point for built-in CARE extensions + caller-injected `pi-sdk` factories.
 * Adding a new built-in plugin (MCP bridge, subagent tool, etc.) only requires
 * appending a `CareExtensionFactory` to `DEFAULT_CARE_EXTENSIONS`.
 */
export function assembleBuiltinExtensions(
    ctx: CareExtensionContext,
    extraFactories: readonly ExtensionFactory[] = []
): ExtensionFactory[] {
    return [...DEFAULT_CARE_EXTENSIONS.map((factory) => factory(ctx)), ...extraFactories]
}

export { createApprovalGateExtension }
