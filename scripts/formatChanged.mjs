// Format the current change set without rewriting unrelated source files.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const changed = execFileSync('git', ['diff', '--diff-filter=ACMR', '--name-only', 'HEAD', '-z'], {
  cwd: root,
  encoding: 'utf8',
})
const added = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
  cwd: root,
  encoding: 'utf8',
})
const files = [...new Set((changed + added).split('\0').filter(Boolean))].filter((file) =>
  /\.(?:[cm]?js|tsx?|jsonc?|css)$/u.test(file)
)
const biome = resolve(root, 'node_modules/@biomejs/biome/bin/biome')
for (let offset = 0; offset < files.length; offset += 100) {
  execFileSync(
    process.execPath,
    [
      biome,
      'format',
      '--write',
      '--no-errors-on-unmatched',
      '--',
      ...files.slice(offset, offset + 100),
    ],
    { cwd: root, stdio: 'inherit' }
  )
}
