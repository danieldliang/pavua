import assert from 'node:assert/strict'
import { test } from 'node:test'
import { offerShareActions } from '../src/sharingInstructions'

const action = 'Copy Sharing Instructions'

test('every saved share offers the same recipient instructions with only the two public links', async () => {
  const copies: string[] = []
  for (const canWitness of [true, false]) {
    let selected = false
    const previous = copies.length
    await offerShareActions(
      canWitness,
      async (...buttons) => {
        assert.equal(copies.length, previous)
        assert.equal(buttons[0], 'Done')
        assert.equal(buttons.filter((button) => button === action).length, 1)
        assert.ok(buttons.includes('Copy verification details'))
        assert.equal(buttons.includes('Witness on GitHub…'), canWitness)
        selected = true
        return action
      },
      async (text) => {
        assert.equal(selected, true)
        copies.push(text)
      }
    )
    assert.equal(copies.length, previous + 1)
  }
  const text = copies[0]
  assert.equal(text, copies[1])
  assert.deepEqual(text.match(/https?:\/\/\S+/g), [
    'https://danieldliang.github.io/pavua/',
    'https://github.com/danieldliang/pavua/releases/tag/v2.0.0',
  ])
  assert.match(text, /select the/)
  assert.match(text, /\.pavua-share/)
  assert.match(text, /offline.*pavua-verify-2\.0\.0\.html/)
  assert.match(text, /trusted channel/)
  assert.doesNotMatch(text, /[a-f0-9]{64}|github_pat_|pavua-witness|file:|\\|[\u0000-\u0009\u000b-\u001f]/i)
})

test('dismissal and other actions leave the instructions off the clipboard', async () => {
  for (const response of [undefined, 'Done', 'Copy verification details', 'Witness on GitHub…', 'Other']) {
    const selected = await offerShareActions(
      true,
      async () => response,
      async () => assert.fail('Unexpected clipboard write')
    )
    assert.equal(selected, response)
  }
})
