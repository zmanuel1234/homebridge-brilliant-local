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
  for x in [-5, 0, 1, 2, 50, 99, 100, 101, 250] do
    IO.println s!"clamp {x} {clampLevel x}"
  -- Switching off: now 1000, hold 100, dim time 50.
  let modes : List (Mode × Nat) := [(Mode.auto, 0), (Mode.vacancy, 1), (Mode.onOnly, 2)]
  let origins : List (Origin × Nat) := [(Origin.rule, 0), (Origin.manual, 1), (Origin.unknown, 2)]
  let ons : List (Option Bool × Nat) := [(none, 2), (some true, 1), (some false, 0)]
  let dims : List (Option Int × Int) := [(none, -1), (some 940, 940), (some 950, 950), (some 960, 960)]
  for (on, onN) in ons do
    for busy in [false, true] do
      for retry in [(0 : Int), 1000, 1001] do
        for (mode, modeN) in modes do
          for (origin, originN) in origins do
            for oam in [false, true] do
              if onN == 1 && !busy && retry == 0 then
                IO.println s!"mayoff {modeN} {originN} {if oam then 1 else 0} {if mayTurnOff mode origin oam then 1 else 0}"
              for lm in [(850 : Int), 900, 950] do
                for os in [(0 : Int), 950] do
                  for (dim, dimN) in dims do
                    let r := match offStep on busy 1000 retry mode origin oam lm os 100 dim 50 with
                      | OffStep.none => 0 | OffStep.undim => 1 | OffStep.offAfterDim => 2 | OffStep.due => 3
                    IO.println s!"off {onN} {if busy then 1 else 0} {retry} {modeN} {originN} {if oam then 1 else 0} {lm} {os} {dimN} {r}"
  for d in [(-1 : Int), 10, 50, 90] do
    for l in [(-1 : Int), 10, 50, 90] do
      let r := dueStep (if d < 0 then none else some d) (if l < 0 then none else some l)
      IO.println s!"due {d} {l} {if r then 1 else 0}"
  for fx in [(-1 : Int), 0, 300] do
    for ba in [(0 : Int), 500, 800] do
      for lm in [(0 : Int), 600, 900] do
        let r := blockOver (if fx < 0 then none else some fx) ba lm 300 1100
        IO.println s!"block {fx} {ba} {lm} {if r then 1 else 0}"
  for (mode, modeN) in modes do
    for (on, onN) in ons do
      for bl in [false, true] do
        for busy in [false, true] do
          for retry in [(0 : Int), 1000, 1001] do
            let r := match onStep mode on bl busy 1000 retry with
              | OnStep.go => 0 | OnStep.vacancy => 1 | OnStep.alreadyOn => 2 | OnStep.unknown => 3
              | OnStep.blocked => 4 | OnStep.busy => 5 | OnStep.retry => 6
            IO.println s!"on {modeN} {onN} {if bl then 1 else 0} {if busy then 1 else 0} {retry} {r}"
  -- The first line that fits, for every list of up to 5 lines (bit i: line i fits); -1: none.
  for n in List.range 6 do
    for bits in List.range (2 ^ n) do
      let ls := (List.range n).map (fun i => (i, bits / 2 ^ i % 2 == 1))
      let r := match firstFit (fun (p : Nat × Bool) => p.2) ls with | some p => (p.1 : Int) | none => -1
      IO.println s!"first {n} {bits} {r}"
