# Homebridge Verified checklist

The [Verified requirements](https://github.com/homebridge/plugins/wiki/Verified-Plugins), checked
against this plugin. Last checked November 2026 (requirements dated 2026-11-01). The repository is
private for now: the npm and release rows are for when it goes public.

| Requirement | Status |
|---|---|
| Dynamic platform plugin | Yes: `BrilliantLocal`, a dynamic platform |
| Not the same as (or less than) an existing verified plugin | To check before applying: no verified plugin controls Brilliant switches locally |
| Published on npm, source and issues on GitHub | When public: `publish.yml` publishes from GitHub Actions (npm trusted publishing) |
| A GitHub release with notes for each version | Yes: each release has its notes from `CHANGELOG.md` |
| Runs on Node.js 22, 24 and 26 | Yes: tested on each in CI |
| Installs, and doesn't start unless configured | Yes: with no settings both parts stay off and nothing is added (`test/platform.test.ts`) |
| No post-install scripts that change the system | Yes: no `install`/`postinstall` scripts in the plugin. Its `ssh2` dependency tries to build an optional native crypto module inside `node_modules` while installing (it changes nothing outside it, and works without it): on a computer without build tools this shows build messages in the install log |
| No TTY or non-standard Homebridge start-up, setup included | Yes: setup is done in the settings page; the one system step (the radio service) is a command the user runs, shown on the settings page |
| Homebridge Plugin Settings GUI (config schema and UI) | Yes: `config.schema.json` with every setting in the form (a test checks it), and a custom setup screen |
| No analytics or tracking | Yes: the plugin talks only to the user's own switches, panels and radio service |
| Files written only to Homebridge's storage folder | Yes: the keys file and sequence number under `brilliant-local/` there. The radio service file in /etc/systemd is written by the user's own command, not by the plugin |
| No unhandled exceptions; errors caught and logged | Yes: mesh, panel and settings-page errors are caught and logged or shown; tested for a missing radio, unreachable switches and panels, bad settings and bad keys files |

**Also kept:** no warnings in the Homebridge UI or log from the plugin's own settings or accessories
(settings problems are logged once, as errors, with what to change); secrets (mesh keys, panel
tokens, passwords) are never logged.
