import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { Arch, build, Platform } from 'electron-builder'
import yaml from 'js-yaml'

import prepareWindowsUpdater from '../scripts/release/prepareWindowsUpdater.mjs'

test('Windows packaging embeds the ADE maintenance identity and a standalone updater', async (t) => {
  const appOutDir = await mkdtemp(join(tmpdir(), 'ade-update-bundle-'))
  t.after(() => rm(appOutDir, { recursive: true, force: true }))
  await prepareWindowsUpdater({
    electronPlatformName: 'win32',
    appOutDir,
    packager: {
      projectDir: resolve(import.meta.dirname, '..'),
      appInfo: { id: 'com.velaros.workbench', version: '1.0.0', productFilename: 'VelarOS ADE' },
    },
  })
  const resources = join(appOutDir, 'resources')
  assert.match(
    await readFile(join(resources, 'windows-maintenance.ps1'), 'utf8'),
    /com\.velaros\.workbench:data:1/u
  )
  const worker = createRequire(import.meta.url)(join(resources, 'windows-update.cjs'))
  assert.equal(typeof worker.prepare, 'function')
})

test('native data helper preserves owned data and removes it on an explicit request', {
  skip: process.platform !== 'win32',
  timeout: 15_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ADE-原生助手-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'Program Files')
  const external = join(root, 'Keep Outside')
  const data = join(directory, 'data')
  await Promise.all([mkdir(directory), mkdir(external)])
  const run = (action) =>
    execFileSync(
      join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        fileURLToPath(
          import.meta.resolve('@velaros-ai/host-runtime/workbench/windows-maintenance.ps1')
        ),
        action,
        directory,
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 10_000 }
    )
  run('configure')
  assert.equal(
    await readFile(join(data, '.velaros-workbench-data'), 'utf8'),
    'com.velaros.workbench:data:1'
  )
  const history = join(data, 'history.json')
  await writeFile(history, 'keep owned data')
  await writeFile(join(external, 'sentinel'), 'outside install')
  await symlink(external, join(data, 'linked-folder'), 'junction')
  run('configure')
  assert.equal(await readFile(history, 'utf8'), 'keep owned data')
  run('remove')
  await assert.rejects(stat(data), { code: 'ENOENT' })
  assert.equal(await readFile(join(external, 'sentinel'), 'utf8'), 'outside install')
  await mkdir(data)
  await writeFile(history, 'foreign data')
  assert.throws(() => run('remove'), /not owned/u)
  assert.equal(await readFile(history, 'utf8'), 'foreign data')
})

test('Windows Setup preserves installed data across upgrades and default uninstall', {
  skip: process.platform !== 'win32',
  timeout: 90_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-setup-'))
  const instance = randomUUID()
  const appId = `com.velaros.workbench.fixture.${instance}`
  const productName = `Workbench Setup Fixture ${instance.slice(0, 8)}`
  const version = '1.0.0'
  const appOutDir = join(root, 'unpacked')
  const output = join(root, 'output')
  const program = join(root, '中文 安装')
  const data = join(program, 'data')
  const profile = join(root, 'roaming')
  const legacy = join(profile, 'VelarOS Workbench')
  const executable = `${productName}.exe`
  const applicationKey = `Software\\Classes\\Applications\\${executable}`
  const openWithKey = `HKCU\\${applicationKey}`
  const openFolderKey = 'HKCU\\Software\\Classes\\Directory\\shell\\VelarOSWorkbench'
  const openFolderBackgroundKey =
    'HKCU\\Software\\Classes\\Directory\\Background\\shell\\VelarOSWorkbench'
  const uninstallName = `Uninstall ${executable}`
  const uninstaller = join(root, uninstallName)
  const setup = join(output, 'Workbench-Setup.exe')
  const run = (file, args) =>
    execFileSync(file, args, {
      env: { ...process.env, APPDATA: profile },
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 20_000,
    })
  const install = () => run(setup, ['/S', `/D=${program}`])
  const uninstall = async (...options) => {
    // 从安装目录外启动，等待真实卸载完成，避免 NSIS 自复制提前返回。
    await copyFile(join(program, uninstallName), uninstaller)
    run(uninstaller, ['/S', ...options, `_?=${program}`])
    await assert.rejects(stat(join(program, executable)), { code: 'ENOENT' })
  }

  try {
    await Promise.all([mkdir(appOutDir, { recursive: true }), mkdir(legacy, { recursive: true })])
    await Promise.all([
      writeFile(join(appOutDir, executable), 'fixture'),
      writeFile(join(legacy, 'history.json'), 'legacy data'),
      writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          name: 'workbench-setup-fixture',
          version,
          description: productName,
          author: 'VelarOS',
          packageManager: 'bun@1.4.3',
        })
      ),
    ])
    await prepareWindowsUpdater({
      electronPlatformName: 'win32',
      appOutDir,
      packager: {
        projectDir: process.cwd(),
        appInfo: { id: appId, version, productFilename: productName },
      },
    })
    const { nsis } = yaml.load(await readFile('electron-builder.yml', 'utf8'))
    await build({
      projectDir: root,
      prepackaged: appOutDir,
      targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
      publish: 'never',
      config: {
        appId,
        productName,
        publish: null,
        compression: 'store',
        electronVersion: '41.10.2',
        directories: { output },
        win: { signExecutable: false },
        nsis: {
          ...nsis,
          artifactName: 'Workbench-Setup.exe',
          include: resolve(nsis.include),
          createDesktopShortcut: false,
          createStartMenuShortcut: false,
          runAfterFinish: false,
        },
      },
    })

    install()
    const registered = execFileSync('reg.exe', ['query', openWithKey, '/s'], {
      encoding: 'utf8',
      windowsHide: true,
    })
    const openCommand = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:WORKBENCH_TEST_OPEN_WITH_KEY).GetValue('')",
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          WORKBENCH_TEST_OPEN_WITH_KEY: `${applicationKey}\\shell\\open\\command`,
        },
        windowsHide: true,
      }
    ).trim()
    assert.equal(openCommand, `"${join(program, executable)}" "%1"`)
    assert.match(registered, /FriendlyAppName\s+REG_SZ/u)
    assert.match(registered, /\.md\s+REG_SZ/u)
    assert.match(registered, /\.txt\s+REG_SZ/u)
    const folderCommand = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:WORKBENCH_TEST_OPEN_FOLDER_KEY).GetValue('')",
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          WORKBENCH_TEST_OPEN_FOLDER_KEY: `Software\\Classes\\Directory\\shell\\VelarOSWorkbench\\command`,
        },
        windowsHide: true,
      }
    ).trim()
    const folderBackgroundCommand = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:WORKBENCH_TEST_OPEN_FOLDER_KEY).GetValue('')",
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          WORKBENCH_TEST_OPEN_FOLDER_KEY: `Software\\Classes\\Directory\\Background\\shell\\VelarOSWorkbench\\command`,
        },
        windowsHide: true,
      }
    ).trim()
    assert.equal(folderCommand, `"${join(program, executable)}" "%1"`)
    assert.equal(folderBackgroundCommand, `"${join(program, executable)}" "%V"`)
    assert.match(
      execFileSync('reg.exe', ['query', openFolderKey, '/s'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
      /Icon\s+REG_SZ/u
    )
    assert.match(
      execFileSync('reg.exe', ['query', openFolderBackgroundKey, '/s'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
      /Icon\s+REG_SZ/u
    )
    const history = join(data, 'history.json')
    await writeFile(history, 'keep installed data')
    await symlink(legacy, join(data, 'external-link'), 'junction')
    install()
    assert.equal(await readFile(history, 'utf8'), 'keep installed data')
    await uninstall()
    assert.equal(spawnSync('reg.exe', ['query', openWithKey], { windowsHide: true }).status, 1)
    assert.equal(await readFile(history, 'utf8'), 'keep installed data')
    install()
    await uninstall('/DELETE_DATA')
    await assert.rejects(stat(data), { code: 'ENOENT' })
    assert.equal(await readFile(join(legacy, 'history.json'), 'utf8'), 'legacy data')
  } finally {
    spawnSync('reg.exe', ['delete', openWithKey, '/f'], { windowsHide: true })
    spawnSync('reg.exe', ['delete', openFolderKey, '/f'], { windowsHide: true })
    spawnSync('reg.exe', ['delete', openFolderBackgroundKey, '/f'], { windowsHide: true })
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  }
})
