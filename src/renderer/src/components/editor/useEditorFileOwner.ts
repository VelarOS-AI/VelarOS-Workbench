import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react'
import { EditorView } from '@codemirror/view'
import { workbenchEditorFileStateKey } from '@renderer/models/editor/workbenchEditorFileStates'
import { useLatest } from '../../support/genericHooks'

export interface WorkbenchEditorFileOwner {
  token: object
  view: EditorView
  key: Nullable<string>
  projectRoot: string
  path: Nullable<string>
}

/** 每次挂载生成新的文件身份。路径切走再切回原文件，也不能让过期的异步结果生效。 */
export function useEditorFileOwner(
  projectRoot: string,
  path: Nullable<string>,
  viewRef: RefObject<Nullable<EditorView>>,
  activeFileKeyRef: RefObject<Nullable<string>>,
  onInvalidate: () => void
) {
  const pathRef = useLatest(path)
  const projectRootRef = useLatest(projectRoot)
  const fileOwnerTokenRef = useRef<Nullable<object>>(null)
  // 提交换文件或卸载时同步撤销旧owner；复用view、切回同路径和StrictMode都不能复活旧动作。
  useLayoutEffect(() => {
    const token = {}
    fileOwnerTokenRef.current = token
    return () => {
      if (fileOwnerTokenRef.current !== token) return
      fileOwnerTokenRef.current = null
      onInvalidate()
    }
  }, [onInvalidate, path, projectRoot])

  const captureFileOwner = (view: EditorView): Nullable<WorkbenchEditorFileOwner> => {
    const token = fileOwnerTokenRef.current
    const currentPath = pathRef.current
    const currentRoot = projectRootRef.current
    const key = currentPath ? workbenchEditorFileStateKey(currentRoot, currentPath) : null
    if (!token || viewRef.current !== view || activeFileKeyRef.current !== key) return null
    return { token, view, key, projectRoot: currentRoot, path: currentPath }
  }

  const isCurrentFileOwner = useCallback(
    (owner: WorkbenchEditorFileOwner): boolean =>
      fileOwnerTokenRef.current === owner.token &&
      viewRef.current === owner.view &&
      activeFileKeyRef.current === owner.key &&
      projectRootRef.current === owner.projectRoot &&
      pathRef.current === owner.path,
    [activeFileKeyRef, pathRef, projectRootRef, viewRef]
  )

  return { captureFileOwner, isCurrentFileOwner }
}
