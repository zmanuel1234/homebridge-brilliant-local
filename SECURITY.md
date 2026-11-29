# Security policy

## Supported versions

Only the latest release of `homebridge-brilliant-local` gets security fixes (its newest GitHub release while the repository is private, on npm once it's public). Please update to it before reporting.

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

Releases are built by this repository's GitHub workflow (`.github/workflows/publish.yml`), which
attaches the package and its `SHA256SUMS` to the GitHub release; `scripts/update-pi.sh` checks that
checksum before installing. Once the repository is public, the same workflow also publishes to npm
with npm trusted publishing: no npm token is stored anywhere.

## Known trade-offs

- **The settings page's panel login doesn't check the panel's SSH key.** A panel's key changes
  with its software updates and there's nothing to pin it to, so the one-off setup login trusts
  the panel at the address you set up. Someone else on your home network pretending to be the
  panel could see its root password during that login. Do the setup on your own network, and
  turn Root SSH off afterwards (which also changes nothing for the plugin: it doesn't need it).
- **The panel agent's port is reachable on your home network.** Every connection must prove it
  holds the panel's token before anything is accepted, but a device on the network can keep the
  agent busy with unfinished logins for a few seconds at a time.
