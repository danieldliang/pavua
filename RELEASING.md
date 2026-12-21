# Releasing pavua

The public project has three downloadable products. Each release ships the Windows VSIX, the standalone HTML reader and the verifier library ZIP. The ZIP includes the optional Delta companion in its own folder, Node and browser modules, the Node CLI, source, licenses and synthetic test vectors. The detached signature, checksum manifest and public key are verification metadata.

The three workflows run by explicit dispatch on main. A push, pull request or new tag does not publish software. Keep repository-wide immutable releases enabled and configure Pages to use GitHub Actions. Keep private signing material, history stores, real witness receipts and recovery keys outside the checkout.

## 1. Build and audit

Update package versions, lockfiles, the viewer and extension links, tests and guides together. Review changes, including pinned action commits and dependency locks. Run **Build and attest** on the intended main commit. Its Windows job compiles and tests the extension, builds the two copies of the independent verifier, compares them and assembles the candidate. A separate job attests the outputs using the workflow identity.

For a local reproduction use a clean Windows checkout, Node.js 22.19.0 and Python 3.9 or later. Begin with empty staging and release paths. In PowerShell run each command only after the previous one succeeds.

```powershell
$env:PAVUA_SOURCE_COMMIT = git rev-parse HEAD
$env:PAVUA_SOURCE_DIR = Join-Path $env:TEMP "pavua-verifier-$env:PAVUA_SOURCE_COMMIT"
npm ci --ignore-scripts --no-audit --no-fund
npm run package
node --test dist/*.test.js
.\scripts\Test-Vsix.ps1
npm run build:readers
npm run build:verifier
$worker = (Resolve-Path .\dist\shareWorker.js).Path
Push-Location $env:PAVUA_SOURCE_DIR
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test -- --worker $worker
Pop-Location
python scripts/package-release.py $env:PAVUA_SOURCE_DIR release
```

Use the [independent build guide](verifier/README.md) for browser checks and optional offline witness tests. The public corpus contains synthetic examples. Keep their bytes unchanged within a release. Regenerate the entire synthetic set only for a deliberate format revision. The demo generator refuses to replace the existing signed example.

## 2. Approve a candidate

Download the candidate artifact from the successful run into an empty directory. Inspect the exact commit and compare the HTML and archive contents against the local build, including the embedded source commit, dependencies and all packaged files. Review the three manifest lines. Check each digest and verify the builder's identity with GitHub CLI, for example

```text
gh attestation verify pavua-verify-2.2.2.html -R danieldliang/pavua --source-digest COMMIT_SHA --signer-workflow danieldliang/pavua/.github/workflows/candidate.yml --deny-self-hosted-runners
```

Sign the reviewed candidate manifest locally on the signing machine. Use an existing Windows CurrentUser protected Ed25519 release key. Do not pass private keys to Actions. The signing identity is separate from every recorder identity.

```text
node scripts/sign-release.mjs PATH_TO_PRIVATE_KEY.dpapi CANDIDATE/pavua-2.2.2-SHA256SUMS.txt
node verifier/CHECK-RELEASE.mjs EXPECTED_FINGERPRINT CANDIDATE/pavua-2.2.2-SHA256SUMS.txt
```

Confirm the signing identity separately. The SHA-256 fingerprint of the current public key's DER SubjectPublicKeyInfo is `da9c204dabc66589eb4a25dc6c29e582ef88fb762aa235a77f2b1304a39041e4`. Communicate that fingerprint through an independent channel. Preserve historical trust material when rotating keys.

## 3. Publish and deploy

Confirm immutability is still enabled before dispatching **Publish approved release** on the same commit. Supply the candidate workflow run ID and Base64 of the detached 64-byte signature. The workflow verifies the signature, build attestations and all draft asset digests before publishing. Once published, fixes require a new version.

Verify the tag, the Immutable badge and each download. Run **Deploy verified viewer** on main to copy the exact signed HTML assets of stable immutable releases to their versioned paths. The root serves the latest stable version. Check the live root and versioned URL against the released digest. A Pages deployment can change. For a durable reference use the tagged release.

```text
gh release verify v2.2.2 -R danieldliang/pavua
gh release verify-asset v2.2.2 pavua-verify-2.2.2.html -R danieldliang/pavua
```
