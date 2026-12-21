<p align="center">
  <img alt="Brilliant Local" src="https://raw.githubusercontent.com/zmanuel1234/homebridge-brilliant-local/main/branding/homebridge-brilliant-local.svg" width="150">
</p>

# homebridge-brilliant-local

[![npm](https://img.shields.io/npm/v/homebridge-brilliant-local)](https://www.npmjs.com/package/homebridge-brilliant-local)
[![npm downloads](https://img.shields.io/npm/dt/homebridge-brilliant-local)](https://www.npmjs.com/package/homebridge-brilliant-local)
[![CI](https://github.com/zmanuel1234/homebridge-brilliant-local/actions/workflows/ci.yml/badge.svg)](https://github.com/zmanuel1234/homebridge-brilliant-local/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/zmanuel1234/homebridge-brilliant-local)](LICENSE)
[![Sponsor](https://img.shields.io/badge/Sponsor-zmanuel1234-EA4AAA?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/zmanuel1234)
[![Buy me a coffee](https://img.shields.io/badge/Buy%20me%20a%20coffee-zmanuel-FFDD00?logo=buymeacoffee&logoColor=black)](https://www.buymeacoffee.com/zmanuel)

Shows Brilliant smart switches and the lights wired to Brilliant control panels in Apple Home,
controlled **locally**: the switches straight over Bluetooth mesh from your Homebridge computer,
the panels' own lights through a small agent on each panel. No Brilliant cloud in the path, so
it keeps working if the cloud doesn't.

> **Unofficial.** Not made, supported or endorsed by Brilliant NextGen, Inc. "Brilliant" is
> their trademark, used here only to say what the plugin works with. Read
> [What the plugin can change](#what-the-plugin-can-change) before turning anything on.

The two parts are independent: use either or both.

**You need:** Brilliant switches; at least one Brilliant control panel (even for the switches alone: the
switches' keys are read from a panel, once); a Linux computer running Homebridge 2 with a Bluetooth
radio (a Raspberry Pi 4 is fine; Docker, Windows, macOS and HOOBS are not supported). Details are under
[Requirements](#requirements).

## Contents

- [What you get](#what-you-get)
- [What the plugin can change](#what-the-plugin-can-change)
- [Requirements](#requirements)
- [Setup](#setup)
- [Motion rules](#motion-rules)
- [How it works](#how-it-works)
- [Troubleshooting](#troubleshooting)
- [Updates and compatibility](#updates-and-compatibility)
- [Privacy](#privacy)
- [Development](#development)
- [Credits](#credits) and [License](#license)

## What you get

- **Brilliant switches** (Bluetooth mesh): each switch that drives a light shows up as a
  **dimmable light**, and any switch's built-in motion sensor as a **motion sensor**. Changes at
  the wall, on a panel or in Brilliant's app show in Home as soon as they're heard on the mesh.
  The switches come from the keys file, named as in the Brilliant app: no addresses to type.
  Switches that only forward their touches to another switch (always-on "companions") don't drive
  a light and are never sent a command; their motion sensors can still appear. You can rename or
  hide any switch by its address.
- **Panel lights**: the lights wired to each panel appear with the names the panel
  gives them, dimmable where the panel dims them, plus optionally the panel's own motion sensor.
  Always-on circuits are left out, and you can hide any light on the Setup tab (kept hidden if it is renamed on the panel).

**Why this and not Brilliant's own HomeKit support?** Brilliant's bridge shows its lights and switches in Home. This plugin adds what that bridge doesn't: the switches' motion sensors, dimming and settings from Homebridge, motion rules that run on your own hardware, and everything local, with no Brilliant cloud involved.

## What the plugin can change

The plugin does as little as possible. Everything it can change, and what has to be true first:

| Where | What it can do from the Home app | Needs |
|---|---|---|
| Brilliant switches | Turn a light on or off, set its brightness | The Brilliant switches turned on in the settings, the radio helper running and the mesh keys |
| Panel lights | Turn a panel's own light on or off, set its brightness | The panels turned on in the settings and the agent installed on that panel |

From the Home app it only switches lights and sets their brightness. From the plugin's settings page it
writes only these settings, and only when you press Apply: a switch's two motion thresholds and status
light brightness, the lowest and highest dim level of a light, and on a panel its motion thresholds, motion level reporting, screen brightness and volumes.
Two settings write without Apply: `mesh.mirrorCompanions` (off by default) copies a switch's thresholds to its companions, and
`mesh.keepPanelLevels` (on by default, but only while "Log the motion sensors' levels" is on) turns each panel's motion level
reporting on again about every 4 minutes, since the panel turns it off after 5; it only ever turns it on.
Each change is read back and put back if it didn't take. It never writes load type, reboot, firmware,
Wi-Fi or wiring settings: those can damage LED drivers or the dimmer, or break the mesh, and the code
refuses them. The panel agent refuses anything but this short list.

Turning things on takes three things that need care:

- **The mesh keys are secrets.** Anyone with them can control every switch. Keep the keys file
  readable only by the user Homebridge runs as, and never put it, or its values, in an issue, a
  log or a repository. The plugin never logs them.
- **Root SSH on a panel** is needed to get the keys and to install the panel agent. Brilliant
  permanently marks a panel once Root SSH has been turned on, which may affect support or
  warranty. Turn it off again when you're done.
- **The panel agent changes the panel's software.** A panel update can remove it (then run the
  install script again), and Brilliant may not support a panel running it.

## Requirements

- Homebridge 2 (2.0.0 or later), on Node.js 22, 24 or 26.
- For the switches: Linux with Python 3.9 or later and a Bluetooth 4.2 or later radio (a
  Raspberry Pi 4's built-in one works), within range of at least one switch. Nothing else on the
  computer should be using Bluetooth advertising.
- Supported: Raspberry Pi OS or another Debian-based Linux with systemd, with Homebridge installed the
  usual way (the Homebridge UI's own installer or `hb-service`). **Not supported:** Docker, Windows, macOS
  and HOOBS: the Bluetooth radio runs as a systemd service the plugin can't install there.
- Root SSH on **one panel, once**, even if you only want the switches: the mesh keys are read from a panel.
  For the panels' own lights, Root SSH on each panel for the install and a fixed address for each (a DHCP
  reservation).

## Setup

### Install the plugin

In the Homebridge UI, search **Plugins** for `homebridge-brilliant-local` and install it. Or run:

```bash
npm install -g homebridge-brilliant-local
```

Updates come through the Homebridge UI like any plugin's. If an update changed the radio helper,
the **Setup** tab says so and shows the command to update its service (see *The radio helper*, below).

### Words used here

- **Switch:** a Brilliant wall switch. **Companion:** a switch that only forwards its touches to another
  switch and has no light of its own.
- **Panel:** a Brilliant control panel. **Panel agent:** a small program the plugin installs on a panel to
  reach the panel's own lights. **Radio helper:** the service on the Homebridge computer that talks to the
  switches over Bluetooth.
- **Keys file:** a private file with your mesh's keys and the list of your switches, read once from a panel.
  **Mesh address:** a number that identifies a switch (or the plugin) on the Bluetooth mesh.

### The settings page does the rest

Open the plugin's settings in the Homebridge UI. They have five tabs, all following Homebridge's
light or dark theme: **Setup** (the guided steps below), **Sensors & tuning**, **Rules** (motion
lighting), **Details** (read only) and **Settings** (every setting, in the
usual form). The page opens on **Setup** until something is set up, then on **Settings**. The
**Setup** tab does *The radio helper*, *The keys file* and *The panel agent* (below) for you, without a terminal apart from one command to
copy for the radio service:

1. **Bluetooth radio**: shows whether the radio service runs; if not, the command to
   install it, with a Copy button, for the Homebridge UI's Terminal.
2. **Panels**: **Find panels** lists the panels on your network (by their own
   announcements). For each one, turn on Root SSH in the Brilliant app, enter the panel's root
   password (the one Brilliant emails, or one you set) and press the button (**Read switches and install agent**, or just **Read switches** / **Install agent**, matching the ticks under *Options*): one login reads your
   switches and their keys (the first time) into a private keys file in Homebridge's storage
   folder, and installs the panel agent. The panel and its token are added to the settings. It
   says while Root SSH is still on, so you remember to turn it off. **Reinstall agent** after a
   panel update; **Remove agent** to take it off. The page remembers each panel's SSH identity
   from its first login and checks it before sending the password; if it changes (normal after
   a panel software update), it says so and goes on only when you click again.
   (*Read my switches* means reading the switches' names and keys from a panel into the keys file.)
3. **Switches:** every switch from the keys file, with its name in the Brilliant app: rename a
   light, add a switch's motion sensor and name it (companions too), or hide a switch. In
   Brilliant, a switch's motion sensor only reports when its motion controls a light (set in the
   Brilliant app); the table says which switches don't, and offers no motion sensor for them.

Each panel row also has **Install the agent**: untick it to only read the switches from that
panel, installing nothing (for the switches alone). Once a panel's agent runs, its own lights are
listed under it, each with a tick to show or hide it in Home, plus a tick for the panel's own
motion sensor.

A panel's password is never logged or shown again. It is only **remembered** if you tick *Remember the
password on this computer* before a login that works (off by default), in a private file
(`panel-passwords.json`, readable only by Homebridge's user) in the plugin's folder in Homebridge's
storage, so a later reinstall needs no retyping; the page only says that one is saved, and *Forget the
saved password* deletes it. A panel with a kept password shows the box ticked; unticking it and typing the
password again forgets the kept one. It is used only for a panel whose identity is already known and unchanged.
Note that Homebridge's own backups include that storage folder (the keys file too). Everything the card fills in is
on the **Settings** tab, where you can change it. **Nothing is saved until you press
Save**; then do the last step below (put the plugin on its own child bridge and add it to Home). The sections after this one are the
same thing by hand.

### The radio helper (once)

The plugin talks to the switches through a small service, `brilliant-mesh-radio`, that owns the
Bluetooth adapter. It comes with the plugin. Install its service once, after the plugin: the
plugin's settings page shows this command with the right folder and user, ready to copy into the
Homebridge UI's Terminal (or any terminal on the Homebridge computer):

```
sudo sh /var/lib/homebridge/node_modules/homebridge-brilliant-local/tools/install-radio-service.sh pi
```

The last word is the user Homebridge runs as (the settings page fills it in).
It copies the helper into `/usr/local/lib/brilliant-mesh/` (owned by root, so nothing running as
Homebridge's user can change what the service runs), writes
`/etc/systemd/system/brilliant-mesh-radio.service` and starts it: the helper runs as that user,
with only the two Bluetooth permissions it needs, in a tight sandbox (no network, a read-only
system, no access to other processes or devices), never sees the mesh keys, and systemd restarts
it if it stops. Run it again after an update that changed the helper (the update script and the
plugin's log say so); running it again is safe. Its log: `journalctl -u brilliant-mesh-radio`.
The plugin itself never writes outside Homebridge's storage folder, which is why this one step is a command.

**A USB Bluetooth adapter.** If the switches are far from the Homebridge computer, or it sits in a
cabinet, a USB Bluetooth adapter on an extension cable can reach them better. Plug it in, set
**Bluetooth adapter** to **USB adapter** (on the Setup tab, or Settings → Advanced) and run the
command again: it ends with `'usb'`. The service finds the adapter by kind each time it starts,
because the numbers (`hci0`, `hci1`) can swap between boots; until a USB adapter is plugged in it
uses the built-in one, and it switches by itself within a minute of one being plugged in. The
Setup tab lists the adapters it finds. If a USB adapter ever hangs (the kernel logs `command tx timeout`), the service restarts and re-plugs it in software by itself. (On a PC whose own Bluetooth is on USB inside the machine, built-in and USB aren't different kinds: choose `hci0`, `hci1`… instead.) An adapter with a Realtek RTL8761B chip works with
Raspberry Pi OS as is; use the Pi's black USB 2.0 ports, which are farther from the USB 3.0
ports' radio noise.

### The keys file

A small private JSON file kept outside the plugin, so updates never touch it. It holds the mesh
keys and the list of your switches. [`tools/extract-mesh.py`](tools/extract-mesh.py), which
comes with the plugin, writes it from one of your own panels, once:

1. Turn on Root SSH on any panel (Settings → Advanced Settings → Root SSH Login).
2. On the Homebridge computer, as Homebridge's user, with the panel's address:

   ```
   (umask 077; mkdir -p /var/lib/homebridge/brilliant-local)
   (umask 077; ssh root@192.0.2.10 /data/switch-embedded/env/bin/python3 - \
     < /var/lib/homebridge/node_modules/homebridge-brilliant-local/tools/extract-mesh.py \
     > /var/lib/homebridge/brilliant-local/mesh.json.new) \
     && mv /var/lib/homebridge/brilliant-local/mesh.json.new /var/lib/homebridge/brilliant-local/mesh.json
   ```

   It asks for the panel's root password, changes nothing on the panel, and prints the switches it
   found (address, light or companion, name in the Brilliant app), never the keys:

   ```
   3 switches:
        12  light      Hallway
        15  light      Stairs Bottom
        16  companion  Stairs Top
   ```

3. Turn Root SSH off again.

Run it again after adding, removing or renaming switches in the Brilliant app.

**Backup and restore:** on the **Setup** tab, *Back up now* downloads one file (`.blb`) with the mesh keys, the plugin's
settings (the panels' tokens included), each panel's identity and the remembered volumes, locked with a passphrase you
choose (8 characters or more; scrypt and AES-256-GCM). Without the passphrase nobody can open it, you included, so
keep both safe and away from the Pi. A snapshot of what the devices held when the plugin last read them (the Details
tab) is inside for reading only; a restore never writes it back to a device. *Check a backup* on the same card opens a file
and lists what is in it without changing anything. The same can be done on the Pi, as the user Homebridge runs as (for example `sudo -u homebridge …`, or Homebridge's terminal); the passphrase is asked for, hidden:

```
node /var/lib/homebridge/node_modules/homebridge-brilliant-local/dist/backupCli.js backup ~/brilliant-local.blb
node /var/lib/homebridge/node_modules/homebridge-brilliant-local/dist/backupCli.js check ~/brilliant-local.blb
```

To **restore** onto a new or reinstalled Homebridge: install the plugin, stop Homebridge, then run `restore` with
`--settings` (without it only the keys and panel identities are put back and the plugin's settings are left alone):

```
node /var/lib/homebridge/node_modules/homebridge-brilliant-local/dist/backupCli.js restore ~/brilliant-local.blb --settings
```

Files it replaces are kept next to them as `<name>.before-restore` (`config.json` too; a later restore keeps its own as `-2`, `-3`…). With `--settings` this install's own child-bridge settings (its identity and pairing) are kept, and the backup's never replace them. The restore gives the plugin a
**new mesh address** (a random free one in the high range) instead of its old one: the switches remember the last sequence number they
heard from an address, so an old number would make them ignore the plugin. The sequence files are therefore never part
of a backup. Start Homebridge afterwards; if a panel's agent was lost with the panel, install it again from the Setup tab.

**Backups:** the keys file and the plugin's sequence file sit together in Homebridge's storage
folder (`brilliant-local/`), so a Homebridge backup includes them: keep backups private. Never
restore an **old** sequence file over a newer one: the switches ignore numbers they've already
seen, so they would ignore the plugin until it counts past them. The file:

| Field | What it is |
| --- | --- |
| `net_key`, `net_key_index` | The mesh's network key (32 hex characters) and its index |
| `app_key`, `app_key_index`, `app_bound_net_index` | The application key, its index and the network key it's bound to |
| `iv_index` | The mesh's current IV index |
| `devices` | The switches: `address`, `name` (in the Brilliant app) and `role` (`light` or `companion`). Optional: without it, list the lights in the settings. |

### The panel agent (once per panel)

A panel's own wired lights aren't on the mesh, so the plugin reaches them through a small agent
installed on the panel. It talks to the panel's internal message bus the way Brilliant's own
services do.

- **Install:** turn on Root SSH on the panel (Settings → Advanced Settings → Root SSH Login, with
  the emailed password), then on the Homebridge computer, as Homebridge's user:

  ```
  cd /var/lib/homebridge/node_modules/homebridge-brilliant-local/tools
  ./install-panel-agent.sh 192.0.2.10
  ```

  It asks for the panel's root password once, installs the agent as a service (capped at 15 %
  CPU and 64 MB), checks it answers, and prints the panel's token for the settings. Then turn
  Root SSH off again.
- **After a panel update** the service may be gone: run the same command again (the token stays
  the same). `--uninstall <address>` removes it.
- The agent also turns off the panel's Wi-Fi power saving, which drops incoming packets.

### Settings, and adding the plugin to Home

Set it up in the plugin's settings in the Homebridge UI (the Setup tab fills in most of it), or
add a platform block to config.json. Then, the first time, put the plugin on its own child bridge
and add that bridge to the Home app:

1. In the Homebridge UI, on the plugin's card, open **Bridge Settings** (the menu with the three
   dots), turn on its child bridge, and Save.
2. Restart Homebridge.
3. On the Homebridge UI's status page, the child bridge shows a QR code (or its PIN): in the Home
   app, **+ → Add Accessory**, and scan it. The lights and motion sensors appear, ready to put in
   rooms.

Later changes in the settings only need the child bridge restarted (in the Homebridge UI: **Plugins**,
the plugin's card, the three dots, **Restart**), not a new pairing.

### Removing everything

To go back to Brilliant's own HomeKit bridge, in this order:

1. For each panel, remove its agent from the Setup tab (or `--uninstall <address>`), while the plugin is still installed.
2. Remove the plugin's child bridge accessory in Home, then uninstall the plugin in the Homebridge UI.
3. Remove the radio service with
   `sudo systemctl disable --now brilliant-mesh-radio && sudo rm /etc/systemd/system/brilliant-mesh-radio.service && sudo rm -r /usr/local/lib/brilliant-mesh && sudo systemctl daemon-reload`.
4. Delete what the plugin left behind: the `brilliant-local/` folder in Homebridge's storage folder (your keys file and
   backups, the saved panel passwords `panel-passwords.json`, the message counters `sequence-*.json`, `sensor-levels.csv`
   and the panel details) and the panel tokens `~/.brilliant-local/agent-token-*` of the user Homebridge runs as.

Your Brilliant app and panels are untouched by the plugin otherwise.

```json
{
  "platform": "BrilliantLocal",
  "name": "Brilliant Local",
  "mesh": {
    "enabled": true,
    "keysFile": "/var/lib/homebridge/brilliant-local/mesh.json",
    "motionAll": true,
    "hide": [15],
    "lights": [
      { "address": 12, "name": "Hall Lamp" }
    ]
  },
  "panels": {
    "enabled": false
  }
}
```

| Setting | Default | What it does |
| --- | --- | --- |
| `name` | `Brilliant Local` | The platform's name in the Homebridge log. |
| `mesh.enabled` | `false` | Turns the switches on. |
| `mesh.keysFile` | — | Full path of the keys file. Required when the switches are on. |
| `mesh.discover` | `true` | Adds the switches the keys file lists (off: only `mesh.lights` are added, and the file's companions still can't be lights): each switch with a light becomes a dimmable light named as in the Brilliant app; companions (switches that only forward their touches to another switch) are never sent a command. |
| `mesh.motionAll` | `false` | A motion sensor for every switch in the keys file, companions included, named "<switch> Motion"; not for switches whose motion isn't set up in Brilliant (they never report it). |
| `nameSuffix` | empty | (Setup tab, step 3.) A word added after the names taken from the keys file and the panels' motion sensors ("Test": "Hallway Light Test", "Hallway Light Motion Test"). Names typed in the settings are kept as typed. The panels' own lights are not affected. |
| `mesh.mirrorCompanions` | `false` | A companion's two motion thresholds follow those of the switch with the light it forwards to (the one that owns the light). When ticked, the plugin writes these two thresholds by itself at start and every hour, without Apply: changed on the Sensors & tuning tab they are applied to the companions too, and the hourly check puts a companion right when it differs. |
| `nameSuffixOn` | `true` | (Setup tab, step 3.) Untick to add nothing while keeping the word in `nameSuffix` for later. |
| `mesh.hide` | none | Mesh addresses of switches to leave out of Home entirely (light and motion sensor). |
| `mesh.lights` | none | `address` (1–32767) and `name`: renames that switch's light, or adds a switch the keys file doesn't list as a dimmable light. |
| `mesh.motionSensors` | none | `address` and an optional `name`: adds a switch's motion sensor. Without a name it is called the light's name with "Motion" after it (the switch's name in the Brilliant app for a companion). |
| `mesh.companions` | none | Addresses to treat as companions even if the keys file says otherwise. They're never sent a command (only reads of their motion level and thresholds, and a change to the thresholds you ask for on the Sensors & tuning tab) and can't be lights. |
| `mesh.pollSeconds` | `300` | How often every light's state is read, as a safety net. `0` = never, otherwise 30 to 86400. |
| `mesh.adapter` | `builtin` | The Bluetooth adapter the radio service uses: `builtin`, `usb`, or `hci0` to `hci3` (advanced: a numbered adapter). Run the radio service command again after changing it (Setup tab, step 1). |
| `mesh.logSensorLevels` | `false` | Tuning aid: logs each motion sensor's level and thresholds to `sensor-levels.csv` (see "Tuning the motion sensors"). |
| `mesh.address` | `32513` (0x7F01) | Advanced: the plugin's own address on the mesh. Must not be used by any switch, panel or other tool. |
| `mesh.radioSocket` | `/run/brilliant-mesh/radio.sock` | Advanced: where the radio helper listens. |
| `panels.enabled` | `false` | Turns the panels on. |
| `panels.updateMeshLights` | `false` | After the plugin dims or switches a light from Home, also write the light's state into each panel's own record, so the panel screens and the Brilliant app show the change. |
| `panels.devices` | none | Each panel: `name`, `id` (optional: the name the panel first had; the Setup tab fills it in when you rename a panel, so its lights and motion sensor keep their place in Home), `host` (its address), `port` (default 38765), `token` (from the install script), `motion` (show the panel's motion sensor; default off) and `hide` (the panel's lights to leave out of Home, such as a load with nothing connected: each entry is the panel's id for the light, which the Setup tab fills in and which survives a rename on the panel, or its name as the panel gives it; compared without case). |

A name you give a tile in the Home app is kept, and a name the plugin gave earlier follows a rename. If a tile still shows an old name (in the Controller app, say), press **Use the plugin's names for everything** on the Setup tab (step 3): every tile takes the name in that table within a few seconds, replacing names you typed in the Home app. It is a one-off: there is no setting to turn off.

A panel entry looks like this:

```json
{
  "panels": {
    "enabled": true,
    "devices": [
      { "name": "Family Room Panel", "host": "192.0.2.10", "port": 38765, "token": "0000000000000000000000000000000000000000000000000000000000000000", "motion": true, "hide": ["Spare Load"] }
    ]
  }
}
```

### Dim levels

The **Sensors & tuning** tab also lists each light's **Lowest level** and **Highest level** (each 0 to 1000; the lowest must stay below the highest)
in the panels' own units (1000 = 100 %). There is one row per light, named as the plugin names it (the name in
Home), with the switches that control it listed underneath ("Switches: ..."). The range belongs to the light, so
a companion switch has no row of its own: its light's row changes it. A switch whose light the panels don't hold
under its name gets a row that says so. The plugin checks
the numbers, reads them back and puts the old ones back if they didn't take; a value outside the range is
refused without writing anything.

### Sensors & tuning tab: the motion thresholds and the status light

The plugin's settings page has a **Sensors & tuning** tab listing each switch that sends motion (companions
too, not the ones you hide) with its **No motion below** and **Motion above** thresholds, 0 to 255 (the
same two as in the Brilliant app's "Motion Sensitivity" screen, which shows 0 to 100; some switches read higher than that, so a higher "Motion above" makes a sensor less sensitive), and its **Status light
brightness**, 0 to 100 (the app's "LED Preferences"). Type new values and press **Apply**: the plugin writes them to
the switch and reads them back to be sure they took (and puts the old ones back if they didn't), then copies them to the
panels' own copy of the switch's settings (when **Keep the panels in step with the switches** is on). There is no Undo
button: write the old values down first, and to go back type them and press **Apply** again. The line under each switch shows
what the panels hold; if it differs from the switch, **Copy the switch's values** writes the switch's values to the panels.
**Read from the switches and panels** reads everything again. The plugin
reads the switches a short while after it starts and then about once an hour (so changes made in the Brilliant app show up), so the plugin and the Bluetooth radio service have to be
running. Only these settings are ever written; the one for no motion must be below the one for motion. The page and the
plugin pass requests through small files in the plugin's folder in Homebridge's storage
(`sensor-limits.json` and `limits-request.json` for the thresholds, `device-tuning.json` and
`tuning-request.json` for the rest); a request the plugin doesn't pick up within a
minute is dropped, never done later.

### Sensors & tuning tab: the panels' own settings

A panel's own **motion thresholds** (the app's "Motion Sensitivity" screen, 0 to 100, no motion below must stay under motion above) are a row of the switches' table above, one row per panel, written to the panel itself.

Below the dim levels, the **Sensors & tuning** tab has a card, **The panels' own settings**, with a short list of settings of each panel itself that
can be changed from the page (the **Details** tab only reads and changes nothing): **screen brightness** (1 to 15, "Display
Settings"), **media volume** and **alert volume** (0 to 100, "Audio Settings"). Type a
value and press **Apply**: the panel's agent writes it, reads it back, and puts the old value back if it didn't
take. The agent changes nothing else on the panel (reboot, reset, Wi-Fi, updates and the wiring settings of
the lights are refused in the agent itself, not just left out of the page). The panel has to run the current
agent (install it again on the Setup tab). The page and the plugin pass the request through
`panel-self-request.json` and `panel-self.json` in the plugin's folder; a request the plugin doesn't
pick up within a minute is dropped.

**Motion level reporting** (a row with a *Turn on* / *Turn off* button): off is Brilliant's default, and the Brilliant app
doesn't show it. The panel turns it off again by itself **5 minutes** after it was turned on (a fixed timer in Brilliant's
faceplate code, `_on_disable_pir_motion_score_timeout`, measured at 300 s on a panel); Brilliant uses it briefly, for the
panel's own Motion Sensitivity screen and to confirm a motion (`confirm_motion_score_at_least`). While **Log the motion
sensors' levels** is on, the plugin keeps it on (see "Tuning the motion sensors"). When it's on, the panel also reports its motion sensor's **level**, on the same scale as its two
thresholds (in a test, 0 at rest and up to about 90 walking past, with "motion" once it passed 60 and "no motion" once it
fell to about 20). The plugin then shows it live as **Motion level** on the Details tab, and writes it to the level log
when **Log the motion sensors' levels** is on (see "Tuning the motion sensors"). It's meant for tuning: turn it on, set the
thresholds from what you see, and turn it off again. The panel needs the agent of this version (install it again on the
Setup tab); an older one refuses the setting and says so.

**Mute on / Mute off** (one button per panel, above the table): mute is simply volume 0, which the panel and the app
both show. It covers the panel's own speaker only, not Sonos or other speakers. *Mute on* sets media and alert volume
to 0 and the plugin remembers what they were in `panel-volumes.json` (private, in its storage folder, so it works from
any browser and after a restart); *Mute off* puts them back. If setting the second volume fails, the first is put
back; if that fails too, the button reads *Mute off* so you can finish. The media and alert volume rows also have their own *Mute* / *Unmute* button, each remembering its own volume, for when you want only one of them silent.

While the Details tab is open the page reads the panels again every few seconds, so what you change in the Brilliant app shows up there; the switches are read over Bluetooth only when you press **Read again** and about once an hour. Each switch's **Level now** and **Motion now** say how long ago they were read, and a value that didn't answer the latest read says so.

**Firmware** (Details tab, read only): each panel's software release and since when it runs it, its faceplate's and light modules' firmware, the result of a part's last update when the panel reports one (worked, failed, rolled back), and the panel's default target for a part when it differs from what the part runs. That target is only the panel's default: a panel reports one even for a part its software doesn't update (a faceplate on some panel hardware), so it isn't called an update waiting. Below the switches, **Switch firmware** lists each switch's firmware as the panels record it (version, build date, last update), with a note for any switch that differs from the rest. When a panel's software changes (Brilliant updates the panels by itself), the log says so once, with what to do if its agent stops answering. The plugin never starts, stops or blocks an update.

Changes made here are the panel's own, so they don't touch the switches. The list of everything the
panel itself stores (read only, with which settings it lets be changed) is on the same tab. `tools/panel-all-settings.py`
prints everything the panel's message bus shows, read only, for diagnosing: run it on the panel's own Python
over SSH (`ssh root@<panel> /data/switch-embedded/env/bin/python3 - < panel-all-settings.py`).

### Tuning the motion sensors

Each switch's motion sensor reports **motion** when its level rises above its **threshold for
motion** (the higher of its two thresholds, set in the Brilliant app's "Motion Sensitivity" screen,
which also shows the level live) and **no motion** when it falls below its **threshold for no
motion**; in between it keeps what it reported last. A higher threshold for motion makes a sensor
less sensitive; a false trigger needs the level to rise above it. To set them from real readings
instead of guessing, turn on **Log the motion sensors' levels** (Advanced) and restart the child
bridge. The plugin then writes
`sensor-levels.csv` in its folder in Homebridge's storage (`brilliant-local`; on the Homebridge
image, `/var/lib/homebridge/brilliant-local/`), for every switch that sends motion (companions too;
they're only ever asked these reads, never a command):

- every motion and motion-cleared message and every on/off change a switch announces;
- the switch's motion level, read about once a second from a motion message until a few seconds
  after it clears, and once every 5 minutes at rest;
- its two thresholds, read at the start of each motion and hourly, noted when they change.

A panel's own motion sensor is in the same file, with `panel` as its address and named "*panel name* Motion": its
motion and motion-cleared, and, while the panel's **Motion level reporting** is on (Sensors & tuning tab), every level
the panel pushes (why `pushed`; it changes in steps every few seconds while someone moves), a row when its level stops
(why `stopped`) and one when the plugin connects to it (why `connected`, from then on its motion is in the log).

While the log is on, **Keep the panels' motion level reporting on while logging** (Advanced, on by default) keeps each
panel's reporting on, so its level is there all day: the panel turns it off after 5 minutes and the plugin turns it on
again (every 4 minutes, before the panel's 5 are up, since the panel restarts its timer when it's set on again —
measured; a panel that didn't would be turned on again as soon as it goes off, a gap of a few seconds). That's one write
to the panel every 4 minutes, through the agent's one allowed write for it. It
never turns reporting off: when the log is turned off or the plugin stops, the panel's own timer turns it off within 5
minutes. Turning it off on the Sensors & tuning tab pauses this for that panel until you turn it on there again (or the
plugin restarts). Nothing is asked of the
panel for these rows, and its thresholds on them are the ones last read for the Details tab. The log is written only
when the switches' Bluetooth mesh is set up, since it's the switches' log.

Every row carries the thresholds in force, so a level is read against the right limits. The
readings are plain reads (nothing on a switch is changed), they wait while a command from Home is
being answered, and the file is capped at 5 MB (the full one is kept as `sensor-levels.csv.1`, so up to twice that on disk). Panels with their motion level kept on add a row each time their level changes, so with several panels the file covers fewer days: run the report before it rolls over if you need a longer stretch. While a sensor reports motion it is sent about one read a second, which is the only extra radio traffic.
Because it shows when people move around the house, it's private to Homebridge's user and never
part of the settings page's report.

To read it, on the Homebridge computer:

```
python3 /var/lib/homebridge/node_modules/homebridge-brilliant-local/tools/brilliant-calibrate.py report
```

(`--last 6` for the last six hours, `--switch Hallway` for one switch, `--events 20` to list more events.) It prints, per switch, its
thresholds (a line each time they changed), its resting level (and how far below the threshold for motion the highest reading
came), and its motion events: how long each lasted and the highest level read, with the ones
never read above the threshold for motion marked (a level can rise above it and fall again between
two readings a second apart). The level is the switch's property `0x0b`, taken to be its motion level (its values move
as someone walks past).

A panel sends its level only when it changes, so for a panel the report weighs each level by how long it held: the
share of time at 0 and above its threshold for no motion, and its typical and highest level at rest. It also lists its
**near misses** (each time the level rose above the threshold for no motion at rest without reporting motion, with how
high it went; marked `!` when it went past the threshold for motion too, the clearest sign of a motion it didn't
report), and the level at the moment it reported motion and at the moment it cleared (which shows the panel
switching at its own thresholds). A level the panel sends in the few seconds before it reports motion counts as that
motion's rise, not as a near miss, and time with nothing at all in the log (the plugin restarting, or off) is not
counted as rest.

**Sensors in one place.** Sensors that sit together should see the same person within seconds, so they check each
other. Name each group once with `--group` (names, or a part of a name that only one sensor has, separated by commas;
a panel can be in a group too):

```
brilliant-calibrate.py report \
  --group "Stairs Top Left,Stairs Top Right" \
  --group "Stairs Bottom,Hall Light,Corridor,Kitchen Panel"
```

For each group it counts the moments with motion and how many of the sensors saw each. Events of the group that
overlap in time, or come within `--within` seconds of each other (10 by default), are one moment, so a sensor still in
motion from earlier has seen a later start, and the other way round. Per sensor, **alone** is an event no other sensor of the group saw: most likely a false trigger, a reason to
raise its threshold for motion. With three or more sensors, **missed** counts the moments two or more of the others saw
and it did not: a reason to lower it (only counted from when that sensor was in the log, so a panel logged from this
afternoon isn't charged with this morning). With only two sensors an event on one alone can be either, so look at both.
**A motion input in a group** (a Ring sensor passed on to a rule, see [motion inputs](docs/motion-rules.md#motion-inputs-any-other-homekit-sensor)): with the level log on, each motion of a motion input is logged as it arrives (from Home or over the socket), and its end too if its sender passes that on (only over the socket: a switch in Home says only "motion"). It has no level, but it is a sensor of a different kind, so in a group it shows which events the switches saw that it saw too, which ones it saw alone, and the ones a switch missed. Its motion arrives later than the switches' (Ring's goes through Ring's servers), so it is matched with a wider slack, `--input-within` (15 seconds by default; Ring's measured 0 to 5 s behind the switches), only in front of its events, and the group says how long after the nearest switch it typically came.

**Walk tests.** To see what each sensor did while you walked a path, list the log between two times, one line per motion and end:

```
brilliant-calibrate.py timeline --from 20:34 --to 20:37
```

Times are the log's own (local) time on the newest day in it (`--date YYYY-MM-DD` for another day). `--switch Stair` keeps only sensors with that in their name, `--levels` adds the levels read during motion (how strongly each saw you), `--rest` the readings every 5 minutes at rest, and `--repeats` the repeats a switch sends of its motion and its end every few seconds. Note the time you start each part of the walk (a phone stopwatch with laps is enough), then match the lines to it.

Nothing is filtered when the log is written: it keeps everything, and the groups are only applied in the report, so the
same log can be read with other groups. Turn the setting off when you're done.

## Motion rules

Settings: `motionRules.enabled` (off by default), `motionRules.latitude` / `longitude` (optional, for sunset and sunrise), `motionRules.inputs` (names of switches another sensor can turn on) and `motionRules.rules`, one rule per light, all edited on the Rules tab (the Settings tab doesn't repeat them).

Switch a light on when a motion sensor sees someone, and off after a quiet time, all inside the
plugin. In the settings, turn on **Motion rules** and add a rule per light: its
sensors, when (always, sunset to sunrise, sunrise to sunset, or between two times), brightness, and the quiet time.
Nothing happens until you do, and a light someone switched on by hand at another brightness is left alone. Optionally a light that is on when the time line changes moves to the new brightness gradually (a rule's *More options*). Turn Brilliant's
own motion lighting off for those lights first. Start with one light. Rules you save take effect
within a few seconds, without restarting the plugin (other settings still need a restart). What the rules promise, how
sunset and sunrise are worked out, and what they can't do are in [docs/motion-rules.md](https://github.com/zmanuel1234/homebridge-brilliant-local/blob/main/docs/motion-rules.md).

## How it works

**Switches.**

- The panels keep working as before. The plugin is one more controller on the same mesh, at its
  own address, so the switches answer it like they answer a panel.
- Commands are sent until the switch confirms, up to 4 times. If a switch never answers, that
  light shows **No Response** for that command; nothing else is affected.
- State comes from everything the switches say on the mesh, including their answers to the
  panels; every light is also read when the radio helper connects and every `pollSeconds`.
- Motion is each switch's own broadcast; it ends about 11 seconds after motion stops. A switch
  only broadcasts it when, in the Brilliant app, its motion controls a light; "Read my switches"
  notes which switches do.
- Brightness: Home's 1–100 % is Brilliant's level 10–1000. Setting 0 % turns the light off.
- The plugin's sequence number is kept in Homebridge's storage folder
  (`brilliant-local/sequence-<address>.json`). Don't delete it, or the switches ignore the plugin
  until it catches up. If you must, change `mesh.address` instead.
- Limits: one network key and one application key, as Brilliant homes use; the IV index is read
  from the keys file. If Brilliant ever updates it (not seen so far), the switches stop answering:
  update `iv_index` in the keys file and restart.

**Panels.**

- The agent reads the panel's state on every change the panel announces, and every 2 seconds.
  The plugin keeps one connection per panel and reconnects on its own.
- The agent looks after itself: if three light changes in a row turn up in its regular reads
  with no announcement from the panel at all, it subscribes again, and after three more it
  restarts (systemd starts it again); if reading the panel fails for 2 minutes, it restarts. A
  quiet house is never a reason to restart.
- The plugin and each agent share a random token, made by the install script. It never crosses
  the network: each connection starts with a challenge-response in both directions, and every
  message is signed and numbered, so nothing can be forged, replayed or injected.
- Mesh messages from the switches are checked as the mesh specification asks: one that isn't
  newer than the last from its switch (a recording played back) is ignored, and the log says so.
  The plugin keeps that count in memory, so just after Homebridge restarts, the first old
  message from each switch would still be taken.
- Only the Homebridge computer may connect to an agent: the install records the address the
  panel sees the install's login from, and the agent refuses every other address (and more than
  two unfinished logins at once from one address). If Homebridge moves to another address, install
  the agent again: a DHCP reservation for the Homebridge computer in your router keeps its
  address fixed. The install logs in directly over IPv4 (not through an SSH jump host). The agent runs sandboxed on the panel: no kernel, module or network-admin
  capabilities, and the panel's system folders are read-only to it.

- A panel's lights are tied to the panel's **name in the settings**: renaming it there makes new
  accessories (set up rooms and automations again). A light the panel stops reporting shows
  **No Response** rather than disappearing; taking the panel out of the settings removes its
  lights.
- The default port, 38765, is one the panels' firewall already lets through, so nothing on the
  panel's firewall changes.

**Both.** The panels also publish these lights to Apple Home. Hide one of the two copies in the
Home app so each light appears once.

## Troubleshooting

| What you see | Check |
| --- | --- |
| **Find panels** finds nothing | The panel and the Homebridge computer must be on the same network; add the panel by its address instead |
| The panel setup says it can't log in | Root SSH is on for that panel (Brilliant app: Settings → Advanced Settings → Root SSH Login) and the root password is the one Brilliant emailed or you set there |
| "The panel's identity changed" | Normal after a panel software update: click again to go on |
| The radio badge stays red after the command | The command's output says why. It needs `sudo`; if the Homebridge UI's Terminal asks for a password it doesn't have, run the command over SSH as a user with sudo |
| The Setup tab finished but there are no lights in Home | Put the plugin on its own child bridge, restart Homebridge and add that bridge in Home (below) |
| Rules don't switch a light | Is the rule in **Test mode**? Is Brilliant's own motion lighting still on for that light? Is a light you switched on by hand being left alone, as intended? |
| The Rules tab says "No record from any panel" for a switch | The switch was renamed in the Brilliant app: read the panels again on the Setup tab so the plugin learns the new name |
| Every switch is **No Response** | `systemctl status brilliant-mesh-radio`; the Homebridge log says "radio helper unavailable" with the reason |
| "the keys file … doesn't exist" or "can't read" | `mesh.keysFile` is the full path, readable by Homebridge's user |
| One light: "switch N didn't answer" | Range: the computer must hear at least one switch; other switches relay |
| Switches work but never update from the wall | The helper hears nothing: `journalctl -u brilliant-mesh-radio`; another program may be using the adapter |
| A panel's lights are **No Response** | The log says why: "nothing is listening" (agent not installed or not running: install it again), "refused the token" (the token in the settings), or a timeout (the panel's address, or a port the panel's firewall blocks: keep a port above 32767, like the default 38765) |
| A motion sensor never triggers | In Brilliant, a switch only reports motion when its motion controls a light: in the Brilliant app, set that switch's motion to turn on a light, then set up a panel again with "Read my switches" ticked |
| Slow lights, sensors that don't trigger | Turn on debug for the plugin's child bridge. "Mesh timing" lines show each try of each command (waiting, on air, the switch's reply or none); "Mesh heard" lines show every message from the switches with its signal strength (above about -80 dBm is good); "Home asked" and the lines after it show the whole delay; "Told Home" lines show when Home heard about a change |
| Which Bluetooth address is which switch | Run `node /var/lib/homebridge/node_modules/homebridge-brilliant-local/dist/meshAddressMapCli.js --minutes 5 --save` on the Homebridge computer while you switch each light on and off from the wall. It only listens (no keys are shown), names each address after the switch whose own messages it sends, and keeps the sure names in a private file next to the keys file (`address-names.json`, never part of the plugin). Needs the radio service re-installed once after updating, so the helper reports addresses. To read an ESP32 survey stick's report with names: `node /var/lib/homebridge/node_modules/homebridge-brilliant-local/dist/meshSurveyNamesCli.js`, paste its `mesh` log lines, press Enter and Ctrl-D |

## Updates and compatibility

- **Betas** (versions like `0.5.0-beta.1`) are on npm's `beta` tag: in the Homebridge UI, the
  plugin's menu → **Install Alternate Version**.
- Until 1.0, names and settings may still change; each change is in the [CHANGELOG](https://github.com/zmanuel1234/homebridge-brilliant-local/blob/main/CHANGELOG.md).
- **Homebridge and Node.js.** Works with Homebridge 2 (2.0.0 or later), on Node.js 22, 24 or 26.
  Every change is tested on Node.js 22, 24 and 26, and the radio helper and panel agent on
  Python 3.9 (as on the Raspberry Pi) and a current Python.

## Privacy

- The plugin talks to nobody but your own switches (over Bluetooth) and panels (on your network):
  no cloud, no analytics, no update checks of its own.
- The mesh keys stay in your keys file and the panel tokens in your Homebridge settings (and, on
  the Homebridge computer, in `brilliant-local` under Homebridge's storage folder); neither is ever logged or sent anywhere.
- Panels are identified to the plugin by an anonymous hash, not their Brilliant device ID.
- The optional sensor level log (off by default) is a file on your own computer; it shows when
  people move around the house, so it's readable by Homebridge's user only.

## Development

The plugin and its tests are written in TypeScript (`src/`, `test/`); the radio helper
(`helper/`) and the panel agent (`agent/`) in Python, standard library only. It's packaged as
compiled JavaScript (`dist/`), which npm builds on `npm ci` and `npm pack`.

```
npm ci          # installs and builds
npm test        # all tests, the Python ones included
npm run check   # type checking
npm run lint    # oxlint
npm run build   # build only
npm run verify  # everything CI checks, including the settings schema and README examples
npm run watch   # rebuilds and restarts a local Homebridge (test/hbConfig) on every change
```

**Ranges.** The allowed range of every setting the plugin writes (motion thresholds, status light, dim
levels, panel screen brightness and volumes, …) is one table, `src/ranges.ts`. The plugin's checks use it,
and the settings page gets a generated copy (`src/homebridge-ui/public/ranges.js`): after changing the
table run `npm run gen:ranges`. The panel agent keeps its own table, as a second check on the panel; a
test fails if it differs, so a new setting is: add it to `src/ranges.ts`, run `npm run gen:ranges`, add it
to the agent's table.

The mesh layer's tests are held to `test/vectors/mesh-vectors.json`, generated by
`test/vectors/reference.py`: the Python code that controlled the real switches, turned into
functions, with the Bluetooth specification's sample keys. The radio helper and panel agent have
simulated hardware (`--fake-controller`, `--fake-bus`), so the tests run them for real.

### Releases

Releases are automatic. A pull request that changes the package must bump the version in
`package.json` and add that version's section to `CHANGELOG.md` (`## 1.2.3 - date`, an optional
one-line summary, then bullets); the `version` check in CI fails the pull request otherwise
(`.github/scripts/check-version-bump.sh`; changes only to tests, docs, markdown or `.github` need
no bump). When the pull request is merged to `main`, `.github/workflows/auto-release.yml` creates the
release for that version (tag `v` + the version, on the merged commit; a stable version a normal
release, a `-beta.N` version a pre-release) and starts `publish.yml` for it. **Run workflow** on it does
the same for the version on `main` now. Any other version name (a `-rc`) is released by hand on GitHub.
Nothing is released when the version already has a release.

`.github/workflows/publish.yml` (shared with the other plugins) runs `npm run release:check`,
adds the package and its `SHA256SUMS` to the release, and publishes that package to npm with npm's
trusted publishing: a pre-release to npm's `beta` tag (and also to `latest` while the package has no
stable version), a stable version to `latest` (and then removes an older `beta`). **Run workflow** with a release's tag publishes a release that already
exists. Last, it checks that npm, the git tag and the GitHub release agree on the version (same
package, right dist-tag, release not a draft, pre-release box right) and fails the run, naming what
differs, if not (`.github/scripts/verify-published.sh`).

## Credits

- [brilliant-mqtt](https://github.com/joyfulhouse/brilliant-mqtt) (MIT) worked out and documented
  how to talk to a Brilliant panel's message bus; the panel agent follows its connection recipe
  and lessons (fresh client names, never cancelling a bus write, watching for a silent stream).
- The [Bluetooth Mesh Profile specification](https://www.bluetooth.com/specifications/specs/mesh-profile-1-0-1/)
  and its sample data, for the mesh layer and its tests.

## Brilliant's terms, and trademarks

This is an independent, unofficial project, not made, approved or supported by Brilliant. Brilliant's own terms of
use may restrict how its products are accessed. The plugin itself installs nothing on a panel: the panel agent
(which needs Root SSH, turned on by you on the panel) and the radio service are optional steps you start yourself,
and using them is at your own risk. Apple, HomeKit and the Home app are trademarks of Apple Inc.; Raspberry Pi is a
trademark of Raspberry Pi Ltd; Bluetooth is a trademark of the Bluetooth SIG; Brilliant is a trademark of its owner.
They are named only to say what this works with.

## License

Apache-2.0. Copyright 2026 Manuel Zamfir.
