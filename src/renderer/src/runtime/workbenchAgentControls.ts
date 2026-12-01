import {
  agentError,
  type AgentRef,
  type AgentStateItem,
  type WorkbenchAgentActions,
  WorkbenchAgentFailure,
} from '@shared/workbenchAgent'

const ControlSelector =
  'button, summary, a[href], [role="button"], [role="treeitem"], [role="tab"], [role="option"], [role="menuitem"], input:not([type]), input[type="search"], input[type="text"], textarea, .cm-scroller, [data-workbench-agent-scroll]'
const ExposedControls = `[data-workbench-agent-control], [data-workbench-agent-controls] :is(${ControlSelector})`
type ControlInput = ReturnType<(typeof WorkbenchAgentActions)['ui.perform']['input']['parse']>

function visible(element: HTMLElement): boolean {
  const box = element.getBoundingClientRect()
  return (
    box.width > 0 &&
    box.height > 0 &&
    element.checkVisibility() &&
    !element.closest('[aria-hidden="true"], [inert]')
  )
}

function title(element: HTMLElement): string {
  if (element.matches('.cm-scroller'))
    return (
      element
        .closest('[data-workbench-code-path]')
        ?.getAttribute('data-workbench-code-path')
        ?.slice(0, 160) ?? ''
    )
  return (
    element.getAttribute('data-workbench-agent-label') ||
    element.getAttribute('aria-label') ||
    element.getAttribute('title') ||
    element.innerText ||
    element.getAttribute('placeholder') ||
    ''
  )
    .trim()
    .slice(0, 160)
}

function scrollable(element: HTMLElement): boolean {
  return element.matches('.cm-scroller, [data-workbench-agent-scroll]')
}

function available(element: HTMLElement): boolean {
  return (
    !(
      element.matches(':disabled, [aria-disabled="true"]') ||
      element.closest('[data-workbench-agent-private]')
    ) && visible(element)
  )
}

function isTextInput(element: HTMLElement): element is HTMLInputElement | HTMLTextAreaElement {
  return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
}

function role(element: HTMLElement): string {
  return (
    element.getAttribute('role') ??
    (isTextInput(element)
      ? 'textbox'
      : scrollable(element)
        ? 'region'
        : element.hasAttribute('data-tree-path')
          ? 'treeitem'
          : 'button')
  )
}

function verbs(element: HTMLElement): string[] {
  if (isTextInput(element)) return ['focus', 'fill', 'press']
  if (scrollable(element)) return ['scroll']
  return ['click', 'focus', 'press']
}

/** Only controls whose owning surface opts in become addressable. References expire when their state changes. */
export class WorkbenchAgentControls {
  private readonly refs = new WeakMap<HTMLElement, string>()
  private readonly elements = new Map<string, HTMLElement>()

  private revision(element: HTMLElement): string {
    return JSON.stringify([
      title(element),
      role(element),
      available(element),
      element.getAttribute('aria-expanded'),
      element.getAttribute('aria-pressed'),
      element.getAttribute('aria-selected'),
      element.getAttribute('data-active'),
      isTextInput(element) ? element.value : '',
    ]).slice(0, 256)
  }

  public inspect(): AgentStateItem[] {
    const result: AgentStateItem[] = []
    this.elements.clear()
    for (const element of document.querySelectorAll<HTMLElement>(ExposedControls)) {
      if (!visible(element) || element.closest('[data-workbench-agent-private]')) continue
      const label = title(element)
      if (!label && !scrollable(element)) continue
      const id = this.refs.get(element) ?? crypto.randomUUID()
      this.refs.set(element, id)
      this.elements.set(id, element)
      result.push({
        ref: { kind: 'control', id, revision: this.revision(element) },
        label,
        role: role(element),
        visible: true,
        enabled: available(element),
        actions: ['ui.perform'],
        attributes: { verbs: verbs(element) },
      })
    }
    return result
  }

  public perform(target: AgentRef, input: ControlInput): void {
    const element = this.elements.get(target.id)
    if (
      !element?.isConnected ||
      this.revision(element) !== target.revision ||
      !element.matches(ExposedControls) ||
      !available(element)
    )
      throw new WorkbenchAgentFailure(
        agentError('STALE_REFERENCE', 'Refresh the Workbench controls.', 'refresh')
      )
    if (!verbs(element).includes(input.verb))
      throw new WorkbenchAgentFailure(
        agentError('INVALID_ARGUMENT', 'This control does not support the requested input.')
      )
    if (input.verb === 'scroll') {
      element.scrollBy({ top: input.top })
      return
    }
    element.scrollIntoView({ block: 'nearest' })
    element.focus({ preventScroll: true })
    if (input.verb === 'click') {
      element.click()
      if (input.count === 2 && element.isConnected)
        element.dispatchEvent(
          new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2 })
        )
    }
    if (input.verb === 'fill' && isTextInput(element)) {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set?.call(
        element,
        input.value
      )
      element.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          data: input.value,
          inputType: 'insertReplacementText',
        })
      )
    }
    if (input.verb === 'press') {
      const key = input.key === 'Space' ? ' ' : input.key
      const handled = !element.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      )
      if (!handled && !isTextInput(element) && (key === 'Enter' || key === ' ')) element.click()
      element.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }))
    }
  }
}
