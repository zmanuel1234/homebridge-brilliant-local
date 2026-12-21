/-!
# Motion rules: proofs

Lean models of the pure parts of the motion rules (`src/rules/windows.ts`, `src/rules/curve.ts`,
the decisions in `src/rules/engine.ts`), with proofs that hold for every input. Checked by
`proofs/check.sh`; `Vectors.lean` prints the models' answers on a grid, and `npm test`
(`test/proofs-vectors.test.ts`) checks the TypeScript gives the same ones.

What the TypeScript does with timing, lost messages and commands is tested on the real engine with
random sequences of events instead (`test/rules-properties.test.ts`): see proofs/README.md.

Times are whole minutes (`Nat`); a moment is minutes since a Sunday 00:00, so its day of the week
is `(t / 1440) % 7` (0 Sunday) and its minute of the day `t % 1440`.
-/

set_option linter.unusedSimpArgs false

namespace Rules

/-! ## The model -/

/-- `clockActive`: a clock window from `f` to `e` (different minutes of the day) applies at minute
`m`: the start minute is in it, the end minute isn't; `e < f` passes midnight. -/
def clockActive (f e m : Nat) : Bool :=
  if f < e then decide (f ≤ m ∧ m < e) else decide (f ≤ m ∨ m < e)

/-- `lineDay` for a clock window: its small hours count for the day before. -/
def clockDay (f e day m : Nat) : Nat :=
  if f > e ∧ m < e then (day + 6) % 7 else day

/-- `lineDay` for sunset to sunrise: dark before noon counts for the day before. -/
def sunDay (dark : Bool) (day m : Nat) : Nat :=
  if dark = true ∧ m < 720 then (day + 6) % 7 else day

/-- The day of the week and the minute of the day of a moment. -/
def dayOf (t : Nat) : Nat := (t / 1440) % 7
def minuteOf (t : Nat) : Nat := t % 1440

/-! ## Clock windows -/

/-- The start minute is in the window and the end minute isn't. -/
theorem clock_edges (f e : Nat) (h : f ≠ e) :
    clockActive f e f = true ∧ clockActive f e e = false := by
  simp only [clockActive]
  constructor <;> split <;> simp <;> omega

/-- Two lines that meet (22:00 to 06:00 and 06:00 to 22:00) cover every minute exactly once:
no gap and no overlap, across midnight too. -/
theorem clock_split_day (f e m : Nat) (h : f ≠ e) :
    clockActive f e m = !clockActive e f m := by
  simp only [clockActive]
  repeat' split
  all_goals rw [Bool.eq_iff_iff]
  all_goals simp
  all_goals omega

/-- A window that doesn't pass midnight never applies outside its own hours. -/
theorem clock_same_day (f e m : Nat) (h : f < e) (hm : clockActive f e m = true) : f ≤ m ∧ m < e := by
  simp only [clockActive, h, ite_true, decide_eq_true_eq] at hm
  exact hm

/-! ## Days of the week -/

/-- The moment a clock window's current run started (its start minute, today or yesterday). -/
def clockStart (f t : Nat) : Nat :=
  if minuteOf t ≥ f then t - (minuteOf t - f) else t - minuteOf t - (1440 - f)

/-- A line limited to some days: at every moment the window applies, the day it counts for is the
day its run started, including the small hours of a window that passes midnight. -/
theorem clock_day_is_start_day (f e t : Nat) (hf : f < 1440) (he : e < 1440) (hfe : f ≠ e)
    (ht : 1440 ≤ t) (hm : clockActive f e (minuteOf t) = true) :
    clockDay f e (dayOf t) (minuteOf t) = dayOf (clockStart f t) := by
  simp only [clockActive, clockDay, clockStart, dayOf, minuteOf] at *
  by_cases h1 : f < e <;> by_cases h2 : f ≤ t % 1440 <;> by_cases h3 : t % 1440 < e <;>
    simp only [h1, h2, h3, ite_true, ite_false, gt_iff_lt, decide_eq_true_eq, true_and, and_true, false_and, and_false, Nat.not_lt, or_false, false_or, or_self] at hm ⊢ <;>
    (try split) <;> omega

/-- Sunset to sunrise: dark from sunset `s` (in the afternoon or evening) to sunrise `r` (in the
morning), as at any latitude with a sunrise and a sunset every day. -/
def dark (s r m : Nat) : Bool := decide (s ≤ m ∨ m < r)

/-- The moment the night that `t` is in began (that day's sunset, or the evening before's). -/
def nightStart (s t : Nat) : Nat :=
  if minuteOf t ≥ s then t - (minuteOf t - s) else t - minuteOf t - (1440 - s)

/-- A sunset to sunrise line limited to some days: at every dark moment, the day it counts for is
the day its night began, so a Saturday-night line still applies at 02:00 on Sunday. -/
theorem sun_day_is_evening_day (s r t : Nat) (hs : 720 ≤ s) (hs1 : s < 1440) (hr : r ≤ 720)
    (ht : 1440 ≤ t) (hd : dark s r (minuteOf t) = true) :
    sunDay true (dayOf t) (minuteOf t) = dayOf (nightStart s t) := by
  simp only [dark, sunDay, nightStart, dayOf, minuteOf, decide_eq_true_eq] at *
  by_cases h2 : s ≤ t % 1440 <;> by_cases h3 : t % 1440 < 720 <;>
    simp only [h2, h3, ite_true, ite_false, true_and, and_true, false_and, and_false, or_false, false_or, or_self, decide_eq_true_eq] at hd ⊢ <;>
    (try split) <;> omega

/-- 02:00 on a Sunday (t = 7 days + 120 minutes after a Sunday 00:00) is Sunday by the clock (0),
and a sunset to sunrise line counts it for Saturday (6), the evening its night began. Before
0.5.2 the engine counted it for Sunday, so a Saturday-only line stopped at midnight. -/
example : dayOf (7 * 1440 + 120) = 0 ∧ sunDay true (dayOf (7 * 1440 + 120)) (minuteOf (7 * 1440 + 120)) = 6 := by
  decide

/-- Daylight and other moments count for their own day. -/
theorem sun_day_light (day m : Nat) : sunDay false day m = day := by
  simp [sunDay]

/-! ## The first line that fits -/

/-- The first line that fits (`List.find?`, as `profiles.find(...)` in the engine). -/
def firstFit {α : Type} (fits : α → Bool) : List α → Option α
  | [] => none
  | p :: ps => if fits p then some p else firstFit fits ps

/-- The line chosen fits, and every line listed before it doesn't: "first matching line wins". -/
theorem firstFit_first {α : Type} (fits : α → Bool) (ls : List α) (p : α)
    (h : firstFit fits ls = some p) :
    fits p = true ∧ ∃ before after, ls = before ++ p :: after ∧ ∀ q ∈ before, fits q = false := by
  induction ls with
  | nil => simp [firstFit] at h
  | cons x xs ih =>
    simp only [firstFit] at h
    by_cases hx : fits x = true
    · simp only [hx, ite_true, Option.some.injEq] at h
      subst h
      exact ⟨hx, [], xs, by simp, by simp⟩
    · simp only [hx, Bool.false_eq_true, ite_false] at h
      obtain ⟨hp, before, after, hl, hb⟩ := ih h
      refine ⟨hp, x :: before, after, by simp [hl], ?_⟩
      intro q hq
      simp at hq
      rcases hq with rfl | hq
      · simpa using hx
      · exact hb q hq

/-- No line fits: nothing is chosen, and motion does nothing. -/
theorem firstFit_none {α : Type} (fits : α → Bool) (ls : List α)
    (h : ∀ q ∈ ls, fits q = false) : firstFit fits ls = none := by
  induction ls with
  | nil => rfl
  | cons x xs ih =>
    simp only [firstFit]
    have hx : fits x = false := h x (by simp)
    simp only [hx, Bool.false_eq_true, ite_false]
    exact ih (fun q hq => h q (by simp [hq]))

/-! ## Gradual change: one step -/

/-- `capStep`: from the light's level (`hv`) toward `want`, at most `cap` away (levels are whole percent). -/
def capStep (hv want cap : Int) : Int :=
  if want - hv > cap ∨ hv - want > cap then
    (if want > hv then hv + cap else hv - cap)
  else want

/-- A step never goes past the level the curve wants: it ends between where the light is and
that level. -/
theorem capStep_between (hv want cap : Int) (hc : 0 < cap) :
    (hv ≤ want → hv ≤ capStep hv want cap ∧ capStep hv want cap ≤ want) ∧
    (want ≤ hv → want ≤ capStep hv want cap ∧ capStep hv want cap ≤ hv) := by
  simp only [capStep]
  repeat' split
  all_goals omega

/-- No step moves the light by more than the largest step. -/
theorem capStep_small (hv want cap : Int) (hc : 0 < cap) :
    capStep hv want cap - hv ≤ cap ∧ hv - capStep hv want cap ≤ cap := by
  simp only [capStep]
  repeat' split
  all_goals omega

/-- Every step gets closer to the wanted level. -/
theorem capStep_progress (hv want cap : Int) (hc : 0 < cap) (hne : hv ≠ want) :
    (want - capStep hv want cap < want - hv ∧ capStep hv want cap - want < want - hv) ∨
    (capStep hv want cap - want < hv - want ∧ want - capStep hv want cap < hv - want) := by
  simp only [capStep]
  repeat' split
  all_goals omega

/-- A step never drops a light to 0 (off) during a change between levels of at least 1 %. -/
theorem capStep_never_off (hv want cap : Int) (hc : 0 < cap) (h1 : 1 ≤ hv) (h2 : 1 ≤ want) :
    1 ≤ capStep hv want cap := by
  simp only [capStep]
  repeat' split
  all_goals omega

/-- The level a command sends: rounded, then kept between 1 % and 100 % (`Math.min(100,
Math.max(1, ...))`); a level already in range is sent as it is. -/
def clampLevel (x : Int) : Int := min 100 (max 1 x)

theorem clampLevel_range (x : Int) : 1 ≤ clampLevel x ∧ clampLevel x ≤ 100 := by
  simp only [clampLevel, Int.min_def, Int.max_def]
  repeat' split
  all_goals omega

theorem clampLevel_keeps (x : Int) (h1 : 1 ≤ x) (h2 : x ≤ 100) : clampLevel x = x := by
  simp only [clampLevel, Int.min_def, Int.max_def]
  repeat' split
  all_goals omega

/-! ## Switching on and off (`src/rules/decide.ts`)

Times are milliseconds (`Int`, as the engine's numbers); `none` is the engine's `null`. -/

inductive Mode | auto | vacancy | onOnly
  deriving DecidableEq, Repr

inductive Origin | rule | manual | unknown
  deriving DecidableEq, Repr

/-- `mayTurnOff`: the rules switched it on, or it is a vacancy rule, or "also when on by hand". -/
def mayTurnOff (mode : Mode) (origin : Origin) (oam : Bool) : Bool :=
  decide (origin = Origin.rule) || decide (mode = Mode.vacancy) || oam

/-- `blockOver`: the wait after a switch-off by someone else is over. -/
def blockOver (fixed : Option Int) (blockedAt lastMotion hold now : Int) : Bool :=
  match fixed with
  | some f => decide (now - blockedAt ≥ f)
  | none => decide (now - max lastMotion blockedAt ≥ hold)

inductive OffStep | none | undim | offAfterDim | due
  deriving DecidableEq, Repr

/-- `offStep`: what the rules' look does about switching a light off. -/
def offStep (on : Option Bool) (busy : Bool) (now retryAt : Int) (mode : Mode) (origin : Origin)
    (oam : Bool) (lastMotion onSince hold : Int) (dimmedAt : Option Int) (dimMs : Int) : OffStep :=
  if on ≠ some true ∨ busy = true ∨ now < retryAt ∨ mode = Mode.onOnly then OffStep.none
  else if mayTurnOff mode origin oam = false then OffStep.none
  else match dimmedAt with
    | some d =>
      if now - max lastMotion onSince < hold then OffStep.undim
      else if now - d ≥ dimMs then OffStep.offAfterDim else OffStep.none
    | none => if now - max lastMotion onSince ≥ hold then OffStep.due else OffStep.none

/-- `dueStep`: dim first only if the dim level is below the light's level. -/
def dueStep (dimPercent level : Option Int) : Bool :=  -- true: dim, false: off
  match dimPercent, level with
  | some d, some l => decide (d < l)
  | _, _ => false

inductive OnStep | go | vacancy | alreadyOn | unknown | blocked | busy | retry
  deriving DecidableEq, Repr

/-- `onStep`: whether motion may switch the light on, or why not. -/
def onStep (mode : Mode) (on : Option Bool) (blocked busy : Bool) (now retryAt : Int) : OnStep :=
  if mode = Mode.vacancy then OnStep.vacancy
  else if on = some true then OnStep.alreadyOn
  else if on ≠ some false then OnStep.unknown
  else if blocked = true then OnStep.blocked
  else if busy = true then OnStep.busy
  else if now < retryAt then OnStep.retry
  else OnStep.go

/-- Never early: the rules only switch off (or dim before off) once the quiet time has passed
since the last motion and since the light came on, and only a light they may switch off. -/
theorem off_never_early (on : Option Bool) (busy : Bool) (now retryAt : Int) (mode : Mode)
    (origin : Origin) (oam : Bool) (lm os hold : Int) (dim : Option Int) (dimMs : Int)
    (h : offStep on busy now retryAt mode origin oam lm os hold dim dimMs = OffStep.due ∨
         offStep on busy now retryAt mode origin oam lm os hold dim dimMs = OffStep.offAfterDim) :
    now ≥ lm + hold ∧ now ≥ os + hold ∧ on = some true ∧ busy = false ∧ now ≥ retryAt ∧
    mode ≠ Mode.onOnly ∧ mayTurnOff mode origin oam = true := by
  simp only [offStep] at h
  split at h
  · simp at h
  · split at h
    · simp at h
    · rename_i h1 h2
      have hm : mayTurnOff mode origin oam = true := by simpa using h2
      split at h <;> (repeat' split at h) <;> simp at h <;>
        refine ⟨by omega, by omega, ?_, ?_, ?_, ?_, hm⟩ <;>
        (try simp_all) <;> (try omega) <;> (try (cases busy <;> simp_all))

/-- After dimming, the light goes off only once it has been dimmed for the dim time. -/
theorem off_after_dim_waits (on : Option Bool) (busy : Bool) (now retryAt : Int) (mode : Mode)
    (origin : Origin) (oam : Bool) (lm os hold : Int) (dim : Option Int) (dimMs : Int)
    (h : offStep on busy now retryAt mode origin oam lm os hold dim dimMs = OffStep.offAfterDim) :
    ∃ d, dim = some d ∧ now ≥ d + dimMs := by
  simp only [offStep] at h
  repeat' split at h
  all_goals simp_all
  all_goals omega

/-- Motion while dimmed brings it back, and only motion (within the quiet time) does. -/
theorem undim_only_on_motion (on : Option Bool) (busy : Bool) (now retryAt : Int) (mode : Mode)
    (origin : Origin) (oam : Bool) (lm os hold : Int) (dim : Option Int) (dimMs : Int)
    (h : offStep on busy now retryAt mode origin oam lm os hold dim dimMs = OffStep.undim) :
    dim.isSome ∧ now - max lm os < hold := by
  simp only [offStep] at h
  repeat' split at h
  all_goals simp_all

/-- A light switched on by hand is left on, unless the rule is a vacancy rule or says to switch
it off too. -/
theorem off_hand_left_alone (on : Option Bool) (busy : Bool) (now retryAt : Int) (mode : Mode)
    (lm os hold : Int) (dim : Option Int) (dimMs : Int) (hm : mode ≠ Mode.vacancy) :
    offStep on busy now retryAt mode Origin.manual false lm os hold dim dimMs = OffStep.none := by
  simp only [offStep, mayTurnOff]
  cases mode <;> simp_all

/-- "On only" never switches off. -/
theorem off_onOnly (on : Option Bool) (busy : Bool) (now retryAt : Int) (origin : Origin)
    (oam : Bool) (lm os hold : Int) (dim : Option Int) (dimMs : Int) :
    offStep on busy now retryAt Mode.onOnly origin oam lm os hold dim dimMs = OffStep.none := by
  simp [offStep]

/-- Dimming before off never brightens a light: it dims only to a level below the one it has. -/
theorem dim_lowers (d l : Option Int) (h : dueStep d l = true) :
    ∃ dv lv, d = some dv ∧ l = some lv ∧ dv < lv := by
  match d, l with
  | some dv, some lv => simp [dueStep] at h; exact ⟨dv, lv, rfl, rfl, h⟩
  | none, _ => simp [dueStep] at h
  | some _, none => simp [dueStep] at h

/-- The wait after a switch-off by someone else ends only after the stay-off time, or (without
one) after the quiet time since that switch-off and since the last motion. -/
theorem block_waits (fixed : Option Int) (ba lm hold now : Int)
    (h : blockOver fixed ba lm hold now = true) :
    (∃ f, fixed = some f ∧ now ≥ ba + f) ∨ (fixed = none ∧ now ≥ ba + hold ∧ now ≥ lm + hold) := by
  match fixed with
  | some f => simp [blockOver] at h; left; exact ⟨f, rfl, by omega⟩
  | none => simp [blockOver] at h; right; exact ⟨rfl, by omega, by omega⟩

/-- Motion switches a light on exactly when: not a vacancy rule, the light is known to be off,
not waiting after a switch-off by someone else, not being switched, not waiting to retry. -/
theorem on_go_iff (mode : Mode) (on : Option Bool) (blocked busy : Bool) (now retryAt : Int) :
    onStep mode on blocked busy now retryAt = OnStep.go ↔
    (mode ≠ Mode.vacancy ∧ on = some false ∧ blocked = false ∧ busy = false ∧ now ≥ retryAt) := by
  simp only [onStep]
  constructor
  · intro h
    repeat' split at h
    all_goals simp_all
    all_goals (try omega)
    all_goals (rename_i h1 _ _ _ _ _; cases on <;> simp_all)
  · rintro ⟨h1, h2, h3, h4, h5⟩
    subst h2
    simp [h1, h3, h4]
    omega

end Rules
