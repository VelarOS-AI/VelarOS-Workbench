import type {
  ResolvedWorkbenchReleaseCatalog,
  WorkbenchReleaseArtifact,
  WorkbenchReleaseSource,
} from './WorkbenchReleaseSource'

import {
  type FeedOptions,
  HostReleaseFeedServer,
} from '@velaros-ai/host-runtime/HostReleaseFeedServer'

export class WorkbenchReleaseFeedServer extends HostReleaseFeedServer<WorkbenchReleaseArtifact> {
  public constructor(
    source: WorkbenchReleaseSource,
    releases: ResolvedWorkbenchReleaseCatalog,
    ...options: FeedOptions<WorkbenchReleaseArtifact>
  ) {
    super(
      releases.catalog.artifacts,
      (artifact, init) =>
        source.fetchArtifact(
          { baseUrl: releases.baseUrl, downloadPath: artifact.downloadPath },
          init
        ),
      ...options
    )
  }
}
