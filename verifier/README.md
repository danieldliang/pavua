# pavua verifier library · 2.2.2

Check one `.pavua-share` locally. The [Apache-2.0](https://github.com/danieldliang/pavua/blob/v2.2.2/LICENSE) library includes a Node.js CLI, Node and browser modules, source, a locked build project, the evidence specification and synthetic test cases. Verification needs no network connection, VS Code installation, pavua profile, GitHub access, credentials or recovery key.

For visual review, open the [official viewer](https://danieldliang.github.io/pavua/) and try the built-in demo. It uses synthetic edits with local signatures and no independent timestamps. The page checks shares, optional expected values and comparison files in the browser. The viewer does not upload them. Opening the hosted page contacts GitHub Pages, which [logs visitor IP addresses](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection). Using the hosted viewer requires trusting the code served on that visit. For sensitive review, authenticate a fixed HTML file or rebuild it from reviewed source, disconnect and open the local file before selecting any evidence.

The release ZIP also includes an optional Windows recorder for [Delta and Zed](https://github.com/danieldliang/pavua/blob/v2.2.2/companion/README.md) under **delta**. To record, double-click **delta/pavua.cmd**. The viewer and CLI run independently of this folder.

## Getting a trusted copy

Choose a verifier independently of the person supplying the history. Treat the submission as data. Never run code from a submitted snapshot or rely solely on a report accompanying a share.

1. Find [release v2.2.2](https://github.com/danieldliang/pavua/releases/tag/v2.2.2) in `danieldliang/pavua`. Download the [self-contained HTML viewer](https://github.com/danieldliang/pavua/releases/download/v2.2.2/pavua-verify-2.2.2.html) or [library ZIP](https://github.com/danieldliang/pavua/releases/download/v2.2.2/pavua-2.2.2-library.zip). Save the original bytes before opening or extracting them.
2. Obtain the checksum manifest, its detached signature and the release public key from that release. Confirm the expected version and SHA-256 fingerprint of the public key's DER SubjectPublicKeyInfo through an independent channel you trust. An expected artifact digest obtained independently can also be compared directly.
3. Verify the manifest signature and artifact hash using one of the methods below. A digest or fingerprint from the same download alone cannot establish the maintainer's identity. The release key is separate from recording keys and timestamp certificates.

### Check with Node.js

Review the [release checker source](https://github.com/danieldliang/pavua/blob/v2.2.2/verifier/CHECK-RELEASE.mjs) before saving and running `CHECK-RELEASE.mjs`, or use a previously trusted copy. Place `pavua-2.2.2-release-public.pem`, `pavua-2.2.2-SHA256SUMS.txt`, its `.sig` and the selected artifacts together. Replace `EXPECTED_FINGERPRINT` with the trusted 64-digit hexadecimal value. Run the following from that folder to authenticate the HTML viewer before use.

```text
node CHECK-RELEASE.mjs EXPECTED_FINGERPRINT pavua-2.2.2-SHA256SUMS.txt pavua-verify-2.2.2.html
```

Substitute `pavua-2.2.2-library.zip` or `pavua-2.2.2.vsix` as needed. Omitting artifact names checks every file listed in the signed manifest. The checker verifies the expected release key, detached signature over the exact manifest bytes and SHA-256 of each requested artifact. Missing files, unlisted requests and mismatches fail.

### Check with OpenSSL

Use OpenSSL 3.5 or a compatible tool. Compare the public key digest to the independent fingerprint, verify the signature and then compare each artifact digest to the signed manifest. Stop on any discrepancy.

```text
openssl pkey -pubin -in pavua-2.2.2-release-public.pem -outform DER -out public.der
openssl dgst -sha256 public.der
openssl pkeyutl -verify -pubin -inkey pavua-2.2.2-release-public.pem -rawin -in pavua-2.2.2-SHA256SUMS.txt -sigfile pavua-2.2.2-SHA256SUMS.txt.sig
openssl dgst -sha256 pavua-verify-2.2.2.html
```

## Run the CLI

Extract `pavua-2.2.2-library.zip` and open a terminal in the extracted project. Use Node.js 22.15.0 or later. The compiled CLI and modules in `dist` work without installing packages. Keep `pavua-verify.cjs` beside `pavua-verifier.cjs`. The package also declares the command `pavua-verify` for installations that expose npm binaries.

```text
node dist/pavua-verify.cjs history.pavua-share
node dist/pavua-verify.cjs --require-verified --json history.pavua-share
node dist/pavua-verify.cjs --file src/main.ts submission/src/main.ts --file README.md submission/README.md history.pavua-share
```

From `dist` the syntax is `node pavua-verify.cjs [options] <file.pavua-share>`. Choose regular local files for the share and any candidates. URLs and symbolic links are rejected. Use `--help` for usage or `--version` for the installed version. No command uploads evidence or looks up a repository.

| Option | Effect |
| --- | --- |
| `--json` | Print machine-readable results to standard output. For a validated share read the nested `verificationReport`. |
| `--require-verified` | Require full time coverage in addition to valid evidence. |
| `--file <recorded/path> <local-file>` | Check the exact final bytes of an explicitly chosen file. Repeat for distinct recorded paths. |
| `--key <hex>` | Expect a signer fingerprint. |
| `--receipt <hex>` | Expect the signed cutoff and any exported notes. |
| `--manifest <hex>` | Expect the precise portable disclosure and checkpoint evidence. |
| `--owner-id <id>`, `--repo-id <id>` | Expect a numeric identity in the verified GitHub evidence. Either can be used alone. |

All comparisons are optional. Supply independently trusted values. Digests are 64 hexadecimal digits. GitHub IDs are positive decimal integers. Each supplied expectation must match. Older bare publications support only the signer and receipt expectations.

**Always check the exit code.** Code 0 means validation succeeded and the requested policy passed. Without `--require-verified` this includes partial and local coverage. Code 1 indicates invalid input, a failed check, an unmet expectation or differing file bytes. Code 2 indicates a signed conflict in either mode, or partial or local coverage with `--require-verified`.

## Review a submission visually

1. Open `pavua-verify-2.2.2.html` locally in a current Chrome or Edge browser. A source build produces `dist/pavua-verify.html`. Select one share or drop it onto the page. In VS Code, choose **pavua: Settings → Verify a shared history…** or right-click a local `.pavua-share` file in the Explorer of a trusted workspace and choose **pavua: Verify Shared History**.
2. Review the cutoff, signer, repository, gaps, timestamps, conflicts and hidden records. Replay disclosed edits and read the shared notes. Choose **Compare revisions** and move the sliders in the browser, or hold a reference and scrub in VS Code.
3. Choose **Compare folder** or **Compare ZIP** in VS Code or the browser to check a submission against the signed cutoff. Use **Compare file** for one path.
4. Use **Download report** in the browser or **Save report…** in VS Code. A new project comparison replaces earlier file results. The CLI accepts repeated `--file` options.

### Compare a submitted project

Select the project root or a ZIP. Relative paths are compared without regard to case, following the Windows journal. The viewer checks the signed cutoff independently of the replay position. When every ZIP file is inside one directory, no paths match directly and removing that enclosing directory yields a match, the viewer uses it as the root. Check the root shown. The verifier works locally without extracting the ZIP or executing project files.

Only available final bytes can match. Differences, missing files and unexpected files at deleted paths are mismatches. Redacted final changes and unresolved gaps are unverified. Extra files have no corresponding disclosed path and can include files entirely withheld by the sender. A comparison covers only the selected files and disclosed paths. The history verdict remains separate.

Choose a regular local folder with at most 10,000 files or a standard unencrypted ZIP of up to 512 MiB and 10,000 entries. ZIP files can use stored or Deflate entries with ASCII or UTF-8 names. Avoid links, ambiguous paths, ZIP64 and split archives. For an unsupported archive choose the original folder. Compared files are limited to 16 MiB per file and 96 MiB combined.

The JSON report includes `projectComparison` with counts, an outcome and results for disclosed paths. Extra file names, local folder and ZIP names and file contents stay out of the report. An incomplete comparison leaves `projectFiles` unchecked unless a known mismatch was found.

## Understanding reports

| Status | Meaning |
| --- | --- |
| `verified` | Both witnesses cover the linked history and exact signed disclosure through the selected endpoint under the bundled policy. |
| `partial` | Some external time evidence verified. Review missing or delayed receipts, gaps and retrospective segments. |
| `unverified` | Signatures checked with no verified external time coverage. The internal state is `local`. |
| `conflict` | A signed declaration or reconciliation discloses competing branches. Review those histories separately. |

On a verification failure, reject the input. An unfamiliar provider may require an independently trusted update. File comparisons are separate from time coverage. A byte mismatch returns code 1 and `state: "error"` at the top of the CLI JSON output. The nested report can still show valid time coverage alongside `projectFiles: "mismatch"`.

A report includes the input SHA-256, policy, trust snapshot digest, signer, endpoint, signed-note positions, checkpoint times, optional checks and file outcomes. Compared relative paths and public identifiers can appear. Source bodies, local file locations, private keys and note text stay out of the report. A saved report is editable. Recompute it from the original share.

A timestamp shows that a commitment existed by that time. A verified prefix can be earlier than the latest version. Verification cannot establish human authorship, identify every AI contribution, reveal hidden text or discover other branches or later revocations. See `PORTABLE.md` for the wire format and acceptance rules.

## Library API

Require `dist/pavua-verifier.cjs` in Node.js or import `dist/pavua-verifier.mjs` in a browser application. Both expose the same read-only API. This CommonJS example requires full coverage.

```js
const { readFileSync } = require('node:fs')
const { verifyEvidence } = require('./dist/pavua-verifier.cjs')

verifyEvidence(readFileSync('history.pavua-share'))
  .then(({ verificationReport }) => {
    console.log(verificationReport)
    if (verificationReport.status !== 'verified') process.exitCode = 2
  })
  .catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
```

- `verifyEvidence(bytes, expectations)` returns a promise for `verificationReport`, the authenticated `publication` and final `files` states. Inspect the status even when the promise resolves.
- `inspectEvidence(bytes, expectations)` resolves to `{ shareSha256, proof, verified, report, events }` for integrations. Inspect `proof.rows` for authenticated records, `verified.files` for final states and `events` for checkpoint times.
- Supply a `Uint8Array` for the share. The optional second argument accepts `key`, `receipt`, `manifest`, `ownerId`, `repoId` and `files`. Use lowercase hexadecimal digests, positive integer IDs and a mapping from recorded relative paths to `Uint8Array` values. Unrecognized options, unsupported trust, malformed evidence and unmet comparisons reject the promise. There is no trust override.

Render disclosures as plain text. Run larger checks in an isolated worker. The build shares verification and serialization code with the writer, removes unused writer functions and replaces editor-only imports with throwing stubs. The public interface cannot sign or record.

## Build from source

Use Node.js 22.15.0+ and npm on Windows, macOS or Linux. Review the [tagged source](https://github.com/danieldliang/pavua/tree/v2.2.2) or the checked library ZIP. Verify the expected commit independently. A displayed version or commit identifier alone cannot establish what code is running.

### Audit the inputs

- Check `package.json`, `package-lock.json`, `scripts/offline.mjs`, `scripts/verify-cli.mjs`, browser entry points under `web` and the embedded synthetic example in `web/example.json`. Preserve the example's original bytes. Regenerating it changes its signatures and the HTML.
- Follow `src/independent.ts` through `src/portable.ts`, `src/publication.ts` and `src/continuity.ts`. Review the JSON limits, proof checks and reporting in `src/evidenceJson.ts`, `src/attest.ts` and `src/verificationReport.ts`. Check the certificate and revocation snapshot in `src/attestRoots.ts` against the [verification specification](https://github.com/danieldliang/pavua/blob/v2.2.2/PORTABLE.md).
- Use a clean build directory. Keep a separate copy of the original release files for comparison. Leave `PAVUA_READER_DIR` unset so the output goes to `dist`. Add `--offline` to `npm ci` only if the cache already contains the locked dependencies.

### Build the library project

Work from the extracted library ZIP, or assemble that project from the public repository as described below. Set `PAVUA_SOURCE_COMMIT` to the reviewed 40-character lowercase hexadecimal Git commit. The library includes this value in `SOURCE_COMMIT.txt` at the project root. If the environment variable is unset, the viewer build reads this file automatically. Without either value it displays `local`. Confirm the commit matches the revision you intend to build.

In PowerShell, run the following from the library project.

```powershell
$env:PAVUA_SOURCE_COMMIT = (Get-Content -Raw -LiteralPath .\SOURCE_COMMIT.txt).Trim()
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run build
npm.cmd test
```

In a POSIX shell, use these commands.

```sh
export PAVUA_SOURCE_COMMIT="$(cat SOURCE_COMMIT.txt)"
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test
```

### Build from the public repository

In a clean checkout of the release commit, run the following at the repository root. In PowerShell use `$env:PAVUA_SOURCE_COMMIT = (git rev-parse HEAD).Trim()` for the first line and `npm.cmd` in place of `npm`.

```sh
export PAVUA_SOURCE_COMMIT="$(git rev-parse HEAD)"
npm ci --ignore-scripts --no-audit --no-fund
npm run build:readers
npm run build:verifier
```

The first build command produces the viewer and compiled tools in `dist`. The second assembles the independent project in a fresh `dist/verifier-source`, or in an empty directory specified by `PAVUA_SOURCE_DIR`. To compare both builds, repeat the library project steps there with the same Node.js and npm versions.

### Compare the outputs

Hash all four generated files. For example, in PowerShell run the following in each project.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\dist\pavua-verify.html, .\dist\pavua-verify.cjs, .\dist\pavua-verifier.cjs, .\dist\pavua-verifier.mjs
```

On macOS use `shasum -a 256` and on Linux use `sha256sum` with the same four file paths. Check all 64 digits for each file, ignoring hex case. Compare the generated HTML with the signed manifest entry for `pavua-verify-2.2.2.html`. Compare the CLI and the two modules with the corresponding files from the authenticated library ZIP. The HTML is a separate release artifact. If any output differs, investigate the exact source, commit value, dependencies and build environment before relying on it.

## Conformance tests

`npm test` runs synthetic cases against the Node module, browser module and CLI. `vectors/manifest.json` lists expected results and hashes. The examples cover valid local signatures, signed conflicts, recording gaps, redactions and invalid inputs. Preserve the vector bytes exactly. To include an already built extension worker, add `--worker`.

```text
npm test -- --worker PATH_TO_EXTENSION/dist/shareWorker.js
```

The actual HTML page has a separate browser test. Install Python Playwright separately and choose an installed Chrome or Edge binary. Run with Python assertions enabled.

```text
python scripts/browser-vectors.py --chrome PATH_TO_BROWSER
python scripts/project-smoke.py dist/pavua-verify.html --channel chrome
```

The public corpus excludes account-linked receipts and credentials. If you have an independently archived two-provider fixture named `test.pavua-share`, the vector suites accept `--fixture DIRECTORY`. The separate smoke test requires a fully witnessed share with notes, hidden records and a disclosed final file, plus JSON containing all five expected values (`key`, `receipt`, `manifest`, `ownerId`, `repoId`). Keep these inputs outside the public project.

```text
python scripts/standalone-smoke.py PATH_TO_SHARE PATH_TO_EXPECTATIONS_JSON --chrome PATH_TO_BROWSER
```
