import { app, BrowserWindow, net, session } from 'electron'
import { WebSearchPages as HostWebSearchPages } from '@velaros-ai/host-runtime/WebSearchPages'
import { WorkbenchWebSearchPartition } from '../../shared/workbenchBrowser'

export class WorkbenchWebSearchPages extends HostWebSearchPages {
  public constructor() {
    super({
      BrowserWindow,
      net,
      devTools: !app.isPackaged,
      session: () => session.fromPartition(WorkbenchWebSearchPartition),
    })
  }
}
