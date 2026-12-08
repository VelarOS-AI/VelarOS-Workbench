import { useEffect, useRef, useState } from 'react'

import {
  type AgentControlState,
  agentError,
  type AgentRendererReceipt,
  type AgentRendererRequest,
  WorkbenchAgentFailure,
  workbenchAgentActionInScope,
  workbenchAgentSectionInScope,
} from '@shared/workbenchAgent'

import { useMemoizedFn } from '../support/genericHooks'

export function workbenchAgentPaint(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const cancel = (): void => {
      cancelAnimationFrame(frame)
      reject(signal.reason)
    }
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        signal.removeEventListener('abort', cancel)
        resolve()
      })
    })
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export function useWorkbenchAgentBridge(
  projectRoot: string | undefined,
  handle: (request: AgentRendererRequest, signal: AbortSignal) => Promise<AgentRendererReceipt>,
  settings = false,
  onControlEnd?: (leaseId: string) => void
) {
  const [control, setControl] = useState<AgentControlState | null>(null)
  const active = useRef<string | null>(null)
  const requests = useRef(new Map<string, AbortController>())
  const execute = useMemoizedFn(handle)
  const controlEnd = useMemoizedFn((leaseId: string) => onControlEnd?.(leaseId))

  useEffect(() => {
    const bridge = window.velarosWorkbenchAgent
    if (!bridge || !projectRoot) return
    const pending = requests.current
    const offControl = bridge.onControl((state) => {
      if (state.kind !== 'active') {
        if (active.current === state.leaseId) active.current = null
        controlEnd(state.leaseId)
      }
      if (settings) return
      setControl((current) => (current?.leaseId === state.leaseId ? state : current))
    })
    const offWorkspaceReleased = bridge.onWorkspaceReleased(controlEnd)
    const offCancel = bridge.onCancel((token) => pending.get(token)?.abort())
    const offRequest = bridge.onRequest((request) => {
      if (
        request.projectRoot !== projectRoot ||
        (settings ? request.kind !== 'settings' : request.kind === 'settings')
      )
        return
      const owner = new AbortController()
      const { signal } = owner
      pending.set(request.token, owner)
      const run = async (): Promise<AgentRendererReceipt> => {
        if (request.kind === 'show') {
          active.current = request.leaseId
          setControl({ kind: 'active', leaseId: request.leaseId, clientName: request.clientName })
          await workbenchAgentPaint(signal)
          return { value: null, effects: [] }
        }
        if (request.background) {
          const allowed =
            request.kind === 'inspect'
              ? request.sections.every((section) =>
                  workbenchAgentSectionInScope(section, 'workspace')
                )
              : request.kind === 'invoke' &&
                request.view?.show === false &&
                workbenchAgentActionInScope(request.action, 'workspace')
          if (!allowed)
            throw new WorkbenchAgentFailure(agentError('FORBIDDEN', 'Invalid workspace action.'))
        } else if (!settings && active.current !== request.leaseId)
          throw new WorkbenchAgentFailure(
            agentError('PAUSED', 'Workbench control has ended.', 'user_action')
          )
        return execute(request, signal)
      }
      void run()
        .then(
          (value) => bridge.reply(request.token, { ok: true, value }),
          (error: unknown) =>
            bridge.reply(request.token, {
              ok: false,
              error:
                error instanceof WorkbenchAgentFailure
                  ? { ...error.error, details: { ...error.error.details, outcome: error.outcome } }
                  : signal.aborted
                    ? agentError('CANCELLED', 'Workbench action cancelled.')
                    : agentError('INTERNAL', 'Workbench could not execute this action.'),
            })
        )
        .finally(() => pending.delete(request.token))
    })
    return () => {
      offWorkspaceReleased()
      offControl()
      offCancel()
      offRequest()
      for (const controller of pending.values()) controller.abort()
      pending.clear()
      active.current = null
    }
  }, [projectRoot, settings, execute, controlEnd])

  return { control }
}
