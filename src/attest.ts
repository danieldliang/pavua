import { Buffer } from 'buffer'
import * as asn from 'asn1js'
import {
  AltName,
  AlgorithmIdentifier,
  BasicConstraints,
  Certificate,
  CertificateRevocationList,
  ExtKeyUsage,
  getCrypto,
  IssuerAndSerialNumber,
  RelativeDistinguishedNames,
  SignedData,
  TimeStampResp,
  TSTInfo,
} from 'pkijs'
import { authority, freeRevocations, gitHubTrustFrom } from './attestRoots'

// This module has no network, OS trust-store or VS Code dependency. It accepts
// only the observed GitHub release / RFC 3161 profiles. It never treats an
// uploaded certificate, credential, release URL or claimed wall time as trust.
type Pins = { ownerId: number; repoId: number; releaseId?: number; fullName?: string }
type Result = Required<Pins> & { time: number }
type Provider = 'github' | 'free'
type JsonObject = Record<string, unknown>
const sha256 = '2.16.840.1.101.3.4.2.1'
const tst = '1.2.840.113549.1.9.16.1.4'
const timePurpose = '1.3.6.1.5.5.7.3.8'
const codePurpose = '1.3.6.1.5.5.7.3.3'
const profile = {
  github: {
    policy: '1.3.6.1.4.1.57264.2',
    digest: '2.16.840.1.101.3.4.2.2',
    hash: 'SHA-384',
    signature: '1.2.840.10045.4.3.3',
  },
  free: {
    policy: '1.2.3.4.1',
    digest: '2.16.840.1.101.3.4.2.3',
    hash: 'SHA-512',
    signature: '1.2.840.10045.4.3.4',
  },
} as const
function expect(valid: unknown): asserts valid {
  if (!valid) throw Error('Invalid attestation')
}
function base64(value: unknown, limit: number) {
  expect(typeof value === 'string' && value.length > 0 && value.length <= 4 * Math.ceil(limit / 3))
  const b = Buffer.from(value, 'base64')
  expect(b.length > 0 && b.length <= limit && b.toString('base64') === value)
  return new Uint8Array(b)
}
function der(input: Uint8Array) {
  const parsed = asn.fromDER(new Uint8Array(input), {
    maxDepth: 26,
    maxNodes: 1500,
    maxContentLength: 32 * 1024,
    parseEmbedded: false,
  })
  expect(input.length > 0 && parsed.offset === input.length && parsed.result instanceof asn.Sequence)
  return parsed.result
}
const hex = (raw: Uint8Array) => Buffer.from(raw).toString('hex')
const hash = async (data: Uint8Array, algorithm = 'SHA-256') =>
  hex(new Uint8Array(await globalThis.crypto.subtle.digest(algorithm, new Uint8Array(data))))
function cert(data: Uint8Array) {
  return new Certificate({ schema: der(data) })
}
function ext(c: Certificate, id: string) {
  return c.extensions?.find((e) => e.extnID === id)
}
function timeValid(c: Certificate, time: number) {
  expect(Number.isFinite(time) && c.notBefore.value.getTime() <= time && time <= c.notAfter.value.getTime())
}
function usage(c: Certificate, purpose?: string) {
  const constraints = ext(c, '2.5.29.19')?.parsedValue
  const usage = ext(c, '2.5.29.15')?.parsedValue
  expect(constraints instanceof BasicConstraints && usage instanceof asn.BitString)
  if (!purpose) {
    expect(constraints.cA && !!(usage.valueBlock.valueHexView[0] & 4))
    return
  }
  const eku = ext(c, '2.5.29.37')
  expect(!constraints.cA && !!(usage.valueBlock.valueHexView[0] & 128))
  expect(
    eku?.parsedValue instanceof ExtKeyUsage &&
      eku.parsedValue.keyPurposes.length === 1 &&
      eku.parsedValue.keyPurposes[0] === purpose
  )
  if (purpose === timePurpose) expect(eku.critical)
}
async function issued(c: Certificate, parent: Certificate) {
  expect(c.signature.isEqual(c.signatureAlgorithm) && c.issuer.isEqual(parent.subject))
  expect(await c.verify(parent))
}
type Anchor = keyof typeof authority
type Anchors = Record<Anchor, Certificate>
// Cached checks exclusively cover the fixed trust data shipped with the
// verifier. Every supplied token, leaf, signature and time is checked anew.
let trust: Promise<Anchors> | undefined
function anchors() {
  if (!trust)
    trust = (async () => {
      const a = Object.fromEntries(
        Object.entries(authority).map(([key, value]) => [key, cert(base64(value, 8192))])
      ) as Anchors
      for (const c of [a.githubRoot, a.githubIssuer, a.githubSubIssuer, a.githubClockIssuer, a.freeRoot])
        usage(c)
      for (const c of [a.githubClock, a.freeClock]) usage(c, timePurpose)
      await Promise.all([
        issued(a.githubRoot, a.githubRoot),
        issued(a.githubIssuer, a.githubRoot),
        issued(a.githubSubIssuer, a.githubIssuer),
        issued(a.githubClockIssuer, a.githubRoot),
        issued(a.githubClock, a.githubClockIssuer),
        issued(a.freeRoot, a.freeRoot),
        issued(a.freeClock, a.freeRoot),
      ])
      return a
    })()
  return trust
}
let freeList: Promise<CertificateRevocationList> | undefined
async function freeStatus(a: Anchors, time: number) {
  if (!freeList)
    freeList = (async () => {
      const list = new CertificateRevocationList({ schema: der(base64(freeRevocations, 8192)) })
      expect(list.issuer.isEqual(a.freeRoot.subject) && list.signature.isEqual(list.signatureAlgorithm))
      expect(await list.verify({ issuerCertificate: a.freeRoot }))
      expect(!list.isCertificateRevoked(a.freeClock))
      return list
    })()
  const snapshot = await freeList
  expect(
    snapshot.thisUpdate.value.getTime() <= time &&
      snapshot.nextUpdate &&
      time < snapshot.nextUpdate.value.getTime()
  )
}
async function releaseLeaf(encoded: unknown, time: number) {
  const c = cert(base64(encoded, 8192)),
    a = await anchors()
  expect(time >= gitHubTrustFrom)
  timeValid(a.githubRoot, time)
  timeValid(a.githubIssuer, time)
  timeValid(c, time)
  usage(c, codePurpose)
  expect(c.version === 2 && c.signature.algorithmId === profile.github.signature)
  const seen = new Set<string>()
  for (const extension of c.extensions ?? []) {
    expect(!seen.has(extension.extnID))
    seen.add(extension.extnID)
    if (extension.critical)
      expect(['2.5.29.15', '2.5.29.19', '2.5.29.37', '2.5.29.17'].includes(extension.extnID))
  }
  const san = ext(c, '2.5.29.17')?.parsedValue
  expect(
    san instanceof AltName &&
      san.altNames.length === 1 &&
      san.altNames[0].type === 6 &&
      san.altNames[0].value === 'https://dotcom.releases.github.com'
  )
  const alg = c.subjectPublicKeyInfo.algorithm
  expect(
    alg.algorithmId === '1.2.840.10045.2.1' &&
      alg.algorithmParams instanceof asn.ObjectIdentifier &&
      alg.algorithmParams.valueBlock.toString() === '1.2.840.10045.3.1.7'
  )
  const parent = c.issuer.isEqual(a.githubIssuer.subject) ? a.githubIssuer : a.githubSubIssuer
  timeValid(parent, time)
  await issued(c, parent)
  return c
}
function ecdsa(raw: Uint8Array, curveBytes: number) {
  const values = der(raw).valueBlock.value
  expect(values.length === 2)
  for (const part of values) {
    expect(part instanceof asn.Integer)
    const n = part.valueBlock.valueHexView
    expect(
      n.length > 0 &&
        n.length <= curveBytes + 1 &&
        n[0] < 128 &&
        (n.length <= curveBytes || n[0] === 0) &&
        n.some((x) => x !== 0)
    )
  }
}
function sequence(block: unknown) {
  expect(block instanceof asn.Sequence)
  return block.valueBlock.value
}
function octets(obj: unknown) {
  expect(obj instanceof asn.OctetString && !obj.idBlock.isConstructed)
  return obj.valueBlock.valueHexView
}
function oid(obj: unknown) {
  expect(obj instanceof asn.ObjectIdentifier)
  return obj.valueBlock.toString()
}
// RFC 5816 SigningCertificateV2 with the default SHA-256 ESSCertIDv2.
// Both supported providers include a single signer identifier. GitHub also
// sends the signer's issuer and serial number.
async function matchSigner(input: unknown, signing: Certificate, raw: Uint8Array) {
  const outer = sequence(input)
  expect(outer.length === 1)
  const ids = sequence(outer[0])
  expect(ids.length === 1)
  const record = sequence(ids[0])
  expect(record.length === 1 || record.length === 2)
  expect(hex(octets(record[0])) === (await hash(raw)))
  if (record.length === 2) {
    const pair = sequence(record[1]),
      names = sequence(pair[0])
    expect(
      pair.length === 2 &&
        names.length === 1 &&
        pair[1] instanceof asn.Integer &&
        signing.serialNumber.isEqual(pair[1])
    )
    const name = names[0]
    expect(
      name instanceof asn.Constructed &&
        name.idBlock.tagClass === 3 &&
        name.idBlock.tagNumber === 4 &&
        name.valueBlock.value.length === 1
    )
    const issuer = new RelativeDistinguishedNames({ schema: name.valueBlock.value[0] })
    expect(issuer.isEqual(signing.issuer))
  }
}

// Validate CMS SignedData against the pinned TSA signer, not a key selected
// from the unauthenticated certificate bag. The signed attributes commit to
// the actual TSTInfo octets. TSTInfo in turn commits to the requested SHA-256.
async function timestamp(input: Uint8Array, imprint: string, service: Provider, nonce?: string) {
  expect(/^[0-9a-f]{64}$/.test(imprint))
  const rules = profile[service]
  const response = new TimeStampResp({ schema: der(input) })
  expect(response.status.status === 0 && !response.status.failInfo && !response.status.statusStrings?.length)
  expect(response.timeStampToken?.contentType === '1.2.840.113549.1.7.2')
  const signed = new SignedData({ schema: response.timeStampToken.content })
  // Refuse unrecognized or ignored trailing structures, including unsigned
  // attachments which a permissive CMS decoder could otherwise ignore.
  expect(Buffer.from(response.toSchema().toBER()).equals(Buffer.from(input)))
  expect(
    Buffer.from(signed.toSchema().toBER()).equals(
      Buffer.from(response.timeStampToken.content.valueBeforeDecodeView)
    )
  )
  expect(
    signed.version === 3 &&
      signed.digestAlgorithms.length === 1 &&
      signed.digestAlgorithms[0].algorithmId === rules.digest
  )
  expect(signed.signerInfos.length === 1 && !signed.crls?.length && !signed.ocsps?.length)
  const s = signed.signerInfos[0]
  expect(
    s.version === 1 &&
      s.sid instanceof IssuerAndSerialNumber &&
      s.digestAlgorithm.algorithmId === rules.digest &&
      s.signatureAlgorithm.algorithmId === rules.signature
  )
  expect(s.signedAttrs && !s.unsignedAttrs && signed.encapContentInfo.eContentType === tst)
  const body = octets(signed.encapContentInfo.eContent)
  const info = new TSTInfo({ schema: der(body) })
  const time = info.genTime.getTime()
  expect(info.version === 1 && info.policy === rules.policy && !info.extensions?.length)
  expect(
    info.messageImprint.hashAlgorithm.algorithmId === sha256 &&
      hex(octets(info.messageImprint.hashedMessage)) === imprint
  )
  if (nonce !== undefined) {
    expect(typeof nonce === 'string' && /^[0-9a-f]{1,64}$/.test(nonce) && info.nonce)
    const value = info.nonce.valueBlock.valueHexView
    expect(value.length > 0 && value.length <= 33 && value[0] < 128)
    expect(BigInt('0x' + nonce) > 0n && BigInt('0x' + hex(value)) === BigInt('0x' + nonce))
  }
  const a = await anchors()
  const github = service === 'github'
  if (github) expect(time >= gitHubTrustFrom)
  else await freeStatus(a, time)
  const allowed: Anchor[] = github
    ? ['githubClock', 'githubClockIssuer', 'githubRoot']
    : ['freeClock', 'freeRoot']
  const key = a[allowed[0]]
  for (const link of allowed) timeValid(a[link], time)
  expect(s.sid.issuer.isEqual(key.issuer) && s.sid.serialNumber.isEqual(key.serialNumber))
  if (info.tsa)
    expect(
      info.tsa.type === 4 &&
        info.tsa.value instanceof RelativeDistinguishedNames &&
        info.tsa.value.isEqual(key.subject)
    )
  const seen = new Set<Anchor>()
  for (const embedded of signed.certificates ?? []) {
    expect(embedded instanceof Certificate)
    const encoded = Buffer.from(embedded.toSchema().toBER()).toString('base64')
    const matched = allowed.find((k) => authority[k] === encoded)
    expect(matched && !seen.has(matched))
    seen.add(matched)
  }
  expect(!seen.size || seen.has(allowed[0]))
  const attrs = new Map<string, unknown>()
  for (const attr of s.signedAttrs.attributes) {
    expect(!attrs.has(attr.type) && attr.values.length === 1)
    attrs.set(attr.type, attr.values[0])
  }
  expect(oid(attrs.get('1.2.840.113549.1.9.3')) === tst)
  expect(hex(octets(attrs.get('1.2.840.113549.1.9.4'))) === (await hash(body, rules.hash)))
  await matchSigner(attrs.get('1.2.840.113549.1.9.16.2.47'), key, base64(authority[allowed[0]], 8192))
  // SignedAttributes.encodedValue is the original DER SET, with the implicit
  // [0] tag restored by PKIjs per RFC 5652 section 5.4.
  ecdsa(octets(s.signature), 48)
  expect(
    await getCrypto(true).verifyWithPublicKey(
      s.signedAttrs.encodedValue,
      s.signature,
      key.subjectPublicKeyInfo,
      s.signatureAlgorithm
    )
  )
  return time
}
export async function checkFreeTSA(response: string, hash: string, nonce?: string): Promise<number> {
  try {
    expect(typeof hash === 'string')
    return await timestamp(base64(response, 32768), hash, 'free', nonce)
  } catch {
    throw Error('The FreeTSA timestamp, certificate, digest or request nonce did not verify.')
  }
}

// The two fixed profiles contain only ASCII strings with no whitespace.
// A round trip also rules out duplicate keys and ambiguous key encodings.
function parseProfile(input: string): unknown {
  const parsed: unknown = JSON.parse(input)
  expect(JSON.stringify(parsed) === input.replace(/[ \t\r\n]/g, ''))
  return parsed
}
function object(value: unknown, names: string[]): JsonObject {
  expect(value && typeof value === 'object' && !Array.isArray(value))
  expect(Object.keys(value).length === names.length && names.every((k) => Object.hasOwn(value, k)))
  return value as JsonObject
}
function single(x: unknown) {
  expect(Array.isArray(x) && x.length === 1)
  return x[0] as unknown
}
function numberId(value: unknown) {
  expect(typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value)))
  return Number(value)
}
// Sigstore's release predicate binds numeric identities, target and tag.
// Never derive a destination from a release caption or caller-supplied URL.
function statement(bytes: Uint8Array, tag: string, pins?: Pins) {
  const s = object(parseProfile(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)), [
    '_type',
    'predicateType',
    'predicate',
    'subject',
  ])
  expect(
    s._type === 'https://in-toto.io/Statement/v1' &&
      s.predicateType === 'https://in-toto.io/attestation/release/v0.2'
  )
  const p = object(s.predicate, [
    'databaseId',
    'ownerId',
    'packageId',
    'purl',
    'repository',
    'repositoryId',
    'tag',
  ])
  const ownerId = numberId(p.ownerId),
    repoId = numberId(p.repositoryId),
    releaseId = numberId(p.databaseId),
    fullName = p.repository
  expect(p.tag === tag && p.packageId === p.repositoryId)
  expect(
    typeof fullName === 'string' &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/.test(fullName) &&
      !/\/\.{1,2}$|\.git$/i.test(fullName)
  )
  if (pins) {
    expect(pins.ownerId === ownerId && pins.repoId === repoId)
    if (pins.fullName !== undefined) expect(pins.fullName === fullName)
    if (pins.releaseId !== undefined) expect(pins.releaseId === releaseId)
  }
  const target = object(single(s.subject), ['uri', 'digest'])
  expect(p.purl === 'pkg:github/' + fullName + '@' + tag && target.uri === p.purl)
  const ref = object(target.digest, ['sha1']).sha1
  expect(typeof ref === 'string' && /^[0-9a-f]{40}$/.test(ref) && ref !== '0'.repeat(40))
  return { ownerId, repoId, releaseId, fullName }
}
export async function checkGitHubBundle(bundle: string, tag: string, pins?: Pins): Promise<Result> {
  try {
    expect(
      typeof bundle === 'string' &&
        bundle.length <= 65536 &&
        typeof tag === 'string' &&
        /^pavua-v1-[0-9a-f]{64}$/.test(tag)
    )
    if (pins !== undefined) expect(pins !== null && typeof pins === 'object')
    const data = object(parseProfile(bundle), ['mediaType', 'verificationMaterial', 'dsseEnvelope'])
    expect(data.mediaType === 'application/vnd.dev.sigstore.bundle.v0.3+json')
    const proof = object(data.verificationMaterial, ['certificate', 'timestampVerificationData'])
    const times = object(proof.timestampVerificationData, ['rfc3161Timestamps'])
    const ts = object(single(times.rfc3161Timestamps), ['signedTimestamp'])
    const envelope = object(data.dsseEnvelope, ['payloadType', 'payload', 'signatures'])
    const type = 'application/vnd.in-toto+json'
    expect(envelope.payloadType === type)
    const payload = base64(envelope.payload, 16384)
    const signature = base64(object(single(envelope.signatures), ['sig']).sig, 128)
    ecdsa(signature, 32)
    // The RFC 3161 message imprint covers the release signature bytes.
    const time = await timestamp(base64(ts.signedTimestamp, 32768), await hash(signature), 'github')
    const leaf = await releaseLeaf(object(proof.certificate, ['rawBytes']).rawBytes, time)
    const prefix = new TextEncoder().encode('DSSEv1 ' + type.length + ' ' + type + ' ' + payload.length + ' ')
    const pae = new Uint8Array(prefix.length + payload.length)
    pae.set(prefix)
    pae.set(payload, prefix.length)
    const alg = new AlgorithmIdentifier({ algorithmId: '1.2.840.10045.4.3.2' })
    expect(
      await getCrypto(true).verifyWithPublicKey(
        pae,
        new asn.OctetString({ valueHex: signature }),
        leaf.subjectPublicKeyInfo,
        alg
      )
    )
    return { time, ...statement(payload, tag, pins) }
  } catch {
    throw Error('The GitHub release attestation, timestamp, tag or repository identity did not verify.')
  }
}
