import {
  type CSSProperties,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ArrowLeftIcon, CodeIcon, XIcon } from '@phosphor-icons/react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import {
  groupWorkbenchSymbolLocations,
  sameWorkbenchSymbolLocation,
  workbenchSymbolLocationDisplayPath,
  type WorkbenchSymbolLocationsState,
} from '@renderer/models/editor/workbenchSymbolLocations'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'

import { type WorkbenchLanguageServiceLocation } from '@shared/contracts/workbench'

import styles from '../../styles/workbenchPageStyles'
import { useDismissOnWindowInteract } from '../../support/useDismissOnWindowInteract'
import { handleWorkbenchMenuKeyDown } from '../chrome/WorkbenchContextMenu'
import { WorkbenchFileTypeIcon } from '../files/WorkbenchFileTypeIcon'
import { WorkbenchCodeSnippet } from './WorkbenchCodeSnippet'

interface EditorSymbolLocationsPanelProps {
  anchor: { left: number; top: number; bottom: number }
  boundaryRef: RefObject<HTMLElement | null>
  projectRoot: string
  state: WorkbenchSymbolLocationsState
  onClose: () => void
  onNavigate: (location: WorkbenchLanguageServiceLocation) => void
  /** 面板关掉时键盘焦点还在面板里（Esc、关闭按钮）：交还给编辑器，不让它落空。 */
  onFocusEditor?: () => void
}

function locationLabel(projectRoot: string, location: WorkbenchLanguageServiceLocation): string {
  return `${workbenchSymbolLocationDisplayPath(projectRoot, location.path)}:${location.line}:${location.column}`
}

export function EditorSymbolLocationsPanel({
  anchor,
  boundaryRef,
  projectRoot,
  state,
  onClose,
  onNavigate,
  onFocusEditor,
}: EditorSymbolLocationsPanelProps) {
  const { t } = useWorkbenchI18n()
  const popupRef = useRef<HTMLElement>(null)
  const [position, setPosition] = useState<CSSProperties>({
    left: anchor.left,
    top: anchor.bottom + 6,
    visibility: 'hidden',
  })
  const bodyRef = useRef<HTMLDivElement>(null)
  const referenceCount = state.items.filter((item) => item.kind === 'reference').length
  const groups = useMemo(
    () => groupWorkbenchSymbolLocations(state.items, state.origin.path),
    [state.items, state.origin.path]
  )

  // 「查找引用」打开的列表：键盘焦点直接放进去（眼下那一行，没有就第一行），上下键挑、回车跳过去。
  // 要等面板摆好位置显示出来：还藏着的时候接不了焦点。
  const { focusList, returnLocation } = state
  const placed = position.visibility === 'visible'
  useEffect(() => {
    if (!focusList || !placed) return
    const rows = [...(bodyRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    const row = rows.find((item) => item.dataset['active'] === 'true') ?? rows[0]
    row?.focus()
  }, [focusList, placed])

  useLayoutEffect(() => {
    const popup = popupRef.current
    const boundary = boundaryRef.current
    if (!popup || !boundary) return undefined

    const updatePosition = (): void => {
      const margin = 8
      const gap = 6
      const boundaryWidth = boundary.clientWidth
      const boundaryHeight = boundary.clientHeight
      const maxWidth = Math.max(0, boundaryWidth - margin * 2)
      const popupWidth = Math.min(popup.offsetWidth, maxWidth)
      const left = Math.min(
        Math.max(anchor.left, margin),
        Math.max(margin, boundaryWidth - popupWidth - margin)
      )
      const belowSpace = boundaryHeight - anchor.bottom - gap - margin
      const aboveSpace = anchor.top - gap - margin
      const placeAbove = belowSpace < Math.min(popup.offsetHeight, 180) && aboveSpace > belowSpace
      const maxHeight = Math.min(
        Math.max(0, boundaryHeight - margin * 2),
        Math.max(120, placeAbove ? aboveSpace : belowSpace)
      )
      const height = Math.min(popup.offsetHeight, maxHeight)
      const anchorTop = placeAbove ? anchor.top - gap - height : anchor.bottom + gap
      const top = Math.max(margin, Math.min(anchorTop, boundaryHeight - height - margin))

      setPosition((current) => {
        if (
          current.left === left &&
          current.top === top &&
          current.maxWidth === maxWidth &&
          current.maxHeight === maxHeight &&
          current.visibility === 'visible'
        )
          return current
        return { left, top, maxWidth, maxHeight, visibility: 'visible' }
      })
    }

    updatePosition()
    const resizeObserver = new ResizeObserver(updatePosition)
    resizeObserver.observe(popup)
    resizeObserver.observe(boundary)
    window.addEventListener('resize', updatePosition)
    return () => {
      resizeObserver.disconnect()
      window.removeEventListener('resize', updatePosition)
    }
  }, [anchor.bottom, anchor.left, anchor.top, boundaryRef, state])

  const closeFromInside = (): void => {
    const hadFocus = !!popupRef.current?.contains(document.activeElement)
    onClose()
    if (hadFocus) onFocusEditor?.()
  }
  useDismissOnWindowInteract({
    enabled: true,
    scroll: false,
    onDismiss: closeFromInside,
    ignoreMouseDown: (event) =>
      event.target instanceof Node && !!popupRef.current?.contains(event.target),
  })

  return (
    <section
      ref={popupRef}
      className={styles.editorSymbolLocationsPanel}
      style={position}
      aria-label={t('workbench.symbolLocationsTitle')}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className={styles.editorSymbolLocationsHeader}>
        <div className={styles.editorSymbolLocationsTitle}>
          <CodeIcon size={14} />
          <strong>{state.symbol}</strong>
          {referenceCount > 0 && (
            <span>{t('workbench.symbolLocationsCount', { count: referenceCount })}</span>
          )}
          {state.truncated && <span>{t('workbench.symbolLocationsTruncated')}</span>}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={styles.editorSymbolLocationsClose}
          aria-label={t('workbench.symbolLocationsClose')}
          title={t('workbench.symbolLocationsClose')}
          onClick={closeFromInside}
        >
          <XIcon size={14} />
        </Button>
      </header>

      {returnLocation && (
        <Button
          type="button"
          variant="ghost"
          size="block"
          className={styles.editorSymbolLocationsReturn}
          title={locationLabel(projectRoot, returnLocation)}
          onClick={() => onNavigate(returnLocation)}
        >
          <ArrowLeftIcon size={14} />
          <span>{t('workbench.symbolLocationsReturn')}</span>
          <strong>{locationLabel(projectRoot, returnLocation)}</strong>
        </Button>
      )}

      {/* 列表里的方向键、Home / End 与工作台的菜单同一套。 */}
      <div
        ref={bodyRef}
        className={`${styles.quickOpenList} ${styles.editorSymbolLocationsBody}`}
        role="menu"
        aria-label={t('workbench.symbolLocationsTitle')}
        onKeyDown={handleWorkbenchMenuKeyDown}
      >
        {groups.length > 0 ? (
          groups.map((group) => {
            const displayPath = workbenchSymbolLocationDisplayPath(projectRoot, group.path)
            const tail = displayPath.lastIndexOf('/')
            const fileName = displayPath.slice(tail + 1)
            const folder = tail < 0 ? '' : displayPath.slice(0, tail)
            return (
              <section
                key={group.path}
                role="group"
                aria-label={displayPath}
                className={styles.quickOpenSection}
              >
                <header
                  className={`${styles.quickOpenSectionTitle} ${styles.editorSymbolLocationGroup}`}
                  title={displayPath}
                >
                  <WorkbenchFileTypeIcon fileName={fileName} size={14} />
                  <span className={styles.quickOpenItemName}>{fileName}</span>
                  {folder && <span className={styles.quickOpenItemPath}>{folder}</span>}
                </header>
                {group.items.map((item) => {
                  const active = sameWorkbenchSymbolLocation(state.activeLocation, item.location)
                  return (
                    <Button
                      key={item.id}
                      type="button"
                      variant="ghost"
                      size="block"
                      role="menuitem"
                      className={`${styles.quickOpenItem} ${styles.editorSymbolLocationRow}`}
                      data-active={active ? 'true' : undefined}
                      aria-current={active || undefined}
                      title={locationLabel(projectRoot, item.location)}
                      onClick={() => onNavigate(item.location)}
                    >
                      <WorkbenchCodeSnippet
                        className={styles.editorSymbolLocationPreview}
                        path={item.location.path}
                        text={item.location.preview ?? state.symbol}
                      />
                      {item.kind === 'definition' && (
                        <span className={styles.editorSymbolLocationKind}>
                          {t('workbench.symbolLocationsDefinition')}
                        </span>
                      )}
                      <span className={styles.editorSymbolLocationPosition}>
                        {item.location.line}:{item.location.column}
                      </span>
                    </Button>
                  )
                })}
              </section>
            )
          })
        ) : (
          <div className={styles.editorSymbolLocationsEmpty}>
            {t('workbench.symbolLocationsEmpty')}
          </div>
        )}
      </div>
    </section>
  )
}
