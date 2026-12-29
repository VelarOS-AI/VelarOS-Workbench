import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const JSZip = require('jszip')
const workerPath = fileURLToPath(
  import.meta.resolve('@velaros-ai/host-runtime/workbench/windows-update.cjs')
)
const { digest, prepare, validateEntry } = require(workerPath)
const maintenanceFile = fileURLToPath(
  import.meta.resolve('@velaros-ai/host-runtime/workbench/windows-maintenance.ps1')
)
const win32 = process.platform === 'win32'
const powershell = win32
  ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  : process.env.VELAROS_TEST_POWERSHELL

async function switchApplication(job, mode = '') {
  await writeFile(join(job.helperDirectory, 'job.json'), JSON.stringify(job))
  await promisify(execFile)(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `
      . $env:ADE_MAINTENANCE watch $env:ADE_HELPER
      $job = Read-Json (Join-Path $env:ADE_HELPER 'job.json')
      $prepared = Read-Json (Join-Path $env:ADE_HELPER 'prepared.json')
      $originalMove = \${function:Move-Entry}
      function Move-Entry([string]$Source, [string]$Destination) {
        if ($env:ADE_FAILURE -and $Source -ceq (Join-Path $job.workRoot 'next')) {
          if ($env:ADE_FAILURE -eq 'rollback') {
            [IO.Directory]::Move((Join-Path $job.workRoot 'previous'), (Join-Path (Split-Path $job.workRoot) 'retained-previous'))
          }
          throw 'Directory switch failed'
        }
        & $originalMove $Source $Destination
      }
      Switch-Application $job $prepared
    `,
    ],
    {
      windowsHide: true,
      env: {
        ...process.env,
        ADE_MAINTENANCE: maintenanceFile,
        ADE_HELPER: job.helperDirectory,
        ADE_FAILURE: mode,
      },
      timeout: 20_000,
    }
  )
}

async function fixture(t, overrides = {}, buildExecutable) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'velaros-update-中文 spaces-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }))
  const appDir = join(root, 'Installed App')
  const userDataDir = join(root, 'User Data')
  const jobId = randomUUID()
  const helper = join(root, `velaros-update-helper-${jobId}`)
  const workRoot = join(root, `.velaros-update-${jobId}`)
  await Promise.all([
    mkdir(join(appDir, 'resources'), { recursive: true }),
    mkdir(join(appDir, 'data'), { recursive: true }),
    mkdir(userDataDir),
    mkdir(helper),
    mkdir(workRoot),
  ])
  const manifest = {
    schema: 2,
    appId: 'com.velaros.fixture',
    version: '1.0.0',
    executable: 'Example App.exe',
    entries: ['Example App.exe', 'resources', 'obsolete.dll', 'windows-update-manifest.json'],
  }
  await Promise.all([
    writeFile(join(appDir, 'Example App.exe'), 'old exe'),
    writeFile(join(appDir, 'resources/app.asar'), 'old asar'),
    writeFile(join(appDir, 'obsolete.dll'), 'old dll'),
    writeFile(join(appDir, 'Uninstall Example App.exe'), 'uninstaller'),
    writeFile(join(appDir, 'user-note.txt'), 'keep this'),
    writeFile(join(appDir, 'data', 'history.json'), 'installed data'),
    writeFile(join(appDir, 'windows-update-manifest.json'), JSON.stringify(manifest)),
    writeFile(join(userDataDir, 'conversations.json'), 'my conversations'),
  ])
  const zip = new JSZip()
  const executable = buildExecutable ? await buildExecutable(root) : Buffer.from('new exe')
  zip.file('Example App.exe', executable)
  zip.file('resources/app.asar', 'new asar')
  zip.file(
    'windows-update-manifest.json',
    JSON.stringify({
      ...manifest,
      version: '1.0.1',
      entries: manifest.entries.filter((name) => name !== 'obsolete.dll'),
      ...overrides,
    })
  )
  const archive = join(root, 'update.zip')
  await writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }))
  const job = {
    schema: 1,
    jobId,
    helperDirectory: helper,
    workRoot,
    appDir,
    userDataDir,
    archive,
    sha512: await digest(archive, 'sha512', 'base64'),
    appId: manifest.appId,
    executable: manifest.executable,
    version: '1.0.1',
    pid: process.pid,
    restart: false,
  }
  return { root, job, helper, executable }
}

test('Electron writes the staged app.asar as a physical file', async (t) => {
  const { root, job, helper } = await fixture(t)
  const input = join(root, 'prepare-job.json')
  await writeFile(input, JSON.stringify(job))
  const script = `
    const fs = require('original-fs')
    const [worker, input] = process.argv.slice(1)
    const job = JSON.parse(fs.readFileSync(input, 'utf8'))
    require(worker).prepare(job, job.helperDirectory).catch(error => {
      console.error(error)
      process.exitCode = 1
    })
  `
  await promisify(execFile)(
    require('electron'),
    ['-e', script, workerPath, input],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30_000 }
  )
  const prepared = JSON.parse(await readFile(join(helper, 'prepared.json'), 'utf8'))
  assert.equal(prepared.jobId, job.jobId)
  assert.equal(await readFile(join(job.workRoot, 'next/resources/app.asar'), 'utf8'), 'new asar')
})

async function buildRelaunchProbe(root) {
  const source = join(root, 'LaunchProbe.cs')
  const executable = join(root, 'LaunchProbe.exe')
  await writeFile(
    source,
    `using System;
using System.IO;
class LaunchProbe {
  static void Main(string[] arguments) {
    var ledger = Environment.GetEnvironmentVariable("UPDATE_RELAUNCH_LEDGER");
    File.WriteAllLines(ledger + ".tmp", arguments);
    File.Move(ledger + ".tmp", ledger);
  }
}`
  )
  await promisify(execFile)(
    join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Add-Type -Path $env:UPDATE_PROBE_SOURCE -OutputAssembly $env:UPDATE_PROBE_EXE -OutputType WindowsApplication',
    ],
    {
      windowsHide: true,
      env: { ...process.env, UPDATE_PROBE_SOURCE: source, UPDATE_PROBE_EXE: executable },
    }
  )
  return readFile(executable)
}

async function readReceipt(job) {
  const resultPath = join(job.userDataDir, `windows-update-result-${job.jobId}.json`)
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(resultPath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await delay(50)
    }
  }
  let diagnostic = ''
  try {
    diagnostic = await readFile(join(job.helperDirectory, 'helper-error.json'), 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const facts = await Promise.allSettled([
    readFile(join(job.helperDirectory, 'terminal.json'), 'utf8'),
    readFile(join(job.helperDirectory, `observer-ready-${job.jobId}.json`), 'utf8'),
  ])
  throw new Error(
    `Windows update completion receipt was not published. ${diagnostic} ${JSON.stringify(facts)}`
  )
}

test('archive update replaces Electron files while preserving user data, uninstaller and extra files', {
  skip: !powershell,
}, async (t) => {
  const { job, helper } = await fixture(t)
  await prepare(job, helper)
  const dataFile = join(job.appDir, 'data', 'history.json')
  const before = await stat(dataFile, { bigint: true })
  await switchApplication(job)
  const backup = join(job.workRoot, 'previous')
  assert.equal(await readFile(join(job.appDir, job.executable), 'utf8'), 'new exe')
  assert.equal(await readFile(join(job.appDir, 'resources/app.asar'), 'utf8'), 'new asar')
  assert.equal(await readFile(join(job.appDir, 'Uninstall Example App.exe'), 'utf8'), 'uninstaller')
  assert.equal(await readFile(join(job.appDir, 'user-note.txt'), 'utf8'), 'keep this')
  assert.equal(await readFile(dataFile, 'utf8'), 'installed data')
  assert.equal((await stat(dataFile, { bigint: true })).ino, before.ino)
  await assert.rejects(stat(join(backup, 'data')), { code: 'ENOENT' })
  assert.equal(
    await readFile(join(job.userDataDir, 'conversations.json'), 'utf8'),
    'my conversations'
  )
  await assert.rejects(readFile(join(job.appDir, 'obsolete.dll')), { code: 'ENOENT' })
})

test('update archives and manifests cannot claim the installation data directory', async (t) => {
  const { job, helper } = await fixture(t, { entries: ['Data'] })
  assert.throws(() => validateEntry('DATA/history.json'), /Unsafe Windows update entry/u)
  await assert.rejects(prepare(job, helper), /Unsafe Windows update entry/u)
  assert.equal(await readFile(join(job.appDir, 'data', 'history.json'), 'utf8'), 'installed data')
})

test('an installation with the old uninstaller requires Setup before archive updates', async (t) => {
  const { job, helper } = await fixture(t)
  const file = join(job.appDir, 'windows-update-manifest.json')
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...manifest, schema: 1 }))
  await assert.rejects(prepare(job, helper), /Install Windows Setup/u)
  assert.equal(await readFile(join(job.appDir, 'data', 'history.json'), 'utf8'), 'installed data')
})

test('failed directory switch rolls the old application back', { skip: !powershell }, async (t) => {
  const { job, helper } = await fixture(t)
  await prepare(job, helper)
  await assert.rejects(switchApplication(job, 'replace'), /Directory switch failed/u)
  assert.equal(await readFile(join(job.appDir, job.executable), 'utf8'), 'old exe')
  assert.equal(await readFile(join(job.appDir, 'resources/app.asar'), 'utf8'), 'old asar')
  assert.equal(await readFile(join(job.appDir, 'data', 'history.json'), 'utf8'), 'installed data')
})

test('a failed rollback preserves the install error and the previous files', {
  skip: !powershell,
}, async (t) => {
  const { root, job, helper } = await fixture(t)
  await prepare(job, helper)
  await assert.rejects(
    switchApplication(job, 'rollback'),
    /Directory switch failed[\s\S]*rollback\s+(?:\|\s*)?failed/u
  )
  assert.equal(await readFile(join(root, 'retained-previous', job.executable), 'utf8'), 'old exe')
  assert.equal(
    await readFile(join(job.workRoot, 'next', 'data', 'history.json'), 'utf8'),
    'installed data'
  )
  assert.equal(
    await readFile(join(job.userDataDir, 'conversations.json'), 'utf8'),
    'my conversations'
  )
})

test('preparation rejects a foreign helper and preserves an existing stage', async (t) => {
  const { job, helper } = await fixture(t)
  await assert.rejects(prepare(job, job.userDataDir), /Invalid Windows update job/u)
  const stage = join(job.workRoot, 'next')
  await mkdir(stage)
  const existing = join(stage, 'previous-stage.txt')
  await writeFile(existing, 'keep')
  await assert.rejects(prepare(job, helper), { code: 'EEXIST' })
  assert.equal(await readFile(existing, 'utf8'), 'keep')
})

test('rejects corrupt archives, wrong product, and wrong version', async (t) => {
  const first = await fixture(t)
  await assert.rejects(
    prepare({ ...first.job, sha512: Buffer.alloc(64).toString('base64') }, first.helper),
    /checksum/u
  )
  const wrong = await fixture(t, { appId: 'another.product' })
  await assert.rejects(prepare(wrong.job, wrong.helper), /different application/u)
  const version = await fixture(t, { version: '9.0.0' })
  await assert.rejects(prepare(version.job, version.helper), /version mismatch/u)
})

test('rejects traversal, Windows aliases, links and application-local user data', async (t) => {
  for (const name of [
    '../escape',
    '/absolute',
    'C:/escape',
    'one\\two',
    'NUL.txt',
    'con',
    'file:stream',
    'file.',
    'file ',
  ])
    assert.throws(() => validateEntry(name))
  assert.throws(() => validateEntry('link', 0o120777 << 16))
  const { job, helper } = await fixture(t)
  await assert.rejects(prepare({ ...job, userDataDir: job.appDir }, helper), /independent/u)
  const nestedUserData = join(job.workRoot, 'user-data')
  await mkdir(nestedUserData)
  await assert.rejects(prepare({ ...job, userDataDir: nestedUserData }, helper), /independent/u)
})

test('the native helper rejects modified staging', { skip: !powershell }, async (t) => {
  const { job, helper } = await fixture(t)
  await prepare(job, helper)
  await writeFile(join(job.workRoot, 'next/resources/app.asar'), 'changed')
  await assert.rejects(switchApplication(job), /modified/u)
  assert.equal(await readFile(join(job.appDir, job.executable), 'utf8'), 'old exe')
})

// The native handoff uses a real Windows Process handle; ZIP and rollback checks above stay portable.
test('detached updater waits for its parent to exit before applying an update', {
  timeout: 30_000,
  skip: process.platform !== 'win32',
}, async (t) => {
  const { job, helper } = await fixture(t)
  const parentExecutable = join(job.appDir, job.executable)
  await copyFile(process.execPath, parentExecutable)
  const parent = spawn(parentExecutable, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => {
    if (parent.exitCode === null) parent.kill()
  })
  await once(parent, 'spawn')
  job.pid = parent.pid
  await prepare(job, helper)
  await writeFile(join(helper, 'job.json'), JSON.stringify({ ...job, installOnExit: true }))
  await writeFile(join(job.userDataDir, 'windows-update-owner.json'), JSON.stringify(job))
  const worker = spawn(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      maintenanceFile,
      'watch',
      helper,
    ],
    { cwd: helper, stdio: ['ignore', 'ignore', 'pipe'] }
  )
  let error = ''
  worker.stderr.on('data', (data) => {
    error += data.toString()
  })
  t.after(() => {
    if (worker.exitCode === null) worker.kill()
  })
  const completed = once(worker, 'exit')
  const ready = join(helper, `observer-ready-${job.jobId}.json`)
  let receipt
  const deadline = Date.now() + 8_000
  while (!receipt && Date.now() < deadline && worker.exitCode === null) {
    try {
      receipt = JSON.parse(await readFile(ready, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (!receipt) await delay(50)
  }
  assert.equal(receipt?.workerPid, worker.pid, error)
  assert.ok((await stat(parentExecutable)).size > 1024)
  parent.kill()
  const [code] = await completed
  assert.equal(code, 0, error)
  assert.equal(await readFile(join(job.appDir, job.executable), 'utf8'), 'new exe')
  const result = await readReceipt(job)
  assert.equal(result.success, true)
  assert.equal(result.workerExited, true)
  assert.equal(result.jobId, job.jobId)
  assert.equal(dirname(result.workRoot), dirname(job.appDir))
})

for (const action of ['close', 'install', 'replace', 'cancel', 'relaunch', 'reopen']) {
  const expectsRelaunch = action === 'relaunch' || action === 'reopen'
  test(action === 'cancel'
    ? 'prepared Windows updater cancels only after its worker exits'
    : action === 'reopen'
      ? 'a new Windows process hands its launch to the pending update'
      : action === 'relaunch'
        ? 'launch during shutdown opens the updated executable with the requested path'
        : `prepared Windows updater applies on ${action} without another download`, {
    timeout: 30_000,
    skip: process.platform !== 'win32',
  }, async (t) => {
    const { root, job, executable } = await fixture(
      t,
      {},
      expectsRelaunch ? buildRelaunchProbe : undefined
    )
    const relaunchLedger = join(root, 'relaunch-arguments.txt')
    const requestedPath = join(root, 'project with spaces')
    if (expectsRelaunch) await mkdir(requestedPath)
    const temporaryAlias = join(root, 'temporary-alias')
    await symlink(root, temporaryAlias, 'junction')
    const parentExecutable = join(job.appDir, job.executable)
    await copyFile(process.execPath, parentExecutable)
    const parentFile = join(root, 'parent.mjs')
    await build({
      stdin: {
        contents: `
          import { readFile } from 'node:fs/promises'
          import { join } from 'node:path'
          import { deferWindowsStartupDuringUpdate, WindowsArchiveUpdater } from './src/main/updates/WindowsArchiveUpdater.ts'
          const options = JSON.parse(process.env.UPDATE_OPTIONS)
          if (process.env.UPDATE_ACTION === 'startup') {
            if (!deferWindowsStartupDuringUpdate(options, [process.env.UPDATE_REQUESTED_PATH])) {
              throw new Error('The new instance did not hand its launch to the active update')
            }
            process.disconnect()
            process.exit(0)
          }
          const updater = new WindowsArchiveUpdater(options)
          updater.autoInstallOnAppQuit = true
          updater.autoRunAppAfterInstall = false
          updater.on('error', (error) => { console.error(error); process.exit(1) })
          await updater.recovery
          if (process.env.UPDATE_ACTION === 'recover') {
            process.send({ recovered: true })
            process.disconnect()
          } else {
          const downloadOptions = { updateInfoAndProvider: {
            info: { version: '1.0.1' },
            provider: { resolveFiles: () => [{ url: new URL('https://updates.test/update.zip'), info: { sha512: process.env.UPDATE_SHA512 } }] }
          } }
          await updater.doDownloadUpdate(downloadOptions)
          let task = JSON.parse(await readFile(join(options.userDataDirectory, 'windows-update-owner.json'), 'utf8'))
          let previousTask
          if (process.env.UPDATE_ACTION === 'replace') {
            previousTask = task
            await updater.doDownloadUpdate(downloadOptions)
            task = JSON.parse(await readFile(join(options.userDataDirectory, 'windows-update-owner.json'), 'utf8'))
          }
          if (process.env.UPDATE_ACTION === 'cancel') await updater.cancelPreparedUpdate()
          process.send({ downloaded: true, task, previousTask })
          process.once('message', (action) => {
            if (action === 'relaunch' && !updater.deferRelaunch(options.executable, [process.env.UPDATE_REQUESTED_PATH])) {
              throw new Error('The prepared update did not accept the launch during shutdown')
            }
            if (action === 'install') updater.quitAndInstall(true, false)
            else process.exit(0)
          })
          }
        `,
        resolveDir: process.cwd(),
        loader: 'ts',
      },
      outfile: parentFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      plugins: [
        {
          name: 'update-app-host',
          setup(builder) {
            builder.onResolve({ filter: /^electron-updater(\/|$)/ }, (args) => ({
              path: args.path,
              namespace: 'update-host',
            }))
            builder.onLoad({ filter: /.*/, namespace: 'update-host' }, (args) => ({
              contents:
                args.path === 'electron-updater'
                  ? `
              import { EventEmitter } from 'node:events'
              import { createRequire } from 'node:module'
              const { SemVer } = createRequire(${JSON.stringify(import.meta.url)})('semver')
              export class AppUpdater extends EventEmitter {
                app = { version: process.env.UPDATE_VERSION || '1.0.0', quit: () => process.exit(0), onQuit: (handler) => process.on('exit', () => handler(0)) }
                currentVersion = new SemVer(this.app.version)
                async executeDownload(options) { await options.done({ downloadedFile: process.env.UPDATE_ARCHIVE }); return [] }
                dispatchUpdateDownloaded(event) { this.emit('update-downloaded', event) }
                dispatchError(error) { this.emit('error', error) }
              }
            `
                  : 'export class ElectronHttpExecutor {}',
              loader: 'js',
            }))
          },
        },
      ],
    })
    const startParent = (nextAction, version = '1.0.0') =>
      spawn(
        ['startup', 'recover'].includes(nextAction) ? process.execPath : parentExecutable,
        [parentFile],
        {
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: {
            ...process.env,
            TMPDIR: temporaryAlias,
            TMP: temporaryAlias,
            TEMP: temporaryAlias,
            UPDATE_ACTION: nextAction,
            UPDATE_VERSION: version,
            UPDATE_RELAUNCH_LEDGER: relaunchLedger,
            UPDATE_REQUESTED_PATH: requestedPath,
            UPDATE_ARCHIVE: job.archive,
            UPDATE_SHA512: job.sha512,
            UPDATE_OPTIONS: JSON.stringify({
              appId: job.appId,
              executable: join(job.appDir, job.executable),
              maintenanceFile,
              workerFile: workerPath,
              userDataDirectory: job.userDataDir,
            }),
          },
        }
      )
    const parent = startParent(action)
    let error = ''
    parent.stderr.on('data', (bytes) => {
      error += bytes.toString()
    })
    t.after(() => {
      if (parent.exitCode === null) parent.kill()
    })
    const exited = once(parent, 'exit')
    const downloaded = await Promise.race([
      once(parent, 'message').then(([message]) => message),
      exited.then(([code]) => {
        throw new Error(`Updater parent exited early (${code}): ${error}`)
      }),
    ])
    assert.equal(downloaded.downloaded, true)
    const task = downloaded.task
    const retired =
      action === 'replace' ? downloaded.previousTask : action === 'cancel' ? task : null
    if (retired) {
      await assert.rejects(readFile(join(retired.helperDirectory, 'job.json')), {
        code: 'ENOENT',
      })
      await assert.rejects(readdir(retired.workRoot), { code: 'ENOENT' })
    }
    if (action !== 'cancel')
      assert.equal(
        JSON.parse(await readFile(join(task.helperDirectory, 'job.json'), 'utf8')).jobId,
        task.jobId
      )
    assert.ok((await stat(parentExecutable)).size > 1024)
    if (action === 'reopen') {
      const startup = startParent('startup')
      let startupError = ''
      startup.stderr.on('data', (bytes) => {
        startupError += bytes.toString()
      })
      assert.equal((await once(startup, 'exit'))[0], 0, startupError)
    }
    parent.send(action)
    const [code] = await exited
    assert.equal(code, 0, error)
    if (action === 'cancel') {
      await assert.rejects(readFile(join(job.userDataDir, 'windows-update-owner.json')), {
        code: 'ENOENT',
      })
      assert.ok((await stat(parentExecutable)).size > 1024)
      return
    }
    const result = await readReceipt(task)
    assert.equal(result?.success, true, JSON.stringify(result))
    assert.equal(result.workerExited, true)
    assert.equal(result.jobId, task.jobId)
    assert.equal(result.helperDirectory, task.helperDirectory)
    assert.equal(result.workRoot, task.workRoot)
    assert.deepEqual(await readFile(join(job.appDir, job.executable)), executable)
    if (expectsRelaunch) {
      const deadline = Date.now() + 5_000
      let args
      while (Date.now() < deadline) {
        try {
          args = (await readFile(relaunchLedger, 'utf8')).trimEnd().split(/\r?\n/u)
          break
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        await delay(50)
      }
      assert.deepEqual(args, [`--user-data-dir=${job.userDataDir}`, requestedPath])
    }
    assert.equal(
      await readFile(join(job.userDataDir, 'conversations.json'), 'utf8'),
      'my conversations'
    )
    const untouched = join(root, `velaros-update-helper-${randomUUID()}`)
    await mkdir(untouched)
    await writeFile(join(untouched, 'sentinel'), 'preserve')
    if (action === 'close') {
      const resultPath = join(job.userDataDir, `windows-update-result-${task.jobId}.json`)
      await writeFile(resultPath, JSON.stringify({ ...result, jobId: randomUUID() }))
      const rejected = startParent('recover', '1.0.1')
      rejected.stderr.resume()
      assert.equal((await once(rejected, 'exit'))[0], 1)
      assert.equal(
        JSON.parse(await readFile(join(task.helperDirectory, 'job.json'), 'utf8')).jobId,
        task.jobId
      )
      assert.ok((await stat(join(task.workRoot, 'previous', job.executable))).size > 1024)
      await writeFile(resultPath, JSON.stringify(result))
    }
    const successor = startParent('recover', '1.0.1')
    let recoveryError = ''
    successor.stderr.on('data', (bytes) => {
      recoveryError += bytes.toString()
    })
    assert.equal((await once(successor, 'exit'))[0], 0, recoveryError)
    await assert.rejects(readFile(join(task.helperDirectory, 'job.json')), { code: 'ENOENT' })
    await assert.rejects(readdir(task.workRoot), { code: 'ENOENT' })
    await assert.rejects(readFile(join(job.userDataDir, 'windows-update-owner.json')), {
      code: 'ENOENT',
    })
    await assert.rejects(
      readFile(join(job.userDataDir, `windows-update-result-${task.jobId}.json`)),
      { code: 'ENOENT' }
    )
    assert.equal(await readFile(join(untouched, 'sentinel'), 'utf8'), 'preserve')
  })
}
