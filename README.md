# MC 服务器管理面板（零依赖 Node）

当前版本：0.9beta

给 Minecraft 服务端用的本地管理面板：**零 npm 依赖**；可以装 Node 跑源码，也可以用下面的免安装包直接双击。
状态总览、实时日志、聊天审计、在线玩家批量操作、背包/末影箱（带物品贴图与中文名）、物品发放、
假人与传送向导、备份与恢复清单、定时任务（每周/一次性/执行历史）、模组安装记录与一键回滚、安全体检、审计日志、接口自检 —— 全部在一个页面里。

## 要求
- Node.js 18 以上（用到 fs.statfsSync / crypto.scryptSync）；**后量子功能（ML-KEM-768 / ML-DSA-65）需要 Node 24 + OpenSSL 3.5**，Node 18/20 会自动降级并在安全页明说；**不想装 Node 就用免安装包**，包里自带 Node 24。
- 服务端与面板在同一台机器上（面板默认只监听 127.0.0.1）。

## 三步跑起来
1. 解压源码安装包，得到 21 个文件（两种容器都可以，内容一样；免安装包见下一节）：
   - `mc-server-panel-v<版本>.zip` —— Windows / macOS 双击就能解；
   - `mc-server-panel-v<版本>.tar.gz` —— **Linux 请用这个**：`tar -xzf mc-server-panel-v3.9.7.tar.gz`。
     裸的 Debian/Alpine 既没装 `unzip` 也没有 bsdtar，而 GNU tar 打不开 zip（会报 `This does not look like a tar archive`），
     所以 zip 只推荐给自带解压器的系统。
   把解出来的目录放到服务端**旁边**最省事（或者任何位置，下一步会告诉它服务端在哪）。
2. 启动：Windows 双击 `start.bat`；Linux/macOS 执行 `./start.sh`。
   也可以手动：`node server-panel.js --server /路径/到/服务端`
3. 浏览器打开 `http://127.0.0.1:8899` —— 第一次会让你**设置管理员密码**，之后每个浏览器会话都要登录。

## 初次安装更省事（3.45）

- **不用手找服务端目录**：首次登录后的「首次配置」卡会自动扫描面板附近/桌面/盘符根目录两层；扫到候选可直接点「用这个」。
- **扫不到也能直接粘路径**：卡片里有路径输入框，填含 `level.dat` / `server.properties` 的那一层即可，不用先跳设置页。
- **端口被占不卡死**：`start.bat` / `start.sh` / 免安装包启动器都会带 `--auto-port`；首次安装发现 8899 被占，自动改试 8900、8901…（最多 20 次）。显式 `--port` 或 `MC_PANEL_PORT` 不抢用户决定，已配置好的面板也不会自动开第二份。
- **免安装包仍是最短路径**：Windows 便携/SEA 包自带运行时；解压后双击即可，不需要装 Node。
- 首次成功登录后浏览器会自动打开；设好服务端目录和 RCON 后，绿色引导卡会自动收起。

## 定时任务升级与模组回滚（3.46）

- **每周任务**：新建任务多了「每周固定时间」，选周一…周日 + HH:MM；下一次会按真实星期几计算，跨周也不会显示成"今天"。
- **一次性任务可改**：任务表里的「改」不再把一次性任务偷偷改成每天；表单里用日期时间选择器改 `runAt`，已执行完的任务只能「立刻跑」或改时间，点「启用」会被拒绝（避免下一次 tick 又重启一次）。
- **执行历史**：每个任务保留最近 10 条执行记录（时间 / 耗时 / 成败 / 错误原文，最多展开看 6 条）；失败原因不再只留最后一句话。
- **模组一键回滚**：模组页新增「安装记录与一键回滚」。只列本面板装过的 jar；回滚先把当前 jar 移进 `panel/mod-trash/`，再恢复 `panel/mod-backups/` 里的旧版本，备份不删。数据包暂不支持一键回滚。
- **边界**：任务时间按面板所在机器的本地时区；远程打开且浏览器时区不同会出现"什么时候"和"下次"显示不一致，页面已标注。回滚只认 `mods-install.json` 里的记录，手工拷进去的 jar 不在列表中；3.46 起记录带 `serverDir`，切换服务端后旧记录会明确标"不可回滚"，不会动到另一台服的同名文件（升级前没带 `serverDir` 的老记录同样不回滚）。

## 物品库补全（3.47）

- **原版中文名补齐**：构建脚本会从 `assetJar` 往上找到 `.minecraft/assets/indexes`，读原版 `zh_cn.json`；不再只看 `%APPDATA%\.minecraft`。本机重建后中文名 1017 → 2742 条，`minecraft:apple` 显示「苹果」。
- **英文名兜底**：同时读 `en_us.json`；缺中文的物品显示英文名，发放搜索支持中文名 / 英文名 / ID 三种输入。
- **剔除假物品**：`bow_pulling_0` / `clock_00` / `bundle_open_back` 这类无名字的模型变体不再进入发放列表（实测剔掉 570 个）；本机可显示物品 3117 → 2738，`noPic` 仍为 0。
- **可配置**：客户端不在默认位置时，在 `panel.config.json` 写 `"mcHome": "…/.minecraft"`，或用 `--mc-home` 参数；不填则从 `assetJar` 自动推。
- **边界**：没有 `items/` 定义、也没有语言名的模型变体无法可靠区分；24 个完全没语言文件的模组物品会显示可读 ID。重建仍需 2-4 分钟；3.48 起装完模组会自动排一轮。

## 装完模组自动重建（3.48）

- **装完自动跑**：安装 / 回滚 / 删除 / 启停模组后，面板自动排一轮 `build-item-assets.js`；批量安装（含「模组更新中心」一次更新多个）只排一轮，不会装 12 个跑 12 次。
- **构建中再装也不丢**：当前已有构建在跑时，新的改动只记一个 `pending`，等这一轮结束自动补跑一次；连续装多个也只补一次。
- **手动重建优先**：自动队列还没开始时点「重建物品库」，手动这一轮会顶掉排队项（内容一致，不白跑两轮）；点「中止这一轮」会同时取消排队中的下一轮。
- **能关**：模组页物品库卡片有「开启自动 / 关闭自动」，写 `panel.config.json` 的 `autoRebuildAssets`（默认 `true`）；也可用环境变量 `MC_PANEL_AUTO_ASSETS=0` 临时关闭。关闭后仍可手动重建。
- **看得见**：`/api/assetstatus` 带 `auto`（开关 / 排队 / 最近一次结果）、`external`（面板重启后仍在跑的另一轮构建）和 `history`（最近 6 次）；结果持久化到 `panel/asset-build.json`，面板重启后仍能看到上次是成功还是失败。
- **顺手修的**：面板用 `--server` 启动时，重建子进程也会带同一个 `--server`（以前会去扫配置文件里那台旧服）；批量安装中途失败也会清缓存并保留已装好的部分；配置文件带 UTF-8 BOM 时不再整份读空（`loadCfg` / `json()` / `savePanelCfgFile` / 构建脚本四处都剥 BOM）。
- **边界**：自动重建只读模组 jar、写 `panel/item-assets`，不碰服务端文件；服务端仍要重启才会加载新模组。构建失败不会自动反复重试（避免坏 jar 把面板拖进死循环），失败原因在物品库卡片和 `panel/asset-build.json` 里。

## 客户端整合包补齐与旧库清理（3.49）

- **按 modId 判断，不再按文件名猜**：服务端是 `foo-1.0.jar`、客户端整合包是 `foo-1.1.jar`，现在算同一个模组，不会误报「缺客户端模组」；插件服的 jar 从 `plugins/` 读，不再一律去 `mods/` 找。
- **一键补齐**：整合包缺少「客户端必需」模组时，模组页「客户端整合包一致性」卡片有「补齐客户端」按钮。先给预览（复制哪些文件、目标目录、会跳过什么），确认后才复制；只补缺，不覆盖整合包里已有的同名文件。
- **旧物品库备份可清理**：每次重建会留下 `item-assets.bak-时间戳`；物品库卡片显示旧备份数量和总大小，可一键只保留最近 3 个。接口只认 `item-assets.bak-YYYYMMDD-HHMMSS` 这种名字，且只操作 `panel/` 下一层，当前 `item-assets` 永远不动。
- **边界**：补齐只复制「服务端存在且被 `client-required.json` 标为客户端必需」的 jar；不会替你改客户端启动器/整合包版本号。同名文件已存在时跳过并回报，避免悄悄覆盖别人的版本。清理是手动的，不会自动删备份。

## 模组启动前体检（3.50）

- **打开模组页就能看**：已安装列表下方新增「启动前体检」卡片，扫 `mods/`、`plugins/` 和两个停用目录里的全部 jar，报同一 modId 多份启用版本、缺必需前置、前置被停用、前置版本不满足、坏 jar / 0 字节、客户端专用 jar 装到服务端。
- **一键停用重复副本**：同 id 多份时按版本号给出「建议保留」，点「停用其余 N 份」先预览再确认；只移到 `mods_disabled/` / `plugins_disabled/`，不删除文件，重启游戏服才生效。动作进审计，并自动重建物品库。
- **认 Jar-in-Jar**：NeoForge 的 `META-INF/jarjar/`、Fabric 的 `META-INF/jars/` 里带的前置不会被误报成「缺少前置」。
- **顺手修的判断**：`displayTest=IGNORE_SERVER_VERSION` 不再被当成客户端专用；安装前检查不再把停用目录里的前置当成已满足；`modHealth` 找不到启动行时退回最近 24 小时而不是显示「没有报错」；旧物品库清理的 `keep` 非法值直接 400，不会把备份全删。
- **边界**：只读体检，不改文件；建议保留按版本号/修改时间算，版本号很奇怪的 jar 需要你自己确认。体检不替代启动日志，最终以服务端实际加载结果为准。

## 配置文件改前快照与回滚（3.51）

- **改前自动留底**：在「配置文件」页保存 `server/config/*`、`ops.json`、白名单/封禁文件前，旧内容原样存进 `panel/file-history/`；每个文件最多 20 份、总共 60 份/16 MB，新的优先保留。
- **可看可回滚**：编辑框下方「历史快照」列出时间、大小、来源；「看内容」直接显示当时原文，「回到这一刻」先预览再确认，写回前还会给当前内容再留一份底。
- **server.properties 同一套入口**：保存时走设置页的 `snapshotProps`（密钥按键脱敏、回滚时用当前线上值回填）；配置页也能看到它的历史并回滚。
- **顺手修的安全问题**：配置页保存不再绕过 `server.properties` 快照；超过 2 MB 的文件不再“只读前 400KB 却显示整份”；嵌套的 `config/xxx/server.properties` 不再被误套顶层 RCON 密钥规则；配置历史不再列出没有 `.properties` 正文的 Paper/Velocity 备份。
- **边界**：`file-history` 存的是原文，模组 API key 这类密钥不会被识别/打码，别把整个 `panel/` 发给别人；只覆盖面板编辑器允许的文件，系统编辑器改的不会自动快照。

## 第二轮 bug 清扫（3.51.2）

- **正版服不再把真人当假人**：在线模式（`online-mode=true`）下每个真人都是 v4 UUID，旧逻辑会把他们列进「孤儿假人」，`purgeAll` 会真删 `playerdata/advancements/stats`。现在缓存反查只在离线模式启用，清理还要求面板登记过 UUID / 有站桩档案 / 本次亲手生成过。
- **BOM 不再让缓存失效**：`usercache.json` / `usernamecache.json` / 通知与告警配置带 UTF-8 BOM 时，旧代码直接 `JSON.parse` 失败，结果是名单读不到、假人识别失效；现在全部按 BOM 安全读取。
- **小世界备份不再被误删**：旧逻辑把 <1 MB 的包当失败删掉（新开/空世界本来就这么小）；现在用 tar 清单数 `level.dat`，并给多父目录世界逐条恢复命令。
- **多世界/容器路径**：`worldDir` 指到 `worlds/` 容器时不再把容器当世界、也不再重复打包；`drill` 先检查 tar 条目，带 `../` 或绝对路径的包直接拒绝解包。
- **并发与误报**：第二个整包备份 409；资产重建并发不再回“已开始”；`usercache` 清理在停服时可用；`ops.json` 损坏时 purge/forget 拒绝而不是把管理员保护当成空；`/api/ops` 只有布尔 true 才执行；prune/fastback 失败不再显示“已触发”。
- **日志与任务**：轮转日志按数字序号排序（`-10` 不再排在 `-2` 前）；`logwindow` 的 span 按总窗口算；手动“立刻跑”不与调度器并发；定时重启会等真正结果再记成功/失败；MEMO 有淘汰，时间线点击不再无限涨内存。
- **页面**：安全设置不再把“(没有这一项)”写进配置；封禁/密码/切换服务端/清理的 warning 不再丢；批量安装跳过另一台服的暂存包；“每小时公屏报活”真的是每小时；ops 损坏时显示警告而不是“没有管理员”；停服不再误弹首次配置；资产轮询失败会重试。
- **自启**：`--host` 真正被读取，`0.0.0.0` 会写进自启参数；Windows `schtasks /TR` 每段路径都转义，装在带空格目录也不会从空格处断开。

## 一轮 bug 清扫（3.51.1）

这一版没加新功能，集中修“看起来能用、实际会坏”的地方，完整复现与边界见 CHANGELOG：

- **不会再被畸形请求卡死**：坏 Cookie / 坏绝对 URL / 坏 JSON / 超大请求体现在分别回 401 / 400 / 400 / 413；`/api/changepw` 的坏请求也不会再悬到超时。
- **编辑器不再写坏配置**：大段中文保存时按 TCP 块截断产生的乱码已修；只改 `motd` 保存不再把 `level-seed` 写成掩码；`/api/config` 传数组/字符串不再写出 `0=x` 这种垃圾键；非法 `server-port` 不会再把首页打成永久 500。
- **反向代理 HTTPS 能登录了**：Host 大小写/尾点/无端口写法都认；Origin 放行 HTTPS 默认端口，不再整页 GET 正常、所有 POST 403。
- **失败不再报成功**：RCON 没连上时的 stop/restart、封禁没生效时的自动解封、密码指令失败、任务/登记表写盘失败、白名单批量失败、回滚失败都会明确报错；重启不会在旧进程没退时再拉起第二个。
- **数据安全**：配置历史的 `.json` diff 不再落明文 RCON 密码/世界种子（旧文件启动时清洗）；同一批重复 modId、预发布版覆盖正式版、Bungee 插件被丢进 mods/、并发整包备份写坏同一个 tar、同名世界互相覆盖都已修。
- **页面**：配置文件编辑器防“选错文件保存”；任务错误/密钥行/封禁页三张表/快捷键帮助/假人坐标/模板覆盖/更新重扫失败/提醒叉号/分类全关这些交互问题已修。
- **边界**：没有真游戏服，RCON 的“命令真生效”只验到失败路径；真封禁/密码/重启仍需在有服时走一遍。

## 机器上没有 Node？（3.33 起的免安装包）

发布目录里另外两种包，**不需要系统装 Node**，也不需要 `npm install`：

| 包 | 怎么开 | 里面有什么 |
|---|---|---|
| `mc-server-panel-v<版本>-win-x64-portable.zip` | 解压 → 双击 `start.bat` | 面板文件 + `runtime\node.exe`（Node 官方运行时，保留签名） |
| `mc-server-panel-v<版本>-win-x64-sea.zip` | 解压 → 双击 `mc-panel.exe` | 面板文件 + 注入 SEA 的 `mc-panel.exe`（单文件运行时） |
| `mc-server-panel-v<版本>-linux-x64-portable.tar.gz` | `tar -xzf … && ./start.sh` | 面板文件 + `runtime/node`（Linux x64，构建时没真机跑过，见下） |

两种 Windows 包都能在完全没装 Node 的机器上双击启动；**不要只把 exe 拷走**，旁边的
`ui.html` / `server-panel.js` / `zip-lite.js` 是面板本体，缺一个就起不来（包里的 `README-NO-NODE.txt` 也写了）。
未签名的 exe 可能被 SmartScreen/杀毒软件提示，这是 Node 运行时被注入了面板代码，源码就在旁边，可自行核对；
正式分发建议先做代码签名。

自己构建：`node panel/pack-nonode.js`（Windows 便携 + SEA）；`node panel/pack-nonode.js --linux` 追加 Linux 包。
构建期需要 `panel/build-tools/node_modules/postject`（SEA 注入工具，**运行期不需要**）。
SEA 的内部版本必须和注入用的 `node.exe` 一致；换 Node 大版本后要重新构建，不能把旧 blob 注进新 node。

## 模组安装（3.33）

「模组」页最上面是安装卡：把 `.jar` / `.zip` 拖进去、点选择文件（可多选），或粘贴 https 直链。
文件先落在 `panel/mod-staging/`，面板解析后再让人确认，**不会直接写服务端目录**。解析内容包括：

- 加载器（NeoForge / Forge / Fabric / Quilt / Sponge / Bukkit / Paper）与内部 id、名称、版本；
- 它要求的游戏版本 / 加载器版本范围（`mods.toml` 的依赖表，或 Fabric 的 `depends`）；
- 必需依赖是否已装（缺依赖通常是**服务端启动时直接拒绝加载**，所以默认算红项）；
- 客户端专用标记（`environment: client`）、同名文件、同 id 旧版本、数据包/插件是否装错目录。

红项默认阻止安装（确认后可以强制装，但服务端可能起不来），黄项只是提醒。装完旧文件先备份到
`panel/mod-backups/<时间戳>/`；删掉的 jar 进 `panel/mod-trash/<时间戳>/`，都能拿回来。3.46 起「安装记录与一键回滚」可以直接回到装之前的旧版（当前 jar 先进 `mod-trash`，备份不删；数据包暂不支持）。装完要**重启游戏服**才会加载，
物品库会在后台自动重建一次（3.48；可在模组页关闭）。直链只收 https，并拒绝内网地址；单文件上限 512 MB。
`.mrpack` 只识别、不展开（会明说让你解出 `mods/*.jar`）；手动上传不会替你去网上找依赖 —— 这些都写在安装卡的提示里，不假装支持。
需要自动找依赖时用下面的外部源（Modrinth 的 required 依赖会一起取回）。

## 悬浮玻璃 / 命令宏 / 简洁模式（3.43–3.44）

- **悬浮玻璃**：页头与侧栏离窗口边 12px，各自是 28px 圆角的独立玻璃面板；卡面 64% 透光、24px 圆角、`blur(26px) saturate(1.5)`，顶部内高光 + 1px 玻璃边；背景是蓝/青/绿大色场，不再贴边。
- **命令宏**：控制台页把当前批量指令存成命名宏，可执行/填入/删除；执行前二次确认，最多 20 条，只存当前浏览器 `localStorage`，不跨设备同步。
- **宏自动化**：宏可一键加入「每 N 分钟」定时任务（复用现有 `/api/jobs`；面板关着不会补跑），也可导出/导入 JSON 在机器之间搬。
- **最近命令**：最近 40 条指令存本浏览器，可过滤、点一下填回指令行（不直接执行），清空需确认。
- **简洁模式**：默认隐藏每页说明段、把长提示收成两行（悬停看全文）；新手引导、首次配置、安全提醒和失败说明不截断。页头列表图标一键切「详细」。
- **降级与省电**：不支持 `color-mix`/`backdrop-filter` 的浏览器自动回到实色；省电模式关掉玻璃/光斑；状态胶囊默认只显示 4 颗。
- **边界**：玻璃半透明叠加后的实际对比度没有像 token 那样做 WCAG 自动计算；`backdrop-filter` 在低端核显上有 GPU 成本，优先用省电模式；没有 Safari/Firefox 真机帧率数据。宏和历史都只存在浏览器本地，不跨设备同步。

## 后量子密码（3.41）

- **算法**：Node 24 / OpenSSL 3.5 的 **ML-KEM-768**（FIPS 203）+ AES-256-GCM 加密，**ML-DSA-65**（FIPS 204）签名；出站 HTTPS 尝试 **X25519MLKEM768** 混合组。
- **保险库**：安全页「后量子密码」创建口令保护的保险库。私钥用 scrypt 派生 KEK + AES-256-GCM 加密落盘；口令不存、丢失后已加密文件无法恢复。
- **能做什么**：把 `world-*.tar.gz` 加密成 `.pqenc` 并解密回新包；给备份写 `.pq.sig.json` 并验签；把 `panel.config.json` / `notify.json` / `server.properties` 加密成配置快照；给 `audit.log` 签发 ML-DSA-65 检查点。
- **密码哈希不冒充 PQ**：管理员登录密码仍是 scrypt（Shor 不攻破它）。新生成的脚本令牌 256 bit、会话 384 bit；旧 32 位 token 兼容。
- **边界**：面板默认只监听 `127.0.0.1` 的 HTTP；浏览器到面板这一段的 PQ 需要 HTTPS/反向代理，由代理决定 TLS 组。保险库口令和本机文件权限仍是根信任；主机被完全控制时，签名不能阻止攻击者重新签名。
- **兼容**：Node 18/20 上自动降级，安全页显示"当前运行时不支持 PQ"，其余功能照常；免安装包自带 Node 24。

## 模组更新中心与总览首屏（3.40）

- **模组更新中心**：按 `mods/` / `plugins/` 里每个 jar 的 SHA1 去 Modrinth 反查，再按当前游戏版本 + 加载器筛最新版本。只读检查，不改文件；结果缓存 10 分钟，主动「重新扫描」会清缓存。
- **正式版优先**：已装正式版时不会被刚发布的 beta 推着升级；界面上测试/预览版会标出来，批量默认跳过，只能逐个确认更新。
- **安全更新**：批量一次最多 12 个；每个都重新确认文件仍在 `mods/`，再走原来的下载 SHA1 校验 → 暂存 → 安装前检查 → 旧 jar 备份到 `panel/mod-backups/`。装完必须重启游戏服，面板不会替你重启。
- **不猜**：CurseForge 独有、作者没上传、本地改过的 jar 会显示「查不到 / 不猜」；停用中的 jar 不会被偷偷放回 `mods/`。
- **总览首屏**：加了服务器 hero（状态灯、版本/世界/端口、在线环、CPU/内存/磁盘/运行时长、启动/备份/日志入口）；下面的状态带只留卡顿、高危、今日行为量、下个任务、快照和轮询，不再重复报同一批数字。
- **界面与无障碍**：页标题品牌短线、更新中心统计块、键盘焦点归还、跳过导航链接、当前页 `aria-current`、命令面板 `role=dialog`；模组页的日志健康扫描和全量 SHA1 指纹延后到首屏之后跑，先出安装卡和已装列表。

## 内网穿透真实 IP（3.39）

frp/HAProxy 只要在 proxy 配置里加 `transport.proxyProtocolVersion = "v2"`，就会先发一段 PROXY 头给本地服务；服务端必须能读这段头，否则日志里永远只有 `127.0.0.1`。面板的「进程/穿透 → 真实 IP」卡片会按当前服务端给方案：

| 服务端 | 真实 IP 方法 | 面板能做到 |
|---|---|---|
| Paper / Purpur / Pufferfish / Folia / Leaf / Leaves / Gale | `config/paper-global.yml` → `proxies.proxy-protocol: true`（1.18.2+） | 一键写配置，并关掉 `prevent-proxy-connections` |
| NeoForge 26.1–26.3 / Fabric 26.x / 1.21.x | `HAProxyCompat 1.1.0`（FRP / nginx / HAProxy / Traefik）；Fabric 也可用 `Proxy Protocol Support` 或 `PROXY protocol Wrapper` | 从 Modrinth 取匹配版本装进 `mods/`，装完重启 |
| Forge 1.20.1 | `NG HaProxy Support 1.0.0` | 一键装 |
| Forge 1.20.1–1.21.9 | `ProperProxyProtocol`（许可证非开源） | 只给项目页，手动下载 |
| Velocity / BungeeCord / Waterfall | 入站 `proxy-protocol` / `listeners.proxy_protocol: true` | 一键写代理配置；后端另配转发 |
| 纯原版 / Spigot / Bukkit | 没有原生 PROXY 协议 | 不硬改；换 Paper、加代理或网络层方案 |

- 卡片直接显示当前模式、是否已启用、最近日志来源 IP、frpc 配置片段（复制即用），以及每种服务端能做什么。
- 开启后所有**不经过 frp/HAProxy 的直连会被拒绝**（PROXY protocol 的正常代价），面板会明确警告。
- `prevent-proxy-connections=true` 会挡住代理连接；Paper 一键开启会自动关掉它，mod 模式只提醒。
- **没有假装支持**：纯原版/Spigot 没有原生 PROXY，面板不会写一个不存在的配置。

## 不同服务端版本匹配不同模组（3.38）

- **版本探测更硬**：游戏版本依次从日志、`libraries/net/minecraft/server`、根目录 `version.json`、服务端 jar 的 `version.json`/`MANIFEST.MF` 读；新装、还没启动过的服也尽量能认。
- **手动版本（只影响匹配，不改服务端）**：模组页顶部可以填 `26.3` / `1.21.4`；自动探测不到或探测错时用它。设置写进 `panel.config.json` 的 `serverVersion`，同时按服务端目录记进 `servers.json`，**切服不会把上一台的版本带过去**。
- **已装模组版本体检**：`/api/mods` 会给每个 jar 算 `compatLevel`（兼容 / 注意 / 不匹配），检查加载器、游戏版本范围、插件 `api-version`；模组页可「只看不匹配」。有 Modrinth 项目记录的 jar 可以直接「匹配当前版本」替换，旧 jar 先备份。
- **暂存包按服务端隔离**：暂存记录带 `serverDir`；切服后旧暂存包会标「属于另一台服」，安装请求直接 400，避免把 26.3 的包装进 1.21.4。
- **多服列表显示版本**：设置页「本机服务器」表新增「版本 / 加载器」，每台服单独探测；手动版本带「手动」标签。
- 顺手修了 `inRange` 对 NeoForge 逗号分隔精确版本（`"[1.21.9],[26.3]"`）按 AND 算的 bug —— 它会把本来兼容的 KotlinLangForge 误判成不兼容；现在按 OR 算。

## 外部模组源（Modrinth / CurseForge，3.36）

「模组」页有搜索卡：按当前服务端的游戏版本 + 加载器过滤，支持「取回预检」和「取回并安装」。

- **Modrinth** 公开 API，不需要 key；下载校验 SHA1。
- **CurseForge** 需要 API key：在 `panel.config.json` 写 `"curseforgeApiKey": "..."`，或设环境变量
  `MC_PANEL_CURSEFORGE_KEY`。没配置时面板**不会发请求**，页面明确显示“未配置”；key 只写不回显。
  作者禁止第三方下载的文件只给项目页，不硬下。
- 取回的文件仍走暂存区：先解析加载器/版本/依赖/同名同 id，红项阻止、黄项提醒；确认后才落盘。
- Modrinth 的 required 依赖会自动继续解析并一起取回（已安装的前置不替换，避免“装个模组顺手升级前置”）。
- 所有出站请求强制 IPv4：本机 IPv6 会挂住（curl 能通、Node 默认会一直等）；面板原有下载函数也只挑 IPv4 地址。

## 崩溃自动分析（3.36）

「安全 → 崩溃报告」会在打开页面时自动分析最近一份（按文件 mtime 缓存），也可以逐份点「分析」。
分析器只读报告文本、不联网、不执行、不改模组，识别：

- 模组加载失败与具体 jar / `Failure message` / `Exception message`；
- Mixin 注入失败，并区分**注入来源**和**被加载的模组**（例如 imfast 的 mixin 打坏 sophisticatedcore，不会只怪受害者）；
- NoSuchField / NoSuchMethod / NoClassDef（模组与加载器版本错位）、缺前置、重复 modId；
- Java 版本、OOM、端口占用、世界/区块异常、watchdog。

结论会列出可疑模组和具体动作，并注明“这是静态判断，不是作者结论”。没有强证据时不会建议删世界/删存档。

## 多服务器 / 从 0 安装 / RCON（3.36–3.37）

- **多服务器**：设置页「本机服务器」可扫描附近、登记、切换。同一个面板**一次只盯一个服务端**（RCON/日志/世界/备份都跟着它）；
  切换会立即改看新目录，但需要先停掉本机 java（面板分不出 java 是哪个服的），启动时用了 `--server` 也不能切换。
  要同时开多个服，请各自开一个面板实例（不同端口）。
- **从 0 安装**：总览的「首次配置」卡会扫描面板附近、盘符根目录前两层、桌面/文档/下载，列出含 `level.dat` /
  `server.properties`，以及代理端的 `velocity.toml` / `modules.yml` 的目录，一键「用这个」写进配置；也可以点「手动选择目录」走原来的浏览/手填。
- **一键 RCON**：专用服（原版/NeoForge/Forge/Fabric/Quilt/Sponge/**Paper/Spigot/Bukkit**/Purpur/Folia/…）的 RCON 是**内置**的，直接写 `enable-rcon`、`rcon.port`
  和随机密码（不回显），不用装 mod/插件；只有 Velocity/BungeeCord 代理端没有 `server.properties`，设置页的「RCON 通道」会给出真实插件名并可直接装 Velocity 插件。
- **代理 RCON 真名（3.37）**：Velocity 用 `Velocircon 1.0.7`（26.1–26.3，GPL-3.0-only）或 `Velocity-rcon 1.0.0`（Velocity 3.3.x–4.0.0，MIT）；
  BungeeCord/Waterfall 用 `Bungeecord RCON 2.1`（SpigotMC，手动下载）。面板检测 `plugins/` 里是否已装；两个 RCON 插件同时开会抢端口，已装一个时拒绝再装第二个。
- **界面过渡（3.37）**：换页在 Edge/Chromium 上用 View Transitions 做交叉淡入（导航不动），Ctrl+K 面板有淡入/位移过渡；
  登录后立即刷新首屏，在线玩家 8 秒轮询无变化时不再整表重画。
- **重建物品库**：模组页的物品库卡片和总览「生成巡检报告」旁都有手动按钮（约 2-4 分钟，旧库自动备份）；装完模组则自动排一轮。

## 配置（都可以省，省了就自动探测）

不想手写 JSON：打开面板的**「设置」页**，最上面那张「面板看哪个目录」可以逐项指定，还能点「浏览…」在目录树里选；
保存后**当前进程立刻生效**（不用重启面板）。每一项都会标出"这个值是谁给的"—— 命令行 `--server` 或环境变量
`MC_PANEL_SERVER` 会盖住配置文件里写的，那种情况下网页保存要等去掉它们重启才轮到（面板会把这句明说）。

`panel.config.json`（可从 `panel.config.example.json` 抄）：

| 字段 | 作用 | 不给会怎样 |
|---|---|---|
| `serverDir` | 服务端目录 | 依次试：`--server` > `MC_PANEL_SERVER` > 旁边的 `server/` > 扫描根目录 |
| `backupDir` | 备份存放处 | 服务端**外面**的 `<服务端名>-backups`；已有 `../backups` 就沿用它 |
| `worldDir` | 主世界目录（含 level.dat 的那一层） | 按 `level-name` + 盘上布局自动判断（也认 `worlds/` 这种子目录） |
| `extraWorldDirs` | 多世界模组造出来的其它世界目录（数组或分号串） | 自动扫同级目录和 `worlds/` 子树（只认含 level.dat 的） |
| `clientPackDirs` | 客户端整合包的 mods 目录（数组或分号串） | 扫描根目录下"某个子目录/mods 里有 jar"的那些 |
| `host` / `port` | 监听地址 | `127.0.0.1` / `8899` |
| `extraHosts` | 允许访问面板的主机名/域名（数组或分号串） | 只认 `127.0.0.1`/`localhost`/监听地址本身 |
| `basePath` | 面板挂在反向代理**子路径**下时的前缀，如 `/mcpanel`（也可 `--base /mcpanel`） | 空 = 只认根路径。见下面「挂在子路径下」 |
| `startCommand` | 点「启动服务器」时到底跑什么 | 依次试：`start.bat`/`start.sh`/`run.sh` → 认启动 jar → 认不出就如实告知 |
| `javaXmx` | 退化到 `java -jar` 时给的最大堆 | `4G` |
| `openBrowser` | 启动时是否自动开浏览器 | `auto`：**只有首次运行（还没设密码）开一次**；写 `true` 每次开，`false` 从不开 |
| `title` | 页面标题 | 通用标题 |
| `assetJar` | 抽贴图用的客户端 jar | 只影响「重建物品库」，见下 |
| `autoRebuildAssets` | 装完 / 回滚 / 删除 / 启停模组后自动重建物品库 | `true`；也可用 `MC_PANEL_AUTO_ASSETS=0` 关闭 |
| `curseforgeApiKey` | CurseForge 外部模组搜索/解析的 API key | 留空 = 只开 Modrinth，CurseForge 明确显示未配置 |

环境变量：`MC_PANEL_NO_BROWSER=1`（不自动开浏览器）、`MC_PANEL_TOKEN=<32位hex>`（固定脚本用令牌）、
`MC_PANEL_PASSWORD_FILE=/路径/到/密码文件`（无人值守部署；比 `MC_PANEL_PASSWORD` 安全 —— 后者会把密码留在进程命令行里，同机器上一句 `Get-CimInstance Win32_Process` 就看得到）、`MC_PANEL_HOSTS=lan.example.com`（放开 Host 白名单）、
`MC_PANEL_START='java -Xmx6G -jar server.jar nogui'`、`MC_PANEL_JAVA=/路径/到/java`、`MC_PANEL_BASE=/mcpanel`（子路径前缀）、
`MC_PANEL_CURSEFORGE_KEY=...`（外部模组源）、`MC_PANEL_AUTO_ASSETS=0`（关闭装完模组自动重建物品库）。

## 挂在反向代理的子路径下（`https://你的域名/mcpanel/`）
很多人不是直接暴露 8899，而是把它藏在 nginx / Caddy / frp 后面，并且**带一段路径前缀**。
面板对这件事的支持分两半，两半都不需要你改代码：

1. **页面那一侧不需要配置**。前缀是从浏览器地址栏现推的（`location.pathname`），
   所以 `/mcpanel/` 打开时页面自己就知道请求要发去 `/mcpanel/api/...`。
2. **代理有两种写法，只有一种需要 `basePath`**：

   ```nginx
   # 写法 A：proxy_pass 结尾带斜杠 —— nginx 把 /mcpanel 剥掉再转给面板
   location /mcpanel/ {
     proxy_pass http://127.0.0.1:8899/;      # ← 结尾这个斜杠就是"剥前缀"
     proxy_set_header Host mc.lan:8899;      #    或你实际访问的域名:端口，要写进 extraHosts
   }
   # 这种情况下面板收到的还是 /api/status，**不要**设 basePath（设了也不影响，见下）

   # 写法 B：proxy_pass 不带斜杠 —— 前缀原样转过去，面板自己得认
   location /mcpanel/ {
     proxy_pass http://127.0.0.1:8899;       # ← 没有结尾斜杠
     proxy_set_header Host mc.lan:8899;
   }
   # 这种情况要启动时加 --base /mcpanel（或配置 "basePath": "/mcpanel"，或 MC_PANEL_BASE=/mcpanel）
   ```

   Caddy 同理：`handle_path /mcpanel/* { reverse_proxy 127.0.0.1:8899 }` 是写法 A（`handle_path` 会剥前缀），
   `handle /mcpanel/* { reverse_proxy 127.0.0.1:8899 }` 是写法 B（要 `basePath`）。

- **设了 `basePath` 之后裸路径请求仍然照旧通**（`/api/status` 还是 200），不是 404。
  这是有意的：写法 A 的代理转过来就是裸路径，"配了前缀就拒绝裸路径"会把那种装法整个弄死。
  前缀匹配只认**整段前缀 + `/`**，`/mcpanelx/api/status` 不会被当成 `/mcpanel` 剥掉。
- 前缀本身不是机密，但**页面右上角会显示它**（"面板前缀 /mcpanel" 或"前缀 /mcpanel 由代理剥离"），
  出问题时一眼能看出是哪一种装法。
- 别忘了 `extraHosts`：代理转发时如果保留访客 Host（`proxy_set_header Host $host`），
  就要把那个域名写进 `extraHosts`，否则一律 403（那是挡 DNS 重绑定的，不是 bug）。
- HTTPS 卸载在代理那边做；面板自己只听 `127.0.0.1` 时**不用**改成 `0.0.0.0`。

## 部署形态与面板开机自启（3.15「部署形态适配」）

面板能认出自己跑在什么环境：平台（Windows/macOS/Linux）、是不是容器（`.dockerenv` 或 `/proc/1/cgroup` 含 docker / k8s / podman）、
是不是 root、监听本机还是公网、有没有挂在反向代理子路径下。这些信息在**「进程控制」页最底那张「部署形态」卡片**里能看到，也用于引导文案。

想让面板**开机就起**（随时能连、不用手动起）：进「进程控制」页 → 点「生成面板开机自启配置」，会给出两段可直接落地的文本——

- **Linux（systemd）**：写到 `/etc/systemd/system/mc-panel.service`，再 `sudo systemctl daemon-reload && sudo systemctl enable --now mc-panel`。
- **Windows（任务计划）**：用管理员 PowerShell 跑那条 `schtasks /Create ...`（或导入给出的 XML）。想要"开机就起"而不是"登录才起"，
  把 `/SC ONLOGON` 换成 `/SC ONSTART` 并勾「不管用户是否登录都要运行」。

面板只在内存里生成配置文本，**绝不自己写系统目录**——落盘由你自己来，避开权限和路径的坑。面板和游戏服必须在同一台机器（硬约束），
所以面板开机自启 = 你随时能连上面板去起游戏服。（识别矩阵的机密、识别正确性、这套部署形态三条都在自检里，改坏会判红。）

## Java 版本兜底（3.16「Java 运行时适配」）

面板用 `javaBin()` 去拉服务端，但从没确认过这个 java 版本够不够跑得动。这版把「服务端需要的 Java」和「javaBin() 实际版本」对上：

- **「进程控制」页**有一张「Java 运行时不兼容兜底」卡片：`/api/java` 返回检测到的 Java 版本、该服务端需要的 Java 大版本、结论（✓兼容 / ✗版本太低 / 无法判定），并列出于本机其它 java 位置方便你设 `MC_PANEL_JAVA`。
- 结论只在「java 能跑 且 认得出服务端类型」时给；判不出时不拦你启动（怕探测误判反而误伤正常装法）。需要换 java：设 `MC_PANEL_JAVA=/路径/到/java`、或 `JAVA_HOME`、或在 `panel.config.json` 的 `startCommand` 里直接写绝对路径。

## 安全须知（认真读）
- **默认只监听 127.0.0.1**。改成 `0.0.0.0` 之前请想清楚：面板能下任意服务端指令。
  放开后要在 `extraHosts` 里写清你实际访问的域名，否则跨站与 DNS 重绑定防护会形同虚设；
  推荐做法是套一层带 HTTPS + 认证的反向代理，而不是直接暴露端口。
- 管理员密码只以 scrypt 派生值存 `panel.auth.json`。**换密码**在「设置」页做（要带当前密码），换完所有浏览器的登录都会失效、需要重新登录。
- **忘了密码**只能在这台机器的命令行上恢复（网页上故意不做"忘记密码"链接 —— 那等于给能连上端口的人开一个免鉴权重置口）：
  `MC_PANEL_PASSWORD=新密码 node server-panel.js --reset-password`（或用 `MC_PANEL_PASSWORD_FILE=/路径`）。
  不给新密码或密码太弱都会拒绝并退出码 2；成功后所有登录会话立即作废（会话绑在凭据文件的版本上，**跨进程也作废**）。
  想连脚本令牌一起换掉：删掉 `panel.token` 再重启面板。
- **首次设置只能在服务器本机完成**（只接受 127.0.0.1/::1）：还没设密码的空窗期里，谁先调这个接口谁就是管理员，所以非本机地址一律 403。
- **限流与锁定一律按来源 IP 分桶**（键只取 socket 地址，不读 `X-Forwarded-For` 那类可伪造的头）：
  带错凭据 30 次/分钟 → 锁**这个来源** 60 秒；完全不带凭据（未登录页面的正常状态）阈值放宽到 300 次/分钟；
  读接口 150 次/10 秒、写接口 40 次/10 秒、每个写动作另有每分钟配额，都按来源算。
  所以一个失控脚本或一次端口扫描只会让**它自己**吃 429，不会把面板对其他使用者关在门外。
- 会话 cookie 是 HttpOnly + SameSite=Strict，面板重启即失效。连续输错 8 次锁 10 分钟。
- `panel.token` 是给脚本用的 API 令牌，**请当成 SSH 私钥看待**（别提交进仓库、别贴进截图）。网页不需要它。
- 面板不会替你重启游戏服务端；RCON 密码等机密不会出现在任何接口响应或页面里（自检里有这条不变量）。

## 物品贴图与名称
背包和发放页的图标来自离线抽取的 `item-assets`（扫客户端 jar + 每个模组 jar 的模型/贴图/语言文件）。
**装完模组会自动重建一次**（3.48 起，可在模组页关闭）；也可以手动点「重建物品库」（约 2-4 分钟），或命令行 `node build-item-assets.js [客户端jar]`。

- **中文名会从客户端资产索引补齐**：面板会从 `assetJar` 往上找 `.minecraft/assets/indexes`（不再只认 `%APPDATA%\.minecraft`），把客户端 `zh_cn.json` 一起读进来；PCL/启动器把客户端装在别的盘也能补全。
- **有英文名兜底**：模组/原版缺少 `zh_cn` 时用 `en_us` 的名字显示，搜索也支持中文名、英文名和 ID。
- **进库有硬证据**：有 26.3 的 `items/` 物品定义、或出现在配方产出里、或既有 `models/item/` 模型又在语言文件里有名字。
  `bow_pulling_0`、`clock_00`、`bundle_open_back` 这类**没有名字的模型变体**会被剔掉，不再混进发放列表（实测一次剔掉 570 个）。
- 完全没有贴图的“有名字物品”仍是 0；如果重建后出现，页面会列出来而不是静默留空。

## 不同服务端类型的差异
面板会探测类型（NeoForge / Forge / Fabric / Quilt / Sponge / Paper / **Purpur / Pufferfish / Folia / Leaf / Gale** /
Spigot / Bukkit / **Mohist / Arclight / Magma / Plazma** / 原版 / **Canvas（基于 Fabric 的服务端）**，以及 **Velocity / BungeeCord / Waterfall 代理端**）并给出对应指引：
- 原版与模组端（Forge/NeoForge/Fabric/Quilt/Sponge）自带 RCON，在 `server.properties` 里 `enable-rcon=true` + `rcon.port` + `rcon.password`，**改完必须重启服务端**。
- **Bukkit 家族（Spigot/Paper/Purpur/Pufferfish/Folia/Leaf/Gale）与混合端（Mohist/Arclight/Magma/Plazma/CatServer/Banner）同样是内置 RCON**，
  走同一套 `server.properties` 三项；3.9–3.36 的文档/界面曾把它们误写成“要插件”，3.37 已全量更正。Canvas 基于 Fabric，按 Fabric 同族口径走内置 RCON。
- **代理端没有世界目录，这是正常的**：新手引导会按"代理端"说话，不会让你去找 level.dat。
  Velocity/Bungee 没有 `server.properties`，**只有这两类**需要代理插件：Velocity 用 `Velocircon`（26.1–26.3，GPL-3.0）或
  `Velocity-rcon`（Velocity 3.3.x–4.0.0，MIT）；BungeeCord/Waterfall 用 `Bungeecord RCON 2.1`（SpigotMC，手动下载）。
  设置页的「RCON 通道」有清单和 Modrinth 链接，Velocity 插件可直接装进 `plugins/`。
- **存档目录布局两代都认**：1.16~1.21 的 `world/playerdata|advancements|stats` 与 26.x 的 `world/players/{data,advancements,stats}`。
  背包、离线身份、假人残留、`/api/find`、`/api/forget`、备份体检计数都走同一套枚举 ——
  不会因为只认一代布局就在别人的服务器上"看不见档案"，或者**清理完还留半个 `.dat_old` 在盘上**。
  世界目录按 `level-name` 走（叫 `主城` 也行），磁盘分析里"减世界"也减真那个世界目录。
  这套是在 Linux 上用一个故意很怪的安装（中文服务端目录 + 中文世界名 + 老式 playerdata + 整合包另起名 + 面板与服务端不同目录）真跑验的。
- 仍然适配不了的：`--world-dir`、多世界模组（MineForge 那类）改过的世界结构不在识别范围内；
  下面两页绑定具体实现，缺对应模组时会**明说"没检测到、需要装什么"**，而不是一屏静默失败的按钮。
- 「登录密码管理」「假人」两页天生绑定具体实现：登录页只操作计分板 objectives「login」+ `/trigger login` 这一套，假人页要有带 `/player` 的假人模组。面板会按盘上证据（mods jar 名 / `world/datapacks` / `world/bot.rg.json`）报"已检测到什么"或"没检测到 + 这页需要什么"，**不会去猜别的模组接口**。
- **jar 是 ZIP，面板自己读**（`zip-lite.js`，零依赖）：不要求系统里有 bsdtar / unzip —— Linux 默认的 GNU tar 读不了 ZIP，
  以前「重建物品库」在 Linux 上是死的。按 fd 懒读（不会为一个 `plugin.yml` 把 60MB 的包吞进内存）、支持 zip64、
  拒绝加密条目，并**防 zip-slip**（包里写 `../../` 不能把文件丢到解包目录外）。
- **模组端与插件端都认**：`mods/`（NeoForge/Forge/Fabric，读 `mods.toml`、`fabric.mod.json`）与 `plugins/`
  （Bukkit/Spigot/Paper，读 `paper-plugin.yml`、`plugin.yml`，Velocity 读 `velocity-plugin.json`）都列，jar 指纹两边都覆盖；只有 `plugins/` 没有 `mods/`
  就按 Bukkit 家族给指引（**RCON 仍是内置的**，不用为此装插件）。
- 系统指标：Windows 走 PowerShell，Linux 读 `/proc`（监听地址用 `ss`），macOS 退回 `ps` + `lsof`。
  **Linux 这条已经在真机上跑通**（WSL2 Ubuntu + Node 22，面板与内核读数逐项对齐：RSS / 私有内存 / 累计 CPU 秒 / 线程数 / `ss` 认端口 / tar.gz 整包）。
  macOS 只核对过代码路径，**没有真机**；数值看着不对请先反馈。
- 「启动服务器」在三个系统上都能用，但**认不出该怎么起时会如实说**（不瞎猜一个让你以为起来了）——
  这种情况就在配置里写 `startCommand`。

## 临时封禁（到点自动解封）
「封禁与名单」页在封禁名字时可以顺手填一个"多少分钟后自动解封"（1~1440）。面板先把 `ban` 真发出去，
成功后才排一条**一次性定时任务** `pardon <名字>` —— 分钟数不合法会在发 ban 之前就 400 拒掉，不会出现"人封了、任务没排"。
同一个人重复临时封禁会先撤掉他旧的自动解封任务（留着两条，早的那条会提前把人放出来）。
这一栏会如实显示每条的真实状态：等着自动解封 / 到点了正在发 / 没跑成（带错误） / 任务已停用而人还封着 / 已解封，
每条带「取消自动解封」或「现在就解封」。**注意：面板那时候没在跑，一次性任务会过期停用，不会补跑** ——
所以「清掉过期一次性任务」不会把"人还封着"的那几条扫掉，界面会明说留了几条、要你去处理。

## 世界：几个、在哪儿
一台服可能有不止一个世界目录：`level-name` 只是主世界，多世界模组（MineForge / Multiworld / 各种下界末地独立化）
会再造出 `world_nether`、`worlds/dungeon` 这种同级或子级目录，`--world-dir` 还会把世界整体挪走。
面板的处理是：

- **发现**：只把"含 `level.dat` 的目录"当世界。主世界按 `level-name` → `SERVER_DIR/<name>` → `worlds/<name>` 依次找；
  其余世界扫同级目录和 `worlds/`、`levels/` 子树。备份目录、`config/`、`libraries/` 这类一律跳过；
  世界内部的 `DIM-1`/`DIM1` 是维度不是独立世界，套娃只收最外层。
- **备份覆盖全部世界**：「整包备份」把所有世界打进同一个 tar.gz（按父目录分组，解出来还是原样），
  并随包留一份 `<包名>.json` 清单写明"这个包里有哪几个世界"。旧版打的包没清单，界面会直说"不知道"，不空着让你猜。
  FastBack 快照同理 —— 它是**每个世界一个 git 仓库**，保留上限是"每个世界 6 份"，清理也逐个世界做。
- **档案/密码/假人跨世界查**：判断"这个人有没有存档"、清假人残留、读计分板里的登录密码、找 `bot.rg.json`，
  都是跨所有世界找，不是只看主世界 —— 只看主世界会"清完还剩半个"，下次同名上线又拿回一份旧数据。
- 认得不对就在「设置」页用**主世界目录 / 其它世界**两项显式指出来（那里能直接看到面板认到的世界列表）。
- **仍然不支持**：把世界数据存进数据库/远端的模组（面板只看盘上目录），以及一个世界被拆成多个非标准命名的散目录。

## 自检
`node selftest.js`（或面板「安全」页的按钮）会把面板自己当外部请求打一遍：鉴权顺序、限流、跨站、目录穿越、
机密不回显、两套主题的对比度、页面词法、无浏览器渲染断言…… 目前 572 项（前提齐全的那台机器上全量跑的数字，含 3.15 部署形态 3 条、3.16 Java 适配 5 条闸门、3.18 通知推送 5 条闸门、3.19 全面适配补全 2 条闸门、世界种子打码 1 条闸门、历史快照脱敏 1 条闸门、错误响应脱敏 1 条闸门、敏感文件权限收紧 1 条闸门、**3.23 视觉度量层 8 条 + 审计伪造/CSV 注入/属性转义 6 条、3.24 图标层 5 条 + 类名撞车 2 条 + 自检不许吃掉通知配置 1 条 + 第二套面板不许拿第一套开练 3 条、3.25 键盘层 4 条 + 读不到 3 条 + 登录残留/告警条 2 条、3.26 告警规则/窄窗导航/状态带/磁盘统计 8 条、3.27 图表 6 条、3.28 时间线 10 条 + 档案标签 chip/背包文案/git 状态 3 条 + 尺子自己 2 条、3.29 keyed 复用 2 条 + 首屏预留 1 条 + 临时封禁 6 条、3.30 首屏占位 2 条 + 引导卡/快照时间/git 版本非阻塞/时间线下限/齐平表横滚/长列表两行 7 条 + 开机只读冒烟 4 条、3.31 静态页标题与解析期占位 2 条 + 表格工具条八场景/触发点/批量与 CSV/抛错不静默 4 条 + 看板聚合与夹紧与密钥清扫与共用尺与噪音名单 5 条 + 统计卡/搜索按钮/工具位/NaN/懒加载 LOADERS/分组导航/看板控件/胶囊带 key 8 条 + 台账自检起止标记 1 条、3.46 每周任务/执行历史/一次性任务防重跑/发放回填/模组回滚/自检未启动提示 11 条 + 物品库英文名/模型变体/资产索引 4 条 + 3.48 装完模组自动重建/队列/BOM 配置修复 10 条 + 3.49 客户端整合包按 modId 比对/一键补齐/旧库备份清理 8 条、3.50 已安装模组体检/Jar-in-Jar/停用前置/非法 keep 9 条、3.51 配置文件改前快照/回滚/超 2MB 拒绝/历史污染修复 4 条**）。
**面板开机 5 秒跑的不是这一套**，是一轮**只读冒烟**（16 个 GET + "任何响应里都不许出现 RCON 密码"）：完整自检里有 17 个接口必须真发 POST 才验得动（会往游戏服发 `/give`、会覆盖你配好的推送渠道、会建定时任务，而且全过程进审计台账），所以只在人主动点「跑一轮自检」时才跑（`node selftest.js` 同理）。**干净安装的总数与本机一致**（Windows 与 WSL Linux 的逐项集合同源、跳过项只差在"有没有服务端目录/游戏服在不在跑"、以及设计稿 `contentScript.css` 在不在机器上）—— 以前会少一条，因为有条闸门只在有物品库的机器上生成条目，3.11.2 起这类"某些机器上整条消失"由一条扫自己源码的闸门盯着。
**这套自检是"装机无关"的**：服务端目录问面板要，探针名字从 `ops.json`/`usercache.json` 现取，没有数据的那些条目判"如实跳过"而不是失败 ——
新装好的机器上第一次跑就该是 0 失败（Windows 与 Linux 真机各跑过一遍）。
**改面板代码请连这条一起跑**，并在 `CHANGELOG.md` 顶部加一条、升 `VERSION`。

## 许可
MIT，见 `LICENSE`。
