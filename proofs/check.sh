#!/bin/sh
# Checks the Lean proofs of the motion rules (proofs/rules) and that the grid of answers the TypeScript is
# tested against (test/vectors/rules-lean.txt) still comes from them. Needs `lean` (version in
# proofs/rules/lean-toolchain) on PATH, or LEAN=/path/to/lean. Run from anywhere; exits non-zero on any failure.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
lean=${LEAN:-lean}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$here/rules"
out=$("$lean" -o "$tmp/RulesProofs.olean" RulesProofs.lean 2>&1) || { printf '%s\n' "$out"; echo "Lean: a proof failed"; exit 1; }
printf '%s\n' "$out" | grep -q 'sorry' && { printf '%s\n' "$out"; echo "Lean: a proof is unfinished (sorry)"; exit 1; }
echo "Lean: every proof in RulesProofs.lean checked"
LEAN_PATH="$tmp" "$lean" --run Vectors.lean > "$tmp/vectors.txt"
if ! cmp -s "$tmp/vectors.txt" "$here/../test/vectors/rules-lean.txt"; then
  diff "$here/../test/vectors/rules-lean.txt" "$tmp/vectors.txt" | head -20
  echo "test/vectors/rules-lean.txt is not what the Lean models print: run proofs/check.sh --write after changing them"
  [ "${1:-}" = "--write" ] && cp "$tmp/vectors.txt" "$here/../test/vectors/rules-lean.txt" && echo "written" && exit 0
  exit 1
fi
echo "Lean: test/vectors/rules-lean.txt matches ($(wc -l < "$tmp/vectors.txt") answers)"
