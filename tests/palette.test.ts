import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'

const manifest = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'))
const { commands, menus, keybindings } = manifest.contributes
const palette = new Map<string, string>(
  menus.commandPalette.map((item: { command: string; when: string }) => [item.command, item.when])
)

test('only the four everyday actions appear in the unlocked Command Palette', () => {
  assert.equal(palette.size, menus.commandPalette.length, 'duplicate visibility rules')
  const names = new Map<string, string>(
    commands.map((item: { command: string; title: string }) => [item.command, item.title])
  )
  for (const id of palette.keys()) assert.ok(names.has(id), id)
  // VS Code implicitly shows commands that have no commandPalette entry.
  assert.deepEqual([...names].filter(([id]) => palette.get(id) !== 'false').sort(), [
    ['pavua.browser', 'Open History'],
    ['pavua.settings', 'Settings'],
    ['pavua.start', 'Start Recording'],
    ['pavua.stop', 'Stop Recording'],
    ['pavua.verifyShare', 'Verify Shared History'],
  ])
  assert.equal(palette.get('pavua.start'), '!pavua.hasSession && !pavua.profileLocked')
  assert.equal(palette.get('pavua.stop'), 'pavua.hasSession')
  assert.equal(palette.get('pavua.browser'), '!pavua.profileLocked')
  assert.ok(!palette.has('pavua.settings') && !palette.has('pavua.verifyShare'))
})

test('hiding commands leaves editor shortcuts and contextual actions intact', () => {
  for (const binding of keybindings) {
    if (binding.command.startsWith('pavua.intent.')) {
      assert.match(binding.when, /pavua\.recording\b/)
      assert.doesNotMatch(binding.when, /pavua\.hasSession\b/)
    }
  }
  assert.deepEqual(menus['explorer/context'].map((item: { command: string }) => item.command).sort(), [
    'pavua.browser',
    'pavua.verifyShare',
  ])
  assert.equal(menus['editor/title'][0].command, 'pavua.browser')
})
