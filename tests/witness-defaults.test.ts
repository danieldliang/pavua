import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  activePolicy,
  defaultToken,
  exclude,
  inheritPolicy,
  initialDefaults,
  optedOut,
  profileFile,
  validateDefaults,
  type ProfileDefaults,
} from '../src/witnessDefaults'
import { digest } from '../src/continuity'
import { setSecret, newSecret, isSealed } from '../src/secure'

const repo = { fullName: 'fixture/pavua-witness', id: 31, ownerId: 14, private: true }
const auth = { method: 'oauth' as const, repo }
const unlocked: ProfileDefaults = { v: 1, mode: 'on', excluded: [], authorization: auth }
const disabled: ProfileDefaults = { ...initialDefaults(), mode: 'off' }
const a = digest('folder a'),
  b = digest('folder b')
const local = { enabled: false }
const inherited = { enabled: true, inherited: true, repo }
const explicit = { enabled: true, repo }

test('unconfigured profiles never publish and old local defaults inherit only after authorization', () => {
  for (const profile of [initialDefaults(), disabled]) {
    assert.equal(inheritPolicy(local, profile, a), undefined)
    assert.equal(activePolicy(inherited, profile, a), false)
  }
  assert.equal(inheritPolicy(local, unlocked, a), auth)
  assert.equal(activePolicy(local, unlocked, a), false)
  assert.equal(activePolicy(inherited, unlocked, a), true)
})
test('explicit decisions from prior versions survive authorization and profile shutdown', () => {
  const prior = { ...explicit, enabled: false }
  for (const state of [initialDefaults(), unlocked, disabled]) {
    assert.equal(activePolicy(explicit, state, a), true)
    assert.equal(inheritPolicy(explicit, state, a), undefined)
    assert.equal(optedOut(prior, state, a), true)
    assert.equal(inheritPolicy(prior, state, a), undefined)
    assert.equal(activePolicy(prior, state, a), false)
  }
})
test('preemptive opt-out stops pending streams in stale windows and preserves other projects', () => {
  const off = exclude(unlocked, a, true)
  assert.equal(inheritPolicy(local, off, a), undefined)
  assert.equal(activePolicy(inherited, off, a), false)
  assert.equal(activePolicy(explicit, off, a), false)
  assert.equal(activePolicy(inherited, off, b), true)
  const rejoin = exclude(off, a, false)
  assert.equal(activePolicy(inherited, rejoin, a), true)
  assert.equal(inheritPolicy({ ...local, optedOut: true }, rejoin, a), undefined)
  assert.deepEqual(exclude(off, a, true).excluded, [a])
})
test('profile repository pinning rejects replacements, public targets and invalid data', () => {
  for (const other of [
    { ...repo, id: 2 },
    { ...repo, ownerId: 3 },
    { ...repo, fullName: 'other/pavua-witness' },
  ]) {
    const pinned = { ...inherited, repo: other }
    assert.equal(activePolicy(pinned, unlocked, a), false)
    assert.throws(() => inheritPolicy(pinned, unlocked, a), /another pinned/)
  }
  for (const invalid of [
    { ...repo, private: false },
    { ...repo, id: -1 },
    { ...repo, fullName: 'other/wrong' },
  ])
    assert.throws(() => validateDefaults({ ...unlocked, authorization: { ...auth, repo: invalid } }))
  assert.throws(() => validateDefaults({ ...unlocked, authorization: undefined }))
  assert.throws(() => validateDefaults({ ...unlocked, excluded: ['invalid'] }))
  assert.notEqual(defaultToken(a, repo), defaultToken(b, repo))
  assert.notEqual(defaultToken(a, repo), defaultToken(a, { ...repo, id: 70 }))
})
test('encrypted profile choices survive restart and reject conflicting writers and different signing identities', (t) => {
  const base = fs.mkdtempSync(path.resolve('profile-policy-'))
  t.after(() => {
    setSecret()
    fs.rmSync(base, { recursive: true, force: true })
  })
  setSecret(newSecret())
  const first = profileFile(base)
  const stale = profileFile(base)
  first.write(unlocked)
  assert.deepEqual(profileFile(base).data, unlocked)
  assert.throws(() => stale.write(disabled), /another window/)
  const current = profileFile(base)
  current.write(exclude(current.data, a, true))
  assert.equal(activePolicy(inherited, profileFile(base).data, a), false)
  const file = path.join(base, fs.readdirSync(base)[0])
  const contents = fs.readFileSync(file)
  assert.ok(isSealed(contents))
  assert.equal(contents.includes(repo.fullName), false)
  setSecret(newSecret())
  assert.throws(() => profileFile(base))
})

test(
  'profile authorization, offline queue, opt-out and revocation with both sign-in methods',
  { skip: process.platform !== 'win32' },
  () => {
    const run = spawnSync(process.execPath, ['scripts/test-witness-settings.cjs'], {
      encoding: 'utf8',
      timeout: 60000,
    })
    assert.equal(run.status, 0, run.stderr || run.error?.message)
    assert.match(run.stdout, /settings · oauth/)
    assert.match(run.stdout, /settings · token/)
  }
)
