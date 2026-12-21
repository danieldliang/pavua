#!/usr/bin/env bash
# This job receives a detached signature, never the signing key.
set -euo pipefail
repo=danieldliang/pavua
[[ "$GITHUB_REPOSITORY" == "$repo" && "$GITHUB_REF" == refs/heads/main ]]
version=$(jq -r .version package.json)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
tag="v$version"
prefix="pavua-$version"
sums="$prefix-SHA256SUMS.txt"
viewer="pavua-verify-$version.html"
fingerprint=da9c204dabc66589eb4a25dc6c29e582ef88fb762aa235a77f2b1304a39041e4
[[ "$SIGNATURE" =~ ^[A-Za-z0-9+/]{86}==$ ]]
printf '%s' "$SIGNATURE" | base64 --decode > "release/$sums.sig"
cp verifier/release-public.pem "release/$prefix-release-public.pem"
node verifier/CHECK-RELEASE.mjs "$fingerprint" "release/$sums" "$viewer" "$prefix-library.zip" "pavua-$version.vsix"
[[ $(wc -l < "release/$sums") == 3 ]]
grep -Fq "id=\"sourceCommit\">$GITHUB_SHA</code>" "release/$viewer"
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
cd release
for file in "$viewer" "$prefix-library.zip" "pavua-$version.vsix" "$sums"; do
  gh attestation verify "$file" --repo "$repo" --source-digest "$GITHUB_SHA" \
    --signer-workflow "$repo/.github/workflows/candidate.yml" --deny-self-hosted-runners
done
printf '%s\n' \
  'Press **Ctrl+Shift+P** and type **pavua**. The Command Palette shows **Start Recording** or **Stop Recording**, plus **Open History**, **Verify Shared History** and **Settings**. Stop stays available when you pause or switch away from the editor.' \
  '' \
  'Use the sidebar for individual folders and the status bar to pause or resume. Find witnessing under **Settings → GitHub and timestamps**, recovery under **Encryption and recovery keys**, and advanced tools under **More actions**. Existing command IDs and shortcuts still work.' \
  '' \
  'The full name is **Provenance And Versioning Using Attestations**. This update keeps existing histories, shares and witnessing preferences.' \
  '' \
  "[Witnessing setup and privacy](https://github.com/$repo/blob/$tag/README.md#github-checkpoints) · [Project exceptions](https://github.com/$repo/blob/$tag/README.md#project-exceptions-and-turning-off-the-default)" \
  '' \
  "[Open the viewer](https://danieldliang.github.io/pavua/$tag/) · [Verification guide](https://github.com/$repo/blob/$tag/verifier/README.md) · [Source](https://github.com/$repo/tree/$tag)" \
  '' \
  "For a fixed offline viewer, download $viewer from this release and verify it before opening a share. The library ZIP includes the CLI and its source. The VSIX contains the VS Code extension. For Delta or Zed, extract $prefix-library.zip and start delta/pavua.cmd with Node.js 22.19 or newer. See the [upgrade guide](https://github.com/$repo/blob/$tag/README.md#upgrading-from-earlier-versions) before changing VS Code versions." \
  '' \
  'The built-in demo uses synthetic edits and local signatures only. A valid history does not identify the author or prove that a human made the edits.' > ../notes.md
files=("$viewer" "$prefix-library.zip" "pavua-$version.vsix" "$sums" "$sums.sig" "$prefix-release-public.pem")
gh release create "$tag" --repo "$repo" --draft --target "$GITHUB_SHA" --title "pavua $version" --notes-file ../notes.md "${files[@]}"
gh api "repos/$repo/releases?per_page=100" | jq -e --arg tag "$tag" --arg sha "$GITHUB_SHA" \
  '[.[] | select(.tag_name == $tag and .draft and .target_commitish == $sha)] | if length == 1 then .[0] else error("Unexpected draft") end' > ../draft.json
[[ $(jq '.assets | length' ../draft.json) == 6 ]]
for file in "${files[@]}"; do
  digest=$(sha256sum "$file" | cut -d' ' -f1)
  jq -e --arg name "$file" --arg digest "sha256:$digest" 'any(.assets[]; .name == $name and .state == "uploaded" and .digest == $digest)' ../draft.json
done
id=$(jq -r '.id' ../draft.json)
gh api "repos/$repo/releases/$id" -X PATCH -F draft=false -f make_latest=true |
  jq -e '.immutable == true and .draft == false'
