// Stub out extension-only secrets. The offline readers have no secret store.
function unavailable() {
  throw Error('Private keys are unavailable in the offline reader.')
}
export { unavailable as hasSecret, unavailable as signingKey, unavailable as opaqueName }
