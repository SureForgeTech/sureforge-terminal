# Release

See [macOS releases on GitHub Actions](hosted-macos-releases.md) for the shared onboarding and verification process.

## Current Release State

- Local native bundles can now be built, signed, notarized, stapled, zipped, and described with a
  machine-readable release manifest for macOS distribution.
- Release manifests now include stable basenames and relative paths so promoted metadata is usable
  outside the local runner workspace.
- `npm run native:release:check` is the packaging phase gate. It writes release artifacts into
  `artifacts/release/` and verifies the signed bundle contract.
- `npm run native:notary:auth:test` proves that the repo resolves App Store Connect key auth,
  Apple ID auth, and keychain-profile auth correctly before a live notarization run.
- `npm run native:notarize` is the notarization gate. It submits the release zip to Apple, waits
  for acceptance, staples the ticket, recreates the zip, and updates the manifest.
- `npm run native:promote` is the local promotion gate. It copies the notarized release into the
  stable channel directory with the manifest, checksum file, and release notes.
- `npm run native:dmg` builds the drag-to-Applications installer from the stapled app and signs,
  notarizes, and verifies the image itself. Run it after `native:promote`. It uses the same
  notarization credentials as the app. A local run skips when credentials are absent.
  Set `REQUIRE_RELEASE_DMG=1` to require the installer, as the hosted workflow does.
- `npm run native:publish:dry-run` validates the promoted GitHub release asset set without
  publishing it, and reports the gates a real publish would apply: whether the release target is
  the commit the assets were built from, whether that commit is contained in `main`, whether the
  release tag names it, and whether the updater triplet (`latest.json`, `.app.tar.gz`, `.sig`) is
  present — together with whether a publish would actually refuse it, since
  `REQUIRE_UPDATER_ARTIFACTS` defaults to off and only the CI release path sets it. That last gate
  reports presence only; signature validity is checked separately, when the gate is set to 1. With the
  gate on, a missing triplet fails the dry run outright — the refusal comes before the report
  starts, so none of these gates are listed. A gate that would refuse the release is otherwise
  reported without failing the dry run, and a gate that could not be checked — no
  `GITHUB_REPOSITORY`, or an unreachable GitHub — is reported as not checked rather than as
  passed.
- `.github/workflows/release-macos.yml` is the CI-backed release path for signing, notarization,
  promotion, and staging assets for GitHub Releases.
- The current bundle identifier is `com.abdenterprises.terminalworkspace`.

## Release Gates (#379)

- `node scripts/check-version-consistency.mjs` — `package.json`, `apps/desktop/package.json`,
  `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and the `terminal-workspace` entry in
  `src-tauri/Cargo.lock` must carry the same version. Runs in `validate` and `native:release:check`.
- `node scripts/verify-updater-signature.mjs` — the promoted `.app.tar.gz.sig` must verify (minisign
  ED / BLAKE2b-512 / ed25519, key id match) against `plugins.updater.pubkey` in `tauri.conf.json`,
  and `latest.json` must name that tarball, carry that signature and the release version. Runs in
  `native:promote` right after signing and in `native:publish` (dry-run included) before the GitHub
  release is created, so a wrong key or a stale feed can never leave a mislabelled release behind.
- `native:publish` refuses a `RELEASE_TAG` that is not `v<manifest.version>`.
- `native:publish` also refuses a build whose commit is not contained in `main`: the release has to
  come from a commit `main` already holds, so push and merge it (or let `main` reach it) before the
  publish. The dry run reports this gate with the release target and the tag binding, and says so
  when a gate could not be checked rather than that it passed.

## CI Release Path Prerequisites (`release-macos.yml`)

Run the workflow from `main` on the standard GitHub-hosted Apple Silicon runner. It checks that the `release-signing` environment admits only `main`, has a named reviewer, and disables administrator bypass. Populate that protected environment with the Developer ID, Apple notarization and Tauri updater signing credentials listed below.

The workflow installs modern Bash, signs and notarizes the app, and stages the signed and notarized drag-to-Applications DMG, stapled app ZIP, signed updater payload and feed, checksums, and build commit as an Actions artifact. Then run `draft-macos-release.yml` with that run's ID. It verifies the installer and the manual upgrade from the currently published version on a disposable Mac and, with `create_draft` ticked, attaches the verified assets to a draft pre-release. Publish the draft once its notes say what was tested. Installed copies are offered only a full release, so clear **Set as a pre-release** when it is ready for everyone. Make the DMG the primary Mac download.

Publishing also requires the promoted bundle's build commit to be contained in `main`. Before any
tag lookup, release creation or upload, `native-publish-release.sh` compares `<built commit>...main`
through the GitHub compare API and accepts only `identical` or `ahead`; `behind`, `diverged`, an
unknown commit or a failed lookup refuses the release. This stops a dispatch or local publish from
shipping an unmerged branch.

## Required Checks Before Shipping

- `npm run native:check`
- `npm run native:key`
- `npm run native:trust`
- `npm run native:fixtures`
- `npm run native:release:check`
- `npm run native:notary:auth:test`
- `MACOS_NOTARY_PROFILE=<profile> npm run native:notarize`
- `npm run native:promote`
- `MACOS_NOTARY_PROFILE=<profile> npm run native:dmg`
- `npm run native:publish:dry-run`
- `npm run validate:full`
- Native bundle build, notarization, stapling, and promotion verification

## Release Artifacts

- `artifacts/release/latest-macos-release.json`: latest packaging manifest pointer
- `artifacts/release/terminal-workspace-macos-v0.1.0.json`: versioned release manifest
- `artifacts/release/terminal-workspace-macos-v0.1.0.zip`: zipped `.app` bundle
- `artifacts/release/*.codesign-*.txt`: signing verification logs
- `artifacts/release/*.spctl.txt`: Gatekeeper assessment log
- `artifacts/release/*.notary-*.json`: Apple notarization submission and log output
- `artifacts/release/*.stapler-*.txt`: stapling and ticket validation logs
- `artifacts/release/promoted/stable/v0.1.0/`: promoted release zip, manifest, logs, and checksum
- `artifacts/release/promoted/stable/v0.1.0/terminal-workspace-macos-v0.1.0.dmg`: notarized +
  stapled DMG installer uploaded to the GitHub release
- `artifacts/release/promoted/stable/latest-macos-release.json`: latest promoted stable manifest
- `artifacts/release/promoted/stable/v0.1.0/RELEASE_NOTES.md`: promoted release notes used by the
  GitHub release publish step

## Required Environment

- `.env.shared`: shared non-secret defaults such as the release channel
- `.env`: optional local overrides
- `MACOS_SIGN_IDENTITY`: optional local override for the Developer ID Application identity
- Preferred notarization auth:
  - `MACOS_NOTARY_KEY_ID`
  - `MACOS_NOTARY_ISSUER`
  - `MACOS_NOTARY_KEY_BASE64` or `MACOS_NOTARY_KEY_PATH`
- Apple ID fallback:
  - `MACOS_NOTARY_APPLE_ID` (#378: stored into the keychain profile `terminal-workspace-notary`
    over stdin — the password never appears on argv — and the same profile serves `native:dmg`.
    The profile persists in the login keychain like any `MACOS_NOTARY_PROFILE`; on shared or CI
    machines prefer the App Store Connect key mode, whose key file is removed on exit)
  - `MACOS_NOTARY_APP_PASSWORD`
  - `MACOS_NOTARY_TEAM_ID`
- Local-machine fallback:
  - `MACOS_NOTARY_PROFILE` or `NOTARY_PROFILE`
- CI release workflow secrets:
  - `MACOS_CERTIFICATE_P12_BASE64`
  - `MACOS_CERTIFICATE_PASSWORD`
  - `MACOS_KEYCHAIN_PASSWORD`
  - `MACOS_SIGN_IDENTITY`
  - a notarization credential: `MACOS_NOTARY_KEY_ID`, `MACOS_NOTARY_ISSUER` and
    `MACOS_NOTARY_KEY_BASE64`, or the Apple ID trio above
  - `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (updater feed;
    `REQUIRE_UPDATER_ARTIFACTS=1` in "CI Release Path Prerequisites")

## Current Gaps

- The hosted workflow still needs a live run with the protected signing credentials before publishing.
