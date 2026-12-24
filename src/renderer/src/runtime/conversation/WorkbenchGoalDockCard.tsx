import type { ReactElement } from 'react'
import {
  GoalDockCard as SharedGoalDockCard,
  type GoalDockCardProps,
} from '@velaros-ai/ui/conversation/cards/GoalDockCard'
import { useWorkbenchI18n } from '@renderer/i18n/WorkbenchLocalizationProvider'

export function WorkbenchGoalDockCard(props: Omit<GoalDockCardProps, 'labels'>): ReactElement {
  const { t } = useWorkbenchI18n()
  return (
    <SharedGoalDockCard
      {...props}
      labels={{
        title: t('chat.goalDockTitle'),
        pause: t('chat.goalDockActionPause'),
        continue: t('chat.goalDockActionContinue'),
        remove: t('chat.goalDockActionRemove'),
      }}
    />
  )
}
