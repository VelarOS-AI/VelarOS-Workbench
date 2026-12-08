import test from 'node:test'
import assert from 'node:assert/strict'
import {
  WorkbenchAgentActions,
  workbenchAgentActionInScope,
  workbenchAgentSectionInScope,
} from '../src/shared/workbenchAgent'

test('Workbench agent scopes keep project work in the background and page controls separate', () => {
  assert.equal(workbenchAgentActionInScope('editor.read', 'workspace'), true)
  assert.equal(workbenchAgentActionInScope('debug.start', 'workspace'), true)
  assert.equal(workbenchAgentActionInScope('layout.focusPanel', 'workspace'), false)
  assert.equal(workbenchAgentActionInScope('ui.perform', 'workspace'), false)
  assert.equal(workbenchAgentActionInScope('layout.focusPanel', 'display'), true)
  assert.equal(workbenchAgentSectionInScope('editors', 'workspace'), true)
  assert.equal(workbenchAgentSectionInScope('layout', 'workspace'), false)
  assert.ok(WorkbenchAgentActions['debug.evaluate'])
})
