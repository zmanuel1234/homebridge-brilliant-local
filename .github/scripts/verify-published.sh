#!/usr/bin/env bash
# After publish.yml published a version: checks that npm, the git tag and the GitHub release agree,
# and fails loudly if not. Waits up to ~10 minutes for npm to list the version (it can lag), then:
#   - the version is on npm, under the dist-tag publish.yml chose (previous/beta/dev/latest),
#   - npm's package is byte-for-byte the .tgz attached to the release (same sha512 integrity),
#   - the release exists, is not a draft, and its pre-release box matches the version,
#   - the release has that .tgz attached, and the tag v<version> exists on a commit that is on main.
# Needs in the environment: NAME (package name), VERSION, TAG, GITHUB_REPOSITORY, GH_TOKEN; run in the
# directory holding the package's .tgz. Set VERIFY_WAIT=0 to not wait (tests).
set -euo pipefail
: "${NAME:?}" "${VERSION:?}" "${TAG:?}" "${GITHUB_REPOSITORY:?}"
wait_s="${VERIFY_WAIT:-600}"
fail=0
bad() { echo "::error::$*"; fail=1; }
deadline=$((SECONDS + wait_s))
npm_integrity=""
while :; do
  npm_integrity="$(npm view "$NAME@$VERSION" dist.integrity --prefer-online 2>/dev/null || true)"
  [ -n "$npm_integrity" ] && break
  [ "$SECONDS" -ge "$deadline" ] && break
  sleep 15
done
if [ -z "$npm_integrity" ]; then
  bad "npm does not list $NAME@$VERSION (waited ${wait_s}s). Check the publish step, then run publish.yml with tag=$TAG."
else
  local_integrity="sha512-$(openssl dgst -sha512 -binary ./*.tgz | base64 -w0)"
  [ "$npm_integrity" = "$local_integrity" ] || bad "npm's $NAME@$VERSION is not the package attached to the release (integrity differs)."
  case "$VERSION" in *-dev-*|*-git-*) want=dev ;; *-*) want=beta ;; *) want="" ;; esac
  tags="$(npm view "$NAME" dist-tags --json --prefer-online 2>/dev/null || echo '{}')"
  tagged="$(printf '%s' "$tags" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s||"{}");console.log(Object.keys(t).filter(k=>t[k]===process.argv[1]).join(" "))})' "$VERSION")"
  if [ -n "$want" ]; then
    case " $tagged " in *" $want "*) ;; *) bad "npm's \"$want\" tag does not point at $VERSION (tags on it: ${tagged:-none}).";; esac
  else
    case " $tagged " in *" latest "*|*" previous "*) ;; *) bad "$VERSION is stable but npm's \"latest\" and \"previous\" tags do not point at it (tags on it: ${tagged:-none}).";; esac
  fi
fi
rel="$(gh release view "$TAG" --repo "$GITHUB_REPOSITORY" --json isDraft,isPrerelease,assets 2>/dev/null || true)"
if [ -z "$rel" ]; then
  bad "There is no GitHub release $TAG."
else
  field() { printf '%s' "$rel" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[process.argv[1]]))' "$1"; }
  [ "$(field isDraft)" = false ] || bad "Release $TAG is still a draft."
  case "$VERSION" in *-*) wantpre=true ;; *) wantpre=false ;; esac
  want_asset="$(basename ./*.tgz)"
  printf '%s' "$rel" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit(JSON.parse(s).assets.some(a=>a.name===process.argv[1])?0:1))' "$want_asset" \
    || bad "Release $TAG has no attached package $want_asset."
  [ "$(field isPrerelease)" = "$wantpre" ] || bad "Release $TAG's pre-release box is $(field isPrerelease), but $VERSION needs $wantpre."
fi
tagsha="$(gh api "repos/$GITHUB_REPOSITORY/commits/$TAG" --jq .sha 2>/dev/null || true)"
if [ -z "$tagsha" ]; then
  bad "The git tag $TAG does not exist."
else
  default="$(gh api "repos/$GITHUB_REPOSITORY" --jq .default_branch 2>/dev/null || echo main)"
  st="$(gh api "repos/$GITHUB_REPOSITORY/compare/$tagsha...$default" --jq .status 2>/dev/null || true)"
  case "$st" in identical|ahead) ;; *) bad "The git tag $TAG ($tagsha) is not on $default (compare says: ${st:-unknown}).";; esac
fi
if [ "$fail" = 0 ]; then echo "npm, the git tag $TAG and the GitHub release agree on $NAME@$VERSION."; fi
exit "$fail"
