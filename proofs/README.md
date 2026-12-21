# Proofs and property tests of the motion rules

The motion rules (`src/rules/`) are checked three ways, beyond the ordinary tests:

| What | Where | Runs in |
|---|---|---|
| **Lean proofs** of the pure parts: they hold for every input, not only the ones tried | `proofs/rules/RulesProofs.lean` | `proofs/check.sh`, the Proofs workflow |
| **Vectors**: the TypeScript gives the same answers as the proved Lean models | `test/vectors/rules-lean.txt` (printed by `proofs/rules/Vectors.lean`), `test/proofs-vectors.test.ts` | `npm test` |
| **Property tests**: the real engine, driven by random sequences of events | `test/rules-properties.test.ts` (fast-check) | `npm test` (1,000 runs), the Proofs workflow (20,000) |
| **Liveness tests**: what should happen does, on time, on the real engine | `test/rules-liveness.test.ts` (fast-check) | the same |

## What is proved (Lean)

Each of these is a function in the TypeScript that the engine calls (`src/rules/windows.ts`, `decide.ts`, `curve.ts`), written again in Lean and proved there; the vectors check the two give the same answers.

- **Clock windows** (`clockActive`). The start minute is in a window and the end minute isn't. Two lines that meet (22:00 to 06:00 and 06:00 to 22:00) cover every minute exactly once, across midnight too.
- **Days of the week** (`lineDay`). A line limited to some days counts every moment for the day its run started: a clock window that passes midnight, and a sunset to sunrise line (its night counts for the evening it began; a Saturday-night line still applies at 02:00 on Sunday).
- **First line that fits** (`firstFit`). The line chosen fits, and every line listed before it doesn't; when none fits, nothing is chosen.
- **Switching on** (`onStep`). Motion switches a light on exactly when the rule isn't a vacancy rule, the light is known to be off, the rules aren't waiting after a switch-off by someone else, it isn't being switched, and it isn't waiting to try again.
- **The wait after a switch-off by someone else** (`blockOver`) ends only after the stay-off time, or the quiet time since that switch-off and since the last motion.
- **Switching off** (`offStep`, `dueStep`, `mayTurnOff`). Never before the quiet time since the last motion and since the light came on; only a light the rules may switch off (they switched it on, or a vacancy rule, or "also when on by hand"), so a light on by hand is left alone; never for "on only". Dimming before off only ever lowers the level; the light goes off only once it has been dimmed for the dim time; and a dimmed light comes back only while within the quiet time again (after motion).
- **Gradual change, one step** (`capStep`): a step never goes past the level the curve wants, never moves the light by more than the largest step, always gets closer, and never drops a light to 0. The engine leaves out the largest step on the last step of a change, so that it lands on the new level; that part is checked by the property tests only.
- **Levels sent** (`clampLevel`) are always between 1 % and 100 %; a level in range is sent as it is.

## What is tested on the real engine (fast-check)

Thousands of random sequences of: time passing, the rules' tick, motion (from the light's sensors and others), switching on and off by hand, Home's slider, and a bad radio (answers to reads lost). After every step, everything the engine sent must keep these:

- A switch-off never comes before the quiet time, since the last motion and since the light came on. (An "off" followed by "on" within 3 seconds is taken as a false report from the mesh, as the engine is meant to: the light counts as on all along.)
- A light switched on by hand isn't switched off, unless the rule is a vacancy rule or says to.
- "On only" never switches off; vacancy never switches on.
- After a switch-off by hand, motion doesn't switch the light on again before the stay-off time (or the quiet time). Only checked while the radio is good: the rules ask twice before believing an "off" answer to their own question, and if the second answer is lost they keep believing the light is on, on purpose.
- A rule in test mode sends nothing, and a light is only switched on by motion from its own sensors.
- **Dimming before off** (drawn at random): never before the quiet time, only to the dim level, only on a light the rules may switch off; back to its level only on motion; off only after the dim time.
- **The line that fits** (lines drawn at random: clock windows over midnight or not, sunset to sunrise, sunrise to sunset, every day, with days of the week or without): at any time and day, motion switches the light on at the level of the first line that lists the sensor and fits, worked out in the test from when each window's run started, not with the engine's own functions.
- **Gradual change**: the curve, for every scale and easing, stays between the two levels, moves one way and ends on the new level; on the engine, with steps failing on the radio, every step sent is between the two levels, moves toward the new one, is no bigger than the largest step (but the last), and the light ends on the new level.
- A level chosen with Home's slider is never overwritten by a gradual change.
- A light switched on by hand gets the level of the line that fits the time, or the fallback level, and is left as it came on when Home's slider chose the level.

## What is tested to happen, on time (fast-check)

The property tests above check the engine never does what it mustn't. `test/rules-liveness.test.ts` checks it does what it should, at the right moment, with the rules looking every second as the runner does:

- A light the rules switched on goes off within 3 seconds after the quiet time of the line that switched it on (each line can have its own); with dimming, it dims at that moment (only to a lower level), goes off after the dim time, and motion while dimmed brings it straight back to its level.
- A light switched on by hand goes off after the quiet time only in a vacancy rule or with "also when on by hand"; otherwise it stays on.
- After a switch-off by hand, motion switches the light on again exactly when the wait is over (the stay-off time, or the quiet time from the switch-off and the last motion, motion during it making it longer), worked out second by second in the test.
- One command at a time: motion while the light is being switched sends nothing more.
- After a failed switch-on or switch-off, the next try comes when the wait after a failure is over, not before.
- When the quiet time is over, the rules ask the light first: a light that went off without their hearing of it is sent nothing.
- A light switched on by hand takes the level of the first of several lines that fit.

Deliberate mistakes put into the engine's use of the proved functions (passing the wrong time, flag or state to them, sending the wrong command or level, skipping the question to the light) are each caught by one of these tests.

## What is not proved

- The Lean proofs are about **models** of the TypeScript functions, written again in Lean with whole minutes, milliseconds and percent. The vectors (9,799 cases) check every one of them gives the same answers as its TypeScript function, and `proofs/check.sh` checks the vectors still come from the proofs, so a change on either side that the other doesn't follow fails a check. That the engine calls these functions at the right moments, with the right state, is what the property and liveness tests check (by trying deliberate mistakes, not by proof).
- The sunset to sunrise proof assumes sunset after noon and sunrise before noon. In a polar night (dark all day) a day still runs from noon to noon.
- The radio, the panels and the mesh themselves, and how a real light behaves (it fades in; its reports can be late). The property tests use a fake light that answers reads before the call returns, as the mesh client does, or not at all on a bad radio.
- Sunrise and sunset times: the proofs take any sunset after noon and sunrise before noon (true wherever the sun rises and sets each day).

## Running them

- `npm test` runs the vectors and the property tests.
- The Proofs workflow downloads the official Lean release and checks it against `proofs/rules/lean-release.sha256` (taken from the release when it was first used; update both files together for another version).
- `proofs/check.sh` needs Lean (the version in `proofs/rules/lean-toolchain`; `LEAN=/path/to/lean` if it isn't on PATH). After changing a model, `proofs/check.sh --write` prints the vectors again.
- `PROPERTY_RUNS=20000 node --import tsx --test test/rules-properties.test.ts` for more random runs.
