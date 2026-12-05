import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import type { ReactElement } from 'react'

import { WorkbenchLoadingStatus } from '../components/chrome/WorkbenchLoadingStatus'
import { useWorkbenchLayoutController } from '../hooks/useWorkbenchLayoutController'
import { useWorkbenchPreferences } from '../hooks/useWorkbenchPreferences'
import { useWorkbenchWindowFullScreen } from '../hooks/useWorkbenchWindowFullScreen'
import styles from '../styles/workbenchPageStyles'

import '../styles/projectLoading.css'

/** Keep the project transition visible while its code and registration load. */
export function WorkbenchProjectLoading({ projectName }: { projectName?: string }): ReactElement {
  const { preferences, style } = useWorkbenchPreferences()
  const layout = useWorkbenchLayoutController()
  const fullScreen = useWorkbenchWindowFullScreen()
  const { t } = useWorkbenchI18n()
  const macTitleInset =
    /^Mac/i.test(navigator.platform) || /\bMac OS X\b/i.test(navigator.userAgent)
  const hostPlatform = macTitleInset
    ? 'macos'
    : /\bWindows\b/i.test(navigator.userAgent)
      ? 'windows'
      : 'linux'

  return (
    <main
      className={`${styles.workbenchShell} workbench-project-loading`}
      aria-busy="true"
      data-standalone="true"
      data-workbench-titlebar="workspace"
      data-mac-title-inset={macTitleInset && !fullScreen}
      data-host-platform={hostPlatform}
      data-right-tool-open="false"
      data-workbench-theme={preferences.theme}
      data-workbench-density={preferences.density}
      data-workbench-viewport={layout.viewportProfile}
      style={{ ...layout.style, ...style }}
    >
      <div className={styles.ideBody} data-right-tool-open="false" aria-hidden="true">
        <div className={styles.leftToolPane}>
          <div className={styles.leftToolRailColumn}>
            <div className={styles.leftToolRailTop}>
              <span className="workbench-project-loading__tool" />
              <span className="workbench-project-loading__tool" />
              <span className="workbench-project-loading__tool" />
            </div>
            <div className={styles.leftToolRailBottom}>
              <span className="workbench-project-loading__tool" />
              <span className="workbench-project-loading__tool" />
              <span className="workbench-project-loading__tool" />
            </div>
          </div>
        </div>
        <div
          className={`${styles.workbenchShell} ${styles.embeddedKernelRoot}`}
          data-file-panel-inline="true"
          data-file-panel-open="true"
          data-project-toolbar="true"
        >
          <div className={`${styles.filePanelProjectHeader} ${styles.workspaceProjectToolbar}`}>
            <div className="workbench-project-loading__project">
              <span className={styles.projectControlBadge}>
                {projectName?.trim().slice(0, 2).toLocaleUpperCase() || 'WB'}
              </span>
              <span className={styles.projectControlName}>
                {projectName ?? 'VelarOS Workbench'}
              </span>
            </div>
            <span className="workbench-project-loading__branch" />
            <span className="workbench-project-loading__search workbench-project-loading__tool" />
          </div>
          <div className={styles.workspaceEditorTabs}>
            <div className={styles.workspaceEditorTabGroup}>
              <div className={styles.editorTabBar}>
                <div className={`${styles.editorTabScroller} workbench-project-loading__tabs`}>
                  <span />
                  <span />
                </div>
                <div className={styles.editorTabActions}>
                  <span className="workbench-project-loading__tool" />
                  <span className="workbench-project-loading__tool" />
                </div>
              </div>
            </div>
          </div>
          <div className={styles.embeddedFilePane}>
            <div className="workbench-project-loading__tree">
              <span />
              <span />
              <span />
              <span />
            </div>
          </div>
          <div className={styles.ideMainPane}>
            <div className="workbench-project-loading__editor">
              <div className="workbench-project-loading__gutter" />
              <div className="workbench-project-loading__lines">
                <span />
                <span />
                <span />
                <span />
              </div>
            </div>
          </div>
        </div>
        <div className={styles.rightToolRail}>
          <div className={styles.rightToolStrip}>
            <div className={styles.rightToolWindowGroup}>
              <span className="workbench-project-loading__tool" />
              <span className="workbench-project-loading__tool" />
              <span className="workbench-project-loading__tool" />
            </div>
            <div className={styles.rightToolWindowGroup} data-placement="bottom">
              <span className="workbench-project-loading__tool" />
            </div>
          </div>
        </div>
      </div>
      <footer className={styles.statusBar}>
        <span className={styles.statusBarSpacer} />
        <WorkbenchLoadingStatus
          label={projectName ? t('workbench.openingProject') : t('common.loading')}
        />
      </footer>
    </main>
  )
}
