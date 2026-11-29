# Brilliant Local

A Homebridge plugin for local control of Brilliant smart switches and panels, with no Brilliant
cloud in the path.

> **Unofficial.** Not made, supported or endorsed by Brilliant NextGen, Inc. "Brilliant" is
> their trademark, used here only to say what the plugin works with. Read
> [Before you use it](#before-you-use-it) first.

**Status:** the mesh switches work: dimmable lights and motion sensors in Home, with no panel or
cloud in the path. The panels' own wired lights work through an agent on each panel
(experimental).

## What it controls

A Brilliant home has two kinds of hardware, and the plugin has a settings section for each. Both
are off until you turn them on, and each works without the other.

| Section | Hardware | How | Status |
| --- | --- | --- | --- |
| `mesh` | The Brilliant switches: dimmable lights, and the motion sensor in every switch | Bluetooth mesh, straight from this computer's Bluetooth radio | Works |
| `panels` | Each panel's own wired lights (switch and dim), and optionally its motion sensor | A small agent installed on each panel | Experimental |

The switches that only forward their touches to another switch (always-on "companions") don't
drive a light; list them under motion sensors only.

## Before you use it

- **The mesh keys are secrets.** Anyone with them can control every switch. Keep the keys file
  readable only by the user Homebridge runs as, and never put it, or its values, in an issue, a
  log or a repository. The plugin never logs them.
- **Getting the keys needs Root SSH on a panel** (Settings → Advanced Settings → Root SSH Login
  on the panel). Brilliant permanently marks a panel once Root SSH has been turned on, which may
  affect support or warranty. Turn it off again when you're done.
- **Some switch settings can damage hardware.** Wrong load-type or dimming settings can damage
  LED drivers or the dimmer. The plugin only ever sends on/off, brightness and motion-threshold
  commands; it never writes load type, dimming limits, reboot, firmware-update or other risky
  properties.
- **The panels' agent changes the panel's software.** A panel update can remove it, and Brilliant
  may not support a panel running it. That part stays experimental.

## Requirements

- Homebridge 2 (2.0.0 or later), on Node.js 22, 24 or 26.
- For the mesh switches: Linux with Python 3.9 or later and a Bluetooth 4.2 or later radio (a
  Raspberry Pi 4's built-in one works), within range of at least one switch. Nothing else on the
  computer should be using Bluetooth advertising.
- For the panels: the agent installed on each panel (comes with a later version).

## Installation

This repository is private for now, so the plugin isn't on npm and the Homebridge UI can't
install or update it. Each GitHub release has the package attached, and
[`scripts/update-pi.sh`](scripts/update-pi.sh) installs it.

One-time setup on the Homebridge computer, as the user Homebridge runs as:

1. Install the GitHub CLI (`gh`).
2. On GitHub, create a fine-grained personal access token with access to this repository only
   and **Contents: Read-only**, then run `gh auth login` and paste it.
3. Copy `scripts/update-pi.sh` to the computer and make it executable.

Then, to install or update:

```
./update-pi.sh                 # the newest stable release
./update-pi.sh v0.2.0-beta.1   # a given release: a pre-release, or an older one to roll back
```

It checks the package against the release's `SHA256SUMS`, installs it into Homebridge's folder
(`/var/lib/homebridge`, or `HB_DIR`), and keeps the package in its `packages/` folder so later
npm installs there keep working. Restart the plugin's child bridge afterwards. If the update
changed the radio helper, the script says so: then also run
`sudo systemctl restart brilliant-mesh-radio`.

### The radio helper (once)

The plugin talks to the switches through a small service, `brilliant-mesh-radio`, that owns the
Bluetooth adapter. It comes with the plugin; install its service once, after the plugin:

```
sudo cp /var/lib/homebridge/node_modules/homebridge-brilliant-local/helper/brilliant-mesh-radio.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now brilliant-mesh-radio
systemctl status brilliant-mesh-radio      # "active (running)"
```

It runs as `pi` (Homebridge's user on the Homebridge Raspberry Pi image); if Homebridge runs as
another user, change `User=` and `Group=` in the copied file. It gets only the two Bluetooth
permissions it needs, never sees the mesh keys, and systemd restarts it if it stops. Its log:
`journalctl -u brilliant-mesh-radio`.

### The panel agent (experimental, once per panel)

A panel's own wired lights aren't on the mesh, so the plugin reaches them through a small agent
installed on the panel. It talks to the panel's internal message bus the way Brilliant's own
services do, and may only switch and dim that panel's own lights: every other setting is refused.

- **Security:** the plugin and each agent share a random token, made by the install script. It
  never crosses the network: each connection starts with a challenge-response in both directions,
  and every message is signed and numbered, so nothing can be forged, replayed or injected.
- **Install:** turn on Root SSH on the panel (Settings → Advanced Settings → Root SSH Login, with
  the emailed password), then on the Homebridge computer, as Homebridge's user:

  ```
  ./install-panel-agent.sh 192.0.2.10
  ```

  (get the script like `update-pi.sh`, from `scripts/`). It asks for the panel's root password
  once, installs the agent as a service (capped at 15 % CPU and 64 MB), checks it answers, and
  prints the panel's token for the settings. Then turn Root SSH off again.
- **After a panel update** the service may be gone: run the same command again (the token stays
  the same). `--uninstall <address>` removes it.
- The agent also turns off the panel's Wi-Fi power saving (it drops incoming packets).
- Each panel needs a fixed address (a DHCP reservation).

## Configuration

Set it up in the plugin's settings in the Homebridge UI, or add a platform block to config.json.
Run the plugin on its own child bridge.

```json
{
  "platform": "BrilliantLocal",
  "name": "Brilliant Local",
  "mesh": {
    "enabled": true,
    "keysFile": "/home/pi/brilliant-mesh/mesh.json",
    "lights": [
      { "address": 12, "name": "Hallway" },
      { "address": 15, "name": "Stairs" }
    ],
    "motionSensors": [
      { "address": 12, "name": "Hallway Motion" },
      { "address": 16, "name": "Stairs Upstairs Motion" }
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
| `mesh.enabled` | `false` | Turns the mesh switches on. |
| `mesh.keysFile` | — | Full path of the keys file (below). Required when the mesh is on. |
| `mesh.lights` | none | Switches that drive a light: mesh `address` (1–32767) and `name`. Each becomes a dimmable light. |
| `mesh.motionSensors` | none | Switches whose motion sensor should appear in Home: `address` and `name`. |
| `mesh.pollSeconds` | `300` | How often every light's state is read. Changes at the wall, on a panel or in Brilliant's app are normally heard at once; this is a safety net. `0` = never. |
| `mesh.address` | `32513` (0x7F01) | Advanced: the plugin's own address on the mesh. Must not be used by any switch, panel or other tool. |
| `mesh.radioSocket` | `/run/brilliant-mesh/radio.sock` | Advanced: where the radio helper listens. |
| `panels.enabled` | `false` | Turns the panels on (experimental). |
| `panels.devices` | none | Each panel: `name`, `host` (its address), `port` (default 8765), `token` (from the install script) and `motion` (show the panel's motion sensor; default off). Its lights appear with the names the panel gives them; always-on circuits are left out. |

A panel entry looks like this:

```json
{
  "panels": {
    "enabled": true,
    "devices": [
      { "name": "Living Room Panel", "host": "192.0.2.10", "port": 8765, "token": "0000000000000000000000000000000000000000000000000000000000000000", "motion": true }
    ]
  }
}
```

### The keys file

A small JSON file kept outside the plugin, so updates never touch it:

| Field | What it is |
| --- | --- |
| `net_key`, `net_key_index` | The mesh's network key (32 hex characters) and its index |
| `app_key`, `app_key_index`, `app_bound_net_index` | The application key, its index and the network key it's bound to |
| `iv_index` | The mesh's current IV index |

The values come from your own panel's saved state, with Root SSH. This repository doesn't include
a tool for that.

## How it works

- The panels keep working as before. The plugin is one more controller on the same mesh, at its own
  address, so the switches answer it like they answer a panel.
- Commands (on/off, brightness) are sent until the switch confirms, up to 4 times. If a switch never
  answers, that light shows **No Response** for that command; nothing else is affected.
- State comes from everything the switches say on the mesh, including their answers to the panels.
  So a change at the wall, on a panel or in Brilliant's app shows in Home as soon as it's heard.
- Motion is each switch's own broadcast; it ends about 11 seconds after motion stops.
- Brightness: Home's 1–100 % is Brilliant's level 10–1000. Setting 0 % turns the light off.
- The panels also publish these lights to Apple Home. Hide one of the two copies (in the Home
  app, put it in a room you don't use, or remove it there) so each light appears once.
- The plugin's sequence number is kept in Homebridge's storage folder
  (`brilliant-local/sequence-<address>.json`). Don't delete it, or the switches ignore the plugin
  until it catches up. If you must, change `mesh.address` instead.

### Limits

- One network key and one application key, as Brilliant homes use; the IV index is read from the
  keys file. If Brilliant ever updates it (not seen so far), the switches stop answering: update
  `iv_index` in the keys file and restart.
- The plugin only ever sends on/off, brightness and reads. It never changes a switch's settings.

## Troubleshooting

| What you see | Check |
| --- | --- |
| Every light is **No Response** | `systemctl status brilliant-mesh-radio`; the Homebridge log says "radio helper unavailable" with the reason |
| "the keys file … doesn't exist" or "can't read" | `mesh.keysFile` is the full path, readable by Homebridge's user |
| One light: "switch N didn't answer" | Range: the computer must hear at least one switch; other switches relay |
| Lights work but never update from the wall | The helper hears nothing: `journalctl -u brilliant-mesh-radio`; another program may be using the adapter |
| Debug detail | Homebridge debug mode logs every mesh message the plugin reads |

## Development

The plugin and its tests are written in TypeScript (`src/`, `test/`). It's packaged as compiled
JavaScript (`dist/`), which npm builds on `npm ci` and `npm pack`.

```
npm ci          # installs and builds
npm test        # runs the tests against the TypeScript sources
npm run check   # type checking
npm run lint    # oxlint
npm run build   # build only
npm run verify  # everything CI checks, including the settings schema and README examples
npm run watch   # rebuilds and restarts a local Homebridge (test/hbConfig) on every change
```

### Releases

The same steps as the author's other plugins: merge the version pull request, then create a GitHub
release with tag `v` + the version in `package.json`, on `main`, with **Set as a pre-release**
ticked exactly for a version with a `-`. Notes can be left empty; the workflow fills them from
`CHANGELOG.md` (`## 1.2.3 - date`, an optional one-line summary, then bullets).

`.github/workflows/publish.yml` (shared with the other plugins) checks the release and attaches
the package and its `SHA256SUMS`. While the repository is private, its npm job is skipped and
`package.json` has `"private": true`, so nothing can reach npm. `dependency-review.yml` is
skipped too, because GitHub only offers it on public repositories (or with Advanced Security).

### Going public

1. Remove `"private": true` from `package.json`.
2. Make the repository public, then set up its rulesets and security settings like the other
   plugins (the template's README lists them).
3. Publish the first version to npm once from a computer, set up npm's trusted publisher for
   `publish.yml`, and from then on releases publish themselves.

## License

Apache-2.0.
