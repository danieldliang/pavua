import { digest } from './continuity'
import { authority, freeRevocations, gitHubTrustFrom } from './attestRoots'
import type { PortableResult } from './portable'

export const verifierVersion = '2.2.2'
export type Comparison = { path: string; matches: boolean }
const trustSha256 = digest(JSON.stringify([gitHubTrustFrom, authority, freeRevocations]))
// Pure, deterministic output. Keep source text, notes, candidate locations,
// proof blobs, credentials and the local machine's identity out of reports.
export function verificationReport(result: PortableResult, comparisons: Comparison[] = []) {
  const { verified, report, events, shareSha256 } = result
  const signed = {
    format: 'pavua-verification-report-v1' as const,
    verifierVersion,
    policy: 'pavua-dual-witness-v1',
    trustSha256,
    shareSha256,
    status: report.state === 'local' ? ('unverified' as const) : report.state,
    state: report.state,
    detail: report.detail,
    signer: verified.fingerprint,
    receipt: verified.receipt,
    manifest: report.manifest ?? null,
    repository: report.fullName
      ? { name: report.fullName, ownerId: report.ownerId, repoId: report.repoId }
      : null,
    journal: verified.journalId,
    first: verified.first,
    through: verified.through,
    legacyThrough: verified.legacyThrough,
    disclosed: verified.disclosed,
    hidden: verified.hidden,
    gaps: [...verified.gaps],
    signedNotes: verified.notes.map((n) => n.seq),
    events: events.map((e) => ({ ...e })),
    checks: report.rows.filter((x) => x.label !== 'Optional checks').map((x) => ({ ...x })),
    matched: [] as string[],
    comparisons: [] as Comparison[],
    projectFiles: 'unchecked' as 'unchecked' | 'matched' | 'mismatch',
    limits: [
      'This report is a summary. Verify the original share independently.',
      'Only the supplied branch and disclosed prefix were checked. Other branches or later edits may exist.',
      'Hidden commitments do not reveal or verify their original text. File matches apply only to the listed comparisons.',
      'Timestamps bound when commitments existed. Human authorship, input method and time of composition remain unknown.',
    ],
  }
  return updateReport(signed, report.matched, comparisons)
}
export function updateReport<
  T extends {
    matched: string[]
    comparisons: Comparison[]
    projectFiles: 'unchecked' | 'matched' | 'mismatch'
  },
>(report: T, matched: string[], comparisons: Comparison[]): T {
  const fields = ['key', 'receipt', 'manifest', 'ownerId', 'repoId']
  return {
    ...report,
    matched: fields.filter((f) => matched.includes(f)),
    comparisons: comparisons.map(({ path, matches }) => ({ path, matches })),
    projectFiles: !comparisons.length
      ? 'unchecked'
      : comparisons.every((x) => x.matches === true)
        ? 'matched'
        : 'mismatch',
  }
}
export type VerificationReport = ReturnType<typeof verificationReport>
