import type {
  ChatInputSendDraft,
  ChatVirtualPasteReference,
} from '@velaros-ai/ui/conversation/composer'

import type { WorkbenchComposerContext } from './standaloneChatDrafts'

interface ComposerSubmissionOptions {
  draft?: ChatInputSendDraft
  value: string
  files: File[]
  virtualPasteReferences?: ChatVirtualPasteReference[]
  context: WorkbenchComposerContext
  answering: boolean
  canEnqueue: boolean
  answer: (value: string, references: ChatVirtualPasteReference[]) => Promise<void>
  enqueue: (draft: {
    value: string
    files: File[]
    context: WorkbenchComposerContext
    virtualPasteReferences: ChatVirtualPasteReference[]
    sendWithoutGuidance?: boolean
  }) => void
  clear: () => void
  submit: (value: string, files: File[], references: ChatVirtualPasteReference[]) => Promise<void>
}

/** 输入框只负责回答、排队或空闲提交；运行中的即时引导由队列项触发。 */
export function sendWorkbenchComposerDraft(options: ComposerSubmissionOptions): Promise<void> {
  const value = options.draft?.value ?? options.value
  const files = options.draft?.files ?? options.files
  const virtualPasteReferences =
    options.draft?.virtualPasteReferences ?? options.virtualPasteReferences ?? []
  if (options.answering) return options.answer(value, virtualPasteReferences)
  if (!options.canEnqueue) return options.submit(value, files, virtualPasteReferences)
  if (
    !value.trim() &&
    files.length === 0 &&
    virtualPasteReferences.length === 0 &&
    options.context.browserSelections.length === 0 &&
    options.context.selectedFileReferencePaths.length === 0
  )
    return Promise.resolve()
  options.enqueue({
    value,
    files,
    virtualPasteReferences,
    context: options.context,
    sendWithoutGuidance: options.draft?.sendWithoutGuidance,
  })
  options.clear()
  return Promise.resolve()
}
