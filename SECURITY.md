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
