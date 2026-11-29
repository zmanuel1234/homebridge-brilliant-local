# Brilliant Local

A Homebridge plugin for local control of Brilliant smart switches and panels, with no Brilliant
cloud in the path.

> **Unofficial.** Not made, supported or endorsed by Brilliant NextGen, Inc. "Brilliant" is
> their trademark, used here only to say what the plugin works with. Read
> [Before you use it](#before-you-use-it) first.

**Status: 0.1.0 is the skeleton.** It reads and checks its settings and reports what it would
control. It doesn't control any hardware yet; the mesh switches come next, then the panels.

## What it controls

A Brilliant home has two kinds of hardware, and the plugin has a settings section for each. Both
are off until you turn them on, and each works without the other.

| Section | Hardware | How | Status |
| --- | --- | --- | --- |
| `mesh` | The Brilliant switches: dimmable lights, and the motion sensor in every switch | Bluetooth mesh, straight from this computer's Bluetooth radio | Next version |
| `panels` | Each panel's own wired loads | A small agent installed on each panel | Experimental, later |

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
- For the mesh switches: Linux with a Bluetooth 4.2 or later radio that Homebridge's computer can
  use (a Raspberry Pi 4's built-in one works), within range of at least one switch.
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
npm installs there keep working. Restart the plugin's child bridge afterwards.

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
| `panels.enabled` | `false` | Turns the panels on (experimental). |
| `panels.devices` | none | Each panel: `name`, `host` (its address), `port` (default 8765) and `token` (the agent's secret). |

A panel entry looks like this:

```json
{
  "panels": {
    "enabled": true,
    "devices": [
      { "name": "Living Room Panel", "host": "192.0.2.10", "port": 8765, "token": "the agent's secret" }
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
