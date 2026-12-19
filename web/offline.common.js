// Shared argument handling, independent of browser and Node.js I/O.
export function normalizePins(fields) {
  const pins = {}
  for (const [id, label] of [
    ['key', 'Signer fingerprint'],
    ['receipt', 'Endpoint receipt'],
    ['manifest', 'Manifest digest'],
  ]) {
    const val = (fields[id] ?? '').trim().toLowerCase()
    if (!val) continue
    if (!/^[0-9a-f]{64}$/.test(val)) throw Error(label + ' must be 64 hexadecimal characters.')
    pins[id] = val
  }
  for (const id of ['ownerId', 'repoId']) {
    const val = (fields[id] ?? '').trim()
    if (!val) continue
    if (!/^[1-9]\d*$/.test(val) || !Number.isSafeInteger(Number(val)))
      throw Error('GitHub IDs must be positive whole numbers.')
    pins[id] = Number(val)
  }
  return pins
}
export function summary({ verified: v, report, events }) {
  return {
    state: report.state,
    detail: report.detail,
    first: v.first,
    through: v.through,
    hidden: v.hidden,
    disclosed: v.disclosed,
    gaps: v.gaps.length,
    notes: v.notes.length,
    files: v.files,
    fingerprint: v.fingerprint,
    receipt: v.receipt,
    manifest: report.manifest,
    fullName: report.fullName,
    ownerId: report.ownerId,
    repoId: report.repoId,
    supplied: report.matched,
    github: events.filter((e) => e.github !== undefined).length,
    freeTSA: events.filter((e) => e.freeTSA !== undefined).length,
    delayed: events.filter((e) => e.delayed).length,
    checkpoints: events.length,
    rows: report.rows,
  }
}
export function source(result) {
  const n = result.supplied.length
  if (!n) return 'Checked the evidence embedded in this file.'
  return 'Also matched ' + n + (n === 1 ? ' expected value.' : ' expected values.')
}
export function origin(result) {
  return result.fullName ? 'GitHub repository ' + result.fullName : ''
}
export const labels = {
  verified: 'Coverage verified',
  partial: 'Partial coverage',
  local: 'Timing unverified',
  conflict: 'Conflicting history',
}
