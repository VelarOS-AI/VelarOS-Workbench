import { SharedAccountStore } from '@velaros-ai/host-runtime/SharedAccountStore'
import { velarosSharedResources } from '@velaros-ai/velaros/core/platform/shared-resources'
import { workbenchMainText } from '../i18n/workbenchMainMessages'
export type { CloudPasswordSession as WorkbenchCloudSession } from '@velaros-ai/host-runtime/SharedAccountStore'

export class WorkbenchSharedAccountStore extends SharedAccountStore {
  public constructor(options: { productId?: string; rootDir?: string } = {}) {
    super({
      productId: options.productId?.trim() || 'velaros.workbench',
      rootDir: options.rootDir ?? velarosSharedResources.accountRoot(),
      busyMessage: () => workbenchMainText('account.sharedStateBusy'),
      unreadableMessage: () => workbenchMainText('account.sharedStateUnreadable'),
    })
  }
}
