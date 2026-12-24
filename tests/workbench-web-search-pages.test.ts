import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mock, test } from 'bun:test'
import { WorkbenchWebSearchPartition } from '../src/shared/workbenchBrowser'

const windows = new Set<WindowStub>()
class WindowStub extends EventEmitter {
  public static getAllWindows() {
    return [...windows]
  }
  public readonly webContents = {
    setAudioMuted: () => {},
    setWindowOpenHandler: () => {},
  }
  public constructor(public readonly options: { show?: boolean } = {}) {
    super()
    windows.add(this)
  }
  public isDestroyed() {
    return !windows.has(this)
  }
  public destroy() {
    windows.delete(this)
    this.emit('closed')
  }
}

const partition = Object.assign(new EventEmitter(), {
  setPermissionRequestHandler: () => {},
  setPermissionCheckHandler: () => {},
  getUserAgent: () => 'Chrome/140 Electron/41',
  setUserAgent: (value: string) => assert.equal(value, 'Chrome/140'),
})
mock.module('electron', () => ({
  app: { isPackaged: true },
  net: {},
  BrowserWindow: WindowStub,
  session: {
    fromPartition: (name: string) => {
      assert.equal(name, WorkbenchWebSearchPartition)
      return partition
    },
  },
}))

void test('hidden search pages never receive app broadcasts or count as open workbench windows', async () => {
  const { workbenchWindows } = await import('../src/main/workbenchWindows')
  const { WorkbenchWebSearchPages } = await import(
    '../src/main/conversation/WorkbenchWebSearchPages'
  )
  const visible = new WindowStub()
  const page = await new WorkbenchWebSearchPages().openPage(new AbortController().signal)
  try {
    assert.equal(windows.size, 2)
    const hidden = [...windows].find((item) => item !== visible)
    assert.equal(hidden?.options.show, false)
    assert.deepEqual(workbenchWindows(), [visible])
    visible.destroy()
    assert.equal(windows.size, 1)
    assert.deepEqual(workbenchWindows(), [])
  } finally {
    page.close()
  }
  assert.equal(windows.size, 0)
})
