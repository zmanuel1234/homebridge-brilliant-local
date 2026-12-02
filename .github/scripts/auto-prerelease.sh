#!/usr/bin/env bash
# After a merge to main: when package.json's version is a beta (1.2.3-beta.4) with no GitHub release
# yet, creates the pre-release (tag v + the version, on the merged commit) and starts publish.yml for
# it. A release created with the workflow's own token doesn't start publish.yml by itself (GitHub
# never lets that token start other workflows through events), but starting it by name is allowed.
# Stable versions and any other pre-release are never released here: that stays with the maintainer.
# Needs GITHUB_REPOSITORY and GITHUB_SHA, and the gh CLI signed in (GH_TOKEN).
set -euo pipefail
version="$(node -p "require('./package.json').version")"
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]]; then
  echo "Version $version is not a beta: no automatic release (create it on GitHub)."
  exit 0
fi
tag="v$version"
if gh release view "$tag" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then
  echo "Release $tag already exists: nothing to do. (If its publish never started, run publish.yml with tag=$tag.)"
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
gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "$tag" --prerelease --notes ""
if ! gh workflow run publish.yml --repo "$GITHUB_REPOSITORY" -f tag="$tag"; then
  echo "::error::Release $tag was created but publish.yml did not start: run publish.yml with tag=$tag."
  exit 1
fi
echo "Created pre-release $tag and started publish.yml for it."
