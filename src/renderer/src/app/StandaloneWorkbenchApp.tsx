import { type ReactElement, Suspense, useEffect, useRef, useState } from 'react'
import { FolderOpenIcon } from '@phosphor-icons/react'
import { WorkbenchProductRuntimeProvider } from '@renderer/composition/WorkbenchProductRuntimeProvider'
import { WorkbenchLocalizationProvider } from '@renderer/i18n/WorkbenchLocalizationProvider'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import { Title } from '@velaros-ai/ui/primitives/display/Title'
import { Stack } from '@velaros-ai/ui/primitives/layout/Stack'

import { WorkbenchProductAnalyticsNoticeDialog } from '../components/settings/WorkbenchProductAnalyticsNoticeDialog'
import { useProjectHubState } from '../hooks/useProjectHubState'
import { standaloneWorkbenchProductRuntimeValue } from '../host/standaloneWorkbenchProductRuntime'
import { useStandaloneWorkbenchLocalization } from '../i18n/useStandaloneWorkbenchLocalization'
import { WorkbenchMessageHost } from '../runtime/workbenchMessageHost'
import { lazyWithPreload, preloadWhenIdle } from '../support/lazyWithPreload'
import { NewProjectDialog } from '../welcome/NewProjectDialog'
import { WorkbenchWelcomePage } from '../welcome/WorkbenchWelcomePage'

import { WorkbenchProjectLoading } from './WorkbenchProjectLoading'

import '../styles/projectDrop.css'

const LazyWorkbenchWorkspaceShell = lazyWithPreload(async () => {
  const module = await import('./WorkbenchWorkspaceShell')
  return module.WorkbenchWorkspaceShell
})

/**
 * 独立 Workbench 应用的产品壳：起手页 ↔ 工作台按项目状态切换。
 *
 * 无项目 = 起手页（新建 / 打开 / 最近项目）；打开项目 = 完整工作台。
 * 项目状态唯一权威在 main 侧项目枢纽，这里只投影。两层 Provider：本地化（应用自持语言包）与产品运行时；
 * 聊天装配随工作台一起按需加载（见 WorkbenchWorkspaceShell），起手页不带它。
 */
export function StandaloneWorkbenchApp(): ReactElement {
  const projectHub = useProjectHubState()
  const [newProjectDialogOpen, setNewProjectDialogOpen] = useState(false)
  const [externalProjectDropActive, setExternalProjectDropActive] = useState(false)
  const externalDragDepthRef = useRef(0)
  const localization = useStandaloneWorkbenchLocalization()
  const projectName =
    projectHub.kind === 'ready' ? projectHub.state.currentProject?.name : undefined
  const isWelcomeReady = projectHub.kind === 'ready' && !projectHub.state.currentProject

  useEffect(() => {
    document.title = projectName || 'VelarOS Workbench'
  }, [projectName])

  useEffect(() => {
    if (isWelcomeReady) return preloadWhenIdle([LazyWorkbenchWorkspaceShell])
    return undefined
  }, [isWelcomeReady])

  useEffect(
    () =>
      window.velarosWorkbenchProjectHub.onMenuCommand((command) => {
        if (command === 'new-project') setNewProjectDialogOpen(true)
      }),
    []
  )

  // 应用菜单等 main 侧的文字跟着界面语言走。
  useEffect(() => {
    window.velarosWorkbenchProjectHub.setLocale(localization.locale)
  }, [localization.locale])

  useEffect(() => {
    function hasExternalPaths(event: DragEvent): boolean {
      return Array.from(event.dataTransfer?.types ?? []).includes('Files')
    }

    function getDroppedFiles(event: DragEvent): File[] {
      const items = Array.from(event.dataTransfer?.items ?? [])
      const itemFiles = items.flatMap((item) => {
        const file = item.kind === 'file' ? item.getAsFile() : null
        return file ? [file] : []
      })
      return itemFiles.length > 0 ? itemFiles : Array.from(event.dataTransfer?.files ?? [])
    }

    function targetsComposer(event: DragEvent): boolean {
      return event.target instanceof Element && !!event.target.closest('[data-chat-input-root]')
    }

    function resetExternalDrop(): void {
      externalDragDepthRef.current = 0
      setExternalProjectDropActive(false)
    }

    function handleDragEnter(event: DragEvent): void {
      if (!hasExternalPaths(event)) return
      if (targetsComposer(event)) {
        resetExternalDrop()
        return
      }
      event.preventDefault()
      externalDragDepthRef.current += 1
      setExternalProjectDropActive(true)
    }

    function handleDragOver(event: DragEvent): void {
      if (externalDragDepthRef.current === 0) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    }

    function handleDragLeave(event: DragEvent): void {
      if (externalDragDepthRef.current === 0) return
      event.preventDefault()
      externalDragDepthRef.current = Math.max(0, externalDragDepthRef.current - 1)
      if (externalDragDepthRef.current === 0) setExternalProjectDropActive(false)
    }

    function handleDrop(event: DragEvent): void {
      if (targetsComposer(event)) {
        resetExternalDrop()
        return
      }
      const files = getDroppedFiles(event)
      if (files.length === 0 && externalDragDepthRef.current === 0) return
      event.preventDefault()
      event.stopPropagation()
      resetExternalDrop()

      const paths = files
        .map((file) => {
          try {
            return window.velarosWorkbenchProjectHub.getPathForFile(file)
          } catch {
            return ''
          }
        })
        .filter((path) => path.length > 0)
      if (paths.length > 0) {
        void window.velarosWorkbenchProjectHub.openDroppedPaths(paths)
      }
    }

    window.addEventListener('dragenter', handleDragEnter)
    window.addEventListener('dragover', handleDragOver)
    window.addEventListener('dragleave', handleDragLeave)
    window.addEventListener('drop', handleDrop, true)
    return () => {
      window.removeEventListener('dragenter', handleDragEnter)
      window.removeEventListener('dragover', handleDragOver)
      window.removeEventListener('dragleave', handleDragLeave)
      window.removeEventListener('drop', handleDrop, true)
    }
  }, [])

  return (
    <WorkbenchLocalizationProvider value={localization}>
      <WorkbenchProductRuntimeProvider value={standaloneWorkbenchProductRuntimeValue}>
        <div className="workbench-external-project-drop-root">
          {projectHub.kind === 'ready' ? (
            projectHub.state.currentProject ? (
              <Suspense
                fallback={
                  <WorkbenchProjectLoading projectName={projectHub.state.currentProject.name} />
                }
              >
                <LazyWorkbenchWorkspaceShell
                  project={projectHub.state.currentProject}
                  projectHubState={projectHub.state}
                />
              </Suspense>
            ) : (
              <WorkbenchWelcomePage
                state={projectHub.state}
                onNewProject={() => setNewProjectDialogOpen(true)}
              />
            )
          ) : projectHub.kind === 'loading' ? (
            <WorkbenchProjectLoading />
          ) : (
            <main className="workbench-welcome" role="alert">
              <Stack gap="sm">
                <Title level={5}>{localization.t('welcome.projectStateLoadFailed')}</Title>
                <Text tone="secondary">{projectHub.message}</Text>
                <Button size="sm" variant="outline" onClick={projectHub.retry}>
                  {localization.t('welcome.retryProjectState')}
                </Button>
              </Stack>
            </main>
          )}
          {projectHub.kind === 'ready' && (
            <NewProjectDialog open={newProjectDialogOpen} onOpenChange={setNewProjectDialogOpen} />
          )}
          <WorkbenchMessageHost />
          {projectHub.kind === 'ready' && <WorkbenchProductAnalyticsNoticeDialog />}
          {externalProjectDropActive && (
            <div className="workbench-external-project-drop-overlay" role="status">
              <div className="workbench-external-project-drop-card">
                <FolderOpenIcon size={30} weight="duotone" />
                <span>{localization.t('workbench.dropProjectFolder')}</span>
                <small>{localization.t('workbench.dropProjectFolderHint')}</small>
              </div>
            </div>
          )}
        </div>
      </WorkbenchProductRuntimeProvider>
    </WorkbenchLocalizationProvider>
  )
}
