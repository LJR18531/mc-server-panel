# MC Server Panel (Zero-Dependency Node.js)

[简体中文](README.md) ｜ **English**

[![Version](https://img.shields.io/badge/version-0.9beta-blue.svg)](#)
[![License](https://img.shields.io/badge/license-MITNC--1.0-red.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-3c873a.svg)](#requirements)
[![GitHub Stars](https://img.shields.io/github/stars/LJR18531/mc-server-panel?style=social)](https://github.com/LJR18531/mc-server-panel)

A local management panel for Minecraft Java servers: **zero npm dependencies**, one Node.js process and one single-page UI covering server operations, player management, worlds & backups, mod management, security checks and API self-tests. Run it from source with Node.js or use the portable packages.

- GitHub: https://github.com/LJR18531/mc-server-panel
- Issues & requests: https://github.com/LJR18531/mc-server-panel/issues
- Read [Security Notes](#security-notes) before exposing the panel. Some advanced detection content is closed-source; see [Closed-Source Detection Content & Access](#closed-source-detection-content--access).

## Table of Contents

- [Features](#features)
- [Supported Server Types & Versions](#supported-server-types--versions)
- [Quick Start](#quick-start)
- [Configuration](#configuration)
- [Reverse Proxy & Subpath Deployment](#reverse-proxy--subpath-deployment)
- [Deployment Detection & Auto-Start](#deployment-detection--auto-start)
- [Worlds, Backups & Recovery](#worlds-backups--recovery)
- [Item Icons & Names](#item-icons--names)
- [Closed-Source Detection Content & Access](#closed-source-detection-content--access)
- [Security Notes](#security-notes)
- [Self-Test & Development](#self-test--development)
- [License](#license)

## Features

| Area | Capabilities |
|---|---|
| Live operations | Overview dashboard, CPU/memory/disk/uptime, process control & watchdog, startup command, live logs with auto-filtering, chat/command audit, usage dashboard |
| Server configuration | Auto-detect server type/version, one-click RCON setup (built-in RCON for dedicated servers; automatic plugin install/config completion for proxies), visual editor for 35 common settings (difficulty, gamemode, whitelist, view distance, performance, resource packs), confirm-before-save, risk warnings and snapshot rollback |
| Player management | Online players, inventories/ender chests with item icons and localized names, item give, teleport & bots wizard, login password management, identities, visit records, bans/temporary bans, allowlists |
| Worlds & backups | First-person block rendering view, live world viewer, multi-world discovery, full backups, lock/notes/restore drill/filtering, retention policies, scheduled jobs, FastBack snapshots |
| Mod management | Installed mods, install history & one-click rollback, health checks, jar fingerprints, Modrinth/CurseForge sources, client pack comparison |
| Security & notifications | Security checks, audit log, threshold alerts, Discord/DingTalk/Feishu/custom webhook/email notifications, reverse proxy & HTTPS guidance, API self-test |
| UI & UX | Low-saturation blue-gray glass style, dark/light/system themes, power-save & compact modes, `Ctrl+K` command palette, `Alt+R` refresh, back-to-top, shortcut help, accessibility |

Convenience details:

- `Alt+R` or the header Refresh button reloads the current page; changing pages scrolls back to top.
- New **Server Configuration** page: auto-detects the server and sets up / opens RCON with one click; edit difficulty, gamemode, player limit, view distance, whitelist, online mode, resource packs and more through a form instead of hand-editing `server.properties`; changes are listed for confirmation and snapshotted before writing.
- `Ctrl+K` command palette supports multi-keyword AND search and remembers recent pages/actions.
- Backup rows have a direct **Drill** button; live-log filtering applies automatically after typing.
- Long descriptions and hints are tucked into tooltips / two-line hints; switch between compact and detailed modes.

## Supported Server Types & Versions

### Server software

| Category | Supported server software |
|---|---|
| Modded | NeoForge, Forge, Fabric, Quilt, Sponge, Canvas (Fabric-based) |
| Plugin / Bukkit family | Paper, Purpur, Pufferfish, Folia, Leaf, Leaves, Gale, Spigot, Bukkit |
| Hybrid | Mohist, Arclight, Magma, Plazma, CatServer, Banner, Crucible |
| Proxy | Velocity, BungeeCord, Waterfall |
| Bedrock | Nukkit / PowerNukkitX, PocketMine-MP (basic type detection only; Java-only features do not apply) |
| Vanilla | Vanilla |

The panel identifies server software from root marker files, `mods/` / `plugins/`, `config/` and jar names (even when the launch jar is renamed). RCON: **all dedicated servers, including Bukkit-family forks and hybrids, have built-in RCON**; Velocity/BungeeCord proxies have no `server.properties` and need a proxy RCON plugin. Use the **Server Configuration** page for one-click RCON setup: dedicated servers get `enable-rcon`, a free port and a random password; Velocity proxies automatically install or complete the YAML config for Velocircon / Velocity-rcon. Passwords are never echoed back.

### Minecraft version adaptation

The panel recognizes and adapts to **Minecraft 1.8–1.21.x and 26.x** servers:

- **Multi-source version detection**: `serverVersion` / `MC_PANEL_MC_VERSION` → `logs/latest.log` (NeoForge, Forge, Fabric, Paper family, legacy Bukkit/Spigot `(MC: x)` lines) → `logs/debug.log` → `libraries/net/minecraft/server` → `version.json` → server jar `version.json` / manifest.
- **Version-aware Java checks**: `/api/java` and the pre-start warning compare the detected Minecraft version with the minimum Java requirement:

  | Minecraft version | Minimum Java |
  |---|---|
  | 26.x | 25 |
  | 1.20.5 – 1.21.x | 21 |
  | 1.18 – 1.20.4 | 17 |
  | 1.17.x | 16 |
  | ≤ 1.16.5 | 8 |

  Proxy servers use their own runtime requirements (Velocity: Java 21; BungeeCord/Waterfall: Java 17). Official server documentation is authoritative; the panel only warns and never blocks startup. Set `MC_PANEL_JAVA` to point to the right Java binary.
- **Both player-data layouts**: legacy / 1.16–1.21 `world/playerdata`, `world/advancements`, `world/stats` and 26.x `world/players/{data,advancements,stats}` share the same enumeration logic. World folders follow `level-name` and sibling multi-world directories are discovered automatically.
- **Broader startup-jar detection**: startup scripts (`start.bat` / `start.sh` / `run.sh`) and custom `startCommand` take priority; otherwise the panel picks jars for modded, plugin, hybrid, proxy and Bedrock software. If nothing matches, it says so and lets you set the command and Java heap in Settings.
- **Java runtime fallback**: Process Control shows the detected Minecraft version, active `javaBin()` version, required Java version for that Minecraft version, and other local Java installations.
- **Proxy RCON guide**: Settings and the Server Configuration page list plugin options such as Velocircon, Velocity-rcon and Bungeecord RCON, with one-click automatic setup for supported plugins (BungeeCord's SpigotMC resource must be downloaded manually).

> Feature availability also depends on each mod/loader's own version support. If no startup script or jar can be identified, set a custom startup command in Settings.

## Quick Start

### Requirements

- **Node.js 18+** (`fs.statfsSync` / `crypto.scryptSync` are required).
- **Post-quantum features (ML-KEM-768 / ML-DSA-65) require Node 24 + OpenSSL 3.5**; Node 18/20 fall back automatically and state so on the Security page. Portable packages bundle Node 24.
- The panel and the game server must run on the same machine (the panel listens on `127.0.0.1` by default).

### Three steps

1. Extract the source package (or a portable package). Placing it next to the server directory is convenient but not required.
2. Start:
   - Windows: double-click `start.bat`.
   - Linux / macOS: `./start.sh`.
   - Or specify the server directory manually:
     ```bash
     node server-panel.js --server /path/to/server
     ```
3. Open `http://127.0.0.1:8899`. On first visit, set the administrator password; later browser sessions must log in.

### Portable packages

| Package | Platform | Usage | Contents |
|---|---|---|---|
| `mc-server-panel-v<ver>-win-x64-portable.zip` | Windows x64 | Extract → double-click `start.bat` | Panel files + signed Node `runtime\node.exe` |
| `mc-server-panel-v<ver>-win-x64-sea.zip` | Windows x64 | Extract → double-click `mc-panel.exe` | Panel files + SEA-injected `mc-panel.exe` |
| `mc-server-panel-v<ver>-linux-x64-portable.tar.gz` | Linux x64 | `tar -xzf … && ./start.sh` | Panel files + `runtime/node` (not long-term tested on a real Linux machine at build time) |

**Do not copy the exe alone**: the adjacent `ui.html`, `server-panel.js`, `zip-lite.js` etc. are the panel itself. Unsigned executables may trigger SmartScreen or antivirus warnings; review the source or sign the binary for distribution.

Build from source:

```bash
node pack-nonode.js            # Windows portable + SEA package
node pack-nonode.js --linux    # add Linux package
```

Building requires `build-tools/node_modules/postject` (SEA injection tool, not needed at runtime). The SEA internal Node version must match the injected `node.exe`.

## Configuration

Everything is optional; missing values are auto-detected. The recommended way is **Settings → Panel directories** in the UI: pick folders with Browse, save, and changes apply to the current process immediately (no restart). Each value shows its source; `--server` and `MC_PANEL_SERVER` take precedence over the config file and require a restart to change from the UI.

Example: `panel.config.example.json`.

| Field | Purpose | Default / fallback |
|---|---|---|
| `serverDir` | Server directory | `--server` > `MC_PANEL_SERVER` > sibling `server/` > scan |
| `backupDir` | Backup storage | `<server-name>-backups` outside the server dir; existing `../backups` is reused |
| `worldDir` | Main world directory (contains `level.dat`) | Resolved from `level-name` and disk layout (also recognizes `worlds/`) |
| `extraWorldDirs` | Extra world directories (array or semicolon string) | Scans sibling folders and `worlds/` (only folders with `level.dat`) |
| `clientPackDirs` | Client pack `mods` directories (array or semicolon string) | Detected from subdirectories containing `mods/*.jar` |
| `host` / `port` | Listen address / port | `127.0.0.1` / `8899` |
| `extraHosts` | Allowed Host names/domains (array or semicolon string) | `127.0.0.1` / `localhost` / listen address |
| `basePath` | Reverse-proxy subpath prefix, e.g. `/mcpanel` (`--base`) | Empty (root only) |
| `serverVersion` | Manual Minecraft version, e.g. `26.3` / `1.21.4` | Auto-detected; used for mod compatibility and Java requirement checks |
| `startCommand` | Command used by Start Server (editable in Settings immediately) | `start.bat` / `start.sh` / `run.sh` → launch jar → explicit unknown message |
| `javaXmx` | Max heap for fallback `java -jar` launch | `4G` |
| `backupKeep` | Retention count for unlocked `world-*.tar.gz` (1–50) | `6`; locked backups are never auto-deleted |
| `logKeep` | Old log retention count (1–100) | `5`; `latest.log` / `debug.log` are always kept |
| `openBrowser` | Whether to open a browser at startup | `auto`: only on first run; `true` always; `false` never |
| `title` | Page title | Generic title |
| `assetJar` | Client jar used to extract item icons | Affects only Rebuild Item Assets |
| `mcHome` | Client `.minecraft` directory for localized item names | Derived from `assetJar`, then `%APPDATA%\.minecraft` |
| `autoRebuildAssets` | Rebuild item assets after mod install/rollback/delete/toggle | `true`; disable with `MC_PANEL_AUTO_ASSETS=0` |
| `curseforgeApiKey` | CurseForge API key for external mod search | Empty = only Modrinth enabled |

Common environment variables:

| Variable | Purpose |
|---|---|
| `MC_PANEL_NO_BROWSER=1` | Do not open a browser automatically |
| `MC_PANEL_TOKEN=<64-char hex>` | Fixed API token for scripts (legacy 32-char hex accepted) |
| `MC_PANEL_PASSWORD_FILE=/path` | Password file for unattended deployments (safer than `MC_PANEL_PASSWORD`) |
| `MC_PANEL_PASSWORD` | Only for local `--reset-password` and similar flows |
| `MC_PANEL_SERVER=/path` | Server directory |
| `MC_PANEL_MC_VERSION=26.3` | Manual Minecraft version |
| `MC_PANEL_JAVA=/path/to/java` | Java binary for startup and checks |
| `MC_PANEL_HOSTS=lan.example.com` | Extra allowed Host names |
| `MC_PANEL_START='java -Xmx6G -jar server.jar nogui'` | Startup command |
| `MC_PANEL_BASE=/mcpanel` | Reverse-proxy subpath prefix |
| `MC_PANEL_CURSEFORGE_KEY=...` | CurseForge API key |
| `MC_PANEL_AUTO_ASSETS=0` | Disable automatic item-asset rebuilds |

## Reverse Proxy & Subpath Deployment

The UI needs no configuration: the prefix is inferred from `location.pathname`, so `/mcpanel/` requests go to `/mcpanel/api/...`. Only proxy style B requires `basePath`:

```nginx
# Style A: trailing slash in proxy_pass strips the prefix
location /mcpanel/ {
  proxy_pass http://127.0.0.1:8899/;
  proxy_set_header Host mc.lan:8899;   # actual host:port; add it to extraHosts
}
```

```nginx
# Style B: no trailing slash; the panel must know the prefix
location /mcpanel/ {
  proxy_pass http://127.0.0.1:8899;
  proxy_set_header Host mc.lan:8899;
}
# Start with --base /mcpanel (or basePath / MC_PANEL_BASE)
```

Caddy works the same way: `handle_path` is style A (strips prefix); `handle` is style B (needs `basePath`).

- With `basePath` set, bare paths like `/api/status` still work (intentional compatibility with style A). Prefix matching requires the full segment + `/`.
- The UI header shows the configured prefix or that the proxy stripped it.
- If the proxy forwards the visitor `Host`, add that domain to `extraHosts`; otherwise DNS-rebinding protection returns 403.
- Terminate HTTPS at the proxy; no need to bind the panel to `0.0.0.0`.

## Deployment Detection & Auto-Start

The panel detects its environment (Windows/macOS/Linux, container runtime, root, listen address, subpath) and shows it under Process Control → Deployment.

For auto-start, click **Generate panel auto-start config** on the Process Control page (the panel generates text only and **never writes system directories itself**):

- **Linux (systemd)**: save as `/etc/systemd/system/mc-panel.service`, then `sudo systemctl daemon-reload && sudo systemctl enable --now mc-panel`.
- **Windows Task Scheduler**: run the generated `schtasks /Create ...` in an elevated PowerShell or import the XML; use `/SC ONSTART` and "Run whether user is logged on or not" for boot-time start.

Because the panel and server share a machine, autostarting the panel makes the server reachable at any time.

## Worlds, Backups & Recovery

- **Multi-world discovery**: main world resolves via `level-name` → `SERVER_DIR/<name>` → `worlds/<name>`; other worlds are scanned from siblings and `worlds/`/`levels/`. Only directories with `level.dat` count; backup dirs, `config/`, `libraries/` are skipped, and `DIM-1`/`DIM1` inside a world are not counted twice.
- **Full backup**: all worlds are packed into one `tar.gz` preserving layout, with a `<name>.json` manifest listing included worlds; legacy backups without a manifest are reported as unknown.
- **Retention & locking**: unlocked backups keep the latest 6 by default (adjustable 1–50); lock important backups with a note (up to 120 chars) — locked backups are never auto-deleted and do not consume retention slots. Unlocked backups can be deleted manually after filtering; after lowering the limit, **Trim excess backups** previews before deleting.
- **Restore drills**: manual and scheduled drills record each archive as verified or failed. Each row has a Drill button; filters (all/verified/failed/none), lock state and filename/note search combine and are remembered per browser.
- **Old log cleanup**: a scheduled job trims old files in `logs/` using `logKeep` (default 5, range 1–100), always keeping `latest.log` / `debug.log`.
- **FastBack snapshots**: one git repository per world, keeping 6 snapshots per world, pruned per world without shell string concatenation.
- **Cross-world profiles**: offline player data, bot leftovers, login data and stats span all worlds and support both legacy `playerdata`/`stats` and 26.x `players/{data,stats}` layouts.
- **Not supported**: worlds stored in databases/remote storage, or a single world split into non-standard scattered folders. Use `worldDir` / `extraWorldDirs` to point the panel manually.

## Item Icons & Names

Inventory and give-page icons come from offline `item-assets` (models/textures/lang files scanned from the client jar and mod jars). Rebuilt automatically after mod changes (can be disabled), manually via **Rebuild Item Assets** (about 2–4 minutes) or `node build-item-assets.js [client-jar]`.

- Localized names come from the client asset index: look up `.minecraft/assets/indexes` upward from `assetJar` (or `mcHome`) and read `zh_cn.json`, falling back to `en_us`; search matches Chinese names, English names and item IDs.
- Strict inclusion rules: item definition, recipe output, or both an item model and a localized name; nameless model variants like `bow_pulling_0` or `clock_00` are excluded.
- Named items with no texture are listed explicitly instead of silently disappearing.

## Closed-Source Detection Content & Access

> [!IMPORTANT]
> This repository contains the **panel core, basic management features and general detection framework**. Some important detection content — such as advanced security-check rules, signature/feature libraries, specialized detection packs and their enhanced detection logic — is **closed-source** and is **not** covered by the MITNC-1.0 license applied to this repository.

To request access or integration, open a GitHub Issue:

1. Open a pre-titled request: [Submit a "Detection Access Request" issue](https://github.com/LJR18531/mc-server-panel/issues/new?title=%5BDetection%20Access%20Request%5D)
2. Or browse existing issues: https://github.com/LJR18531/mc-server-panel/issues
3. Include: intended use (private/public/commercial), server software and Minecraft version, loader/proxy, requested detection modules, deployment scale and a contact method.
4. Never paste passwords, API tokens, player private data or unsanitized logs in an issue.

**Contact**

- GitHub Issues: https://github.com/LJR18531/mc-server-panel/issues
- GitHub: [@LJR18531](https://github.com/LJR18531) (Issues preferred for tracking)
- After review, we will provide the agreed detection content, integration method and license scope; closed-source detection content is not distributed with the public repository.

## Security Notes

- **Listens on `127.0.0.1` by default.** Binding `0.0.0.0` lets the panel issue arbitrary server commands. If you expose it, add the real domain to `extraHosts` and put it behind an HTTPS + authenticated reverse proxy.
- The admin password is stored only as a scrypt-derived value in `panel.auth.json`. Change it in Settings (requires current password); all sessions are invalidated afterward.
- Forgotten password recovery is local-only: `MC_PANEL_PASSWORD=new-password node server-panel.js --reset-password` (or `MC_PANEL_PASSWORD_FILE=/path`). Weak passwords are rejected with exit code 2; all sessions are invalidated on success.
- First-time password setup is local-only (`127.0.0.1` / `::1`); non-local setup requests return 403.
- Rate limiting and lockouts are bucketed per source IP (never trusting spoofable `X-Forwarded-For`): 30 bad credentials/minute → 60-second lock; read APIs 150/10s, write APIs 40/10s, plus per-action quotas.
- Session cookies are HttpOnly + SameSite=Strict and expire on panel restart; 8 consecutive wrong passwords lock login for 10 minutes.
- Treat `panel.token` like an SSH private key: never commit it or paste it into screenshots.
- The panel does not restart the game server for you; secrets such as RCON passwords never appear in API responses or pages (covered by self-tests).

## Self-Test & Development

```bash
node selftest.js
```

The self-test treats the panel as an external client and checks auth ordering, rate limits, CSRF, path traversal, secret masking, theme contrast, page/CSS rules, server type/version detection, Java version adaptation, backups and disk logic, etc. **Currently 711 checks** (a few environment-dependent items are honestly skipped). A fresh install should finish with 0 failures; after changing panel code, run `node selftest.js` and add an entry at the top of `CHANGELOG.md`.

## License

**MIT + NO CLAUDE License (MITNC-1.0)**, full text in [LICENSE](LICENSE): excludes Anthropic, PBC and its affiliates, employees/agents acting on its behalf, and Claude, Claude Code, ClaudeBot and similar products; all other persons and entities (including other AI models and services) may freely use, modify, distribute and commercialize it. Excluded parties receive no license (including text and data mining).

MITNC is a **source-available** license, not an OSI-approved open-source license. Third-party dependencies and upstream code keep their own licenses. **Closed-source detection content is not part of this repository and is outside the MITNC-1.0 grant**; request access via [Closed-Source Detection Content & Access](#closed-source-detection-content--access).

---

[简体中文](README.md) ｜ **English** ｜ [GitHub](https://github.com/LJR18531/mc-server-panel)
