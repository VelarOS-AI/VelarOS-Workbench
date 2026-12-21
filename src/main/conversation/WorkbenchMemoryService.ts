import {
  createMemoryStore,
  type MemoryEntry,
  type MemoryRemoved,
  type MemoryScopeApi,
  type MemoryStoreApi,
} from '@velaros-ai/velaros/memory'

/** 项目根的真实路径绑定同机 Desktop 和 Workbench 共享的一份记忆。 */
export interface WorkbenchMemoryServiceApi {
  /** 这一轮运行接的记忆；`workspace` 是项目根的真实路径。 */
  forRun(workspace: string): MemoryScopeApi
  /** 一个项目当前有效的记忆，最近更新的在前。 */
  listEntries(workspace: string): Promise<MemoryEntry[]>
  /** 删掉一条；本来就没有时 `removed` 为假。 */
  removeEntry(workspace: string, id: string, revision: string): Promise<MemoryRemoved>
}

export class WorkbenchMemoryService implements WorkbenchMemoryServiceApi {
  private readonly store: MemoryStoreApi

  public constructor(root: string) {
    this.store = createMemoryStore({ root })
  }

  public forRun(workspace: string): MemoryScopeApi {
    return this.store.scope(`project:${workspace}`)
  }

  public listEntries(workspace: string): Promise<MemoryEntry[]> {
    return this.forRun(workspace).listCurrent()
  }

  public removeEntry(workspace: string, id: string, revision: string): Promise<MemoryRemoved> {
    return this.forRun(workspace).remove({ id, expectedRevision: revision })
  }
}
