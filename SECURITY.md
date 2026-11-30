# Security policy

## Supported versions

Only the latest release of `homebridge-brilliant-local` on npm gets security fixes. Please update to it before reporting.

## Reporting a vulnerability

Please don't open a public issue. Report it privately on GitHub instead: the repository's
**Security** tab, then **Report a vulnerability**
(<https://github.com/zmanuel1234/homebridge-brilliant-local/security/advisories/new>).

Say which version you use, what an attacker could do, and how to reproduce it. I aim to answer
within a week. A fix comes out as a new release, with a GitHub security advisory that credits you
unless you'd rather not be named.

## Scope

In scope: this plugin's code, its packaging and its release workflow. Out of scope: Homebridge
itself, the devices it talks to and their makers' services. Please report those to their makers.

## How releases are made

Releases are built and published to npm by this repository's GitHub workflow
(`.github/workflows/publish.yml`), with npm trusted publishing: no npm token is stored anywhere.
Versions published this way carry a signed provenance statement on npm that links them to the
workflow run and commit they were built from.

## Known trade-offs

- **The first panel login trusts the panel.** The settings page remembers each panel's SSH
  identity from its first login and checks it before sending the password after that. That
  first login can't be checked, and a changed identity (normal after a panel software update) is
  accepted when you click again. Do the setup on your own network, and turn Root SSH off
  afterwards: the plugin doesn't need it.
- **The panel agent's traffic isn't encrypted.** Every connection proves both sides hold the
  panel's token, and every message is signed and numbered, so nothing can be forged, replayed or
  injected; but someone on your home network could read the lights' names and states. Only the
  Homebridge computer's address may connect (agents installed or reinstalled since
  0.2.0-beta.8); that check is by IP address, so it keeps casual connections out, and the token
  is what keeps everyone else out.
- **Mesh replay protection is kept in memory.** Right after Homebridge restarts, one old message
  from each switch played back by someone in Bluetooth range would still be taken.
- **Dependencies follow their semver ranges** (no lock file is published), as with Homebridge
  plugins generally. Dependabot and the dependency review check watch them.
- **The radio helper's socket** is open to Homebridge's user and group only: anything running as
  that user can send mesh commands, as the plugin itself can.
