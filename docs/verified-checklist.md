# Homebridge Verified checklist

The [Verified requirements](https://github.com/homebridge/plugins/wiki/Verified-Plugins), checked
against this plugin. Last checked 8 December 2026 (requirements dated 2026-11-01). Installs and upgrades were also tried on Homebridge 1.11, 2.0 and 2.5.

| Requirement | Status |
|---|---|
| Dynamic platform plugin | Yes: `BrilliantLocal`, a dynamic platform |
| Not the same as (or less than) an existing verified plugin | Yes: checked 8 December 2026: no other Homebridge plugin for Brilliant is on npm, and none is in the verified list (`verified-plugins.json`) |
| Published on npm, source and issues on GitHub | Yes: on npm since 0.2.0-beta.13; `publish.yml` publishes each release from GitHub Actions (npm trusted publishing) |
| A GitHub release with notes for each version | Yes: each release has its notes from `CHANGELOG.md` |
| Runs on Node.js 22, 24 and 26 | Yes: tested on each in CI |
| Installs, and doesn't start unless configured | Yes: with no settings both parts stay off and nothing is added (`test/platform.test.ts`) |
| No post-install scripts that change the system | Yes: no `install`/`postinstall` scripts in the plugin; its `prepare` script only builds from a source checkout and doesn't run when installed from npm. Its `ssh2` dependency tries to build an optional native crypto module inside `node_modules` while installing (it changes nothing outside it, and works without it): on a computer without build tools this shows build messages in the install log |
| No TTY or non-standard Homebridge start-up, setup included | Yes: setup is done in the settings page; the one system step (the radio service) is a command the user runs, shown on the settings page |
| Homebridge Plugin Settings GUI (config schema and UI) | Yes: `config.schema.json` with every setting in the form (a test checks it), and a custom setup screen |
| No analytics or tracking | Yes: the plugin talks only to the user's own switches, panels and radio service |
| Files written only to Homebridge's storage folder | Yes: everything is under `brilliant-local/` in the storage folder: the keys file and sequence number, the settings page's request and answer files, the optional sensor level log, the panels' SSH identities, and (only if the person leaves "Remember the password" on) the panels' saved root passwords, in a private file readable by the Homebridge user only, with a Forget button. The radio service file in /etc/systemd is written by the user's own command, not by the plugin |
| No unhandled exceptions; errors caught and logged | Yes: mesh, panel and settings-page errors are caught and logged or shown; every timer, socket, SSH step, start-up and shutdown is guarded so nothing can end Homebridge's process, and `test/error-safety.test.ts` covers the cases that could; tested for a missing radio, unreachable switches and panels, bad settings and bad keys files |

**Also kept:** no warnings in the Homebridge UI or log from the plugin's own settings or accessories
(settings problems are logged once, as errors, with what to change); secrets (mesh keys, panel
tokens, passwords) are never logged.
