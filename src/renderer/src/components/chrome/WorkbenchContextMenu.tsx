import {
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { CaretRightIcon } from '@phosphor-icons/react'

import { isEmpty } from '@velaros-ai/velaros/core'

import styles from '../../styles/workbenchPageStyles'
import { useBlockWheelScroll } from '../../support/useBlockWheelScroll'
import { useDismissOnWindowInteract } from '../../support/useDismissOnWindowInteract'

interface WorkbenchContextMenuEntry {
  id: string
  label: string
  icon: ReactNode
  disabled?: boolean
  separatorBefore?: boolean
  /** 右侧淡色的快捷键提示（如 ⌘C）。 */
  shortcut?: string
}

export type WorkbenchContextMenuAction = WorkbenchContextMenuEntry & {
  onSelect: () => void | Promise<void>
  submenu?: never
}

export type WorkbenchContextMenuItem =
  | WorkbenchContextMenuAction
  | (WorkbenchContextMenuEntry & {
      submenu: readonly WorkbenchContextMenuAction[]
      onSelect?: never
    })

interface WorkbenchContextMenuProps {
  x: number
  y: number
  items: readonly WorkbenchContextMenuItem[]
  onDismiss: () => void
  ariaLabel?: string
  compact?: boolean
  fitContent?: boolean
}

const ViewportPadding = 8

function enabledMenuButtons(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
}

/**
 * 菜单里的方向键：↑ ↓ 在能点的项之间走（到头绕回），Home / End 到第一项、最后一项。按键不再往外传，
 * 免得菜单开着时触发编辑器或全局的快捷键；Esc 除外，它要传到窗口上把菜单关掉。工作台里自己画的菜单
 * （右键菜单、标签栏的菜单）共用。
 */
export function handleWorkbenchMenuKeyDown(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'Escape') event.stopPropagation()
  const buttons = enabledMenuButtons(event.currentTarget)
  if (isEmpty(buttons)) return

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const direction = event.key === 'ArrowDown' ? 1 : -1
    const currentIndex = buttons.findIndex((button) => button === document.activeElement)
    const nextIndex =
      currentIndex < 0 ? 0 : (currentIndex + direction + buttons.length) % buttons.length
    buttons[nextIndex]?.focus()
  } else if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault()
    const target = event.key === 'Home' ? buttons[0] : buttons.at(-1)
    target?.focus()
  }
}

/** 菜单打开时把焦点放到第一个能点的项上，方向键和回车马上能用。 */
export function focusFirstWorkbenchMenuItem(menu: Nullable<HTMLElement>): void {
  if (menu) enabledMenuButtons(menu)[0]?.focus()
}

export function WorkbenchContextMenu({
  x,
  y,
  items,
  onDismiss,
  ariaLabel,
  compact = false,
  fitContent = false,
}: WorkbenchContextMenuProps): ReactElement {
  const menuRef = useRef<HTMLDivElement>(null)
  const submenuRef = useRef<HTMLDivElement>(null)
  const submenuId = useId()
  const [position, setPosition] = useState({ x, y })
  const [submenuTrigger, setSubmenuTrigger] = useState<HTMLButtonElement | null>(null)
  const activeSubmenu = items.find((item) => item.id === submenuTrigger?.dataset.menuItem)
  const focusSubmenuOnOpen = useRef(false)

  useDismissOnWindowInteract({
    enabled: true,
    onDismiss,
    escapeKey: !submenuTrigger,
    ignoreMouseDown: (event) =>
      event.target instanceof Node &&
      !!(menuRef.current?.contains(event.target) || submenuRef.current?.contains(event.target)),
  })
  useBlockWheelScroll(menuRef, true)
  useBlockWheelScroll(submenuRef, !!activeSubmenu?.submenu)

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return

    const rect = menu.getBoundingClientRect()
    setPosition({
      x: Math.max(ViewportPadding, Math.min(x, window.innerWidth - rect.width - ViewportPadding)),
      y: Math.max(ViewportPadding, Math.min(y, window.innerHeight - rect.height - ViewportPadding)),
    })
    focusFirstWorkbenchMenuItem(menu)
  }, [x, y, items])

  useLayoutEffect(() => {
    const submenu = submenuRef.current
    if (!submenu || !submenuTrigger) return
    const placeSubmenu = (): void => {
      const anchor = submenuTrigger.getBoundingClientRect()
      const { width, height } = submenu.getBoundingClientRect()
      const maxX = window.innerWidth - width - ViewportPadding
      const maxY = window.innerHeight - height - ViewportPadding
      const left = anchor.right <= maxX ? anchor.right : anchor.left - width
      submenu.style.left = `${Math.max(ViewportPadding, Math.min(left, maxX))}px`
      submenu.style.top = `${Math.max(ViewportPadding, Math.min(anchor.top, maxY))}px`
    }
    placeSubmenu()
    if (focusSubmenuOnOpen.current) focusFirstWorkbenchMenuItem(submenu)
    focusSubmenuOnOpen.current = false
    window.addEventListener('resize', placeSubmenu)
    return () => window.removeEventListener('resize', placeSubmenu)
  }, [position, submenuTrigger])

  function openSubmenu(trigger: HTMLButtonElement, focus: boolean): void {
    if (trigger === submenuTrigger) {
      if (focus) focusFirstWorkbenchMenuItem(submenuRef.current)
      return
    }
    focusSubmenuOnOpen.current = focus
    setSubmenuTrigger(trigger)
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (submenuTrigger && (event.key === 'Escape' || event.key === 'ArrowLeft')) {
      event.preventDefault()
      event.stopPropagation()
      setSubmenuTrigger(null)
      submenuTrigger.focus()
      return
    }
    handleWorkbenchMenuKeyDown(event)
  }

  function renderItems(menuItems: readonly WorkbenchContextMenuItem[], isSubmenu = false) {
    return menuItems.map((item) => (
      <div key={item.id} className={styles.workbenchContextMenuItemShell}>
        {!!item.separatorBefore && <span className={styles.workbenchContextMenuSeparator} />}
        <button
          type="button"
          role="menuitem"
          className={styles.workbenchContextMenuItem}
          disabled={item.disabled}
          data-menu-item={item.id}
          aria-haspopup={item.submenu ? 'menu' : undefined}
          aria-expanded={item.submenu ? item === activeSubmenu : undefined}
          aria-controls={item.submenu && item === activeSubmenu ? submenuId : undefined}
          onMouseEnter={(event) => {
            if (isSubmenu) return
            if (item.submenu && !item.disabled) openSubmenu(event.currentTarget, false)
            else setSubmenuTrigger(null)
          }}
          onFocus={() => {
            if (!isSubmenu && item !== activeSubmenu) setSubmenuTrigger(null)
          }}
          onKeyDown={(event) => {
            if (!item.submenu || event.key !== 'ArrowRight') return
            event.preventDefault()
            event.stopPropagation()
            openSubmenu(event.currentTarget, true)
          }}
          onClick={(event) => {
            if (item.submenu) {
              openSubmenu(event.currentTarget, true)
              return
            }
            onDismiss()
            void item.onSelect()
          }}
        >
          <span className={styles.workbenchContextMenuIcon} aria-hidden>
            {item.icon}
          </span>
          <span className={styles.workbenchContextMenuLabel}>{item.label}</span>
          {!!item.shortcut && (
            <span className={styles.workbenchContextMenuShortcut}>{item.shortcut}</span>
          )}
          {item.submenu && (
            <span className={styles.workbenchContextMenuIcon} aria-hidden>
              <CaretRightIcon size={12} />
            </span>
          )}
        </button>
      </div>
    ))
  }

  return (
    <>
      <div
        ref={menuRef}
        role="menu"
        aria-label={ariaLabel}
        className={styles.workbenchContextMenu}
        data-compact={compact ? 'true' : undefined}
        data-fit-content={fitContent || undefined}
        style={{ left: position.x, top: position.y }}
        onKeyDown={handleMenuKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {renderItems(items)}
      </div>
      {activeSubmenu?.submenu && (
        <div
          ref={submenuRef}
          id={submenuId}
          role="menu"
          aria-label={activeSubmenu.label}
          className={styles.workbenchContextMenu}
          data-compact={compact ? 'true' : undefined}
          data-fit-content="true"
          onKeyDown={handleMenuKeyDown}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {renderItems(activeSubmenu.submenu, true)}
        </div>
      )}
    </>
  )
}
