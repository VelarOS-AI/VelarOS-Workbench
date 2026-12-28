import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'bun:test'
import { typeScriptProjects } from '@velaros-ai/capabilities/project'

import { ExternalLanguageResults } from '../src/main/workspace/language/ExternalLanguageResults'
import { StandaloneConversationRuns } from '../src/renderer/src/runtime/StandaloneConversationRuns'
import {
  buildIdentifierRenameChanges,
  buildIdentifierSelectionRanges,
} from '../src/renderer/src/components/editor/editorLanguageSupport'

void test('external edits and jumps share URI, workspace and coordinate rules', () => {
  const root = process.cwd()
  const file = join(root, 'a b.ts')
  const valid = pathToFileURL(file).href
  const range = { start: { line: 1, character: 3 }, end: { line: 1, character: 5 } }
  const results = new ExternalLanguageResults({
    isAllowedProjectPath: (_, path) =>
      typeScriptProjects.paths.canonical(path) === typeScriptProjects.paths.canonical(file),
    toProjectRelativePath: () => 'a b.ts',
  })
  const mapped = results.mapExternalLocation(root, { uri: valid, range })
  assert.equal(mapped?.line, 2)
  assert.equal(mapped?.column, 4)
  for (const uri of [
    pathToFileURL(join(root, '..', 'a b.ts')).href,
    valid.replace('file:', 'untitled:'),
  ]) {
    assert.equal(results.mapExternalLocation(root, { uri, range }), null)
    const edit = { range, newText: 'ok' }
    assert.deepEqual(
      results.mapExternalWorkspaceEdit(root, { changes: { [uri]: [edit], [valid]: [edit] } }),
      [{ path: 'a b.ts', edits: [{ range: mapped?.range, newText: 'ok' }] }]
    )
  }
})
void test('rename and multi-selection agree on identifier boundaries', () => {
  const input = 'foo foo2 $foo\nfoo'
  const changes = buildIdentifierRenameChanges(input, 'foo', 'bar')
  const ranges = buildIdentifierSelectionRanges(input, 'foo')
  assert.deepEqual(
    changes.map(({ from, to }) => [from, to]),
    [
      [0, 3],
      [14, 17],
    ]
  )
  assert.deepEqual(
    ranges.map(({ from, to }) => [from, to]),
    [
      [0, 3],
      [14, 17],
    ]
  )
})
void test('reloaded adapter cannot remove a newer run and terminal signals settle once', async () => {
  const runs = new StandaloneConversationRuns()
  const input = {
    projectRoot: 'root',
    sessionId: 's',
    inputId: 'input',
    sessionOwner: { projectRoot: 'root', sessionId: 's', controller: new AbortController() },
    scope: { turnId: 't', runId: 'r' },
    streamId: null,
    lastSequence: 0,
    goalMode: false,
  }
  const previous = runs.start(input)
  const reloaded = new StandaloneConversationRuns(runs.entries)
  const next = reloaded.start({ ...input, inputId: 'next' })
  runs.finish(previous, 'aborted')
  runs.finish(previous, 'error')
  assert.equal(await previous.terminalSettlement, 'aborted')
  assert.equal(reloaded.get('root', 's'), next)
  reloaded.finish(next, 'done')
  assert.equal(runs.get('root', 's'), null)
})
