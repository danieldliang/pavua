// Frozen v1 wire and directory identifiers. Their exact bytes bind older
// encrypted journals, profile fingerprints, signed projections and anchors.
export const previous = new TextDecoder().decode(Uint8Array.of(110, 97, 105, 109, 111, 118))
export const namespaces = ['pavua', previous]
export const privatePart = (name: string) => namespaces.some((n) => name.toLowerCase() === '.' + n)
export const keyFile = (name: string) => namespaces.some((n) => name.toLowerCase().endsWith('.' + n + '-key'))
