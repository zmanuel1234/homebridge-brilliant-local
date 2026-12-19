#!/usr/bin/env bash
# For a pull request: when it changes anything that ends up in the published package (not only tests,
# docs, markdown files or .github), package.json's version must be newer than the base branch's, and
# CHANGELOG.md must have a section with text under it for that version. This is what keeps every merge
# to main releasable, so auto-release.yml never finds a version it can't release.
# Usage: check-version-bump.sh <base ref, e.g. origin/main>. Needs git history back to the merge base.
set -euo pipefail
base="${1:?base ref}"
mb="$(git merge-base "$base" HEAD)"
changed="$(git diff --name-only "$mb" HEAD)"
code="$(printf '%s\n' "$changed" | grep -v -E '^$|^\.github/|^test/|^docs/|\.md$|^\.gitignore$' || true)"
if [ -z "$code" ]; then
  echo "Only tests, docs or .github changed: no version bump needed."
  exit 0
fi
new="$(node -p "require('./package.json').version")"
old="$(git show "$mb:package.json" | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).version")"
if [ "$new" = "$old" ]; then
  echo "::error::This pull request changes the package ($(printf '%s' "$code" | head -3 | tr '\n' ' ')...) but package.json's version is still $old. Bump the version and add its CHANGELOG.md section."
  exit 1
fi
# Is version $1 newer than $2 (semver order: 2.0.0-beta.2 < 2.0.0-beta.10 < 2.0.0)?
if ! node -e '
  const parse = (v) => { const [core, pre] = v.split(/-(.+)/); return { n: core.split(".").map(Number), pre: pre ? pre.split(".") : [] }; };
  const [a, b] = [parse(process.argv[1]), parse(process.argv[2])];
  for (let i = 0; i < 3; i++) { if (a.n[i] !== b.n[i]) process.exit(a.n[i] > b.n[i] ? 0 : 1); }
  if (!a.pre.length || !b.pre.length) process.exit(!a.pre.length && b.pre.length ? 0 : 1);
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === undefined || y === undefined) process.exit(y === undefined ? 0 : 1);
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) process.exit(Number(x) > Number(y) ? 0 : 1);
    if (nx !== ny) process.exit(ny ? 0 : 1);
    process.exit(x > y ? 0 : 1);
  }
  process.exit(1);' "$new" "$old"; then
  echo "::error::package.json's version $new is not newer than $old on the base branch."
  exit 1
fi
if git tag -l "v$new" | grep -q . || git ls-remote --exit-code --tags origin "refs/tags/v$new" >/dev/null 2>&1; then
  echo "::error::Version $new already has a release tag (v$new): use a newer version."
  exit 1
fi
# The lines after "## <version>" up to the next "## " (as publish.yml takes the release notes)
notes="$(awk -v v="$new" '
  /^## / { if (found) exit; split($0, a, " "); h = a[2]; gsub(/^\[|\]$/, "", h); sub(/^v/, "", h); if (h == v) { found = 1; next } }
  found { print }
' CHANGELOG.md)"
if [ -z "$(printf '%s' "$notes" | tr -d '[:space:]')" ]; then
  echo "::error::CHANGELOG.md has no \"## $new\" section with text under it."
  exit 1
fi
echo "Version $old -> $new, with a CHANGELOG section."
