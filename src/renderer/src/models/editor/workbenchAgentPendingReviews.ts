import type { AgentEditUndoNotice } from '@shared/workbenchAgent'

export type WorkbenchAgentReviewSource = Pick<
  AgentEditUndoNotice,
  'projectRoot' | 'sessionId' | 'path'
>

export interface WorkbenchAgentReview {
  id: string
  from: number
  to: number
  before: string
  undoLabel: string
  source?: WorkbenchAgentReviewSource
}

// Reviews for tabs whose editor view was not mounted when the edit was applied.
export const WorkbenchAgentPendingReviews = new Map<
  string,
  { content: string; reviews: WorkbenchAgentReview[] }
>()
