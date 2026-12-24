import { join } from 'node:path'
import { CloudRoutingManifestStore, normalizeBaseUrl } from '@velaros-ai/host-runtime/CloudRouting'
import type {
  CloudEndpointResolverApi,
  CloudMarket as WorkbenchCloudMarket,
} from '@velaros-ai/host-runtime/CloudRouting'
export { type WorkbenchCloudMarket }
export {
  CloudEndpointResolver as WorkbenchCloudEndpointResolver,
  EmbeddedCloudBaseUrl as WorkbenchEmbeddedCloudBaseUrl,
  CloudRoutingPublicKeySpki as WorkbenchCloudRoutingPublicKeySpki,
  CloudRoutingMinimumRevision as WorkbenchCloudRoutingMinimumRevision,
  canonicalizeCloudRoutingManifest as canonicalizeWorkbenchCloudRoutingManifest,
  cloudRoutingManifestUrls as workbenchCloudRoutingManifestUrls,
  type SignedCloudRoutingManifest as SignedWorkbenchCloudRoutingManifest,
  type CloudRoutingManifestPayload as WorkbenchCloudRoutingManifestPayload,
  type CloudRoutingManifestStoreApi as WorkbenchCloudRoutingManifestStore,
} from '@velaros-ai/host-runtime/CloudRouting'

export type WorkbenchCloudEndpointProvider = Pick<
  CloudEndpointResolverApi,
  'currentBaseUrl' | 'candidates' | 'markHealthy'
>

export class StaticWorkbenchCloudEndpointProvider implements WorkbenchCloudEndpointProvider {
  readonly #baseUrl: string

  public constructor(baseUrl: string) {
    this.#baseUrl = normalizeBaseUrl(baseUrl)
  }

  public currentBaseUrl(): string {
    return this.#baseUrl
  }

  public async candidates(): Promise<readonly string[]> {
    return [this.#baseUrl]
  }

  public markHealthy(): void {}
}

export class WorkbenchCloudRoutingManifestFileStore extends CloudRoutingManifestStore {
  public constructor(dataRootDir: string, market: WorkbenchCloudMarket) {
    super(join(dataRootDir, 'storage', `cloud-routing-${market}.json`))
  }
}
