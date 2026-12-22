// 从固定发行包准备 Workbench 的独立 Agent Python 环境。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { x as extract } from 'tar'

const run = promisify(execFile)
const Release = '20261003'
const Version = '3.12.15'
const Targets = {
  'darwin-arm64': [
    'aarch64-apple-darwin',
    'ad8d0c637c0a36b967b310e2c07254f4d2ca8cabaa7699e55ed6290aceb481a2',
  ],
  'darwin-x64': [
    'x86_64-apple-darwin',
    '562c30864ece2cb1d3e0ad66a1acd498611a47e5a10ce81b99158bef1ccbd355',
  ],
  'linux-arm64': [
    'aarch64-unknown-linux-gnu',
    '6541297dd1798dec8b98c3ad7492808a5b9d1c126801ceb2011e7754cd20d1ce',
  ],
  'linux-x64': [
    'x86_64-unknown-linux-gnu',
    '731af898886c5f821890dc901eca3c651cca8e51fa7308c159d12a1194aeac91',
  ],
  'win32-arm64': [
    'aarch64-pc-windows-msvc',
    'b39c6c3aac8a88ae42fd4f2ca5a832d1e78b55506f33f0498de4dd6fc38b5162',
  ],
  'win32-x64': [
    'x86_64-pc-windows-msvc',
    '6fba7f2ae506facf41d457ea8293c7497910a675c69a4e954875169410a50402',
  ],
}

export function pythonExecutable(root, platform = process.platform) {
  return platform === 'win32'
    ? join(root, 'python', 'python.exe')
    : join(root, 'python', 'bin', 'python3')
}

async function extractPython(root, cache) {
  const target = Targets[`${process.platform}-${process.arch}`]
  if (!target) throw new Error('Unsupported Python runtime platform')
  const [triple, checksum] = target
  await mkdir(cache, { recursive: true })
  const name = `cpython-${Version}+${Release}-${triple}-install_only_stripped.tar.gz`
  const archive = join(cache, name)
  let content = await readFile(archive).catch((error) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!content || createHash('sha256').update(content).digest('hex') !== checksum) {
    if (process.env.VELAROS_OFFLINE_BUILD === '1')
      throw new Error('Missing verified CPython archive: ' + name)
    const temporary = await mkdtemp(join(cache, 'download-'))
    try {
      const downloaded = join(temporary, name)
      await run(
        'curl',
        [
          '--fail',
          '--location',
          '--retry',
          '2',
          '--output',
          downloaded,
          `https://github.com/astral-sh/python-build-standalone/releases/download/${Release}/${encodeURIComponent(name)}`,
        ],
        { timeout: 300_000, maxBuffer: 1024 * 1024 }
      )
      content = await readFile(downloaded)
      if (createHash('sha256').update(content).digest('hex') !== checksum)
        throw new Error('CPython download checksum mismatch')
      await rename(downloaded, archive)
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
  await mkdir(root, { recursive: true })
  await extract({ file: archive, cwd: root, strict: true })
  // 发行资源保留真实文件，避免归档与 Windows 更新的链接边界。
  const expanded = join(root, 'python-copy')
  await cp(join(root, 'python'), expanded, { recursive: true, dereference: true })
  await rm(join(root, 'python'), { recursive: true, force: true })
  await rename(expanded, join(root, 'python'))
  await writeFile(
    join(root, 'python-source.json'),
    JSON.stringify({ release: Release, version: Version, file: name, sha256: checksum }, null, 2) +
      '\n'
  )
}

const requirements = new URL('./python-requirements.txt', import.meta.url)
const verifySource = `import sys, io, tempfile, os
assert sys.version.split()[0] == "${Version}"
with tempfile.TemporaryDirectory() as folder:
    os.environ["MPLCONFIGDIR"] = folder
    import numpy, pandas, matplotlib, openpyxl, PIL.Image, pypdf, docx, pptx, requests, bs4
    matplotlib.use("Agg")
    from matplotlib.figure import Figure
    image = io.BytesIO()
    Figure(figsize=(1,1)).savefig(image, format="png")
    assert PIL.Image.open(image).format == "PNG"
    sheet = io.BytesIO()
    pandas.DataFrame({"x":[1,2]}).to_excel(sheet, engine="openpyxl", index=False)
    assert openpyxl.load_workbook(sheet).active["A3"].value == 2
`

const pipOptions = ['--disable-pip-version-check', '--timeout', '60']
const isolatedEnvironment = { ...process.env, PYTHONPATH: '', PYTHONHOME: '' }

export async function assertPackagedPython(root, platform, arch) {
  const target = Targets[`${platform}-${arch}`]
  if (!target) throw new Error(`Unsupported Python runtime target: ${platform}-${arch}`)
  const source = JSON.parse(await readFile(join(root, 'python-source.json'), 'utf8'))
  const [triple, checksum] = target
  if (
    source.version !== Version ||
    source.release !== Release ||
    source.sha256 !== checksum ||
    source.file !== `cpython-${Version}+${Release}-${triple}-install_only_stripped.tar.gz`
  )
    throw new Error('Packaged Python source does not match the release target')
  const executable = pythonExecutable(root, platform)
  await access(executable)
  await access(join(root, 'requirements.lock.txt'))
  if (platform === process.platform && arch === process.arch) {
    await run(executable, ['-I', '-B', '-c', verifySource], {
      timeout: 90_000,
      env: isolatedEnvironment,
    })
  }
}

export async function prepareWorkbenchPython(cache) {
  const root = join(cache, 'python-runtime')
  const lock = await readFile(requirements)
  const fingerprint = createHash('sha256')
    .update(lock)
    .update(JSON.stringify([Version, Release, Targets[`${process.platform}-${process.arch}`]]))
    .digest('hex')
  try {
    if ((await readFile(join(root, 'version.txt'), 'utf8')) === fingerprint) {
      await assertPackagedPython(root, process.platform, process.arch)
      return root
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  await mkdir(cache, { recursive: true })
  const stage = await mkdtemp(join(cache, '.python-runtime-'))
  const prepared = join(stage, 'prepared')
  try {
    await extractPython(prepared, join(cache, 'python'))
    const wheels = join(cache, 'python-wheels')
    await mkdir(wheels, { recursive: true })
    const file = join(prepared, 'requirements.txt')
    await writeFile(file, lock)
    const pins = ['--only-binary=:all:', '--require-hashes', '-r', file]
    const pip = ['-I', '-m', 'pip', '--isolated']
    const runOptions = { timeout: 900_000, maxBuffer: 8 * 1024 * 1024, env: isolatedEnvironment }
    const executable = pythonExecutable(prepared)
    if (process.env.VELAROS_OFFLINE_BUILD !== '1') {
      await run(
        executable,
        [
          ...pip,
          'download',
          ...pipOptions,
          '--index-url',
          'https://pypi.org/simple',
          '--dest',
          wheels,
          '--cache-dir',
          join(cache, 'pip'),
          ...pins,
        ],
        runOptions
      )
    }
    await run(
      executable,
      [
        ...pip,
        'install',
        ...pipOptions,
        '--no-index',
        '--no-compile',
        '--find-links',
        wheels,
        ...pins,
      ],
      runOptions
    )
    await run(executable, [...pip, 'check'], { ...runOptions, timeout: 30_000 })
    const { stdout } = await run(executable, [...pip, 'freeze'], { ...runOptions, timeout: 30_000 })
    await writeFile(join(prepared, 'requirements.lock.txt'), stdout)
    await assertPackagedPython(prepared, process.platform, process.arch)
    await writeFile(join(prepared, 'version.txt'), fingerprint)

    const previous = join(stage, 'previous')
    let saved = false
    try {
      await rename(root, previous)
      saved = true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    try {
      await rename(prepared, root)
    } catch (error) {
      if (saved) await rename(previous, root)
      throw error
    }
    return root
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
