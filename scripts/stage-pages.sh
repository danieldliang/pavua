#!/usr/bin/env bash
# Publish only the bytes of verified release assets. Rebuilding the site
# preserves a separate path for each published stable version.
set -euo pipefail
repo=danieldliang/pavua
[[ "$GITHUB_REPOSITORY" == "$repo" && "$GITHUB_REF" == refs/heads/main ]]
fingerprint=da9c204dabc66589eb4a25dc6c29e582ef88fb762aa235a77f2b1304a39041e4
latest=$(gh api "repos/$repo/releases/latest" --jq '.tag_name')
[[ "$latest" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
gh api --paginate "repos/$repo/releases?per_page=100" --jq '.[] | select(.immutable and (.draft | not) and (.prerelease | not)) | .tag_name' > "$RUNNER_TEMP/versions"
mkdir site
while IFS= read -r tag; do
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
  v=$(printf '%s' "$tag" | cut -c2-)
  name=pavua
  verb=verify
  if [[ "$tag" == v1.* ]]; then name="${name^}"; verb="${verb^}"; fi
  html="$name-$verb-$v.html"
  sums="$name-$v-SHA256SUMS.txt"
  dir="$RUNNER_TEMP/$tag"
  gh release download "$tag" --repo "$repo" -D "$dir" -p "$html" -p "$sums" -p "$sums.sig" -p "$name-$v-release-public.pem"
  node verifier/CHECK-RELEASE.mjs "$fingerprint" "$dir/$sums" "$html"
  gh release verify-asset "$tag" "$dir/$html" --repo "$repo"
  mkdir "site/$tag"
  cp "$dir/$html" "site/$tag/index.html"
done < "$RUNNER_TEMP/versions"
cp "site/$latest/index.html" site/index.html
cmp site/index.html "site/$latest/index.html"
