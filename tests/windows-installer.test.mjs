import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { Arch, build, Platform } from 'electron-builder'
import yaml from 'js-yaml'

import prepareWindowsUpdater from '../scripts/release/prepareWindowsUpdater.mjs'

test(
  'Windows Setup preserves installed data across upgrades and default uninstall',
  {
    skip: process.platform !== 'win32',
    timeout: 90_000,
  },
  async () => {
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
    const nodeDir = join(appOutDir, 'resources/app.asar.unpacked/node_modules/node-win-x64/bin')
    const executable = `${productName}.exe`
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
      await Promise.all([mkdir(nodeDir, { recursive: true }), mkdir(legacy, { recursive: true })])
      await Promise.all([
        copyFile(resolve('node_modules/node-win-x64/bin/node.exe'), join(nodeDir, 'node.exe')),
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
      const history = join(data, 'history.json')
      await writeFile(history, 'keep installed data')
      await symlink(legacy, join(data, 'external-link'), 'junction')
      install()
      assert.equal(await readFile(history, 'utf8'), 'keep installed data')
      await uninstall()
      assert.equal(await readFile(history, 'utf8'), 'keep installed data')
      install()
      await uninstall('/DELETE_DATA')
      await assert.rejects(stat(data), { code: 'ENOENT' })
      assert.equal(await readFile(join(legacy, 'history.json'), 'utf8'), 'legacy data')
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 4 })
    }
  }
)
