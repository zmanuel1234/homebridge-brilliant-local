# Changelog

## 0.5.3-beta.1 - 2026-12-21

- **Settings page: "Changed here, not saved yet" only when something changed.** The note showed after anything the page wrote, even when the settings came out the same: installing a panel's agent again, reading the switches again into the same keys file, a name or a rule's value typed again, or Undo back to the saved rules. It now compares what Homebridge would save with the settings as they were when the page opened, and goes away again when they are back to the same (also when a change is undone on the Settings tab). A few round trips still show it, such as a tick box turned off and on again; pressing Save then is harmless.
- **Fixed: clearing the word added to the names didn't stick.** Homebridge kept the old word when the box was emptied, so Save wrote it back. The same applied to an Undo that removed the whole rules block.

## 0.5.2 - 2026-12-21

Motion rules proved and tested more thoroughly, a fix for sunset to sunrise lines limited to days, and clearer firmware notes. Installing the agents again is optional.

- **Fixed: a sunset to sunrise line limited to days stopped at midnight.** Its night now counts for the evening it began, as a clock window passing midnight already did: a Saturday-only sunset to sunrise line still applies at 02:00 on Sunday (and a Saturday morning before sunrise belongs to Friday's night). On the Rules tab, the red note for days on a sunrise or sunset line is gone (days on a sunset to sunrise line get a grey note saying how they count), and such a line is no longer marked "never used" below an earlier line on the same days.
- **Gradual change: the last step keeps trying for 2 minutes** after the change ends (was 30 seconds), so a step lost on the radio or a busy Pi no longer leaves a light one step short of the new level. The same 2 minutes apply where a change is left alone (a level chosen in Home, or changed at the wall), and a light switched on by hand at the old level within 2 minutes after a change still follows it to the new level.
- **Motion rules checked:** the decisions to switch on, wait, dim and switch off, the first line that fits, and each gradual-change step are proved in Lean (`proofs/`), and `npm test` checks the code gives the same answers (9,799 cases). Property and liveness tests run the real rules through thousands of random sequences of motion, switching by hand, Home's slider and lost radio answers. No change in behaviour beyond the two fixes above.
- **Details tab, Firmware:** a part whose firmware differs from the panel's target is no longer said to have a newer firmware "waiting and not installed": a panel may report its default target even for a part it doesn't update. The block now says "the panel's default target is …", and gives the result of the part's last update in words when the panel reports one (worked, failed, rolled back, could not roll back, unrecoverable).
- **Agent:** a refusal the plugin acts on now carries a code, so the plugin no longer depends on the agent's wording. Older agents still work.
- **Fixed:** the Settings tab's panel settings say to install the agent again when a panel's agent is too old for a setting (the refusal was shown as it came).
- **Level log:** a companion switch's on/off is no longer logged; it doesn't follow the light (one said "on" about every 10 minutes while the light was off). The switch with the light still logs its on/off, and companions still log their motion and levels. The rules never used these rows.
- New dev dependency: fast-check (tests only; nothing changes in what is installed on the Pi).

## 0.5.2-beta.4 - 2026-12-21

- **Details tab, Firmware:** a part whose firmware differs from the panel's target is no longer said to have "a newer firmware … waiting and not installed". A panel reports its default target even for a part its software doesn't update: a probe of one panel found its faceplate skipped on purpose at every start ("not supported" for that panel's hardware), and its update status 0 (nothing recorded), so the target it reports is probably only the panel's default. The block now says "the panel's default target is …" and that the panel may not update the part, and gives the result of a part's last update in words when the panel reports one (worked, failed, rolled back, could not roll back, unrecoverable). Read from the panel's own values only, never its logs.
- **Agent:** a refusal the plugin acts on now carries a code (`unsupported`, `not_writable`, `not_shown`) as well as its words, so the plugin no longer depends on the agent's wording. Agents installed before this still work: their words are still understood. Installing the agents again is optional: older agents still work, they just send no codes.
- **Fixed:** the Settings tab's panel settings now say to install the agent again when a panel's agent is too old for a setting. The check compared the whole message, which the plugin puts "the panel refused:" in front of, so it never matched and the panel's refusal was shown as it came.

## 0.5.2-beta.3 - 2026-12-21

- **Level log:** a companion switch's on/off is no longer logged. A companion doesn't drive the light, and the on/off it announces doesn't follow it: one was seen saying "on" about every 10 minutes while the light was off, which read in the log (and in the calibration tool's `timeline`) as the light coming on by itself. The switch with the light still logs its on/off, and companions still log their motion and levels. The rules never used these.

## 0.5.2-beta.2 - 2026-12-21

The rest of the motion rules' decisions are now proved in Lean and checked against the code.

- **Switching on and off as pure functions** (`src/rules/decide.ts`), which the engine calls: whether motion may switch a light on, when the wait after a switch-off by someone else ends, when the quiet time switches a light off or dims it first, when a dimmed light goes off or comes back, and the first line that fits. No change in behaviour.
- **Proved in Lean** (`proofs/rules/RulesProofs.lean`): motion switches a light on exactly when it should (not a vacancy rule, known off, not waiting, not busy); the wait after a switch-off by hand ends only after the stay-off or quiet time; a switch-off or a dim never comes before the quiet time, never for a light on by hand (unless vacancy or "also when on by hand"), never for "on only"; dimming only lowers the level, the light goes off only after the dim time, and only motion brings a dimmed light back.
- **Every proved model is now checked against its TypeScript function** on 9,799 cases in `npm test` (was 1,782, for the time windows and steps only).
- **Property tests** now also cover dimming before off, and the line that fits at random times and days (clock windows over midnight, sunset to sunrise, sunrise to sunset, days of the week), worked out independently of the engine.
- **Liveness tests** (`test/rules-liveness.test.ts`): what should happen does, on time: the switch-off (and dim, and back from it) when the quiet time is over, the end of the wait after a switch-off by hand, one command at a time, the next try after a failure, asking the light before switching it off, and the first fitting line for a hand switch-on.

## 0.5.2-beta.1 - 2026-12-21

Proofs and property tests of the motion rules, and two fixes they found.

- **Fixed: a sunset to sunrise line limited to days stopped at midnight.** Its night now counts for the evening it began, as a clock window passing midnight already did: a Saturday-only sunset to sunrise line still applies at 02:00 on Sunday (and a Saturday morning before sunrise belongs to Friday's night). The red note the Rules tab showed for days on a sunrise or sunset line is gone; days on a sunset to sunrise line get a grey note saying how they count.
- **Gradual change: the last step keeps trying for 2 minutes** after the change ends (was 30 seconds). A last step that failed on the radio twice, or a Pi busy for half a minute at that moment, could leave a light one step short of the new line's level until it was next switched on. The same 2 minutes now also apply where a change is left alone (a level chosen in Home, or changed at the wall), and a light switched on by hand at the old line's level within 2 minutes after a change still follows it to the new level.
- **Rules tab:** a sunset to sunrise line with days is no longer marked "never used" below an earlier line on the same days (its small hours now belong to the day before, so it is used).
- **Proofs** (`proofs/`, see `proofs/README.md`): Lean proofs that clock windows and days of the week count the right minutes and days (across midnight too), that the first line that fits is the one used, and that a gradual-change step never overshoots, never exceeds the largest step and never drops a light to 0. `npm test` checks the TypeScript gives the same answers as the proved models (1,782 cases); a new Proofs workflow checks the proofs with Lean.
- **Property tests** (`test/rules-properties.test.ts`, fast-check): the real engine runs thousands of random sequences of motion, switching by hand, Home's slider and lost radio answers, and must keep its promises after every step: never switched off before the quiet time, a light on by hand left alone, a light switched off by hand not switched back on too soon, test mode sends nothing, gradual changes stay between the two levels and land on the new one, a level chosen in Home is never overwritten, and a hand switch-on gets the level of the line that fits.
- New dev dependency: fast-check (tests only; nothing changes in what is installed on the Pi).

## 0.5.1 - 2026-12-20

- A rule in test mode is called "test mode" everywhere it shows, as on the Rules tab's switch: the start-up log line ("Hallway (test mode)"), the log line for each decision ("Motion rules (test mode): … would switch on at 100 %"), the Recent motion list, the rule's activity notes and the rule card's short messages said "preview". Wording only: the setting is still `preview` in the config, and nothing changes for existing rules.

## 0.5.0 - 2026-12-20

The panels' own motion level, a level log and calibration report for tuning the motion sensors, motion inputs (a Ring sensor) in that log, and firmware on the Details tab. **Install the agent again on each panel** (Setup tab) to get motion level reporting.

- **Panels' motion level.** New panel setting **Motion level reporting** (Sensors & tuning tab, The panels' own settings, with Turn on / Turn off): the panel then sends its motion level, shown live as **Motion level** on the Details tab. The panel turns it off by itself 5 minutes after it is turned on (a fixed timer in Brilliant's faceplate code).
- **Kept on while logging.** New setting **Keep the panels' motion level reporting on while logging** (Advanced, `mesh.keepPanelLevels`, on by default, only while "Log the motion sensors' levels" is on): the plugin turns each panel's reporting on again about every 4 minutes, which restarts the panel's timer, so the level is there all day. It only ever turns it on; turning it off on the Sensors & tuning tab pauses this for that panel. A panel that doesn't take the setting is backed off (1 to 15 minutes) and warned about at most once an hour; an agent too old for it is warned about once.
- **Level log** (`sensor-levels.csv`, with "Log the motion sensors' levels" on): the panels' own sensors are in it (motion, end and level, with their thresholds, plus a row when a panel connects and when its level stops), and so are the **motion inputs** (address `input`): each motion as it arrives, from Home or over the socket, its end when the sender passes it on, and a row when the log starts.
- **Motion inputs' end.** The motion input socket also takes `{"cleared":"<name>"}` (and `sendMotionCli.js "<name>" --cleared`): the end of an input's motion, written to the level log only (the rules don't use it). An older plugin answers `bad request` to it. homebridge-ring-secure-video 2.1.0 and later send it for Ring motion sensors.
- **Calibration tool** (`tools/brilliant-calibrate.py`, Python 3.9 or later, reads only):
  - `report`: panels are reported from the levels they push, weighed by time, with their near misses and their level when motion started and ended. Gaps in the log aren't counted as rest.
  - `--group "NAME,NAME,..."` for sensors in one place (`--within`, 10 s by default): per sensor, the events no other sensor there saw (**alone**: likely false) and, with three or more, the moments it **missed** that two or more others saw, counted only from when it was in the log. A motion input can be in a group; its events are matched with a wider slack in front of them (`--input-within`, 15 s by default), and the group says how long after the nearest switch it typically came.
  - New `timeline --from HH:MM [--to HH:MM]`: what every sensor did between two times, one line per motion and end (`--levels`, `--rest`, `--repeats`, `--switch`, `--date`), for walk tests.
  - Fixed: an event whose end was lost no longer stretches to that sensor's next motion.
- **Details tab.** Each switch's **Level now** and **Motion now** say how long ago they were read, and a value that didn't answer the latest read says so. New **Firmware** (read only): each panel's software release, its faceplate's and light modules' firmware, and a plain note when a newer firmware for a part is waiting and not installed; and a **Switch firmware** table (version and build date as the panels record them, last update, and a note for a switch that differs). The log says once when a panel's software changes (Brilliant updates the panels on its own). The plugin never starts, stops or blocks an update.
- **Gradual change.** A step whose answer is lost on the mesh is read back before it is called failed, so a lost answer no longer stops the change as "changed by someone else".
- **Quieter log.** No false warning at start-up for a rule on a panel light (the rules now start after the panels have put back their lights); the sunset to sunrise line is logged only when it changes; the switches' thresholds are read once an hour, not twice; a switch's answer to the plugin's own motion read is logged as "motion now: no (property 0xc, a read)", not as an event.
- The issue report's settings list includes `mesh.keepPanelLevels`; a value for it that isn't true or false is said in the log.

## 0.5.0-beta.8 - 2026-12-20

Firmware on the Details tab, read only.

- Each panel shows its software release (and since when it runs it), its faceplate's and light modules' firmware, and says in plain words when the panel has a newer firmware for a part waiting and not installed (seen on a Living Room panel: its faceplate on 725a4f25e with ade862d4e waiting, while another panel's faceplate already runs ade862d4e). The values come from what the Details read already brings back: no agent change.
- New **Switch firmware** table: each switch's firmware as the panels record it, decoded (version id and build date), and when a panel last updated it, with a note for a switch whose version differs from most, or that the panels record differently.
- The log says once when a panel's software changes (also across a restart), since Brilliant updates the panels on its own and an update could stop the panel's agent: "… its software changed from v26.11.18.1 to v26.12.02.1 (an update from Brilliant). If its agent stops answering, install it again on the Setup tab."
- The plugin never starts, stops or blocks an update.

## 0.5.0-beta.7 - 2026-12-20

Fixes from the first walk tests with the level log.

- Details tab: each switch's "Level now" and "Motion now" say how long ago they were read, and any value that didn't answer the switch's latest read says so, with its age, instead of looking current. Each switch also shows when it was last read. Before, a switch that missed part of a read kept showing its older level and motion as if they were new (seen as two switches "in motion" with nobody there, while the log had them clear).
- Gradual change: a step whose answer is lost on the mesh is read back before it is called failed. If the light took the level, the step counts and the change carries on; before, the next step found the light at a level the rules didn't expect and could stop the change as "changed by someone else".
- Calibration tool: new `timeline` command, listing what every sensor did between two times, one line per motion and end (with `--levels`, `--rest`, `--repeats`, `--switch`, `--date`), for walk tests. It replaces searching the log by hand, which also caught the same time on other days.
- Calibration report: `--input-within` now defaults to 15 s (was 30): Ring's motion measured 0 to 5 s behind the switches.

## 0.5.0-beta.6 - 2026-12-20

The motion inputs (a Ring sensor passed on to the rules) go into the level log, so the calibration report can use them to check the switches.

- With **Log the motion sensors' levels** on, each motion of a motion input is logged as it arrives, with `input` as its address and why `socket` or `home` (how it came), and a `connected` row when the log starts. No level: the plugin gets only "motion".
- The socket takes the end of an input's motion too: `{"cleared":"<name>"}`, or `sendMotionCli.js "<name>" --cleared`. It only goes into the level log; the rules don't use it. Older plugins answer `bad request` to it (it is a different key from `input` on purpose, so an older plugin never takes it for motion). `{"input":"<name>"}` is unchanged.
- The calibration report: a motion input gets its own section (its events, how long they lasted if its end is passed on), and can be in a `--group` like any sensor. Its events are matched with a wider slack, `--input-within` (30 s by default), since they arrive late, only in front of its events (not after them, so a later false trigger on a switch is still alone), and the group says how long after the nearest switch it typically came.
- The report: an event whose end was never heard no longer stretches to the next motion of that sensor (it could be counted as seeing other sensors' events in between).
- The report: "in the log only from …" is said only when that skipped moments, with how many.

## 0.5.0-beta.5 - 2026-12-20

- The panels' motion level keep-alive now sets reporting on again every 4 minutes (was 4½), counted from when the write is sent. Measured on a panel: refreshes landed every 4:45 (4½ minutes plus the 15-second check), and once, with the agent busy telling the panels about a light change, the refresh came just after the panel's 5 minutes had run out, so the panel turned reporting off and it was turned on again a few seconds later. Now there are 45 seconds to spare. Still one write per panel per refresh.

## 0.5.0-beta.4 - 2026-12-20

Tidier start-up and log, and the motion level row says whether the plugin keeps it on.

- No more false warning at start-up for a rule on a panel light ("… isn't the name of a light; this light is left out", followed by the rule starting with it anyway). The rules now start once the panels have put back the lights they had at the last run, so they're worked out once, with those lights known.
- The "sunset to sunrise follows …" line is logged once, not every time the rules are worked out again.
- The switches' motion thresholds are read once at start-up and once an hour, not twice: the level log now takes the readings the Sensors & tuning tab makes (it reads them itself only if none come within two minutes).
- A switch's answer to the plugin's own read of its motion state is logged as "motion now: no (property 0xc, a read)", not as "motion cleared", which looked like an event. Real motion messages are logged as before.
- Sensors & tuning tab: the Motion level reporting row says whether the plugin keeps it on ("on, kept on while the level log is on"), whether it will turn it on again, or that you paused it by turning it off there (a pause from an earlier visit to the page isn't known to the page, so the row says it may be).
- Measured on a panel with 0.5.0-beta.3: setting reporting on again restarts the panel's 5-minute timer, so with the level log on it now stays on with no gaps (one write per panel about every 4½ minutes).

## 0.5.0-beta.3 - 2026-12-20

The panels' motion level is kept on while the level log is on, so it is there all day, not only for 5 minutes.

- A panel turns its own Motion level reporting off again 5 minutes after it was turned on: a fixed timer in Brilliant's faceplate code (measured at 300 s; not the plugin, which only ever sends "on"). New setting **Keep the panels' motion level reporting on while logging** (Advanced, `mesh.keepPanelLevels`, on by default, shown under "Log the motion sensors' levels"): while that log is on, the plugin turns each panel's reporting on again, a little before the 5 minutes are up if setting it again restarts the panel's timer, or as soon as the panel turns it off if not (it finds out which, and says so in the log). It never turns it off: with the log off, or the plugin stopped, the panel's timer turns it off within 5 minutes. Turning it off on the Sensors & tuning tab pauses this for that panel. An agent too old for the setting is warned about once and left alone. No agent change: it uses the agent's existing write for this one setting.
- The level log now has a row when a panel's level stops (why `stopped`) and when the plugin connects to a panel (why `connected`). The report ends a held level at a stop, instead of holding the last one until the next (which showed a panel "at 24 for most of the time").
- `--group`: a sensor is only counted as having missed a moment once it was in the log (from its `connected` row, or its first row in older logs), and the report says so. A panel logged only from this afternoon was counted as missing the whole morning.
- For a panel whose events have no levels, the report says its reporting was off then (it blamed the radio, as for a switch).
- The Turn on button's help text says the panel turns it off after 5 minutes and what the log setting does.
- Safety of the keep-alive: Turn off on the page pauses it before the write (so the panel going off is never taken for its timer and turned on again); a panel that takes the setting but reports no level is treated as a failure, with the back-off, not written to every 15 s; a disconnect is never taken as "the panel doesn't restart its timer"; reconnecting doesn't skip the back-off.

## 0.5.0-beta.2 - 2026-12-20

The calibration report reads the panels properly and checks sensors in one place against each other. Only the report changed: nothing in how the plugin runs, and no agent to reinstall.

- `brilliant-calibrate.py report` prints a thresholds line only when they changed (it printed one for every hourly read and restart).
- Panels: their level comes only when it changes, so their resting level is now weighed by how long each level held (share of time at 0 and above "no motion below", typical and highest), instead of per row. New per panel: **near misses** (each rise above "no motion below" at rest without motion, with its peak) and the level at the moment it reported motion and at the moment it cleared. The level a panel sends a moment before reporting motion counts as that motion's rise, not as rest, and a panel that dropped out during motion no longer carries that level on into rest.
- Near misses that went past the threshold for motion too are marked `!` (the clearest sign of a motion the panel didn't report). Time with nothing in the log (a restart, or the plugin off) is not counted as rest.
- New `--group "NAME,NAME,..."` (more than once) for sensors in one place, panels included, with `--within SECONDS` (10 by default). Events that overlap in time, or come within that many seconds, are one moment. Per group: the moments with motion and how many of its sensors saw each; per sensor, the events no other sensor there saw (**alone**: likely false triggers) and, with three or more sensors, the moments it **missed** that two or more others saw. A name that matches no sensor, or more than one, stops the report with a message. See "Tuning the motion sensors" in the README.
- The log itself is unchanged: it keeps everything, and all filtering is done in the report.
- A test now follows a panel's level end to end through the plugin to the Details tab, and checks that a level alone never reaches the lights or the rules.

## 0.5.0-beta.1 - 2026-12-20

A panel's own motion sensor can now report its level, for tuning its thresholds.

- New row on the Sensors & tuning tab, **The panels' own settings**: **Motion level reporting**, with a *Turn on* / *Turn off* button. It is the panel's own `enable_pir_motion_score`, off by default in Brilliant and not shown in the Brilliant app. While it is on, the panel also reports its motion sensor's level, on the scale of its "no motion below" and "motion above" (a test on a Living Room panel: 0 at rest, up to about 90 walking past, motion once past 60, no motion again near 20). Like the other settings there, the agent writes it, reads it back and puts it back if it did not take. Turn it off when you are done tuning.
- Details tab: **Motion level** now shows that level live, with how long it has been at that value (it changes in steps every few seconds while someone moves), or why there is none. It replaces the "Motion level (snapshot)" and "Motion level reporting on" rows, which showed a number the panel was not updating.
- The level log (**Log the motion sensors' levels**, Advanced) now has rows for each panel's own motion sensor too, with `panel` as the address: its motion and motion-cleared, and each level it pushes while its reporting is on (why `pushed`). Nothing is asked of the panel for them. `brilliant-calibrate.py report` lists the panel like a switch: the levels it pushed during each motion event, and the ones it pushed outside them as its resting level.
- A level that changes on its own is kept apart from the panel's report of its lights, so the motion rules and Home see nothing new when only the level moves.
- **Install the agent again on each panel** (Setup tab) to use this. An older agent refuses the new setting and the page says to reinstall it; nothing else changes until then. The agent's only new write is that one setting, 0 or 1.

## 0.4.1 - 2026-12-20

Rule lines that are probably not what you meant are now marked on the card, in red or grey.

- Each line of a rule shows a note, on the closed card and when editing: in red for what is probably not meant, in grey for what is only worth knowing. A clock window that carries over midnight is grey up to 12 hours (with its length) and red beyond (as "8 PM to 6 PM" is, with a hint that From and Until may be the wrong way round), days next to a sunrise or sunset window (which count the calendar day it is now), a line that is never used because an earlier line already covers it (now also when an earlier clock window holds the later one), a clock line with a missing or equal time or a line with no sensor (the plugin leaves both out), and a "when" the plugin doesn't know. Nothing about how lines work changed; the notes only say what a line will do.

## 0.4.0 - 2026-12-20

Gradual brightness changes can now be shaped, a false "off" after a switch-on is fixed, and the Details tab shows more about each panel.

- New rule option, **Also when I set the level myself** (Rules tab, a rule's *More options*, under the change time; setting `rampHand`, off unless ticked, needs a change time). With it, a light follows each change of the time line from wherever it is: a level set at the wall, in Home or on a panel, and a light switched on outside the rules, included. It moves to the new line's brightness over the same minutes and ends exactly on it. A level you set during a change stops that change; between changes your level stays, and the next change takes the light along again. Without the box, nothing changes: a level you set yourself is left alone. A light that goes off and comes on again during one change starts from where it came on.
- New, for power users: the **smoothing** of a gradual change can be chosen: scale (equal percent steps as before, a straight line in percent, or equal steps of perceived lightness), easing (none, slow start, slow end, both) with a strength, seconds between steps (5 to 120) and a largest step (1 to 20 points). Set it for all rules (Rules tab, *Smoothing of gradual changes*) or per rule (*More options*); both draw the curve as a small graph. Every box can be left empty, and with nothing set a change behaves exactly as before (setting `smoothing`; see docs/motion-rules.md). A rule with `rampHand` or `smoothing` but no change time now say so in the log instead of ignoring it silently.
- Fixed: right after a rule switched a light on, the plugin could note it as "thought to be on but is off ... switched off by something other than the rules" and undo that a second later. A Brilliant switch fades in and only reports "on" when the fade ends, so a read in that second or two still answered "off". The rules (and the gradual change) now don't ask a light whose switch-on they are still waiting to hear (at most 15 seconds), and an "off" answer in that time is not believed. An "off" the light reports by itself (wall switch, panel) still counts at once. This affected every light with a rule, and could briefly mark a light as switched by hand.
- The rule card now explains the gradual change in plain words, with or without the "also when I set the level myself" box.
- Details tab (read only): each panel shows **Motion now** (yes or no, and for how long) and **Last motion** (how long ago, with the time) for its own motion sensor, live as the panel reports it. "Not reported" means the panel is not connected or does not say; "none seen since the plugin started" means no motion since the last restart. The panel's stored copy of each light now names the **switch that holds each record** and shows that switch's own status light, so two records with the same name no longer both show "-". A light the panel's full list lacks is still listed, without its switch.

## 0.4.0-beta.6 - 2026-12-20

- Details tab: the panel's stored copy of each light now says which **switch holds each record**, and finds each record's status light by the panel's ids instead of by name. A companion switch keeps a record named after the light it forwards to (sometimes with " - (Line)" added, sometimes without), so two records could share one name; the status light then showed "–" for both. Each record now shows its own switch's status light; a light the panel's full list lacks (it is cut short on large installations) is still listed, without its switch. Read only; nothing else changed.

## 0.4.0-beta.5 - 2026-12-20

- Details tab: each panel now shows **Motion now** (yes or no, and for how long) and **Last motion** (how long ago, with the time) for its own motion sensor. They follow what the panel pushes, so they are live (the tab redraws every few seconds), not the reading taken when the page loaded. "Not reported" means the panel is not connected or does not say; "none seen since the plugin started" means no motion yet since the last restart (the last-motion time is not kept across a restart). A panel's live level is still not shown: the panel only updates it when its level reporting is on, which the plugin does not switch on.

## 0.4.0-beta.4 - 2026-12-20

- The rule card now explains the gradual change on its own: without the "also when I set the level myself" box it says that a level you set yourself is left alone for that change and that a light you switched on yourself follows only if it is still at the old line's brightness; with it, that the light moves from whatever level it has, that a change you make during a change stops it for that light, and that between changes your level stays and the next change takes it along again.

## 0.4.0-beta.3 - 2026-12-20

- Fixed: right after a rule switched a light on, the plugin could note it as "thought to be on but is off … switched off by something other than the rules", then undo that a second later as a false report. A Brilliant switch fades in and only reports "on" when the fade ends, so a read in that second or two still answered "off". The rules (and the gradual change) now don't ask a light whose switch-on from off they are still waiting to hear (at most 15 s), and an "off" answer in that time is not believed; only the light's "on" ends the wait, not its level. An "off" the light reports by itself, from the wall switch or a panel, still counts at once. This affected every light with a rule, and could briefly mark a light as switched by hand.

## 0.4.0-beta.2 - 2026-12-19

- New, for power users: the **smoothing** of a gradual change can be chosen. Scale (equal percent steps as before, a straight line in percent, or equal steps of perceived lightness), easing (none, slow start, slow end, both) with a strength, seconds between steps (5 to 120) and a largest step (1 to 20 points). Set it for all rules (Rules tab, *Smoothing of gradual changes*) and override it in a rule's *More options*; every box can be left empty, and with nothing set a change behaves exactly as before. Both places draw the curve as a small graph. Setting `smoothing` in the settings, on `motionRules` and on a rule. Documented in docs/motion-rules.md.

## 0.4.0-beta.1 - 2026-12-19

- New rule option, **Also when I set the level myself** (Rules tab, *More options*, under the change time; setting `rampHand`, off unless ticked, needs a change time). With it, a light follows each change of the time line from wherever it is: a level set at the wall, in Home or on a panel, and a light switched on outside the rules, included. At the first step of a change the light's own level is the start; it moves to the new line's brightness over the same minutes, in the same smooth way, and ends exactly on it. A level set during a change stops that change; between changes a level you set stays, and the next change takes the light along again.

## 0.3.1 - 2026-12-19

Fixes from the independent review of 0.3.0.

- Fixed: a level chosen with Home's brightness slider while a step of the gradual change was reading the light could be overwritten by that step. The step now checks again before it sends anything.
- Fixed: when the plugin had missed a light's "off" message, a step of the gradual change could switch that light on again (a level set switches an off light on). About once a minute a step now asks the light whether it is on first, and a first "off" answer is checked once more before the step goes ahead.
- Documentation: the text on lights dimmed before going off matches what the plugin does (the light comes back at the level it had before the dim, and the change goes on from there).

## 0.3.0 - 2026-12-19

Gradual change of brightness when a time line changes.

- New rule option, **Change gradually** (Rules tab, a rule's *More options*; setting `rampMinutes`, 1 to 60, off unless set). When the time line that fits a sensor changes to one with another brightness (for example 50 % until 18:00, then 70 %), a light that is on moves to the new brightness over that many minutes, in small steps along a curve that changes the level by the same percentage each time, and ends exactly at the new level. It never outlasts the new line, a light switched on during the change starts part-way through it, and the time lines stay the only thing you set.
- A level you change yourself (the wall dimmer, Home's brightness slider) is left alone for the rest of that change, with a note on the light's card. A light switched on outside the rules follows the change when it is at the old line's brightness.
- The card always says when a light came on or went off without the rules, and a false "off" report followed within seconds by "on" is undone and logged.
- A first "off" answer to the rules' own question is asked once more before it is believed, which greatly reduces the false "thought to be on, found off" notes (two "off" answers in a row still count).
- The documentation of the gradual change has its own section (docs/motion-rules.md). The details of each step of the way are in the beta entries below.

## 0.3.0-beta.5 - 2026-12-19

A light that answers "off" to the rules' question is asked once more.

- Fixed: the mesh sometimes answers "off" for a light that is on, which made the rules treat it as switched off by hand (the card said "thought to be on, found off when its state was asked for") and wait for quiet. A first "off" answer to the rules' own question is no longer believed at once: the light is asked again, and only a second "off" counts. If the second question gets no answer, the light is still believed on.

## 0.3.0-beta.4 - 2026-12-19

Fixes from an independent review of the whole gradual change.

- Fixed: a step of the gradual change whose level read was still out when the light was switched off (at the wall, or by the quiet time) could still send its level afterwards, and that switches an off light back on. The step now checks the light again after the read and sends nothing when it was switched off, dimmed or commanded meanwhile.
- Fixed: a light the rules switched on again inside a change that had been left alone (after a dimmer change) stayed part-way, because the pause carried over. A switch-on by the rules now starts the change afresh.
- A failing level read is not retried every second any more, but about every 10 seconds.
- The documentation of the gradual change has its own section.

## 0.3.0-beta.3 - 2026-12-19

- Fixed: a light the rules had just switched on could later be seen as "switched on by someone else" without a note on its card, and the rules then left it alone for a while. The cause was a stale wait for the light's own confirmation: after the rules sent "on", an "off" report (someone at the switch) did not end that wait, so a following "on" was taken for the confirmation and passed without a word. The wait now ends when a report arrives the other way round, and the card always notes a switch-on that isn't the rules'.
- Fixed: a false "off" report. Several lights reported "off" and then "on" again one to three seconds later with nobody at the switch (seen in the Homebridge log at 18:49 and 18:52), and the rules took each pair for someone switching the light off and on by hand, so they stopped controlling it and blocked motion for 2 minutes. An "off" for a light the rules switched on, followed by "on" within 3 seconds, is now taken for a false report: everything goes back as it was, and one line in the log says so.

## 0.3.0-beta.2 - 2026-12-19

Second beta of the gradual change, after trying it on a real light.

- The change is now smooth instead of stepped: a step about every 10 seconds, each about 2 % of the level, along a curve that changes the level by the same percentage each time (that is how the eye sees brightness), so it can be followed with the eye only as a slow change. It still ends exactly on the new level when the change ends. The light's level is read before every step, so a change made at the wall dimmer is noticed and never overwritten.
- A light that was switched on outside the rules (by hand, in Home, from the wall) now follows the change too, when it is at the brightness of the line that is ending. A light at another level was chosen by someone and stays.
- The light's card now always says when a light came on or went off without the rules (also when that report was missed while the rules were waiting), and the Homebridge log says so at info level.

## 0.3.0-beta.1 - 2026-12-19

A beta (the step size and timing described below were changed in beta.2): try it on one light first (choose the beta in Homebridge's plugin version list). The steps of several lights that change at the same moment are spread over the half minute, so the mesh isn't hit by a burst (the last step of a change is never held back).

- New rule option, **Change gradually** (Rules tab, a rule's *More options*; setting `rampMinutes`, 1 to 60, off unless set). Until now a light's brightness was chosen only when it switched on, so a light still on when the time line changed (50 % until 18:00, 70 % after) kept the old level until it went off. With this set, a light the rules switched on moves to the new line's brightness over that many minutes, a step about every half minute and never smaller than 2 %. The change never outlasts the new line (a short line gets a shorter, faster change), a light that switches on during it starts part-way through it, and it does not touch the quiet time: a light still goes off after its usual time without motion. A level you set yourself (Home's slider, the wall dimmer) is left alone for the rest of the change, a light you switched on by hand, a vacancy rule and a preview rule are never changed, and nothing happens unless the setting is used. It follows the line for the sensor that last saw motion.

## 0.2.14 - 2026-12-18

- Rules tab polish after a review of the screens. Motion inputs: after adding or removing one the cursor goes back to the name box (and a screen reader hears what happened); removing an input a rule still uses asks "take it off those lines as well?" in plain words; messages are full sentences. Where you are: labels and an example, and clearing only one box of a saved place now says nothing changed yet. A line's name is shown on its card. The Recent motion table scrolls sideways on narrow screens. The unsaved-changes note stays at the top while you scroll, the tab panels can be reached with the keyboard, and the intro links to the section about Brilliant's own motion lighting.

## 0.2.13 - 2026-12-18

- All motion-rule settings are now on the **Rules** tab and only there. New on that tab: **Motion inputs** (add and remove the input names) and **Where you are** (latitude and longitude for sunset and sunrise). The Settings form no longer repeats the motion rules; it points to the Rules tab. Each motion input shows which lines use it, and removing one that is still used asks whether to take it off those lines too. A note appears when inputs are listed but the motion rules are off (the switches only exist while they are on). Existing settings in `config.json` are read exactly as before, and the config.json editor still works.

## 0.2.12 - 2026-12-18

- The **Rules** tab has a new **Recent motion** list: the last motion the rules heard from the sensors and inputs they use (a Brilliant switch, a panel, a Ring sensor passed in through a motion input), newest first, with the light it concerns and what the rules did about it (switched on at N %, light already on, waiting for quiet after a hand switch-off, no line fits at this time, preview, and so on). The same thing within a minute is one line with a count. The list lives in memory and starts again when the plugin restarts. Nothing is switched differently.

## 0.2.11 - 2026-12-18

- Motion inputs can now also be triggered without a Home automation: another program on the same computer (a script, another Homebridge plugin) can say "motion" at an input through a private socket in the plugin's folder, or with the new `dist/sendMotionCli.js "Input name"` (exit 0 sent, 1 not an input, 2 plugin not reached). Only names listed under Motion inputs count; there is no network port. Nothing changes unless inputs are listed.

## 0.2.10 - 2026-12-18

- New setting, **Motion rules → Motion inputs**: names that become switches in Home. Turn one on (from a Home automation on any other HomeKit sensor, a Ring motion detector for example) and the rules see motion at a sensor of that name, usable in any profile next to the Brilliant and panel sensors. The switch falls back to off by itself. Read at start (restart the child bridge after changing the list). Nothing changes unless names are listed.

## 0.2.9 - 2026-12-18

- A panel's own wired lights can now be the light of a motion rule (or one of its *Also these lights*), picked by their name in Home. Motion switches them on at the profile's brightness, the quiet time switches them off, and a hand switch-off waits for quiet, as for mesh lights. Commands go through the panel agent (no radio needed); the panel's own reports keep the rules in step. *When I switch it on myself* works for them too, from the level the panel reports with the switch-on. No setting to turn on: a panel light just appears as a choice in the rule's light list.

## 0.2.8 - 2026-12-18

- New rule setting, in **More options**: *When I switch it on myself* (`handOnFollowsProfile`, `handOnPercent`). A light switched on by hand (wall switch, panel, Home on/off) comes on at the level it last had, such as a dim night level the rules set. The plugin now reads that level and, if it differs, sets the brightness of the profile that fits the time, or a fixed percent when none fits. A level chosen with Home's brightness slider is left alone, and so are vacancy and Test-mode rules. Empty (the default): nothing changes. The Rules tab's card and the rule's "Last:" line say what was set.

## 0.2.7 - 2026-12-11

- A light the rules think is on is now asked for its state when motion is seen (at most every 30 seconds per light) and just before the quiet time switches it off. If it turns out to be off, its switch-off was missed on the mesh: the rules treat it as switched off by hand (so the stay-off time applies), note it on the Rules tab and log one line, instead of ignoring motion until the next full re-read. No setting; test-mode rules never ask.
- The Rules tab's collapsed card now states every switch-off rule: the quiet time (and dimming), whether a light you switched on yourself is switched off too, and how long a light you switched off yourself stays off.

## 0.2.6 - 2026-12-11

- New rule setting, in **More options**: *After I switch it off myself, keep it off for N minutes* (`stayOffMinutes`). The wait after a hand switch-off then counts from the switch-off, and motion no longer extends it. Left empty, nothing changes: the light stays off until the area has been quiet for the quiet time, and every motion restarts that wait (in a busy hallway that could last a long time).

## 0.2.5 - 2026-12-10

- `meshAddressMapCli.js --save` keeps the names it is sure about (80% of at least 5 own messages) in a private file, `address-names.json`, next to the keys file (readable by its owner only; later runs add to it).
- New `meshSurveyNamesCli.js`: paste an ESP32 survey stick's report lines (or pipe them) and it prints them with switch names, per survey, strongest first, and lists the switches that were not heard.

## 0.2.4 - 2026-12-10

- The address-map tool (`dist/meshAddressMapCli.js`) now names a Bluetooth address after the switch whose *own* messages it sends. Switches repeat each other's messages from their own addresses, which made every address look mixed; a repeat always carries one hop less than the original, so only the highest-hop messages of each switch count. The plugin's own commands (the controller) and unlisted senders no longer count towards a name.

## 0.2.3 - 2026-12-10

- The radio helper now reports which Bluetooth address each mesh message was advertised from (re-run the radio service install command to get it). The plugin ignores it.
- New read-only tool `dist/meshAddressMapCli.js` names those Bluetooth addresses after your switches, so another listener (an ESP32, a phone app) can be matched to them. See Troubleshooting in the README.

## 0.2.2 - 2026-12-09

- The Rules tab's "On which days?" now offers **Weekdays** (Monday to Friday) and **Weekends** (Saturday and Sunday) next to Every day and Pick the days. Your settings are unchanged: the choices write the same list of days as before.

## 0.2.1 - 2026-12-08

- The motion rules code no longer has a field named `env`, which Homebridge's automatic check took for access to environment files. No change in behaviour.
- The backup tool no longer reads its passphrase from the `BRILLIANT_BACKUP_PASSPHRASE` environment variable. It asks for it (hidden on a terminal), or reads it from piped input, as before.
- The settings page no longer falls back to `/var/lib/homebridge` when Homebridge doesn't tell it where its storage folder is: it says so and does nothing.

## 0.2.0 - 2026-12-08

The first release for everyone: local control of Brilliant switches and panels from HomeKit, with no Brilliant cloud involved.

- **Brilliant switches** (Bluetooth mesh): each switch that drives a light is a dimmable light in Home, and each switch's motion sensor a motion sensor. Names come from the keys file; changes at the wall, on a panel or in Brilliant's app show up as they happen.
- **Panels:** each panel's wired lights (dimmable where the panel dims them) and optionally its own motion sensor, through a small agent on the panel that you install from the settings page.
- **Motion rules:** switch a light on when a sensor sees someone and off after a quiet time, by time of day, sunset and sunrise, and day of week, with a Test mode and a "Test this rule" button. Runs inside the plugin.
- **Settings page** in Homebridge's UI: setup, each switch's and panel's details, motion sensitivity and status light, dim levels, and a name word for the tiles.
- **Safe by design:** the plugin writes only a short list of settings (never load type, reboot, firmware, Wi-Fi or wiring), reads each change back and puts the old value back if it did not take. Nothing is sent to anyone.

Upgrading from a beta:

- Reinstall the panel agents from the Setup tab to get the latest agent (the 0 to 1000 dim levels, and the put-back after a failed write).
- If you installed the radio service before, run its command again from the README.
- `mesh.mirrorCompanions` is now off by default; tick it if you want the plugin to keep a companion's motion thresholds the same as its light's switch.
- A leftover `panels.meshLightNames` setting is no longer valid; remove it.

Every change on the way here, beta by beta: [docs/CHANGELOG-betas.md](https://github.com/zmanuel1234/homebridge-brilliant-local/blob/main/docs/CHANGELOG-betas.md).

## 0.1.0 - 2026-11-28

The skeleton (not released on its own): settings and release tooling, no hardware control.

- One platform, `BrilliantLocal`, with two independent settings sections: `mesh` (the Brilliant switches over Bluetooth mesh) and `panels` (each panel's wired loads through an agent, experimental). Both are off by default.
- Settings are checked on start; every problem is logged and the setting it concerns is left out. Panel tokens are never logged.
- Private-repository releases: the GitHub release carries the package and its checksum, and `scripts/update-pi.sh` installs it on the Homebridge computer. Nothing is published to npm.
