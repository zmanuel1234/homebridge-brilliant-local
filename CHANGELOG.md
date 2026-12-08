# Changelog

## 0.2.0-beta.113 - 2026-12-08

- **One name: "Test mode".** The rule's checkbox, the readout, the log and the docs all say "Test mode" now, where some still said "Preview only".
- **Docs.** The README lists `panels.updateMeshLights` and the motion rules settings, gives the allowed range of `mesh.pollSeconds`, and explains how this differs from Brilliant's own HomeKit support. The motion rules page no longer calls the readout "planned". The verification checklist is up to date.

## 0.2.0-beta.112 - 2026-12-08

- **Panel agent: a switch setting that doesn't take is put back.** If a motion threshold, status light or dim level written through a panel did not read back as the new value, the agent now writes the old value back and says so, as it already did for the panel's own settings. Reinstall the agents (Setup tab) to get this.

## 0.2.0-beta.111 - 2026-12-08

- **Less wear on the Raspberry Pi's SD card.** The Details readings file is written only when a reading changed (and once every 30 minutes otherwise), instead of on every refresh while the Details or Rules tab was open.
- **A stuck radio helper.** If the helper accepts the connection but never says hello, the plugin drops it after 10 seconds and tries again.

## 0.2.0-beta.110 - 2026-12-08

- **Message counter.** If the counter file could not be saved, the plugin could carry on sending numbers a restart would reuse, and the switches would then ignore it. It now counts a block as used only after it is safely on disk, and says so when saving fails.
- **Companion mirroring is off by default** (`mesh.mirrorCompanions`): the plugin no longer writes a companion's motion thresholds by itself unless you tick it. The README now says so.
- **Settings page.** A request that never answers gives up after a minute instead of freezing its button, and a change Homebridge refuses is shown.
- **Package and docs.** The manual panel-agent script is now in the package as `tools/install-panel-agent.sh` and the README points to it. Fixed the broken settings table, the uninstall order and list of leftovers, added a note on Brilliant's terms and trademarks, and a copyright line. Removed five stray screenshots from the repository.

## 0.2.0-beta.109 - 2026-12-07

- **Old names in Home and the Controller.** The plugin now remembers every name it has given a tile (the last 20), so a name of its own from several renames ago (for example from the days of the "Test" word) follows the next rename instead of being kept as if you had typed it in the Home app. For tiles already stuck on an old name there is a button on the Setup tab, step 3: **Use the plugin's names for everything**. It makes every tile take the name in the table within a few seconds, replacing names typed in the Home app too. The page leaves a small request file and the plugin takes it; there is no setting to turn off afterwards.

## 0.2.0-beta.108 - 2026-12-07

- **No more "experimental" labels.** The motion rules, the panels, the panel agent, the dim levels and keeping the panels in step are no longer marked experimental, on the settings page, in the settings form (the section titles are now "Motion rules", "Panels" and "Keep the panels in step with the switches"), in the log, in the README and in the docs. The README link to the Motion rules section is now `#motion-rules`. The settings keys are unchanged. Older changelog entries keep their wording.

## 0.2.0-beta.107 - 2026-12-07

- **Test this rule.** A button on each rule card (open it with Edit), like "Test this automation" in Home: it switches the rule's light on now, at the brightness of the line that fits this time and day, as if motion was seen from any sensor; the quiet time then switches it off again. It works on a rule in Test mode too (it really switches the light), and uses the rule as last saved. The page leaves a small request file and the plugin takes it within a second.

## 0.2.0-beta.106 - 2026-12-07

- **Settings page: no gap after a short number box.** "Turn it off after [ ] minutes with no motion" left a wide gap between the box and the word "minutes", because every field kept a minimum width wider than the box. Short number boxes now take only their own width.

## 0.2.0-beta.105 - 2026-12-07

- **Settings page: no gap above a field without a label.** "Turn it off after [ ] minutes with no motion" showed the box lower than the words around it, because an empty label above it still took a line. Fields without a label no longer get one.
- **Rules tab: smaller buttons.** The Edit, Add another line, Delete and similar buttons on the Rules tab have less padding and a smaller font.

## 0.2.0-beta.104 - 2026-12-07

- **Rules tab follows the Brilliant app.** The panels are now read again every few seconds while the Rules tab is open too (it was only the Details tab). Turning Brilliant's own motion lighting off in the app now clears the amber "still on" badge on the rule card by itself, without a visit to the Details tab.

## 0.2.0-beta.103 - 2026-12-07

- **Rule status wording.** The "Last:" line on a rule card now says it was decided with the settings of that moment, so it no longer looks wrong after you change a time (it kept saying "5 min" after the rule was changed to 3).

## 0.2.0-beta.102 - 2026-12-07

- **Dim levels: the full scale.** The lowest and highest dim level can each be set anywhere from 0 to 1000 (it was 0 to 500 and 500 to 1000, a limit the plugin chose, not Brilliant). The lowest must still stay below the highest. The same change is made in the panel agent: a panel that already has the agent installed keeps the old 0 to 500 / 500 to 1000 limits until its agent is installed again on the Setup tab ("Read switches and reinstall agent"). Settings page text and the README follow.

## 0.2.0-beta.101 - 2026-12-07

- **Sensors & tuning: a panel light you hid is not in the dim levels list.** A light hidden in the settings (so it isn't in Home) no longer appears among the panel's own lights there. Settings page only.

## 0.2.0-beta.100 - 2026-12-07

- **Sensors & tuning: the dim levels are listed by light.** The dim range belongs to the light, not to a switch, so there is now one row per light, named as the plugin names the light (for example "Hallway Ceiling Lights"), with the switches that control it ("Switches: ...") underneath, instead of a row for each switch and companion under mixed names. A companion switch whose main switch isn't known still gets its own explanatory row. Settings page only; nothing changes in how the plugin works.

## 0.2.0-beta.99 - 2026-12-07

- **Motion rules: dim before off (off by default).** When a light's quiet time is up, it can first dim to a set brightness (`dimPercent`, 1 to 99) for a set time (`dimSeconds`, 5 to 300, default 30) before it goes off. Motion during that time brings it back to the brightness the rules gave it; if nobody moves, it turns off. It only applies to a light the rules switched on (a light you switched on yourself has no known brightness to come back to, so it goes straight off), and a light switched off by hand while dimmed is left alone. Only brightness commands are sent; the panels' own fade settings are never touched. On the Rules tab: **Dim the light first, as a warning, before it turns off** under "Turn off again". Plugin files only; nothing to do on the panels.

## 0.2.0-beta.98 - 2026-12-07

- **Hardening: no error can escape a timer.** Found by an audit of every timer, callback and background task: the panel-settings change task, the motion rules' status writer and the two reconnect timers could, in rare cases, throw or reject with nothing to catch it. Each now catches the error (the reconnect timers try again later). No change to what the plugin does in normal use.

## 0.2.0-beta.97 - 2026-12-07

- **Rules tab: reordering is easier to find.** A card with two or more lines now says "Checked top to bottom: the first line that matches wins", numbers its lines, and its button reads **Edit / reorder**. The buttons are **↑ Move up** and **↓ Move down**. "Add another case" is now **Add another line**. The days read "on weekdays" or "on weekends" when they are those. "Other lights that do the same" is now **Also apply these lines to** (shows the lights' names, and the closed card says "Also controls: ..."). No change to what the plugin does. Plugin files only.

## 0.2.0-beta.96 - 2026-12-06

- Housekeeping: the plugin's own tests no longer contain device identifiers copied from a real panel (made-up ones instead). No change to what the plugin does.

## 0.2.0-beta.95 - 2026-12-06

- **Motion rules: days of the week, and several lights per rule.** A profile can be limited to some days (`days`, 0 Sunday to 6 Saturday; empty is every day). A window that passes midnight counts for the day it started, so "Saturday 10 PM to 6 AM" includes early Sunday. A rule can also list `alsoLights`: each of those lights follows the same profiles but is tracked, switched on and switched off by itself. A light still can have only one rule. On the Rules tab: **On which days?** in a line's Edit, and **Other lights that do the same** on the card. This release also carries the changes of beta.93 and beta.94 below. Plugin files only; nothing to do on the panels.

## 0.2.0-beta.94 - 2026-12-06

- **Rules tab: plain words.** One card per light. A card shows the light, a **Test mode | Live** switch (test mode says in words that nothing is switched), **Who turns the light on?** (motion, or you, with motion keeping it on: the old vacancy mode), the light's **motion sensors** once, and one plain line per case, for example "From 10 PM to 6 AM: when Living Switch, Bedroom Switch or Entrance Switch sees motion, turn on at 50 % brightness.", then "Turn it off after 10 minutes with no motion." **Edit** on a line opens which of the light's sensors it uses (all, or only some), time (all day, only at night, only in daylight, or set times, with a note that it can run past midnight) and brightness; **Move up** / **Move down** change which line is checked first (the first that matches is used). **Add another case** adds a line before an "any time" one. A line an earlier one always covers says it is never used, and a card with no light yet, or a live rule whose light Brilliant's own motion lighting still switches, opens by itself with an amber note at the top. Everything else is under **More options**: never turn off, turn off after a light was switched on by hand, a different turn-off time for one line, copy the rules to another light, delete. Values are checked before they are kept, and **Undo the last change** puts the previous rules back in the form (press Save as before). The page keeps nothing in the browser, so cards start collapsed after a reload. No change to what the plugin does or to the settings format. Plugin files only; nothing to do on the panels.

## 0.2.0-beta.93 - 2026-12-06

- **Motion rules: a quiet time per profile.** A profile can now have its own "Quiet time for this profile (minutes)" (0.5 to 720), used while the latest motion that fell in that profile counts down; empty keeps the rule's. So a night profile can hold a light on longer (or shorter) than the daytime one, while each light still has one decision point. Motion from a sensor that fits no profile at that moment only restarts the count, with the quiet time that was in force. Existing rules are unchanged. Plugin files only; nothing to do on the panels.

## 0.2.0-beta.92 - 2026-12-06

- **Motion rules: a "From sunrise to sunset" window.** A profile's **When** has a new choice next to "From sunset to sunrise": the daylight hours, for a light that should only react by day (such as a stairway chandelier). It follows the same sunset and sunrise as before (the Pi's time zone, or the latitude and longitude in the settings); with no known place it counts as always, with one warning, as "sunset to sunrise" does. Plugin files only; nothing to do on the panels.

## 0.2.0-beta.91 - 2026-12-06

- **The calibration report reads a level log that has NUL bytes in it.** After a power cut or a full card, `sensor-levels.csv` can end up with a run of NUL bytes, and on Python 3.9 (the Pi's) `brilliant-calibrate.py report` stopped with "line contains NUL". It now drops them and skips the damaged line. Plugin files only; nothing to do on the panels.
- **The report also skips a row cut off right after its time** (which crashed it with a TypeError), reads a time written with a trailing `Z` (Python 3.9 refused those), lists no events for `--events 0` instead of all of them, and says so for a `--last` of 0 or less instead of crashing.
- **The radio service installer says so when it can't switch the service on for boot**, instead of stopping without a word, and finds a USB adapter by where it is plugged in rather than by parsing `ls` output. Re-running it is only needed if you want that message.

## 0.2.0-beta.90 - 2026-12-06

No behaviour change: the allowed range of every setting is now in one place.

- **One table of ranges (`src/ranges.ts`).** The plugin's checks, the settings page (inputs, "0 to 255" hints, the dim-level headings) and the Details/Sensors text all take their numbers from it, where they used to be typed in about 15 places. The page gets a generated copy (`npm run gen:ranges`). The panel agent keeps its own table as a second check on the panel; a test fails if the generated page copy is out of date or the agent's table differs, so adding or changing a range can't be done halfway.

## 0.2.0-beta.89 - 2026-12-06

Fixes from a code review. Plugin only: nothing to do on the panels.

- **Radio writes from the settings page and the hourly reads can no longer interleave.** A switch-threshold change and a status-light or dim-level change each read, compare, write and read back; they now take turns on the radio instead of mixing their steps.
- **A panel copy that fails is tried once more** before it is reported (the panel is sometimes slow to show its own change). The line under each switch still shows what the panels hold, and "Copy the switch's values" still fixes a difference.
- **Reading the keys file is checked on the real path.** The Setup page reads the file it checked, with links followed, and the problem report no longer opens a keys file outside the plugin's folder and the saved settings.
- Small clean-ups: doc comments back next to the code they describe.

## 0.2.0-beta.88 - 2026-12-06

- **Changing a companion's thresholds by hand now says it will be put back.** With "Keep a companion's motion sensitivity the same as its light's switch" on, the hourly check (and the check at start) copies the light's switch's values onto its companions, so a value you set on a companion by hand disappeared without a word. The change is still written, but the message now says which switch the companion follows and that the hourly check will put it back, and the log says so too. The log line for an automatic match also says mirroring is on and how to turn it off. To keep different values on a companion, turn mirroring off in the settings.

## 0.2.0-beta.87 - 2026-12-06

- **A request from the settings page can no longer be lost or overwritten.** The plugin used to read the page's request file and then delete it, so a request written in between was thrown away unseen; and the "one at a time" check and the write were two steps, so two browser tabs could overwrite each other. The plugin now moves the file aside in one step before reading it, and the page leaves its request with an exclusive create (the second tab gets "Another request is still waiting"). Plugin only: nothing to do on the panels.
- **The panel agent refuses to start without an allow-list.** Started with no `--allow`, it used to let any address connect (its traffic is signed but not encrypted). It now stops with a message unless `--allow ADDRESS` or an explicit `--allow-any` is given. The installer always sets `--allow`, so a panel installed from the Setup tab keeps working unchanged; the new check only takes effect when you **Reinstall agent** on a panel (optional).

## 0.2.0-beta.86 - 2026-12-06

- **A dropped panel-settings request is now answered.** When the plugin threw away an old or invalid request for a panel's own settings (motion thresholds, screen brightness, volumes), the page waited 90 seconds and then said the plugin hadn't answered. It now says at once that the request was too old or not valid, as the switch thresholds already did.
- Tests: the 0 to 255 motion thresholds are checked at 254, 255 and 256 (plugin, panel copy, panel's own settings), and one test checks that the plugin, the page and the panel agent agree on the range.

## 0.2.0-beta.85 - 2026-12-06

Documentation and wording only (no behaviour change). **Upgrade notes:** none.

- The README now says up front what you need (a panel is required even for switches only, Linux with Bluetooth, Homebridge 2), lists everything the settings page can write (thresholds, status light, experimental dim levels, panel screen brightness and volumes), has a short dim-levels section, says the thresholds go to 255 and that there is no Undo, and defines "Read my switches".
- The Setup page warns about Root SSH and the agent where you act, names the real button, and the Backup card says to keep the file off the Homebridge computer. The name-word hint says changing it renames accessories in Home.
- Schema descriptions: the radio service and keys file are named as prerequisites, the adapter choices are explained, the motion-rules doc is a real link, "Sensors tab" is "Sensors & tuning tab".

## 0.2.0-beta.84 - 2026-12-06

- **Motion thresholds can go above 100 (up to 255).** The downstairs switches read motion levels up to 255, so "Motion above" at 100 could never filter their false triggers. The Sensors & tuning table, the plugin's checks, the panel copy and the panel agent now all accept 0 to 255 (lower still below upper; every change is still read back and put back if it didn't take). The Brilliant app shows 0 to 100, so a value above 100 may look odd there. **Try one switch first** (change it, watch the log, Undo if needed). **Install the agent again on each panel** (Setup tab, Reinstall agent) so a panel's own copy accepts the higher values too.

## 0.2.0-beta.83 - 2026-12-06

- **The dim levels card is marked Experimental again, and its wording is shorter.** Nothing in it has been tried on real lights yet, so the card says so and the intro tells you to change one light at a time. The column headings are "Lowest level" and "Highest level" with the range ("0 to 500", "500 to 1000") underneath, a companion says "Companion: shares the range of <light>", and a panel's own light says "on Living Room Panel" (it used to say "panel" twice).

## 0.2.0-beta.82 - 2026-12-06

- **The sensor table names every row the same way.** Each row of the Sensors & tuning table shows its motion sensor's name as Home gets it ("Hallway Ceiling Lights Living Motion Test"), companions included; before, a switch with a light showed its light's name. Under it a small line gives the switch's name in the Brilliant app ("switch: Hallway Ceiling Lights Living Switch").

## 0.2.0-beta.81 - 2026-12-06

- **The panel settings card is tighter.** The table no longer stretches across the card: setting, current value and the new value with its Apply and Mute sit close together. "(0 = mute)" is gone from the volume names (said once in the card's intro), and the two volumes' mute is one row of the table ("Mute both volumes" with a Mute both / Unmute both button) instead of a button above it.

## 0.2.0-beta.80 - 2026-12-06

- **A panel's button says what it will do.** On the Setup tab the button follows the two ticks under Options: "Read switches and install agent" (or "...reinstall agent" for a panel already set up), "Read switches", "Install agent" / "Reinstall agent", or "Tick an option first" (disabled) when neither is ticked.

## 0.2.0-beta.79 - 2026-12-06

- **The name word moved to the Setup tab.** The tickbox and the word are now in step 3, right above the list of switches, where the names they change are shown, and no longer at the top of the Settings tab. The settings themselves (`nameSuffixOn`, `nameSuffix`) are unchanged.

## 0.2.0-beta.78 - 2026-12-06

- **The Setup tab's switch table uses the name word and the switch names.** The starting names it shows are the ones the plugin uses: a light is its Brilliant app name plus the word ("Test"), and a motion sensor is named from its switch ("Hallway Living Switch" gives "Hallway Living Motion Test"), companions included, not from the light. The table follows the tickbox and the word as they are changed on the Settings tab; a name typed in a box is kept as typed.

## 0.2.0-beta.77 - 2026-12-06

- **The Sensors & tuning tab is tidier.** Smaller text and thinner lines in its tables; the dim-levels card has a plain title and a short intro (no "Experimental" badge); the panel settings card is one compact table (brightness and volumes with their Apply and Mute on the same line) with the long explanations gone. **A companion's row in the dim-levels table can be edited:** it writes the range of the light it shares (the companion has none of its own), and both rows show the same value.

## 0.2.0-beta.76 - 2026-12-06

- **Companions in the dim-levels table show their switch's name and their light's range.** A companion row is named as the switch is in the Brilliant app (no "Motion"), with the name word ("Test") when it is on, says which switch's light it shares, and shows that light's lowest and highest dim level (read-only: change them on the light's row).

## 0.2.0-beta.75 - 2026-12-06

- **A companion's motion sensitivity follows its light's switch.** The two thresholds ("no motion below", "motion above") of a companion are matched to those of the switch that has the light it forwards to, which is the golden source. A companion belongs to the one switch with a light of the name Brilliant gave it (the light's name, with or without " - (Line)"); a name two lights share, or a light nobody forwards to, makes no pair. Changing the switch on the Sensors tab changes its companions too (they are read back like any change, and the panels' copy follows), and the first reading after a start and the hourly check put a companion right when it differs, for example after a change in the Brilliant app; the log says which. New setting "Keep a companion's motion sensitivity the same as its light's switch" (on by default; untick it to set each one alone). Changing a companion on its own still works, until the next check puts it back.

## 0.2.0-beta.74 - 2026-12-06

- **A tickbox for the name word.** At the top of the settings, "Add the word below to the names" turns the word ("Test") on or off without deleting it; the word's field shows while it is ticked. A word already set stays on until you untick it.

## 0.2.0-beta.73 - 2026-12-06

- **The panels' own lights are in the dim levels list.** Each panel keeps a lowest and a highest dim level for its own wired lights too (on a probe of a Living Room panel: all four lights, both settable). They are listed under their panel's name, below the switches, with the same fields and Apply, and no need for "Keep the panels in step with the switches". **Install the agent again on each panel** (Setup tab, Reinstall agent): the agent gets a new write, limited to the lowest and highest dim level of one of the panel's own dimmable lights (0 to 500 and 500 to 1000), checked on the agent as well as in the plugin; the lowest must stay below the highest, the change is read back, and the old value is put back if it did not take. An older agent shows no rows for the panel's lights.

## 0.2.0-beta.72 - 2026-12-06

- **The dim levels list shows every switch.** It listed only the lights that dim, so nine switches showed as five rows. Each switch now has a row: a companion says it has no light of its own, a switch whose light doesn't dim says so, and one the panels hold no copy of under its name says to read the panels again. Only lights that dim have fields and Apply, as before.

## 0.2.0-beta.71 - 2026-12-06

- **Switches are matched and their motion sensors named by the switch's own name.** Reading a panel on the Setup tab now keeps each switch's own name in the Brilliant app (for example "Hallway Living Switch") next to its light's name ("Hallway Ceiling Lights"). Brilliant's own motion settings are found by the switch name, which is what the panels report, so renaming the lights no longer makes a light "can't tell". A switch's motion sensor in Home is named after it: "Hallway Living Switch" gives "Hallway Living Motion". Lights keep their light names. A keys file made before this release works as before (the light name stands in for the switch name) until you read the panels again. A name you typed in the settings is kept as typed.

## 0.2.0-beta.70 - 2026-12-06

- **A name suffix for the plugin's lights and motion sensors.** A new setting at the top of the settings, "Add to the names (for example Test)", puts a word after the names taken from the keys file and the panels' motion sensors: with "Test" a light is "Hallway Ceiling Lights Test" and its motion sensor "Hallway Ceiling Lights Motion Test". The panels' own lights keep the names the panels give them. Names typed in the settings are kept as typed. Use it while the plugin's lights sit next to Brilliant's own in Home; empty the field later to drop the word. A light or sensor already in Home keeps the name you gave it there.

## 0.2.0-beta.69 - 2026-12-06

- **A companion switch named after its light no longer makes the light "can't tell" for Brilliant's own motion lighting.** Brilliant gives a companion the name of the light it forwards to ("Hallway Ceiling Lights" on the switch that carries the light and on its companion), and the plugin treated two switches with one name as unclear, so neither was matched. Companions host no light, so only switches with a light are counted. Two lights with one name are still unclear.

## 0.2.0-beta.68 - 2026-12-06

- **A panel's own motion thresholds are in the switches' table on Sensors & tuning.** "No motion below" and "Motion above" were in "The panels' own settings" card; they are now a row per panel in the same table as the switches' (the panel's row has no status light), with its own Apply. The card keeps screen brightness and volumes.

## 0.2.0-beta.67 - 2026-12-06

- **The Details tab shows which plugin release each panel's agent came from.** The installer (the Setup tab and `install-panel-agent.sh`) puts the plugin's release number into the agent, and the agent reports it. Next to each panel on Details you see "agent 0.2.0-beta.67", and, when the plugin is newer, the plugin's version beside it. An agent installed before this release shows "version not reported": **install the agent again on each panel** (Setup tab) once to get a version shown.

## 0.2.0-beta.66 - 2026-12-06

- **The Details tab only reads now.** The panels' own settings (motion thresholds, screen brightness, volumes, Mute on / Mute off) could be changed from the Details tab, which said "nothing on this tab changes anything". They are on the **Sensors & tuning** tab, in a card called "The panels' own settings", next to the other things you tune.

## 0.2.0-beta.65 - 2026-12-06

- **"None of the switches found on the panels is a dimmable light" no longer appears when the real cause is renamed switches.** The dim levels list (Sensors & tuning tab) finds a light by its switch's name; after a rename in the Brilliant app the plugin still has the old name, so nothing matched and the page said no light dims. It now says that no panel copy matches the plugin's names and to read the panels again on the Setup tab, and the Sensors table gives the same hint for a switch it can't find.

## 0.2.0-beta.64 - 2026-12-06

- **The Setup tab now ends with "Add it to Home".** It gives the child-bridge and QR code steps and the restart click path; before, they were only in the README, after the Setup tab had finished.
- **First-time setup in the README.** Supported systems are stated (Raspberry Pi OS / Debian with systemd; not Docker, Windows, macOS or HOOBS), Root SSH on one panel is listed as a requirement for the switches too, a short "Words used here" explains switch, companion, panel agent, radio helper, keys file and mesh address, and the section numbers that disagreed with the Setup tab are gone.
- **Troubleshooting covers setup and rules:** Find panels finds nothing, can't log in, "identity changed", the radio badge stays red, no lights in Home, rules not switching, and "No record from any panel" after a rename. A new "Removing everything" section says how to go back to Brilliant's own HomeKit bridge.
- **Motion rules moved up in the README** (it was after Credits) and is in the Contents.
- **Settings names:** "Brilliant switches" (not "Mesh switches"), "Panel id (advanced)", and the rule mode in the docs reads as in the form.

## 0.2.0-beta.63 - 2026-12-06

- **A switch renamed in the Brilliant app is no longer a silent "No record from any panel".** When the panels use switch names the plugin doesn't know, the Rules tab lists them and says to read the panels again on the Setup tab.
- **Wording made the same everywhere.** "Quiet time" (not "hold time") in the docs, "panel agent" for the panel software (the Bluetooth one stays "radio helper"), "Mesh address" and "Panel address (host)" in the settings, and one log style for panels (`[name] ...`, `Panels: ...`).
- **The Rules tab no longer says rule changes need a restart.** They apply within seconds after Save; other settings still need the child bridge restarted.

## 0.2.0-beta.62 - 2026-12-05

- **Two lights of the same other kind under a panel's sensor (two Kasa plugs, say) are listed as two lines.** They had the same label and the same settings, so the Rules tab showed them as one; each is now numbered ("a light of another kind: tplink 1", "… 2"). **Update the panel helper on each panel** (Setup tab).
- **A light of an external integration (Kasa) is named as the panel names it.** The panel keeps those lights, with their names, in its own `tplink` device; the helper reads them (read only) and the Rules tab shows "Laundry Room Light" instead of "a light of another kind". A light the panel has no name for shows its model ("tplink ES20M"), and unnamed ones are still numbered.
- **A light of another panel under a panel's sensor is no longer given the wrong name.** The key carries the id of the panel the light belongs to; a light of a different panel was named from this panel's own list (a Master Bedroom light showed as "Dining Wall Light"). It is now listed as "a light of another panel".

## 0.2.0-beta.61 - 2026-12-05

- **Every record under a panel's own motion sensor is listed, whatever the light.** The panel helper reads the name of a record's key in any layout: a light of the panel itself, a mesh light (the panel's id may come first), or a light of another kind (such as an external integration, listed as "a light of another kind: <kind>"). None is dropped, and a record that can't be read stays "can't tell", never "off". **Update the panel helper on each panel** (Setup tab).

## 0.2.0-beta.60 - 2026-12-05

- **A panel's own light is named correctly in the Rules tab list of Brilliant's own motion lighting.** A record stored under a panel's own motion sensor names the panel's light in its key, so the light's name is read from there ("(a light on this panel)" showed in beta.59). **Update the panel helper on each panel** (Setup tab).

## 0.2.0-beta.59 - 2026-12-05

- **The Rules tab's list of Brilliant's own motion lighting now includes records stored under a panel's own motion sensor.** Until now only records stored under the wall switches were read, so a light attached to a panel's sensor in the Brilliant app didn't show. Those records are listed under "<panel name> Motion" (the sensor's name in Home). A light of the panel itself is named by matching the id in the record with the panel light's own id; if none matches it reads "(a light on this panel)". A panel sensor that switches one of the plugin's mesh lights counts for the red "Brilliant's own motion lighting is ON" warning on that light's rule. **Update the panel helper on each panel** (Setup tab) for it to show anything.

## 0.2.0-beta.58 - 2026-12-05

- **A panel's own motion sensor can switch a light in a motion rule.** A panel whose motion sensor is on (the `motion` option under the panel, shown in Home as "<panel name> Motion") now appears in the sensor list of a rule's profile, with the switches' sensors. Every report of motion from the panel counts, like a switch's. It follows the panel's name as it was when the plugin started; rules saved while it runs can use it at once.

## 0.2.0-beta.57 - 2026-12-05

- **Preview only for a motion rule.** Tick "Preview only" on a rule and it decides as usual (motion, profile, quiet time) but switches nothing: the log says `Motion rules (preview): "Hall" would switch on at 100 % (...); nothing was switched.`, and the Rules tab shows "would have switched on/off" with the time. The rule keeps its own pretend on/off state, so it also says when it would switch off, and it doesn't look at what the real light does. Brilliant's own motion lighting can stay on for a preview light (no warning). Untick it to make the rule live, with no restart. Each rule card also lists its last few decisions under "Recent".

## 0.2.0-beta.56 - 2026-12-05

- **Motion rules you save now take effect within a few seconds, without restarting the plugin.** The plugin watches Homebridge's `config.json`; when its own motion rules change it uses the new ones at once. A light that keeps its rule keeps what the rules know about it (on by the rules, the quiet time counting), so a new quiet time applies to a light that is already on; a light whose rule is removed is left exactly as it is now (if the rules had switched it on, it stays on until you switch it off), and the log says so. Only the rules are picked up: other settings still need a restart (the log says so once when they change), and so do rules if the plugin started with the mesh switched off. A `config.json` that can't be read for the moment (being written) is not a change; it's said once in the log.

## 0.2.0-beta.55 - 2026-12-05

- **The radio service now recovers by itself from a hung USB Bluetooth adapter.** A USB adapter can stop answering without leaving the USB bus (the kernel logs `command tx timeout` again and again); the service kept going for minutes, with every send failing, until the adapter dropped off by itself. Now, when 5 commands in a row get no answer (about 5 seconds), the service stops with a status that names the adapter, and a small root-owned script re-plugs that USB adapter in software (a USB port reset, then its drivers are unbound and bound again) before systemd restarts the service. It does this only for a USB adapter the service itself was using, at most once a minute and five times in ten minutes, and does nothing for a built-in adapter. A built-in adapter that stops answering is now also restarted after about 5 seconds of silence, instead of carrying on. **Run the radio service command again** (Setup tab) for this: it installs the script and adds one line to the service file.

## 0.2.0-beta.54 - 2026-12-05

- **Brilliant's own motion lighting is now matched to the right switches and lights.** The panel keeps two entries per switch: the switch itself (named as the switch is in the app, e.g. "Hall Entrance") and its light (named as the light is, e.g. "Hall"). The panel helper used the light's name where it said "switch", so records for switches whose name differs from their light's never matched ("can't tell"). It now reads the switch's own name, the light's name and the switch that hosts the light, and the plugin matches a record to a light by the hosting switch's name. **Update the panel helper on each panel** (Setup tab) for this; an older helper's records are ignored (shown as "can't tell", never "off"). A record with no clear hosting switch, or whose switch name is shared by two switches, is "can't tell".
- **The Rules tab lists switches by their names in the app**, each with the lights its motion sensor controls in Brilliant, what that says, and a line for the plugin's devices no panel has a record for.

## 0.2.0-beta.53 - 2026-12-05

- **Rules tab lists every motion record the panels hold**, grouped by light and with the switch each is stored under (probably the sensor that triggers it; not confirmed), as the panels store it (on, off, minutes, and the time window: clock times, or sunrise and sunset), so you can compare with the Brilliant app without making a rule first. "Can't tell" is never "off".

## 0.2.0-beta.52 - 2026-12-05

- **Installing the panel agent waits longer before saying it isn't running.** The agent needs up to 20 s or more to connect to the panel's message bus on a busy panel, and the installer gave up after 15 s with "installed but isn't running yet" even though the agent started a few seconds later. It now waits up to 45 s, and an agent that is alive but never says it is listening is reported as not running.

## 0.2.0-beta.51 - 2026-12-05

- **The motion rules now tell you when Brilliant's own motion lighting is still on for a light.** The panel helper reads, read-only, which lights have motion switching stored on the panel (on, off, the quiet time, whether it's limited to a time window). The Rules tab shows it on each rule's card (red when it's ON, grey when it's off or can't be told), and the log warns once per light. A light is "can't tell" when no panel reports it, the name isn't unique or the panel helper is the old version; that is never shown as "off". **Update the panel helper on each panel** (Setup tab) for it to show anything. Only the on/off flags, the quiet time and the time window as stored (weekdays, start and end, and the two type codes untranslated, so you can compare with the app) are passed on, nothing else from those records. A record the helper can't read, or a light whose name isn't unique, is "can't tell", never "off".

## 0.2.0-beta.50 - 2026-12-04

- **New Rules tab for the motion rules.** The settings page has a Rules tab (between Sensors & tuning and Details): turn the rules on, add a rule per light, choose its sensors from a list of the plugin's own sensors, when (always, sunset to sunrise, or between two times), brightness, mode and quiet time. Each rule shows what it did last, in words ("19:02 switched on at 100 %: motion at Entrance motion"), and what in the settings the rules couldn't use. It edits the same settings as the Settings tab; press Save at the bottom and restart the plugin's child bridge, as for any change. The plugin writes the names of its lights and sensors and each rule's state to a small file in its own folder for the page to read (no keys, no coordinates).

## 0.2.0-beta.49 - 2026-12-04

- **Motion rules (experimental, off by default).** Switch a light on when a motion sensor sees someone and off after a quiet time, in the plugin, with no cloud. Settings: **Motion rules (experimental)**: turn it on, then add a rule per light with its sensors, when (always, sunset to sunrise, or a clock window), brightness, mode (switch on and off, vacancy, or only on), the quiet time (30 seconds to 12 hours) and whether to also switch off a light someone turned on by hand. Lights and sensors are named as the log lists them, or by mesh address. Turn Brilliant's own motion lighting off for those lights first, or both will switch them; the log reminds you. Test with one light first.

  What it promises: nothing happens until a rule exists; a light whose state isn't known is left alone; a light switched on by anything but the rules (wall switch, Home, a panel, a scene) is left alone; after you switch a light off the rules wait for the quiet time before motion switches it on again, counted from your off; the quiet time counts from the last motion heard, so missed messages can only make a light go off a little early; a failed command is tried three times, then the rules wait (30 seconds up to 10 minutes) before trying that light again, and three failures in an hour give one warning in the log; someone who walks in while the light is going off gets it back on. Sunset and sunrise are worked out on the Pi from its time zone (or the latitude and longitude you enter), never sent anywhere. Decisions and reasons are in the debug log. The design, the promises and the limits are in `docs/motion-rules.md`.

## 0.2.0-beta.48 - 2026-12-04

- **Sensors & tuning: "didn't answer" is now accurate and says which switch.** The status light brightness was read with a single try per switch (the thresholds get three), so one dropped message showed as "1 of 9 switches didn't answer" with nothing on the page to say which. It now tries three times, the message names the switches that really didn't answer (up to three; with more it gives the count), and the row shows a red mark (it was only checked for the thresholds, so a missed status light never showed one) until the switch next answers.

## 0.2.0-beta.47 - 2026-12-02

- **Backup and restore.** The Setup tab has *Back up now*: one file with the mesh keys, the plugin's settings (with the panels' tokens), each panel's identity and the remembered volumes, locked with a passphrase (scrypt and AES-256-GCM), plus *Check a backup*, which opens a file and lists what is in it. The same is available on the Pi as `dist/backupCli.js` (`backup`, `check`, `restore [--settings]`). A restore keeps the files it replaces as `.before-restore` and gives the plugin a new mesh address, so the switches don't ignore it; the mesh sequence files are not backed up on purpose. The snapshot of what the devices held is inside for reading only: restoring settings back onto the devices comes later. Restoring the settings keeps this install's own child bridge settings (identity and pairing) and always puts them back as this plugin's.

## 0.2.0-beta.46 - 2026-12-01

- **Betas are released automatically.** A merge to `main` that sets a new `-beta.N` version creates its GitHub pre-release and publishes it to npm (`.github/workflows/auto-prerelease.yml`); no manual release step. Stable versions are still released by hand. Nothing changes in the plugin itself.

## 0.2.0-beta.45 - 2026-12-01

- **Details tab: the sections you open stay open.** "Everything the panel itself stores" and "Everything the panel stores for the switches and lights" folded up again whenever the tab redrew (every few seconds while it is open). They now stay as you left them.

## 0.2.0-beta.44 - 2026-12-01

- **Details tab: clearer Mute buttons.** "Mute off" now says only what it puts back (for example "puts back alert 50") instead of "back to ? / 50". With only one volume muted, both "Mute on" (mutes the rest) and "Mute off" are offered. An older message about a panel (an earlier Apply or Mute) is cleared when you do something new, so they no longer pile up under a row.

## 0.2.0-beta.43 - 2026-12-01

- **Details tab: no flicker after Mute.** A panel reading that was already under way while the volumes changed could finish afterwards and show a half-done state (for example alert 50 again) for a few seconds. A change that took now stays on screen until the panel has been read well after it (5 seconds), and the numbers stay still while a change is under way. The same applies to the other settings you change on the panel.

## 0.2.0-beta.42 - 2026-12-01

- **Details tab: no separate mute setting.** The panel's mute switch showed as volume 0 on the panel while the app kept the old volume, and it never silenced Sonos or other speakers. Mute is now simply volume 0 (media and alert volume, 0 to 100), which the panel and the app both show. If a panel is still muted from beta.40 or beta.41, set its mute back to 0 first, with that version, before updating.
- **Details tab: "Mute on" / "Mute off".** One button per panel: "Mute on" sets media and alert volume to 0 and the plugin remembers what they were (a small private file in its storage folder, so it works from any browser and after a restart); the button then reads "Mute off" and puts them back. If a volume cannot be set, the one already changed is put back; if that fails too, the button reads "Mute off" so you can finish. What is remembered is saved after each step. The media volume and alert volume rows also have their own Mute / Unmute button, each remembering its own volume. It only affects the panel's own speaker, not Sonos.

## 0.2.0-beta.41 - 2026-12-01

- **Details tab: a change to the panel itself shows at once.** After Apply the new value stays in the "Now" column and the box, instead of going back to the old value for a few seconds until the panel was read again.
- **Details tab: changes made in the Brilliant app show without "Read again".** While the tab is open, the page asks the plugin every few seconds for a quick read of the panels only (the switches are read over Bluetooth, which is slow: those still need "Read again", or the hourly read).

## 0.2.0-beta.40 - 2026-12-01

- **Details tab: change the panel itself.** Under each panel's readings: its motion thresholds, screen brightness (1 to 15), media and alert volume, and mute. Each change is written by the panel's agent, read back, and put back if it did not take; the answer shows under the setting and failures are in the log ("Panel settings: …"). Needs the panel agent installed again (Setup tab). Only these six settings can be written; everything else on the panel is refused in the agent.
- The panel's own list ("Everything the panel itself stores") now includes the hardware entry (screen brightness, volumes, mute).
- `tools/panel-all-settings.py`: a read-only diagnostic listing everything a panel's message bus shows, with which settings can be changed.
- The Details tab no longer redraws while you are typing in one of its tables.
- If the panel can't be read after a change, the old value is put back and the message says so; if the put-back itself fails it says to check the value in the Brilliant app. Changes to the panel itself go one at a time in the agent, and an older agent now answers "install it again on the Setup tab" instead of timing out.

## 0.2.0-beta.39 - 2026-12-01

- **Details tab: everything the panel itself stores** (its motion sensor, screen and lights), read only, each with whether it "Can be changed" from outside. This shows which of the panel's own settings could be written; nothing is written. Only the screen, audio, light and motion entries are listed, nothing address-like. Needs the panel agent installed again (Setup tab) to show.

## 0.2.0-beta.38 - 2026-12-01

Fixes from the live check of the settings page.

- **Sensors & tuning is no longer marked experimental**: reading, the thresholds and the status light were checked on real switches, with the panels' copies following. The panels' dim levels stay experimental.
- **The answer to a change stays next to the switch it was for.** It used to appear only at the top of the tab, out of sight in a long table, and was gone on the next redraw. It stays until the next change on that switch.
- **Failed changes are in the Homebridge log too** ("Settings page: …kept 500 for property 0x07 instead of 600…").
- **"Panels: updating…"** while the panels' copy is being re-read after a change, instead of showing a difference (with the Copy button) that fixes itself. The page waits up to 30 seconds for the panels to be read after the change, only when the plugin copies changes to the panels (Keep the panels in step with the switches), and goes by the plugin's own read times.
- **Details tab:** the panel's copy table has a **Status light** column (the switch's status light as the panel stores it, 0 to 100); and a summary line after each read ("Read 2 of 2 panels and 9 of 9 switches", and which weren't).
- **No false "Changed here, not saved yet" on opening the page**: older hide entries (names) were converted to ids on every page load; they are now converted only when you tick or untick a light.
- README: the Sensors & tuning section matches the page (there is no Undo button; type the old value and Apply).

## 0.2.0-beta.37 - 2026-12-01

Fix: the status light brightness can now be changed from the settings page.

- The switch ignored the plugin's status-light writes (it kept its value, and the plugin put it back): the Brilliant app sends this one value as 3 bytes and the plugin sent 2. The motion thresholds are 2 bytes in both, which is why those worked. Found in the live check by comparing the plugin's write with the one the Brilliant app makes; the test now checks the app's bytes for 600 and 500. The two other writable properties (0x20, 0x50) were never sniffed and still use 2 bytes.

## 0.2.0-beta.36 - 2026-12-01

Changes made in the Brilliant app are followed.

- The plugin reads the switches again about once an hour (not a setting), the motion thresholds, then the Details values, then the status light, one after another so they never collide on a switch, and only when the radio is up and nothing else is being read. A switch that misses one quiet read keeps its last values without an error, so the Sensors & tuning and Details tabs follow changes made in the Brilliant app without pressing Read. A change in a sensor's thresholds is written to the log once.
- When the radio reconnects and the keys file now lists different switches (a panel was read again since the plugin started), the log says what was added, removed or changed and that the plugin's child bridge needs a restart.

## 0.2.0-beta.35 - 2026-12-01

The first set-up is easier to follow.

- Setup: the introduction says that the switches only need the radio and one panel read, and that the panel agent (the panels' own lights and motion sensor) is optional and experimental.
- Setup: step 3 says what comes after reading the switches: press Save and restart the plugin's child bridge.
- Fixed: Setup showed "Changed here, not saved yet" every time it was opened with a panel agent installed, although nothing had changed (reading a panel's lights saved the settings even when no hide entry needed converting).
- Sensors & tuning and Details: the "no readings yet" texts say what has to be done first and link to the Setup tab (and the panel dim levels to the Settings tab).

## 0.2.0-beta.34 - 2026-12-01

Names are kept by address and by id, so a rename or a clash no longer mixes things up.

- Telling the panels about a switch's light is keyed by the switch's address: two lights with the same name no longer replace each other's update.
- A panel has an optional `id` (Setup fills it in when you rename a panel): its accessories in Home are keyed by it, so renaming a panel keeps its lights' rooms, scenes and automations. The panel's motion sensor takes the new name unless you renamed it in Home. A panel without an id uses its name, as before.
- Hiding: a hide entry that is a name becomes the id of every light with that name, so one of two same-named lights can be shown on its own.
- When the keys file lists no names at all, a switch without a name of its own keeps the name its tile already has instead of becoming "Brilliant switch N"; a name cleared in the settings still goes back to the default.
- Two panels with the same id are both left out (with an error) instead of the first one winning.

## 0.2.0-beta.33 - 2026-12-01

One place to rename, one name per switch.

- A motion sensor is named after its light ("<light> Motion") unless you give it a name of its own: the settings keep only a custom name, so renaming a light can't leave a stale sensor name. A name already stored keeps working; only a sensor without a name gets the derived one.
- Settings tab: the "Light names" and "Motion sensors" lists (the same lists the Setup tab edits) are under a collapsed "Names by address" section.
- Setup: a note says the names are starting names and a name changed in the Home app is kept.

## 0.2.0-beta.32 - 2026-12-01

Fewer places to keep a name in step.

- The "Names on the panels" setting is gone from the settings form: a switch's copy on the panels is found by its name in the Brilliant app. A value left in your config is ignored.
- Hiding a panel's light now stores the panel's own id for it, so a light renamed on the panel stays hidden. Hide entries that are names keep working, and the Setup tab turns them into ids once it has read the panel's lights.
- A switch renamed in the Brilliant app is picked up when the radio reconnects (the keys file is read again), so the panels' copy is still found; the log says so. Its name in Home is not changed.
- Setup: the name boxes show the Brilliant app's name as a placeholder, and say what it is when you've renamed a light.

## 0.2.0-beta.31 - 2026-12-01

Each panel's row on the Setup tab is shorter.

- Setup: a panel shows its name, password and the Set up (or Reinstall agent) button; Remove agent, Forget the saved password and the three ticks (Remember the password, Read my switches, Install the agent) are in an "Options" fold. When one of the ticks differs from its usual setting, the fold's title says so. The defaults are unchanged.

## 0.2.0-beta.30 - 2026-12-01

A panel's lights and motion sensor are laid out clearly.

- Setup: under a panel, the "Shown in Home" ticks are one per line in two columns, "Lights" and "Motion sensor", at one text size (the names were in a running line and the sensor line was smaller).

## 0.2.0-beta.29 - 2026-12-01

The Setup and Sensors & tuning texts are shorter.

- Setup: the steps for a panel are a short numbered list instead of a paragraph.
- Sensors & tuning: the introduction is three sentences; the rest is under "How it works".

## 0.2.0-beta.28 - 2026-12-01

Panels' passwords are no longer kept unless you ask, each panel on the Details tab folds, and "Copy a report" includes the details.

- "Remember the password on this computer" is off by default. A panel that already has a kept password shows it ticked; unticking it and typing the password again forgets the kept one.
- Details: each panel is a fold (open when there is one panel; what you open stays open), with a short line saying whether it was read.
- "Copy a report" now includes what the Details tab shows, as numbers and on/off (not the panels' stored entries). An error's network address is left out, as everywhere else in the report.
- Settings: the form refuses a poll time of 1 to 29 seconds (the plugin only accepts 0 or 30 to 86400 and used 300 otherwise); the page says why in words.

## 0.2.0-beta.27 - 2026-12-01

The Details and Settings tabs are tidier, and the texts name the tabs as they are now.

- Details: the name-and-value tables have no empty title row and are not stretched across the page; the status light is on the app's 0 to 100 scale, as on the Sensors & tuning tab; "1 entry"; a panel that couldn't be read says where to look.
- Settings: every setting now has a short description (they were missing on Enable the mesh switches, Enable the panels, the radio helper socket and the panel's motion sensor), and the texts say "Setup tab" and "Sensors & tuning tab" (they said "Setup card" and "Tuning tab").
- Development only: one shared text for the plugin not answering.

## 0.2.0-beta.26 - 2026-12-01

The settings page is easier to use, and its Setup badges no longer get stale.

- The Setup tab's "Not answering" badge no longer stays after an install or a panel reboot (the agent takes about 25 seconds to answer): the tab checks the panels every 10 seconds while it is showing, and updates the badges when something changed (not while you are typing or a panel is being set up).
- Editing a light's name (or ticking a box) and then clicking or tabbing to the next field no longer drops the keyboard focus.
- The reads on the Sensors & tuning and Details tabs no longer cover the page with Homebridge's spinner for up to three minutes: they show "Waiting for the plugin… n s" and a Cancel button.
- A note at the top says when something changed on this page isn't saved yet (press Save at the bottom).
- Remove agent asks to be clicked twice.
- A line with "differs" is dark amber on a light theme (the yellow was hard to read); the dim levels say they are in the panels' own 0 to 1000 units; Apply says why it is greyed out; the Root SSH note says only what to do.
- The tabs work with the keyboard (arrow keys, Home, End) and announce themselves to screen readers.
- Development only: removed unused Undo code from the page, merged repeated redraws and style rules, and added a test for the tabs, the waits and the focus.

## 0.2.0-beta.25 - 2026-12-01

No change to how the plugin works.

- Version 0.2.0-beta.24 was never published to npm: its GitHub release was created before the version change was merged, so the build stopped; this version has the same changes.
- Development only: the settings page's script is its own file (`page.js`) instead of being inside `index.html`, and is now linted.

## 0.2.0-beta.23 - 2026-12-01

The Sensors tab also reads the switches and panels, writes the status light, and keeps the panels' copies in step. Experimental parts are marked on the page.

- **One table, "Sensors & tuning":** each switch's *No motion below*, *Motion above* and *Status light brightness* (0–100, as in the Brilliant app), one **Apply** per switch (two writes go one after the other, a short pause between them). One **Read from the switches and panels** button. No Undo; the switch is read back after each change.
- **The panels' copy:** a threshold or status-light change is also written to both panels' copy of the switch (read back), so the Brilliant app shows it. A read-only "Panels:" line per switch shows what each panel holds, with **Copy the switch's values** when they differ.
- **Details tab data:** the panels' own motion sensor and temperatures, and each switch's details, are read (read-only) and shown.
- **The panels' dim levels (Experimental):** the lowest and highest brightness the panels hold for a light, one **Apply** per light. Their effect hasn't been confirmed.
- **Samples between updates and Median filter size** are no longer on the page.
- **Setup:** the panel's root password can be remembered on the computer running Homebridge (a private file in the storage folder, only used for a panel whose SSH identity is unchanged); **Forget the saved password** removes it.
- **Faster panel updates:** the panel agent finds a light once and reuses it for two minutes; timing of each update is logged ("Timing for …", the first few at info level). Reinstall the agent from the Setup tab on each panel to get this.
- **Names in Home:** a tile you rename in the Home app keeps its name; a tile still named by the plugin follows a rename in the Brilliant app (or on the panel). Same rule as the author's other plugins.
- **No unhandled errors:** timers, the agent and radio-helper sockets, the SSH setup, start-up and shutdown now catch and log their own errors instead of ever ending Homebridge's process.

The two motion thresholds are named as in the Brilliant app.

- A switch's motion sensor reports motion when its level rises above its **threshold for motion** (the higher one) and no motion when it falls below its **threshold for no motion** (the lower one); in between it keeps its last state. The Sensors tab, the README, the settings text and `tools/brilliant-calibrate.py` now say so; before, they called them "lower" and "upper" and the report treated the lower one as the one a level had to reach. The report now shows how far below the threshold for motion the highest resting reading came, and marks events never read above it.

## 0.2.0-beta.22 - 2026-11-30

A Sensors tab for the motion thresholds.

- New **Sensors** tab on the settings page: every switch that sends motion (companions too; not the ones hidden in the settings) with its lower and upper threshold. Change them and press **Apply**: the plugin writes them to the switch, reads them back, and puts the old ones back if they didn't take. **Undo** returns to the ones before the last change; **Read from the switches** reads them again. Only these two settings are ever written, from 0 to 100, lower below upper.
- A companion may now be sent a change to those two thresholds (still never a command for its relay).
- Switches hidden in the settings are no longer read for the sensor level log either.
- An Undo goes back only to the values the page showed; a switch that reports thresholds the page wouldn't write is left alone; a read the radio cuts short says so; a request older than a minute when its turn comes is dropped; the request file must be a small plain file.
- Plugin and page talk through `sensor-limits.json` and `limits-request.json` in the plugin's folder in Homebridge's storage; a request older than a minute is dropped.

## 0.2.0-beta.21 - 2026-11-30

- The Setup tab's "Check again" says what's wrong when the radio service is running but not ready (an older helper, set up for a different adapter, or not ready yet), instead of "Not running yet".

## 0.2.0-beta.20 - 2026-11-30

The sensor level log includes companion switches.

- With **Log the motion sensors' levels** on, the companions that send motion are logged too (before, only switches with a light were). A companion is still never sent a command: only read-only property reads (the level and thresholds) may go to it.

## 0.2.0-beta.19 - 2026-11-30

A log of the motion sensors' levels, for tuning their sensitivity.

- New setting **Log the motion sensors' levels (for tuning)**, off by default (Advanced). When on, the plugin writes `sensor-levels.csv` in its folder in Homebridge's storage: for every switch that sends motion, its motion and motion-cleared messages, its on/off changes, its motion level read about once a second from a motion message until a few seconds after it clears (and once every 5 minutes at rest), and its lower and upper thresholds. Every row carries the thresholds in force. The readings are plain reads, wait for Home's commands, and the file is private and capped at 5 MB (plus one older copy).
- `tools/brilliant-calibrate.py report` reads that file: each switch's thresholds, resting level and motion events, with the events whose level never reached the lower threshold marked. See "Tuning the motion sensors" in the README.
- The mesh client can read a switch's properties (read-only), with fewer tries for optional reads.

## 0.2.0-beta.18 - 2026-11-30

A USB Bluetooth adapter for the switches.

- New setting **Bluetooth adapter** (Setup tab, or Settings → Advanced): built-in, USB adapter, or hci0 to hci3. The Setup tab lists the adapters it finds and shows the radio service command for the chosen one; after changing it, run that command again (the Setup tab says so).
- The radio service picks the built-in or USB adapter by kind each time it starts, since their numbers can swap between boots. Set to USB with none plugged in, it uses the built-in one and switches by itself once one is plugged in.
- This update changes the radio helper: run the radio service command once more (the Setup tab shows it).
- The diagnostics report says which adapter is set and which ones there are.

## 0.2.0-beta.17 - 2026-11-29

Motion sensors only where Brilliant sends motion.

- "Read my switches" also notes which switches have motion set up in Brilliant. A switch's motion sensor only reports when, in the Brilliant app, its motion controls a light; for the others, the Setup tab offers no motion sensor and says why, "A motion sensor for every switch" leaves them out, and a motion sensor added for one anyway gets a note in the log. Set up a panel again with "Read my switches" ticked to see it.

## 0.2.0-beta.16 - 2026-11-29

- npm's description of the plugin is worded like the author's other plugins.

## 0.2.0-beta.15 - 2026-11-29

- On npm: install and update it from the Homebridge UI like any plugin (betas: the plugin's menu → Install Alternate Version). Published by GitHub Actions with npm trusted publishing and provenance.
- `scripts/update-pi.sh`, for installing from GitHub releases while the repository was private, is gone; the README, security policy and workflows no longer mention the private repository.

## 0.2.0-beta.13 - 2026-11-29

First release on npm.

- Ready for npm: the package is no longer marked private (it's published only once the repository is public).
- The README has the plugin's logo, badges and Sponsor / Buy me a coffee links, like the author's other plugins; more npm keywords; issue forms point to Troubleshooting; the README has a Contents list.

## 0.2.0-beta.12 - 2026-11-29

Fixes false "ignoring old messages" warnings.

- Messages a switch sent a moment earlier that arrive late through other switches are no longer treated as replays and dropped (they were, with a warning that the switch's state wouldn't update; newer messages still did). Replay protection now remembers exactly which of each switch's last 64 messages it has taken: a late one is taken once, anything older is refused, and a late report never undoes a newer one or confirms a command.

## 0.2.0-beta.11 - 2026-11-29

Lights respond faster and steadier from Home, and Home keeps up with dimming at the wall or on a panel.

- **Faster, steadier lights from Home:** a switch's announcement of its new state now confirms a command, so a lost direct reply no longer costs 1.5–7.5 s of retries. A reply to an older command no longer counts as the answer to a newer one.
- **No more lights jumping back while dimming:** a newer request for a light stops the older one's retries, instead of re-sending levels you've already moved past (and turning "on" into a false "No Response").
- **Home keeps up with wall and panel dimming:** only real changes go to Home, at most 4 a second while a light is being dimmed, always ending on the final level (before, every one of up to 30 reports a second was passed on).
- The debug log says how each command was confirmed (the switch's reply or its announcement) and when Home was told about a change.

## 0.2.0-beta.10 - 2026-11-29

Timing in the debug log, for finding slow lights and quiet motion sensors.

- **Timing in the debug log** (with debug on for the plugin's child bridge), for finding slow lights and quiet sensors: when Home asks for a change and when it's confirmed; each try of each command, with how long it waited, how long it was on the air and how soon the switch answered; every message heard from a switch (on, off, level, motion), with its signal strength; and what each panel reports, with how long a panel took to answer.

## 0.2.0-beta.9 - 2026-11-29

Examples and tests use made-up names and IDs.

- The same plugin as 0.2.0-beta.8, with made-up room, light and device names in the examples and tests; the earlier releases were withdrawn. Coming from 0.2.0-beta.8: nothing to do. From an earlier version: see 0.2.0-beta.8 below (run the radio service command again and install each panel's agent again).

## 0.2.0-beta.8 - 2026-11-29

Security hardening for the radio service, the panel agent, panel logins and the mesh. After updating, run the radio service command from the Setup tab again and install each panel's agent again.

- **Radio service:** the helper runs from a root-owned copy (`/usr/local/lib/brilliant-mesh`) instead of the plugin's folder, in a tighter sandbox (only Bluetooth and its own socket, no other network, no access to home folders). The Setup tab shows **Update** when the copy is older than the plugin's helper, and the Pi update script says when to re-run the command.
- **Panel agent:** only the Homebridge computer may connect (the address the install logged in from), at most two unfinished logins at once from one address, and logins must finish within 5 seconds. The agent's service drops the capabilities it never needs.
- **Panel identity:** the Setup tab remembers each panel's SSH identity from the first login and checks it before sending the password. If it changes (normal after a panel software update), the page says so, and the next click accepts it.
- **Replay protection:** a mesh message no newer than the last one from its switch (a recording played back, say) is ignored; the log names the switch, then repeats at most hourly while it continues.
- The Setup tab's status only reads a keys file from the plugin's folder in Homebridge's storage, or the one saved in the settings.
- Panel logins and agent installs use IPv4. When an agent turns the plugin away before greeting it (another address, or busy), the plugin's log says so.
- The install scripts check the panel address before using it, and the Pi update script installs without running package scripts.

## 0.2.0-beta.7 - 2026-11-29

The settings page splits into Setup and Settings tabs, and each panel's motion sensor can be turned on from Setup.

- The Setup tab has each panel's motion sensor too: a tick under the panel's lights.
- The plugin's settings have two tabs, as in the author's Comelit plugin: **Setup** (the guided steps) and **Settings** (every setting, in the usual form). They open on Setup until something is set up, then on Settings.

## 0.2.0-beta.6 - 2026-11-29

The Setup card covers the rest of what the first real setup asked for: switches without panels, motion sensor names, and each panel's own lights.

- **Switches only:** each panel row on the Setup card has an "Install the agent" tick. Untick it and the panel login only reads your switches: nothing is installed on the panel.
- **Motion sensor names** in the Setup card's switch table, companions included: tick Motion sensor and a name box appears.
- **A panel's own lights** are listed under it on the Setup card (read from its agent), each with a tick to show or hide it in Home.
- The **Light names** and **Motion sensors** lists in the settings form take one line per entry (address and name side by side), with shorter descriptions.

## 0.2.0-beta.5 - 2026-11-29

Settings page fixes from the first real setup: no more warning next to Save, and a few rough edges smoothed.

- Setup card: "Found 2 panel(s), 1 not set up yet" stays up to date as panels are set up, and the panel name box is wide enough for the suggested names.
- **Check again** for the radio service waits up to 8 seconds for it to start, instead of saying it isn't running while it's still starting.
- The settings form really saves without a warning now. The Homebridge UI validates every list with a blank row in it, and fills that row with defaults: a hidden blank panel row (only a port and motion) failed its required name, address and token, and was saved into config.json. Rows now have no defaults and no rules a blank row would fail; the plugin checks each entry itself, skips blank rows without an error, and still reports a half-filled one.

## 0.2.0-beta.4 - 2026-11-29

The settings page looks at home in Homebridge, names your panels, and saves without a warning.

- No more warning next to Save in the settings: the lists (lights, motion sensors, companions, hidden switches, panels) start empty instead of with a blank row whose required fields were flagged.
- The Setup card follows the Homebridge theme, light and dark: numbered steps with a status badge each, results as alerts, and the same buttons and colours as Homebridge's own pages.
- Panels get proper names: **Find panels** suggests one from the panel's network announcement ("Brilliant Control 4G (…d4e)"), and **Set up** names a new panel as in the Brilliant app ("Family Room Control"), unless you typed one.

## 0.2.0-beta.3 - 2026-11-29

A guided setup in the plugin's settings, and switches that set themselves up from the keys file: no addresses to type, and no terminal apart from one command for the radio service.

- `tools/extract-mesh.py` writes the keys file from one of your panels (read-only there) and now also lists every switch: its mesh address, its name in the Brilliant app, and whether it has a light or is a companion. It prints that list, never the keys.
- With `mesh.discover` (on by default), each switch with a light becomes a dimmable light named as in the app, and companions are recognised and never sent a command. The settings still win, by address: `mesh.lights` renames a light, the new `mesh.hide` leaves a switch out, and `mesh.companions` marks one as a companion.
- New `mesh.motionAll`: a motion sensor for every switch.
- A keys file without the list (made by hand) works as before.
- Panels: `panels.devices[].hide` (the form's "Hide these lights") leaves a panel's own lights out of Home by name, case ignored, for a load with nothing connected, say.
- A switch listed as a companion can't be added as a light: it's refused with an error in the log, and can still show its motion sensor.
- A panel's motion sensor shows No Response when the panel stops reporting it, and a switch's cached motion sensor shows "not active" while the switches can't start.
- `scripts/install-panel-agent.sh` also works from a Mac (no GNU tar options).
- A **Setup** card in the plugin's settings: it checks the radio service (and shows the command to install it), finds the panels on your network, sets each one up with its Root SSH password in one step (reads your switches into a private keys file, installs or reinstalls the panel agent, fills in the settings), reminds you while Root SSH is still on, and lists your switches to rename, add motion sensors or hide. Passwords are used once and never kept.
- Every setting can be changed in the settings form: the platform's name was only in config.json (now under Advanced). A test keeps it that way.
- Groundwork for the setup screen: finding the panels on the network (their own announcements), logging in to a panel with its Root SSH password, reading the switches, and installing the panel agent. New dependencies: `bonjour-service` and `ssh2`.
- The radio helper's service is installed with one command, `tools/install-radio-service.sh` (shipped with the plugin): it fits the service to the user Homebridge runs as and to where the plugin is installed. The plugin itself writes nothing outside Homebridge's storage folder.
- Home always gets an answer within 2.5 s: a light that misses a reply, or a scene with many lights, no longer makes Homebridge log "slow to respond". A command still going then finishes in the background; if it fails, the light shows No Response until it reports again.
- With the switches on but no keys file set, their accessories stay in Home (No Response) instead of being removed.
- The radio helper explains a Bluetooth adapter that's down or blocked instead of failing with a traceback.
- `update-pi.sh` installs the newest pre-release while there's no stable release, and has `--beta`.
- README: the whole setup in order for a new user, from installing `gh` and getting `update-pi.sh` to pairing the child bridge in the Home app; the keys file in Homebridge's storage folder everywhere; backups and the sequence file. SECURITY.md lists the known trade-offs.
- Settings page: reminds you to Save and restart the child bridge; "the panel's root password" (the emailed one, or one you set); panel tokens hidden in the form.
- Panel agent: no longer restarts after 15 minutes without the panel announcing a change, which happened all night in a quiet house. It now acts only on evidence: three light changes in a row that its 2-second reads find with no announcement from the panel at all make it subscribe again, three more restart it; reads failing for 2 minutes restart it.

## 0.2.0-beta.2 - 2026-11-29

Fixes from independent reviews of 0.2.0-beta.1, and the panels' own lights (experimental).

- Panels (experimental): each panel's wired lights in HomeKit, switched and dimmed through a small agent on the panel (`agent/`, installed with `scripts/install-panel-agent.sh`), plus optionally the panel's motion sensor. The agent may only set "on" and "brightness" on that panel's own lights; it uses a per-panel token that never crosses the network, with every message signed and numbered; port 38765, which the panels' firewall allows. A light the panel stops reporting shows No Response instead of disappearing.
- Radio helper: an adapter failure or reset (powered off, reset by another program, bluetoothd restarted) now restarts the helper so every setting is applied again; before, one failed send could stop all sending until a manual restart. Re-applying the settings never cuts a send short.
- Scenes: commands are sent to the helper one at a time and their reply timeout starts once they're on the air, so a scene's later commands are no longer sent twice or reported as "didn't answer".
- When the switches can't start (keys file moved or unreadable, a corrupt sequence file), their accessories stay in Home showing No Response instead of being removed with their rooms and automations.
- Settings form, log wording and README in the same style as the author's other plugins.

## 0.2.0-beta.1 - 2026-11-29

The Brilliant switches in HomeKit, over Bluetooth mesh, with no panel or cloud in the path. A test version: the mesh layer matches the code that controlled the real switches byte for byte, but this is its first run on real hardware.

- Dimmable lights (on/off, brightness 1–100 % = Brilliant level 10–1000) and motion sensors, for the switches listed in the settings.
- State follows everything the switches say on the mesh, including their answers to the panels, so changes at the wall, on a panel or in Brilliant's app show at once; every light is also read when the radio connects and every `pollSeconds` (default 300).
- Commands are retried (new sequence number, same transaction id) until the switch confirms; a switch that doesn't answer, or the radio helper being down, shows as No Response.
- New radio helper (`helper/`): a small systemd service that owns the Bluetooth adapter and never sees the keys. Install it once (README).
- The plugin's sequence number is reserved on disk before use, so it's never reused, even after a crash.
- Writing any switch property except the two motion thresholds is refused in code (none is written in this version).
- New settings: `mesh.address`, `mesh.radioSocket`, `mesh.pollSeconds`.

## 0.1.0 - 2026-11-28

The skeleton (not released on its own): settings and release tooling, no hardware control.

- One platform, `BrilliantLocal`, with two independent settings sections: `mesh` (the Brilliant switches over Bluetooth mesh) and `panels` (each panel's wired loads through an agent, experimental). Both are off by default.
- Settings are checked on start; every problem is logged and the setting it concerns is left out. Panel tokens are never logged.
- Private-repository releases: the GitHub release carries the package and its checksum, and `scripts/update-pi.sh` installs it on the Homebridge computer. Nothing is published to npm.
