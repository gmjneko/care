import { useCallback, useLayoutEffect, useRef, type ReactNode, type Ref } from 'react'
import { cn } from './cn'

interface ScrollAreaProps {
  ref?: Ref<HTMLDivElement>
  className?: string
  contentClassName?: string
  children: ReactNode
}

/**
 * Vertical scroll container with native macOS-like rubber-band bounce even when content fits
 * within the viewport, paired with automatic scrollbar suppression via `data-no-overflow`
 * and global horizontal-overscroll lock from `tokens.css`.
 */
export function ScrollArea({
  ref,
  className,
  contentClassName,
  children
}: ScrollAreaProps): React.JSX.Element {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)

  const assignScrollerRef = useCallback(
    (node: HTMLDivElement | null) => {
      scrollerRef.current = node
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref) {
        ref.current = node
      }
    },
    [ref]
  )

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const content = contentRef.current
    if (!scroller || !content) return

    const syncOverflowAttr = (): void => {
      const style = window.getComputedStyle(scroller)
      const padY = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom)
      if (content.offsetHeight + padY > scroller.clientHeight) {
        delete scroller.dataset.noOverflow
      } else {
        scroller.dataset.noOverflow = 'true'
      }
    }

    syncOverflowAttr()
    const observer = new ResizeObserver(syncOverflowAttr)
    observer.observe(scroller)
    observer.observe(content)
    return () => observer.disconnect()
  }, [])

  return (
    <div ref={assignScrollerRef} className={cn('overflow-y-auto', className)}>
      <div className="min-h-[calc(100%+1px)]">
        <div ref={contentRef} className={contentClassName}>
          {children}
        </div>
      </div>
    </div>
  )
}
