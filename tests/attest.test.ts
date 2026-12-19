import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { CertificateRevocationList } from 'pkijs'
import { authority, freeRevocations } from '../src/attestRoots'
import { checkFreeTSA, checkGitHubBundle } from '../src/attest'

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const hex = 'ab'.repeat(32)
const tag = 'pavua-v1-' + hex
const freeError = /FreeTSA timestamp/
const githubError = /GitHub release attestation/

test('independent verifier roots authenticate two separate chains and the pinned timestamp signers', () => {
  const x509 = (key: keyof typeof authority) => new X509Certificate(Buffer.from(authority[key], 'base64'))
  const root = x509('githubRoot'),
    free = x509('freeRoot')
  assert.equal(digest(root.raw), 'dc64d3af9fd46dd840486935c903986d06edd35788769696d2f145d38b7f7887')
  assert.equal(digest(free.raw), 'a6379e7cecc05faa3cbf076013d745e327bbbaa38c0b9af22469d4701d18aabc')
  for (const [child, parent] of [
    ['githubRoot', 'githubRoot'],
    ['githubIssuer', 'githubRoot'],
    ['githubSubIssuer', 'githubIssuer'],
    ['githubClockIssuer', 'githubRoot'],
    ['githubClock', 'githubClockIssuer'],
    ['freeRoot', 'freeRoot'],
    ['freeClock', 'freeRoot'],
  ] as const) {
    const target = x509(child),
      issuer = x509(parent)
    assert.equal(target.issuer, issuer.subject)
    assert.ok(issuer.ca && target.verify(issuer.publicKey))
  }
  for (const leaf of ['githubClock', 'freeClock'] as const) {
    assert.ok(!x509(leaf).ca)
    assert.deepEqual(x509(leaf).keyUsage, ['1.3.6.1.5.5.7.3.8'])
  }
  assert.notEqual(root.fingerprint256, free.fingerprint256)
})

test('FreeTSA revocation snapshot applies to the active signer and is signed by the selected authority', async () => {
  const { Certificate } = await import('pkijs')
  const read = (s: string) => new Uint8Array(Buffer.from(s, 'base64')).buffer
  const root = Certificate.fromBER(read(authority.freeRoot))
  const tsa = Certificate.fromBER(read(authority.freeClock))
  const crl = CertificateRevocationList.fromBER(read(freeRevocations))
  assert.ok(await crl.verify({ issuerCertificate: root }))
  assert.ok(!crl.isCertificateRevoked(tsa))
  assert.ok(crl.thisUpdate.value.getTime() <= Date.UTC(2026, 11, 18))
  assert.ok(crl.nextUpdate && crl.nextUpdate.value.getTime() > Date.UTC(2026, 11, 18))
})

test('a timestamp must use the supported RFC 3161 response and one bounded canonical DER document', async () => {
  for (const input of [
    '',
    Buffer.alloc(32769).toString('base64'),
    'Zg',
    'YQ==\n',
    'a'.repeat(128),
    authority.freeClock,
    Buffer.from('30053003020100', 'hex').toString('base64'),
    Buffer.from('308030030201000000', 'hex').toString('base64'),
    Buffer.from('3005300302010000', 'hex').toString('base64'),
  ]) {
    await assert.rejects(checkFreeTSA(input, hex), freeError)
  }
})

test('a claimed GitHub time, supplied issuer, URLs or multiple envelopes cannot replace a release proof', async () => {
  const bogus = {
    mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
    verificationMaterial: {
      certificate: { rawBytes: authority.githubIssuer },
      timestampVerificationData: { rfc3161Timestamps: [{ signedTimestamp: authority.githubClock }] },
    },
    dsseEnvelope: {
      payloadType: 'application/vnd.in-toto+json',
      payload: 'e30=',
      signatures: [{ sig: 'MAYCAQECAQE=' }],
    },
  }
  for (const data of [
    null,
    {},
    [],
    { time: Date.now() },
    bogus,
    { ...bogus, trustedRoot: authority.githubRoot },
    { ...bogus, bundle_url: 'https://example.invalid' },
    {
      ...bogus,
      dsseEnvelope: {
        ...bogus.dsseEnvelope,
        signatures: [...bogus.dsseEnvelope.signatures, ...bogus.dsseEnvelope.signatures],
      },
    },
  ]) {
    await assert.rejects(checkGitHubBundle(JSON.stringify(data), tag), githubError)
  }
  for (const raw of ['{', 'x'.repeat(65537), String.fromCharCode(0), '[0]']) {
    await assert.rejects(checkGitHubBundle(raw, tag), githubError)
  }
})

// Private synthetic test data stays outside the repository and distribution.
// Set PAVUA_ATTEST_DIR to a fixture directory with release.json,
// test-checkpoint.json and freetsa.tsr. Tests below use no network access.
const fixture = process.env.PAVUA_ATTEST_DIR
if (fixture) {
  const checkpoint = readFileSync(path.join(fixture, 'test-checkpoint.json'))
  const commitment = digest(checkpoint),
    signedTag = 'pavua-v1-' + commitment
  const github = readFileSync(path.join(fixture, 'release.json'), 'utf8')
  const tsa = readFileSync(
    existsSync(path.join(fixture, 'freetsa.tsr'))
      ? path.join(fixture, 'freetsa.tsr')
      : path.join(fixture, '..', 'pv10', 'freetsa.tsr')
  ).toString('base64')
  const tamper = (value: string, position = -1) => {
    const b = Buffer.from(value, 'base64')
    b[position === -1 ? b.length - 1 : position] ^= 0x01
    return b.toString('base64')
  }
  test('a genuine GitHub release verifies with pinned numeric IDs, independently of a repository connection', async () => {
    const result = await checkGitHubBundle(github, signedTag)
    const { time, ...pins } = result
    assert.ok(time > 0)
    assert.deepEqual(await checkGitHubBundle(github, signedTag, pins), result)
    for (const replacement of [
      { ownerId: pins.ownerId + 1 },
      { repoId: pins.repoId + 1 },
      { releaseId: pins.releaseId + 1 },
      { fullName: 'other/pavua-witness' },
    ]) {
      await assert.rejects(checkGitHubBundle(github, signedTag, { ...pins, ...replacement }), githubError)
    }
    await assert.rejects(checkGitHubBundle(github, tag), githubError)
  })
  test('a genuine GitHub bundle rejects substitutions at each layer, additional roots and duplicate keys', async () => {
    for (const mutate of [
      (b: any) => (b.dsseEnvelope.payload = tamper(b.dsseEnvelope.payload, 15)),
      (b: any) => (b.dsseEnvelope.signatures[0].sig = tamper(b.dsseEnvelope.signatures[0].sig)),
      (b: any) =>
        (b.verificationMaterial.certificate.rawBytes = tamper(b.verificationMaterial.certificate.rawBytes)),
      (b: any) => (b.verificationMaterial.certificate.rawBytes = authority.githubClock),
      (b: any) =>
        (b.verificationMaterial.timestampVerificationData.rfc3161Timestamps[0].signedTimestamp = tsa),
      (b: any) =>
        (b.verificationMaterial.timestampVerificationData.rfc3161Timestamps[0].signedTimestamp = tamper(
          b.verificationMaterial.timestampVerificationData.rfc3161Timestamps[0].signedTimestamp
        )),
      (b: any) => (b.verificationMaterial.tlogs = []),
      (b: any) => (b.verificationMaterial.trustedRoot = authority.freeRoot),
      (b: any) => b.dsseEnvelope.signatures.push(b.dsseEnvelope.signatures[0]),
    ]) {
      const b = JSON.parse(github)
      mutate(b)
      await assert.rejects(checkGitHubBundle(JSON.stringify(b), signedTag), githubError)
    }
    await assert.rejects(
      checkGitHubBundle(github.replace('{', '{"mediaType":"OTHER",'), signedTag),
      githubError
    )
  })
  test('the signed FreeTSA token binds the request nonce as a positive integer, imprint and CMS bytes', async () => {
    const { TimeStampResp, TSTInfo, SignedData } = await import('pkijs')
    const token = TimeStampResp.fromBER(new Uint8Array(Buffer.from(tsa, 'base64')).buffer)
    const data = new SignedData({ schema: token.timeStampToken!.content })
    const info = TSTInfo.fromBER(data.encapContentInfo.eContent!.getValue())
    const nonce = Buffer.from(info.nonce!.valueBlock.valueHexView).toString('hex')
    const time = info.genTime.getTime()
    assert.equal(await checkFreeTSA(tsa, commitment, nonce), time)
    assert.equal(await checkFreeTSA(tsa, commitment, nonce.padStart(64, '0')), time)
    assert.equal(await checkFreeTSA(tsa, commitment), time)
    await assert.rejects(checkFreeTSA(tsa, hex, nonce), freeError)
    for (const altered of [
      '',
      '00',
      '1'.repeat(65),
      'not a nonce',
      (BigInt('0x' + nonce) + 1n).toString(16),
    ]) {
      await assert.rejects(checkFreeTSA(tsa, commitment, altered), freeError)
    }
    await assert.rejects(checkFreeTSA(tamper(tsa), commitment, nonce), freeError)
    for (const bytes of [Buffer.from(commitment, 'hex'), Buffer.from(authority.freeClock, 'base64')]) {
      const index = Buffer.from(tsa, 'base64').indexOf(bytes)
      assert.ok(index >= 0)
      await assert.rejects(checkFreeTSA(tamper(tsa, index + bytes.length - 2), commitment, nonce), freeError)
    }
  })
}
