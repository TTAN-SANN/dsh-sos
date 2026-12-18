<div align="center">

<img src="https://raw.githubusercontent.com/TTAN-SANN/dsh-sos/main/docs/images/banner.jpg" alt="DSH SOS — Offline Rescue & Diagnostics for DeepSeek Harness" width="880" />

<br />

[简体中文](./README.md) · **English**

# 🆘 DSH SOS (`dsh-sos`)

**Zero-Dependency Offline Rescue Center & Health Guardian Plugin for DeepSeek Harness (DSH)**

[![Version](https://img.shields.io/badge/version-v0.5.0-10b981?style=flat-square)](https://github.com/TTAN-SANN/dsh-sos/releases)
[![npm](https://img.shields.io/npm/v/dsh-sos?color=10b981&style=flat-square)](https://www.npmjs.com/package/dsh-sos)
[![CI](https://github.com/TTAN-SANN/dsh-sos/actions/workflows/ci.yml/badge.svg)](https://github.com/TTAN-SANN/dsh-sos/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18.18.0-339933?style=flat-square)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-059669?style=flat-square)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)

**DSH won't launch, stuck on a white screen, broken by plugin conflicts, or history/workspaces "vanished"?**
No need for DSH to be running. Zero external dependencies. Double-click to open a local visual rescue dashboard: instant diagnostics, binary-search plugin bisect, safe 1-click repair, and lossless rollback.

<br />

<img src="https://raw.githubusercontent.com/TTAN-SANN/dsh-sos/main/docs/images/dashboard.jpg" alt="DSH SOS Visual Offline Rescue Dashboard Screenshot" width="880" />

</div>

---

## 1. Quick Start (5-Second Rescue)

When DSH **cannot launch at all**, you don't need to install any npm packages:

1. Download the latest **`dsh-sos-v0.5.0.zip`** from [GitHub Releases](https://github.com/TTAN-SANN/dsh-sos/releases) and extract it.
2. Launch the visual rescue dashboard:
   - **Windows**: Double-click **`DSH-SOS.bat`** (automatically falls back to DSH's bundled Node runtime even if Node.js is not installed system-wide).
   - **macOS / Linux**: Run **`./dsh-sos.sh`** in your terminal (or `node dsh-sos.mjs`).
3. Your browser opens the local dashboard automatically — run a full diagnostic scan and apply safe 1-click fixes.

---

## 2. Symptom → How DSH SOS Fixes It

| Symptom | Common Root Causes | How DSH SOS Resolves It |
| :--- | :--- | :--- |
| **DSH crashes on launch or hangs on a white screen after installing plugins** | Dangling `link:` / broken junction, missing entry file, `web boot: N entry did not activate`, hidden plugin conflicts | Detects broken bundles and removes only dead symlinks (never deletes source code); for mysterious white screens, runs an **`O(log N)` Plugin Bisect Wizard** to pinpoint and quarantine only the culprit |
| **All workspaces & conversation history "disappeared"** | `DSH_HOME` path drift, split `.dsh` data folders, UTF-8 BOM or corrupt JSON in `workspace.json`, unindexed sessions | Detects multiple `.dsh` homes and generates a pinned launcher; strips UTF-8 BOM losslessly; restores verified backups from `storages/_backup`, or scans `sessions/` on disk to rebuild the index |
| **Broken after an official DSH update** | Stale core symlinks left behind, broken dependencies, plugin `peerDependencies` mismatch, dead entries in `cordis.patch.yml` | Cleans broken core symlinks; runs bundled `pnpm install` with real-time progress streaming; scores plugin compatibility online to upgrade/downgrade in batch; surgically removes dead YAML entries while preserving all comments |
| **Web search / fetch tool conflict errors** | Multiple search/fetch plugins triggering `WEB_PROVIDER_AMBIGUOUS` | Detects conflicting providers and locks `searchProvider` / `fetchProvider` in `cordis.patch.yml` with one click |
| **Hard to search, inspect, or safely clean up sessions** | Conversations are compressed in multi-frame zstd logs; deleting folders manually breaks indexes | Built-in multi-frame zstd decoder for full latest-turn preview, active-write protection, soft-delete to `_trash`, and 1-click restore |
| **Cryptic crash logs — unclear which plugin broke DSH** | Opaque desktop stack traces with no clear link to recent plugin operations | On-demand **Lightweight AI Triage Agent** (sanitized before sending) produces clear root-cause explanations and allowlisted safe repair actions |

---

## 3. Core Capabilities

- **🩺 Deterministic Local Diagnostics & 1-Click Repairs**: 7 built-in health checks covering `DSH_HOME` drift, workspace storage integrity, profile dependencies, `cordis.patch.yml` syntax & dead entries, plugin compatibility, crash-log correlation, and runtime integrity (100% offline, zero cost).
- **🎯 White-Screen Plugin Bisect Wizard**: Automatically splits third-party plugins in half across restarts to isolate the exact offending plugin in `O(log N)` steps, then quarantines only the culprit while restoring all innocent plugins.
- **🧩 Plugin Compatibility Scorer & Batch Version Switcher**: Evaluates `peerDependencies` offline, queries npm online for best-matching versions, streams live NDJSON install progress, and automatically rolls back the entire batch on failure.
- **💬 Session Manager & Safe Trash**: Search/filter conversations, decode multi-frame zstd logs, remount unindexed sessions, and soft-delete with active-write protection, trash restore, and purge.
- **🤖 On-Demand Lightweight AI Analysis**: Offline by default; only runs when explicitly triggered, reading your local DeepSeek key or any OpenAI-compatible endpoint to explain crashes and propose allowlisted repairs.
- **⏱️ Automatic Snapshots & 1-Click Rollback**: Automatically deduplicates **Last Known Good** snapshots on normal DSH startup, and forces a `pre-repair` snapshot before every single repair action.

---

## 4. Dual-Mode Architecture (Always-On Guardian + Offline Rescue)

- **Normal Mode (DSH Host Plugin)**: Zero external npm dependencies and no tight coupling to internal DSH frontend UI services — will never block `web boot` across DSH upgrades. Quietly records deduplicated known-good snapshots on startup and syncs the latest standalone `dsh-sos/` kit into active workspaces.
- **Emergency Mode (Single-File Offline Rescue)**: All logic and UI assets are bundled into one zero-dependency file (`dsh-sos.mjs`). Even if DSH is completely broken, offline, or the system has no global Node installation, you can launch it standalone.

---

## 5. Installation

### Option 1: Standalone Offline Rescue Kit (Zero Setup, Best for Emergencies)

Download `dsh-sos-v0.5.0.zip` from [GitHub Releases](https://github.com/TTAN-SANN/dsh-sos/releases), extract it anywhere, and double-click `DSH-SOS.bat` (or run `./dsh-sos.sh` on macOS / Linux). You can also share the folder directly with friends whose DSH won't open.

Or launch directly with `npx` if Node.js is already installed:

```bash
npx dsh-sos
```

### Option 2: Install from npm as a DSH Guardian Plugin

Add `"dsh-sos": "^0.5.0"` to `dependencies` and `"dsh-sos"` to `dsh.profile.bundles` in `~/.dsh/profiles/desktop/package.json` (Windows: `C:\Users\<username>\.dsh\profiles\desktop\package.json`), run `pnpm install`, and restart DSH.

### Option 3: Local Development Mount

1. Clone this repository locally:
   ```bash
   git clone https://github.com/TTAN-SANN/dsh-sos.git
   ```
2. Add a `link:` dependency in your profile's `package.json`:
   ```json
   "dependencies": {
     "dsh-sos": "link:<your-clone-path>/dsh-sos"
   }
   ```
   > Replace `<your-clone-path>/dsh-sos` with your actual local path (e.g., Windows `link:C:/path/to/dsh-sos`, macOS / Linux `link:/path/to/dsh-sos`).
3. Add `"dsh-sos"` to `dsh.profile.bundles` in the same `package.json`, then restart DSH.

---

## 6. CLI Usage

```bash
# Launch the local visual rescue dashboard (default)
node dsh-sos.mjs --web

# Run local rule-based diagnostics in terminal (offline, zero cost)
node dsh-sos.mjs --diagnose

# Include `dsh --dump-config` dry-run validation
node dsh-sos.mjs --diagnose --dry-run

# Run diagnostics and apply all safe lossless repairs automatically
node dsh-sos.mjs --auto-safe

# Run lightweight sanitized AI triage agent
node dsh-sos.mjs --agent --symptom "Crashes on launch after official update"

# Manage snapshots: list / create / rollback latest pre-repair snapshot
node dsh-sos.mjs --snapshots
node dsh-sos.mjs --snapshot
node dsh-sos.mjs --rollback
```

Common flags: `--profile <name>`, `--dsh-home <path>`, `--port <num>`, `--no-open`, `--json`.

---

## 7. Optional Configuration & Environment Variables

### Plugin Config (`cordis.patch.yml`)

```yaml
- id: dsh-sos
  name: dsh-sos
  config:
    autoSnapshot: true
    autoExportToWorkspace: true
    workspaceFolderName: dsh-sos
```

### Environment Variables (Optional)

| Variable | Description |
| :--- | :--- |
| `DSH_HOME` | Override DSH home directory (defaults to `~/.dsh`) |
| `DSH_SOS_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | API key for on-demand AI triage (auto-reads `$DSH_HOME/.credentials.yaml` if unset) |
| `DSH_SOS_BASE_URL` / `DSH_SOS_MODEL` | Custom OpenAI-compatible API endpoint and model name |
| `DSH_SOS_REGISTRY` | Custom npm registry for online plugin compatibility checks |

---

## 8. Security & Privacy

Safety boundaries and full reversibility are first-class guarantees in DSH SOS:

- **Mandatory Pre-Repair Snapshots & Non-Destructive Cleanup**: Every write action automatically creates a rollbackable `pre-repair` snapshot first. Broken-bundle cleanup removes only dead symlinks and manifest entries — never real plugin source directories or `sessions/` data (session deletion defaults to `_trash` with active-write protection).
- **Local-Only Binding & CSRF Protection**: The Web UI binds strictly to `127.0.0.1` on a random port, and every `/api/*` call enforces a per-session random `X-SOS-Token` CSRF header.
- **Strict Path Boundary Enforcement**:
  - Profile names are validated against `/^(?!.*[. ]$)[\w.-]+$/`, blocking `../..`, slashes, `.`/`..`, and Windows trailing dot/space path tricks.
  - `strip_bom`, `restore_workspace_backup`, `rollbackSnapshot`, and symlink cleanup enforce containment via `path.relative` + `fs.realpathSync` (blocking sibling-prefix bypasses such as `.dsh-evil` and symlink escapes), and workspace restores validate the JSON schema before writing.
- **Complete Audit Logging**: Every repair outcome — including validation failures, security rejections, and exceptions — is logged via `finalize` into `$DSH_HOME/dsh-sos/sos.log` (automatically redacted and size-rotated).
- **Transparent AI Redaction**:
  - Local diagnostics and all 1-click repairs run **100% offline with zero outbound network requests**.
  - Outbound calls occur only when you explicitly invoke the AI triage agent. Before sending, local paths, API keys / Bearer tokens, and common chat payload fields in crash logs (`user/assistant/message` lines, `prompt`, `reasoning`, `messages`, long `content`) are automatically redacted, and `sessions/` conversation files are **never** read or uploaded.
  - *Honest caveat*: Crash logs themselves may still contain unstructured runtime context snippets; in highly sensitive environments, please review the redacted log in the Logs tab before invoking AI analysis.

To report a security issue privately, please see [SECURITY.md](./SECURITY.md).

---

## 9. Platform Support & Testing Status

- **Windows**: Fully verified on real machines (DSH Desktop + CLI + offline `DSH-SOS.bat`).
- **macOS / Linux**: Core functionality passes automated CI tests across Windows / Linux / macOS × Node 20 / 22 / 24, but has **not yet been verified on real DSH macOS/Linux desktop installs (Beta)**. Feedback and path/script reports are very welcome via our [Platform Feedback Issue Form](https://github.com/TTAN-SANN/dsh-sos/issues/new?template=platform_feedback.yml).

---

## 10. Upgrading from Legacy `dsh-doctor` / `dsh-rescue`

- **Copy-Only Data Migration**: On first launch, `dsh-sos` automatically copies and merges snapshots, quarantine records, bisect state, and logs from `$DSH_HOME/dsh-doctor/` into `$DSH_HOME/dsh-sos/` without ever deleting anything in the legacy folder.
- **Safe Legacy Kit Retirement**: When syncing `dsh-sos/` to workspaces, old generated scripts inside legacy `dsh-rescue/` folders are automatically removed (preventing accidental execution of older versions), any personal files are preserved, and a migration notice (`已迁移到_dsh-sos.txt`) is left behind.

---

## 11. Feedback & Local Development

- **Bugs & Ideas**: Open an issue via [GitHub Issues](https://github.com/TTAN-SANN/dsh-sos/issues/new/choose) (please use the built-in **"Copy Redacted Report"** button before sharing logs).
- **Build & Test Locally**:
  ```bash
  npm run build   # Bundle zero-dependency standalone lib/rescue/dsh-sos.mjs
  npm test        # Build and run all 16 unit tests
  ```

---

## 12. Author & Acknowledgments

- **Author / Maintainer**: [TTAN-SANN](https://github.com/TTAN-SANN)
- **AI-Assisted Development**: Designed and tested by `TTAN-SANN`, developed with assistance from **Antigravity** (Google DeepMind AI coding assistant).
- **License**: [MIT License](./LICENSE)
