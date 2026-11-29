#!/usr/bin/env bash
# Installs or updates homebridge-brilliant-local on the Homebridge computer, from a release of
# this (private) GitHub repository. The plugin isn't on npm, so the Homebridge UI can't do it.
#
#   update-pi.sh                 the newest stable release (the newest pre-release while there's none)
#   update-pi.sh --beta          the newest release, pre-releases included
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

newest_any() {
  gh release list --repo "$REPO" --limit 1 --exclude-drafts --json tagName --jq '.[0].tagName // empty'
}
if [ "$tag" = "--beta" ]; then
  tag="$(newest_any)"
elif [ -z "$tag" ]; then
  if ! tag="$(gh release view --repo "$REPO" --json tagName --jq .tagName 2>/dev/null)"; then
    tag="$(newest_any)"
    [ -n "$tag" ] && echo "No stable release yet: installing the newest pre-release."
  fi
fi
[ -n "$tag" ] || { echo "No release of $REPO found (is gh logged in with access to it?)." >&2; exit 1; }
version="${tag#v}"
installed="$(node -p "try { require('$HB_DIR/node_modules/$NAME/package.json').version } catch { '' }")"
echo "Installed: ${installed:-none}. Installing: $version ($tag)."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
gh release download "$tag" --repo "$REPO" --pattern '*.tgz' --pattern SHA256SUMS --dir "$work"
(cd "$work" && sha256sum --check --strict SHA256SUMS)
tgz="$(cd "$work" && ls ./*.tgz)"
tgz="${tgz#./}"


mkdir -p "$HB_DIR/packages"
cp "$work/$tgz" "$HB_DIR/packages/$tgz"
# --ignore-scripts: no dependency runs code while installing (ssh2's optional native speed-up is
# skipped; it works without it). It applies to anything else npm installs or rebuilds in this run
# too: if another plugin stops working after this, reinstall that plugin from the Homebridge UI.
npm --prefix "$HB_DIR" install --omit=dev --ignore-scripts --no-audit --no-fund "$HB_DIR/packages/$tgz"

# Keep only the package now in use.
find "$HB_DIR/packages" -maxdepth 1 -name "$NAME-*.tgz" ! -name "$tgz" -delete

now="$(node -p "require('$HB_DIR/node_modules/$NAME/package.json').version")"
echo "Done: $NAME $now is installed."
echo "Restart its child bridge (or Homebridge) from the Homebridge UI to load it."
# The radio service runs its own root-owned copy of the helper: if this version's helper differs,
# the service needs installing again (the settings page shows the same command).
helper="$HB_DIR/node_modules/$NAME/helper/brilliant_mesh_radio.py"
installed_helper=/usr/local/lib/brilliant-mesh/brilliant_mesh_radio.py
if [ -f "$installed_helper" ] && ! cmp -s "$helper" "$installed_helper"; then
  echo "The radio helper changed: install its service again with"
  echo "  sudo sh '$HB_DIR/node_modules/$NAME/tools/install-radio-service.sh' $(id -un)"
elif [ ! -f "$installed_helper" ]; then
  echo "The radio service isn't installed yet (or is from before 0.2.0-beta.8): install it with"
  echo "  sudo sh '$HB_DIR/node_modules/$NAME/tools/install-radio-service.sh' $(id -un)"
fi
