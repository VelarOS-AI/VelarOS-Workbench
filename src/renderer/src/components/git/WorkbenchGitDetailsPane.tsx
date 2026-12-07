import { type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  CalendarBlankIcon,
  FilesIcon,
  GitBranchIcon,
  HashStraightIcon,
  StackIcon,
  UserCircleIcon,
  XIcon,
} from '@phosphor-icons/react'
import { workbenchHost } from '@renderer/host/WorkbenchHost'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import {
  formatWorkbenchGitCommitDate,
  parseWorkbenchGitCommitDiff,
  sortWorkbenchGitRefs,
} from '@renderer/models/git/changesPanel.model'
import {
  getWorkbenchGitStashSubtitle,
  getWorkbenchGitStashTitle,
} from '@renderer/models/git/workbenchGitStashModel'

import { IconButton } from '@velaros-ai/ui/primitives/buttons/IconButton'
import { Paragraph } from '@velaros-ai/ui/primitives/display/Paragraph'
import { Result } from '@velaros-ai/velaros/core/result'

import { type WorkspaceGitLogEntry } from '@shared/contracts/system'
import { type WorkspaceGitStash } from '@shared/contracts/workspaceGit'

import styles from '../../styles/workbenchPageStyles'

import { WorkbenchTreeEntryIcon } from '../files/WorkbenchTreeEntryIcon'
import { WorkbenchGitColumnResizeHandle } from './WorkbenchGitColumnResizeHandle'

/** 右侧详情看的是什么：日志里选中的提交，或者贮藏列表里选中的一条贮藏。 */
export type WorkbenchGitDetailsTarget =
  | { kind: 'commit'; commit: WorkspaceGitLogEntry }
  | { kind: 'stash'; stash: WorkspaceGitStash }

interface WorkbenchGitDetailsPaneProps {
  workspaceRoot: string
  target: Nullable<WorkbenchGitDetailsTarget>
  /** 标题下面的一排操作（贮藏的应用、弹出、删除）。 */
  actions?: ReactNode
  revealPath?: string
}

const DetailDiffMaxChars = 120_000
const PatchLinesShown = 320

function targetKey(target: Nullable<WorkbenchGitDetailsTarget>): Nullable<string> {
  if (!target) return null
  return target.kind === 'commit' ? `commit:${target.commit.sha}` : `stash:${target.stash.sha}`
}

/**
 * Git 工具窗右侧的详情：一个提交或一条贮藏改了哪些文件、每个文件的补丁。两者是同一种东西（一份统一
 * diff），只有标题那几行不一样。
 */
export function WorkbenchGitDetailsPane({
  workspaceRoot,
  target,
  actions,
  revealPath,
}: WorkbenchGitDetailsPaneProps): ReactElement {
  const { locale, t } = useWorkbenchI18n()
  const [loaded, setLoaded] = useState<Nullable<{ key: string; diff: string }>>(null)
  const [selectedDiffPath, setSelectedDiffPath] = useState<Nullable<string>>(null)
  const selectedButton = useRef<HTMLButtonElement>(null)
  const identity = targetKey(target)
  const key = identity ? `${workspaceRoot}\0${identity}` : null
  const commitSha = target?.kind === 'commit' ? target.commit.sha : null
  const stashSha = target?.kind === 'stash' ? target.stash.sha : null

  useEffect(() => {
    setSelectedDiffPath(revealPath ?? null)
  }, [key, revealPath])

  useEffect(() => {
    if (!key) {
      setLoaded(null)
      return
    }
    let active = true
    void workbenchHost.kernel.workspace
      .getWorkspaceGitDiff(workspaceRoot, {
        commitSha: commitSha ?? undefined,
        stashSha: stashSha ?? undefined,
        maxChars: DetailDiffMaxChars,
      })
      .then((result) => Result.unwrap(result).diff)
      .then(
        (diff) => {
          if (active) setLoaded({ key, diff })
        },
        () => {
          // 读不出来（贮藏刚被取走、提交被改写掉）就当没有改动可显示，下面写着「没有差异」。
          if (active) setLoaded({ key, diff: '' })
        }
      )
    return () => {
      active = false
    }
  }, [commitSha, key, stashSha, workspaceRoot])

  // 换了一个提交、贮藏时，上一个的补丁不拿来顶着显示。
  const diff = loaded?.key === key ? loaded.diff : ''
  const diffFiles = useMemo(() => parseWorkbenchGitCommitDiff(diff), [diff])
  const selectedDiffFile = useMemo(() => {
    const exact = diffFiles.find((file) => file.path === selectedDiffPath)
    if (exact || !selectedDiffPath) return exact ?? null
    const suffixMatches = diffFiles.filter((file) => file.path.endsWith(`/${selectedDiffPath}`))
    return suffixMatches.length === 1 ? suffixMatches[0]! : null
  }, [diffFiles, selectedDiffPath])
  const diffStats = useMemo(
    () =>
      diffFiles.reduce(
        (stats, file) => ({
          additions: stats.additions + file.additions,
          deletions: stats.deletions + file.deletions,
        }),
        { additions: 0, deletions: 0 }
      ),
    [diffFiles]
  )

  if (!target)
    return (
      <aside className={styles.gitCommitDetailPane}>
        <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
          {t('workbench.gitCommitSelect')}
        </Paragraph>
      </aside>
    )

  const date = formatWorkbenchGitCommitDate(
    locale,
    target.kind === 'commit' ? target.commit : { authoredAt: target.stash.createdAt }
  )

  return (
    <>
      <aside className={styles.gitCommitDetailPane}>
        <div className={styles.gitCommitDetail}>
          {target.kind === 'commit' ? (
            <header className={styles.gitCommitHeader}>
              <div className={styles.gitCommitTitleRow}>
                <h5 className={styles.gitCommitDetailTitle}>{target.commit.subject}</h5>
                {!!target.commit.refs.length && (
                  <div className={styles.gitCommitRefs}>
                    {sortWorkbenchGitRefs(target.commit.refs).map((ref) => (
                      <span key={`${ref.kind}:${ref.name}`} data-kind={ref.kind}>
                        {ref.current ? `HEAD → ${ref.name}` : ref.name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <dl className={styles.gitCommitMetaBadges}>
                <div className={styles.gitCommitMetaBadge} data-kind="hash">
                  <dt>
                    <HashStraightIcon size={12} aria-hidden="true" />
                    <span>{t('workbench.gitCommitSha')}</span>
                  </dt>
                  <dd title={target.commit.shortSha}>{target.commit.shortSha}</dd>
                </div>
                <div className={styles.gitCommitMetaBadge} data-kind="author">
                  <dt>
                    <UserCircleIcon size={12} aria-hidden="true" />
                    <span>{t('workbench.gitCommitAuthor')}</span>
                  </dt>
                  <dd title={target.commit.authorName}>{target.commit.authorName}</dd>
                </div>
                <div className={styles.gitCommitMetaBadge} data-kind="date">
                  <dt>
                    <CalendarBlankIcon size={12} aria-hidden="true" />
                    <span>{t('workbench.gitCommitDate')}</span>
                  </dt>
                  <dd title={date}>{date}</dd>
                </div>
              </dl>
              {actions}
            </header>
          ) : (
            <>
              <header className={styles.gitCommitHeader}>
                <div className={styles.gitCommitTitleRow}>
                  <h5 className={styles.gitCommitDetailTitle}>
                    {getWorkbenchGitStashTitle(target.stash, t)}
                  </h5>
                  <div className={styles.gitCommitRefs}>
                    <span>{`stash@{${target.stash.index}}`}</span>
                    {target.stash.includesUntracked && (
                      <span>{t('workbench.gitStashIncludesUntracked')}</span>
                    )}
                  </div>
                </div>
                {actions}
              </header>
              <dl className={styles.gitCommitMetaGrid} data-columns="2">
                <div>
                  <dt aria-label={t('workbench.gitBranches')}>
                    {target.stash.branch ? (
                      <GitBranchIcon size={14} aria-hidden="true" />
                    ) : (
                      <StackIcon size={14} aria-hidden="true" />
                    )}
                  </dt>
                  <dd title={getWorkbenchGitStashSubtitle(target.stash, t)}>
                    {getWorkbenchGitStashSubtitle(target.stash, t)}
                  </dd>
                </div>
                <div>
                  <dt>
                    <CalendarBlankIcon size={14} aria-hidden="true" />
                    {t('workbench.gitCommitDate')}
                  </dt>
                  <dd title={date}>{date}</dd>
                </div>
              </dl>
            </>
          )}
          <section className={styles.gitCommitChanges}>
            <header className={styles.gitCommitChangesHeader}>
              <span>
                <FilesIcon size={14} />
                <span>{t('workbench.gitChangedFiles', { count: diffFiles.length })}</span>
              </span>
              <span className={styles.gitCommitStats}>
                <strong>+{diffStats.additions}</strong>
                <em>-{diffStats.deletions}</em>
              </span>
            </header>
            {!!diffFiles.length && (
              <div className={styles.gitCommitFileList}>
                {diffFiles.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    data-active={selectedDiffFile?.path === file.path}
                    aria-pressed={selectedDiffFile?.path === file.path}
                    title={file.path}
                    onClick={(event) => {
                      selectedButton.current = event.currentTarget
                      setSelectedDiffPath(file.path)
                    }}
                  >
                    <WorkbenchTreeEntryIcon path={file.path} />
                    <span className={styles.gitCommitFilePath}>{file.path}</span>
                    <small>
                      <strong>+{file.additions}</strong>
                      <em>-{file.deletions}</em>
                    </small>
                  </button>
                ))}
              </div>
            )}
            {loaded?.key === key && diffFiles.length === 0 && (
              <Paragraph spacing="none" tone="muted" className={styles.gitDiffEmpty}>
                {t('workbench.gitDiffEmpty')}
              </Paragraph>
            )}
          </section>
        </div>
      </aside>
      {selectedDiffFile && (
        <>
          <WorkbenchGitColumnResizeHandle label={t('workbench.gitResizeDetails')} />
          <aside className={styles.gitCommitPatch} aria-label={t('workbench.gitDiffPreview')}>
            <header className={styles.gitCommitPatchHeader}>
              <span title={selectedDiffFile.path}>{selectedDiffFile.path}</span>
              <IconButton
                type="button"
                variant="ghost"
                size="icon-sm"
                label={t('common.close')}
                title={t('common.close')}
                onClick={() => {
                  setSelectedDiffPath(null)
                  selectedButton.current?.focus({ preventScroll: true })
                }}
              >
                <XIcon size={13} />
              </IconButton>
            </header>
            <pre key={selectedDiffFile.path} className={styles.gitToolCommitDiff} tabIndex={0}>
              {selectedDiffFile.lines.slice(0, PatchLinesShown).map((line, index) => (
                <span
                  key={`${index}-${line.text}`}
                  className={styles.gitCommitPatchLine}
                  data-kind={line.kind}
                >
                  {line.text || ' '}
                </span>
              ))}
            </pre>
          </aside>
        </>
      )}
    </>
  )
}
