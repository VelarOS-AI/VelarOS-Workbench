import {
  type ReactElement,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'

import type { AgentControlState } from '@shared/workbenchAgent'

import styles from '../../styles/workbenchPageStyles'

type BannerPosition = { x: number; y: number }

function clampBannerPosition(position: BannerPosition, bounds: DOMRect): BannerPosition {
  const margin = 8
  return {
    x: Math.max(margin, Math.min(position.x, window.innerWidth - bounds.width - margin)),
    y: Math.max(margin, Math.min(position.y, window.innerHeight - bounds.height - margin)),
  }
}

function WorkbenchAgentBanner({ clientName }: { clientName: string }): ReactElement {
  const [position, setPosition] = useState<BannerPosition | null>(null)
  const banner = useRef<HTMLSpanElement>(null)
  const drag = useRef<{ pointer: number; x: number; y: number } | null>(null)
  useEffect(() => {
    const onResize = (): void => {
      const bounds = banner.current?.getBoundingClientRect()
      if (bounds) setPosition((current) => current && clampBannerPosition(current, bounds))
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  return (
    <span
      ref={banner}
      className={styles.agentControlBanner}
      title={clientName}
      data-workbench-agent-banner
      style={position ? { position: 'fixed', left: position.x, top: position.y } : undefined}
      onPointerDown={(event) => {
        event.stopPropagation()
        if (event.button !== 0 || drag.current) return
        event.preventDefault()
        const bounds = event.currentTarget.getBoundingClientRect()
        drag.current = {
          pointer: event.pointerId,
          x: event.clientX - bounds.left,
          y: event.clientY - bounds.top,
        }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={(event) => {
        if (drag.current?.pointer !== event.pointerId) return
        event.stopPropagation()
        setPosition(
          clampBannerPosition(
            { x: event.clientX - drag.current.x, y: event.clientY - drag.current.y },
            event.currentTarget.getBoundingClientRect()
          )
        )
      }}
      onLostPointerCapture={() => {
        drag.current = null
      }}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      VelarOS is using your Workbench · 按Esc退出
    </span>
  )
}

export function WorkbenchAgentOverlay({
  control,
  locale,
  editorPaneRef,
}: {
  control: AgentControlState | null
  locale: string
  editorPaneRef: RefObject<HTMLElement | null>
}): ReactElement {
  const chinese = locale === 'zh-CN'
  const [anchor, setAnchor] = useState<{ left: number; top: number; width: number }>()
  const statusVisible =
    control?.kind === 'active' || (control?.kind === 'paused' && !control.resumeInChat)
  useLayoutEffect(() => {
    const pane = editorPaneRef.current
    if (!statusVisible || !pane) return undefined
    const measure = (): void => {
      const { left, top, width } = pane.getBoundingClientRect()
      setAnchor({ left, top, width })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    window.addEventListener('resize', measure)
    measure()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [editorPaneRef, statusVisible])
  return (
    <>
      {control?.kind === 'active' && (
        <div className={styles.agentControlEdge} data-workbench-agent-edge aria-hidden="true" />
      )}
      <div
        className={styles.agentControlStatus}
        style={anchor ? { ...anchor, right: 'auto' } : undefined}
        role="status"
        aria-live="polite"
        data-workbench-agent-private
      >
        {control?.kind === 'active' && (
          <WorkbenchAgentBanner key={control.leaseId} clientName={control.clientName} />
        )}
        {control?.kind === 'paused' && !control.resumeInChat && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => window.velarosWorkbenchAgent.resume(control.leaseId)}
          >
            {chinese ? '允许 Agent 继续操作' : 'Allow Agent to resume'}
          </Button>
        )}
      </div>
    </>
  )
}
