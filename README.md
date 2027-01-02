# MC 服务器管理面板（零依赖 Node）

**简体中文** ｜ [English](README.en.md)

[![Version](https://img.shields.io/badge/version-0.9beta-blue.svg)](#)
[![License](https://img.shields.io/badge/license-MITNC--1.0-red.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-3c873a.svg)](#要求)
[![GitHub Stars](https://img.shields.io/github/stars/LJR18531/mc-server-panel?style=social)](https://github.com/LJR18531/mc-server-panel)

给 Minecraft Java 服务端用的本地管理面板：**零 npm 依赖**，一个 Node 进程 + 单页界面，覆盖服务器运维、玩家管理、世界与备份、模组管理、安全体检与接口自检。可以装 Node 跑源码，也可以用免安装包直接双击启动。

- GitHub：https://github.com/LJR18531/mc-server-panel
- 反馈与申请：https://github.com/LJR18531/mc-server-panel/issues
- 使用前请阅读 [安全须知](#安全须知)；部分高级检测内容不开源，获取方式见 [闭源检测内容与获取](#闭源检测内容与获取)。

## 目录

- [功能一览](#功能一览)
- [支持的服务端与版本](#支持的服务端与版本)
- [快速开始](#快速开始)
- [配置](#配置)
- [反向代理与子路径部署](#反向代理与子路径部署)
- [部署形态与开机自启](#部署形态与开机自启)
- [世界、备份与恢复](#世界备份与恢复)
- [物品贴图与名称](#物品贴图与名称)
- [闭源检测内容与获取](#闭源检测内容与获取)
- [安全须知](#安全须知)
- [自检与开发](#自检与开发)
- [许可](#许可)

## 功能一览

| 模块 | 主要能力 |
|---|---|
| 实时运维 | 状态总览、CPU/内存/磁盘/运行时长、进程控制与看门狗、启动命令、实时日志与关键字自动过滤、聊天与指令审计、用量看板 |
| 服务器配置 | 自动识别服务端与版本、一键配置/打开 RCON（专用服内置、代理端自动安装/补全插件配置）、可视化设置难度/模式/白名单/视距/性能/资源包等 35 项常用配置、保存前确认、危险项提醒、快照回滚 |
| 玩家管理 | 在线玩家、背包/末影箱（物品贴图 + 中文名）、物品发放、传送与假人向导、登录密码管理、身份与名字、访问记录、封禁/临时封禁、名单管理 |
| 世界与备份 | 第一人称方块视角渲染、世界实时浏览、多世界发现、整包备份、锁定/备注/演练/筛选、保留策略、定时任务、FastBack 快照 |
| 模组管理 | 已装模组列表、安装记录与一键回滚、健康体检、jar 指纹、Modrinth/CurseForge 外部源、客户端整合包对比 |
| 安全与通知 | 安全体检、审计日志、阈值告警、Discord/钉钉/飞书/自定义 Webhook/邮件通知、反向代理与 HTTPS 提示、接口自检 |
| 界面体验 | 低饱和蓝灰玻璃风格、深色/浅色/跟随系统、省电模式、简洁模式、`Ctrl+K` 命令面板、`Alt+R` 刷新、回到顶部、快捷键帮助、无障碍 |

常用操作更顺手：

- 顶栏「刷新」或 `Alt+R` 重新装载当前页数据；切换页面自动回到顶部；长页面滚动后显示「回到顶部」。
- 新增「服务器配置」页：自动识别当前服务端并一键配置/打开 RCON，难度、游戏模式、人数、视距、白名单、正版验证、资源包等直接改表单，不用手改 `server.properties`；保存前会列出旧值 → 新值确认并自动留快照。
- `Ctrl+K` 命令面板支持空格分隔多关键词、记住最近使用的页面与动作，可直达刷新、清理超限备份、恢复演练、简洁模式等动作。
- 备份列表每行可直接「演练」；实时日志关键字过滤输入后自动生效。
- 界面说明与长提示默认收进两行/悬停提示，可切换简洁/详细模式。

## 支持的服务端与版本

### 服务端类型

| 类别 | 已支持的服务端 |
|---|---|
| 模组端 | NeoForge、Forge、Fabric、Quilt、Sponge、Canvas（Fabric 系） |
| 插件端 / Bukkit 系 | Paper、Purpur、Pufferfish、Folia、Leaf、Leaves、Gale、Spigot、Bukkit |
| 混合端 | Mohist、Arclight、Magma、Plazma、CatServer、Banner、Crucible |
| 代理端 | Velocity、BungeeCord、Waterfall |
| 基岩版 | Nukkit / PowerNukkitX、PocketMine-MP（基础类型识别；Java 专属功能不适用） |
| 原版 | Vanilla |

面板会结合根目录特征文件、`mods/` / `plugins/`、`config/` 与 jar 文件名识别服务端类型（jar 被改名也能按特征文件判断）。RCON 口径：**除代理端外，专用服（包括 Bukkit 系与混合端）都走内置 RCON**；Velocity/BungeeCord 代理端没有 `server.properties`，需要对应 RCON 插件。到「服务器配置」页点一次按钮即可自动识别并配置/打开 RCON：专用服写入 `enable-rcon`、空闲端口和随机密码；Velocity 会自动安装或补全 Velocircon / Velocity-rcon 的 YAML 配置；密码不会回显。

### 不同 Minecraft 版本的适配

面板对 **Minecraft 1.8–1.21.x 与 26.x 系列** 服务端做版本识别与兼容适配，持续补充新版本与旧版布局：

- **版本识别多路兜底**：`serverVersion` 配置 / `MC_PANEL_MC_VERSION` 环境变量 → `logs/latest.log`（NeoForge、Forge、Fabric、Paper 系，兼容旧版 Bukkit/Spigot 的 `(MC: x)` 行）→ `logs/debug.log` → `libraries/net/minecraft/server` → `version.json` → 服务端 jar 内的 `version.json` / 清单。
- **按版本校验 Java**：`/api/java` 与启动前软校验会结合识别到的 Minecraft 版本给出最低 Java 要求：

  | Minecraft 版本 | 最低 Java |
  |---|---|
  | 26.x | 25 |
  | 1.20.5 – 1.21.x | 21 |
  | 1.18 – 1.20.4 | 17 |
  | 1.17.x | 16 |
  | ≤ 1.16.5 | 8 |

  代理端单独按自身运行时检查（Velocity 需要 Java 21；BungeeCord/Waterfall 需要 Java 17）。实际版本要求以对应服务端官方说明为准，面板做提示而不拦截启动；可用 `MC_PANEL_JAVA` 指定正确的 Java。
- **两代存档布局都认**：旧版 / 1.16–1.21 的 `world/playerdata`、`world/advancements`、`world/stats` 与 26.x 的 `world/players/{data,advancements,stats}` 共用同一套枚举逻辑；世界目录按 `level-name` 查找，也自动发现同级多世界目录。
- **启动识别覆盖更多服务端**：优先使用 `start.bat` / `start.sh` / `run.sh` / 自定义 `startCommand`；否则自动识别多种模组端、插件端、混合端、代理端与基岩版 jar。仍认不出时会在设置页如实提示，可在「设置 → 启动服务器的方式」直接填写启动命令与 Java 最大堆。
- **Java 运行时兜底**：「进程控制」页会显示识别到的 Minecraft 版本、当前 `javaBin()` 版本、按版本计算的所需 Java 版本，以及本机其它 Java 路径，方便设置 `MC_PANEL_JAVA`。
- **代理端与各版本 RCON 指引**：设置页与「服务器配置」页的 RCON 卡片会按代理端/专用服给出对应说明和插件清单（如 Velocircon、Velocity-rcon、Bungeecord RCON），并支持一键自动配置（BungeeCord 的 SpigotMC 资源需手动下载）。

> 说明：不同加载器/模组的可用功能仍受其自身版本支持范围约束；如果启动目录既没有启动脚本也无法识别启动 jar，请在设置页手动填写启动命令。

## 快速开始

### 要求

- **Node.js 18 以上**（用到 `fs.statfsSync` / `crypto.scryptSync`）。
- **后量子功能（ML-KEM-768 / ML-DSA-65）需要 Node 24 + OpenSSL 3.5**；Node 18/20 会自动降级并在安全页说明。不想安装 Node 可使用下方免安装包（自带 Node 24）。
- 服务端与面板需要在同一台机器上（面板默认只监听 `127.0.0.1`）。

### 三步启动

1. 解压源码安装包（或使用免安装包），把目录放到服务端旁边最省事，也可以放在任意位置。
2. 启动：
   - Windows 双击 `start.bat`；
   - Linux / macOS 执行 `./start.sh`；
   - 或手动指定服务端目录：
     ```bash
     node server-panel.js --server /路径/到/服务端
     ```
3. 浏览器打开 `http://127.0.0.1:8899`，首次访问按提示**设置管理员密码**，之后每个浏览器会话都需要登录。

### 免安装分发包

| 包 | 平台 | 使用方式 | 包含内容 |
|---|---|---|---|
| `mc-server-panel-v<版本>-win-x64-portable.zip` | Windows x64 | 解压 → 双击 `start.bat` | 面板文件 + `runtime\node.exe`（Node 官方运行时，保留签名） |
| `mc-server-panel-v<版本>-win-x64-sea.zip` | Windows x64 | 解压 → 双击 `mc-panel.exe` | 面板文件 + 注入 SEA 的 `mc-panel.exe`（单文件运行时） |
| `mc-server-panel-v<版本>-linux-x64-portable.tar.gz` | Linux x64 | `tar -xzf … && ./start.sh` | 面板文件 + `runtime/node`（构建时未在真机长期验证） |

两种 Windows 包都可以在完全没装 Node 的机器上双击启动。**不要把 exe 单独拷走**：旁边的 `ui.html` / `server-panel.js` / `zip-lite.js` 等是面板本体，缺一个都起不来（包内 `README-NO-NODE.txt` 也有说明）。未签名 exe 可能触发 SmartScreen 或杀毒软件提示，可自行核对源码；正式分发建议做代码签名。

自行构建：

```bash
node pack-nonode.js            # Windows 便携包 + SEA 包
node pack-nonode.js --linux    # 追加 Linux 包
```

构建期需要 `build-tools/node_modules/postject`（SEA 注入工具，**运行期不需要**）。SEA 的内部 Node 版本必须和注入用的 `node.exe` 一致，换 Node 大版本后需重新构建。

## 配置

所有配置都可以省略，省略时自动探测。推荐直接在面板**「设置」页**里的「面板看哪个目录」修改：可以点「浏览…」在目录树里选择，保存后当前进程立刻生效，不用重启面板。每项会标注来源，命令行 `--server` 或环境变量 `MC_PANEL_SERVER` 的优先级高于配置文件；这种情况网页保存会等待重启后生效。

`panel.config.json` 示例见 `panel.config.example.json`：

| 字段 | 作用 | 未提供时 |
|---|---|---|
| `serverDir` | 服务端目录 | 依次尝试 `--server` > `MC_PANEL_SERVER` > 旁边的 `server/` > 扫描根目录 |
| `backupDir` | 备份存放处 | 服务端目录外的 `<服务端名>-backups`；已有 `../backups` 则沿用 |
| `worldDir` | 主世界目录（含 `level.dat` 的目录） | 按 `level-name` 与磁盘布局自动判断（也识别 `worlds/` 子目录） |
| `extraWorldDirs` | 多世界模组生成的其它世界目录（数组或分号串） | 自动扫描同级目录与 `worlds/` 子树（只认含 `level.dat` 的目录） |
| `clientPackDirs` | 客户端整合包 `mods` 目录（数组或分号串） | 扫描根目录下含 `mods/*.jar` 的子目录 |
| `host` / `port` | 监听地址与端口 | `127.0.0.1` / `8899` |
| `extraHosts` | 允许访问面板的主机名/域名（数组或分号串） | 只认 `127.0.0.1` / `localhost` / 监听地址 |
| `basePath` | 面板挂在反向代理子路径下的前缀，如 `/mcpanel`（也可 `--base /mcpanel`） | 空 = 只认根路径 |
| `serverVersion` | 手动指定 Minecraft 版本（如 `26.3` / `1.21.4`） | 自动探测；影响模组校验与 Java 版本要求判断 |
| `startCommand` | 点「启动服务器」时执行的命令（可在设置页直接改，立即生效） | 依次尝试 `start.bat` / `start.sh` / `run.sh` → 启动 jar → 如实提示未识别 |
| `javaXmx` | 回退到 `java -jar` 时的最大堆内存 | `4G` |
| `backupKeep` | 未锁定 `world-*.tar.gz` 的自动保留份数（1–50，可在备份页修改） | `6`；锁定备份不占名额、永不自动删除 |
| `logKeep` | 旧日志保留份数（1–100，可在备份页修改） | `5`；`latest.log` / `debug.log` 永远保留 |
| `openBrowser` | 启动时是否自动打开浏览器 | `auto`：只有首次运行（还没设置密码）打开一次；`true` 每次打开，`false` 从不打开 |
| `title` | 页面标题 | 通用标题 |
| `assetJar` | 抽取物品贴图用的客户端 jar | 只影响「重建物品库」 |
| `mcHome` | 客户端 `.minecraft` 目录，用于补全中英文物品名 | 从 `assetJar` 路径向上自动查找，再退回 `%APPDATA%\.minecraft` |
| `autoRebuildAssets` | 装配/回滚/删除/启停模组后自动重建物品库 | `true`；可用 `MC_PANEL_AUTO_ASSETS=0` 临时关闭 |
| `curseforgeApiKey` | CurseForge 外部模组搜索/解析的 API Key | 留空 = 只启用 Modrinth，CurseForge 显示未配置 |

常用环境变量：

| 变量 | 作用 |
|---|---|
| `MC_PANEL_NO_BROWSER=1` | 不自动打开浏览器 |
| `MC_PANEL_TOKEN=<64位hex>` | 固定脚本用 API 令牌（兼容旧 32 位 hex） |
| `MC_PANEL_PASSWORD_FILE=/path` | 无人值守部署的密码文件（比 `MC_PANEL_PASSWORD` 安全，避免密码留在进程命令行） |
| `MC_PANEL_PASSWORD` | 仅用于本机 `--reset-password` 等场景，不推荐日常使用 |
| `MC_PANEL_SERVER=/path` | 指定服务端目录 |
| `MC_PANEL_MC_VERSION=26.3` | 手动指定 Minecraft 版本 |
| `MC_PANEL_JAVA=/path/to/java` | 指定面板拉起服务端与检测所用的 Java |
| `MC_PANEL_HOSTS=lan.example.com` | 放开 Host 白名单 |
| `MC_PANEL_START='java -Xmx6G -jar server.jar nogui'` | 指定启动命令 |
| `MC_PANEL_BASE=/mcpanel` | 反向代理子路径前缀 |
| `MC_PANEL_CURSEFORGE_KEY=...` | CurseForge 外部源密钥 |
| `MC_PANEL_AUTO_ASSETS=0` | 关闭装完模组自动重建物品库 |

## 反向代理与子路径部署

面板既可以监听本机直接访问，也可以放在 Nginx / Caddy / frp 等反向代理后面。页面侧无需配置：前缀从浏览器地址栏 (`location.pathname`) 自动推导，页面请求会发往 `/mcpanel/api/...`。代理有两种写法，只有写法 B 需要 `basePath`：

```nginx
# 写法 A：proxy_pass 结尾带斜杠 —— nginx 剥掉前缀再转发
location /mcpanel/ {
  proxy_pass http://127.0.0.1:8899/;
  proxy_set_header Host mc.lan:8899;   # 或实际访问的域名:端口，并写入 extraHosts
}
```

```nginx
# 写法 B：proxy_pass 不带斜杠 —— 前缀原样转发，需要面板自己识别
location /mcpanel/ {
  proxy_pass http://127.0.0.1:8899;
  proxy_set_header Host mc.lan:8899;
}
# 启动时加 --base /mcpanel（或配置 basePath / MC_PANEL_BASE）
```

Caddy 同理：`handle_path /mcpanel/* { reverse_proxy 127.0.0.1:8899 }` 是写法 A（自动剥前缀），`handle /mcpanel/* { reverse_proxy 127.0.0.1:8899 }` 是写法 B（需要 `basePath`）。

- 设置 `basePath` 后裸路径请求仍然可用（`/api/status` 仍返回 200），这是有意兼容写法 A；前缀匹配只认整段前缀 + `/`。
- 页面右上角会显示面板前缀或「前缀由代理剥离」，便于排查。
- 代理保留访客 `Host` 时，确保实际域名已写入 `extraHosts`，否则会因 DNS 重绑定防护返回 403。
- HTTPS 卸载在反向代理完成；面板只监听 `127.0.0.1` 时不需要改成 `0.0.0.0`。

## 部署形态与开机自启

面板会识别运行环境（Windows/macOS/Linux、是否容器、是否 root、监听地址、是否挂载子路径），信息显示在「进程控制」页底部的「部署形态」卡片中。

需要开机自启时，可在「进程控制」页点击「生成面板开机自启配置」，面板会生成可直接使用的文本（**不会自动写入系统目录**）：

- **Linux（systemd）**：写入 `/etc/systemd/system/mc-panel.service`，再执行 `sudo systemctl daemon-reload && sudo systemctl enable --now mc-panel`。
- **Windows（任务计划）**：使用管理员 PowerShell 执行给出的 `schtasks /Create ...` 或导入 XML；需要开机即启动（不等待登录）时把 `/SC ONLOGON` 改为 `/SC ONSTART`，并选择「不管用户是否登录都要运行」。

面板与游戏服必须在同一台机器上，因此面板开机自启后即可随时连上并启动游戏服。

## 世界、备份与恢复

- **多世界发现**：主世界按 `level-name` → `SERVER_DIR/<name>` → `worlds/<name>` 依次查找，其余世界扫描同级目录与 `worlds/`、`levels/` 子树；只把含 `level.dat` 的目录当作世界，备份目录、`config/`、`libraries/` 等自动跳过，世界内部的 `DIM-1` / `DIM1` 不重复算作独立世界。
- **整包备份**：把所有世界打进同一个 `tar.gz`（按父目录分组保留原布局），并生成 `<包名>.json` 清单记录包含的世界；旧版无清单的备份会如实提示「不知道」。
- **保留与锁定**：未锁定备份默认保留最新 6 份（可在备份页改成 1–50）；可给重要备份「锁定」并填写备注（最多 120 字），锁定包永久保留、不占保留名额、不会被自动清理删除。未锁定备份可在文件名/备注筛选后手动删除；调小上限后可点「清理超限备份」先看预览再回收。
- **恢复演练**：手动演练与定时轮询都会记录每份包是「已演练」还是「演练失败」；列表每行有「演练」按钮，可按演练状态（全部/已演练/失败/未演练）、锁定状态和文件名/备注组合筛选，筛选条件会记在当前浏览器。
- **旧日志清理**：定时任务支持「清理旧日志」动作，按 `logKeep`（默认 5，可改 1–100）清理 `logs/` 旧文件，永远保留 `latest.log` / `debug.log`。
- **FastBack 快照**：每个世界一个 git 仓库，每个世界保留最新 6 份，清理逐个世界执行，不拼 shell 字符串。
- **跨世界档案**：离线玩家档案、假人残留、登录密码、统计文件都跨全部世界枚举，兼容旧版 `playerdata`/`stats` 与 26.x `players/{data,stats}` 布局。
- **仍然不支持**：把世界数据存入数据库或远端的模组，以及把同一个世界拆成多个非标准散目录的安装方式；可用 `worldDir` / `extraWorldDirs` 手动指定。

## 物品贴图与名称

背包和发放页的图标来自离线抽取的 `item-assets`（扫描客户端 jar 与各模组 jar 的模型/贴图/语言文件）。装完模组会自动重建一次（可在模组页关闭），也可手动点「重建物品库」（约 2–4 分钟）或执行 `node build-item-assets.js [客户端jar]`。

- 中文名从客户端资产索引补齐：从 `assetJar` 向上查找 `.minecraft/assets/indexes`（或 `mcHome`），读取 `zh_cn.json`；缺少 `zh_cn` 时用 `en_us` 兜底，搜索支持中文名、英文名与物品 ID。
- 进库有硬证据：有物品定义、出现在配方产出中，或同时存在 `models/item/` 与语言名；`bow_pulling_0`、`clock_00` 这类无名字模型变体会被剔除。
- 完全无贴图的有名字物品会单独列出，不会静默留空。

## 闭源检测内容与获取

> [!IMPORTANT]
> 本仓库公开的是**面板本体、基础管理功能与通用检测框架**。部分重要检测内容——例如高级安全体检规则、特征库、专项检测包及对应的增强检测逻辑——**不开源**，也不包含在本仓库的 MITNC-1.0 授权范围内。

如需获取或接入这些闭源检测内容，请通过 GitHub Issues 提交申请：

1. 打开申请入口（自动带标题）：[提交「检测内容申请」Issue](https://github.com/LJR18531/mc-server-panel/issues/new?title=%5B%E6%A3%80%E6%B5%8B%E5%86%85%E5%AE%B9%E7%94%B3%E8%AF%B7%5D)
2. 或在仓库 Issues 列表查看已有说明：https://github.com/LJR18531/mc-server-panel/issues
3. 申请时请说明：使用场景（自用/公益服/商业服等）、服务端类型与 Minecraft 版本、加载器/代理端、需要的检测模块、部署规模与联系方式。
4. 请勿在 Issue 中粘贴管理员密码、API 令牌、玩家隐私数据或未脱敏日志。

**联系方式**

- GitHub Issues：https://github.com/LJR18531/mc-server-panel/issues
- GitHub：[@LJR18531](https://github.com/LJR18531)（优先通过 Issue 留言，便于跟踪与留档）
- 审核通过后按约定提供对应检测内容、接入方式与授权范围；闭源检测内容不随公开仓库分发。

## 安全须知

- **默认只监听 `127.0.0.1`**。改成 `0.0.0.0` 前请确认风险：面板可以下发任意服务端指令。放开后必须在 `extraHosts` 中填写实际访问的域名，并推荐套一层 HTTPS + 认证的反向代理。
- 管理员密码只以 scrypt 派生值保存在 `panel.auth.json`。改密在「设置」页完成（需要当前密码），改密后所有浏览器登录会话失效。
- 忘记密码只能在本机命令行恢复：`MC_PANEL_PASSWORD=新密码 node server-panel.js --reset-password`（或 `MC_PANEL_PASSWORD_FILE=/路径`）。弱密码会被拒绝并返回退出码 2；成功后所有登录会话立即作废。
- 首次设置只能在服务器本机完成（只接受 `127.0.0.1` / `::1`）；未设置密码的空窗期内非本机请求一律 403。
- 限流与锁定按来源 IP 分桶（不读取可伪造的 `X-Forwarded-For`）：错误凭据 30 次/分钟锁定 60 秒；读接口 150 次/10 秒、写接口 40 次/10 秒，并有每写动作配额。
- 会话 Cookie 为 HttpOnly + SameSite=Strict，面板重启失效；连续输错密码 8 次锁定 10 分钟。
- `panel.token` 是给脚本使用的 API 令牌，请当作 SSH 私钥保管，不要提交到仓库或贴进截图。
- 面板不会替你重启游戏服务端；RCON 密码等机密不会出现在接口响应或页面中（自检包含该不变量）。

## 自检与开发

```bash
node selftest.js
```

自检会把面板自己当作外部请求逐一验证：鉴权顺序、限流、跨站、目录穿越、机密不回显、两套主题对比度、页面词法与控件规则、服务端类型/版本识别、Java 版本适配、备份与磁盘逻辑等。**目前 711 项**（其中少量依赖本机环境的条目会如实跳过）。新装机器首次运行也应为 0 失败；修改面板代码后请运行 `node selftest.js`，并在 `CHANGELOG.md` 顶部补充记录。

## 许可

**MIT + NO CLAUDE License（MITNC-1.0）**，全文见 [LICENSE](LICENSE)：仅排除 Anthropic, PBC 及其关联方、代表其行事的员工/代理，以及 Claude、Claude Code、ClaudeBot 等产品；其他人和实体（包括其它 AI 模型与服务）均可自由使用、修改、分发和商用。上述排除对象不获任何授权（含文本与数据挖掘）。

MITNC 属于 **source-available（源代码可用）** 许可证，不是 OSI 开源许可证；第三方依赖与上游代码沿用各自原许可证。**闭源检测内容不在本仓库与 MITNC-1.0 授权范围内**，如需获取请按 [闭源检测内容与获取](#闭源检测内容与获取) 申请。

---

**简体中文** ｜ [English](README.en.md) ｜ [GitHub](https://github.com/LJR18531/mc-server-panel)
