import { type ReactElement, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { CaretDownIcon, CaretRightIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { WorkbenchProblemSeverityIcon } from '@renderer/components/editor/WorkbenchProblemSeverityIcon'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import {
  buildWorkbenchProblemLocations,
  formatWorkbenchProblemDisplayMessage,
  groupWorkbenchProblemsByFile,
  type WorkbenchProblemLocation,
  type WorkbenchProblemLocationKind,
  type WorkbenchProblemLocationSeverity,
} from '@renderer/models/editor/workbenchCodeInsightModel'
import type { WorkbenchEditorFrameStore } from '@renderer/models/editor/workbenchEditorCursorStore'
import type { WorkbenchEditorOpenTabIntent } from '@renderer/models/editor/workbenchEditorGroups'

import { Paragraph } from '@velaros-ai/ui/primitives/display/Paragraph'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import { Title } from '@velaros-ai/ui/primitives/display/Title'
import { ScrollArea } from '@velaros-ai/ui/primitives/layout/ScrollArea'

import type { WorkbenchLanguageServiceInsights } from '../../hooks/useWorkbenchLanguageServiceInsights'
import styles from '../../styles/workbenchPageStyles'
import type {
  WorkbenchCommandBundle,
  WorkbenchEditorDocumentBundle,
  WorkbenchRunToolBundle,
  WorkbenchSelectionBundle,
} from '../../types/workbenchSurfaceBundles'
import { WorkbenchFileTypeIcon } from '../files/WorkbenchFileTypeIcon'

interface CodeInsightPanelProps {
  workbenchSelection: WorkbenchSelectionBundle
  workbenchEditor: Pick<WorkbenchEditorDocumentBundle, 'openTabs'>
  workbenchCommand: Pick<WorkbenchCommandBundle, 'commandResult'>
  runSessions: WorkbenchRunToolBundle['runSessions']
  languageServiceInsights?: LooseOptional<WorkbenchLanguageServiceInsights>
  projectRoot?: LooseOptional<string>
  hideHeader?: boolean
  activeProblemStore: WorkbenchEditorFrameStore<Nullable<string>>
  onActiveProblemChange?: (problem: WorkbenchProblemLocation) => void
  /** 跳到一条问题的位置。单击带 `preview`（以预览标签打开），双击不带（普通标签，预览标签就此留下）。 */
  onGoToLocation: (
    path: string,
    line: number,
    column?: number,
    intent?: WorkbenchEditorOpenTabIntent
  ) => void
}

export interface EditorNavigationRequest {
  id: number
  /** 定位到哪个文件里：编辑区并排两组时，只有正在显示它的那一组执行。 */
  path?: string
  line: number
  column?: number
  /**
   * 只给 endLine 时选中 line..endLine 整行（Agent 把一段代码指给用户看）；同时给了 endColumn 时选中
   * line:column 到 endLine:endColumn 这一段（打开项目搜索的一处匹配）。
   */
  endLine?: number
  endColumn?: number
  /** 显示源代码编辑器以执行此定位。 */
  revealSource?: boolean | undefined
  /** false：只移动视图不抢焦点（Agent 发起的定位，用户可能正在输入框里打字）。 */
  focus?: boolean
}

export function CodeInsightPanel({
  workbenchSelection: { selectedFile, selectedFilePath },
  workbenchEditor: { openTabs },
  workbenchCommand: { commandResult },
  runSessions,
  languageServiceInsights = null,
  projectRoot = null,
  hideHeader = false,
  activeProblemStore,
  onActiveProblemChange,
  onGoToLocation,
}: CodeInsightPanelProps): ReactElement {
  const { t } = useWorkbenchI18n()
  const activeProblemId = useSyncExternalStore(
    activeProblemStore.subscribe,
    activeProblemStore.getSnapshot,
    activeProblemStore.getSnapshot
  )
  const [collapsedFilePaths, setCollapsedFilePaths] = useState<ReadonlySet<string>>(() => new Set())
  const problemLocations = useMemo(
    () =>
      buildWorkbenchProblemLocations({
        commandResult,
        runSessions,
        openTabs,
        selectedFilePath,
        diagnosticsByPath: languageServiceInsights?.diagnosticsByPath,
      }),
    [
      commandResult,
      languageServiceInsights?.diagnosticsByPath,
      openTabs,
      runSessions,
      selectedFilePath,
    ]
  )
  const problemFileGroups = useMemo(
    () => groupWorkbenchProblemsByFile(problemLocations, projectRoot),
    [problemLocations, projectRoot]
  )
  const count = problemLocations.length

  useEffect(() => {
    setCollapsedFilePaths(new Set())
  }, [selectedFilePath])

  function problemKindLabel(kind: WorkbenchProblemLocationKind): string {
    switch (kind) {
      case 'console': {
        return t('workbench.problemConsole')
      }
      case 'debugger': {
        return t('workbench.problemDebugger')
      }
      case 'todo': {
        return t('workbench.problemTodo')
      }
      case 'command': {
        return t('workbench.problemCommand')
      }
      case 'diagnostic': {
        return t('workbench.problemDiagnostic')
      }
      default: {
        return t('workbench.problemTrailingWhitespace')
      }
    }
  }

  function problemSeverityIcon(problem: WorkbenchProblemLocation): ReactElement {
    const kind =
      problem.severity === 'error'
        ? 'error'
        : problem.severity === 'warning' || problem.isUnused
          ? 'warning'
          : 'hint'

    return <WorkbenchProblemSeverityIcon kind={kind} className={styles.problemItemIcon} />
  }

  function problemItemSeverity(
    problem: WorkbenchProblemLocation
  ): WorkbenchProblemLocationSeverity {
    if (problem.isUnused) return 'warning'
    return problem.severity
  }

  function problemTooltip(problem: WorkbenchProblemLocation): string {
    return [
      problemKindLabel(problem.kind),
      `${problem.path}:${problem.line}:${problem.column}`,
      formatWorkbenchProblemDisplayMessage(problem),
      t('workbench.goToLine', { line: problem.line }),
    ].join('\n')
  }

  function toggleFileGroup(path: string): void {
    setCollapsedFilePaths((current) => {
      const next = new Set(current)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }

      return next
    })
  }

  function handleProblemSelect(
    problem: WorkbenchProblemLocation,
    intent?: WorkbenchEditorOpenTabIntent
  ): void {
    onActiveProblemChange?.(problem)
    onGoToLocation(problem.path, problem.line, problem.column, intent)
  }

  return (
    <section className={styles.toolWindowPanel}>
      {!hideHeader && (
        <div className={styles.toolWindowHeader}>
          <div className={styles.toolWindowTitleGroup}>
            <WarningCircleIcon size={15} />
            <Title level={5} className={styles.toolWindowTitle}>
              {t('workbench.editorProblems')}
            </Title>
            <Text className={styles.toolWindowMeta} tone="caption">
              {count}
            </Text>
          </div>
        </div>
      )}

      <ScrollArea className={styles.toolWindowBody}>
        {problemLocations.length ? (
          <div className={styles.problemTree}>
            {problemFileGroups.map((group) => {
              const isCollapsed = collapsedFilePaths.has(group.path)

              return (
                <div key={group.path} className={styles.problemFileGroup}>
                  <button
                    type="button"
                    className={styles.problemFileHeader}
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleFileGroup(group.path)}
                  >
                    <span className={styles.problemFileDisclosure} aria-hidden>
                      {isCollapsed ? <CaretRightIcon size={12} /> : <CaretDownIcon size={12} />}
                    </span>
                    <span className={styles.problemFileIcon}>
                      <WorkbenchFileTypeIcon fileName={group.fileName} size={14} />
                    </span>
                    <span className={styles.problemFileName}>{group.fileName}</span>
                    {!!group.directoryPath && (
                      <span className={styles.problemFilePath}>{group.directoryPath}</span>
                    )}
                    <span className={styles.problemFileCount}>
                      {t('workbench.fileProblemCount', { count: group.problems.length })}
                    </span>
                  </button>
                  {!isCollapsed && (
                    <div className={styles.problemFileRows}>
                      {group.problems.map((problem) => (
                        <button
                          key={problem.id}
                          type="button"
                          className={styles.problemItem}
                          data-severity={problemItemSeverity(problem)}
                          data-selected={activeProblemId === problem.id ? 'true' : undefined}
                          data-muted={problem.isUnused ? 'true' : undefined}
                          title={problemTooltip(problem)}
                          onClick={() => handleProblemSelect(problem, { preview: true })}
                          onDoubleClick={() => handleProblemSelect(problem)}
                        >
                          {problemSeverityIcon(problem)}
                          <span className={styles.problemItemMessage}>
                            {formatWorkbenchProblemDisplayMessage(problem) ||
                              problemKindLabel(problem.kind)}
                          </span>
                          <span className={styles.problemItemLine}>:{problem.line}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <Paragraph tone="muted" spacing="none" className={styles.insightEmpty}>
            {t(selectedFile ? 'workbench.noEditorProblems' : 'workbench.selectFile')}
          </Paragraph>
        )}
      </ScrollArea>
    </section>
  )
}
