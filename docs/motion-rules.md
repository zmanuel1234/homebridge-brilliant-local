# Motion rules: how they work, and what they promise

It is off until you turn on **Motion rules** on the plugin's Rules tab and add
a rule. Rules are written on the plugin's **Rules** tab (one card per light, each profile read as a plain sentence); the Settings tab form does not repeat them: everything about the motion rules, including the motion inputs and the place for sunset and sunrise, is on the Rules tab only. This
page is the design the code has to keep.

Motion rules switch a light on when one of its sensors sees someone, and off again after a quiet
time. They replace Brilliant's own motion lighting, which you turn off in the Brilliant app when you
use these, so that two systems don't switch the same light.

## What a rule is

For each light:

- **Profiles:** which sensors to listen to, **when** (all day, a clock window such as 19:00 to 06:00,
  sunset to sunrise, or sunrise to sunset) and at **what brightness**. The first profile that fits wins, so an evening
  profile with 50 % can come before an all-day one with 100 %.
- **Mode:** *auto* (switches on and off), *vacancy* (never switches on, switches off after the quiet
  time, also a light turned on by hand), or *only switch on, never off*.
- **Quiet time:** how long without motion before the light goes off. A profile can have its own
  (empty means the rule's): it is used while the latest motion that fits a profile fell in it, so a night
  profile can keep a stairway lit longer than the daytime one. Motion from a sensor that fits no profile
  right now only restarts the count, with the quiet time that was in force.
- **Also switch off a light turned on by hand:** off by default.
- **After I switch it off myself, keep it off for N minutes** (More options): after you switch a light off by hand, motion can't switch it on again for N minutes, counted from that switch-off whatever the motion does. Empty (the default): it stays off until nobody has moved for the quiet time, and every motion starts that wait again, so in a busy place it can stay off a long time.
- **When I switch it on myself** (More options; not in vacancy mode): a light switched on by hand (wall switch, a panel, the Home app's on/off) comes on at the level it last had, which may be one these rules gave it (a dim night level, say). With *use the brightness of the line that fits the time*, the plugin sets the brightness of the first profile whose time and days fit now (a hand switch-on has no sensor, so only time and days count; when several profiles fit, the first in the list wins). With a percent, that is used when no profile fits (or always, when the box is off). Neither: nothing changes.
  - A hand switch-on reports only "on", so the plugin reads the level the light came on at (as soon as it reports "on") and sets the wanted one if it differs by more than 2 %. The light is therefore at its old level briefly before it steps; it can't be avoided, because a level can't be set on a light that is off without switching it on.
  - Promises: a level chosen with Home's brightness slider (chosen in the 15 seconds before it came on, or while the plugin reads its level) is left alone; so is dimming done afterwards; a light first found on (a restart) keeps its level; Test mode and vacancy rules never do it; if the level can't be read or set, nothing else happens (a debug line says so). It does not change whether the rules consider the light switched on by hand.
  - Applies to every light of the rule, mesh lights and a panel's own lights. A panel light's report already carries the level it came on at, so nothing is read; it is set right after, the same way.

**Changing rules while the plugin runs.** When the settings are saved, the plugin notices the change in
`config.json` within a few seconds and uses the new rules at once, with no restart. A light that keeps
its rule keeps what the rules know about it (that it is on, the quiet time counting, a wait after a hand
switch-off), so a new quiet time applies to a light that is already on. A light whose rule is removed is
left exactly as it is now: if the rules had switched it on, it stays on until you switch it off, and the
log says so. If the rule is added again later, it starts from what the light reports then. Only the rules are picked up this way: any other setting, and
rules on a plugin that started with the mesh switched off, need a restart of the child bridge.

**Notes on a line.** The Rules tab marks a line in red when it is probably not what was meant: a clock window that carries over midnight and runs longer than 12 hours (easy to do by swapping From and Until), a line that no earlier line leaves a chance to match, a clock line with a missing or equal time or a line with no sensor (the plugin leaves such a line out and logs an error). A window that carries over midnight and is 12 hours or shorter (11 PM to 7 AM), and days on a sunset to sunrise line, are only mentioned, in grey. The notes do not change what a line does.

## A panel's own lights

A panel's own wired lights (the ones the plugin shows in Home through the panel agent) can be the light of a rule, picked by the name the panel gives them (as Home shows it unless you renamed it there), and a rule can list them with *Also these lights*. They work like mesh lights: motion switches them on at the profile's brightness (the level is in the panel's own 0 to its maximum units; a light that can't dim is only switched on), the quiet time switches them off, a switch-off by hand (at the panel or in Home) waits for quiet, and *When I switch it on myself* applies. The panel reports every change itself, so the rules always know a panel light's state without asking. Rules for panel lights start once the plugin knows the lights (from the last run, at once), and a panel light that is hidden in the settings drops out of its rule (a line in the log says so; the light is left as it is). Commands go through the panel agent, so they need it connected, not the Bluetooth radio; the mesh must still be switched on in the settings, because the rules run with it. If the agent is disconnected, commands fail and are retried like any failed command, and the report after it reconnects corrects what the rules believe.

## Motion inputs: any other HomeKit sensor

A sensor the plugin can't read itself (a Ring motion detector, an Aqara or Eve sensor, anything in Home) can still drive a rule through a *motion input*. Add a name under **Motion inputs** on the plugin's Rules tab, press **Save**, and restart the child bridge: the plugin adds a switch with that name to Home. Then make a Home automation, "when that sensor detects motion, turn on the switch", and use the name as a sensor in a profile, mixed with Brilliant sensors if you like.

- The switch falls back to off about a second and a half after it is turned on, so every motion is a fresh "on". Turning it off does nothing.
- It counts as motion at that moment, nothing more: the quiet time is counted from the last time it was turned on, like any sensor.
- Delay: the sensor's own path to Home; the plugin acts the moment the switch is turned on (the second and a half is only how long it stays on). Away from home, a Home automation needs a home hub (Apple TV or HomePod). If the sensor's own service is down (Ring's cloud, say), no motion arrives.
- Changing the list, or turning the motion rules on after the plugin started, needs a restart of the child bridge (the log says so); renaming an input makes a new switch in Home (the old one is removed). The switches exist only while the motion rules are on and the mesh is on. A name must be its own: not the name of another tile in Home or of another sensor (the log warns), or a rule can't tell them apart.
- It reads nothing from the other sensor and signs in to nothing, so it can't disturb an alarm that uses the same sensor.

### Without a Home automation: the socket

Another program on the same computer, running as the same user as Homebridge (`homebridge` under hb-service), can say "motion" at an input directly, with no Home automation and no home hub:

```
node /var/lib/homebridge/node_modules/homebridge-brilliant-local/dist/sendMotionCli.js "Ring kitchen"
```

It exits 0 when the motion was delivered, 1 when the name isn't one of the motion inputs, and 2 for anything else: the plugin can't be reached (Homebridge stopped, no inputs listed, or the command runs as another user than Homebridge), the rules aren't running yet (`not ready`), or too many messages (`busy`). In Docker, add `--folder /homebridge/brilliant-local` (or set `UIX_STORAGE_PATH`) if the default folder isn't found. A plugin or script can also write one line, `{"input":"Ring kitchen"}`, to the socket file `motion-input.sock` in the plugin's folder in Homebridge's storage (`brilliant-local`) and read one line back (`ok`, `unknown input`, `not ready`, `bad request` or `busy`).

The end of the motion can be passed on too, with `--cleared` after the name (or the line `{"cleared":"Ring kitchen"}`). The rules don't use it (an input's quiet time counts from its last motion), but with **Log the motion sensors' levels** on it goes into the level log, so the calibration report knows how long the motion lasted. A plugin older than 0.5.0-beta.6 answers `bad request` to it and takes no action.

- Only the names under Motion inputs count, and all a message can do is what turning that input's switch on does. The socket file is private to the user Homebridge runs as (mode 0600; the plugin also closes its folder to other users); there is no network port and no password to keep.
- Both programs have to run on the same computer (or share Homebridge's storage folder, as in a container). More than 50 messages in a second are answered `busy`.
- If the socket can't be opened, the log says so; the switches in Home keep working.

## Sensors a rule can use

Any switch that sends motion, and each panel's own motion sensor (a panel with its `motion` option on, named "<panel name> Motion" as in Home). A panel's sensor is read from the panel's agent, so it needs the panel connected; a profile that lists it still works from its other sensors when the panel is down.

## Recent motion

The Rules tab lists the last motion the rules heard, newest first: the sensor or input, the light of the rule that listens to it, and what the rules did about it. Use it to confirm what goes where, for example that a Ring sensor passed in through a motion input reaches the right light. Only sensors and inputs a rule uses are listed. Repeats of the same thing within a minute are one line with a count, 40 lines are kept, and the list starts again when the plugin restarts.

## Trying a rule first: test mode

Choose "Test mode" on a rule (instead of "Live") to see what it would do before it does it. It reads the sensors, picks the profile and counts the quiet time like a live rule, but switches nothing. Each decision is logged as `Motion rules (test mode): ... would switch on at 100 % ...` and shown on the rule's card ("would have switched on at 100 %: motion at ..."), with the last few under "Recent". A rule in test mode keeps its own pretend on/off state, so it can say when it would switch off; it ignores what the real light does. Brilliant's own motion lighting can stay on meanwhile, which makes it easy to compare. Test mode can't show a vacancy rule, or "also switch it off when switched on by hand": both start from someone switching the light on, and test mode ignores the real light. Choosing "Live" makes the rule live within a few seconds (see below), starting from what the light then reports.

## Test this rule

On the Rules tab, open a rule (its Edit button) and press **Test this rule**, as in Home's "Test this automation". The plugin acts as if motion was seen now, from any sensor: it switches the light on at the brightness of the first line that fits the time and day, and the rule's own quiet time switches it off again. It works even while the rule is in Test mode: the button always switches the light for real (a walk past a Test mode rule still switches nothing). It uses the rule as last saved, so press Homebridge's Save first after a change. A rule in vacancy mode never switches a light on, so there is nothing to test there. For a rule with several lights, every light of the rule is tested.

## What they promise

**Safe by default**

- Nothing runs until you create a rule. With no rules the engine does nothing.
- If a light's state isn't known yet, the rules don't touch it.
- A light that someone switched on (wall switch, Home app, Siri, a scene or automation, the panel, the
  Brilliant app) is left alone and is never switched off by the rules, unless you ask for that.
- A light the rules think is on is asked for its state when motion is seen (at most every 30 seconds)
  and just before it would be switched off, because a switch-off message can be lost on the mesh.
  A light found off is treated as switched off by hand.
- After you switch a light off by hand, the rules don't switch it back on until the area has been
  quiet for the quiet time (or, if you set **keep it off for N minutes**, for those N minutes from
  the switch-off). A light you just turned off doesn't come back as you walk away.
- The quiet time is kept between 30 seconds and 12 hours whatever the settings say, and the
  brightness between 1 and 100 %, so a typo can't make lights flap or stay on all day.
- A command that fails is tried three times over about nine seconds, then given up. After that the
  rules wait before trying that light again (30 seconds, then 1, 2, 5 and at most 10 minutes, back to
  normal after one success), so a light that doesn't answer is never hammered. While waiting, motion
  doesn't switch it on and a pending off isn't sent.
- A light that fails three times within an hour is flagged once in the log (a warning).
- If the light itself reports it got there, the command counts as done even if the radio lost the answer.
- Someone who walks in while the light is being switched off gets the light switched back on.
- Stairs and other places where a light going off is a hazard: give them a longer quiet time. The
  hold restarts on every motion from any of the light's sensors.

**Local and private**

- Everything runs in the plugin, on your own computer. No cloud, no account, no internet.
- Sunrise and sunset are worked out on your computer from its clock and its time zone. The place is
  the reference point of the time zone (from the system's zone table), good to a few minutes; you can
  enter your own latitude and longitude. Your latitude and longitude are never logged or sent anywhere (the log names only the time zone).
- Motion is not recorded. The rules keep only the time of the last motion for each light, in memory.

**Transparent**

- The debug log (turn on debug in Homebridge) says what the rules did and why: which sensor, which
  profile, how long it had been quiet. Problems and warnings are in the normal log. At start the log
  lists which lights the rules control and the sunset and sunrise it works from.
- Each light's last decision is kept in plain words (`lastDecision`); the Rules tab shows it on each rule's card ("Last: ...").
- This page says what the rules can't do (below).

## What they can't do

- **Tell the ways of switching a light apart.** The plugin knows its own commands. A wall switch, the
  Home app, a scene and the Brilliant app all look the same to it, so all count as "by hand".
- **See every motion message.** The Bluetooth mesh drops some messages, and the quiet time counts
  from the last motion heard. So a light can go off a little early if messages were missed; the next
  motion switches it on again. A longer quiet time makes that rarer. The rules never rely on seeing a
  "motion ended" message.
- **Measure daylight.** The switches have no light sensor; "sunset to sunrise" (or "sunrise to sunset" for the daylight hours) stands in.
- **Keep a light on while someone sits still.** A motion sensor sees movement. Pick a longer quiet time
  for places where people sit.

## Brilliant's own motion lighting

Each panel stores, per light, whether Brilliant's own motion lighting switches it on and/or off. The panel agent reads that (read-only) and the plugin matches it to your lights by the name of the switch that hosts each light. If it is on for a light that has a rule, the Rules tab shows it in red on that rule and the log warns once; turn it off in the Brilliant app, or both will switch the light. "Can't tell" means the panels didn't say (older panel agent, no panel connected, or the light's name isn't unique); it never means "off". The stored default (both flags false) counts as off.

## Days of the week and several lights

A profile can have `days`: a list of 0 (Sunday) to 6 (Saturday) it applies on; leave it out for every day. A window that passes midnight belongs to the day it started: a Saturday 22:00 to 06:00 profile is still in force early Sunday morning, and so is a Saturday sunset to sunrise profile (its night counts for the evening it began, until sunrise). Before 0.5.2 the hours after midnight of a sunset to sunrise line counted for the new day.

A rule can list more lights in `alsoLights`. Each of them follows the same profiles, mode and quiet time, but is tracked, switched on and switched off by itself. A light can still be in only one rule.

## Gradual change

A rule can set `rampMinutes` (1 to 60; leave it out for none). A light's brightness is normally chosen only when it switches on, from the line that fits then. With `rampMinutes`, when the line that fits the sensor behind the light's last motion changes to one with another brightness (50 % until 18:00, then 70 %), a light the rules switched on moves to the new brightness over that many minutes. The plugin works it out from the clock: it finds when the line changed and where the new line ends, and the change never runs past that end (a 4-minute line with 30 minutes set gets 4 minutes). By default, about every 10 seconds it moves the light by about 2 % of its level, along a curve that changes the level by the same percentage each time (the way the eye sees brightness; see Smoothing below to change the curve and the timing), so the change is slow and smooth, and it ends exactly on the new level; the light's level is read before every step, to notice someone else's change. A light switched on during the change starts at the level the change has reached. The change does not touch the quiet time. If someone changes the level meanwhile (Home's slider, the wall dimmer), the light is left alone until the change is over. A light switched on outside the rules (by hand, in Home, from the wall) follows the change when it is at the brightness of the line that is ending; at another level it was chosen by someone and stays. (With `rampHand`, below, such lights follow every change from wherever they are.) Vacancy rules and preview rules are never changed; a light dimmed before going off is brought back to the level it had before the dim, and the change then carries on from there with its next step.

### Also when I set the level myself

`rampHand` (a tick box under the change time, off unless ticked; it needs `rampMinutes`) makes a light follow each change of the time line from wherever it is: a level set at the wall, in Home or on a panel, and a light switched on outside the rules, included. At the first step of a change the light's own level is read and taken as the start; from there it moves to the new line's brightness over the same minutes, on the same curve, and ends exactly on the new level. A level set during a change stops that change (the light is left alone until it is over); between changes a level you set stays as it is, and the next change takes the light along again.

### Smoothing (advanced)

The shape of a gradual change can be set for all rules (the Rules tab, *Smoothing of gradual changes*, setting `smoothing` next to `rules`) and for one rule (its *More options*, setting `smoothing` in the rule); what a rule leaves empty comes from the default for all rules, then from the built-in one. Each box can be left empty. It needs a change time (`rampMinutes`). The Rules tab draws the curve as a small graph.

- `scale`: how brightness is measured while it moves. `geometric` (the default) changes the level by the same percentage each step; `linear` is a straight line in percent (it looks fast at the dim end); `lightness` moves in equal steps of perceived lightness (CIE L*), between the two.
- `ease`: `none` (the default), `in` (slow start), `out` (slow end) or `inOut` (slow at both ends), bent by `power` (1 to 6, default 2; 1 is no bend).
- `stepSeconds`: 5 to 120, default 10: the time between two steps. The time between steps is approximate: each light waits up to 5 more seconds, so that lights changing together don't all send in the same second.
- `maxStep` (a rule cannot set "no limit" again once the global setting has a limit; empty means "use the global one"): 1 to 20 percentage points, default no limit: the most one step may move the light. The last step of a change always lands on the new level, so it can be larger when the limit held the change back (a very small limit therefore ends in one visible jump).

Every combination starts on the old level and ends exactly on the new one. With the defaults a change behaves as it always did.

## Dim before off


A rule can set `dimPercent` (1 to 99; leave it out for no dimming) and `dimSeconds` (5 to 300, default 30). When the quiet time is up, a light the rules switched on first dims to `dimPercent` for `dimSeconds`. Motion in that time restores the brightness the rules gave it and starts the quiet time again; otherwise the light goes off. A light the rules did not switch on goes straight off, and one switched off by hand while dimmed is left alone. Use it only for lights that can dim.
