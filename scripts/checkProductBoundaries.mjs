import { access, readdir, readFile } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))
const sourceRoots = [resolve(rootDir, 'src')]
async function collectSourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []

  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await collectSourceFiles(path)))
    else if (entry.isFile() && extname(entry.name) === '.css') files.push(path)
  }

  return files
}

const failures = []
const rootManifest = JSON.parse(await readFile(resolve(rootDir, 'package.json'), 'utf8'))
for (const section of [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]) {
  if (rootManifest[section]?.['@anthropic-ai/claude-agent-sdk']) {
    failures.push(
      `package.json ${section} bundles Claude Agent SDK; Workbench drives the user's installed claude CLI over its stream-json protocol instead.`
    )
  }
}
for (const sourceRoot of sourceRoots) {
  for (const path of await collectSourceFiles(sourceRoot)) {
    const label = relative(rootDir, path).replaceAll('\\', '/')
    if (!label.startsWith('src/renderer/src/styles/')) {
      failures.push(`${label}: 应用 CSS 必须集中在 src/renderer/src/styles/。`)
    }
  }
}

const allowedSourceDirectories = new Set(['main', 'preload', 'renderer', 'shared'])
for (const entry of await readdir(resolve(rootDir, 'src'), { withFileTypes: true })) {
  if (!entry.isDirectory() || !allowedSourceDirectories.has(entry.name)) {
    failures.push(`src/${entry.name}: 单体源码根只允许 main、preload、renderer、shared 四层。`)
  }
}

try {
  await access(resolve(rootDir, 'packages'))
  failures.push('packages/: 单体 Workbench 不得恢复 package workspace。')
} catch (error) {
  if (error?.code !== 'ENOENT') throw error
}

try {
  await access(resolve(rootDir, 'apps'))
  failures.push('apps/: 仓库本身就是 Workbench，不得再增加应用套层。')
} catch (error) {
  if (error?.code !== 'ENOENT') throw error
}

if (failures.length > 0) {
  console.error('Workbench product boundary check failed:')
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log('Workbench product boundary check passed.')
}
