import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  readDamagedChatText,
  readStandaloneChatHistory,
  restoreStandaloneHistoryEntries,
} from '../src/renderer/src/runtime/standaloneChatHistory'

const good = {
  sessionId: 'healthy',
  messages: [{ id: 'm', role: 'user', timestamp: 1, blocks: [{ type: 'text', text: 'hello' }] }],
}
function restore(raw: string) {
  let sequence = 0
  return restoreStandaloneHistoryEntries<Record<string, unknown>>(
    readStandaloneChatHistory(raw).sessions,
    (row) => row,
    (original, id) => ({ sessionId: id ?? `unknown-${++sequence}`, damagedHistory: original })
  )
}

test('unreadable and future project histories survive saving and reopening byte for byte', () => {
  for (const raw of ['{broken', '{ "version": 8, "sessions": [] }']) {
    const initial = restore(raw)
    assert.equal(initial[0]?.damagedHistory, raw)
    assert.deepEqual(readDamagedChatText(initial[0]?.damagedHistory), [])
    assert.deepEqual(restore(JSON.stringify({ version: 2, sessions: [...initial, good] })), [
      ...initial,
      good,
    ])
  }
})

test('isolates unknown content, recovers text and gives duplicate identities independent rows', () => {
  const broken = {
    ...good,
    sessionId: 'bad',
    messages: [
      { ...good.messages[0], blocks: [{ type: 'text', text: 'readable' }, { type: 'future' }] },
    ],
  }
  const restored = restore(
    JSON.stringify({
      version: 2,
      sessions: [good, broken, null, { ...good, sessionId: 'dup' }, { ...good, sessionId: 'dup' }],
    })
  )
  assert.deepEqual(restored[0], good)
  assert.deepEqual(restored[1], { sessionId: 'bad', damagedHistory: broken })
  assert.deepEqual(readDamagedChatText(broken)[0]?.blocks, [{ type: 'text', text: 'readable' }])
  assert.equal(new Set(restored.map((row) => row.sessionId)).size, 5)
  assert.equal(restored[2]?.damagedHistory, null)
  assert.deepEqual(restore(JSON.stringify({ version: 2, sessions: restored })), restored)
})
