export interface WorkbenchDiffHunkAction {
  id: string
  label: string
  destructive?: boolean
}

export function createWorkbenchDiffHunkActionsBar(
  actions: readonly WorkbenchDiffHunkAction[],
  onAction: (actionId: string) => void,
  { disabled = false, placeholder = false }: { disabled?: boolean; placeholder?: boolean } = {}
): HTMLDivElement {
  const bar = document.createElement('div')
  bar.className = 'cm-diffHunkActions'
  if (placeholder) bar.setAttribute('aria-hidden', 'true')
  for (const action of actions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = action.destructive
      ? 'cm-diffHunkAction cm-diffHunkAction-destructive'
      : 'cm-diffHunkAction'
    button.textContent = action.label
    button.disabled = disabled || placeholder
    if (!placeholder) {
      button.addEventListener('mousedown', (event) => event.preventDefault())
      button.addEventListener('click', (event) => {
        event.preventDefault()
        onAction(action.id)
      })
    }
    bar.append(button)
  }
  return bar
}
