import type { ReactElement } from 'react'
import { parsePatch } from 'diff'
import {
  AgentPlan,
  type AgentPlanStep,
  CommandExecution,
  CommandOutput,
  FileChange,
  type FileChangeKind,
  FileDiff,
  type FileDiffLine,
  ToolCallCard,
} from 'codex-ui-kit'
import type { ToolCallBlock } from '@velaros-ai/ui/conversation/contracts'
import { isFiniteNumber, isPlainObject, isString } from '@velaros-ai/velaros/core'

import { useWorkbenchI18n } from '../../i18n/WorkbenchLocalizationProvider'

import 'codex-ui-kit/styles.css'
import styles from '../../styles/WorkbenchCodexToolCard.module.css'

export interface WorkbenchCodexToolCardProps {
  block: ToolCallBlock
  onOpenProjectPath?: (path: string, focusLine?: number) => unknown
}

export function WorkbenchCodexToolCard({
  block,
  onOpenProjectPath,
}: WorkbenchCodexToolCardProps): ReactElement {
  const { t } = useWorkbenchI18n()
  const status = block.isRunning ? 'running' : block.error ? 'failed' : 'completed'
  const result = isPlainObject(block.result) ? block.result : {}
  const args = isPlainObject(block.args) ? block.args : {}
  const title = block.title || block.toolName
  const changes = block.toolName === 'project:edit' ? readChanges(args.changes) : []
  let content: ReactElement
  if (block.toolName === 'project:run') {
    const command = isString(args.command) ? args.command : title
    const output =
      (isString(result.output) && result.output) ||
      block.progress ||
      (isString(block.result) ? block.result : '')
    content = (
      <CommandExecution
        command={command}
        summary={title}
        status={status}
        cwd={isString(args.cwd) ? args.cwd : undefined}
        durationMs={isFiniteNumber(result.durationMs) ? result.durationMs : undefined}
        exitCode={isFiniteNumber(result.exitCode) ? result.exitCode : undefined}
        onCopyCommand={(text) => navigator.clipboard.writeText(text)}
        copyCommandLabel={t('workbench.chatCodexCopyCommand')}
        defaultOpen={!!block.isRunning || !!block.error}
        detail={block.error}
      >
        {!!output && (
          <CommandOutput
            aria-label={t('workbench.chatCodexCommandOutput')}
            copyLabel={t('workbench.chatCodexCopyOutput')}
            onCopy={(text) => navigator.clipboard.writeText(text)}
          >
            {output}
          </CommandOutput>
        )}
      </CommandExecution>
    )
  } else if (changes.length) {
    content = (
      <div className={styles.fileChanges}>
        {changes.map((change, index) => {
          const lines = readDiffLines(change.diff)
          return (
            <FileChange
              key={`${change.path}:${index}`}
              path={change.path}
              previousPath={change.previousPath}
              change={change.kind}
              status={status}
              additions={
                lines.length ? lines.filter(({ kind }) => kind === 'addition').length : undefined
              }
              deletions={
                lines.length ? lines.filter(({ kind }) => kind === 'deletion').length : undefined
              }
              diffText={change.diff}
              onOpenFile={onOpenProjectPath ? (path) => void onOpenProjectPath(path) : undefined}
              detail={block.error}
            >
              {lines.length ? (
                <FileDiff lines={lines} />
              ) : change.diff ? (
                <CommandOutput>{change.diff}</CommandOutput>
              ) : undefined}
            </FileChange>
          )
        })}
      </div>
    )
  } else if (block.toolName === 'plan:update' && Array.isArray(args.plan)) {
    const steps: AgentPlanStep[] = args.plan.filter(isPlainObject).flatMap((entry) => {
      const { step, status } = entry
      if (
        !isString(step) ||
        (status !== 'pending' && status !== 'in_progress' && status !== 'completed')
      )
        return []
      return [{ step, status }]
    })
    content = <AgentPlan steps={steps} summary={title} />
  } else {
    const output =
      block.progress ??
      (isString(block.result)
        ? block.result
        : block.result == null
          ? ''
          : JSON.stringify(block.result, null, 2))
    content = (
      <ToolCallCard name={block.toolName} summary={title} status={status} error={block.error}>
        {!!output && <CommandOutput>{output}</CommandOutput>}
      </ToolCallCard>
    )
  }

  return (
    <div className={styles.toolCard} data-workbench-codex-tool={block.toolName}>
      {content}
    </div>
  )
}

function readChanges(value: unknown): Array<{
  path: string
  previousPath?: string
  kind: FileChangeKind
  diff?: string
}> {
  if (!Array.isArray(value)) return []
  return value.filter(isPlainObject).flatMap((change) => {
    if (!isString(change.path)) return []
    const changeKind = isPlainObject(change.kind) ? change.kind : {}
    const move = isString(changeKind.move_path) ? changeKind.move_path : undefined
    const kind: FileChangeKind = move
      ? 'renamed'
      : changeKind.type === 'add'
        ? 'added'
        : changeKind.type === 'delete'
          ? 'deleted'
          : 'modified'
    return [
      {
        path: move ?? change.path,
        previousPath: move ? change.path : undefined,
        kind,
        diff: isString(change.diff) ? change.diff : undefined,
      },
    ]
  })
}

function readDiffLines(diff: string | undefined): FileDiffLine[] {
  if (!diff) return []
  try {
    return parsePatch(diff).flatMap(({ hunks }) =>
      hunks.flatMap((hunk) => {
        let oldLineNumber = hunk.oldStart
        let newLineNumber = hunk.newStart
        return hunk.lines.map((line): FileDiffLine => {
          const content = line.slice(1)
          switch (line[0]) {
            case '+':
              return { kind: 'addition', content, newLineNumber: newLineNumber++ }
            case '-':
              return { kind: 'deletion', content, oldLineNumber: oldLineNumber++ }
            case ' ':
              return {
                kind: 'context',
                content,
                oldLineNumber: oldLineNumber++,
                newLineNumber: newLineNumber++,
              }
            default:
              return { kind: 'meta', content: line }
          }
        })
      })
    )
  } catch {
    return []
  }
}
