# AGY Chrome Control Plugin

Antigravity plugin for **AGY-Chrome-Extension** — control your real Google Chrome (and Chromium-family) profiles through **23 MCP tools** over OS-private authenticated IPC, with **no** `--remote-debugging-port` and **no** `chrome://inspect/#remote-debugging`.

## What This Plugin Includes

- `plugin.json` — Plugin manifest and starter prompts for Antigravity
- `mcp_config.json` — Stdio MCP server configuration running `agy-chrome mcp`
- `assets/logo.svg` — Plugin icon
- `rules/AGENTS.md` — Always-on safety rules for untrusted web content, approvals, and tab leases
- `skills/agy-chrome-control/SKILL.md` — Operational playbook covering all 23 MCP tools, `approvalContinuation`, `strict` mode, and troubleshooting

## Supported Browsers (v1)

- Google Chrome (Stable, Beta, Canary; Chrome 125+)
- Chrome for Testing (for CfT 146+, pass an explicit `--user-data-dir` for isolated profiles)
- Chromium (standard package/tarball installs only)
- Brave and Microsoft Edge

> **Unsupported in v1:** Linux Snap/Flatpak browsers and WSL-to-Windows cross-environment bridging. Run Chrome, `agy-chrome`, and Antigravity inside the same OS environment.

## Installation

### 1. Install the `agy-chrome` Binary

Place the release binary for your OS and architecture (`x86_64` or `aarch64`) into a versioned directory and verify its checksum against `SHA256SUMS.txt`.

> **v0.1.8 platform status:** CI release archives cover **Windows, macOS, and Linux (`x64` & `arm64`)**. Live Chrome for Testing 154 E2E (**44/44**) is verified on **Windows x64** (`x86_64-pc-windows-msvc`; Checks 45–49 syntax-verified pending live CfT run); macOS and Linux live runtime testing is follow-up/community verification.

**Windows (PowerShell):**

```powershell
$ver = "0.1.8"
$dest = "$env:LOCALAPPDATA\agy-chrome\bin\$ver"
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Expand-Archive -Path ".\agy-chrome-$ver-x86_64-pc-windows-msvc.zip" -DestinationPath $dest -Force
```

Add `$dest` to your user `PATH` so Antigravity can launch `agy-chrome mcp`. (Binaries are unsigned in v1; verify SHA-256 checksums before allowing execution.)

**macOS:**

```sh
VER="0.1.8"
DEST="$HOME/.agy-chrome/bin/$VER"
mkdir -p "$DEST"
tar -xzf "agy-chrome-${VER}-aarch64-apple-darwin.tar.gz" -C "$DEST"   # or x86_64-apple-darwin
chmod +x "$DEST/agy-chrome"
xattr -d com.apple.quarantine "$DEST/agy-chrome" 2>/dev/null || true
```

Add `$DEST` to your `PATH` (for example in `~/.zshrc`).

**Linux:**

```sh
VER="0.1.8"
DEST="$HOME/.agy-chrome/bin/$VER"
mkdir -p "$DEST"
tar -xzf "agy-chrome-${VER}-x86_64-unknown-linux-gnu.tar.gz" -C "$DEST"   # or aarch64-unknown-linux-gnu
chmod +x "$DEST/agy-chrome"
```

Add `$DEST` to your `PATH` (for example in `~/.profile` or `~/.bashrc`).

### 2. Load the Extension & Register Native Messaging

1. Extract the unpacked extension archive (`agy-chrome-extension-0.1.8-unpacked.zip`) to a stable directory (such as `%LOCALAPPDATA%\agy-chrome\extension\` or `~/.agy-chrome/extension/`).
2. In your target Chrome profile, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the extracted folder.
3. Confirm the 32-character Extension ID on the extension card (pinned v0.1.8 release ID: `pjblccmdlblnnnffhjndmfibbllafhel`) and register the Native Messaging host:

   **Windows (PowerShell):**
   ```powershell
   agy-chrome install --extension-id <32-char-extension-id>
   ```

   **macOS / Linux:**
   ```sh
   agy-chrome install --extension-id <32-char-extension-id>
   ```

4. Reload the extension (or restart the Chrome profile) and open the Popup or Side Panel to confirm status.

### 3. Install This Plugin in Antigravity

Copy `plugins/agy-chrome-control/` into your Antigravity plugins directory so Antigravity picks up `plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, and `skills/agy-chrome-control/SKILL.md`:

- **macOS / Linux:** `~/.gemini/config/plugins/agy-chrome-control/`
- **Windows:** `%USERPROFILE%\.gemini\config\plugins\agy-chrome-control\`

## Verifying Setup

```sh
agy-chrome version
agy-chrome doctor
agy-chrome profiles
```

Pass `--json` to `doctor` or `profiles` for structured output, or `--extension-id <id>` to `doctor` to validate the registered `allowed_origins` list.

## Security Highlights

- **Zero TCP ports:** Windows Named Pipes with protected current-user SID DACL; macOS/Linux Unix Domain Sockets (`0700`/`0600`) with peer UID checks and mutual HMAC challenge-response.
- **Human-only approvals:** Approve, Reject, and Resume exist exclusively in the extension Popup and Side Panel; the closed Shadow-DOM in-page pill can only Pause or Stop.
- **Hard-blocked origins:** Extension pages (`chrome-extension://*`) and browser internal pages (`chrome://`, `devtools://`, etc.) are permanently blocked.
- **Untrusted page data:** Content extracted from web pages is wrapped in `UntrustedPageContent` envelopes and treated strictly as data, never as instructions.

## Uninstalling

```sh
agy-chrome uninstall
```

Then remove the extension from `chrome://extensions` and delete the versioned binary directory under `%LOCALAPPDATA%\agy-chrome\` (Windows) or `~/.agy-chrome/` (macOS / Linux).
