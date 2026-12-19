import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shareTag, checkTarget, confirmWitness, receiptCode, sameRepository } from '../src/githubWitness'

const tag = shareTag(Buffer.from('Synthetic signed share'))
const repo = { fullName: 'Example/witness', ownerId: 103, id: 789, private: true }
const witness = {
  repo,
  tag,
  releaseId: 10400,
  publishedAt: '2026-12-01T19:21:56Z',
  url: 'https://github.com/Example/witness/releases/tag/' + tag,
}
const expected = receiptCode(witness)
const api = { resolve: async () => repo, verify: async () => witness }

test('receipt checks numeric GitHub identities and the exact tag', async () => {
  assert.equal(expected, 'pavua-gh1:Example/witness:103:789:10400:' + tag)
  assert.equal(await confirmWitness(api, checkTarget(expected, tag), tag), witness)
  for (const id of [2, 3, 4]) {
    const parts = expected.split(':')
    parts[id] = '7000'
    await assert.rejects(confirmWitness(api, checkTarget(parts.join(':'), tag), tag), /differs/)
  }
  assert.throws(() => checkTarget(expected, shareTag(Buffer.from('different'))), /different/)
  assert.throws(() => checkTarget(witness.url, shareTag(Buffer.from('different'))), /different/)
  assert.equal(sameRepository(repo, { ...repo, private: false }), false)
  assert.equal(sameRepository(repo, { ...repo, ownerId: 1001 }), false)
  assert.equal(sameRepository(repo, { ...repo, id: 342 }), false)
  assert.equal(sameRepository(repo, { ...repo, fullName: 'Example/WITNESS' }), true)
})

test('reject malformed trusted-channel input before any GitHub request', () => {
  assert.deepEqual(checkTarget(witness.url, tag), { fullName: repo.fullName })
  assert.deepEqual(checkTarget(repo.fullName, tag), { fullName: repo.fullName })
  for (const bad of [
    'user/..',
    'user/.',
    'user/repo.git',
    'org/name/extra',
    'repo',
    'owner/repo#frag',
    'owner/repo?query',
    'owner/repo%2fpath',
    '../other',
    'https://token@github.com/Example/witness',
    'https://github.com.example.org/Example/witness',
    'file:///local',
    witness.url + '?token=no',
    expected + ':',
    'x'.repeat(1100),
    ...['', '-1', '0', '01', '1e2', '9007199254740992', 'NaN'].map((n) =>
      expected.replace(':103:', ':' + n + ':')
    ),
  ])
    assert.throws(() => checkTarget(bad, tag))
})

test('a failed live lookup never confirms an offline checkpoint', async () => {
  const offline = {
    ...api,
    verify: async () => {
      throw Error('offline')
    },
  }
  await assert.rejects(confirmWitness(offline, checkTarget(expected, tag), tag), /offline/)
})
