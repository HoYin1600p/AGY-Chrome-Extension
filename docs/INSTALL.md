# Installation & Upgrade Guide

`AGY-Chrome-Extension` installs in **three steps**: load the unpacked extension and copy its 32-character ID, install the `agy-chrome` binary and register the native host with `--extension-id`, and install the `agy-chrome-control` Antigravity plugin.

## Supported Browsers (v1)

| Browser | Windows | macOS | Linux | Notes |
| --- | --- | --- | --- | --- |
| Google Chrome (Stable) | Yes | Yes | Yes | Chrome 125+ required |
| Google Chrome Beta / Canary | Yes | Yes | Yes | Distinct Native Messaging manifest dir where applicable |
| Chrome for Testing (CfT) | Yes | Yes | Yes | Supports `--load-extension`; for CfT **146+**, note user-data directory changes and pass an explicit `--user-data-dir` when isolating profiles |
| Chromium | Yes | Yes | Yes | Standard package/tarball installs only (see Unsupported below) |
| Brave | Yes | Yes | Yes | Uses Chromium Native Messaging path |
| Microsoft Edge | Yes | Yes | Yes | Distinct Native Messaging manifest dir |

### Unsupported in v1

- **Snap** packages on Linux (sandboxing blocks host binary execution outside the snap confinement)
- **Flatpak** packages on Linux (sandboxing blocks direct Native Messaging host access)
- **WSL-to-Windows** cross-environment bridging (run Chrome, `agy-chrome`, and Antigravity inside the same OS environment)

> **v0.1.5 platform status:** CI release archives cover **Windows, macOS, and Linux (`x64` & `arm64`)**. Live Chrome for Testing 154 E2E (**44/44**) is verified on **Windows x64** (`x86_64-pc-windows-msvc`; Checks 45–47 syntax-verified pending live CfT run); macOS and Linux live runtime testing is follow-up/community verification.

> **Chrome 137+ note:** Branded Google Chrome removed the `--load-extension` CLI flag, so automated dev/test runs use Chrome for Testing, Chromium, or Brave. Manual **Load unpacked** via `chrome://extensions` continues to work on all supported browsers.

## Versioned Binary Layout

To avoid Windows in-use `.exe` locking issues during upgrades, binaries live inside versioned subdirectories:

- **Windows:** `%LOCALAPPDATA%\agy-chrome\bin\<version>\agy-chrome.exe`
- **macOS / Linux:** `~/.agy-chrome/bin/<version>/agy-chrome`

Upgrades extract the new version into a new `<version>` folder and atomically update the Native Messaging host manifest to point at the new binary. Existing Chrome profiles continue running until their next native host reconnect/restart. Old version directories can be removed once no longer in use.

## Step 1: Load Unpacked Extension & Copy Extension ID (Once per Profile)

`agy-chrome install` requires `--extension-id <32-char-id>` so the Native Messaging manifest's `allowed_origins` list is locked down to your extension. For first-time unpacked installs, load the unpacked extension first to obtain its ID:

1. Extract the unpacked extension archive (`agy-chrome-extension-<version>-unpacked.zip`) to a stable folder (for example, `%LOCALAPPDATA%\agy-chrome\extension\` or `~/.agy-chrome/extension/`).
2. Open the target Chrome profile and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
5. Copy the **32-character extension ID** displayed on the extension card.

> **Note:** After completing Step 2 below, return to Chrome and reload the extension (or open its Popup / Side Panel) to confirm connection status.

### Pinned Public Key, Unpinned Local Builds & Chrome Web Store Note

- Release unpacked builds embed a pinned public `"key"` (`AGY_EXTENSION_PUBLIC_KEY` at build time) so every profile across upgrades keeps the permanent Extension ID **`pjblccmdlblnnnffhjndmfibbllafhel`** — matching the `allowed_origins` list passed via `--extension-id`. **No private `.pem` key is ever committed to this repository.**
- Local packaging supports `--allow-unpinned`, which warns that the extension ID depends on the install folder path and may change if a pinned key is added later.
- Chrome Web Store (CWS) builds (`npm --prefix extension run build:cws`) omit `"key"` from `extension/dist-cws/manifest.json` because CWS assigns and manages the signing key.

## Step 2: Download, Install Binary & Register Native Host

Release archives cover **Windows, macOS, and Linux (`x64` & `arm64`)** along with `SHA256SUMS.txt`. Download the archive matching your OS and architecture and verify its checksum before installing (live Chrome for Testing 154 E2E is verified on Windows x64; macOS/Linux live runtime testing is follow-up/community verification).

### Verify Checksum

**Windows (PowerShell):**
```powershell
Get-FileHash .\agy-chrome-0.1.5-x86_64-pc-windows-msvc.zip -Algorithm SHA256
Get-Content .\SHA256SUMS.txt
```

**macOS / Linux:**
```sh
sha256sum -c --ignore-missing SHA256SUMS.txt   # or: shasum -a 256 -c --ignore-missing SHA256SUMS.txt
```

### Gatekeeper (macOS) & SmartScreen (Windows)

- **macOS (ad-hoc signed in v1):** Binaries are ad-hoc signed for Apple Silicon execution without an Apple Developer ID certificate. If Gatekeeper blocks first execution after downloading via a browser, clear the quarantine attribute on the downloaded archive or binary:
  ```sh
  xattr -d com.apple.quarantine ~/.agy-chrome/bin/<version>/agy-chrome
  ```
- **Windows (unsigned in v1):** Binaries are unsigned in v1 and may show a Windows Defender SmartScreen warning. Verify the SHA-256 checksum against `SHA256SUMS.txt` before allowing execution.

### Place Binary & Register Native Host

Extract the binary into the versioned directory, then run **one CLI command** passing your 32-character extension ID from Step 1 (multiple IDs can be comma-delimited if needed):

**Windows (PowerShell):**
```powershell
$ver = "0.1.5"
$dest = "$env:LOCALAPPDATA\agy-chrome\bin\$ver"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Expand-Archive -Path ".\agy-chrome-$ver-x86_64-pc-windows-msvc.zip" -DestinationPath $dest -Force
& "$dest\agy-chrome.exe" install --extension-id <32-char-id>
```

**macOS / Linux:**
```sh
VER="0.1.5"
DEST="$HOME/.agy-chrome/bin/$VER"
mkdir -p "$DEST"
tar -xzf "agy-chrome-${VER}-<target-triple>.tar.gz" -C "$DEST"
chmod +x "$DEST/agy-chrome"
"$DEST/agy-chrome" install --extension-id <32-char-id>
```

Replace `<target-triple>` with `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu`, `x86_64-apple-darwin`, or `aarch64-apple-darwin` (Windows archives use `x86_64-pc-windows-msvc` or `aarch64-pc-windows-msvc`), and replace `<32-char-id>` with the extension ID copied in Step 1.

`agy-chrome install --extension-id <32-char-id>` detects installed supported browsers, creates the OS-private runtime directory with strict ACLs/`0700` permissions, and writes the Native Messaging host manifest pointing directly at the versioned `agy-chrome` binary (no shell wrappers) with `allowed_origins` restricted to the specified extension ID(s). When Chrome spawns the host, it passes the caller origin (`chrome-extension://<id>/`) as `argv[1]`, and `agy-chrome` auto-dispatches into `native-host` mode without requiring a wrapper script.

Open the extension Popup or Side Panel in Chrome to complete onboarding and confirm connection status.

## Step 3: Install the Antigravity Plugin (`agy-chrome-control`)

1. **Make `agy-chrome` reachable by Antigravity:**
   - Either add the versioned binary directory (e.g., `%LOCALAPPDATA%\agy-chrome\bin\0.1.5` on Windows or `~/.agy-chrome/bin/0.1.5` on macOS/Linux) to your `PATH` (or symlink/copy `agy-chrome` onto `PATH`),
   - Or edit `mcp_config.json` inside the installed plugin folder and set `"command"` to the full path of the versioned `agy-chrome` binary.
2. **Install the plugin bundle:** Copy `plugins/agy-chrome-control/` (or extract `agy-chrome-control-plugin-<version>.zip`) into your Antigravity plugins directory:
   - **macOS / Linux:** `~/.gemini/config/plugins/agy-chrome-control/`
   - **Windows:** `%USERPROFILE%\.gemini\config\plugins\agy-chrome-control\`

   **Windows (PowerShell):**
   ```powershell
   $pluginDest = "$env:USERPROFILE\.gemini\config\plugins\agy-chrome-control"
   New-Item -ItemType Directory -Force -Path $pluginDest | Out-Null
   Copy-Item -Recurse -Force ".\plugins\agy-chrome-control\*" $pluginDest
   ```

   **macOS / Linux:**
   ```sh
   mkdir -p ~/.gemini/config/plugins/agy-chrome-control
   cp -R ./plugins/agy-chrome-control/* ~/.gemini/config/plugins/agy-chrome-control/
   ```
3. **Verify end-to-end:**
   - Run `agy-chrome doctor --extension-id <32-char-id>` and confirm binary health, Native Messaging registration, and at least one live connected profile.
   - Restart/reload Antigravity so it picks up the `agy-chrome-control` plugin, then call `browser_status` to confirm `profiles` lists your Chrome profile and `activeProfileId` resolves cleanly.

See the [plugin README](../plugins/agy-chrome-control/README.md) for usage details and starter prompts.

## Chrome for Testing (146+) Profile Note

When running Chrome for Testing **146 or later**, always pass an explicit `--user-data-dir` if you need isolated profiles or reproducible testing:

```sh
chrome-for-testing --user-data-dir=/path/to/isolated-profile --load-extension=/path/to/extension
```

Always check the official CfT user-data-dir behavior when upgrading between major milestones.

## Upgrading

1. Extract the new release binary into `<bin-dir>/<new-version>/`.
2. Run `<new-binary> install --extension-id <32-char-id>` to update Native Messaging host manifests and verify the environment.
3. Replace the unpacked extension folder contents and click **Reload** on `chrome://extensions` (or restart the Chrome profile).
4. If the `agy-chrome-control` plugin changed, update `~/.gemini/config/plugins/agy-chrome-control/` (Windows: `%USERPROFILE%\.gemini\config\plugins\agy-chrome-control\`) and update `PATH` or `mcp_config.json` to point at `<new-binary>`.
5. Run `agy-chrome doctor --extension-id <32-char-id>` to confirm versions match across binary, manifest, and connected profiles.

## Troubleshooting with `agy-chrome doctor`

Run `agy-chrome doctor` to diagnose common setup problems:

```sh
agy-chrome doctor
```

| Symptom | Check / Fix |
| --- | --- |
| `NO_CONNECTED_PROFILE` | Ensure Chrome is running with the extension enabled and reloaded after running `agy-chrome install --extension-id <32-char-id>`. |
| `AUTH_FAILED` or stale socket | Restart the affected Chrome profile so Chrome respawns `agy-chrome native-host` with fresh credentials. |
| `DUPLICATE_PROFILE_ID` | Likely caused by cloning a Chrome profile directory. Reinstall the extension in the cloned profile so it generates a unique `profileId`. |
| `AMBIGUOUS_PROFILE` | Multiple Chrome profiles are connected. Pick a `profileId` from `details.candidates` returned by `AMBIGUOUS_PROFILE` (or run `agy-chrome profiles`), label each profile in settings if helpful, and pass `profileId` explicitly on requests. |
| `FILE_SCHEME_ACCESS_REQUIRED` | Enable **Allow access to file URLs** on the extension card at `chrome://extensions` if required by your browser upload flow. |
| macOS socket path too long | Ensure `$HOME` / `TMPDIR` resolves short enough so the socket `sun_path` stays **<= 103 usable bytes**. `doctor` reports the exact path byte length. |
| Snap / Flatpak Chrome detected | Not supported in v1. Switch to a standard distro `.deb`/`.rpm`, tarball, or official Google Chrome / CfT build. |
