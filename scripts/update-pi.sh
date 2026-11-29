#!/usr/bin/env bash
# Installs or updates homebridge-brilliant-local on the Homebridge computer, from a release of
# this (private) GitHub repository. The plugin isn't on npm, so the Homebridge UI can't do it.
#
#   update-pi.sh              the newest stable release
#   update-pi.sh v0.2.0-beta.1   a given release (a pre-release, or an older one to roll back)
#
# Needs: the GitHub CLI (gh), logged in with a token that can read this repository (a
# fine-grained token with "Contents: read-only" on this one repository is enough).
# Run it as the user that owns the Homebridge folder (Homebridge's service user), not root.
#
# The package is kept in <homebridge folder>/packages/ because npm records where it was installed
# from: a file in a temporary folder would break every later "npm install" there, including the
# Homebridge UI's own plugin installs. Older copies are removed after a successful install.
set -euo pipefail

REPO="zmanuel1234/homebridge-brilliant-local"
NAME="homebridge-brilliant-local"
HB_DIR="${HB_DIR:-/var/lib/homebridge}"
tag="${1:-}"

command -v gh >/dev/null || { echo "The GitHub CLI (gh) isn't installed." >&2; exit 1; }
command -v npm >/dev/null || { echo "npm isn't on the PATH (Homebridge's own is in /opt/homebridge/bin)." >&2; exit 1; }
[ -f "$HB_DIR/package.json" ] || { echo "$HB_DIR doesn't look like a Homebridge folder (set HB_DIR)." >&2; exit 1; }
owner="$(stat -c %U "$HB_DIR")"
if [ "$(id -un)" != "$owner" ]; then
  echo "Run this as $owner, the owner of $HB_DIR (not with sudo)." >&2
  exit 1
fi
gh auth status >/dev/null 2>&1 || { echo "gh isn't logged in: run gh auth login with a read-only token for $REPO." >&2; exit 1; }

if [ -z "$tag" ]; then
  tag="$(gh release view --repo "$REPO" --json tagName --jq .tagName)" \
    || { echo "No stable release of $REPO yet; give a tag to install a pre-release." >&2; exit 1; }
fi
version="${tag#v}"
installed="$(node -p "try { require('$HB_DIR/node_modules/$NAME/package.json').version } catch { '' }")"
echo "Installed: ${installed:-none}. Installing: $version ($tag)."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
gh release download "$tag" --repo "$REPO" --pattern '*.tgz' --pattern SHA256SUMS --dir "$work"
(cd "$work" && sha256sum --check --strict SHA256SUMS)
tgz="$(cd "$work" && ls ./*.tgz)"
tgz="${tgz#./}"

helper="$HB_DIR/node_modules/$NAME/helper/brilliant_mesh_radio.py"
helper_before="$(sha256sum "$helper" 2>/dev/null | cut -d' ' -f1 || true)"

mkdir -p "$HB_DIR/packages"
cp "$work/$tgz" "$HB_DIR/packages/$tgz"
npm --prefix "$HB_DIR" install --omit=dev --no-audit --no-fund "$HB_DIR/packages/$tgz"

# Keep only the package now in use.
find "$HB_DIR/packages" -maxdepth 1 -name "$NAME-*.tgz" ! -name "$tgz" -delete

now="$(node -p "require('$HB_DIR/node_modules/$NAME/package.json').version")"
echo "Done: $NAME $now is installed."
echo "Restart its child bridge (or Homebridge) from the Homebridge UI to load it."
helper_after="$(sha256sum "$helper" 2>/dev/null | cut -d' ' -f1 || true)"
if [ -n "$helper_before" ] && [ "$helper_before" != "$helper_after" ]; then
  echo "The radio helper changed too: sudo systemctl restart brilliant-mesh-radio"
fi
