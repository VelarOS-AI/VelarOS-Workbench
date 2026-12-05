import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, mock, test } from 'bun:test'
import type { BrowserWindow, WebContents } from 'electron'

import { AppError } from '@velaros-ai/velaros/core/error'

import { WorkbenchProjectHub } from '../src/main/projects/ProjectHub'
import { RecentProjectsStore } from '../src/main/projects/RecentProjectsStore'

type CloneGit = (
  file: string,
  args: string[],
  options: { timeout: number; reject: boolean; env: NodeJS.ProcessEnv }
) => Promise<{ failed: boolean; exitCode: number; timedOut: boolean }>

let cloneParent: string | undefined
let cloneGit: CloneGit | undefined

mock.module('electron', () => ({
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: {
    showOpenDialog: async () => {
      assert.ok(cloneParent, 'Only a clone fixture may select its destination')
      return { canceled: false, filePaths: [cloneParent] }
    },
  },
}))

mock.module('execa', () => ({
  execa: (file: string, args: string[], options: Parameters<CloneGit>[2]) => {
    assert.ok(cloneGit, 'Unexpected Git invocation outside the clone fixture')
    return cloneGit(file, args, options)
  },
}))

class ProjectWindow extends EventEmitter {
  private static nextId = 200
  public readonly webContents = {
    id: ProjectWindow.nextId++,
    isDestroyed: () => false,
    send: () => {},
  }

  public isDestroyed(): boolean {
    return false
  }
  public isMinimized(): boolean {
    return false
  }
  public isVisible(): boolean {
    return true
  }
  public focus(): void {}
}

async function projectTransitionFixture(
  release: (owner: number, root: string) => Promise<void>,
  options: {
    onLastProjectClosed?: () => void
    hasRunningConversation?: (root: string) => boolean
    createLightWindow?: (path: string) => BrowserWindow
  } = {}
) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-project-transitions-'))
  const roots = ['first', 'second', 'third'].map((name) => join(dataRoot, name))
  await Promise.all(roots.map((path) => mkdir(path)))
  const { WorkbenchWindowManager } = await import('../src/main/projects/WorkbenchWindowManager')
  const manager = new WorkbenchWindowManager(dataRoot, {
    createBrowserWindow: () => new ProjectWindow() as unknown as BrowserWindow,
    createLightWindow: () => new ProjectWindow() as unknown as BrowserWindow,
    releaseProjectResources: release,
    ...options,
  })
  const window = manager.createWindow(roots[0]) as unknown as ProjectWindow
  const sender = window.webContents as unknown as WebContents
  return { dataRoot, roots, manager, window, sender }
}

void describe('Workbench project window ownership', () => {
  void test('project history survives startup without a window and closing the last project', async () => {
    const fixture = await projectTransitionFixture(async () => {})
    try {
      const expected = fixture.manager.getRecentProjects()
      assert.equal(expected[0]?.name, 'first')
      fixture.window.emit('closed')
      assert.deepEqual(fixture.manager.getRecentProjects(), expected)
      const { WorkbenchWindowManager } = await import('../src/main/projects/WorkbenchWindowManager')
      const restarted = new WorkbenchWindowManager(fixture.dataRoot, {
        createBrowserWindow: () => {
          throw new Error('History must not need a window')
        },
        createLightWindow: () => {
          throw new Error('History must not need a Light window')
        },
      })
      assert.deepEqual(restarted.getRecentProjects(), expected)
    } finally {
      await rm(fixture.dataRoot, { recursive: true, force: true })
    }
  })

  void test('failed clones preserve a concurrently created destination and partial clone files without opening a window', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-clone-failure-'))
    const activeRoot = join(dataRoot, 'active')
    const foreignRoot = join(dataRoot, 'foreign-project')
    const partialRoot = join(dataRoot, 'partial-project')
    const gitStarted = Promise.withResolvers<void>()
    const gitFailure = Promise.withResolvers<{
      failed: boolean
      exitCode: number
      timedOut: boolean
    }>()
    const failure = { failed: true, exitCode: 128, timedOut: false }
    let pendingClone: Promise<unknown> | undefined
    try {
      await mkdir(activeRoot)
      const { WorkbenchWindowManager } = await import('../src/main/projects/WorkbenchWindowManager')
      let createdWindows = 0
      const manager = new WorkbenchWindowManager(dataRoot, {
        createLightWindow: () => new ProjectWindow() as unknown as BrowserWindow,
        createBrowserWindow: () => {
          createdWindows += 1
          return new ProjectWindow() as unknown as BrowserWindow
        },
      })
      const window = manager.createWindow(activeRoot) as unknown as ProjectWindow
      const sender = window.webContents as unknown as WebContents
      cloneParent = dataRoot
      cloneGit = async (file, args, options) => {
        assert.equal(file, 'git')
        assert.deepEqual(args, [
          'clone',
          '--',
          'https://example.test/foreign-project.git',
          foreignRoot,
        ])
        assert.equal(options.timeout, 120_000)
        assert.equal(options.reject, false)
        assert.equal(options.env.GIT_TERMINAL_PROMPT, '0')
        gitStarted.resolve()
        return gitFailure.promise
      }

      const cloning = manager.cloneProjectInNewWindow(
        sender,
        'https://example.test/foreign-project.git'
      )
      pendingClone = cloning
      await Promise.race([
        gitStarted.promise,
        cloning.then(() => {
          throw new Error('Clone finished before entering the Git boundary')
        }),
      ])
      // The real preflight has completed. Another actor now owns this real directory.
      await mkdir(foreignRoot)
      await writeFile(join(foreignRoot, 'foreign.txt'), 'created by another actor')
      gitFailure.resolve(failure)
      assert.deepEqual(await cloning, { ok: false, reason: 'clone-failed' })
      assert.equal(
        await readFile(join(foreignRoot, 'foreign.txt'), 'utf8'),
        'created by another actor'
      )
      assert.equal(createdWindows, 1)

      cloneGit = async (file, args) => {
        assert.equal(file, 'git')
        assert.deepEqual(args, [
          'clone',
          '--',
          'https://example.test/partial-project.git',
          partialRoot,
        ])
        await mkdir(join(partialRoot, '.git'), { recursive: true })
        await writeFile(join(partialRoot, '.git', 'partial'), 'partial clone evidence')
        return failure
      }
      const partialClone = manager.cloneProjectInNewWindow(
        sender,
        'https://example.test/partial-project.git'
      )
      pendingClone = partialClone
      assert.deepEqual(await partialClone, { ok: false, reason: 'clone-failed' })
      assert.equal(
        await readFile(join(partialRoot, '.git', 'partial'), 'utf8'),
        'partial clone evidence'
      )
      assert.equal(createdWindows, 1)
      assert.deepEqual(manager.getOpenProjectPaths(), [activeRoot])
    } finally {
      gitFailure.resolve(failure)
      try {
        await pendingClone
      } finally {
        cloneGit = undefined
        cloneParent = undefined
        await rm(dataRoot, { recursive: true, force: true })
      }
    }
  })

  void test('opens dropped and system-selected files together in one Light window', async () => {
    const lights = new Map<string, ProjectWindow>()
    let quit = false
    const f = await projectTransitionFixture(async () => {}, {
      createLightWindow: (path) => {
        assert.equal(lights.has(path), false)
        const light = new ProjectWindow()
        lights.set(path, light)
        return light as unknown as BrowserWindow
      },
      onLastProjectClosed: () => {
        quit = true
      },
    })
    try {
      const selected = join(f.roots[0]!, '推导 notes.md')
      const second = join(f.roots[1]!, '推导 notes.md')
      await writeFile(selected, '$x_1$')
      await writeFile(second, '$x_2$')
      // Bun 的异步和同步 realpath 在 Windows 上可能返回不同的 8.3 路径形式。
      const canonical = realpathSync(selected)
      const secondCanonical = realpathSync(second)
      const external = f.manager.openExternalPaths([selected])
      assert.deepEqual(external, { opened: [], openedFiles: [canonical], rejected: [] })
      const dropped = f.manager.openDroppedPaths(f.sender, [
        selected,
        second,
        selected,
        f.roots[0]!,
      ])
      assert.deepEqual(dropped.openedFiles, [canonical, secondCanonical])
      assert.deepEqual(
        dropped.opened.map(({ path }) => path),
        [f.roots[0]]
      )
      assert.equal(lights.size, 1)
      const light = lights.get(canonical)!
      const sender = light.webContents as unknown as WebContents
      const state = f.manager.getLightWindowState(sender)!
      const [firstTab, secondTab] = state.files
      assert.equal(state.files.length, 2)
      assert.equal(state.reveal?.id, secondTab!.id)
      assert.equal(f.manager.getLightFilePath(sender, firstTab!.id), canonical)
      assert.equal(f.manager.getLightFilePath(sender, secondTab!.id), secondCanonical)
      assert.equal(f.manager.getLightFilePath(f.sender, secondTab!.id), null)
      f.manager.closeLightFiles(sender, [secondTab!.id])
      assert.equal(f.manager.getLightFilePath(sender, secondTab!.id), null)
      f.manager.openExternalPaths([second, selected])
      const reopened = f.manager.getLightWindowState(sender)!
      assert.equal(reopened.reveal?.id, firstTab!.id)
      assert.notEqual(reopened.files[1]?.id, secondTab!.id)
      assert.equal(lights.size, 1)
      assert.equal(f.manager.getHubForWebContents(sender), null)
      assert.equal(f.manager.getHubForWebContents(f.sender)?.getState().pendingFileOpen, null)
      f.window.emit('closed')
      assert.equal(quit, false)
      light.emit('closed')
      assert.equal(f.manager.getLightWindowState(sender), null)
    } finally {
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('successive switches publish each root while the previous releases are pending', async () => {
    const cleanup = Promise.withResolvers<void>()
    const released: string[] = []
    const f = await projectTransitionFixture(async (_owner, root) => {
      released.push(root)
      await cleanup.promise
    })
    try {
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[1]).ok, true)
      assert.deepEqual(released, [f.roots[0]])
      f.manager.assertProjectForWebContents(f.sender, f.roots[1])
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[2]).ok, true)
      assert.deepEqual(released, [f.roots[0], f.roots[1]])
      f.manager.assertProjectForWebContents(f.sender, f.roots[2])
      assert.throws(
        () => f.manager.assertProjectForWebContents(f.sender, f.roots[0]),
        (error) => AppError.from(error).code === 'PERMISSION'
      )
    } finally {
      cleanup.resolve()
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('failed project release still returns to the entry page and allows reopening', async () => {
    const failure = new Error('resource owner did not close')
    const release = Promise.withResolvers<void>()
    const f = await projectTransitionFixture(() => release.promise)
    try {
      const hub = f.manager.getHubForWebContents(f.sender)!
      hub.requestFileOpen('keep.ts')
      assert.equal(f.manager.returnToEntry(f.sender).currentProject, null)
      assert.equal(hub.getState().pendingFileOpen, null)
      assert.throws(
        () => f.manager.assertProjectForWebContents(f.sender, f.roots[0]),
        (error) => AppError.from(error).code === 'PERMISSION'
      )
      assert.equal(f.manager.openProjectPath(f.sender, f.roots[0]).ok, true)
      release.reject(failure)
      f.manager.assertProjectForWebContents(f.sender, f.roots[0])
    } finally {
      release.resolve()
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('a running chat protects its project and allows opening a separate window', async () => {
    let chatRunning = true
    const released: string[] = []
    const f = await projectTransitionFixture(
      async (_owner, root) => {
        released.push(root)
      },
      {
        hasRunningConversation: () => chatRunning,
      }
    )
    try {
      assert.deepEqual(f.manager.switchProjectPath(f.sender, f.roots[1]), {
        ok: false,
        reason: 'conversation-running',
      })
      f.manager.assertProjectForWebContents(f.sender, f.roots[0])
      assert.equal(f.manager.openProjectPathInNewWindow(f.roots[1]).ok, true)
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[1]).ok, true)
      assert.deepEqual(f.manager.getOpenProjectPaths(), [f.roots[0], f.roots[1]])
      assert.deepEqual(released, [])

      chatRunning = false
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[2]).ok, true)
      assert.deepEqual(f.manager.getOpenProjectPaths(), [f.roots[2], f.roots[1]])
      assert.deepEqual(released, [f.roots[0]])
    } finally {
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('switch opens the target and can reopen the old project after release fails', async () => {
    const rootsReleased: string[] = []
    const f = await projectTransitionFixture(async (_owner, root) => {
      rootsReleased.push(root)
      if (rootsReleased.length === 1) throw new Error('resource owner did not close')
    })
    try {
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[1]).ok, true)
      assert.equal(
        f.manager.getHubForWebContents(f.sender)?.getState().currentProject?.path,
        f.roots[1]
      )
      f.manager.assertProjectForWebContents(f.sender, f.roots[1])
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[0]).ok, true)
      f.manager.assertProjectForWebContents(f.sender, f.roots[0])
      assert.deepEqual(rootsReleased, f.roots.slice(0, 2))
    } finally {
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('an unresolved release cannot block opening another project or reopening the old one', async () => {
    const cleanup = Promise.withResolvers<void>()
    let calls = 0
    const f = await projectTransitionFixture(async () => {
      if (++calls === 1) await cleanup.promise
    })
    try {
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[1]).ok, true)
      f.manager.assertProjectForWebContents(f.sender, f.roots[1])
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[0]).ok, true)
      cleanup.resolve()
      f.manager.assertProjectForWebContents(f.sender, f.roots[0])
    } finally {
      cleanup.resolve()
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('closing after a switch releases the new project without waiting for the old one', async () => {
    const release = Promise.withResolvers<void>()
    const released: string[] = []
    const f = await projectTransitionFixture(
      async (_owner, root) => {
        released.push(root)
        if (released.length === 1) await release.promise
      },
      {
        onLastProjectClosed: () => {
          assert.equal(released.length, 2, 'window release is admitted before application quit')
        },
      }
    )
    try {
      assert.equal(f.manager.switchProjectPath(f.sender, f.roots[1]).ok, true)
      f.window.emit('closed')
      assert.deepEqual(released, f.roots.slice(0, 2))
      assert.deepEqual(f.manager.getOpenProjectPaths(), [])
      release.resolve()
      await release.promise
      assert.deepEqual(f.manager.getOpenProjectPaths(), [])
    } finally {
      release.resolve()
      await rm(f.dataRoot, { recursive: true, force: true })
    }
  })

  void test('routes OS and renderer folder opens through the multi-window owner', async () => {
    const [
      main,
      manager,
      menu,
      preload,
      app,
      presentation,
      settings,
      workspaceShell,
      control,
      styles,
      builder,
      installer,
    ] = await Promise.all([
      readFile('src/main/index.ts', 'utf8'),
      readFile('src/main/projects/WorkbenchWindowManager.ts', 'utf8'),
      readFile('src/main/projects/ProjectHubMenu.ts', 'utf8'),
      readFile('src/preload/index.ts', 'utf8'),
      readFile('src/renderer/src/app/StandaloneWorkbenchApp.tsx', 'utf8'),
      readFile('src/renderer/src/app/StandaloneWorkbenchPagePresentation.tsx', 'utf8'),
      readFile('src/renderer/src/components/settings/WorkbenchSettingsDialog.tsx', 'utf8'),
      readFile('src/renderer/src/app/WorkbenchWorkspaceShell.tsx', 'utf8'),
      readFile('src/renderer/src/components/chrome/WorkbenchProjectControl.tsx', 'utf8'),
      readFile('src/renderer/src/styles/02-chrome-top.module.css', 'utf8'),
      readFile('electron-builder.yml', 'utf8'),
      readFile('resources/installation/installer.nsh', 'utf8'),
    ])

    assert.match(main, /requestSingleInstanceLock\(instanceLaunchData\)/u)
    assert.match(main, /app\.on\('open-file'/u)
    assert.match(main, /app\.on\('second-instance'/u)
    assert.match(main, /collectExternalPathArguments/u)
    assert.match(main, /app\.once\('will-quit',[\s\S]*?app\.relaunch\(\{ execPath,/u)
    assert.match(manager, /getOpenProjectPaths\(\)/u)
    assert.match(manager, /findProjectRecord\(projectPath\)/u)
    assert.match(manager, /this\.focusWindow\(existing\.window\)/u)
    assert.match(manager, /this\.createWindow\(projectPath\)/u)
    assert.match(manager, /switchProjectPath[\s\S]*releaseProjectResources/u)
    assert.match(manager, /openProjectPathInNewWindow[\s\S]*openProjectPath\(null, path\)/u)
    assert.match(
      manager,
      /cloneProjectInNewWindow[\s\S]*'git',[\s\S]*'clone'[\s\S]*openProjectPathInNewWindow/u
    )
    assert.match(menu, /app\.dock\?\.setMenu\(buildDockMenu\(windows\)\)/u)
    assert.match(menu, /buildRecentProjectItems\(windows, recentProjects, 'new-window'\)/u)
    assert.match(preload, /webUtils\.getPathForFile\(file\)/u)
    assert.match(preload, /WorkbenchProjectHubChannels\.switchProjectPath/u)
    assert.match(preload, /WorkbenchProjectHubChannels\.openProjectPathInNewWindow/u)
    assert.match(preload, /WorkbenchProjectHubChannels\.cloneProjectInNewWindow/u)
    assert.match(preload, /WorkbenchProjectHubChannels\.acknowledgeFileOpen/u)
    assert.match(app, /openDroppedPaths\(paths\)/u)
    assert.match(app, /item\.kind === 'file'/u)
    assert.match(builder, /public\.folder/u)
    assert.match(builder, /public\.source-code/u)
    assert.match(builder, /mimeTypes:\s*-\s*inode\/directory/u)
    assert.match(builder, /executableArgs:\s*-\s*["']%F["']/u)
    assert.match(installer, /Directory\\shell\\VelarOSWorkbench/u)
    assert.match(installer, /Directory\\Background\\shell\\VelarOSWorkbench/u)
    assert.match(installer, /WorkbenchOpenFolderCommand/u)
    assert.match(installer, /WorkbenchOpenFolderBackgroundCommand/u)
    assert.match(presentation, /ensureNoUnsavedChanges\(\)[\s\S]*switchProjectPath\(path\)/u)
    assert.match(presentation, /openProjectPathInNewWindow\(path\)/u)
    assert.match(presentation, /cloneProjectInNewWindow\(remoteUrl\)/u)
    assert.match(settings, /settingsExitProjectAction/u)
    assert.doesNotMatch(presentation, /LazyWorkbenchSettingsDialog/u)
    assert.match(
      await readFile('src/renderer/src/app/StandaloneWorkbenchSettingsWindow.tsx', 'utf8'),
      /velarosWorkbenchSettingsWindow\.exitProject\(\)/u
    )
    assert.match(
      await readFile('src/renderer/src/hooks/useStandaloneWorkbenchPageModel.tsx', 'utf8'),
      /exitCurrentProject[\s\S]*velarosWorkbenchProjectHub\.returnToEntry\(\)/u
    )
    assert.match(preload, /WorkbenchProjectHubChannels\.resolveRegistration/u)
    assert.match(workspaceShell, /resolveRegistration\(legacyProjects\)/u)
    assert.match(control, /projectControlRecentMain[\s\S]*onSwitchProject\(project\.path\)/u)
    assert.match(control, /projectControlNewWindowButton[\s\S]*onOpenProjectInNewWindow/u)
    assert.match(control, /projectAddLocal[\s\S]*projectCloneRemote/u)
    assert.doesNotMatch(control, /projectSwitch|projectOpenNewWindow/u)
    assert.match(control, /data-velar-theme-scope=\{themeTokens\?\.scope/u)
    // 键盘走到行上才跟着高亮；鼠标点过的按钮留着焦点，用 :focus-within 会一直亮着。
    assert.match(
      styles,
      /\.projectControlRecentRow:hover,\s*\.projectControlRecentRow:is\(:focus-visible, :has\(:focus-visible\)\)/u
    )
    assert.match(styles, /\.projectControlActions[\s\S]*flex-direction:\s*column/u)
    assert.match(
      styles,
      /\.projectCloneDialog[\s\S]*--primary:\s*var\(--project-control-theme-color\)/u
    )
    assert.match(styles, /\.projectCloneDialog[\s\S]*background:\s*var\(--workbench-surface\)/u)
  })

  void test('keeps active projects isolated while sharing recent projects', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-project-windows-'))
    const firstRoot = join(dataRoot, 'first')
    const secondRoot = join(dataRoot, 'second')
    await mkdir(firstRoot)
    await mkdir(secondRoot)

    try {
      const store = new RecentProjectsStore(dataRoot)
      const firstWindow = new WorkbenchProjectHub(store)
      const secondWindow = new WorkbenchProjectHub(store)

      assert.equal(firstWindow.openProjectPath(firstRoot).ok, true)
      assert.equal(secondWindow.openProjectPath(secondRoot).ok, true)
      assert.equal(firstWindow.getState().currentProject?.path, firstRoot)
      assert.equal(secondWindow.getState().currentProject?.path, secondRoot)
      assert.deepEqual(
        firstWindow.getState().recentProjects.map((project) => project.path),
        [secondRoot, firstRoot]
      )

      firstWindow.closeProject()
      assert.equal(firstWindow.getState().currentProject, null)
      assert.equal(secondWindow.getState().currentProject?.path, secondRoot)
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  void test('creates a project directory without replacing the window project', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-create-window-'))
    const activeRoot = join(dataRoot, 'active')
    await mkdir(activeRoot)

    try {
      const hub = new WorkbenchProjectHub(new RecentProjectsStore(dataRoot))
      assert.equal(hub.openProjectPath(activeRoot).ok, true)

      const created = hub.createProject(dataRoot, 'next-project')
      assert.equal(created.ok, true)
      assert.equal(hub.getState().currentProject?.path, activeRoot)
      if (created.ok) {
        assert.equal(created.project.path, join(dataRoot, 'next-project'))
      }

      const recentFile = await readFile(join(dataRoot, 'storage', 'recent-projects.json'), 'utf8')
      assert.doesNotMatch(recentFile, /next-project/u)
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  void test('queues external files until the renderer acknowledges each open', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-file-open-'))
    const projectRoot = join(dataRoot, 'project')
    await mkdir(projectRoot)

    try {
      const hub = new WorkbenchProjectHub(new RecentProjectsStore(dataRoot))
      assert.equal(hub.openProjectPath(projectRoot).ok, true)

      hub.requestFileOpen('src/first.vel')
      const first = hub.getState().pendingFileOpen
      assert.equal(first?.path, 'src/first.vel')

      hub.requestFileOpen('src/second.vel')
      assert.equal(hub.getState().pendingFileOpen?.path, 'src/first.vel')

      hub.acknowledgeFileOpen(first?.id ?? 0)
      const second = hub.getState().pendingFileOpen
      assert.equal(second?.path, 'src/second.vel')

      hub.acknowledgeFileOpen(second?.id ?? 0)
      assert.equal(hub.getState().pendingFileOpen, null)
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  void test('switching projects discards old file requests and ignores their acknowledgements', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-file-open-switch-'))
    const firstRoot = join(dataRoot, 'first')
    const secondRoot = join(dataRoot, 'second')
    await mkdir(firstRoot)
    await mkdir(secondRoot)

    try {
      const hub = new WorkbenchProjectHub(new RecentProjectsStore(dataRoot))
      hub.openProjectPath(firstRoot)
      hub.requestFileOpen('src/first.ts')
      const firstRequest = hub.getState().pendingFileOpen!
      hub.requestFileOpen('src/queued.ts')

      hub.openProjectPath(secondRoot)
      assert.equal(hub.getState().pendingFileOpen, null)
      hub.requestFileOpen('src/second.ts')
      hub.acknowledgeFileOpen(firstRequest.id)
      assert.equal(hub.getState().pendingFileOpen?.path, 'src/second.ts')
      hub.acknowledgeFileOpen(hub.getState().pendingFileOpen!.id)
      assert.equal(hub.getState().pendingFileOpen, null)
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })

  void test('loads the current recent-project schema and rejects unsupported versions', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workbench-recent-project-schema-'))
    const storageRoot = join(dataRoot, 'storage')
    await mkdir(storageRoot)
    const filePath = join(storageRoot, 'recent-projects.json')
    const entry = { path: join(dataRoot, 'project'), name: 'project', lastOpenedAt: 123 }

    try {
      await writeFile(filePath, JSON.stringify({ version: 1, entries: [null, entry] }))
      assert.deepEqual(new RecentProjectsStore(dataRoot).list(), [entry])

      await writeFile(filePath, JSON.stringify({ version: 2, entries: [entry] }))
      assert.deepEqual(new RecentProjectsStore(dataRoot).list(), [])
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  })
})
