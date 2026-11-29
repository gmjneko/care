import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { Check, ChevronRight } from 'lucide-react'
import { cn } from './cn'
import { MENU_CLASSES, menuItemClass } from './menu-styles'

export function MenuContent({
  className,
  sideOffset = 6,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenu.Content>): React.JSX.Element {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={sideOffset}
        className={cn(MENU_CLASSES.surface, 'min-w-[180px]', className)}
        {...props}
      />
    </DropdownMenu.Portal>
  )
}

interface MenuItemProps {
  icon?: ReactNode
  label: ReactNode
  description?: ReactNode
  selected?: boolean
  muted?: boolean
  onSelect?: () => void
  className?: string
}

export function MenuItem({
  icon,
  label,
  description,
  selected = false,
  muted = false,
  onSelect,
  className
}: MenuItemProps): React.JSX.Element {
  return (
    <DropdownMenu.Item onSelect={onSelect} className={menuItemClass(muted, className)}>
      <span className="flex min-w-0 items-center gap-2.5">
        {icon && <span className={MENU_CLASSES.icon}>{icon}</span>}
        <span className="min-w-0">
          <span className="block truncate font-normal leading-snug">{label}</span>
          {description && (
            <span className="mt-0.5 block truncate text-caption text-[var(--text-secondary)]">
              {description}
            </span>
          )}
        </span>
      </span>

      {selected && <Check className={MENU_CLASSES.check} strokeWidth={1.85} />}
    </DropdownMenu.Item>
  )
}

export function MenuLabel({
  children,
  className
}: {
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <DropdownMenu.Label className={cn(MENU_CLASSES.label, className)}>
      {children}
    </DropdownMenu.Label>
  )
}

export const MenuSub = DropdownMenu.Sub

interface MenuSubTriggerProps {
  icon?: ReactNode
  label: ReactNode
  description?: ReactNode
  selected?: boolean
  className?: string
}

export function MenuSubTrigger({
  icon,
  label,
  description,
  selected = false,
  className
}: MenuSubTriggerProps): React.JSX.Element {
  return (
    <DropdownMenu.SubTrigger
      className={cn(
        MENU_CLASSES.itemBase,
        MENU_CLASSES.itemDefault,
        MENU_CLASSES.subTriggerOpen,
        className
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        {icon && <span className={MENU_CLASSES.icon}>{icon}</span>}
        <span className="min-w-0">
          <span className="block truncate font-normal leading-snug">{label}</span>
          {description && (
            <span className="mt-0.5 block truncate text-caption text-[var(--text-secondary)]">
              {description}
            </span>
          )}
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-1.5">
        {selected && <Check className={MENU_CLASSES.check} strokeWidth={1.85} />}
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
      </span>
    </DropdownMenu.SubTrigger>
  )
}

export function MenuSubContent({
  className,
  sideOffset = 6,
  alignOffset = -6,
  collisionPadding = 8,
  ...props
}: ComponentPropsWithoutRef<typeof DropdownMenu.SubContent>): React.JSX.Element {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.SubContent
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
        className={cn(MENU_CLASSES.surface, 'min-w-[148px]', className)}
        {...props}
      />
    </DropdownMenu.Portal>
  )
}

export function MenuSeparator({ className }: { className?: string }): React.JSX.Element {
  return <DropdownMenu.Separator className={cn(MENU_CLASSES.separator, className)} />
}
