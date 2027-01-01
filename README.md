# MC 服务器管理面板（零依赖 Node）

当前版本：0.9beta

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)
[![Gitee Star](https://gitee.com/LJR666ILE/mc-server-panel/badge/star.svg?theme=dark)](https://gitee.com/LJR666ILE/mc-server-panel)
[![Gitee Fork](https://gitee.com/LJR666ILE/mc-server-panel/badge/fork.svg?theme=dark)](https://gitee.com/LJR666ILE/mc-server-panel)

GitHub：https://github.com/LJR18531/mc-server-panel ｜ Gitee：https://gitee.com/LJR666ILE/mc-server-panel

给 Minecraft 服务端用的本地管理面板：**零 npm 依赖**；可以装 Node 跑源码，也可以用下面的免安装包直接双击。
状态总览、实时日志、聊天审计、在线玩家批量操作、第一人称方块视角渲染（实时位置/真实贴图/水玻璃树叶透视/太阳光晕/AO/水面反射/慢帧自动降档/0.1 秒同步/可限 60 FPS 平滑渲染）、世界实时浏览（方块贴图渲染/自由飞行/传送/切维度/4 格占用网格加速，可限 60 FPS 与实时帧率显示，区块流式本地渲染）、背包/末影箱（带物品贴图与中文名）、物品发放、
假人与传送向导、备份与恢复清单、定时任务（每周/一次性/执行历史）、模组安装记录与一键回滚、安全体检、审计日志、接口自检 —— 全部在一个页面里。

常用操作更顺手：顶栏「刷新」或 `Alt+R` 可重新装载当前页数据；`Ctrl+K` 命令面板支持空格分隔多关键词、记住最近使用的页面与动作，并新增刷新、清理超限备份、恢复演练、简洁模式等入口；长页面滚动后显示「回到顶部」，切换页面自动回到顶部；备份列表每行可直接「演练」；实时日志的关键字过滤输入后自动生效。

界面采用低饱和蓝灰玻璃风格：顶栏两行紧凑排布（品牌与操作按钮 + 搜索框 / 监听心跳与状态胶囊），总览 hero 右侧「在线环 + 四项资源」并排展示，提醒条最多两行并可通过悬停查看全文；窄窗口自动折叠左侧导航、恢复表格折行，省电与减少透明模式下退回实色。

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
| `startCommand` | 点「启动服务器」时到底跑什么（也可在「设置」页直接改，立即生效） | 依次试：`start.bat`/`start.sh`/`run.sh` → 认启动 jar → 认不出就如实告知 |
| `javaXmx` | 退化到 `java -jar` 时给的最大堆（也可在「设置」页直接改） | `4G` |
| `backupKeep` | 未锁定的 `world-*.tar.gz` 自动保留份数（1–50，也可在「备份」页直接改，立即生效） | `6`；锁定的备份永远不删、不占名额 |
| `logKeep` | 旧日志保留份数（1–100，也可在「备份」页直接改，立即生效） | `5`；`latest.log` / `debug.log` 永远保留 |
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

## 部署形态与面板开机自启

面板能认出自己跑在什么环境：平台（Windows/macOS/Linux）、是不是容器（`.dockerenv` 或 `/proc/1/cgroup` 含 docker / k8s / podman）、
是不是 root、监听本机还是公网、有没有挂在反向代理子路径下。这些信息在**「进程控制」页最底那张「部署形态」卡片**里能看到，也用于引导文案。

想让面板**开机就起**（随时能连、不用手动起）：进「进程控制」页 → 点「生成面板开机自启配置」，会给出两段可直接落地的文本——

- **Linux（systemd）**：写到 `/etc/systemd/system/mc-panel.service`，再 `sudo systemctl daemon-reload && sudo systemctl enable --now mc-panel`。
- **Windows（任务计划）**：用管理员 PowerShell 跑那条 `schtasks /Create ...`（或导入给出的 XML）。想要"开机就起"而不是"登录才起"，
  把 `/SC ONLOGON` 换成 `/SC ONSTART` 并勾「不管用户是否登录都要运行」。

面板只在内存里生成配置文本，**绝不自己写系统目录**——落盘由你自己来，避开权限和路径的坑。面板和游戏服必须在同一台机器（硬约束），
所以面板开机自启 = 你随时能连上面板去起游戏服。（识别矩阵的机密、识别正确性、这套部署形态三条都在自检里，改坏会判红。）

## Java 版本兜底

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
- 「登录密码管理」「假人」两页天生绑定具体实现：登录页优先识别 Hyper Login（大写字母/数字/下划线、中文屏幕键盘，密码在存档命令存储 xhl），未检测到时才按旧 login_pack（计分板 objectives「login」+ `/trigger login`）处理；假人页要有带 `/player` 的假人模组。面板会按盘上证据（mods jar 名 / `world/datapacks` / `world/bot.rg.json`）报"已检测到什么"或"没检测到 + 这页需要什么"，**不会去猜别的模组接口**。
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
  这种情况就在「设置」页的「启动服务器的方式」卡片直接填启动命令与 Java 最大堆（保存立即生效，也可写进配置文件的 `startCommand` / `javaXmx`）。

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
  tar.gz 默认自动只留未锁定的最新 6 份（份数可在「备份」页的「自动保留策略」里改成 1–50）；在备份页可给重要备份「锁定」并写备注（最多 120 字），锁定的备份永久保留、不占保留名额，也不会被自动清理删掉。未锁定的备份还能在备份页按文件名/备注筛选后手动删除（锁定后删除按钮禁用，需先解锁）；调小保留上限后可以点「清理超限备份」先看预览再立即回收，或让定时任务的「清理超限备份」动作按点执行（仍只删超出份数的最旧未锁定包）。当前备份列表会标出每份包是「已演练」还是「演练失败」（手动演练和定时轮询都会记档）；每行还有「演练」按钮，可直接对这份包做一次真解包演练，不用先在下方下拉框里找。备份列表还支持按演练状态（全部 / 只看已演练 / 只看演练失败 / 只看未演练）与锁定状态、文件名/备注组合筛选，筛选条件会记在本浏览器里，一键「清除筛选」还原。
  定时任务还能选「清理旧日志」动作，自动删掉 `logs/` 里超过 `logKeep`（默认最近 5 份，可在备份页改成 1–100）的旧日志（`latest.log` / `debug.log` 永远保留）；调小保留上限不会立刻删除已有旧备份，下一次打包或清理时才按新上限回收。
  FastBack 快照同理 —— 它是**每个世界一个 git 仓库**，保留上限是"每个世界 6 份"，清理也逐个世界做。
- **档案/密码/假人跨世界查**：判断"这个人有没有存档"、清假人残留、读登录密码（Hyper Login 命令存储或旧计分板）、找 `bot.rg.json`，
  都是跨所有世界找，不是只看主世界 —— 只看主世界会"清完还剩半个"，下次同名上线又拿回一份旧数据。
- 认得不对就在「设置」页用**主世界目录 / 其它世界**两项显式指出来（那里能直接看到面板认到的世界列表）。
- **仍然不支持**：把世界数据存进数据库/远端的模组（面板只看盘上目录），以及一个世界被拆成多个非标准命名的散目录。

## 自检
`node selftest.js`（或面板「安全」页的按钮）会把面板自己当外部请求打一遍：鉴权顺序、限流、跨站、目录穿越、
机密不回显、两套主题的对比度、页面词法、无浏览器渲染断言…… 目前 702 项（
**这套自检是"装机无关"的**：服务端目录问面板要，探针名字从 `ops.json`/`usercache.json` 现取，没有数据的那些条目判"如实跳过"而不是失败 ——
新装好的机器上第一次跑就该是 0 失败（Windows 与 Linux 真机各跑过一遍）。
**改面板代码请连这条一起跑**，并在 `CHANGELOG.md` 顶部加一条、升 `VERSION`。

## 许可
**MIT + NO CLAUDE License（MITNC-1.0）**，全文见 `LICENSE`：仅排除 Anthropic, PBC 及其关联方，以及代表其行事的员工/代理和 Claude、Claude Code、ClaudeBot 等产品；其他人和实体（包括其它 AI 模型与服务）均可自由使用、修改、分发和商用。上述排除对象不获任何授权（含文本与数据挖掘）。

MITNC 属于 **source-available（源代码可用）** 许可证，不是 OSI 开源许可证；第三方依赖与上游代码仍沿用各自原许可证。当前及后续版本采用 MITNC-1.0。

