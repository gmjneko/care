import { cn } from './cn'

/**
 * Shared visual tokens/classes for all popup menus in CARE Desktop
 * (DropdownMenu, future ContextMenu, SlashMenu, etc.).
 * Backed by `--menu-*` and `--shadow-menu` variables in `tokens.css`.
 */
export const MENU_CLASSES = {
  surface:
    'care-menu z-50 space-y-0.5 rounded-[14px] bg-[var(--menu-bg)] p-1.5 text-[var(--menu-ink)] shadow-[var(--shadow-menu)] [-webkit-font-smoothing:auto] select-none',
  itemBase:
    'flex cursor-pointer items-center justify-between gap-4 rounded-[9px] px-2.5 py-[7px] text-ui outline-none transition-colors duration-100 data-[highlighted]:bg-[var(--menu-item-hover)]',
  itemDefault: 'text-[var(--menu-ink)]',
  itemMuted: 'text-[var(--menu-ink-muted)] data-[highlighted]:text-[var(--menu-ink)]',
  subTriggerOpen: 'data-[state=open]:bg-[var(--menu-item-hover)]',
  icon: 'flex h-4 w-4 shrink-0 items-center justify-center text-[var(--menu-icon)]',
  check: 'h-4 w-4 shrink-0 text-[var(--menu-ink)]',
  label: 'px-2.5 pb-1 pt-1.5 text-caption font-normal text-[var(--text-secondary)]',
  separator: 'mx-2 my-1 h-px bg-[var(--menu-separator)]'
} as const

export function menuItemClass(muted = false, className?: string): string {
  return cn(
    MENU_CLASSES.itemBase,
    muted ? MENU_CLASSES.itemMuted : MENU_CLASSES.itemDefault,
    className
  )
}
