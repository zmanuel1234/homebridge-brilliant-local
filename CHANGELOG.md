# Changelog

## 0.1.0 - unreleased

The skeleton: settings and release tooling, no hardware control yet.

- One platform, `BrilliantLocal`, with two independent settings sections: `mesh` (the Brilliant switches over Bluetooth mesh) and `panels` (each panel's wired loads through an agent, experimental). Both are off by default.
- Settings are checked on start; every problem is logged and the setting it concerns is left out. Panel tokens are never logged.
- Private-repository releases: the GitHub release carries the package and its checksum, and `scripts/update-pi.sh` installs it on the Homebridge computer. Nothing is published to npm.
