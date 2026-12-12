import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

const [entry, outfile] = process.argv.slice(2)
const result = await Bun.build({
  entrypoints: [entry],
  outdir: dirname(outfile),
  naming: basename(outfile),
  target: 'node',
  format: 'esm',
  conditions: ['source'],
  external: ['@lydell/node-pty'],
  plugins: [
    {
      name: 'java-source',
      setup(build) {
        build.onResolve({ filter: /\.java\?raw$/u }, ({ importer, path }) => ({
          path: resolve(dirname(importer), path.slice(0, -'?raw'.length)),
          namespace: 'java-source',
        }))
        build.onLoad({ filter: /\.java$/u, namespace: 'java-source' }, async ({ path }) => ({
          contents: await readFile(path, 'utf8'),
          loader: 'text',
        }))
      },
    },
  ],
})
if (!result.success) {
  for (const message of result.logs) console.error(message)
  process.exitCode = 1
}
