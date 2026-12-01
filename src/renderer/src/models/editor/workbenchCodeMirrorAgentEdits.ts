import { isolateHistory } from '@codemirror/commands'
import {
  type ChangeDesc,
  ChangeSet,
  type EditorState,
  type Range,
  StateEffect,
  StateField,
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'

import {
  agentError,
  type WorkbenchAgentActions,
  WorkbenchAgentFailure,
} from '@shared/workbenchAgent'

import {
  WorkbenchAgentPendingReviews,
  type WorkbenchAgentReview as Review,
  type WorkbenchAgentReviewSource as ReviewSource,
} from './workbenchAgentPendingReviews'
import { createWorkbenchDiffHunkActionsBar } from './workbenchDiffHunkActions'
import type { WorkbenchTextChange } from './workbenchMinimalTextChanges'

const addReview = StateEffect.define<Review>()
const removeReview = StateEffect.define<string>()
type PlaybackFrame = WorkbenchTextChange
const setPlaybackFrame = StateEffect.define<PlaybackFrame | null>()
type Demonstration = ReturnType<
  (typeof WorkbenchAgentActions)['editor.demonstrate']['input']['parse']
>

class PlaybackWidget extends WidgetType {
  public constructor(private readonly text: string) {
    super()
  }

  public override toDOM(): HTMLElement {
    const element = document.createElement('span')
    element.className = 'cm-workbench-agent-playback'
    element.dataset.workbenchAgentPlayback = ''
    element.textContent = this.text
    return element
  }

  public override updateDOM(element: HTMLElement): boolean {
    element.textContent = this.text
    return true
  }
}

class ReviewWidget extends WidgetType {
  constructor(private readonly review: Review) {
    super()
  }
  public override eq(other: ReviewWidget): boolean {
    return this.review.id === other.review.id
  }

  public override toDOM(view: EditorView): HTMLElement {
    const { id, before, undoLabel } = this.review
    const block = document.createElement('div')
    block.dataset.workbenchAgentReview = id
    block.append(
      createWorkbenchDiffHunkActionsBar(
        [{ id: 'undo', label: undoLabel, destructive: true }],
        () => {
          const current = view.state
            .field(workbenchAgentReviewField)
            .find((entry) => entry.id === id)
          if (!current || view.state.readOnly) return
          const rejected = view.state.sliceDoc(current.from, current.to)
          const line = view.state.doc.lineAt(current.from)
          view.dispatch({
            effects: removeReview.of(id),
            changes: { from: current.from, to: current.to, insert: current.before },
            annotations: isolateHistory.of('full'),
          })
          if (current.source)
            window.velarosWorkbenchAgent.editUndone({
              ...current.source,
              line: line.number,
              column: current.from - line.from + 1,
              rejected: rejected.slice(0, 1000),
              restored: current.before.slice(0, 1000),
              truncated: rejected.length > 1000 || current.before.length > 1000,
            })
          view.focus()
        }
      )
    )
    if (before) {
      const deleted = document.createElement('pre')
      deleted.className = 'cm-agentDeletedCode cm-diffLineDel'
      deleted.textContent = before.replace(/\n$/u, '')
      block.append(deleted)
    }
    return block
  }
}

export const workbenchAgentReviewField = StateField.define<Review[]>({
  create: () => [],
  update(previous, transaction) {
    let reviews = previous
    if (transaction.docChanged && reviews.length) reviews = mapReviews(reviews, transaction.changes)
    for (const effect of transaction.effects) {
      if (effect.is(addReview)) reviews = [...reviews, effect.value]
      if (effect.is(removeReview)) reviews = reviews.filter(({ id }) => id !== effect.value)
    }
    return reviews
  },
  toJSON: (reviews) => reviews,
  fromJSON: (reviews: Review[]) => reviews,
})

function mapReviews(reviews: readonly Review[], changes: ChangeDesc): Review[] {
  return reviews.flatMap((review) => {
    let overlaps = false
    changes.iterChangedRanges((from, to) => {
      if (
        review.from === review.to
          ? from <= review.from && to >= review.to
          : from < review.to && to > review.from
      )
        overlaps = true
    })
    if (overlaps) return []
    const from = changes.mapPos(review.from, 1)
    return [{ ...review, from, to: Math.max(from, changes.mapPos(review.to, -1)) }]
  })
}

function buildReviews(
  before: string,
  edits: readonly WorkbenchTextChange[],
  undoLabel: string | undefined,
  source?: ReviewSource
): Review[] {
  if (!undoLabel) return []
  let offset = 0
  return edits.map((edit) => {
    const from = edit.from + offset
    offset += edit.insert.length - (edit.to - edit.from)
    return {
      id: crypto.randomUUID(),
      from,
      to: from + edit.insert.length,
      before: before.slice(edit.from, edit.to),
      undoLabel,
      source,
    }
  })
}

export function queueWorkbenchAgentReviews(
  key: string,
  before: string,
  content: string,
  edits: readonly WorkbenchTextChange[],
  undoLabel: string | undefined,
  source?: ReviewSource
): void {
  const previous = WorkbenchAgentPendingReviews.get(key)
  const changes = edits.filter((edit) => before.slice(edit.from, edit.to) !== edit.insert)
  const mapped =
    previous?.content === before
      ? mapReviews(previous.reviews, ChangeSet.of(changes, before.length))
      : []
  const reviews = [...mapped, ...buildReviews(before, changes, undoLabel, source)]
  if (reviews.length) WorkbenchAgentPendingReviews.set(key, { content, reviews })
  else WorkbenchAgentPendingReviews.delete(key)
}

export function attachWorkbenchAgentReviews(
  view: EditorView,
  key: string | null,
  content: string
): void {
  if (!key) return
  const pending = WorkbenchAgentPendingReviews.get(key)
  if (!pending) return
  WorkbenchAgentPendingReviews.delete(key)
  if (pending.content === content)
    view.dispatch({ effects: pending.reviews.map((review) => addReview.of(review)) })
}

const AddedLine = Decoration.line({ class: 'cm-diffLineAdd' })
const AddedText = Decoration.mark({ class: 'cm-diffWordAdd' })

const playbackFrame = StateField.define<PlaybackFrame | null>({
  create: () => null,
  update(frame, transaction) {
    for (const effect of transaction.effects) if (effect.is(setPlaybackFrame)) return effect.value
    return transaction.docChanged ? null : frame
  },
})

function decorations(state: EditorState): DecorationSet {
  const marks: Array<Range<Decoration>> = []
  const addedLines = new Set<number>()
  for (const review of state.field(workbenchAgentReviewField)) {
    const firstLine = state.doc.lineAt(review.from)
    marks.push(
      Decoration.widget({ widget: new ReviewWidget(review), block: true, side: -1 }).range(
        firstLine.from
      )
    )
    if (review.from === review.to) continue
    const lastLine = state.doc.lineAt(review.to - 1).number
    for (let number = firstLine.number; number <= lastLine; number += 1)
      addedLines.add(state.doc.line(number).from)
    marks.push(AddedText.range(review.from, review.to))
  }
  for (const line of addedLines) marks.push(AddedLine.range(line))
  const frame = state.field(playbackFrame)
  if (frame) {
    const widget = new PlaybackWidget(frame.insert)
    marks.push(
      frame.from === frame.to
        ? Decoration.widget({ widget, side: 1 }).range(frame.from)
        : Decoration.replace({ widget }).range(frame.from, frame.to)
    )
  }
  return Decoration.set(marks, true)
}

export const workbenchAgentEditExtensions = [
  workbenchAgentReviewField,
  playbackFrame,
  EditorView.decorations.compute([workbenchAgentReviewField, playbackFrame, 'doc'], decorations),
  EditorView.baseTheme({
    '.cm-workbench-agent-playback': { whiteSpace: 'pre-wrap' },
    '.cm-workbench-agent-playback::after': {
      content: '""',
      borderInlineEnd: '1px solid currentColor',
    },
  }),
]

export function clearWorkbenchAgentPlayback(view: EditorView): void {
  if (view.state.field(playbackFrame)) view.dispatch({ effects: setPlaybackFrame.of(null) })
}

function pausePlayback(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const cancel = (): void => {
      window.clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function playWorkbenchAgentDemonstration(
  element: HTMLElement,
  before: string,
  { steps }: Demonstration,
  signal: AbortSignal
): Promise<{ completedSteps: number; changed: boolean }> {
  const view = requireEditableView(element, before)
  const owner = element.closest('[data-workbench-code-path]')
  const path = owner?.getAttribute('data-workbench-code-path')
  let expected = view.state.doc
  let completedSteps = 0
  let changed = false
  const check = (): void => {
    signal.throwIfAborted()
    if (
      !element.isConnected ||
      owner?.getAttribute('data-workbench-code-path') !== path ||
      expected !== view.state.doc ||
      view.state.readOnly
    )
      throw new WorkbenchAgentFailure(
        agentError('CONFLICT', 'The editor changed during the demonstration.', 'refresh')
      )
  }
  view.focus()
  try {
    for (const step of steps) {
      check()
      if ('pauseMs' in step) {
        await pausePlayback(step.pauseMs, signal)
      } else {
        let from = view.state.selection.main.head
        if (step.at) {
          const line = step.at.line <= expected.lines ? expected.line(step.at.line) : undefined
          if (!line || step.at.column > line.length + 1)
            throw new WorkbenchAgentFailure(
              agentError('INVALID_ARGUMENT', 'The playback position is outside the document.')
            )
          from = line.from + step.at.column - 1
        }
        const to = from + (step.replace ?? 0)
        const insert = step.text.replaceAll(/\r\n?/gu, '\n')
        if (to > expected.length || expected.length + insert.length - (to - from) > 2_000_000)
          throw new WorkbenchAgentFailure(
            agentError('INVALID_ARGUMENT', 'The playback edit exceeds the document bounds.')
          )
        view.dispatch({ selection: { anchor: from }, scrollIntoView: true })
        let typed = ''
        for (const character of insert) {
          typed += character
          view.dispatch({ effects: setPlaybackFrame.of({ from, to, insert: typed }) })
          await pausePlayback(step.intervalMs ?? 55, signal)
          check()
        }
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          effects: setPlaybackFrame.of(null),
          annotations: isolateHistory.of('full'),
          scrollIntoView: true,
        })
        changed ||= expected.sliceString(from, to) !== insert
        expected = view.state.doc
      }
      completedSteps += 1
    }
    return { completedSteps, changed }
  } catch (error) {
    if (view.state.doc === expected) clearWorkbenchAgentPlayback(view)
    const failure =
      error instanceof WorkbenchAgentFailure
        ? error.error
        : agentError('CANCELLED', 'The coding demonstration was interrupted.')
    throw new WorkbenchAgentFailure(
      {
        ...failure,
        details: { completedSteps, interruptedStep: completedSteps + 1 },
      },
      changed ? 'partial' : 'none'
    )
  }
}

function revealReviewHeader(view: EditorView, id: string): void {
  view.requestMeasure({
    read: () => {
      const header = view.contentDOM.querySelector(
        `[data-workbench-agent-review="${id}"] .cm-diffHunkActions`
      )
      if (!header) return 0
      const bounds = header.getBoundingClientRect()
      const viewport = view.scrollDOM.getBoundingClientRect()
      if (bounds.top < viewport.top) return bounds.top - viewport.top
      return Math.max(0, bounds.bottom + view.defaultLineHeight - viewport.bottom)
    },
    write: (delta) => {
      if (delta) view.scrollDOM.scrollTop += delta
    },
  })
}

function requireEditableView(element: HTMLElement, before: string): EditorView {
  const view = EditorView.findFromDOM(element)
  if (!view || view.state.readOnly || view.state.doc.toString() !== before)
    throw new WorkbenchAgentFailure(
      agentError('CONFLICT', 'The visible editor changed before applying edits.', 'refresh')
    )
  return view
}

export function applyWorkbenchAgentEdits(
  element: HTMLElement,
  before: string,
  edits: readonly WorkbenchTextChange[],
  undoLabel: string | undefined,
  source?: ReviewSource,
  show = true
): void {
  const view = requireEditableView(element, before)
  const changes = edits.filter((edit) => before.slice(edit.from, edit.to) !== edit.insert)
  const first = changes[0]
  if (!first) return
  const effects: Array<StateEffect<unknown>> = buildReviews(before, changes, undoLabel, source).map(
    (review) => addReview.of(review)
  )
  if (show) {
    view.focus()
    effects.push(EditorView.scrollIntoView(first.from, { y: 'nearest' }))
  }
  view.dispatch({
    changes,
    effects,
    selection: show ? { anchor: first.from + first.insert.length } : undefined,
    annotations: isolateHistory.of('full'),
  })
  const header = effects.find((effect) => effect.is(addReview))
  if (show && header?.is(addReview)) revealReviewHeader(view, header.value.id)
}
