# pavua 2.2.1 · portable evidence and offline verification

An independent reader can verify one plaintext `.pavua-share` without the author's software, private keys, project, GitHub access or a network connection. The wire format remains `pavua-portable-v1`. See the [verifier guide](https://github.com/danieldliang/pavua/blob/v2.2.1/verifier/README.md) for download, build and audit instructions. This document defines the evidence, byte encodings and acceptance rules for an implementation.

## What the result covers

A successful check authenticates the supplied record sequence under its embedded signing key. When present, the two witnesses attest that particular commitments existed by their respective signed times. This gives an upper bound on existence. Editors and devices report their own observation times.

The claim ends at the selected record. A history through 8,000 can verify even if the project later reaches 10,000. No claim covers the latest revision, absence of other branches, authorship by a particular person or AI, or the integrity of the recording software. Review the actual changes, reversals, gaps, external edits and disclosed notes. A key holder can sign simulated observations.

**Obtain the verifier and trust material independently.** Use a trusted installation, reviewed source or an authenticated distribution checksum. Treat all share content as untrusted data. Never execute snapshots, resolve a path from the share on disk, follow an included URL or trust a certificate solely because the file includes it. Preserve the input bytes through verification. A different valid share from a different signer can pass for its own contents.

The [hosted viewer](https://danieldliang.github.io/pavua/) runs verification in the browser. Loading it trusts the code served on that visit and discloses the visitor's IP address to [GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection). The verifier does not upload evidence or comparison files. To fix the exact code under review, authenticate the [v2.2.1 HTML artifact](https://github.com/danieldliang/pavua/releases/download/v2.2.1/pavua-verify-2.2.1.html) or build it from an audited revision, then open the file offline. The viewer's displayed source commit identifies the intended revision. It does not authenticate the running code.

## Verification sequence

1. Check sizes, decode the file, identify its format and validate the exact schema. Enforce bounds before large allocations.
2. Verify the publication, every row signature and receipt, every disclosed revision and any notes. Derive the final file states.
3. For a portable envelope, reconstruct the manifest, verify the author signatures and check the document chain against the publication. Validate every supplied provider proof, including the export seal.
4. Compare any independent expectations and candidate bytes. Reject invalid or contradictory evidence before assigning a coverage result. Never silently ignore a supplied proof or treat a failed portable check as a legacy share.
5. Apply the [coverage policy](#coverage-policy). Present file comparison, external time coverage and any optional comparisons separately.

## Encoding and notation

- `J(x)` is UTF-8 of compact ECMAScript `JSON.stringify(x)` without a replacer, indentation, BOM or final newline. Use strict UTF-8 decoding. Preserve property order, array order, original case, whitespace inside strings and Unicode normalization. Escape quotation marks, backslashes and controls as ECMAScript does. Emit non-ASCII characters directly, including supplementary characters. A decoded string's length is measured in UTF-16 code units unless a byte count is specified.
- Portable input must equal `J(parsed)` byte for byte. A checkpoint `doc` is itself a string containing compact JSON and has a separate canonical order. Reject duplicate object keys. Unwrap the string before hashing the document. Never alphabetize keys or pretty-print signed input. A bare legacy publication is a JSON object without an envelope or seal. It can use JSON formatting whitespace. Reconstruct its signed messages in compact form.
- Object lists below give the exact fields in writer order. Reject unknown or missing fields. A field marked `?` may be absent. Null is only allowed where specified. Reconstruct signed tuples and the manifest and checkpoint objects in the stated order. For hashes of received objects, retain their wire order, including nested objects. JSON objects and arrays are distinct. All integer fields must be exactly representable integers within ±(2^53 − 1). Counts and IDs called positive start at one.
- `||` concatenates bytes with no separators. Quoted strings in formulas denote their UTF-8 bytes when concatenated. `\0` in a domain string is one zero byte. `H(b)` is SHA-256 of bytes `b` expressed as 64 lowercase hexadecimal characters. A `hex32` value has that exact syntax. `Z` is 64 ASCII zeroes. Hashes inside JSON or concatenated as strings remain text unless explicitly decoded. `B3(b)` is the unkeyed 32-byte BLAKE3 digest in lowercase hex.
- `B64` uses standard padded Base64 with no line breaks. Require re-encoding the decoded bytes to reproduce the input. `raw(x)` decodes Base64. `Sign(k,b)` returns the Base64 of the 64-byte Ed25519 signature over `b`, without prehashing or a context. For every such equation the reader verifies the decoded signature using the designated public key. No private key is needed.
- An Ed25519 public key is Base64 of 44 DER bytes of SubjectPublicKeyInfo, the 12-byte hex prefix `302a300506032b6570032100` followed by the 32-byte key. Parse as Ed25519, require an identical DER round trip and reject invalid keys. In particular, reject all-zero and identity encodings for the publication key. Its fingerprint is `H(raw(publicKey))`.

## File layout

| Top-level `format` | Interpretation |
| --- | --- |
| `pavua-portable-v1` | Envelope with a signed publication and embedded evidence |
| `pavua-proof-v1` | Bare signed publication without shared notes |
| `pavua-proof-v2` | Bare signed publication with shared notes |

The original protocol's domain bytes are frozen across versions. Let D be the ASCII string decoded from hex 6e61696d6f76. D1 and D2 append "-proof-v1" and "-proof-v2" respectively. The corresponding legacy envelope labels D1 and D2 remain valid aliases for the two bare formats above. Never substitute the new display labels in cryptographic inputs. Paths must exclude both the current private directory and key suffix and their legacy equivalents using D.


The envelope contains exactly the following fields.

| Field | Value |
| --- | --- |
| `format` | `pavua-portable-v1` |
| `publication` | The inner v1 or v2 publication object `P` |
| `checkpoints` | Ordered array `C` of objects `{doc,proof}` |
| `manifest` | Reconstructed manifest `M` |
| `signature` | Author signature over `M` |
| `seal` | Witness proof object for the signed manifest digest |
| `envelopeSignature` | Author signature binding that digest to this seal |

## Signed publication

`P` contains `format, publicKey, fingerprint, journalId, first, legacyThrough, through, receipt, rows` in writer order. The v2 form appends `notes, notesSignature`. The fingerprint must match the key. The journal ID is a random nonzero `hex32`. The receipt is `hex32`. Both `first` and `through` are positive inclusive sequence numbers. Require `legacyThrough = first − 1` and `rows.length = through − first + 1`. Earlier records through `legacyThrough` are outside the signed range.

### Rows

A row contains `seq, prev, category, source, token, fromToken, commitment, signature, receipt, disclosure?`. The first row has `seq = first` and `prev = Z`. Every following sequence increments by one and `prev` equals the preceding **row receipt**. Verify all rows, including hidden ones. The fields `prev, commitment, receipt` are `hex32`.

| Field | Allowed values |
| --- | --- |
| `source` | `vscode` or `watch` |
| `category` | `edit`, `gap`, `pause`, `stop`, `example` or `other` |
| `token` | `hex32` path token or null. Required and non-null for `edit`. |
| `fromToken` | `hex32` only for an `edit`, otherwise null. May be null for an edit. |
| `disclosure` | Optional revision object. Omit entirely for hidden and non-content records. |

The recorder maps content observations to `edit`, `playground_example` to `example`, `pause` to `pause`, and `tool_stop` to `stop`. It maps `gap`, `chain_restart`, `link`, `filesystem` and degraded `capture_status` observations to `gap`. Other observations are `other`. Recipients authenticate the signed category even for rows whose underlying details remain private.

Use the v1 row domain in **both** versions. Substitutions in arrays below are the corresponding JSON values, including literal nulls. The receipt uses the signature bytes.

```text
rowBody = J([D1,"row",P.journalId,
             seq,prev,category,source,token,fromToken,commitment])
signature = Sign(author,rowBody)
receipt   = H(D1 || "/receipt\0" || rowBody || raw(signature))
```

The writer uses stable pseudonyms within a journal. For a nonempty path it computes lowercase hex HMAC-SHA-256 over `J([D1,"path",P.journalId,path.toLowerCase()])`. The private naming key is 32 bytes from HKDF-SHA-256 with the profile root as input, salt `D || "/profile/v1/"` and info `names/hmac-sha256`. Absent names yield null. A verifier treats tokens as signed opaque identifiers and enforces their consistency on disclosure. It never requests this key.

### Disclosures

Only an `edit` can contain a `disclosure`. Its fields are `path, t, kind, source, after, intent, from, salt, snapshot`. The source equals the containing row's source. The salt is a fresh random 32-byte value encoded as `hex32`. The writer commits to the same projected fields even when no disclosure is sent. Only a disclosed row reveals its salt and lets the reader recompute the commitment.

```text
commitment = H(J([D1,"projection",salt,path,t,
                  kind,source,after,intent,from]))
```

- `t` is a 24-character UTC timestamp in `YYYY-MM-DDTHH:mm:ss.sssZ` form. Require a finite date and an exact ECMAScript `toISOString()` round trip.
- `kind` is one of `baseline, edit, create, binary_delta, save, doc_checkpoint, rename, delete`. For a rename, `from` is a safe path and `fromToken` is non-null. Otherwise both are null.
- For a deletion, `after` and `snapshot` are both null. Otherwise `snapshot` is canonical Base64 of the complete file bytes at this record and `after = B3(raw(snapshot))`. An empty file has an empty Base64 string. Check byte identity without text decoding, newline conversion or BOM removal.
- `intent` is null or one of the following exact strings.

```text
pasted copied cut inline_accept autocomplete_accept format_document
rename_symbol outdent indent move_lines_up move_lines_down
duplicate_lines_up duplicate_lines_down delete_line code_action
snippet_next replace_ui undo redo typed format multi_cursor
multi_file_edit delete_lines delete_forward word_delete_forward
backspace word_backspace bracket_pair autocomplete programmatic
external_reload external external_batch gap_reconcile
```

### Path validation and final file states

A safe path is a nonempty relative string of at most 4,096 UTF-16 units. Split only on `/`. Require each component to have 1–255 units. Reject unpaired surrogates, control characters U+0000–001F and U+007F–009F, bidi controls U+202A–202E and U+2066–2069, any character in `<>:"\|?*`, and the substring `#cell-` ignoring case. Reject any component matching one of these ECMAScript expressions.

```text
/[ .]$/
/\.pavua-key$/i
/^\.(?:pavua|git|jj|svn|hg)$/i
/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i
/^(?:conin\$|conout\$|clock\$)(?:\.|$)/i
```

The writer selects paths by exact spelling, requires both names for a rename and omits disclosures falling in inclusive hidden sequence ranges. Redaction omits a snapshot only at that record. A subsequent full snapshot or a signed note might reveal earlier text. The reader uses ECMAScript `toLowerCase()` for identity without locale-dependent folding or normalization. A token must bind to only one normalized path and vice versa. Keep the latest disclosed spelling. Process rows in sequence.

1. For a disclosed rename, bind `from` and mark its token deleted first. Bind the destination just as for other disclosed edits. Set the destination to `deleted` for a deletion or `verified` with digest `after` otherwise. Later records supersede earlier states.
2. For an undisclosed `edit` mark its token and any `fromToken` as `redacted` at this sequence, even if no path has yet been disclosed.
3. Record every `gap` and `pause`. With a token, set that token's state to `gap`. Without one, retain this sequence as the latest global gap. Other non-content rows leave file state unchanged.
4. For each disclosed token, a global gap strictly later than its final state changes the result to `gap`. A candidate can match only a `verified` final state with identical BLAKE3 digest. Reject unsafe, unknown or repeated normalized candidate names. Read only files explicitly supplied by the reviewer.

The disclosed count is the number of opened rows. The hidden count includes all remaining rows, including metadata. File matches concern only the specified paths and recorded bytes. A hidden record's commitment can be authenticated without learning what changed.

### Endpoint and notes

Let `last` be the final row receipt. For v1 require `P.receipt = last`. For v2 require 1–256 notes. Each element of `notes` contains exactly `seq, title, note`. Each sequence points to a disclosed revision in the signed range. Retain the supplied order and allow more than one note per revision.

Titles contain 1–120 UTF-16 units, equal their ECMAScript `trim()` result and exclude TAB, LF, U+2028 and U+2029. Note bodies contain at most 3,000 units and must be nonempty after trimming. Both reject unpaired surrogates and U+0000–0008, U+000B–001F, U+007F–009F, U+202A–202E and U+2066–2069. Use the original untrimmed note body in the message.

```text
items = [[seq,title,note], ...]                  in notes order
body  = J([D2,"export-notes",P.journalId,
           P.first,P.through,last,items])
P.notesSignature = Sign(author,body)
P.receipt = H(D2 || "/receipt\0" || body || raw(P.notesSignature))
```

The row chain remains unchanged when comments are added. The v2 publication receipt authenticates the commentary at export. It cannot date note creation. The same receipt can cover different disclosure choices, which the portable manifest distinguishes.


## Manifest and seal

Reconstruct this exact object in the order shown. The labels on the left are literal JSON names. The expression on the right supplies the value. Require byte equality of the supplied `J(manifest)` and `J(M)`.

```text
M = {
  v:           1,
  signer:      P.fingerprint,
  journal:     P.journalId,
  through:     P.through,
  receipt:     P.receipt,
  endpoint:    last,
  publication: H(J(P)),
  checkpoints: H(J(C)),
  repository:  repository,
  conflict:    conflict
}

signature         = Sign(author, "pavua/manifest/v1\0" || J(M))
id                = H("pavua/signed-manifest/v1\0" || J([M,signature]))
envelopeSignature = Sign(author, "pavua/sealed-export/v1\0" || J([id,H(J(seal))]))
```

Use the author's publication key for both signatures. `repository` and `conflict` come from the supplied manifest. Preserve the nested repository object's wire order. It is null or contains exactly `repoId, ownerId, fullName`. Both IDs are positive integers. The name must match `/^[a-z0-9][a-z0-9-]{0,38}\/pavua-witness$/i`. Require a non-null repository for any GitHub proof and enforce the additional checks below. `conflict` is a signed Boolean report of a known conflict.

The manifest digest `id` identifies this publication and its checkpoint evidence. Both providers can stamp the same fixed identifier. The final signature binds the seal, even if empty. Two exports of the same manifest may have different seals. Compute `H(original file bytes)` separately to identify the entire file, including the final seal.

## Checkpoint chain

Each element of `C` has a `doc` string and a `proof` object. Decode the string, parse its JSON, reconstruct the following fields in this exact order and require the compact serialization to equal the string. `D` denotes the UTF-8 bytes of the decoded document string, including its object's braces. Hash `D` directly, without the outer quotation marks or JSON string escaping.

```text
v, stream, index, prev, seq, receipt, notes, at, kind, milestone,
delayed, fork, priorEvidence?, author, device, certificate, signature
```

| Field | Required check |
| --- | --- |
| `v` | Number 1 |
| `stream` | Nonzero `H("pavua/stream/v1\0" || P.journalId)` |
| `index` | Ordinal in `C` starting at one without gaps |
| `prev` | `Z` if and only if first, otherwise `H(D)` of the immediately preceding document |
| `seq` | Integer in `[P.first, P.through]`, nondecreasing. Repeating a sequence requires the same receipt. |
| `receipt` | Nonzero `hex32` equal to `P.rows[seq − P.first].receipt`, including for v2 |
| `notes` | Opaque `hex32` note state, initially `Z` at the writer |
| `at` | Author-reported positive integer milliseconds since the Unix epoch, at most 8,640,000,000,000,000 |
| `kind` | `start, activity, pause, resume, stop, recovery, retro, idle, share, note, manual, reconcile` |
| `milestone` | Boolean, true at index 1 and for every kind except `activity`, `idle` and `note`. Those three may also set true. |
| `delayed` | Boolean |
| `fork` | `hex32`, nonzero exactly for `reconcile` |
| `priorEvidence` | Optional nonzero `hex32` link, forbidden on the first document |
| `author, device` | Encoded Ed25519 public keys. Require `H(raw(author)) = P.fingerprint`. |
| `certificate, signature` | Ed25519 signatures as below |

Let `Q` be the reconstructed object from `v` through `certificate` inclusive, omitting `priorEvidence` when absent. A certified device can change between checkpoints. Verify both signatures for each document.

```text
certificate = Sign(author, "pavua/device/v1\0"     || J({author,device}))
signature   = Sign(device, "pavua/checkpoint/v1\0" || J(Q))
```

### Prior evidence

A later document can commit to the previous proof as it existed when the device signed. If `priorEvidence` is present, generate all **nonempty** subsets available in the immediately preceding point's proof. The only candidates are `{github}`, `{tsa}` and `{github,tsa}`. Construct them in that order of fields, keeping original values and the nested `tsa` field order. Require `priorEvidence = H(J(candidate))` for at least one candidate. Never include empty fields, null placeholders or receipts from another point.

A subsequent provider response can enlarge the earlier proof. Both responses must verify if present, even if the link covers only one. A missing link after the first checkpoint limits coverage. An unmatched link invalidates the share. The `prev` document link is independently mandatory.

### Notes, branches and cutoff

On a note-state change, the recorder computes a private HMAC-SHA-256 digest in lowercase hex over `"pavua/note-state/v1\0"` followed by `J` of its local note markers, using the naming key. It advances `notes` to `H("pavua/note-chain/v1\0" || previousNotes || digest)`. The recipient verifies the signed opaque value. It cannot reconstruct the author's private notes or bind an earlier timestamp to the wording disclosed at export.

A reconciliation points to the competing checkpoint digest in `fork`. The verifier authenticates the reference on the supplied branch. It cannot infer the contents of another branch from a digest, or discover omitted branches. An authenticated conflict declaration or reconciliation has a separate result. Broken indices, predecessors, stream, author, receipts or signatures always fail validation.

For a historical export the writer takes a contiguous prefix ending at the first matching cutoff when available. It stops before a missing document, any sequence beyond the cutoff or a `note` checkpoint at the cutoff. This excludes later annotations. Validation never uses a checkpoint beyond the cutoff. A later export seal cannot replace a missing historical checkpoint. Missing provider responses can arrive after a share is saved, but the bytes of that share stay fixed.

## Witness proof objects

A point's `proof` and the outer `seal` have the same closed schema. `github?` is a single JSON **string** containing a Sigstore bundle. `tsa?` is an object with `response, nonce`. Either field can appear alone. `{}` carries no time evidence. Check each supplied field independently. For a checkpoint use commitment `h = H(D)`. For the seal use `h = id`.

- FreeTSA signs an RFC 3161 response with SHA-256 message imprint equal to the 32 bytes decoded from `h`. No second hash is applied. `response` is Base64 of the full DER TimeStampResp. `nonce` is 16 or 32 lowercase hex characters representing a positive integer. Match the response nonce by numerical value. The DER INTEGER must contain 1–33 bytes with the sign bit clear. The writer requests version 1, SHA-256 with NULL parameters, a random 16-byte nonce with first byte `(byte & 0x3f) | 0x40` and `certReq = true`.
- GitHub signs an in-toto release statement for the exact tag `"pavua-v1-" || h`. The GitHub clock timestamps the **release signature bytes**. This timestamp belongs to the GitHub evidence. It contributes one provider time.

GitHub receives checkpoint documents and release metadata. FreeTSA receives digests and nonces. Both services can see network metadata. Witnessing does not send source bytes, paths or note text to these providers. Reviewers need no access to the witness repository.

## Authority snapshot

Use the independently authenticated DER certificates in `authority` and the signed CRL in `freeRevocations` from `src/attestRoots.ts` for this version. The constants are Base64 with SHA-256 checksums in the source. Treat them as a fixed trust set. Never add roots from an export or use the system trust store to expand it.

```text
githubRoot -> githubIssuer -> githubSubIssuer
githubRoot -> githubClockIssuer -> githubClock
freeRoot   -> freeClock
```

Verify each root's self-signature and each child under its indicated parent. Require issuer DN equal to parent subject and matching inner and outer signature algorithms. Validate BasicConstraints and KeyUsage. Every CA needs `cA = true` and `keyCertSign`. Each end entity needs `cA = false`, `digitalSignature` and exactly one ExtendedKeyUsage. For both clock certificates require critical time stamping `1.3.6.1.5.5.7.3.8`. For the release leaf require code signing `1.3.6.1.5.5.7.3.3`.

Evaluate each certificate on the relevant path at the signed `genTime`, inclusive of both certificate validity bounds. Use UTC throughout.

- GitHub trust begins at `2026-11-20T00:00:00Z`. The bundled clock certificate expires at `2027-11-20T00:00:00Z`. Require the release path and clock path to cover this particular timestamp.
- Verify the FreeTSA CRL's issuer against `freeRoot`, its matching inner and outer algorithms and its signature under that root. Reject a listed `freeClock`. Require `thisUpdate ≤ genTime < nextUpdate`. This snapshot runs from `2026-09-18T10:30:55Z` up to, excluding, `2027-09-18T10:30:55Z`.

Offline verification cannot discover later revocations. At rotation, independently obtain and check the [GitHub CLI trusted root](https://cli.github.com/manual/gh_attestation_trusted-root) and [FreeTSA certificate and revocation material](https://www.freetsa.org/freetsa.html). Validate the chains, signed CRL and validity periods before distributing a new bounded set. Retain historical sets with their original time bounds. Reject unknown issuers and times outside applicable trust windows.

## RFC 3161 validation

pavua accepts these two specific profiles. Both use SHA-256 `2.16.840.1.101.3.4.2.1` for the message imprint and P-384 clock keys. The CMS digest is provider-specific.

| Profile | TSTInfo policy | CMS digest | CMS signature |
| --- | --- | --- | --- |
| GitHub | `1.3.6.1.4.1.57264.2` | SHA-384 `2.16.840.1.101.3.4.2.2` | ECDSA-SHA384 `1.2.840.10045.4.3.3` |
| FreeTSA | `1.2.3.4.1` | SHA-512 `2.16.840.1.101.3.4.2.3` | ECDSA-SHA512 `1.2.840.10045.4.3.4` |

1. Parse strict DER, one fully consumed SEQUENCE per structure. Require exact round trips for TimeStampResp and its SignedData. Status is 0 with no failure information or status strings. Require CMS signedData `1.2.840.113549.1.7.2` version 3, exactly one profile digest algorithm, exactly one SignerInfo and no CRLs or OCSP responses.
2. Require SignerInfo version 1 with issuer and serial matching the pinned clock, the profile digest and signature algorithms, signed attributes and no unsigned attributes. If certificates are embedded, require a set of unique byte-identical certificates drawn from the provider's clock path, including its clock signer. An absent certificate set is permitted.
3. Require encapsulated content type `1.2.840.113549.1.9.16.1.4` (TSTInfo) and primitive OCTET STRING content. Decode those exact octets as TSTInfo version 1 with the profile policy and no extensions. Require the SHA-256 algorithm and matching 32-byte imprint. Check the nonce for FreeTSA. If `tsa` appears in TSTInfo, require a directoryName equal to the clock subject.
4. Validate the time and authority checks above. Use `genTime` as the provider time, expressed in positive integer UTC milliseconds since the Unix epoch, strictly below 8,640,000,000,000,000.
5. Require unique signed attribute OIDs with one value apiece. Additional singleton signed attributes are permitted. Require the three attributes in the table below.
6. Verify the CMS signature under the independently trusted clock key over the original DER SignedAttributes SET, restoring the SET tag in place of the implicit `[0]` tag as in RFC 5652 section 5.4.

| Attribute | Required value |
| --- | --- |
| contentType `1.2.840.113549.1.9.3` | TSTInfo OID |
| messageDigest `1.2.840.113549.1.9.4` | Profile digest of the original encapsulated TSTInfo octets |
| SigningCertificateV2 `1.2.840.113549.1.9.16.2.47` | A single list containing one ESSCertIDv2, with the default SHA-256 algorithm omitted and certHash equal to SHA-256 of the pinned clock DER. Optional issuerSerial must match its serial and sole issuer directoryName (constructed context tag 4). |

For both the CMS and release signatures, require strict DER ECDSA encoding. The SEQUENCE contains exactly two positive INTEGERs. The magnitudes fit 48 bytes each for P-384 or 32 for P-256, plus only a required sign byte.


## GitHub release validation

Parse the `github` string as JSON. The decoded DSSE payload is also UTF-8 JSON. Each of these two JSON inputs must round-trip through `J` after removing ASCII space, TAB, CR and LF from the original for comparison. This profile contains no whitespace inside strings. Reject duplicates, alternate escapes and extra fields. Keep the original payload bytes for signature verification. Every array in this profile has exactly one element.

```text
{
  mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
  verificationMaterial: {
    certificate: {rawBytes},
    timestampVerificationData: {rfc3161Timestamps: [{signedTimestamp}]}
  },
  dsseEnvelope: {
    payloadType: "application/vnd.in-toto+json",
    payload,
    signatures: [{sig}]
  }
}
```

1. Decode `rawBytes`, `signedTimestamp`, `payload` and `sig` from nonempty canonical Base64. The first two are a DER release certificate and a DER TimeStampResp. Verify the GitHub timestamp as above with imprint equal to the 32 decoded bytes of `H(raw(sig))`.
2. At that time validate the X.509 v3 release leaf. Its issuer is `githubIssuer` when its issuer DN equals that certificate's subject, otherwise require `githubSubIssuer`. Verify issuance, the chain, validity and code-signing usage above. Require certificate signature algorithm ECDSA-SHA384. The public key algorithm is `id-ecPublicKey` (`1.2.840.10045.2.1`) with named curve P-256 (`1.2.840.10045.3.1.7`).
3. Require unique extension OIDs. Allow critical extensions only for KeyUsage, BasicConstraints, ExtendedKeyUsage and Subject Alternative Name. Require exactly one SAN, a URI equal to `https://dotcom.releases.github.com`.
4. Verify `raw(sig)` using ECDSA-SHA256 (`1.2.840.10045.4.3.2`) under this leaf. The DSSE pre-authentication encoding uses ASCII decimal byte counts without leading zeros, one space at each indicated boundary and no trailing newline. Let `T` be the UTF-8 payloadType and `B = raw(payload)`.

```text
"DSSEv1 " || decimal(length(T)) || " " || T || " " || decimal(length(B)) || " " || B
```

5. Require the following statement in `B`.

```text
{
  _type: "https://in-toto.io/Statement/v1",
  predicateType: "https://in-toto.io/attestation/release/v0.2",
  predicate: {databaseId,ownerId,packageId,purl,repository,repositoryId,tag},
  subject: [{uri,digest:{sha1}}]
}
```

- `databaseId` identifies the release. It and `ownerId, repositoryId, packageId` are positive decimal **strings** of at most 16 digits, no leading zeroes, numeric value at most 2^53 − 1. Require `packageId = repositoryId`.
- Require the numeric `ownerId` and `repositoryId` to match `M.repository.ownerId` and `M.repository.repoId`. Require the exact repository string to equal `M.repository.fullName`, including case. The owner has 1–39 ASCII alphanumeric or hyphen characters, starting and ending alphanumeric. The repository name is `pavua-witness` ignoring case.
- Require `tag = "pavua-v1-" || h` and `uri = purl = "pkg:github/" || repository || "@" || tag`. Require `sha1` to be 40 lowercase hexadecimal characters, nonzero. This identifies the release target commit. The selected project files are checked separately against their disclosed snapshots.

The trusted time comes from the timestamp over the release signature. No repository query, release caption, tag creation date or unsigned client time substitutes for this evidence.

## Optional comparisons

The default is to check every signature, commitment, link and supplied witness in the file with no extra inputs. For an independent expectation, obtain the value through a channel you trust. Copying it from the received file only checks self-consistency. Require every supplied value to match. An unavailable or malformed requested value also fails verification.

| Input | Required match |
| --- | --- |
| `--key` | `P.fingerprint`, identifying the author's signing key |
| `--receipt` | `P.receipt`, identifying the signed endpoint including exported notes |
| `--manifest` | `id`, selecting the disclosure and checkpoint evidence |
| `--owner-id` | Positive numeric account ID in verified GitHub evidence |
| `--repo-id` | Positive numeric repository ID in verified GitHub evidence |

Bare publications support only the first two of these values. For either numeric ID require at least one valid GitHub proof from the checkpoints or seal. A repository declaration alone is insufficient. Independently supplied file bytes are a separate check under [final file states](#path-validation-and-final-file-states).

## Coverage policy

An invalid signature, malformed or excessive input, unusable trust chain, bad time proof, contradictory link, altered disclosure or unmet comparison fails verification. An omitted proof and an invalid proof have different outcomes. Apply this ordered decision table only after **all** validation succeeds.

| Result | Condition |
| --- | --- |
| `conflict` | Signed `M.conflict` is true or any checkpoint has kind `reconcile`, even without time evidence |
| `verified` | All full-coverage conditions below hold |
| `partial` | At least one provider timestamp verified on a checkpoint or seal |
| `local` | Valid signed history with no externally verified time, including a bare publication |

Reports use policy `pavua-dual-witness-v1`. For state `local` they show status `unverified` to indicate that timing is unverified. For other states the status equals the state.

For full coverage require all of the following.

1. There are at least two checkpoints. The first has kind `start`, with no `edit` row at or before its sequence. The last matches `P.through` exactly. Every point after the first contains a verified `priorEvidence` link.
2. Require both providers at every checkpoint, regardless of `milestone`, and both on the seal. Require `legacyThrough = 0`, no `gap` or `pause` row, no `retro` or `recovery` checkpoint and no conflict or reconciliation.
3. At each checkpoint require `delayed = false`. Each pair of times among `at`, GitHub and FreeTSA must differ by at most 60,000 ms.
4. For each provider separately compare its time to its most recent available earlier checkpoint time. The signed difference must be between −2,000 and +360,000 ms inclusive. Waive the upper bound only when the immediately previous checkpoint kind was `pause`, `stop` or `idle` and the current kind is `start` or `resume`. A signed recording pause row still counts as a gap.
5. Export times must be within 60,000 ms of each other. For each provider the export time must be at least its greatest checkpoint time minus 2,000 ms. There is no maximum wait between the historical prefix and an export of that prefix.

The portable writer normally seeks checkpoints every five active minutes or 500 edits and at idle, note and session boundaries. The 360-second rule is the verification threshold. Redaction by itself does not break coverage. An export can meet time coverage while hiding final bytes or containing simulated `example` rows. Display those limitations independently.

From `dist` in the library ZIP, the offline Node.js CLI accepts `node pavua-verify.cjs [options] <file.pavua-share>`. Use `--json` for machine-readable output and repeat `--file <recorded/path> <local-file>` for independent file checks. With `--require-verified` only `verified` is accepted. The exit code is 0 for acceptance, 1 for a verification failure and 2 for conflict or insufficient coverage. Without `--require-verified`, `partial` and `local` also return 0. A conflict always returns 2 after successful validation.

## Size and parsing limits

MiB means 1,048,576 bytes. These are ceilings, subject to available memory. Enforce each independently.

| Input | Limit |
| --- | --- |
| Whole file | 1 byte to 160 MiB |
| Bare or nested publication | 96 MiB, including compact `J(P)` and the original bare input when applicable |
| Outer JSON scan, including publication | 16 nested containers, 300,000 total containers, 32 members per object, 100,000 elements per array. Limit the encoded token from opening quote through the character before the closing quote to 128 UTF-16 units for keys and 24 × 1,048,576 units for strings. Compare decoded keys for duplicates. |
| Publication | 1–100,000 rows, at most 512 distinct disclosed paths, 16 MiB per decoded snapshot, 1–256 notes for v2 |
| Optional file comparisons | 1–512 files when supplied, 16 MiB each, 96 MiB combined |
| Checkpoints | 0–16,384 points, 2,048 UTF-16 units per `doc`. The writer also caps the sum of `length(D) + length(J(proof))` in bytes at 64 MiB. |
| GitHub bundle | 65,536 UTF-16 units, decoded leaf at most 8,192 bytes, decoded DSSE payload at most 16,384 bytes, decoded release signature at most 128 bytes |
| Each timestamp | 32,768 bytes of DER. The preliminary FreeTSA response text limit is 98,304 units. |
| DER | Maximum depth 26, 1,500 nodes and content length 32,768 bytes per parse. Disable automatic parsing of embedded data. Decode only expected structures explicitly. |

## Implementation map

The public checks are in `src/publication.ts`, `src/continuity.ts`, `src/evidenceJson.ts`, `src/portable.ts` and `src/attest.ts`. Use `src/attestRoots.ts` for the exact authority snapshot. The synthetic vectors in the library ZIP under `vectors` (`verifier/vectors` in the extension repository) exercise the wire format and expected outcomes. Keep project journals, profile secrets and recovery keys out of the verifier.
