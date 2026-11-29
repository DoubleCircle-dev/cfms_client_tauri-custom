# CFMS Client — Build & Release Guide

## CI/CD Pipeline Overview

The project uses GitHub Actions for continuous integration and delivery. Four
workflow files are defined in `.github/workflows/`:

| Workflow | Trigger | Purpose |
|---|---|---|
| `ci.yml` | Push / PR to `main` | Rust tests, clippy, format check, frontend type-check |
| `build-windows.yml` | Push / PR to `main`, manual | Windows MSI + NSIS build with EV code signing |
| `build-macos.yml` | Push / PR to `main`, manual | macOS universal DMG build + Apple notarization |
| `build-linux.yml` | Push / PR to `main`, manual | Linux AppImage + deb + rpm build |
| `release.yml` | Git tag `v*` or manual | Full signed release + GitHub Release creation |

## Required GitHub Secrets

Configure these in **Settings → Secrets and variables → Actions**:

### All Platforms

| Secret | Description |
|---|---|
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri updater private key (generated with `cargo tauri signer generate`) |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password for the Tauri updater private key |

The configured updater public key is reserved for Custom releases. Official-source
desktop updates continue to use the upstream updater public key selected by the
update source at runtime. Keep the Custom private key separate from upstream keys.

### Extension signing key ring

Custom `.cfmsext` packages use a separate Ed25519 trust domain from full client updates. Set the
release workflow's built-in `cfms-plugin` key. It trusts the package and catalog signatures
published by `DoubleCircle-dev/cfms-plugin`. The key ring is injected at compile time. To trust
additional publishers, set the repository variable `CFMS_EXTENSION_TRUSTED_KEYS` to comma-separated
`key-id:64-hex-public-key` entries; the workflow appends these to the built-in key. Builds without
any configured trusted key deliberately reject all installable packages while keeping bundled
optional modules available.

Keep the corresponding 32-byte private seed only in the protected extension publishing repository
as `CFMS_EXTENSION_SIGNING_KEY`. Packaging and catalog-signing commands are documented in
`extensions/custom/README.md`.

### Windows (EV Code Signing)

| Secret | Description |
|---|---|
| `WINDOWS_CERTIFICATE` | Base64-encoded PFX/P12 Extended Validation code signing certificate |
| `WINDOWS_CERTIFICATE_PASSWORD` | Password for the PFX certificate |

**Encoding the certificate:**
```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("path\to\certificate.pfx")) | Set-Content -NoNewline cert.txt
```
Copy the contents of `cert.txt` into the secret.

> **Alternative:** For Azure Key Vault / Azure Code Signing (ACS), use the
> [`azure/azure-code-signing`](https://github.com/azure/azure-code-signing)
> action instead of `signtool`.  Replace the EV Code Sign step in
> `build-windows.yml` and `release.yml`.

### macOS (Signing & Notarization)

| Secret | Description |
|---|---|
| `APPLE_SIGNING_IDENTITY` | Full signing identity e.g. `"Developer ID Application: Your Name (TEAMID)"` |
| `APPLE_CERTIFICATE` | Base64-encoded `.p12` Developer ID Application certificate |
| `APPLE_CERTIFICATE_PASSWORD` | Password for the `.p12` certificate |
| `APPLE_TEAM_ID` | Apple Developer Team ID (10 characters) |
| `APPLE_ID` | Apple ID email address (for notarization) |
| `APPLE_PASSWORD` | App-specific password generated at [appleid.apple.com](https://appleid.apple.com) |

**Encoding the certificate:**
```bash
base64 -i "Developer ID Application.p12" -o cert.txt
```

**Generating an app-specific password:**
1. Go to [appleid.apple.com](https://appleid.apple.com)
2. Sign In → App-Specific Passwords → Generate
3. Use the generated password for `APPLE_PASSWORD`

### Linux

No additional secrets are required beyond the Tauri updater keys.

## Release Process

### DoubleCircle custom releases

Custom releases retain the upstream numeric base version and add an
`<major>.<minor>` iteration suffix: `<base>-custom-X.Y`, for example
`0.55.1-custom-0.1` and `0.55.1-custom-0.2`. Before generating a version, fetch
the Custom repository's tags so the helper can continue after the latest
published iteration:

From `android-custom`, after syncing the code changes to publish:

```powershell
git fetch origin --tags
pnpm app:version custom 0.55.1 --dry-run
pnpm app:version custom 0.55.1
pnpm app:version:check
pnpm test:client-version
pnpm test
pnpm exec svelte-check --tsconfig ./tsconfig.json
pnpm check:fluent
git add -A
git commit -m "Release v0.55.1-custom-0.1"
git push origin android-custom
git tag -a v0.55.1-custom-0.1 -m "Release v0.55.1-custom-0.1"
git push origin v0.55.1-custom-0.1
```

The helper chooses the next number from matching local tags, starting at `0.1`,
and applies the same number to the default iOS build number and Android
`versionCode`. Therefore fetch tags before generating a release version. The
Custom updater treats a same-base `-custom-X.Y` release as newer than its
upstream stable version; subsequent Custom iterations follow normal SemVer
ordering. Android keeps the existing application ID, so its `versionCode` is
strictly higher than the upstream build at the same base. Because Android
requires increasing version codes, switching an installed Custom build back
to the upstream source may not install until the upstream release has a higher
version code.
Windows MSI packages use a numeric four-part installer version derived from
the base version and Custom iteration; the app and updater continue to use the
full `-custom-X.Y` version.

Custom versions default to the **Alpha** update channel. To publish a Custom
version as Stable or Beta, add `<!-- channel: stable -->` or
`<!-- channel: beta -->` to that version's changelog entry before tagging.
The workflow uses this channel for both updater metadata and the GitHub Release
prerelease flag. Linux builds with hyphenated versions publish AppImage and
Debian packages; RPM is omitted because it does not support the version string.
Stable versions without a hyphen continue to include RPM packages.

Pushing the tag triggers `.github/workflows/release.yml`, which publishes the
release and its desktop updater manifest and Android APKs to the Custom
repository. Review CI and confirm the GitHub Release assets after the workflow
completes. Do not push the tag until the version, changelog, tests, and signing
secrets are ready.

### 1. Prepare the version

Use the version helper to update all client build metadata together:

```bash
pnpm app:version set 0.16.0
pnpm app:version:check
```

For routine increments, use:

```bash
pnpm app:version bump patch
pnpm app:version bump minor
pnpm app:version bump major
```

The helper keeps `package.json`, `Cargo.toml`, `Cargo.lock`,
`src-tauri/tauri.conf.json`, iOS `Info.plist`, and local generated Android
version metadata in sync when that generated Android file exists. It also
derives the default mobile build number from the semantic version, for example
`0.16.0` becomes `16000`. To override it:

```bash
pnpm app:version set 0.16.0 --build-number 16001
```

### 2. Create and push a tag

```bash
git tag -a v0.16.0 -m "Release v0.16.0"
git push origin v0.16.0
```

### 3. Monitor the release

The `release.yml` workflow builds, signs (Windows EV + macOS notarization),
and publishes all artifacts as a GitHub Release.
In **Settings → Updates**, users can choose whether to get releases from the
upstream `cfms-dev/cfms_client_tauri` repository or the
`DoubleCircle-dev/cfms_client_tauri-custom` repository. Desktop builds use the
selected repository's updater manifest, while Android builds select the APK
matching the device architecture. Custom builds default to their Custom
repository. Switching to the upstream source requires confirmation because
updates from that source will not automatically switch the installation back
to the Custom version. The release channel (`stable`, `beta`, or `alpha`) is
selected independently.

### 4. Manual release

To trigger a release manually:
1. Go to **Actions → Release → Run workflow**
2. Enter the version tag (e.g. `v0.16.0`)
3. Click **Run workflow**

## Local Development Builds

### Desktop

```bash
# Prerequisites: Node.js 22+, Corepack, Rust stable
corepack enable         # Use the pnpm version pinned in package.json
pnpm install
pnpm tauri dev         # Development mode with hot-reload
pnpm tauri build       # Production build
```

### Browser UI preview (no native shell)

The Vite dev server also serves the frontend to a regular browser, which is
handy for fast UI iteration. A browser has no Tauri IPC, so
`src/hooks.client.ts` installs a dev-only bridge (`src/lib/dev/browser-preview.ts`)
that supplies one. The pages themselves are the untouched production routes —
only the `invoke` responder differs. It runs in one of two modes.

**Live mode — real backend, real data.** The bridge forwards every command to
the *running app* through the WebView2 CDP debugger:

```bash
# 1. start the app (the debug port is opened by Cargo's [env] in .cargo/config.toml)
pnpm tauri dev

# 2. in a second terminal, start the relay
pnpm dev:bridge

# 3. open http://localhost:1909/ in a browser
```

The debug build opens `--remote-debugging-port=9222` on loopback for you; that
entry lives in `.cargo/config.toml` under `[env]`, so it applies to debug runs
only and never reaches a release binary. Override the port there and in
`CFMS_CDP_PORT` (relay) together, or bypass the config entirely with
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=... pnpm tauri dev`.

The badge reads `预览模式 · 真实后端` while the relay is attached. Connect and
sign in **in the app window**; the browser follows the session within a few
seconds and then shows the same real data.

Known limits of live mode:

- Backend events cannot cross the relay, so the preview polls `get_auth_status`
  and `get_server_state` instead. Progress bars and other streaming updates stay
  still.
- `Channel`-based commands (upload progress, some downloads) cannot round-trip.
- The relay drives the same backend the app window uses, so actions taken in the
  browser affect the app too.

**Fixture mode — no relay.** Without `pnpm dev:bridge` the bridge answers from a
small in-memory mock instead, marked by the `预览模式 · 模拟数据` badge. Enough to
build and inspect UI; none of it is real.

Notes that apply to both modes:

- The bridge is inert inside the Tauri webview (the real IPC bridge wins) and in
  production builds (`import.meta.env.DEV` is false).
- Unmocked commands in fixture mode resolve to `null` and are reported once per
  command in the console; the full list is also on
  `window.__CFMS_PREVIEW_UNHANDLED__`. Add fixtures to `FIXTURES` in
  `src/lib/dev/browser-preview.ts`.
- Code that only exists in the native shell must guard itself with
  `isTauriRuntime()` from `$lib/tauri-runtime` — Tauri APIs throw
  *synchronously* (not a rejected promise) when the shell is absent.
- The relay listens on `127.0.0.1:1910` only; it is a local development tool.

### Android

```bash
# Prerequisites: Android Studio, Android SDK 36, NDK
pnpm tauri android init     # Generate Android project (if not already generated)
pnpm tauri android dev      # Development build on connected device
pnpm tauri android build    # Release APK/AAB
```

The release workflow publishes four signed Android artifacts:

- `app-arm64-release.apk` for regular 64-bit ARM devices (`arm64-v8a`).
- `app-x86_64-release.apk` for x86_64 devices and emulators.
- `app-universal-release.apk` as a compatibility fallback for older clients.
- `app-universal-release.aab` for app-store distribution.

The release workflow runs one Tauri universal build with Gradle's `SplitApks`
project property enabling ABI splits for APK output. This shares frontend
compilation, Rust target builds, Android resource processing, and code shrinking
across the architecture-specific and universal APKs. Gradle's generated split
names are normalized to the asset names above; the AAB ignores APK splits and
remains universal. The workflow then validates that every APK contains only its
declared native architectures, that package/version/signing metadata match, and
that each architecture-specific APK is smaller than the universal APK before
publishing. Android's in-app updater prefers the current runtime architecture and
falls back to the universal APK when necessary.

### iOS

```bash
# Prerequisites: macOS, Xcode 16+
# Generate the iOS project first:
pnpm tauri ios init
# Then open the Xcode project:
pnpm tauri ios dev
# Or build for distribution:
pnpm tauri ios build
```

> **Note:** iOS project generation (`pnpm tauri ios init`) requires macOS.
> The `gen/ios/` directory contains pre-configured `Info.plist` and entitlements
> files that are merged into the generated project.

## Code Signing — Quick Reference

| Platform | Tool | Certificate Type | Validation |
|---|---|---|---|
| Windows | `signtool` | EV Code Signing (PFX/P12) | Timestamped SHA-256 |
| macOS | `codesign` + `notarytool` | Developer ID Application | Apple Notary Service |
| Linux | None required | — | Tauri updater key for updates |

## Local Maintenance Checks

Run the unused translation checker manually with:

```bash
pnpm i18n:unused
```

The command checks both the frontend TypeScript catalogs and the backend
Fluent catalogs. It exits with a non-zero status when possibly unused strings
are found. Dynamic template keys are resolved against string values present in
production source files, while test files and the catalogs themselves are not
counted as usages.

The `i18n-unused` hook in `prek.toml` runs the same checker before every commit
in warning-only mode. It shows a shortened list and always allows the commit
when unused strings are found. Install the repository hooks once with:

```bash
prek install
```

## Security Notes

- **Never commit signing certificates or private keys** to the repository.
- All signing secrets are stored in GitHub Actions encrypted secrets.
- The Rust codebase enforces `#![forbid(unsafe_code)]` in 4 of 5 crates
  (only `cfms-transfer` allows it for memory-mapped I/O).
- TLS certificates are pinned via the `ca_dir` configuration — the client
  does not trust the system CA store by default.
