import {
  type ReactElement,
  type Ref,
  useEffect,
  useImperativeHandle,
  useMemo,
  useState,
} from 'react'
import {
  CheckIcon,
  ClockCounterClockwiseIcon,
  CopyIcon,
  GitCommitIcon,
  GitDiffIcon,
} from '@phosphor-icons/react'
import { useWorkbenchHostRuntime } from '@renderer/host/WorkbenchHostProvider'
import { type WorkbenchBlameOptions } from '@renderer/hooks/useWorkbenchGitBlame'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import { useLatest } from '@renderer/support/genericHooks'
import {
  setWorkbenchGitBlame,
  type WorkbenchBlameDisplay,
  type WorkbenchBlameHandlers,
  type WorkbenchBlameInteraction,
  type WorkbenchBlameRevision,
  workbenchGitBlameGutter,
} from '@renderer/models/editor/workbenchGitBlame'
import { workbenchMessage } from '@renderer/runtime/workbenchMessageHost'

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'

import type { WorkbenchGitBlame } from '@shared/workbenchGitBlame'
import type { WorkbenchThemeId } from '@shared/workbenchAppearance'

import styles from '../../styles/workbenchPageStyles'
import { WorkbenchContextMenu, type WorkbenchContextMenuItem } from '../chrome/WorkbenchContextMenu'
import { ReadOnlyWorkbenchCode } from './ReadOnlyWorkbenchCode'

const defaultBlameOptions: WorkbenchBlameOptions = {}

export function EditorGitBlameOverlay({
  ref,
  projectRoot,
  display,
  options = defaultBlameOptions,
  visible,
  theme,
  onToggle,
  onDisplayChange,
  onOptionsChange,
  onInspectCommit,
}: {
  ref: Ref<WorkbenchBlameHandlers>
  projectRoot: string
  display: WorkbenchBlameDisplay
  options?: WorkbenchBlameOptions
  visible: boolean
  theme: WorkbenchThemeId
  onToggle: () => void
  onDisplayChange: (display: WorkbenchBlameDisplay) => void
  onOptionsChange?: (options: WorkbenchBlameOptions) => void
  onInspectCommit?: (sha: string, diffPath?: string) => void
}): ReactElement {
  const { t, locale } = useWorkbenchI18n()
  const [menu, setMenu] = useState<Nullable<WorkbenchBlameInteraction>>(null)
  const [hover, setHover] = useState<Nullable<WorkbenchBlameInteraction>>(null)
  const [tooltip, setTooltip] = useState<Nullable<WorkbenchBlameInteraction>>(null)
  const [revision, setRevision] = useState<Nullable<WorkbenchBlameRevision>>(null)
  const dateFormat = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }),
    [locale]
  )
  const handlers: WorkbenchBlameHandlers = {
    onContextMenu: (interaction) => {
      setHover(null)
      setMenu(interaction)
    },
    onHover: setHover,
    onSelect: ({ commit }) => {
      setHover(null)
      onInspectCommit?.(commit.sha)
    },
  }
  useImperativeHandle(ref, () => handlers)

  useEffect(() => {
    if (!hover) return
    const timer = window.setTimeout(() => setTooltip(hover), 300)
    return () => window.clearTimeout(timer)
  }, [hover])

  const items: WorkbenchContextMenuItem[] = []
  const annotation = menu?.annotation
  if (annotation) {
    const { commit, source, previous } = annotation
    if (onInspectCommit) {
      items.push(
        {
          id: 'commit',
          label: t('workbench.gitBlameShowCommit'),
          icon: <GitCommitIcon size={14} />,
          onSelect: () => {
            setRevision(null)
            onInspectCommit(commit.sha)
          },
        },
        {
          id: 'diff',
          label: t('workbench.gitShowDiff'),
          icon: <GitDiffIcon size={14} />,
          disabled: !source,
          onSelect: () => {
            setRevision(null)
            onInspectCommit(commit.sha, source?.path)
          },
        }
      )
    }
    items.push(
      {
        id: 'copy',
        label: t('workbench.gitBlameCopyRevision'),
        icon: <CopyIcon size={14} />,
        onSelect: async () => {
          try {
            await navigator.clipboard.writeText(commit.sha)
          } catch {
            workbenchMessage.error({ title: t('workbench.gitBlameCopyFailed') })
          }
        },
      },
      {
        id: 'revision',
        label: t('workbench.gitBlameAnnotateRevision'),
        icon: <GitCommitIcon size={14} />,
        disabled: !source,
        separatorBefore: true,
        onSelect: () => {
          if (source) setRevision(source)
        },
      },
      {
        id: 'previous',
        label: t('workbench.gitBlameAnnotatePrevious'),
        icon: <ClockCounterClockwiseIcon size={14} />,
        disabled: !previous,
        onSelect: () => {
          if (previous) setRevision(previous)
        },
      }
    )
  }
  if (visible || revision) {
    const fields = [
      ['author', 'workbench.gitCommitAuthor'],
      ['date', 'workbench.gitCommitDate'],
      ['revision', 'workbench.gitCommitSha'],
    ] as const
    const colors = [
      ['age', 'workbench.gitBlameColorAge'],
      ['author', 'workbench.gitBlameColorAuthor'],
      ['none', 'workbench.gitBlameColorNone'],
    ] as const
    items.push({
      id: 'view',
      label: t('workbench.gitBlameView'),
      icon: null,
      separatorBefore: !!annotation,
      submenu: [
        ...fields.map(([field, key]) => ({
          id: field,
          label: t(key),
          icon: display[field] ? <CheckIcon size={14} /> : null,
          disabled: display[field] && fields.filter(([name]) => display[name]).length === 1,
          onSelect: () => onDisplayChange({ ...display, [field]: !display[field] }),
        })),
        ...colors.map(([color, key], index) => ({
          id: `color-${color}`,
          label: t(key),
          icon: display.colors === color ? <CheckIcon size={14} /> : null,
          separatorBefore: index === 0,
          onSelect: () => onDisplayChange({ ...display, colors: color }),
        })),
      ],
    })
    if (onOptionsChange)
      items.push({
        id: 'options',
        label: t('workbench.gitBlameOptions'),
        icon: null,
        submenu: (
          [
            ['ignoreWhitespace', 'workbench.gitBlameIgnoreWhitespace'],
            ['detectMoves', 'workbench.gitBlameDetectMoves'],
            ['detectCopies', 'workbench.gitBlameDetectCopies'],
          ] as const
        ).map(([option, key]) => ({
          id: option,
          label: t(key),
          icon: options[option] ? <CheckIcon size={14} /> : null,
          onSelect: () => onOptionsChange({ ...options, [option]: !options[option] }),
        })),
      })
  }
  items.push({
    id: 'toggle',
    icon: null,
    separatorBefore: items.length > 0,
    label: t(
      visible || revision
        ? 'workbench.editorContextHideGitBlame'
        : 'workbench.editorContextShowGitBlame'
    ),
    onSelect: () => (revision ? setRevision(null) : onToggle()),
  })

  const popup = menu && (
    <WorkbenchContextMenu
      x={menu.x}
      y={menu.y}
      compact
      fitContent
      items={items}
      onDismiss={() => setMenu(null)}
    />
  )
  const details = !menu && hover === tooltip && tooltip?.annotation?.commit && (
    <div
      className={styles.editorBlameTooltip}
      role="tooltip"
      style={{
        left: Math.max(8, Math.min(tooltip.x, window.innerWidth - 368)),
        top: Math.min(tooltip.y, window.innerHeight - 100),
      }}
    >
      <strong>{tooltip.annotation.commit.summary}</strong>
      <span className={styles.editorBlameTooltipMetadata}>
        {tooltip.annotation.commit.author} ·{' '}
        {dateFormat.format(tooltip.annotation.commit.authorTime * 1000)}
        <code>{tooltip.annotation.commit.sha.slice(0, 12)}</code>
      </span>
    </div>
  )
  return revision ? (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          setMenu(null)
          setHover(null)
          setRevision(null)
        }
      }}
    >
      <DialogContent className={styles.editorBlameRevisionDialog}>
        <DialogHeader>
          <DialogTitle>
            {revision.path} · {revision.sha.slice(0, 8)}
          </DialogTitle>
        </DialogHeader>
        <BlameRevisionCode
          projectRoot={projectRoot}
          revision={revision}
          theme={theme}
          display={display}
          options={options}
          handlers={handlers}
        />
        {popup}
        {details}
      </DialogContent>
    </Dialog>
  ) : (
    <>
      {popup}
      {details}
    </>
  )
}

function BlameRevisionCode({
  projectRoot,
  revision,
  theme,
  display,
  options,
  handlers,
}: {
  projectRoot: string
  revision: WorkbenchBlameRevision
  theme: WorkbenchThemeId
  display: WorkbenchBlameDisplay
  options: WorkbenchBlameOptions
  handlers: WorkbenchBlameHandlers
}): ReactElement | null {
  const host = useWorkbenchHostRuntime()
  const { t, locale } = useWorkbenchI18n()
  const [result, setResult] =
    useState<
      Nullable<{ content: string; blame: WorkbenchGitBlame; revision: WorkbenchBlameRevision }>
    >(null)
  const [failed, setFailed] = useState<Nullable<WorkbenchBlameRevision>>(null)
  const handlerRef = useLatest(handlers)
  useEffect(() => {
    let active = true
    const { sha: commitSha, path } = revision
    const workspace = host.kernel.workspace
    void Promise.all([
      workspace.getWorkspaceGitFileAtCommit(projectRoot, { commitSha, path }),
      workspace.getWorkspaceGitBlame(projectRoot, { commitSha, path, ...options }),
    ]).then(
      ([file, blame]) => {
        if (!active) return
        if (file.ok && blame.ok)
          setResult({ revision, content: file.data.content, blame: blame.data })
        else setFailed(revision)
      },
      () => {
        if (active) setFailed(revision)
      }
    )
    return () => {
      active = false
    }
  }, [host, options, projectRoot, revision])
  const extension = useMemo(
    () =>
      workbenchGitBlameGutter(locale, display, {
        onContextMenu: (menu) => handlerRef.current.onContextMenu(menu),
        onHover: (hover) => handlerRef.current.onHover(hover),
        onSelect: (annotation) => handlerRef.current.onSelect(annotation),
      }),
    [display, handlerRef, locale]
  )
  const annotations = useMemo(
    () => (result ? { extension, effect: setWorkbenchGitBlame.of(result.blame) } : undefined),
    [extension, result]
  )
  if (failed === revision) return <p role="status">{t('workbench.gitBlameRevisionUnavailable')}</p>
  if (result?.revision !== revision) return null
  return (
    <ReadOnlyWorkbenchCode
      content={result.content}
      path={revision.path}
      workbenchTheme={theme}
      initialLine={revision.line}
      annotations={annotations}
    />
  )
}
