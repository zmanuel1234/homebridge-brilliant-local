#!/usr/bin/env bash
# After a merge to main: when package.json's version has no GitHub release yet, creates it (tag v +
# the version, on the merged commit) and starts publish.yml for it: a stable version (1.2.3) becomes
# a normal release, a beta (1.2.3-beta.4) a pre-release. Any other version (1.0.0-rc.1, 1.2.3-dev-1)
# is never released here: create that one on GitHub yourself. A release created with the workflow's
# own token doesn't start publish.yml by itself (GitHub never lets that token start other workflows
# through events), but starting it by name is allowed. publish.yml still runs the repository's
# release checks and publishes nothing if they fail.
# Needs GITHUB_REPOSITORY and GITHUB_SHA, and the gh CLI signed in (GH_TOKEN).
set -euo pipefail
version="$(node -p "require('./package.json').version")"
flag=()
if [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]]; then
  flag=(--prerelease)
elif ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Version $version is neither a stable version nor a beta: no automatic release (create it on GitHub)."
  exit 0
fi
tag="v$version"
if gh release view "$tag" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
  # A release whose publish never started (gh workflow run failed last time) must not look finished
  name="$(node -p "require('./package.json').name")"
  if [ -z "$(npm view "$name@$version" version --prefer-online 2>/dev/null || true)" ]; then
    echo "::error::Release $tag exists but npm has no $name@$version: its publish may not have started or is still running. If it is not running, run publish.yml with tag=$tag."
    exit 1
  fi
  echo "Release $tag already exists: nothing to do."
  exit 0
fi
# The lines after "## <version>" up to the next "## " (as publish.yml takes the release notes); they must not be empty
notes="$(awk -v v="$version" '
  /^## / { if (found) exit; split($0, a, " "); h = a[2]; gsub(/^\[|\]$/, "", h); sub(/^v/, "", h); if (h == v) { found = 1; next } }
  found { print }
' CHANGELOG.md)"
if [ -z "$(printf '%s' "$notes" | tr -d '[:space:]')" ]; then
  echo "::error::CHANGELOG.md has no \"## $version\" section with text under it, so no release was made. Add it, then run this workflow again."
  exit 1
fi
gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "$tag" "${flag[@]}" --notes ""
if ! gh workflow run publish.yml --repo "$GITHUB_REPOSITORY" -f tag="$tag"; then
  echo "::error::Release $tag was created but publish.yml did not start: run publish.yml with tag=$tag."
  exit 1
fi
echo "Created release $tag and started publish.yml for it."
