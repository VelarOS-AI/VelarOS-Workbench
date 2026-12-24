// 用途：校验 Windows 更新 ZIP 并暂存候选文件，退出后由原生助手接管。
const { createHash } = require('node:crypto')
// Electron must hash and inspect the physical app.asar as a file.
const physicalFs = process.versions.electron ? require('original-fs') : require('node:fs')
const { createReadStream, promises: fs } = physicalFs
const path = require('node:path')
const extractZip = require('extract-zip')

const manifestName = 'windows-update-manifest.json'

async function digest(file, algorithm, encoding, onProgress = () => {}) {
  const hash = createHash(algorithm)
  let transferred = 0
  for await (const bytes of createReadStream(file)) {
    hash.update(bytes)
    transferred += bytes.length
    onProgress(transferred)
  }
  return hash.digest(encoding)
}

function isInside(parent, child) {
  const relative = path.relative(parent, child)
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  )
}

function validateEntry(name, attributes = 0) {
  const parts = name.replace(/\/$/u, '').split('/')
  if (
    !name ||
    name.includes('\\') ||
    parts[0].toLowerCase() === 'data' ||
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        /[<>:"|?*]/u.test(part) ||
        [...part].some((character) => character.charCodeAt(0) < 32) ||
        /[. ]$/u.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)
    ) ||
    ((attributes >>> 16) & 0o170000) === 0o120000
  ) {
    throw new Error(`Unsafe Windows update entry: ${name}`)
  }
}

async function validateJob(job) {
  if (
    !job ||
    job.schema !== 1 ||
    typeof job.jobId !== 'string' ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(job.jobId) ||
    !path.isAbsolute(job.helperDirectory) ||
    path.basename(job.helperDirectory) !== `velaros-update-helper-${job.jobId}` ||
    job.workRoot !== path.join(path.dirname(job.appDir), `.velaros-update-${job.jobId}`) ||
    !path.isAbsolute(job.appDir) ||
    !path.isAbsolute(job.userDataDir) ||
    !path.isAbsolute(job.archive) ||
    path.dirname(job.appDir) === job.appDir ||
    path.basename(job.executable) !== job.executable ||
    !job.executable.endsWith('.exe') ||
    !/^[A-Za-z0-9+/]{86}==$/u.test(job.sha512) ||
    !Number.isSafeInteger(job.pid) ||
    job.pid <= 0 ||
    typeof job.appId !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u.test(job.version)
  ) {
    throw new Error('Invalid Windows update job.')
  }
  const appDir = await fs.realpath(job.appDir)
  const userDataDir = await fs.realpath(job.userDataDir)
  const helperDirectory = await fs.realpath(job.helperDirectory)
  const workRoot = await fs.realpath(job.workRoot)
  if (
    appDir.toLowerCase() !== path.resolve(job.appDir).toLowerCase() ||
    helperDirectory.toLowerCase() !== path.resolve(job.helperDirectory).toLowerCase() ||
    workRoot.toLowerCase() !== path.resolve(job.workRoot).toLowerCase() ||
    isInside(appDir, userDataDir) ||
    isInside(appDir, helperDirectory) ||
    isInside(helperDirectory, appDir) ||
    isInside(helperDirectory, userDataDir) ||
    isInside(workRoot, appDir) ||
    isInside(workRoot, userDataDir)
  ) {
    throw new Error(
      'Application directory must be independent of user data and must not be a link.'
    )
  }
  const executable = await fs.lstat(path.join(appDir, job.executable))
  if (!executable.isFile() || executable.isSymbolicLink())
    throw new Error('Installed executable is invalid.')
}

async function readManifest(directory, job) {
  const manifest = JSON.parse(await fs.readFile(path.join(directory, manifestName), 'utf8'))
  // 旧版卸载器会递归删除程序目录，必须先通过 Setup 更换卸载器。
  if (manifest.schema !== 2) throw new Error('Install Windows Setup to update this installation.')
  if (
    manifest.appId !== job.appId ||
    manifest.executable !== job.executable ||
    !Array.isArray(manifest.entries) ||
    manifest.entries.length === 0 ||
    manifest.entries.some((entry) => typeof entry !== 'string' || path.basename(entry) !== entry)
  ) {
    throw new Error('Windows update belongs to a different application.')
  }
  for (const entry of manifest.entries) validateEntry(entry)
  if (
    !(await fs.stat(path.join(directory, job.executable))).isFile() ||
    !(await fs.stat(path.join(directory, 'resources', 'app.asar'))).isFile()
  ) {
    throw new Error('Windows update is missing application files.')
  }
  return manifest
}

async function inventory(directory, prefix = '', onProgress = () => {}) {
  const files = []
  for (const entry of await fs.readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new Error(`Update contains a link: ${name}`)
    if (entry.isDirectory()) files.push(...(await inventory(directory, name, onProgress)))
    else if (entry.isFile()) {
      files.push([name, await digest(path.join(directory, name), 'sha256', 'hex', onProgress)])
      onProgress()
    } else throw new Error(`Update contains a special file: ${name}`)
  }
  return files.sort(([a], [b]) => a.localeCompare(b))
}

async function prepare(job, helperDir, onProgress = () => {}) {
  let lastProgress = 0
  const report = (phase, percent, step, force = false) => {
    if (!force && Date.now() - lastProgress < 500) return
    lastProgress = Date.now()
    onProgress({ phase, percent, step })
  }
  await validateJob(job)
  const archiveSize = (await fs.stat(job.archive)).size
  report('verifying', 0, undefined, true)
  if (
    (await digest(job.archive, 'sha512', 'base64', (bytes) =>
      report('verifying', (bytes / archiveSize) * 100)
    )) !== job.sha512
  )
    throw new Error('Windows update checksum mismatch.')
  const workRoot = job.workRoot
  const stage = path.join(workRoot, 'next')
  try {
    await fs.mkdir(stage)
    let expandedBytes = 0
    let count = 0
    const names = new Set()
    report('preparing', 0, 'extracting', true)
    let compressedBytes = 0
    await extractZip(job.archive, {
      dir: stage,
      onEntry(entry) {
        validateEntry(entry.fileName, entry.externalFileAttributes)
        expandedBytes += entry.uncompressedSize
        count += 1
        compressedBytes += entry.compressedSize
        report('preparing', Math.min(99, (compressedBytes / archiveSize) * 100), 'extracting')
        const name = entry.fileName.toLowerCase()
        if (
          expandedBytes > 8 * 1024 ** 3 ||
          count > 150_000 ||
          names.has(name) ||
          entry.generalPurposeBitFlag & 1
        ) {
          throw new Error('Invalid or oversized Windows update archive.')
        }
        names.add(name)
      },
    })
    const incoming = await readManifest(stage, job)
    const installed = await readManifest(job.appDir, job)
    if (incoming.version !== job.version) throw new Error('Windows update version mismatch.')
    report('preparing', 0, 'checking-files', true)
    let checked = 0
    const files = await inventory(stage, '', (bytes) => {
      if (bytes === undefined) checked += 1
      report('preparing', Math.min(99, (checked / Math.max(1, count)) * 100), 'checking-files')
    })
    const prepared = {
      jobId: job.jobId,
      workRoot,
      files,
      managedEntries: [...new Set([...incoming.entries, ...installed.entries])],
    }
    await fs.writeFile(path.join(helperDir, 'prepared.json'), JSON.stringify(prepared))
    report('preparing', 100, 'checking-files', true)
    return prepared
  } catch (error) {
    try {
      await fs.rm(stage, { recursive: true, force: true })
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `${error.message}; staging cleanup failed: ${cleanupError.message}`
      )
    }
    throw error
  }
}

module.exports = { digest, prepare, validateEntry }
