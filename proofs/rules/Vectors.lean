import RulesProofs

/-!
Prints the Lean models' answers on a grid of inputs, one line each. The output is kept in
`test/vectors/rules-lean.txt`; `npm test` checks the TypeScript gives the same answers, and
`proofs/check.sh` checks this program still prints exactly that file.
-/

open Rules

def mins : List Nat := [0, 1, 359, 360, 361, 719, 720, 721, 1079, 1080, 1320, 1321, 1439]
def ends : List Nat := [0, 360, 720, 1080, 1320, 1439]

def main : IO Unit := do
  for f in ends do
    for e in ends do
      if f != e then
        for m in mins do
          IO.println s!"clock {f} {e} {m} {if clockActive f e m then 1 else 0}"
          for d in [0, 1, 6] do
            IO.println s!"clockday {f} {e} {d} {m} {clockDay f e d m}"
  for d in [0, 1, 6] do
    for m in mins do
      for dk in [true, false] do
        IO.println s!"sunday {if dk then 1 else 0} {d} {m} {sunDay dk d m}"
  for hv in [1, 5, 30, 50, 99, 100] do
    for w in [1, 5, 30, 50, 99, 100] do
      for c in [1, 2, 5, 20] do
        IO.println s!"cap {hv} {w} {c} {capStep hv w c}"
