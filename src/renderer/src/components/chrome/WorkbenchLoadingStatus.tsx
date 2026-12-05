import type { ReactElement } from 'react'

import '../../styles/workbenchLoadingStatus.css'

export function WorkbenchLoadingStatus({
  label,
  progress,
}: {
  label: string
  progress?: { completed: number; total: number }
}): ReactElement {
  return (
    <div className="workbench-loading-status" title={label}>
      <span>{label}</span>
      <progress
        max={progress?.total ?? 1}
        value={progress?.completed}
        aria-label={label}
        aria-valuetext={progress ? label : undefined}
      />
    </div>
  )
}
