import { chatPageContribution } from '@renderer/features/chat'
import { defaultInspectorWidgets } from '@renderer/features/inspector-widgets'
import { mcpPageContribution } from '@renderer/features/mcp'
import { skillsPageContribution } from '@renderer/features/skills'
import { inspectorWidgetRegistry, pageRegistry } from '@renderer/shell/registries'

let bootstrapped = false
const SCROLL_IDLE_HIDE_MS = 900

function installAutoHideScrollbars(): void {
  const timers = new WeakMap<HTMLElement, number>()

  window.addEventListener(
    'scroll',
    (event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (target.dataset.noOverflow === 'true') return

      target.dataset.scrolling = 'true'
      const prev = timers.get(target)
      if (prev !== undefined) window.clearTimeout(prev)

      const timer = window.setTimeout(() => {
        target.dataset.scrolling = 'false'
        timers.delete(target)
      }, SCROLL_IDLE_HIDE_MS)
      timers.set(target, timer)
    },
    { capture: true, passive: true }
  )
}

/**
 * Single frontend assembly root registering all feature pages and right-drawer widgets.
 * Adding a new sidebar page or right-drawer widget only requires registering it here.
 */
export function bootstrapWorkbench(): void {
  if (bootstrapped) return
  bootstrapped = true

  installAutoHideScrollbars()

  pageRegistry.register(chatPageContribution)
  pageRegistry.register(skillsPageContribution)
  pageRegistry.register(mcpPageContribution)

  for (const widget of defaultInspectorWidgets) {
    inspectorWidgetRegistry.register(widget)
  }
}
