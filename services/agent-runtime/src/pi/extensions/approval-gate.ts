import type { ExtensionFactory } from '@mariozechner/pi-coding-agent'
import type { CareExtensionContext } from './index.ts'

const APPROVAL_REQUIRED_TOOLS = new Set(['bash', 'edit', 'write'])

/**
 * Built-in Pi SDK extension factory that gates mutating/command tools behind CARE's
 * interactive approval flow whenever `approvalEnabled` is set on the active run.
 */
export function createApprovalGateExtension(ctx: CareExtensionContext): ExtensionFactory {
    return (pi) => {
        pi.on('tool_call', async (event) => {
            if (!ctx.getTurnFlags().approvalEnabled) {
                return undefined
            }
            if (!APPROVAL_REQUIRED_TOOLS.has(event.toolName)) {
                return undefined
            }

            const args =
                event.input && typeof event.input === 'object' && !Array.isArray(event.input)
                    ? (event.input as Record<string, unknown>)
                    : {}

            const result = await ctx.uiBridge.requestToolApproval({
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                arguments: args,
                title: `允许执行工具 ${event.toolName}？`,
                message:
                    event.toolName === 'bash' && typeof args.command === 'string'
                        ? args.command
                        : `Agent 请求调用 ${event.toolName}`
            })

            if (!result.approved) {
                return {
                    block: true,
                    reason: result.feedback
                        ? `User rejected tool '${event.toolName}': ${result.feedback}`
                        : `User rejected tool '${event.toolName}'`
                }
            }
            return undefined
        })
    }
}
