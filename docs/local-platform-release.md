# Local platform release

Workbench releases are built, signed, staged, and finalized on the native platform. A macOS host
publishes only the macOS candidate, a Windows host publishes only the Windows candidate, and a Linux
host publishes only the Linux candidate. Electron Builder publishing stays disabled; the maintained
publisher uploads only a verified platform stage and writes the signed candidate catalog last.

The maintained [Workbench release workflow](https://github.com/VelarOS-AI/VelarOS-Workbench/actions/workflows/release-workbench.yml)
runs in the public Workbench repository's `release-candidates` environment. It checks out an explicit immutable
Workbench commit on native Windows x64, Linux x64, and macOS ARM64 runners. Builds run in parallel;
finalization runs in platform order so concurrent uploads cannot overwrite the shared catalog.
The Workbench repository's old CI and lock-refresh sentinels stay disabled. Pushing a version tag
alone does not publish a release.

Development may consume a frozen local Platform candidate recorded in the schema2 dependency
snapshot. Import it explicitly with `bun scripts/release/platformSnapshot.mjs --import-candidate
<candidate.json>`; the importer verifies pinned provenance and archive bytes without inventing a
release tag. Formal release staging rejects candidate sources. Before publishing, both Platform
packages must have matching published identities, and the release gate verifies their Release,
tag-to-commit mapping and assets. UI keeps its separately pinned published source.

## Release from Windows or another development host

Commit and push the verified Workbench source and its annotated `v<version>` tag, then dispatch the
hosted workflow with the full tagged commit:

```powershell
$workbenchCommit = git rev-parse HEAD
gh workflow run release-workbench.yml --repo VelarOS-AI/VelarOS-Workbench --ref main -f source_commit=$workbenchCommit -f channel=stable -f dry_run=false
```

The environment must provide the release repository token, catalog attestation key, and Apple
signing/notarization credentials (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`). Credentials stay in GitHub environment secrets.
The existing `release-workbench.yml` in `VelarOS-AI/VelarOS-Desktop` can also build this exact
immutable source using Desktop's `release-candidates` environment. Dispatch only one repository's
workflow for a version at a time; concurrency groups do not serialize runs across repositories.
This reuses Desktop's Apple signing credentials without exporting or copying their values.
Source checkout and public Platform/UI archive verification use the job's read-only GitHub token.

Share Mac signing through GitHub organization Actions secrets with **Selected repositories** access.
Grant these secrets to Desktop, Workbench, and other repositories that release with the same Apple
Developer ID: `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and
`APPLE_TEAM_ID`. Populate the organization secrets from the signing team's credential store. The
native workflows read the same names through the Actions `secrets` context. Check for environment or
repository secrets with the same names when migrating, since those take precedence over organization
secrets.

On GitHub Free, organization secrets are available to eligible public repositories. Keep credentials
in the release environment of private repositories, and update those environment values alongside the
shared secrets during a rotation. Provisioning profiles for specific bundle identifiers belong in
the corresponding product repository's release environment.

The workflow restores
the pinned Platform archives, installs the frozen lock, checks each native environment, verifies the
packaged application and Windows update path, and runs the same stage/verify/finalize commands below.
Mac signing uses Workbench's own bundle identity. A failed platform can be retried without rebuilding
successful jobs; matching published bytes are reused by the finalizer. Cloud promotion remains the
separate last step after all three platforms have been verified.

## Source identity

Use a clean checkout at the annotated version tag. Set both values to the immutable tagged commit:

```bash
export RELEASE_VERSION="$(node -p "require('./package.json').version")"
export RELEASE_TAG="v${RELEASE_VERSION}"
export RELEASE_SOURCE_SHA="$(git rev-parse "${RELEASE_TAG}^{}")"
test "$(git rev-parse HEAD)" = "$RELEASE_SOURCE_SHA"
test -z "$(git status --porcelain)"
node scripts/release/platformSnapshot.mjs
bun install --frozen-lockfile
bun run check
node scripts/release/releaseArtifacts.mjs validate-source
```

`resources/release-notes/workbench.json` is the machine-readable release-note source. The current
Workbench version must have exactly one entry with aligned `zh` and `en` fields and at least one
change item. The loader adds `softwareProduct: "workbench"` before the note enters a manifest, so
Cloud cannot interpret it as another product. Local staging and finalization stop before publishing
when that entry is missing, has a different version, or fails validation.

Platform dependency archives are pinned by `resources/runtime-snapshot.json`, restored from the public Platform Release, and verified against both archive hashes and `bun.lock`. The app ships their installed runtime files; package-registry publication is independent of the app release.

## macOS

Build and notarize arm64 artifacts into an isolated directory, then create and verify an immutable
macOS-only stage:

```bash
release_output="artifacts/releases/${RELEASE_VERSION}-official-$(git rev-parse --short=7 HEAD)/desktop"
release_stage="artifacts/release-stage/${RELEASE_TAG}-$(git rev-parse --short=7 HEAD)/macos"

bun run package:mac -- --arm64 --publish never \
  -c.directories.output="$release_output"
bun run release:local:stage -- macos "$release_output" "$release_stage"
bun run release:local:verify -- macos "$release_stage"
```

`package:mac` uses the saved `velaros-notary` Keychain profile by default and rejects any attempt to
enable Electron Builder publishing. Its `afterPack` hook runs `verifyPackagedWorkbench.mjs` to check
runtime file integrity before code signing. Signing then updates native binaries' signature metadata.
The stage command verifies the final Developer ID signature, Gatekeeper assessment, Mach-O
architecture, notarization ticket, update metadata, blockmaps, hashes, tag, source SHA, and clean
source tree.

## Windows and Linux

Run the matching package and stage command on that operating system. Cross-platform candidate
finalization is rejected.

```powershell
$releaseVersion = node -p "require('./package.json').version"
$env:RELEASE_TAG = "v$releaseVersion"
$env:RELEASE_SOURCE_SHA = git rev-parse "$env:RELEASE_TAG^{}"
node scripts/release/platformSnapshot.mjs
bun install --frozen-lockfile
bun run check
bun run package:win -- --x64
$releaseStage = "artifacts/release-stage/$($env:RELEASE_TAG)-windows"
bun run release:local:stage -- windows artifacts/desktop $releaseStage
bun run release:local:verify -- windows $releaseStage
```

```bash
release_stage="artifacts/release-stage/${RELEASE_TAG}-linux"
bun run package:linux -- --x64
bun run release:local:stage -- linux artifacts/desktop "$release_stage"
bun run release:local:verify -- linux "$release_stage"
```

### Windows installation and updates

Windows Setup installs for the current user. Select one writable installation folder, and
Workbench creates a `data/` subdirectory for chats, local history, and settings. Reinstallation
in the same folder and default uninstall preserve `data/`. To remove the data, select the
uninstall option or pass `/DELETE_DATA` to a silent uninstall.

Packaging uses the installed Electron distribution when its version, platform, and architecture
match the build target. Targets without a matching local distribution use Electron Builder's
normal download and cache.

Starting with 0.4.3, Windows packages include an NSIS installer for initial installation and a ZIP
for in-app updates. The packaging hook adds the update worker and `windows-update-manifest.json`.
The final packaging step adds the ZIP size and SHA-512 to `latest.yml`; the signed release catalog
also binds its SHA-256.

The updater verifies and extracts the ZIP before exit. A standalone Node process outside the
installation directory then replaces the executable and application resources, preserves user data
and the uninstaller, and rolls back failed replacements. Verify both restart-to-update and
install-on-quit on native Windows. The first upgrade to manifest schema 2 requires running the
new Setup to replace the old uninstaller before using in-app updates again. Existing external
data stays at its original location, and the new version uses `data/`.

Windows builds use the checked-in `resources/icons/icon.ico`, generated from `icon.png` with
Electron Builder's icon tool. Regenerate the ICO when changing the product icon.

### Resumable downloads

Update packages are cached in `userData/update-downloads`, keyed by their version, platform,
architecture, filename, size and catalog SHA-256. Pausing, interrupted connections and app restarts
preserve the partial file. Retrying sends a single HTTP Range request; a server that ignores Range
causes a clean full download. The installer receives local bytes only after the complete size and
SHA-256 match the admitted catalog artifact. Canceling a paused download removes its cached bytes;
starting another artifact prunes obsolete partial files.

## Finalize the platform candidate

The finalizer requires the release repository token plus the existing Ed25519 catalog attestation
key. Supply them from the release operator's secure environment; never write them into this
repository or an artifact directory. On macOS, finalize the verified macOS stage with:

```bash
export VELAROS_RELEASE_REPOSITORY=VelarOS-AI/VelarOS-Releases
export VELAROS_RELEASE_REPO_TOKEN="$(gh auth token)"
export VELAROS_RELEASE_ATTESTATION_KEY_ID="<provided-key-id>"
export VELAROS_RELEASE_ATTESTATION_PRIVATE_KEY="<provided-base64-pkcs8-ed25519-key>"
export VELAROS_RELEASE_ATTESTATION_PUBLIC_KEYS="<trusted-key-id>:<base64-spki-ed25519-key>"
export VELAROS_UPDATE_CHANNEL=stable

bun run release:local:finalize -- macos \
  "artifacts/release-stage/${RELEASE_TAG}-$(git rev-parse --short=7 "${RELEASE_TAG}^{}")/macos"
```

The finalizer validates the single native-platform receipt before it creates or mutates a public
candidate. It reuses identical assets, rejects conflicting bytes, preserves already verified other
platforms, and writes the current bilingual release note into both manifests. The schema-2
`catalog-workbench-v<version>-stable.json` signs the note together with the artifact identities, then
`candidate-workbench-v<version>-stable.json` is uploaded last as the completion receipt. A pre-notes
schema-1 catalog is accepted only when its signature, release identity, completion receipt, and every
referenced byte verify; the next additive native-platform finalization preserves those artifacts and
upgrades the catalog to schema 2. Unknown schemas and modified catalogs remain rejected. Cloud
promotion remains a separate serialized step after the public candidate has been verified.

If finalization is interrupted after a signed catalog upload but before the completion receipt, the
next local run treats that catalog as partial state. It preserves the referenced platforms only after
the catalog signature, release identity, current release note, and every remote byte verify, then
rebuilds the completion receipt. Partial state is never reported as a completed release.

Before replacing either public manifest, finalization also uploads the complete signed schema-2
catalog bytes as an immutable `transaction-workbench-v<version>-<channel>-<sha256>.json` Release asset.
The digest in its name binds those exact bytes. These assets remain as recovery evidence; they are
neither the public catalog nor completion receipts. Every new run enumerates this version and
channel's transaction assets, checks their byte digests, signatures, source identity and release note,
then merges their verified artifact identities with the canonical catalog. Conflicting identities
fail, and each distinct remote artifact is checked once. Missing canonical metadata, or a verified
transaction union larger than the canonical completion, remains partial and must be finalized again.
This recovers platform identities even if interruption follows deletion of the old catalog, without
depending on another process's memory or local stage metadata. Unreferenced binary names never
supply release identity.
