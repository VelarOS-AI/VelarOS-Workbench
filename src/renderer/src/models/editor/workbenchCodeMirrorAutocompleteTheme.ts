import { EditorView } from '@codemirror/view'

import { isWorkbenchDarkTheme, type WorkbenchThemeId } from '../workbenchPreferences'

export function getWorkbenchCodeMirrorAutocompleteTheme(theme: WorkbenchThemeId) {
  const dark = isWorkbenchDarkTheme(theme)
  return EditorView.darkTheme.of(dark)
}
