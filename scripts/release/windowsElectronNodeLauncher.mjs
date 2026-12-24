// 用途：编译 Windows Node 命令行入口，实际 JavaScript 由同一安装中的 Electron 执行。
import { execFile } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export const windowsNodeLauncherPath = 'app.asar.unpacked/node_modules/node-win-x64/bin/node.exe'

export async function buildWindowsElectronNodeLauncher(repository, resources) {
  const windows = process.env.SystemRoot
  if (process.platform !== 'win32' || !windows || !isAbsolute(windows))
    throw new Error('Windows Node 启动器需要 Windows .NET Framework 工具链')
  const directory = join(resources, 'electron-node')
  await mkdir(directory, { recursive: true })
  const { version } = JSON.parse(
    await readFile(join(repository, 'node_modules/electron/package.json'), 'utf8')
  )
  await writeFile(join(directory, 'electron-version.txt'), `${version}\n`)
  const executable = resolve(resources, windowsNodeLauncherPath)
  await mkdir(dirname(executable), { recursive: true })
  await exec(
    join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      `/out:${executable}`,
      join(repository, 'resources/runtime/windows-node-launcher.cs'),
    ],
    { windowsHide: true, timeout: 30_000 }
  )
  return executable
}

export async function verifyPackagedWindowsNode(executable) {
  const temporary = await mkdtemp(join(tmpdir(), 'velaros-electron-cli-'))
  try {
    const preload = join(temporary, 'startup.mjs')
    const child = join(temporary, 'child.cjs')
    await writeFile(preload, 'process.env.VELAROS_BOOT_PROBE = String(process.pid)')
    await writeFile(child, 'process.send(process.env.VELAROS_BOOT_PROBE === String(process.pid))')
    const { stdout } = await exec(
      executable,
      [
        '-e',
        `const assert = require('node:assert/strict');
       const { fork } = require('node:child_process');
       assert.equal(process.env.VELAROS_BOOT_PROBE, String(process.pid));
       const child = fork(process.argv[1], [], { execArgv: [] });
       child.on('message', value => { assert.equal(value, true); console.log(process.versions.node); });
       child.on('exit', code => { if (code !== 0) process.exitCode = 1; });`,
        child,
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${JSON.stringify(pathToFileURL(preload).href)}`,
        },
        timeout: 15_000,
        windowsHide: true,
      }
    )
    const node = stdout.trim()
    assert(node, 'Electron Node probe did not report its runtime version')
    assert.match(node, /^\d+\.\d+\.\d+$/u)
    return node
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** 走发行 npm 的 install 生命周期，用 Electron 头文件构建并加载一个 V8 扩展。 */
export async function verifyWindowsNativeNpm(executable, npmCli) {
  const temporary = await mkdtemp(join(tmpdir(), 'velaros-electron-addon-'))
  try {
    const vendor = join(temporary, 'fixture')
    const nodeGyp = resolve(dirname(npmCli), '../node_modules/node-gyp/bin/node-gyp.js')
    await mkdir(vendor)
    await writeFile(
      join(temporary, 'package.json'),
      JSON.stringify({
        name: 'velaros-native-npm-probe',
        version: '1.0.0',
        dependencies: { 'native-probe': 'file:./fixture' },
      })
    )
    await writeFile(
      join(vendor, 'package.json'),
      JSON.stringify({
        name: 'native-probe',
        version: '1.0.0',
        gypfile: true,
        scripts: { install: `node "${nodeGyp.replaceAll('\\', '/')}" rebuild` },
      })
    )
    await writeFile(
      join(vendor, 'binding.gyp'),
      JSON.stringify({
        targets: [{ target_name: 'probe', sources: ['probe.cc'], win_delay_load_hook: 'true' }],
      })
    )
    await writeFile(
      join(vendor, 'probe.cc'),
      `
#include <node.h>
static void Initialize(v8::Local<v8::Object> exports) {
  auto* isolate = v8::Isolate::GetCurrent();
  exports->Set(isolate->GetCurrentContext(), v8::String::NewFromUtf8Literal(isolate, "value"),
               v8::Integer::New(isolate, 42)).Check();
}
NODE_MODULE(NODE_GYP_MODULE_NAME, Initialize)
`
    )
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^path$/iu.test(key))
    )
    const options = {
      cwd: temporary,
      env: {
        ...env,
        PATH: [dirname(executable), process.env.PATH].filter(Boolean).join(delimiter),
        NODE_OPTIONS: '',
      },
      timeout: 180_000,
      windowsHide: true,
    }
    await exec(
      executable,
      [
        npmCli,
        'install',
        '--no-audit',
        '--no-fund',
        '--install-links',
        '--ignore-scripts=false',
        '--dangerously-allow-all-scripts',
      ],
      options
    )
    const { stdout } = await exec(
      executable,
      ['-p', 'require("./node_modules/native-probe/build/Release/probe.node").value'],
      options
    )
    assert.equal(stdout.trim(), '42')
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
