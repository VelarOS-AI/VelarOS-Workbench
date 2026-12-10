import { type ReactElement, useState } from 'react'
import { WarningCircleIcon } from '@phosphor-icons/react'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'
import { resolveWorkbenchTextFormatNotice } from '@renderer/models/editor/workbenchEditorTextFormat'
import type { WorkbenchOpenEditorTab } from '@renderer/types/workbenchTypes'

import { Button } from '@velaros-ai/ui/primitives/buttons/Button'
import { Text } from '@velaros-ai/ui/primitives/display/Text'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@velaros-ai/ui/primitives/overlays/Dialog'

import { formatWorkbenchTextEncoding, type WorkbenchTextFormat } from '@shared/workbenchTextFormat'

import styles from '../../styles/workbenchPageStyles'

interface EditorTextFormatNoticeProps {
  tab: Pick<WorkbenchOpenEditorTab, 'file' | 'textConversion' | 'unencodableSaveError'>
  disabled: boolean
  onConvert?: (format: WorkbenchTextFormat) => void
}

/**
 * 当前文件不能按原样写回时的提示条：说明为什么只读（或为什么没存下去），给出用户明确选择的出路。
 * 混用换行符由格式模型保留为只读状态，但不在编辑器里提示，也不在保存时自动统一。
 */
export function EditorTextFormatNotice({
  tab,
  disabled,
  onConvert,
}: EditorTextFormatNoticeProps): Nullable<ReactElement> {
  const { t } = useWorkbenchI18n()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const notice = resolveWorkbenchTextFormatNotice(tab)
  if (!notice) return null

  const encoding = formatWorkbenchTextEncoding(notice.encoding)
  const title =
    notice.kind === 'undecodable'
      ? t('workbench.textIssueUndecodableTitle')
      : notice.kind === 'irreversible'
        ? t('workbench.textIssueIrreversibleTitle', { encoding })
        : t('workbench.textUnencodableSaveTitle', { encoding })
  const description =
    notice.kind === 'undecodable'
      ? t('workbench.textIssueUndecodableDescription')
      : notice.kind === 'irreversible'
        ? t('workbench.textIssueIrreversibleDescription', { encoding })
        : (notice.message ?? '')
  const convertToUtf8 = (): void => {
    setConfirmOpen(false)
    onConvert?.({ encoding: 'utf-8', eol: notice.eol })
  }

  return (
    <>
      <div className={styles.editorExternalChangeBanner} data-status="text-format">
        <WarningCircleIcon size={16} />
        <div>
          <Text className={styles.editorExternalChangeTitle}>{title}</Text>
          <Text tone="secondary" truncate title={description}>
            {description}
          </Text>
        </div>
        {!!onConvert && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => setConfirmOpen(true)}
          >
            {t('workbench.textConvertToUtf8')}
          </Button>
        )}
      </div>
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('workbench.textConvertToUtf8DialogTitle')}</DialogTitle>
            <DialogDescription>
              {notice.kind === 'undecodable'
                ? t('workbench.textConvertToUtf8LossyDialogDescription')
                : t('workbench.textConvertToUtf8DialogDescription', { encoding })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              className={styles.editorDefaultActionButton}
              disabled={disabled}
              onClick={convertToUtf8}
            >
              {t('workbench.textConvertToUtf8Confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
