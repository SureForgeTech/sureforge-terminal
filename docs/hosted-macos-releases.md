# macOS releases on GitHub Actions

Use this process when adding an Apple Silicon app in a public SureForgeTech repository. Standard GitHub-hosted macOS runners provide a fresh build machine for each job. GitHub Actions performs the build and signing. Apple Developer ID establishes the publisher identity and Apple notarizes the output. [GitHub runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

## Set up a repository

1. Keep ordinary builds and tests in a read-only CI workflow that can run on pull requests without signing credentials. Choose a standard runner image with the app's supported Xcode version and build tools.
2. Add a manual release workflow that runs from `main`. Pin action revisions, give it read-only repository permissions, and serialize runs. Verify the requested version and the exact source commit or approved tag before signing. Install tool versions that the packaging scripts require.
3. Create a repository signing environment with a named reviewer, a branch policy that admits only `main`, and administrator bypass disabled. Have the owner add the Developer ID PKCS#12 and its password, the Apple notarization authentication, and any app-specific updater key there. Check credential names in GitHub settings without exporting their values.
4. Import the certificate into a temporary keychain on the runner. Use that keychain for the signing session and remove it on exit. Verify the expected publisher identity, notarization acceptance, and the stapled ticket where the packaging format supports it.
5. Upload only the release files, checksums, and the exact build revision as Actions artifacts. Keep credentials and signing logs outside the artifact. Give the release owner a separate publication step.

| App | Hosted runner | Artifacts from the packaging workflow |
| --- | --- | --- |
| Terminal Workspace | `macos-15` | Signed and notarized drag-to-Applications DMG, app ZIP, signed Tauri updater archive and signature, update feed, checksums, and build commit |
| Capture | `macos-26` | App and Apple Silicon Parakeet helper disk images, checksums, and commit provenance |

Use the app-specific release instructions for the credential names and packaging commands. Terminal's instructions are in [Release](release.md). Capture's are in [Capture release process](https://github.com/SureForgeTech/sureforge-capture/blob/main/docs/release/release-process.md).

## Verify and publish

1. Dispatch the packaging workflow from `main`. The authorized reviewer approves the protected job after confirming the commit and version. If a job fails, correct the cause and rebuild from the same commit.
2. Download the artifacts from the successful run. Check the recorded commit against the release draft or tag and verify each published asset's checksum. Check the app's Developer ID signature and Apple notarization. Verify the update payload against the public key in the app and check that the feed names the version and downloadable asset you are about to publish.
3. On an isolated Mac, install the previous public version and seed disposable data. Follow the documented upgrade path with the new artifact. Confirm it launches and preserves the expected data and settings. If the updater key changed, test the manual replacement path.
4. Attach the verified assets to the draft and publish only after verification succeeds. Recheck the public tag, download links, and updater feed. Save the workflow run, commit, checksums, and upgrade result with the release record.

Terminal does steps 2 and 3 on a disposable GitHub-hosted Mac. Run **Check and draft macOS release** from `main` with the ID of the successful packaging run and the version. It checks the files, installs the previous release, saves a host in it, replaces it with the new disk image, and checks that the new app is signed, starts, stays running and keeps the host. With **Attach the checked files to a draft pre-release** ticked it also creates the draft. A person writes the notes and publishes it. The runner has no saved credentials or real servers, so this does not cover signing in, a real SSH connection or how the app looks and feels.
