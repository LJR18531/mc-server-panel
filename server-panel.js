// MC 26.3 NeoForge 服务器管理面板 —— 零依赖 Node 服务
// 只监听 127.0.0.1，所有 /api/* 需要一次性令牌（防本机网页跨站驱动）。
const http = require('http');
const https = require('https');
const fs = require('fs');
const net = require('net'), tls = require('tls');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const ZL = require('./zip-lite.js');   // jar 就是 ZIP：自己读，不依赖系统 tar（Linux 的 GNU tar 读不了 ZIP）
const MARKET = require('./modmarket.js');   // Modrinth / CurseForge 外部源（零依赖，IPv4 强制）
const PQ = require('./pq-crypto.js');       // ML-KEM-768 / ML-DSA-65 / AEAD（Node 24 能力探测）
const { analyzeCrash } = require('./crash-analyzer.js');   // 崩溃报告静态分析（不联网、不执行）
const crypto = require('crypto');
const zlib = require('zlib');

// ==================== 可移植性：配置与服务端探测 ====================
// 这个面板要能开源给别人用，所以**不许假设"服务端就在我上面的 server/ 目录里"**：
// 优先级 = 命令行 --server > 环境变量 MC_PANEL_SERVER > panel.config.json > 自动探测。
const ROOT = path.resolve(__dirname, '..');
const CONFIG_F = path.join(__dirname, 'panel.config.json');
const argv = k => { const i = process.argv.indexOf('--' + k); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : (i >= 0 ? '' : null); };
function hasWorld(p) { try { return fs.existsSync(path.join(p, 'level.dat')) || fs.existsSync(path.join(p, 'server.properties')); } catch (e) { return false; } }
function detectServerDir() {
  const cand = [path.join(__dirname, 'server'), path.join(ROOT, 'server'), ROOT, path.join(ROOT, 'server'),
    path.join(process.cwd(), 'server'), process.cwd()];
  try {
    for (const d of fs.readdirSync(ROOT)) {
      try { const p = path.join(ROOT, d); if (fs.statSync(p).isDirectory()) cand.push(p); } catch (e) {}
    }
  } catch (e) {}
  const seen = new Set();
  for (const c of cand) {
    const abs = path.resolve(c);
    if (seen.has(abs)) continue; seen.add(abs);
    if (looksServerDir(abs)) return abs;
  }
  return '';
}
function loadCfg() {
  // 这里不能用下面的 json() 助手：它在更下面才初始化 JSON_BAD，而配置解析发生在模块最顶部。
  // Windows 记事本 / PowerShell Set-Content 常给 UTF-8 文件加 BOM；JSON.parse 遇到 BOM 会直接失败，
  // 于是整份配置被当成空对象 —— 用户明明写了 assetJar，面板却报"还没配"。
  let f = {};
  try { f = JSON.parse(fs.readFileSync(CONFIG_F, 'utf8').replace(/^\uFEFF/, '')) || {}; } catch (e) {}
  // 每个值都要说清"是谁给的"：命令行 / 环境变量会盖住 panel.config.json，
  // 网页上保存完若不报告这一层，用户看到的就是"保存成功，可面板还在用老目录"（这种"报成功其实没做"错过一次）。
  const cliSrv = argv('server'), envSrv = process.env.MC_PANEL_SERVER || '';
  const sd = cliSrv || envSrv || f.serverDir || '';
  const src = {};
  // 列表型配置统一从这里过：文件里写空数组 `[]`（用户把条目删光是很自然的编辑）必须算"没写"，
  // 好让环境变量顶上来。以前用 `f.clientPackDirs || 环境变量`，而 `[]` 是 truthy → 环境变量的值被
  // 整个丢掉，可"这个值是谁给的"又按环境变量那条报 → 界面说"来自环境变量"、实际一个都没读。
  const many = v => (Array.isArray(v) ? v : String(v || '').split(/[;,]/)).map(x => String(x).trim()).filter(Boolean);
  const cpF = many(f.clientPackDirs), cpE = many(process.env.MC_PANEL_CLIENT_PACKS);
  const xwF = many(f.extraWorldDirs), xwE = many(process.env.MC_PANEL_EXTRA_WORLDS);
  const swF = many(f.skipWorldDirs), swE = many(process.env.MC_PANEL_SKIP_WORLDS);
  src.serverDir = cliSrv ? '命令行 --server' : envSrv ? '环境变量 MC_PANEL_SERVER' : (f.serverDir ? 'panel.config.json' : '自动探测');
  src.serverVersion = f.serverVersion ? 'panel.config.json' : process.env.MC_PANEL_MC_VERSION ? '环境变量 MC_PANEL_MC_VERSION' : '自动探测';
  const resolved = sd ? path.resolve(sd) : detectServerDir();
  src.backupDir = f.backupDir ? 'panel.config.json' : process.env.MC_PANEL_BACKUPS ? '环境变量 MC_PANEL_BACKUPS' : '默认（服务端旁边）';
  src.clientPackDirs = cpF.length ? 'panel.config.json'
    : cpE.length ? '环境变量 MC_PANEL_CLIENT_PACKS' : '自动探测（子目录/mods 里有 jar 的那些）';
  src.assetJar = f.assetJar ? 'panel.config.json' : process.env.MC_PANEL_ASSET_JAR ? '环境变量 MC_PANEL_ASSET_JAR' : '没配';
  src.worldDir = f.worldDir ? 'panel.config.json' : process.env.MC_PANEL_WORLD_DIR ? '环境变量 MC_PANEL_WORLD_DIR' : '自动判断（level-name + 盘上布局）';
  src.extraWorldDirs = xwF.length ? 'panel.config.json' : xwE.length ? '环境变量 MC_PANEL_EXTRA_WORLDS' : '自动发现（扫同级与 worlds/ 子树）';
  src.skipWorldDirs = swF.length ? 'panel.config.json' : swE.length ? '环境变量 MC_PANEL_SKIP_WORLDS' : '没排除（凡含 level.dat 的目录都算世界）';
  src.title = f.title ? 'panel.config.json' : '默认标题';
  const keepNum = (v, def, max) => {
    if (v == null || typeof v === 'boolean') return def;
    const s = String(v).trim();
    if (!/^\d+$/.test(s)) return def;
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 1 && n <= max ? n : def;
  };
  return {
    serverDir: resolved,
    // 自动探测不到，或探测结果和用户实际想搜的版本不一致时，显式写这一项。
    // 只影响"搜索/安装前校验用哪个版本"，绝不改服务端自己的文件。
    serverVersion: String(f.serverVersion || process.env.MC_PANEL_MC_VERSION || '').trim(),
    // 备份目录默认放在服务端**外面**（免得备份被一起打包/被世界删除波及）。
    // 老安装如果已经有 <根>/backups，沿用它 —— 换了地方等于让「备份」页一夜之间看不到历史包。
    backupDir: path.resolve(f.backupDir || process.env.MC_PANEL_BACKUPS ||
      (fs.existsSync(path.join(ROOT, 'backups')) ? path.join(ROOT, 'backups')
        : (resolved ? path.join(path.dirname(resolved), path.basename(resolved) + '-backups') : path.join(__dirname, 'backups')))),
    // 客户端整合包（可选）：只有存在时才启用"一致性检查"那一页的相关判断
    // 配置里既可以写数组也可以写分号分隔的字符串 —— 只吃一种的话，另一种会在启动时就崩
    clientPackDirs: cpF.length ? cpF : cpE,
    host: argv('host') || process.env.MC_PANEL_HOST || f.host || '127.0.0.1',
    // 允许访问面板的主机名/域名（挡 DNS 重绑定）。启动语和注释都让用户往这里写，
    // 所以配置键必须真的被读 —— 只吃环境变量的话，用户照说明写完 extraHosts 依然是 forbidden，
    // 而且看不出为什么（Linux 真机实测抓到过一次）。
    extraHosts: (() => {
      const v = f.extraHosts || process.env.MC_PANEL_HOSTS || '';
      return (Array.isArray(v) ? v : String(v).split(/[;,]/)).map(x => String(x).trim()).filter(Boolean);
    })(),
    // 挂在反向代理的**子路径**下（https://家里域名/mcpanel/）时用这一档。
    // 代理有两种写法：`proxy_pass http://127.0.0.1:8899/;`（带斜杠，把前缀剥掉）和
    // `proxy_pass http://127.0.0.1:8899;`（不带斜杠，前缀原样转过来）。后者面板必须自己认这个前缀，
    // 否则每一个请求都是 404 —— 而页面里那 140 个 `/api/...` 是相对域名根的，用户根本看不出为什么。
    basePath: (() => {
      let v = String(argv('base') || process.env.MC_PANEL_BASE || f.basePath || '').trim();
      if (!v) return '';
      if (v[0] !== '/') v = '/' + v;
      v = v.replace(/\/+$/, '');
      return /^\/[A-Za-z0-9._~-]{1,64}$/.test(v) ? v : '';
    })(),
    port: +(argv('port') || process.env.MC_PANEL_PORT || f.port || 8899),
    // 「启动服务器」到底跑什么：各家装法差别太大（bat/sh/systemd/自己写的脚本），
    // 所以先看配置，没配再按平台猜现成脚本，最后才退化成 java -jar（见 serverStartPlan）
    startCommand: f.startCommand || process.env.MC_PANEL_START || '',
    javaXmx: f.javaXmx || process.env.MC_PANEL_XMX || '4G',
    // 保留策略：未锁定的 tar.gz 只留最近 backupKeep 份（1–50，默认 6），
    // 旧日志清理保留最近 logKeep 份（1–100，默认 5）。留空/非法时回默认值。
    backupKeep: keepNum(f.backupKeep, 6, 50),
    logKeep: keepNum(f.logKeep, 5, 100),
    // 自动开浏览器：默认**只在首次运行**开一次。已经配好的服务器每次重启都抢一个标签页，
    // 用户正在别的网页干活时会凭空冒出一个面板页（这是真实抱怨，不是假想）。
    // 想每次开：配置写 "openBrowser": true 或 MC_PANEL_OPEN_BROWSER=1；想彻底关：false 或 MC_PANEL_NO_BROWSER=1。
    openBrowser: process.env.MC_PANEL_NO_BROWSER ? 'never'
      : (process.env.MC_PANEL_OPEN_BROWSER ? 'always' : (f.openBrowser === true ? 'always' : f.openBrowser === false ? 'never' : 'auto')),
    title: f.title || 'MC 服务器管理面板',
    assetJar: f.assetJar || process.env.MC_PANEL_ASSET_JAR || '',
    // CurseForge 的 API key 只走配置文件/环境变量，不提供网页回显；没有它时外部搜索只开 Modrinth。
    curseforgeApiKey: String(process.env.MC_PANEL_CURSEFORGE_KEY || f.curseforgeApiKey || ''),
    // 装完模组后自动重建物品库：默认开。它只读模组 jar、写 panel/item-assets，不碰服务端文件；
    // 关掉之后仍可手动点「重建物品库」。环境变量优先，方便临时压测/无人值守。
    autoRebuildAssets: (() => {
      const e = String(process.env.MC_PANEL_AUTO_ASSETS || '').trim();
      if (e) return !/^(0|false|no|off)$/i.test(e);
      return !(f.autoRebuildAssets === false || /^(0|false|no|off)$/i.test(String(f.autoRebuildAssets == null ? '' : f.autoRebuildAssets).trim()));
    })(),
    // 世界位置：`--world-dir` / 多世界模组会把世界挪出 SERVER_DIR，这两项让人能显式说出来
    worldDir: f.worldDir || process.env.MC_PANEL_WORLD_DIR || '',
    extraWorldDirs: xwF.length ? xwF : xwE,
    // 留在盘上的旧测试存档也是"含 level.dat 的目录"，会被世界发现收进去（备份因此变大变慢）。
    // 数据是用户的，面板不擅自删，给一条显式排除。
    skipWorldDirs: swF.length ? swF : swE,
    // 配置文件里**原本**写了什么（不含兜底与探测值）：给设置页回显用。
    // 不这么分的话，"自动探测出来的目录"会显示成"用户配的"，用户改完也看不出自己到底配没配过。
    file: { serverDir: f.serverDir || '', backupDir: f.backupDir || '',
      clientPackDirs: Array.isArray(f.clientPackDirs) ? f.clientPackDirs.join(';') : String(f.clientPackDirs || ''),
      assetJar: f.assetJar || '', worldDir: f.worldDir || '',
      extraWorldDirs: Array.isArray(f.extraWorldDirs) ? f.extraWorldDirs.join(';') : String(f.extraWorldDirs || ''),
      skipWorldDirs: Array.isArray(f.skipWorldDirs) ? f.skipWorldDirs.join(';') : String(f.skipWorldDirs || ''),
      serverVersion: f.serverVersion || '',
      title: f.title || '', startCommand: f.startCommand || '', javaXmx: f.javaXmx || '',
      backupKeep: f.backupKeep != null ? String(f.backupKeep) : '', logKeep: f.logKeep != null ? String(f.logKeep) : '' },
    src
  };
}
let CFG = loadCfg();
let SERVER_DIR = CFG.serverDir || '';
let PROPS = path.join(SERVER_DIR, 'server.properties');
let LOG = path.join(SERVER_DIR, 'logs', 'latest.log');
let BACKUP_DIR = CFG.backupDir;
const AUDIT = path.join(__dirname, 'audit.log');
const MET_PS1 = path.join(__dirname, 'metrics.ps1');
let PANEL_PORT = CFG.port;
// 服务端类型探测：RCON 的口径只有两类 —— 专用服（原版/Forge/NeoForge/Fabric/Paper/Spigot/…）
// 都继承原版 DedicatedServer，server.properties 里开 enable-rcon 就有；只有代理端（Velocity/Bungee）
// 没有 server.properties，才需要插件。所以新手引导里的每一步都得按探测结果给文案。
// 内网穿透真实 IP：frp/HAProxy 发 PROXY protocol，服务端必须能读。
// 2026-12-12 查 Modrinth：HAProxyCompat 1.1.0 明确支持 NeoForge/Fabric 26.1–26.3（FRP/nginx/HAProxy/Traefik）；
// Paper 系 1.18.2+ 自带 proxies.proxy-protocol；Spigot/原版没有原生支持，不能假装能一键。
const REALIP_MODS = [
  { id: 'haproxycompat', name: 'HAProxyCompat', projectId: 'qepfBTp0', version: '1.1.x',
    games: '1.21–1.21.11 / 26.1–26.3', loaders: ['neoforge', 'fabric'], license: 'GPL-3.0-or-later', auto: true,
    url: 'https://modrinth.com/mod/haproxycompat',
    note: '明确支持 FRP / nginx / HAProxy / Traefik；NeoForge 26.3 一键安装时面板会自动修复上游 1.1.x 的 COMMON 配置类型崩溃问题。' },
  { id: 'proxy-protocol-support', name: 'Proxy Protocol Support', projectId: 'mfONdVnp', version: '1.2.2-fabric',
    games: '26.1–26.3（Fabric）', loaders: ['fabric', 'forge', 'quilt'], license: 'MIT', auto: true,
    url: 'https://modrinth.com/mod/proxy-protocol-support',
    note: 'Fabric/Quilt/Forge 的通用 PROXY 支持；版本按项目实际发布取。' },
  { id: 'fabric-proxy-wrapper', name: 'PROXY protocol Wrapper', projectId: 'rFnIYJfP', version: '1.1',
    games: '26.3 / 1.21.11', loaders: ['fabric'], license: 'GPL-3.0-or-later', auto: true,
    url: 'https://modrinth.com/mod/fabric-proxy-wrapper',
    note: '只做 PROXY v2，轻量；26.3 Fabric 可用。' },
  { id: 'properproxyprotocol', name: 'ProperProxyProtocol', projectId: 'VVMQoiHH', version: '1.1.0',
    games: '1.20.1–1.21.9', loaders: ['neoforge', 'forge', 'fabric'], license: 'All-Rights-Reserved', auto: false,
    url: 'https://modrinth.com/mod/properproxyprotocol',
    note: '老版本 NeoForge/Forge/Fabric 的备选；许可证不是开源许可，面板只给链接不代取。' },
  { id: 'ng-haproxy-support', name: 'NG HaProxy Support', projectId: '1xfuW2Hz', version: '1.0.0',
    games: '1.20.1（Forge）', loaders: ['forge'], license: 'MIT', auto: true,
    url: 'https://modrinth.com/mod/ng-haproxy-support',
    note: 'Forge 1.20.1 的 PROXY 支持；从 Fabric 版移植。' }
];
const REALIP_PAPER_KINDS = ['paper', 'purpur', 'pufferfish', 'folia', 'leaf', 'leaves', 'gale'];
const REALIP_MOD_KINDS = ['neoforge', 'forge', 'fabric', 'quilt'];
function realIpModFor(kind, mc) {
  const loaders = REALIP_MOD_KINDS.includes(kind) ? [kind] : [];
  if (!loaders.length) return null;
  if (kind === 'forge' && String(mc || '').startsWith('1.20.1'))
    return REALIP_MODS.find(x => x.id === 'ng-haproxy-support');
  const modern = !mc || /^26\./.test(String(mc || '')) || /^1\.21/.test(String(mc || ''));
  if (modern && (kind === 'neoforge' || kind === 'fabric')) {
    const h = REALIP_MODS.find(x => x.id === 'haproxycompat');
    if (h) return h;
  }
  return REALIP_MODS.find(x => x.id === 'properproxyprotocol' && x.loaders.includes(kind)) || null;
}
const RCON_GUIDE = {  checkedAt: '2026-12-12',
  // 2026-12-12 实测/查证：PaperMC 文档的 server.properties 明确列出 enable-rcon /
  // rcon.port / rcon.password；Spigot/Bukkit 系与混合端继承同一套 DedicatedServer。
  // 3.9–3.36 曾把这一家子判成"要插件"，是错的，3.37 起全量更正。
  builtinNote: '原版、Forge、NeoForge、Fabric、Quilt、Sponge，以及 Paper/Spigot/Bukkit/Purpur/Folia/Leaf/Gale/混合端，' +
    '都用原版内置 RCON：server.properties 里 enable-rcon=true + rcon.port + rcon.password，不用装 mod/插件。',
  proxy: {
    velocity: {
      label: 'Velocity 代理',
      note: '代理端没有 server.properties，也没有内置 RCON，必须装一个 RCON 插件。',
      plugins: [
        { id: 'velocircon', name: 'Velocircon', projectId: 'KkmSfl3v', version: '1.0.7',
          game: 'Minecraft 26.1–26.3', loader: 'Velocity', license: 'GPL-3.0-only',
          url: 'https://modrinth.com/plugin/velocircon', auto: true,
          note: '与 26.3 同期更新，26.3 优先选这个；面板可直接取回并装进 plugins/。' },
        { id: 'velocity-rcon', name: 'Velocity-rcon', projectId: 'dNEoLOyo', version: '1.0.0',
          game: 'Minecraft 26.1–26.2', loader: 'Velocity 3.3.x–4.0.0', license: 'MIT',
          url: 'https://modrinth.com/plugin/velocity-rcon', auto: true,
          note: '新版，明确支持 Velocity 4.0.0；26.3 未标兼容，升级前先看项目页。' }
      ]
    },
    bungee: {
      label: 'BungeeCord / Waterfall 代理',
      note: '代理端没有内置 RCON；Modrinth 上没有可直接取回的等价条目，下面这个要手动下载。',
      plugins: [
        { id: 'bungeecord-rcon', name: 'Bungeecord RCON', version: '2.1',
          game: 'BungeeCord / Waterfall', loader: 'BungeeCord', license: '见项目页',
          url: 'https://www.spigotmc.org/resources/bungeecord-rcon.5817/', auto: false,
          note: 'SpigotMC 资源；下载后把 jar 放进代理的 plugins/，重启代理。面板不代取。' }
      ]
    }
  }
};
function detectServerKind(dir) {
  const out = { kind: 'unknown', label: '没认出来', rcon: 'unknown', mods: 0, java: null, proxy: false, bedrock: false };
  if (!dir) return out;
  // ---- 代理端先判：它们**没有世界**，放到 hasWorld 后面就永远轮不到 —— 会一直显示"没认出来"。
  // 判据只看根目录特征文件，jar 名只作辅助（velocity 的启动 jar 常被改名）。
  const filesAll = (() => { try { return fs.readdirSync(dir).map(f => f.toLowerCase()); } catch (e) { return []; } })();
  const hasFile = re => filesAll.some(f => re.test(f));
  const cfgHasAny = re => { try { return fs.readdirSync(path.join(dir, 'config')).some(f => re.test(f.toLowerCase())); } catch (e) { return false; } };
  const PROXIES = [
    [/^velocity\.toml$/, 'velocity', 'Velocity 代理'],
    [/^velocity(\S*)\.jar$/, 'velocity', 'Velocity 代理'],
    [/^modules\.yml$/, 'bungee', 'BungeeCord 代理'],        // BungeeCord 启动即拉出 modules.yml；Waterfall 继承它
    [/^bungee\S*\.jar$/, 'bungee', 'BungeeCord 代理'],
    [/^waterfall\S*\.jar$/, 'bungee', 'Waterfall 代理（BungeeCord 系）']
  ];
  for (const [re, kind, label] of PROXIES) {
    if (hasFile(re)) {
      out.kind = kind; out.label = label; out.proxy = true;
      // Velocity/Bungee 都没有内置 RCON（原版 RCON 是服务端功能，代理根本没有 server.properties），
      // 指令通道只能靠插件；这和 Bukkit 家族不同 —— Paper/Spigot 自己就是服务端，内置 RCON 可用。
      out.rcon = 'plugin';
      return out;
    }
  }
  if (!hasWorld(dir)) return out;
  let jars = [];
  try { jars = fs.readdirSync(path.join(dir, 'mods')).filter(f => /\.jar$/i.test(f)); } catch (e) {}
  out.mods = jars.length;
  const low = jars.map(j => j.toLowerCase()).join(' ');
  const files = filesAll;
  const has = re => files.some(f => re.test(f));
  // Bukkit 家族（Paper/Spigot/Bukkit）第一次启动都会拉出 bukkit.yml / permissions.yml，
  // 而 config/ 目录里的 paper 配置是新版 Paper 的落点 —— 光看 jar 名字不够：
  // 真机识别矩阵里，把 jar 改名成 server.jar 的 Spigot / 只留下 bukkit.yml 的 Paper 都被判成了"原版"，
  // 判成原版就只会少一条更准确的类型标签；RCON 通道本身这两类都是内置的，不能再说成"要插件"。
  const cfgHas = cfgHasAny;
  // 顺序讲究：混合端（Mohist/Arclight/Magma）的 jar 名里往往也带 forge 字样，要先认混合端再落 forge；
  // Paper 系分叉（Purpur/Pufferfish/Folia）会同时留下 paper 的 yml，也要先认分叉再落 paper。
  if (/mohist/.test(low) || has(/^mohist\S*\.jar$/)) out.kind = 'mohist';
  else if (/arclight/.test(low) || has(/^arclight\S*\.jar$/)) out.kind = 'arclight';
  else if (/magma/.test(low) || has(/^magma\S*\.jar$/)) out.kind = 'magma';
  // Plazma：Forge + Paper 混合端（jar 名常带 forge 字样），与 Mohist/Arclight/Magma 同一族，先认混合端再落 forge。
  else if (has(/^plazma\S*\.jar$/) || has(/^plazma\.yml$/)) out.kind = 'plazma';
  // CatServer / Banner：Forge+Bukkit 混合端（1.12.2 / 现代），jar 名常带 forge 字样，要先于 forge 落位。
  // Crucible：1.12.2 的 Forge 优化端，按 forge 同族口径走内置 RCON。
  else if (/catserver/.test(low) || has(/^catserver\S*\.jar$/) || has(/^catserver\.yml$/)) out.kind = 'catserver';
  else if (/banner/.test(low) || has(/^banner\S*\.jar$/) || has(/^banner\.yml$/)) out.kind = 'banner';
  else if (/crucible/.test(low) || has(/^crucible\S*\.jar$/)) out.kind = 'crucible';
  else if (/purpur/.test(low) || has(/^purpur\S*\.jar$/) || has(/^purpur\S*\.yml$/) || cfgHas(/^purpur[\w-]*\.yml$/)) out.kind = 'purpur';
  else if (/pufferfish/.test(low) || has(/^pufferfish\S*\.(jar|yml)$/) || cfgHas(/^pufferfish[\w-]*\.yml$/)) out.kind = 'pufferfish';
  else if (/folia/.test(low) || has(/^folia\S*\.(jar|yml)$/) || cfgHas(/^folia[\w-]*\.yml$/)) out.kind = 'folia';
  // Leaf / Gale：现代 Paper 分叉，没有 mods/（只有 plugins/），靠根目录 jar / leaf.yml|leaf-global.yml / config 下的 gale*.yml 认。
  else if (has(/^leaf(-\S+)?\.jar$/) || has(/^leaf\.yml$/) || has(/^leaf-global\.yml$/) || cfgHas(/^leaf[\w-]*\.yml$/)) out.kind = 'leaf';
  // Leaves：同为现代 Paper 分叉（常被误判成 bukkit）。jar 名是 leaves-*.jar，不会和上面 leaf 的 ^leaf(-\S+)?\.jar$ 撞——那个正则不匹配 leaves（leaf 后必须紧跟 - 或直接 .jar，多出来的 ves 兜不住），所以之前一路落到 hasPluginJar→bukkit
  else if (has(/^leaves(-\S+)?\.jar$/) || cfgHas(/^leaves[\w-]*\.yml$/)) out.kind = 'leaves';
  else if (has(/^gale(-\S+)?\.jar$/) || cfgHas(/^gale[\w-]*\.yml$/)) out.kind = 'gale';
  else if (/quilt[-_]?loader/.test(low) || cfgHas(/^quilt[\w-]*\.json$/)) out.kind = 'quilt';
  else if (/spongeforge|spongevanilla/.test(low) || fs.existsSync(path.join(dir, 'config', 'sponge'))) out.kind = 'sponge';
  else if (/neoforge/.test(low)) out.kind = 'neoforge';
  else if (/\bforge\b/.test(low)) out.kind = 'forge';
  else if (/fabric-loader|fabric-api/.test(low)) out.kind = 'fabric';
  // Canvas：基于 Fabric 的纯服务端（jar 名 canvas-*.jar，通常带 mods/ 不带 plugins/）；按 fabric 同族口径走内置 RCON。
  else if (has(/^canvas(-\S+)?\.jar$/) || has(/^canvas\.yml$/)) out.kind = 'canvas';
  // 基岩版服务端：Nukkit / PowerNukkitX（Java）、PocketMine-MP（PHP）。它们也用 enable-rcon 思路，
  // 但 RCON 配置在 nukkit.yml / server.properties，不是原版那套 server.properties 同款路径，单独标 bedrock。
  else if (/nukkit/.test(low) || has(/^nukkit\S*\.jar$/) || has(/^powernukkitx\S*\.jar$/) || has(/^nukkit\.yml$/)) { out.kind = 'nukkit'; out.bedrock = true; }
  else if (has(/^pocketmine-mp\.phar$/) || /pocketmine/.test(low)) { out.kind = 'pocketmine'; out.bedrock = true; }
  else if (has(/^paper(-\S+)?\.jar$/) || has(/^paper\.yml$/) || has(/^paper-global\.yml$/) || cfgHas(/^paper[\w-]*\.yml$/)) out.kind = 'paper';
  else if (has(/^spigot(-\S+)?\.jar$/) || has(/^spigot\.yml$/)) out.kind = 'spigot';
  else if (has(/^craftbukkit(-\S+)?\.jar$/) || has(/^bukkit\.jar$/) || has(/^bukkit\.yml$/) || has(/^permissions\.yml$/)) out.kind = 'bukkit';
  // 只有 plugins/ 而没有 mods/：这一家子的共同特征（原版/模组端都不会有这目录），
  // 就算 jar 被改名成 server.jar、一个 yml 都还没生成也能认出来，别再误报成"原版"
  const hasPluginJar = (() => {
    try { return fs.readdirSync(path.join(dir, 'plugins')).some(f => /\.jar$/i.test(f)); } catch (e) { return false; }
  })();
  if (out.kind === 'unknown' && hasPluginJar) { out.kind = 'bukkit'; }
  else if (out.kind === 'unknown' && jars.length === 0) out.kind = 'vanilla';
  // 从启动脚本/版本文件里捞版本号，纯粹给引导文案用（"你的是 26.3"这种），拿不到就留空
  try {
    const mf = path.join(dir, 'version.json');
    if (fs.existsSync(mf)) { const v = json(mf, null); if (v && v.version) out.java = String(v.version).slice(0, 24); }
  } catch (e) {}
  // rcon 口径（3.37 更正）：只有代理端要插件；所有专用服（含 Bukkit 家族与混合端）继承原版
  // DedicatedServer 的 enable-rcon。3.9–3.36 把 Paper/Spigot/Bukkit 写成"没有内置 RCON"是错的，
  // PaperMC 文档的 server.properties 明确有 enable-rcon。没真机跑过的分叉仍按上游继承推断。
  out.rcon = out.kind === 'unknown' ? 'unknown'
    : (['velocity', 'bungee'].includes(out.kind) ? 'plugin' : 'built-in');
  out.label = {
    neoforge: 'NeoForge', forge: 'Forge', fabric: 'Fabric', quilt: 'Quilt', sponge: 'Sponge',
    paper: 'Paper', purpur: 'Purpur', pufferfish: 'Pufferfish', folia: 'Folia',
    leaf: 'Leaf', leaves: 'Leaves', gale: 'Gale', canvas: 'Canvas',
    spigot: 'Spigot', bukkit: 'Bukkit', mohist: 'Mohist（混合端）', arclight: 'Arclight（混合端）',
    magma: 'Magma（混合端）', plazma: 'Plazma（混合端）', vanilla: '原版',
    catserver: 'CatServer（Forge+Bukkit 混合端）', banner: 'Banner（Fabric+Bukkit 混合端）',
    crucible: 'Crucible（Forge 优化端）', nukkit: 'Nukkit / PowerNukkitX（基岩版）', pocketmine: 'PocketMine-MP（基岩版·PHP）'
  }[out.kind] || out.label;
  return out;
}
// ---------- 部署形态感知（3.15「部署形态适配」）----------
// 面板自己跑在什么环境里：是不是容器、是不是 root、平台、怎么被访问到。
// 这些信息用来给"部署形态适配"——比如挂在反向代理子路径下、或想让面板开机自启时，引导才不会给错建议。
// detectContainer 只查文件系统，不碰 CFG；root 可注入（自检用它临时造 /.dockerenv、/proc/1/cgroup 验），生产走默认 '/'.
function detectContainer(root) {
  const r = (root && root !== '/') ? root : '';
  try { if (fs.existsSync(path.join(r || '/', '.dockerenv'))) return { container: true, containerKind: null }; } catch (e) {}
  // cgroup 是 Linux 容器最硬的信号；非 Linux 上这个路径本就不存在，try/catch 直接吞掉返回 false，
  // 所以不按平台提前 return——既不影响真机结论，又让自检能在任意平台用"注入临时 root + 造真 cgroup 文件"来验。
  try {
    const cg = fs.readFileSync(path.join(r || '/', 'proc', '1', 'cgroup'), 'utf8');
    if (/docker|kubepods|containerd|cri-o|podman/i.test(cg))
      return { container: true, containerKind: /kube/i.test(cg) ? 'k8s' : (/podman/i.test(cg) ? 'podman' : 'docker') };
  } catch (e) {}
  return { container: false, containerKind: null };
}
function detectInit(root) {
  // 认面板自己跑在什么 init 下，给"开机自启"引导选对单元类型（而不是永远只给 systemd）。
  // 与 detectContainer 一样只查文件系统、可注入 root（自检造 /run/systemd/system 等验）；生产走默认 ''（查真实根）。
  const r = (root && root !== '/') ? root : '';
  const ex = f => { try { return fs.existsSync(path.join(r || '/', f)); } catch (e) { return false; } };
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'launchd';
  if (ex('run/systemd/system')) return 'systemd';
  if (ex('sbin/openrc') || ex('etc/init.d')) return 'openrc';
  if (ex('etc/rc.d')) return 'bsd';
  return 'unknown';
}
function detectDeploy(root) {
  const isWin = process.platform === 'win32', isMac = process.platform === 'darwin';
  const platform = isWin ? 'win' : (isMac ? 'mac' : 'linux');
  const c = detectContainer(root);
  let rootUser = null;
  try { if (typeof process.getuid === 'function') rootUser = process.getuid() === 0; } catch (e) {}
  const host = CFG.host || '127.0.0.1';
  return {
    platform,
    container: c.container, containerKind: c.containerKind,
    root: rootUser,                       // true/false/null(未知，如 Windows 普通会话)
    node: process.execPath, script: __filename, cwd: process.cwd(),
    basePath: CFG.basePath || '',
    reverseSubpath: !!CFG.basePath,
    listenPublic: (host === '0.0.0.0' || host === '::' || host === ''),
    host, port: CFG.port,
    init: detectInit(root)
  };
}
// 反向代理子路径片段（3.12/3.15「部署形态」的延续）：只生成文本返回，绝不写系统目录——
// 落盘由用户自己来（也避开了权限/路径的坑）。支持 nginx / caddy / apache 三种常见反代。
function proxySnippet(kind, opts) {
  const base = String((opts && opts.basePath) || '').replace(/\/+$/, '');
  const host = (opts && opts.host) || '127.0.0.1';
  const port = (opts && opts.port) || 8899;
  const up = base ? base + '/' : '/';
  if (kind === 'nginx') {
    return `location ${base || '/'} {\n    proxy_pass http://${host}:${port}${up};\n` +
      `    proxy_http_version 1.1;\n    proxy_set_header Upgrade $http_upgrade;\n` +
      `    proxy_set_header Connection "upgrade";\n    proxy_set_header Host $host;\n    proxy_set_header X-Real-IP $remote_addr;\n}`;
  }
  if (kind === 'caddy') {
    return `${base || '/'} {\n    reverse_proxy ${host}:${port}\n    header_up Host {host}\n    header_up X-Real-IP {remote_host}\n}`;
  }
  if (kind === 'apache') {
    return `<Location "${base || '/'}">\n    ProxyPass "http://${host}:${port}${up}"\n` +
      `    ProxyPassReverse "http://${host}:${port}${up}"\n</Location>\n` +
      `# 需启用 proxy / proxy_http / proxy_wstunnel 模块（a2enmod proxy proxy_http proxy_wstunnel）`;
  }
  return '';
}
let KIND = detectServerKind(SERVER_DIR);
// 客户端整合包（可选）：用于"服务端必需模组是否也在包里"的一致性检查。
// 不写死中文目录名 —— 配置里给 clientPackDirs，没给就在根目录下找"某个子目录/mods 里有 jar"的那些。
function detectClientPacks() {
  const out = [];
  try {
    for (const d of fs.readdirSync(ROOT)) {
      if (d === 'server' || d === 'panel' || d.startsWith('.')) continue;
      const p = path.join(ROOT, d, 'mods');
      try { if (fs.statSync(p).isDirectory() && fs.readdirSync(p).some(f => /\.jar$/i.test(f))) out.push(p); } catch (e) {}
    }
  } catch (e) {}
  return out;
}
let CLIENT_PACK_MODS = (CFG.clientPackDirs && CFG.clientPackDirs.length ? CFG.clientPackDirs : detectClientPacks())
  .map(p => path.resolve(p));
function readPackJars() {
  const out = [];
  for (const d of CLIENT_PACK_MODS) { try { for (const f of fs.readdirSync(d)) if (/\.jar$/i.test(f)) out.push(f); } catch (e) {} }
  return out;
}
// 客户端整合包按 modId 建索引，而不是只比文件名：服务端 foo-1.0.jar、整合包 foo-1.1.jar
// 是同一个模组，旧逻辑会把它判成"缺失"，还会让人再复制一份同名模组进去。
// 45 秒缓存：parity 页会连续请求列表 + dry-run，不必每次都把几十个 jar 重新开包。
let PACK_IDX = { at: 0, key: '', data: null };
function clientPackIndex(force) {
  const key = CLIENT_PACK_MODS.join('|');
  if (!force && PACK_IDX.data && PACK_IDX.key === key && Date.now() - PACK_IDX.at < 45000) return PACK_IDX.data;
  const entries = [], byId = new Map();
  for (const d of CLIENT_PACK_MODS) {
    let list = [];
    try { list = fs.readdirSync(d).filter(f => /\.jar$/i.test(f)); } catch (e) { continue; }
    for (const f of list) {
      let id = '';
      try { id = modIdOf(path.join(d, f)); } catch (e) {}
      const rec = { file: f, dir: d, id: id || '' };
      entries.push(rec);
      if (id) byId.set(id, rec);
    }
  }
  const data = { entries, byId, files: entries.map(e => e.file), dirs: CLIENT_PACK_MODS.slice(), at: Date.now() };
  PACK_IDX = { at: Date.now(), key, data };
  return data;
}
// ==================== 版本号 ====================
// 规矩（用户定的，以后每次改动都要照做）：改了面板就升这里的版本，并在 panel/CHANGELOG.md 顶部加一条。
// 判级：修 bug / 调参数 = 补丁位（1.0.1）；加功能 / 加页面 = 次版本（1.1.0）；接口或数据结构不兼容 = 主版本（2.0.0）。
// 页面右上角、/api/status、启动日志和「进程/穿透」页都读这一个常量，别在别处再写一遍数字。
const VERSION = '0.9beta';
const CHANGELOG_F = path.join(__dirname, 'CHANGELOG.md');
const RSTATE_F = path.join(__dirname, 'rcon-state.json');   // 记"跑着的服务端还在用哪个密码"
// 脚本/命令行用的 API 令牌：优先级 = MC_PANEL_TOKEN > panel.token 文件 > 新生成并落盘。
// 落盘是为了让令牌跨重启稳定（外部脚本、自检、备份任务都能长期用），但它**永远不出现在发给浏览器的 HTML 里**
// —— 以前是注入首页的，谁能在浏览器里打开这个端口就等于拿到全部管理权，现在改成要登录。
const TOKEN_F = path.join(__dirname, 'panel.token');
const TOKEN_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;
const TOKEN = (() => {
  if (TOKEN_RE.test(process.env.MC_PANEL_TOKEN || '')) return process.env.MC_PANEL_TOKEN;
  try { const t = fs.readFileSync(TOKEN_F, 'utf8').trim(); if (TOKEN_RE.test(t)) return t; } catch (e) {}
  const t = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(TOKEN_F, t + '\n'); } catch (e) {} lockFile(TOKEN_F);
  return t;
})();

// ============================ RCON ============================
// 每条指令新建一条连接。旧写法复用长连接：服务端掐掉后本机 socket 还在（半开），
// write 成功但永远等不到回音，于是面板所有指令都静默返回空串 —— 实测就这样哑了一下午。
class Rcon {
  constructor() { this.stats = { ok: 0, fail: 0, lastMs: 0, lastAt: 0, lastErr: '', lastCmd: '' }; }
  creds() {
    if (KIND && KIND.proxy) {
      const ps = proxyRconState();
      if (!ps || !ps.configured || !ps.port) throw new Error('代理端 RCON 没配置好（需要已启用且设置非空密码的 Velocircon / Velocity-rcon 配置）');
      return { port: ps.port, pass: ps.pass, stale: false };
    }
    const p = readProps();
    const port = +(p['rcon.port'] || 25575), filePw = p['rcon.password'] || '';
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error('server.properties 里的 rcon.port 不合法（现在是「' + String(p['rcon.port']).slice(0, 20) + '」）：要 1–65535 的整数，改完重启服务端');
    // 轮换过密码但服务器还没重启时，跑着的服务端仍在用旧密码（这项改动要重启才生效）。
    // 这时必须继续用旧密码连，否则面板所有指令都会静默失败 —— 今天就栽在这个坑上一下午。
    const st = json(RSTATE_F, null);
    if (st && typeof st.inUse === 'string' && st.inUse && st.inUse !== filePw) {
      const jp = javaProc();
      if (jp && jp.pid === st.pid) return { port, pass: st.inUse, stale: true };
      try { fs.unlinkSync(RSTATE_F); } catch (e) {}        // 服务端换过进程 = 新密码已经生效
    }
    return { port, pass: filePw, stale: false };
  }
  mark(e, b) { e.beforeWrite = !!b; return e; }
  // 一次连接串行跑若干条指令：发一条 → 等它的回包收完 → 再发下一条。
  // 实测 26.3 的服务端在同一条连接上被"连着写好几条"时只会回第一条，然后直接掐连接，
  // 后面的指令到底有没有执行看不出来（等于静默丢指令），所以绝不能连发。
  session(commands, waitMs) {
    return new Promise((resolve, reject) => {
      // RCON 没开/端口写坏时不要连 4 秒再抛 ECONNREFUSED：先把真正的原因说清楚。
      // 这里抛出的错误会由 Rcon.run 标成 rconDown，HTTP 层回 409 而不是 500。
      const problem = rconConfigProblem();
      if (problem) return reject(this.mark(new Error(problem), true));
      const { port, pass } = this.creds();
      if (!pass) return reject(this.mark(new Error('server.properties 里 rcon.password 为空'), true));
      const s = new net.Socket();
      // 发出指令后最多等 1.2 秒"第一个包"：save-all / backup local 这类要跑几秒才有回音的指令，
      // 等太短会直接返回空串，界面上看着像"没执行"。收到包就立刻推进下一条（见下面 data 处理）。
      const FIRST_WAIT = 1200;
      const st = { data: Buffer.alloc(0), authOk: false, done: false, idx: 0, curId: 0, chunks: [], got: [], settle: null };
      const packet = (id, type, body) => {
        const payload = Buffer.concat([int32(id), int32(type), Buffer.from(String(body), 'utf8'), Buffer.from([0, 0])]);
        return Buffer.concat([int32(payload.length), payload]);
      };
      const hard = setTimeout(() => finish(this.mark(new Error('RCON ' + waitMs + 'ms 只跑完 ' + st.idx + '/' + commands.length + ' 条'), !st.authOk && st.idx === 0)), waitMs);
      function finish(err) {
        if (st.done) return; st.done = true;
        clearTimeout(hard); clearTimeout(st.settle);
        try { s.destroy(); } catch (e) {}
        if (err) return reject(err);
        resolve(commands.map((c, i) => String(st.got[i] || '')));
      }
      const sendNext = () => {
        if (st.done) return;
        if (st.idx >= commands.length) return finish();
        st.curId = st.idx + 2;
        st.chunks = [];
        s.write(packet(st.curId, 2, commands[st.idx]));
        arm(FIRST_WAIT);
      };
      const arm = ms => {
        clearTimeout(st.settle);
        st.settle = setTimeout(() => {
          if (st.done) return;
          st.got[st.idx] = Buffer.concat(st.chunks).toString('utf8').replace(/\0[\s\S]*$/, '');
          st.chunks = []; st.idx++; st.curId = 0;
          sendNext();
        }, ms);
      };
      s.on('error', e => finish(this.mark(e, !st.authOk && st.idx === 0)));
      s.on('close', () => { if (!st.done) finish(this.mark(new Error(st.authOk ? 'RCON 连接被服务端提前关闭（跑到第 ' + st.idx + '/' + commands.length + ' 条）' : 'RCON 一连上就被断开（密码不匹配？）'), !st.authOk)); });
      s.setTimeout(4000, () => finish(this.mark(new Error('RCON 4s 没能连上（服务端没在监听该端口？）'), true)));
      s.connect(port, '127.0.0.1', () => { s.setTimeout(0); s.write(packet(1, 3, pass)); });
      s.on('data', d => {
        st.data = Buffer.concat([st.data, d]);
        while (st.data.length >= 12) {
          const len = st.data.readInt32LE(0);
          if (len < 10 || len > 8 << 20 || st.data.length < len + 4) break;
          const rid = st.data.readInt32LE(4);
          const body = st.data.subarray(12, 4 + len).toString('utf8');
          st.data = st.data.subarray(len + 4);
          if (rid === 1) { if (!st.authOk) { st.authOk = true; sendNext(); } continue; }
          if (rid === -1) { finish(this.mark(new Error('RCON 认证失败：server.properties 里的密码和服务端当前用的不一致（改过密码要重启服务器才生效）'), false)); return; }
          if (rid !== st.curId) continue;                     // 迟到的旧回包，丢掉不要串位
          st.chunks.push(Buffer.from(body, 'utf8'));
          // 收到这条指令的第一个完整帧就当它答完了，立刻发下一条。
          // 实测 26.3 的 RCON 一条指令回一个 COMMAND_RESPONSE 帧（长度字段在包里，半截帧上面已经
          // 用 st.data.length < len+4 卡住不会误判），所以等 150ms 静默纯属白等：
          // 5 条指令省 0.6 秒，礼包那种 40 条的批次省 6 秒。真出现分帧的指令再退回静默模式。
          clearTimeout(st.settle);
          st.got[st.idx] = Buffer.concat(st.chunks).toString('utf8').replace(/\0[\s\S]*$/, '');
          st.chunks = []; st.idx++; st.curId = 0;
          sendNext();
        }
      });
    });
  }
  async run(commands, waitMs) {
    const t0 = Date.now();
    const budget = waitMs || (3000 + commands.length * 300);   // 串行；收到回包就推进，单条实测 20-40ms，慢指令靠 FIRST_WAIT 兜
    let outs = null, err = '', lastErr = null;
    for (let a = 0; a < 2; a++) {
      try { outs = await this.session(commands, budget); err = ''; break; }
      catch (e) {
        lastErr = e;
        err = e.message || String(e);
        if (!e.beforeWrite) break;          // 指令可能已经生效了，绝不能重发（give 会发双份）
        if (a === 1) break;
        await new Promise(r => setTimeout(r, 250));
      }
    }
    const ms = Date.now() - t0;
    this.stats.lastMs = ms; this.stats.lastAt = Date.now(); this.stats.lastErr = err;
    this.stats.lastCmd = String(commands[0]).slice(0, 80) + (commands.length > 1 ? ' 等 ' + commands.length + ' 条' : '');
    if (err) this.stats.fail++; else this.stats.ok++;
    commands.forEach((c, i) => ledger(c, outs ? outs[i] : '', err, ms));
    if (err) {
      // 把"这是 RCON 不可用"带回 HTTP 层：以前只有一句 message，统一出口只能回 500，
      // 而 500 会让页面以为面板自己崩了。保留 beforeWrite 供调用方判断指令是否可能已生效。
      const e2 = new Error('RCON 失败：' + err);
      e2.rconDown = true;
      e2.beforeWrite = !!(lastErr && lastErr.beforeWrite);
      throw e2;
    }
    return outs;
  }
  cmd(command) { return this.run([command]).then(a => a[0]); }
}
const int32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b; };
const rcon = new Rcon();

// ---- 通知推送（巡检高危 / 安全高危 时把结论推到 Discord / 钉钉 / 飞书） ----
// 不和 panel.config.json 那套「路径/标题」优先级逻辑搅在一起，独立一份 notify.json：
// 读不到就回落默认（reportHigh 默认开，securityHigh 默认关）。webhook 地址只存在用户自己的机器上。
const NOTIFY_F = path.join(__dirname, 'notify.json');
// notify.json 里机密的处理口径与 server.properties 一致：**回显打码、写入遇遮罩值保留原值**。
// webhook 地址（钉钉 access_token / Discord webhook token）和 smtp 密码都算机密 —— 3.19.x 起
// 面板自己的机密一律不回显，这里补齐同一套。
const MASK = '••••••••（已配置，不显示）';
const isMasked = v => typeof v === 'string' && v.indexOf('••••') === 0;
function maskUrl(u) { return u ? MASK : ''; }
function maskSmtp(s) {
  if (!s || typeof s !== 'object') return undefined;
  const out = {};
  for (const k of ['host', 'port', 'from', 'secure', 'tls']) if (s[k] !== undefined) out[k] = s[k];
  if (s.user) out.user = s.user;                       // 用户名通常就是邮箱本身，回显有助确认配置
  if (s.pass) out.pass = MASK;
  return Object.keys(out).length ? out : undefined;
}
function loadNotify() {
  try {
    const j = JSON.parse(fs.readFileSync(NOTIFY_F, 'utf8').replace(/^\uFEFF/, ''));
    if (j && typeof j === 'object') {
      return {
        discord: typeof j.discord === 'string' ? j.discord : '',
        dingtalk: typeof j.dingtalk === 'string' ? j.dingtalk : '',
        feishu: typeof j.feishu === 'string' ? j.feishu : '',
        email: typeof j.email === 'string' ? j.email : '',
        custom: (j.custom && typeof j.custom === 'object') ? {
          url: String(j.custom.url || ''),
          template: typeof j.custom.template === 'string' ? j.custom.template.slice(0, 2000) : '',
          token: typeof j.custom.token === 'string' ? j.custom.token : ''
        } : null,
        smtp: (j.smtp && typeof j.smtp === 'object') ? {
          host: String(j.smtp.host || ''), port: +j.smtp.port || 587,
          user: String(j.smtp.user || ''), pass: String(j.smtp.pass || ''),
          from: String(j.smtp.from || ''), secure: String(j.smtp.secure || ''),
          tls: j.smtp.tls === undefined ? undefined : String(j.smtp.tls)
        } : null,
        events: { reportHigh: !!(j.events && j.events.reportHigh), securityHigh: !!(j.events && j.events.securityHigh) }
      };
    }
  } catch (e) {}
  return { discord: '', dingtalk: '', feishu: '', email: '', custom: null, smtp: null, events: { reportHigh: true, securityHigh: false } };
}
let NOTIFY = loadNotify();
let lastSecNotify = '';   // 安全高危去重：记下上一次推过的那批高危标题，集合不变就不重复轰群
function saveNotify(cfg) {
  if (typeof cfg !== 'object' || !cfg) cfg = {};
  // 字段语义：undefined = 这一栏没传，保持原值；字符串（**含空串**）= 设置成它，遮罩值除外（= 保留原值）。
  // 以前空串会被当成"没传"，于是"清空 webhook 再保存"永远存不掉 —— 用户以为清了，告警还在往旧群里轰。
  const setStr = (fileV, incoming) => {
    if (incoming === undefined) return fileV;
    if (typeof incoming !== 'string') return fileV;
    if (isMasked(incoming)) return fileV;                  // 遮罩 = 保留原值
    return incoming.trim().slice(0, 2000);
  };
  const next = {
    discord: setStr(NOTIFY.discord, cfg.discord),
    dingtalk: setStr(NOTIFY.dingtalk, cfg.dingtalk),
    feishu: setStr(NOTIFY.feishu, cfg.feishu),
    email: setStr(NOTIFY.email, cfg.email),
    // custom（通用 webhook）：undefined = 不动；对象 = 逐键合并（token 遮罩保留）；url 清空 = 整个清除
    custom: cfg.custom === undefined ? NOTIFY.custom : (cfg.custom && typeof cfg.custom === 'object') ? (() => {
      const base = NOTIFY.custom || {}, inc = cfg.custom;
      // 只传 template 时不能把已有 url 当成空：undefined 的语义是"没传，保持原值"。
      // 以前这里直接看 inc.url，partial update 会把整个 custom 渠道清掉。
      const url = inc.url !== undefined ? String(inc.url || '').trim() : String(base.url || '').trim();
      if (!url) return null;
      const out = Object.assign({}, base, { url });
      if (inc.template !== undefined) out.template = String(inc.template).slice(0, 2000);
      if (inc.token !== undefined) out.token = isMasked(inc.token) ? base.token : String(inc.token).slice(0, 500);
      return out.url ? out : null;
    })() : null,
    // smtp 对象：整块传 null/undefined = 不动；传对象则逐键合并（遮罩密码保留原值，空串 = 清除）
    // smtp 语义：undefined = 不动；null 或传了对象但 host/user/pass 全空 = 清除；传对象 = 逐键合并
    // （遮罩密码保留原值；host 空视为清除 —— 否则"把主机清掉"存不下来，和上面 webhook 空串同一个坑）
    smtp: cfg.smtp === undefined ? NOTIFY.smtp : (cfg.smtp && typeof cfg.smtp === 'object') ? (() => {
      const base = NOTIFY.smtp || {};
      const inc = cfg.smtp;
      // 合并后的 host/user/pass 判断"是不是整块清空"：只看本次传入的三个键会把
      // {secure:true} 这种局部更新误判成"全空"并清掉 SMTP。undefined = 沿用 base。
      const pick = k => inc[k] !== undefined ? String(inc[k] == null ? '' : inc[k]).trim() : String(base[k] == null ? '' : base[k]).trim();
      const host = pick('host'), user = pick('user');
      const pass = inc.pass !== undefined && !isMasked(inc.pass) ? String(inc.pass || '').trim() : String(base.pass || '').trim();
      if (!host && !user && !pass) return null;
      const out = Object.assign({}, base);
      for (const k of ['host', 'port', 'user', 'from', 'secure', 'tls']) if (inc[k] !== undefined) out[k] = inc[k];
      if (inc.pass !== undefined) out.pass = isMasked(inc.pass) ? base.pass : String(inc.pass).slice(0, 200);
      return out.host ? out : null;
    })() : null,
    events: {
      reportHigh: cfg.events && typeof cfg.events.reportHigh === 'boolean' ? cfg.events.reportHigh : NOTIFY.events.reportHigh,
      securityHigh: cfg.events && typeof cfg.events.securityHigh === 'boolean' ? cfg.events.securityHigh : NOTIFY.events.securityHigh
    }
  };
  const tmp = NOTIFY_F + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 1));
  fs.renameSync(tmp, NOTIFY_F);
  JSON.parse(fs.readFileSync(NOTIFY_F, 'utf8').replace(/^\uFEFF/, '')); // 回读校验：写坏了这次就抛，不污染 NOTIFY
  NOTIFY = next;
  return NOTIFY;
}
// 往单个 webhook 发一段文本。各平台 body 形状不同，但都是「纯文本卡片」。
function postWebhook(platform, url, text) {
  return new Promise((resolve) => {
    let body;
    if (platform === 'discord') body = JSON.stringify({ content: text });
    else if (platform === 'dingtalk') body = JSON.stringify({ msgtype: 'text', text: { content: text } });
    else if (platform === 'feishu') body = JSON.stringify({ msg_type: 'text', content: { text: text } });
    else return resolve({ platform, ok: false, err: 'unsupported' });
    let u; try { u = new URL(url); } catch (e) { return resolve({ platform, ok: false, err: 'bad url' }); }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      ecdhCurve: u.protocol === 'https:' ? (MARKET.PQ_TLS_GROUP || undefined) : undefined,
    }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve({ platform, ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, resp: d.slice(0, 200) }));
    });
    req.on('error', e => resolve({ platform, ok: false, err: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ platform, ok: false, err: 'timeout' }); });
    req.write(body); req.end();
  });
}
// 把文本推到所有已配置的目标。fire-and-forget：调用方自己 .catch，不阻塞主流程。
// email 用面板自己写的零依赖 SMTP 客户端（sendMailSmtp，见下），没配 smtp.host 就跳过并如实说明。
function notify(opts) {
  const text = (opts && opts.title ? '【' + opts.title + '】' : '') + (opts && opts.body || '');
  const targets = [];
  if (NOTIFY.discord) targets.push(['discord', NOTIFY.discord]);
  if (NOTIFY.dingtalk) targets.push(['dingtalk', NOTIFY.dingtalk]);
  if (NOTIFY.feishu) targets.push(['feishu', NOTIFY.feishu]);
  if (NOTIFY.custom && NOTIFY.custom.url) targets.push(['custom', NOTIFY.custom.url]);
  if (NOTIFY.email && NOTIFY.smtp && NOTIFY.smtp.host) targets.push(['email', NOTIFY.email]);
  if (!targets.length) return Promise.resolve([]);
  return Promise.all(targets.map(([p, url]) => p === 'email'
    ? sendMailSmtp({ to: url, subject: opts && opts.title || 'MC 面板通知', text: opts && opts.body || '' }).then(r => Object.assign({ platform: 'email' }, r))
    : p === 'custom'
      ? postCustomWebhook(NOTIFY.custom, opts || {}).then(r => Object.assign({ platform: 'custom' }, r))
      : postWebhook(p, url, text)));
}
// ---- 阈值告警（3.26.0）----
// notify.json 回答"往哪发"，alerts.json 回答"什么情况下发"。分开存：
// 改阈值不该碰 webhook，改渠道也不该重启告警；自检还原配置时也各还原各的。
const ALERT_F = path.join(__dirname, 'alerts.json');
const ALERT_STATE_F = path.join(__dirname, 'alerts-state.json');
const ALERT_DEFAULT = { enabled: true, offline: true, cpuPct: 90, cpuSamples: 3, memMB: 0, diskFreeGB: 10, lagPerMin: 0, cooldownMin: 30, recover: true };
const ALERT_DEFS = {
  offline: { name: '服务端掉线', recover: '服务端重新在运行了' },
  cpu: { name: 'CPU 过高', recover: 'CPU 已回落到阈值以下' },
  mem: { name: '内存过高', recover: '内存已回落到阈值以下' },
  disk: { name: '磁盘剩余过低', recover: '磁盘剩余已回到阈值以上' },
  lag: { name: '服务端卡顿', recover: '最近一分钟不再有 Can\'t keep up' }
};
const alNum = (v, lo, hi, dflt) => { const n = +v; return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt; };
function loadAlerts() {
  try {
    const j = JSON.parse(fs.readFileSync(ALERT_F, 'utf8').replace(/^\uFEFF/, ''));
    if (j && typeof j === 'object') {
      const d = ALERT_DEFAULT;
      return {
        enabled: j.enabled !== false, offline: j.offline !== false, recover: j.recover !== false,
        cpuPct: alNum(j.cpuPct, 0, 100, d.cpuPct), cpuSamples: alNum(j.cpuSamples, 1, 30, d.cpuSamples),
        memMB: alNum(j.memMB, 0, 1048576, d.memMB), diskFreeGB: alNum(j.diskFreeGB, 0, 100000, d.diskFreeGB),
        lagPerMin: alNum(j.lagPerMin, 0, 10000, d.lagPerMin), cooldownMin: alNum(j.cooldownMin, 1, 1440, d.cooldownMin)
      };
    }
  } catch (e) {}
  return Object.assign({}, ALERT_DEFAULT);
}
let AL = loadAlerts();
let AL_LAST = {}, AL_ACTIVE = {}, AL_EVENTS = [], AL_CPU_RUN = 0;
function loadAlertState() {
  try {
    const j = JSON.parse(fs.readFileSync(ALERT_STATE_F, 'utf8').replace(/^\uFEFF/, ''));
    if (j && typeof j === 'object') {
      if (j.last && typeof j.last === 'object') for (const k of Object.keys(j.last)) { const n = +j.last[k]; if (n > 0) AL_LAST[k] = n; }
      if (Array.isArray(j.events)) AL_EVENTS = j.events.filter(x => x && x.at && x.key).slice(0, 30);
    }
  } catch (e) {}
}
function saveAlertState() {
  try {
    const tmp = ALERT_STATE_F + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ last: AL_LAST, events: AL_EVENTS.slice(0, 30) }));
    fs.renameSync(tmp, ALERT_STATE_F);
  } catch (e) {}
}
loadAlertState();
function saveAlerts(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('请求体要是一个 JSON 对象');
  const out = Object.assign({}, AL);
  for (const k of ['enabled', 'offline', 'recover']) if (cfg[k] !== undefined) out[k] = !!cfg[k];
  const num = (k, lo, hi, label) => {
    if (cfg[k] === undefined) return;
    const n = +cfg[k];
    if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(label + ' 要在 ' + lo + ' 到 ' + hi + ' 之间（收到 ' + JSON.stringify(cfg[k]) + '）');
    out[k] = Math.round(n);
  };
  num('cpuPct', 0, 100, 'CPU 阈值');
  num('cpuSamples', 1, 30, 'CPU 持续采样次数');
  num('memMB', 0, 1048576, '内存阈值');
  num('diskFreeGB', 0, 100000, '磁盘剩余阈值');
  num('lagPerMin', 0, 10000, '每分钟卡顿次数阈值');
  num('cooldownMin', 1, 1440, '冷却分钟数');
  const tmp = ALERT_F + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 1));
  fs.renameSync(tmp, ALERT_F);
  JSON.parse(fs.readFileSync(ALERT_F, 'utf8').replace(/^\uFEFF/, ''));   // 回读校验：写坏了这次就抛，不留下半个配置
  AL = out; AL_CPU_RUN = 0; AL_ACTIVE = {};   // 规则改了，旧的"正在告警"状态不再代表新规则，别拿它补发恢复
  audit('panel', '修改告警规则：' + (out.enabled ? '开' : '关') + ' · 掉线 ' + (out.offline ? '开' : '关')
    + ' · CPU≥' + out.cpuPct + '%×' + out.cpuSamples + ' · 内存≥' + out.memMB + 'MB · 磁盘≤' + out.diskFreeGB + 'GB · 卡顿≥' + out.lagPerMin + '/分');
  return AL;
}
function notifyTargetCount() {
  const n = NOTIFY;
  return (n.discord ? 1 : 0) + (n.dingtalk ? 1 : 0) + (n.feishu ? 1 : 0) + ((n.custom && n.custom.url) ? 1 : 0) + ((n.email && n.smtp && n.smtp.host) ? 1 : 0);
}
function alertCurrent() {
  const now = Date.now(), m = M || {};
  const sampled = !!(m.at && now - m.at < 90000);
  const lag1m = HIST.reduce((t, h) => (now - h.at <= 60000 ? t + (+h.lag || 0) : t), 0);
  return { at: now, sampled, java: !!m.java, cpuPct: +(m.cpuPct || 0), memMB: +(m.workingSetMB || 0),
    diskFreeGB: +(m.diskFreeGB || 0), lag1m, cpuRun: AL_CPU_RUN };
}
// advance=true 时把"连续高于阈值"的计数写回全局（只有采样循环能推它）；
// 手动"立即检查"走 advance=false，看一眼不改变告警状态。
function alertEval(cur, advance) {
  const R = AL, hits = [];
  if (!R.enabled || !cur.sampled) return hits;
  if (R.offline && !cur.java)
    hits.push({ key: 'offline', level: 'high', title: '【MC 面板告警】服务端没有在运行',
      body: '最新一次采样（' + Math.round((Date.now() - (M && M.at || Date.now())) / 1000) + ' 秒前）看不到 java 服务端进程。可能是崩了或被停了；面板本身还在跑。', value: '' });
  if (R.cpuPct > 0) {
    const above = cur.cpuPct >= R.cpuPct;
    const run = above ? AL_CPU_RUN + 1 : 0;
    if (advance) AL_CPU_RUN = run;
    if (above && run >= R.cpuSamples)
      hits.push({ key: 'cpu', level: 'wan', title: '【MC 面板告警】CPU 持续过高',
        body: 'java 单核口径 ' + cur.cpuPct + '%（阈值 ≥' + R.cpuPct + '%，已连续 ' + run + ' 次采样）', value: cur.cpuPct + '%' });
  }
  if (R.memMB > 0 && cur.memMB >= R.memMB)
    hits.push({ key: 'mem', level: 'wan', title: '【MC 面板告警】内存过高',
      body: 'java 工作集 ' + cur.memMB + ' MB（阈值 ≥' + R.memMB + ' MB）', value: cur.memMB + ' MB' });
  if (R.diskFreeGB > 0 && cur.diskFreeGB > 0 && cur.diskFreeGB <= R.diskFreeGB)
    hits.push({ key: 'disk', level: 'high', title: '【MC 面板告警】磁盘剩余过低',
      body: '面板所在磁盘只剩 ' + cur.diskFreeGB + ' GB（阈值 ≤' + R.diskFreeGB + ' GB）。快去清备份或扩容，磁盘满了会存档写坏。', value: cur.diskFreeGB + ' GB' });
  if (R.lagPerMin > 0 && cur.lag1m >= R.lagPerMin)
    hits.push({ key: 'lag', level: 'wan', title: '【MC 面板告警】服务端在卡',
      body: '最近一分钟 Can\'t keep up × ' + cur.lag1m + '（阈值 ≥' + R.lagPerMin + '）', value: cur.lag1m + ' 次/分' });
  return hits;
}
function alertRecord(ev) { AL_EVENTS.unshift(ev); AL_EVENTS = AL_EVENTS.slice(0, 30); saveAlertState(); }
async function alertFire(hit, cur, force) {
  const now = Date.now(), cool = AL.cooldownMin * 60000;
  if (!force && AL_LAST[hit.key] && now - AL_LAST[hit.key] < cool) return { skipped: true, key: hit.key };
  AL_LAST[hit.key] = now; AL_ACTIVE[hit.key] = true;
  const ev = { at: now, key: hit.key, level: hit.level, title: hit.title, body: hit.body, value: hit.value, sent: null, total: 0, note: '' };
  alertRecord(ev);
  const total = notifyTargetCount();
  if (!total) { ev.sent = 0; ev.total = 0; ev.note = '没有配置通知渠道，只在面板里记了一条'; saveAlertState(); return { event: ev, results: [] }; }
  let r = []; try { r = await notify({ title: hit.title, body: hit.body }); } catch (e) { ev.note = String(e.message || e).slice(0, 120); }
  ev.sent = r.filter(x => x.ok).length; ev.total = total;
  if (ev.sent < total) ev.note = '有 ' + (total - ev.sent) + ' 个渠道没发出去';
  saveAlertState();
  return { event: ev, results: r };
}
async function alertRecover(key) {
  if (!AL_ACTIVE[key]) return;
  const d = ALERT_DEFS[key] || { name: key, recover: '已恢复' };
  delete AL_ACTIVE[key];
  const ev = { at: Date.now(), key, level: 'ok', title: '【MC 面板恢复】' + d.name, body: d.recover, value: '', sent: null, total: 0, note: '' };
  alertRecord(ev);
  if (!notifyTargetCount()) { ev.sent = 0; ev.note = '没有配置通知渠道'; saveAlertState(); return; }
  let r = []; try { r = await notify({ title: ev.title, body: ev.body }); } catch (e) {}
  ev.sent = r.filter(x => x.ok).length; ev.total = r.length; saveAlertState();
}
function alertTick() {
  if (!AL.enabled) return;
  const cur = alertCurrent();
  if (!cur.sampled) return;
  const hits = alertEval(cur, true);
  const hitKeys = new Set(hits.map(h => h.key));
  for (const h of hits) {
    const last = AL_LAST[h.key] || 0;
    if (last && Date.now() - last < AL.cooldownMin * 60000) continue;
    alertFire(h, cur, false).catch(() => {});
  }
  if (AL.recover) for (const k of Object.keys(AL_ACTIVE)) if (!hitKeys.has(k)) alertRecover(k).catch(() => {});
}

// 通用自定义 webhook（3.22.0）：ntfy.sh / Gotify / Bark / 企业微信机器人 / 自建告警，全是"POST 一个 JSON"。
// body 默认 {title, body, at}；用户可以写模板把字段摆成自家服务要的形状（{{title}}/{{body}}/{{text}} 三个占位符）。
// 模板按字面替换，值里的特殊字符由 JSON.stringify 兜底 —— 用户模板写坏 JSON 时按原始 JSON 重试一次并如实报错。
function postCustomWebhook(cfg, opts) {
  return new Promise(resolve => {
    const title = String(opts && opts.title || ''), body = String(opts && opts.body || '');
    let payload;
    const tpl = String(cfg.template || '').trim();
    if (tpl) {
      // 占位符两种写法都要能对：
      //   裸写   "msg":{{text}}        → 替换成完整 JSON 字符串字面量（带引号，值经 stringify 转义）
      //   引号内 "x":"{{title}}"       → 只换值（转义后的文本），引号用模板里那对
      // 直接剥外层引号的写法两头不讨好（裸位变非法 JSON / 引号位双引号嵌套）—— 第一版就栽在 {{text}} 裸位。
      const jstr = v => JSON.stringify(String(v));
      const esc = v => jstr(v).slice(1, -1);
      payload = tpl
        .replace(/(([{,]\s*)(?:\"[^\"]*\"\s*:\s*)?)\{\{text\}\}(?!\")/g, (m, pre) => pre + jstr((title ? '【' + title + '】' : '') + body))
        .replace(/(([{,]\s*)(?:\"[^\"]*\"\s*:\s*)?)\{\{title\}\}(?!\")/g, (m, pre) => pre + jstr(title))
        .replace(/(([{,]\s*)(?:\"[^\"]*\"\s*:\s*)?)\{\{body\}\}(?!\")/g, (m, pre) => pre + jstr(body))
        .replace(/\{\{text\}\}/g, () => esc((title ? '【' + title + '】' : '') + body))
        .replace(/\{\{title\}\}/g, () => esc(title))
        .replace(/\{\{body\}\}/g, () => esc(body));
      try { JSON.parse(payload); } catch (e) { payload = ''; }   // 模板写坏了就掉回默认形状，不发一段非法 JSON 出去
    }
    if (!payload) payload = JSON.stringify({ title, body, text: (title ? '【' + title + '】' : '') + body, at: Date.now() });
    let u; try { u = new URL(String(cfg.url)); } catch (e) { return resolve({ ok: false, err: 'bad url' }); }
    if (!/^https?:$/.test(u.protocol)) return resolve({ ok: false, err: '只支持 http(s) 地址' });
    const mod = u.protocol === 'https:' ? https : http;
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
    if (cfg.token) headers.Authorization = 'Bearer ' + String(cfg.token);   // Gotify/ntfy 等要 token
    const req = mod.request(u, {
      method: 'POST', headers,
      ecdhCurve: u.protocol === 'https:' ? (MARKET.PQ_TLS_GROUP || undefined) : undefined,
    }, res => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, resp: d.slice(0, 200) }));
    });
    req.on('error', e => resolve({ ok: false, err: e.message }));
    req.setTimeout(8000, () => { req.destroy(); resolve({ ok: false, err: 'timeout' }); });
    req.write(payload); req.end();
  });
}

// ---- 零依赖 SMTP 客户端（3.20.0：把 3.18 挂着的"email 先存着不推"补上）----
// 只做面板需要的最小子集：可选 STARTTLS(587)/隐式 TLS(465)/明文(25)，AUTH LOGIN，一封一连一发。
// 不做附件、不做多收件人折叠、不做 DKIM —— 巡检告警是一段纯文本，别为它引入整库。
// TLS 证书默认**校验**；自签名服务器要用户在 notify.json 的 smtp 里显式写 "tls":"insecure" 才放过
// （偏离安全默认值必须由用户亲手写下来，面板不替人决定）。
// net/tls 顶部已 require（RCON 在用），这里不重复声明
function smtpRead(sock, code) {   // 等一条以 code 终结的应答（多行 250-xxx 续行要等到 250 空格 的终结行）
  return new Promise((resolve, reject) => {
    let buf = '';
    let timer = null, settled = false;
    const onErr = e => { if (settled) return; settled = true; cleanup(); reject(e); };
    const cleanup = () => { sock.removeListener('data', on); sock.removeListener('error', onErr); clearTimeout(timer); };
    const on = d => {
      buf += String(d);
      // 逐行看所有已经收完的行，只认终结行（"250 文本"）：续行以 "250-" 开头，必须继续等。
      // 以前检查的是"倒数第二行"，且把 "250-xxx" 也当成完整应答 —— 服务器把多行 EHLO 拆成两个 TCP
      // 包时，第一包就提前 resolve（还看不到 STARTTLS），后面正常发信就会撞上对方的 530 或错位。
      const lines = buf.split(/\r?\n/);
      for (let i = 0; i < lines.length - 1; i++) {
        const L = lines[i] || '';
        if (/^\d{3}-/.test(L)) continue;
        if (!/^\d{3}[ ]/.test(L)) continue;
        if (settled) return; settled = true;
        cleanup();
        if (+L.slice(0, 3) !== code) return reject(new Error('SMTP ' + L.slice(0, 3) + ': ' + L.slice(4).slice(0, 120)));
        // 整段应答（含所有续行）一起返回：EHLO 的 STARTTLS 能力通常写在续行里（如 250-STARTTLS），
        // 只返回终结行会让调用方永远看不到它，从而跳过 STARTTLS 降级成明文。
        return resolve(lines.slice(0, i + 1).join('\n'));
      }
    };
    sock.on('data', on);
    // 每次调用都挂一次 once('error')；收尾时把它一起摘掉，否则一封邮件里七八条命令会在同一根 socket 上叠一串监听器
    sock.once('error', onErr);
    timer = setTimeout(() => { if (settled) return; settled = true; cleanup(); reject(new Error('SMTP 等 ' + code + ' 应答超时')); }, 10000);
  });
}
async function smtpCmd(sock, line, code) { sock.write(line + '\r\n'); return smtpRead(sock, code); }
// 返回 {ok:true} 或 {ok:false, err}。err 里绝不带密码（AUTH 失败只说阶段）。
async function sendMailSmtp({ to, subject, text }) {
  const s = NOTIFY.smtp || {};
  if (!s.host) return { ok: false, err: '没配 smtp.host' };
  const port = +s.port || 587;
  const secure = String(s.secure) === 'ssl' || port === 465;
  const tlsOpts = { rejectUnauthorized: String(s.tls) !== 'insecure', ecdhCurve: MARKET.PQ_TLS_GROUP || undefined };
  const stage = async sk => {
    // 邮件地址进的是 SMTP 信封（RCPT TO:<...>）和 From 头 —— CRLF 注入是标准缺陷类
    // （to 里夹一个 \r\nBcc: 就能暗抄送）。只留地址合法字符，尖括号与换行一律剥掉。
    const addr = v => String(v || '').replace(/[\r\n<>]/g, '').trim().slice(0, 254);
    const toA = addr(to), fromA = addr(s.from || s.user || 'mcpanel@localhost');
    if (s.user) {
      await smtpCmd(sk, 'AUTH LOGIN', 334);
      await smtpCmd(sk, Buffer.from(s.user).toString('base64'), 334);
      await smtpCmd(sk, Buffer.from(s.pass || '').toString('base64'), 235).catch(() => { throw new Error('SMTP 认证失败（账号或授权码不对，阶段：AUTH）'); });
    }
    await smtpCmd(sk, 'MAIL FROM:<' + fromA + '>', 250);
    await smtpCmd(sk, 'RCPT TO:<' + toA + '>', 250);
    await smtpCmd(sk, 'DATA', 354);
    const hdr = 'From: MC Panel <' + fromA + '>\r\nTo: <' + toA + '>\r\n'
      + 'Subject: =?UTF-8?B?' + Buffer.from(String(subject || 'MC 面板通知')).toString('base64') + '?=\r\n'
      + 'Date: ' + new Date().toUTCString() + '\r\nMIME-Version: 1.0\r\n'
      + 'Content-Type: text/plain; charset=UTF-8\r\n\r\n';
    const body = String(text || '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');   // 点透明
    await smtpCmd(sk, hdr + body + '\r\n.', 250);
    try { sk.write('QUIT\r\n'); } catch (e) {}
    return { ok: true };
  };
  // 路线一：隐式 TLS —— 直接连上就是 TLS，读 220 后照常对话
  if (secure) {
    return await new Promise(resolve => {
      const sk = tls.connect(Object.assign({ host: s.host, port }, tlsOpts), async () => {
        try {
          // 握手完先收服务端的 220 greeting，再 EHLO —— 以前这一步漏了，开头直接发 AUTH/MAIL，
          // smtpRead 等 334/250 却先读到 220，于是走 465 隐式 TLS 的邮箱永远报 "SMTP 220: ..."。
          await smtpRead(sk, 220);
          sk.write('EHLO mcpanel\r\n');
          try { await smtpRead(sk, 250); }
          catch (e) { if (!/^SMTP /.test(String(e && e.message || ''))) throw e; }   // 老服务器拒 EHLO（SMTP 5xx）不挡路，网络错误照抛
          resolve(await stage(sk));
        } catch (e) { resolve({ ok: false, err: String(e && e.message || e).slice(0, 140) }); }
      });
      sk.setTimeout(12000, () => { sk.destroy(); resolve({ ok: false, err: 'SMTP 连接超时' }); });
      sk.once('error', e => resolve({ ok: false, err: String(e && e.message || e).slice(0, 140) }));
    });
  }
  // 路线二：明文起步，EHLO 后若服务端支持 STARTTLS 就升级再发（不支持且没强制就按原样——本地 relay 场景）
  return await new Promise(resolve => {
    let sk = net.connect({ host: s.host, port }, async () => {
      try {
        await smtpRead(sk, 220);
        sk.write('EHLO mcpanel\r\n');
        const ehlo = await smtpRead(sk, 250);
        const supports = String(ehlo || '').includes('STARTTLS');
        if (supports && String(s.tls) !== 'off') {
          // 升级：STARTTLS → 220 → 换 TLS 流 → 重新 EHLO → 继续。升级失败就如实报错，不静默降级明文发。
          await smtpCmd(sk, 'STARTTLS', 220);
          // 升级时也要带 host/servername：只给 socket 的话 Node 会用 localhost 做证书主机名校验、SNI 也是空的，
          // 正规证书（发给邮件域名的）会在校验阶段直接失败。
          const up = tls.connect(Object.assign({ socket: sk, host: s.host, servername: s.host }, tlsOpts), async () => {
            try {
              up.write('EHLO mcpanel\r\n'); await smtpRead(up, 250);
              resolve(await stage(up));
            } catch (e) { resolve({ ok: false, err: String(e && e.message || e).slice(0, 140) }); }
          });
          up.once('error', e => resolve({ ok: false, err: 'STARTTLS: ' + String(e && e.message || e).slice(0, 120) }));
          return;
        }
        resolve(await stage(sk));
      } catch (e) { resolve({ ok: false, err: String(e && e.message || e).slice(0, 140) }); }
    });
    sk.setTimeout(12000, () => { sk.destroy(); resolve({ ok: false, err: 'SMTP 连接超时' }); });
    sk.once('error', e => resolve({ ok: false, err: String(e && e.message || e).slice(0, 140) }));
  });
}

// ---- 指令台账 ----
// 实测 26.3 原版已经把「玩家执行了什么指令」从日志里拿掉了（翻遍 server-26.3.jar 的常量池，
// issued server command 这类格式串一个都不存在，只剩 Command exception: /{} 记失败的）。
// 所以面板这一层是唯一能完整留痕的地方：凡是面板下发/面板看到的指令都记一行。
const LEDGER_DIR = path.join(__dirname, 'cmd-ledger');
const { AsyncLocalStorage } = require('async_hooks');
const REQCTX = new AsyncLocalStorage();
function ledger(command, out, err, ms) {
  try {
    if (!fs.existsSync(LEDGER_DIR)) fs.mkdirSync(LEDGER_DIR, { recursive: true });
    const d = new Date();
    const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const c = REQCTX.getStore();
    fs.appendFileSync(path.join(LEDGER_DIR, day + '.jsonl'), JSON.stringify({
      at: d.getTime(), src: (c && c.route) || '面板内部', who: (c && c.who) || '',
      cmd: String(command).slice(0, 400), ms, out: String(out || '').replace(/\s+/g, ' ').slice(0, 300), err: String(err || '')
    }) + '\n');
    if (day !== LEDGER_DIR_LAST) {          // 换天时清一次旧台账，不用每天扫目录
      LEDGER_DIR_LAST = day;
      const keep = Date.now() - 14 * 864e5;
      for (const f of fs.readdirSync(LEDGER_DIR)) if (/\.jsonl$/.test(f) && fs.statSync(path.join(LEDGER_DIR, f)).mtimeMs < keep) fs.unlinkSync(path.join(LEDGER_DIR, f));
    }
  } catch (e) {}
}
let LEDGER_DIR_LAST = '';


// ============================ 工具 ============================
// server.properties 文本 → 对象（readProps 和"读历史快照"共用一份解析规则，别写两份）
function parsePropsText(txt) {
  const o = {};
  // 记事本/PowerShell 保存 server.properties 时可能带 UTF-8 BOM；不剥掉的话第一行
  // （通常正是 online-mode / enable-rcon）匹配不上，面板会把正版服当离线服、或反过来。
  for (const line of String(txt).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_.-]+)=(.*)$/); if (m) o[m[1]] = m[2];
  }
  return o;
}
function readProps() {
  try { return parsePropsText(fs.readFileSync(PROPS, 'utf8')); } catch (e) { return {}; }
}
// 用对象字面量当白名单时，`if (!MAP[key])` 拦不住继承来的键：MAP['constructor']、MAP['toString']
// 全是"真值"，未知动作反而通过校验被拼进 RCON 指令。查表一律走 hasOwn。
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// 只对"写坏了会让面板/服务端起不来"的数字键做范围校验；空值沿用服务端默认端口。
const INT_LIMITS = { 'server-port': [1, 65535], 'rcon.port': [1, 65535], 'query.port': [1, 65535], 'max-players': [0, 1000000] };
function writeProps(patch) {
  // server.properties 是一行一键值：键或值里带换行都等于往文件里注入新配置项（motd 之类是自由文本，
  // 很容易不小心带进去），所以整批先校验再落盘。键也一并校验——否则 "a\nrcon.password=hacked" 这种键
  // 会被原样拼成 "a\nrcon.password=hacked=..."，等于注入了一条配置。《/api/config》处理器已经先验过键，
  // 这里再验一道，保证 writeProps 自身就是安全的，不依赖调用方记得先过滤。
  for (const k of Object.keys(patch)) {
    if (!/^[A-Za-z0-9_.-]{1,120}$/.test(k)) throw Object.assign(new Error('非法配置键 ' + k), { badRequest: true });
    const v = String(patch[k]);
    if (/[\r\n\0]/.test(v)) throw Object.assign(new Error('配置值 ' + k + ' 里不允许有换行'), { badRequest: true });
    if (v.length > 600) throw Object.assign(new Error('配置值 ' + k + ' 过长'), { badRequest: true });
    // 端口类键不校验会留下 server-port=abc：/api/status 每 4 秒 net.connect(NaN) 抛
    // ERR_SOCKET_BAD_PORT，整个首页长期 500（实测）。空值仍允许（表示用默认端口）。
    const lim = INT_LIMITS[k];
    if (lim && v !== '' && (!/^\d+$/.test(v) || +v < lim[0] || +v > lim[1]))
      throw Object.assign(new Error(k + ' 要是 ' + lim[0] + '–' + lim[1] + ' 的整数（现在是「' + v.slice(0, 20) + '」）'), { badRequest: true });
  }
  // PROPS 为空/相对路径说明还没找到服务端目录：以前会在面板目录里凭空建一个 server.properties。
  if (!path.isAbsolute(String(PROPS))) {
    throw Object.assign(new Error('还没找到服务端目录，不能改 server.properties（先在「设置」页指定服务端目录）'), { badRequest: true });
  }
  const before = readProps();
  // 干净的服务端目录可能还没有 server.properties（只有 level.dat 也能被认成服务端目录）；
  // 以前这里直接 readFileSync 抛 ENOENT → 500，新建/加固/轮换 RCON 全都做不了。文件不存在就按空内容新建。
  let raw = '';
  try { raw = fs.readFileSync(PROPS, 'utf8'); }
  catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if (!fs.existsSync(path.dirname(PROPS))) throw Object.assign(new Error('服务端目录不存在，不能创建 server.properties'), { badRequest: true });
  }
  // 第一行带 BOM 时原逻辑匹配不上该键，会保留旧行再在末尾追加同名新行（同名键重复）。
  let lines = raw === '' ? [] : raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const seen = new Set();
  lines = lines.map(l => {
    const m = l.match(/^([A-Za-z0-9_.-]+)=(.*)$/);
    if (m && hasOwn(patch, m[1])) { seen.add(m[1]); return m[1] + '=' + patch[m[1]]; }
    return l;
  });
  for (const k of Object.keys(patch)) if (!seen.has(k)) lines.push(k + '=' + patch[k]);
  const newTxt = lines.join('\r\n');
  const d = propsDiff(before, parsePropsText(newTxt));
  if (d.length) {
    const id = snapshotProps(Object.keys(patch).join(','));
    if (id) {
      try {
        const jf = path.join(HIST_DIR, id + '.json');
        // 盘上的 diff 也要脱敏：它同样包含 rcon.password / level-seed 的旧值和新值。
        // 以前只脱敏 .properties，JSON 里躺着明文密码，而目录本身没有 lockFile。
        const j = json(jf, {}); j.diff = maskDiff(d); fs.writeFileSync(jf, JSON.stringify(j));
      } catch (e) {}
    }
  }
  fs.writeFileSync(PROPS, newTxt);
  lockFile(PROPS);
  memoClear('size'); memoClear('snap');
}
const HIST_DIR = path.join(__dirname, 'config-history');
// 配置文件编辑器（server/config/*、名单文件）改前快照。和 server.properties 的 HIST_DIR 分开：
// 那边按属性键脱敏/合并 diff，这边是任意文本文件，保留原文才能原样回滚。
const FILE_HIST_DIR = path.join(__dirname, 'file-history');
const FILE_HIST_MAX = 60;
const FILE_HIST_MAX_BYTES = 16 * 1024 * 1024;
const FILE_HIST_ID_RE = /^[0-9][0-9a-zA-ZT.\-]{7,39}$/;
const PROP_HIST_ID_RE = /^[0-9][0-9a-zA-ZT.\-]{7,39}$/;
function fileHistPathOk(p) {
  return typeof p === 'string' && p.length > 0 && p.length <= 400 && !p.includes('\0')
    && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..');
}
function propsDiff(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const out = [];
  for (const k of [...keys].sort()) if (a[k] !== b[k]) out.push({ key: k, from: a[k] === undefined ? '(原本没有这一项)' : a[k], to: b[k] === undefined ? '(将被删掉)' : b[k] });
  return out;
}
// 历史 diff 里存过 rcon.password 的明文（轮换也会进 diff）—— 出口一律打码；盘上的历史快照文件里
// 的 secret/mask 键也在写入时就地打码（见 snapshotProps / scrubHistorySecrets），不落明文到磁盘。
const maskDiff = d => (Array.isArray(d) ? d : []).map(e => (e && isMaskKey(e.key)) ? Object.assign({}, e, { from: PW_MASK, to: PW_MASK }) : e);
// 把一段 server.properties 文本里的 secret/mask 键就地打码（不改动其它行），用于历史快照落盘前脱敏。
function redactPropsText(txt) {
  txt = String(txt == null ? '' : txt).replace(/^\uFEFF/, '');
  for (const k of DISPLAY_MASK_KEYS)
    txt = txt.replace(new RegExp('^' + k.replace(/[.\\]/g, '\\$&') + '=.*$', 'm'), k + '=' + PW_MASK);
  return txt;
}
// 配置文件编辑器（/api/file）保存 server.properties 时的密钥回填。
// 单独提出来做纯函数：BOM 开头的文件旧逻辑匹配不到首行密钥，保存一次就会把 GET 回来的掩码
// 占位符原样写成 rcon.password；这里统一先剥 BOM，再按原文件真值回填，level-seed 保留用户改新值。
function mergePropsSecrets(cur, text) {
  const c = String(cur == null ? '' : cur).replace(/^\uFEFF/, '');
  let out = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  for (const k of SECRET_KEYS) {
    const esc = k.replace(/[.\\]/g, '\\$&');
    const m = c.match(new RegExp('^' + esc + '=(.*)$', 'm'));
    if (!m) continue;
    const back = k + '=' + m[1];
    // 用函数形式替换：密码里带 $ 时字符串形式会被当成 $& / $' 这类引用而改写内容
    out = new RegExp('^' + esc + '=.*$', 'm').test(out)
      ? out.replace(new RegExp('^' + esc + '=.*$', 'm'), () => back)
      : out.replace(/\r?\n?$/, '\r\n') + back;
  }
  {
    const k = 'level-seed';
    const esc = k.replace(/[.\\]/g, '\\$&');
    const m = out.match(new RegExp('^' + esc + '=(.*)$', 'm'));
    if (m && m[1].trim() === PW_MASK) {
      const cm = c.match(new RegExp('^' + esc + '=(.*)$', 'm'));
      if (cm) out = out.replace(new RegExp('^' + esc + '=.*$', 'm'), () => k + '=' + cm[1]);
      else out = out.replace(new RegExp('^' + esc + '=.*(?:\\r?\\n)?', 'm'), '');
    }
  }
  return out;
}
// 每次要改 server.properties 之前，先把当前内容存一份并记下这次改了什么 —— 改坏了能回滚
function snapshotProps(patchNote) {
  try {
    if (!fs.existsSync(HIST_DIR)) fs.mkdirSync(HIST_DIR, { recursive: true });
    // 当前文件不存在也能留底（空内容）：删除/写坏 server.properties 后还能从历史回滚，
    // 新建/加固写入也不会因为这里读不到文件而跳过留底。
    let before = '';
    try { before = fs.readFileSync(PROPS, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    // id 必须唯一到毫秒再带随机尾巴：否则同一秒内的两次快照会互相覆盖
    // （回滚就会先把要恢复的那份覆盖成当前内容，等于什么都没恢复 —— 实测踩过）
    const id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23) + '-' + crypto.randomBytes(2).toString('hex');
    // 历史快照只用于回滚，secret/mask 键（rcon 密码、世界种子）绝不落明文到磁盘——按需用"当前线上真实值"回填（见 restoreProps）。
    fs.writeFileSync(path.join(HIST_DIR, id + '.properties'), redactPropsText(before));
    fs.writeFileSync(path.join(HIST_DIR, id + '.json'), JSON.stringify({ id, at: Date.now(), note: patchNote || '', diff: null }));
    const files = fs.readdirSync(HIST_DIR).filter(f => f.endsWith('.properties')).sort();
    while (files.length > 20) {
      const old = files.shift();
      for (const f of [old, old.replace(/\.properties$/, '.json')]) { try { fs.unlinkSync(path.join(HIST_DIR, f)); } catch (e) {} }
    }
    return id;
  } catch (e) { return null; }
}
function propsHistory() {
  const out = [];
  try {
    for (const f of fs.readdirSync(HIST_DIR).filter(x => x.endsWith('.json'))) {
      // 快照编号一律取自文件名，并校验与 JSON 里的 id 一致：损坏/被改过的 JSON 不能借
      // id 里的 ../ 或非字符串值把目录外的 .properties 列成"历史快照"。
      const id = f.replace(/\.json$/, '');
      if (!PROP_HIST_ID_RE.test(id) || id.includes('..')) continue;
      const j = json(path.join(HIST_DIR, f), null);
      if (!j || String(j.id) !== id) continue;
      // 真实 IP 的 Paper/Velocity 配置也走 backupConfigText 存在这个目录里，但它们没有 .properties 正文
      // （正文是 .paper-global.yml / .velocity.toml）。以前这里把所有 JSON 都当 server.properties 快照，
      // 设置页会列出几行点「看整份/回到这一刻」永远 404 的假记录。
      const propFile = path.join(HIST_DIR, id + '.properties');
      if (!fs.existsSync(propFile)) continue;
      let size = 0;
      try { size = fs.statSync(propFile).size; } catch (e) {}
      out.push({ id, at: j.at, note: j.note, bytes: size });
    }
  } catch (e) { return []; }
  return out.sort((a, b) => b.at - a.at);
}
function restoreProps(id, confirm) {
  // 只允许 "2026-10-04T07-35-27-284-34ac" 这种形状：首位必须是数字、不含任何斜杠、不含冒号，
  // 再显式排除 ".." —— 防目录穿越（多写一条不要钱的规则，别指望字符类碰巧挡住）
  const sid0 = String(id);
  if (!PROP_HIST_ID_RE.test(sid0) || sid0.includes('..')) return { error: '快照编号不合法' };
  const f = path.join(HIST_DIR, sid0 + '.properties');
  if (!fs.existsSync(f)) return { error: '找不到这个快照' };
  // 路由会传 b.confirm === true；没带 confirm 时先给预览，别让脚本/curl 空 POST 直接把线上配置覆盖掉。
  // 直接调用（undefined）保持回滚行为，便于内部与旧单测使用。
  if (confirm === false) return { dryRun: true, id: sid0, note: '会把 server.properties 回滚到这个快照；回滚前会先自动留底一份当前配置。确认后再带 confirm:true 发一次（需要重启的项要重启才生效）。' };
  if (!path.isAbsolute(String(PROPS))) return { error: '还没找到服务端目录，不能回滚 server.properties（先在「设置」页指定服务端目录）' };
  const cur = readProps();
  const want = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');          // 先读进内存，再打回滚前的自动备份；旧快照可能带 BOM，剥掉再匹配回填
  // 历史快照里的 secret/mask 键是打码过的（不落明文到磁盘）。回滚前把"当前线上真实值"回填进去，
  // 否则回滚会把 RCON 密码/世界种子清掉或写成掩码——那是真事故（登不上服、种子变了）。
  let wantText = want;
  for (const k of DISPLAY_MASK_KEYS) {
    const esc = k.replace(/[.\\]/g, '\\$&');
    const re = new RegExp('^' + esc + '=.*$', 'm');
    if (cur[k] == null) {
      // 当前线上没有这个键，而历史快照里只剩脱敏占位符：真值已经无从回填，
      // 必须把占位行删掉；以前直接 continue 会把 PW_MASK 原样写进 rcon.password / level-seed。
      const mm = wantText.match(new RegExp('^' + esc + '=(.*)$', 'm'));
      if (mm && mm[1].trim() === PW_MASK) wantText = wantText.replace(new RegExp('^' + esc + '=.*(?:\\r?\\n)?', 'm'), '');
      continue;
    }
    // 回填的是"当前线上真值"：必须用函数返回，否则密钥里含 $& / $' / $$ 等序列时会被 String.replace
    // 当成替换模式展开，回滚出来的 RCON 密码/种子就和原来不一样了。
    wantText = re.test(wantText) ? wantText.replace(re, () => k + '=' + cur[k]) : wantText + '\r\n' + k + '=' + cur[k];
  }
  const sid = snapshotProps('（回滚 ' + id + ' 之前自动留的底）');
  // 留底是回滚的安全绳：写不进 config-history 就不覆盖线上配置（和 restoreConfigFile 一致）。
  if (!sid) return { error: '回滚前自动留底失败，已中止（panel/config-history 不可写？）' };
  fs.writeFileSync(PROPS, wantText.replace(/\r?\n/g, '\r\n'));
  lockFile(PROPS);
  memoClear();
  const after = readProps();
  const d = propsDiff(cur, after);
  if (sid) {   // 给"回滚前自动留的底"补上它那一刻真正的差异，否则界面上是空白
    try {
      const jf = path.join(HIST_DIR, sid + '.json');
      const j = json(jf, {}); j.diff = maskDiff(propsDiff(cur, after)); fs.writeFileSync(jf, JSON.stringify(j));
    } catch (e) {}
  }
  audit('panel', '回滚 server.properties 到 ' + id + '（' + d.length + ' 项变化）');
  return { ok: true, changed: d, note: d.length ? '已回滚，改动 ' + d.length + ' 项。标了需重启的项要重启才生效。' : '回滚后与当前内容一致，等于没变。' };
}
// 配置文件编辑器的通用快照：不解析格式、原样保存，回滚时原样写回。
// 只有 server.properties 例外 —— 它走上面的 snapshotProps（密钥脱敏 + 属性 diff）。
function fileHistId() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23) + '-' + crypto.randomBytes(3).toString('hex');
}
function fileHistRel(abs) { return path.relative(SERVER_DIR, abs).replace(/\\/g, '/'); }
function fileHistDel(id) {
  for (const ext of ['.json', '.txt']) { try { fs.unlinkSync(path.join(FILE_HIST_DIR, id + ext)); } catch (e) {} }
}
function fileHistPrune() {
  let names = [];
  try { names = fs.readdirSync(FILE_HIST_DIR).filter(f => f.endsWith('.json')); } catch (e) { return; }
  const recs = [];
  for (const f of names) {
    const id = f.replace(/\.json$/, '');
    const j = json(path.join(FILE_HIST_DIR, f), null);
    // 文件名才是快照编号：JSON 里的 id 必须与之一致（损坏/错位记录若保留旧逻辑，
    // 后面 fileHistDel(String(j.id)) 可能删掉另一个正常快照的文件）。
    if (!j || !j.id || String(j.id) !== id || !FILE_HIST_ID_RE.test(id) || id.includes('..') || !fileHistPathOk(j.path)) { fileHistDel(id); continue; }
    if (!fs.existsSync(path.join(FILE_HIST_DIR, id + '.txt'))) { fileHistDel(id); continue; }
    recs.push(j);
  }
  // 新的优先保留：每个文件最多 20 份，总份数 60，总字节 16MB。
  recs.sort((a, b) => String(b.id).localeCompare(String(a.id)));
  const keep = new Set(), per = new Map();
  let bytes = 0, first = true;
  for (const j of recs) {
    const n = (per.get(j.path) || 0) + 1;
    const b = Math.max(0, +j.bytes || 0);
    // 最新一份必须留下：刚写入的快照如果因为总字节到顶被自己删掉，
    // snapshotConfigFile 仍会回“成功”，用户却看不到也回滚不了。
    if (!first && (keep.size >= FILE_HIST_MAX || n > 20 || bytes + b > FILE_HIST_MAX_BYTES)) continue;
    first = false;
    keep.add(String(j.id)); per.set(j.path, n); bytes += b;
  }
  for (const j of recs) if (!keep.has(String(j.id))) fileHistDel(String(j.id));
}
function snapshotConfigFile(abs, note) {
  try {
    if (!fs.existsSync(abs)) return null;
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 2e6) return null;
    const text = fs.readFileSync(abs, 'utf8');
    ensureDir(FILE_HIST_DIR);
    const id = fileHistId(), rel = fileHistRel(abs);
    fs.writeFileSync(path.join(FILE_HIST_DIR, id + '.txt'), text);
    const meta = { id, at: Date.now(), path: rel, bytes: Buffer.byteLength(text), note: String(note || '').slice(0, 200) };
    if (!writeJsonSafe(path.join(FILE_HIST_DIR, id + '.json'), meta)) { fileHistDel(id); return null; }
    fileHistPrune();
    return { id, path: rel, at: meta.at, bytes: meta.bytes };
  } catch (e) {
    audit('err', '配置文件快照失败：' + path.basename(abs) + ' · ' + (e.message || e));
    return null;
  }
}
function fileHistoryList(rel) {
  let names = [];
  try { names = fs.readdirSync(FILE_HIST_DIR).filter(f => f.endsWith('.json')); } catch (e) { return { items: [], dir: path.relative(ROOT, FILE_HIST_DIR) }; }
  const items = [];
  for (const f of names) {
    const id = f.replace(/\.json$/, '');
    if (!FILE_HIST_ID_RE.test(id) || id.includes('..')) continue;
    const j = json(path.join(FILE_HIST_DIR, f), null);
    if (!j || String(j.id) !== id || !fileHistPathOk(j.path)) continue;
    if (rel && j.path !== rel) continue;
    if (!fs.existsSync(path.join(FILE_HIST_DIR, id + '.txt'))) continue;
    items.push({ id, path: j.path, at: +j.at || 0, bytes: +j.bytes || 0, note: String(j.note || '') });
  }
  return { items: items.sort((a, b) => b.at - a.at), dir: path.relative(ROOT, FILE_HIST_DIR) };
}
function fileHistoryGet(id) {
  const sid = String(id || '');
  if (!FILE_HIST_ID_RE.test(sid) || sid.includes('..')) return { error: '快照编号不合法' };
  const j = json(path.join(FILE_HIST_DIR, sid + '.json'), null);
  if (!j || String(j.id) !== sid) return { error: '找不到这个快照' };
  const abs = safeConfigPath(j.path);
  if (!abs) return { error: '快照里的路径已经不在可编辑范围' };
  let text = '';
  try { text = fs.readFileSync(path.join(FILE_HIST_DIR, sid + '.txt'), 'utf8'); }
  catch (e) { return { error: '快照正文读不到：' + (e.message || e) }; }
  return { id: sid, path: j.path, at: +j.at || 0, note: String(j.note || ''), bytes: +j.bytes || 0, text, abs };
}
// 回滚是写操作：默认只回预览，confirm:true 才写；写前先给当前内容再留一份底。
function restoreConfigFile(id, confirm) {
  const rec = fileHistoryGet(id);
  if (rec.error) return { error: rec.error };
  if (confirm !== true) return { dryRun: true, id: rec.id, path: rec.path, at: rec.at, bytes: rec.bytes, note: rec.note };
  let before = null;
  if (fs.existsSync(rec.abs)) {
    before = snapshotConfigFile(rec.abs, '回滚到 ' + rec.id + ' 前自动留底');
    if (!before) return { error: '回滚前留底失败，已中止（panel/file-history 不可写？）' };
  }
  const tmp = rec.abs + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, rec.text);
    try { fs.renameSync(tmp, rec.abs); }
    catch (e) {
      // Windows 上目标已存在时 rename 可能报 EPERM/EEXIST；退化成覆盖写，仍保证 tmp 不残留。
      fs.copyFileSync(tmp, rec.abs);
      try { fs.unlinkSync(tmp); } catch (e2) {}
    }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return { error: '写回失败：' + (e.message || e) };
  }
  audit('panel', '回滚配置文件 ' + rec.path + ' 到快照 ' + rec.id);
  return { ok: true, id: rec.id, path: rec.path, at: rec.at, snapshot: before ? before.id : '',
    note: '已回到 ' + new Date(rec.at).toLocaleString('zh-CN', { hour12: false }) + ' 的内容；重启服务端/重新加载配置后生效。' };
}
// 启动一次性清洗：把历史里遗留的 secret/mask 明文（旧版本没脱敏就落盘了）就地打码。
// 幂等——已经打码的行不会被改写，只在真发现明文时动文件并记一条审计。
function scrubHistorySecrets() {
  try {
    if (!fs.existsSync(HIST_DIR)) return;
    for (const f of fs.readdirSync(HIST_DIR).filter(x => x.endsWith('.properties'))) {
      const p = path.join(HIST_DIR, f);
      const raw = fs.readFileSync(p, 'utf8');
      const red = redactPropsText(raw.replace(/^\uFEFF/, ''));   // PowerShell 写的旧快照可能带 BOM
      if (red !== raw) { fs.writeFileSync(p, red); audit('panel', '启动清洗：历史快照 ' + f + ' 里的密钥明文已打码'); }
    }
    // 旧版本的 .json diff 是明文存的（from/to 都含 rcon.password、level-seed）。幂等清洗一遍。
    for (const f of fs.readdirSync(HIST_DIR).filter(x => x.endsWith('.json'))) {
      const p = path.join(HIST_DIR, f);
      let j = null;
      try { j = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { continue; }
      if (!j || !Array.isArray(j.diff)) continue;
      const m = maskDiff(j.diff);
      if (JSON.stringify(m) !== JSON.stringify(j.diff)) {
        j.diff = m; fs.writeFileSync(p, JSON.stringify(j));
        audit('panel', '启动清洗：历史差异 ' + f + ' 里的密钥明文已打码');
      }
    }
  } catch (e) {}
}
// 读 JSON 有两种"什么都没有"，以前被混成一谈：① 文件本来就不存在（真·空，正常）；
// ② 文件在但解析不出来（写坏了 / 读到半个 / 磁盘满）。第二种悄悄回退成空表，
// 下一个动作再把这张空表写回去，就是**静默清空面板自己的常驻/分组/任务设置**。
// 所以：解析失败要留证据（JSON_BAD），写回前先认这份证据，拒绝覆盖。
const JSON_BAD = {};
function json(p, fb) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch (e) { delete JSON_BAD[p]; return fb; }
  // BOM 不是 JSON 的一部分：Windows 上用手写/PS 生成的配置、名单、任务文件常带它。
  // 不剥掉的话，一份内容完好的文件会被判成"读坏了"，接下来所有写回都会被安全闸拒绝。
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
  try {
    const j = JSON.parse(raw);
    if (j === null || j === undefined) { delete JSON_BAD[p]; return fb; }
    // 合法 JSON 不等于"形状对"：ops.json 写成 `{}`、whitelist.json 写成 `123` 都能 parse，
    // 但调用方拿到后立刻 .map()/for...of 就是 500，而 /api/status 每 4 秒轮询一次 —— 首页直接白屏。
    // 兜底值的类型就是调用方的期望：传 [] 要数组、传 {} 要对象。形状不符时回兜底并记进 JSON_BAD，
    // 让界面显示"这个文件读不出来"，同时绝不把这种文件当成空表写回去。
    const wantArr = Array.isArray(fb);
    const wantObj = fb !== null && typeof fb === 'object' && !wantArr;
    if ((wantArr && !Array.isArray(j)) || (wantObj && (typeof j !== 'object' || Array.isArray(j)))) {
      JSON_BAD[p] = { at: Date.now(), err: 'JSON 类型不对（要 ' + (wantArr ? '数组' : '对象') + '，实际是 ' + (Array.isArray(j) ? '数组' : typeof j) + '）', bytes: Buffer.byteLength(raw) };
      return fb;
    }
    // 数组形状对了，元素还可能坏：`[null]` / `["x"]` 都是合法 JSON，但调用方一律按
    // `o.name` 读。ops.json 里一个 null 就能让 /api/status 每 4 秒 500 一次（首页白屏）。
    // 只保留对象元素，并记进 JSON_BAD 让界面说明"文件里有坏条目"，而不是把它当空表写回去。
    if (Array.isArray(j) && Array.isArray(fb)) {
      const clean = j.filter(x => x !== null && typeof x === 'object' && !Array.isArray(x));
      if (clean.length !== j.length) {
        JSON_BAD[p] = { at: Date.now(), err: 'JSON 数组里有 ' + (j.length - clean.length) + ' 个非对象条目', bytes: Buffer.byteLength(raw) };
        return clean;
      }
    }
    delete JSON_BAD[p];
    return j;
  }
  catch (e) { JSON_BAD[p] = { at: Date.now(), err: String(e.message).slice(0, 90), bytes: Buffer.byteLength(raw) }; return fb; }
}
const badJsonList = () => Object.keys(JSON_BAD).map(f => ({ file: path.basename(f), dir: path.dirname(f) === __dirname ? 'panel' : 'server', at: JSON_BAD[f].at, err: JSON_BAD[f].err, bytes: JSON_BAD[f].bytes }));
const jsonIsBad = f => !!JSON_BAD[path.resolve(f)];
// 原子写：先落临时文件再 rename。中途被 kill / 磁盘满只会留下一个没人读的 .tmp，
// 绝不会出现"半个 json 摆在原地、下次当成空表"那种状况。
function writeJsonSafe(p, obj, pretty) {
  const abs = path.resolve(p);
  if (JSON_BAD[abs]) {
    audit('err', '拒绝覆盖读不出来的 ' + path.basename(abs) + '（' + JSON_BAD[abs].err + '）· 本次改动没有落盘');
    return false;
  }
  const tmp = abs + '.tmp-' + process.pid;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, pretty === false ? 0 : 1) + (pretty === false ? '' : '\n'));
    fs.renameSync(tmp, abs);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    audit('err', '写 ' + path.basename(abs) + ' 失败：' + e.message);
    return false;
  }
}
let GITBIN;
// ---- 世界到底在哪儿、有几个 ----
// 只认 server.properties 的 level-name 会犯两类错：① 多世界模组（MineForge / Multiworld / 各种下界末地独立化）
// 把世界拆成 world_nether、worlds/world-the_end…，于是"整包备份"只打了主世界 —— 恢复时其余世界**凭空消失**；
// ② 用 `--world-dir` 把世界整体挪出去。所以这里既认配置，也认布局，还做同级发现。
function isWorldDir(d) {
  try { return fs.statSync(d).isDirectory() && fs.existsSync(path.join(d, 'level.dat')); } catch (e) { return false; }
}
// 这些目录里不可能有世界，扫到就跳过（省 stat，也免得把备份包/库当存档收进来）
const NOT_WORLD = new Set(['logs', 'mods', 'mods_disabled', 'plugins', 'config', 'configs', 'backups', 'libraries',
  'versions', 'bin', 'run', 'cache', 'crash-reports', 'patched', 'worlds_old', 'node_modules', '.git']);
function worldDir() {
  if (CFG.worldDir) { try { return path.resolve(CFG.worldDir); } catch (e) { return CFG.worldDir; } }
  const name = String(readProps()['level-name'] || 'world').trim() || 'world';
  const direct = path.join(SERVER_DIR, name);
  if (isWorldDir(direct)) return direct;
  // `--world-dir worlds` 这类：主世界在 SERVER_DIR/worlds/<level-name>
  for (const sub of ['worlds', 'levels', 'world']) {
    const p = path.join(SERVER_DIR, sub, name);
    if (isWorldDir(p)) return p;
    const flat = path.join(SERVER_DIR, sub);
    if (sub !== 'world' && isWorldDir(flat)) return flat;
  }
  return direct;
}
// 盘上所有"看着就是世界"的目录（主世界一定在第一位；嵌套的只收最外层）。
// 带 5 秒缓存：/api/find、/api/forget、假人清理、状态轮询都会调它，每次都 readdirSync + 每个候选两次 stat 太贵。
let WORLDS_CACHE = { at: 0, list: null };
function allWorldDirs(force) {
  if (!force && WORLDS_CACHE.list && Date.now() - WORLDS_CACHE.at < 5000) return WORLDS_CACHE.list;
  const list = allWorldDirsRaw();
  WORLDS_CACHE = { at: Date.now(), list };
  return list;
}
function allWorldDirsRaw() {
  // 服务端目录没配上时直接空：worldDir() 这时会退化成**相对路径** 'world'，
  // resolve 之后是"面板运行目录下的 world"，那不是一个世界，只是碰巧同名。
  if (!SERVER_DIR) return [];
  const prim = path.resolve(worldDir()), primLow = prim.toLowerCase();
  // 排除名单：既认绝对路径也认目录名（用户从界面上加的时候多半只记得名字）
  const skip = new Set();
  for (const s of (CFG.skipWorldDirs || [])) {
    const v = String(s || '').trim(); if (!v) continue;
    skip.add(v.toLowerCase()); skip.add(path.basename(v).toLowerCase());
    try { skip.add(path.resolve(v).toLowerCase()); } catch (e) {}
  }
  const out = [];
  const add = d => {
    let a; try { a = path.resolve(d); } catch (e) { return; }
    if (!isWorldDir(a)) return;
    // 主世界不许被排除：其它二十几处代码都按 worldDir() 读人档/假人表/计分板，
    // 一旦排除它就会出现"页面都在读这个世界、备份却悄悄不备它" —— 那是最坏的一种不一致。
    if (a.toLowerCase() !== primLow && (skip.has(a.toLowerCase()) || skip.has(path.basename(a).toLowerCase()))) return;
    if (BACKUP_DIR && (a === path.resolve(BACKUP_DIR) || a.startsWith(path.resolve(BACKUP_DIR) + path.sep))) return;
    for (let i = out.length - 1; i >= 0; i--) if (out[i].startsWith(a + path.sep)) out.splice(i, 1);   // 里面那个世界是套娃，丢掉
    if (out.some(x => a === x || a.startsWith(x + path.sep))) return;
    out.push(a);
  };
  // 配置里那栏叫 extraWorldDirs —— 以前这里读的是 CFG.worldDirs（那个键根本不存在），等于填了没用
  for (const d of (CFG.extraWorldDirs || [])) add(d);
  add(prim);
  try { for (const e of fs.readdirSync(SERVER_DIR, { withFileTypes: true })) {
    if (!e.isDirectory() || NOT_WORLD.has(e.name.toLowerCase()) || e.name.startsWith('.')) continue;
    add(path.join(SERVER_DIR, e.name)); } } catch (e) {}
  for (const sub of ['worlds', 'levels']) {
    try { for (const e of fs.readdirSync(path.join(SERVER_DIR, sub), { withFileTypes: true }))
      if (e.isDirectory() && !e.name.startsWith('.')) add(path.join(SERVER_DIR, sub, e.name)); } catch (e) {} }
  // 主世界排到第一位。注意：它通常已经在 out 里了（上面 add(prim) 放进去的），
  // 无脑 unshift 会把同一个世界算两遍 —— 备份"5 个世界"其实只有 4 个，这种数错只有自己造夹具才看得见。
  // i<0 说明 prim 不是世界（没有 level.dat，比如有人把 worldDir 指到了 worlds/ 容器）：
  // 这时绝不能 unshift —— 否则备份会把容器目录也当世界打进去，真世界还会被重复打包。
  const i = out.indexOf(prim);
  if (i > 0) { out.splice(i, 1); out.unshift(prim); }
  return out;
}
// 用户把主世界写进排除名单时，界面要说清"这条不生效"，不能默默忽略
function skipHitsPrimary() {
  const primLow = path.resolve(worldDir()).toLowerCase();
  return (CFG.skipWorldDirs || []).filter(s => {
    const v = String(s || '').trim(); if (!v) return false;
    let r = ''; try { r = path.resolve(v).toLowerCase(); } catch (e) {}
    return r === primLow || path.basename(v).toLowerCase() === path.basename(primLow).toLowerCase();
  });
}
// 给界面/日志用的短名字：优先给"相对服务端目录"的样子（worlds/dungeon 比 dungeon 好认，
// 也不会和 SERVER_DIR/world 撞成同名 —— 上一版按父目录取 basename，两个不同路径会显示成同一个名字）
function worldLabel(abs) {
  try {
    if (SERVER_DIR) {
      const rel = path.relative(SERVER_DIR, abs);
      if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) return rel.split(path.sep).join('/');
    }
  } catch (e) {}
  return path.basename(abs);
}
// （这里以前还有一份 `function worldDir(){...}` 的旧定义 —— 同名函数后面那份会静默覆盖前面那份，
//  新写的 worldDir() 就成了永远跑不到的死代码。函数名只留一处定义，见上面的 worldDir。）
// ---- 玩家数据在盘上的位置分两代，只认一套就会把"有档案"读成"没档案" ----
// 1.16 ~ 1.21.x：world/playerdata、world/advancements、world/stats
// 26.x 起：整批挪进 world/players/ 下面（这台服就是从 1.21.8 升上来的，走的后者）
// 所以每一处都要"先看哪一套真的在盘上"，而不是按自己服务器的样子猜别人的。
const PDATA_SUB = ['players' + path.sep + 'data', 'playerdata'];
const PADV_SUB = ['players' + path.sep + 'advancements', 'advancements'];
const PSTATS_SUB = ['players' + path.sep + 'stats', 'stats'];
function pickDir(base, subs) {
  for (const s of subs) { const p = path.join(base, s); try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return path.join(base, subs[0]);
}
const playerDataDir = wd => pickDir(wd || worldDir(), PDATA_SUB);
const playerAdvDir = wd => pickDir(wd || worldDir(), PADV_SUB);
const playerStatsDir = wd => pickDir(wd || worldDir(), PSTATS_SUB);
// 两代布局可能同时存在（升级后老目录没清干净），所以"找档案"要全找，不能只看第一个
function playerDatHits(wd, uuid) {
  const out = [];
  for (const s of PDATA_SUB) { const p = path.join(wd || worldDir(), s, uuid + '.dat'); try { if (fs.existsSync(p)) out.push(p); } catch (e) {} }
  return out;
}
// 多世界服上"人档在哪个世界"不是我们能猜的（副本/地牢世界各自一份 players/data），
// 所以凡是"这个号还有没有存档"的判断都必须跨世界找 —— 只看主世界会把"其实有档案"的人判成没档案，
// 反过来清假人时也会漏掉别的世界里的半个档案，下次同名上线拿回一份旧数据。
function playerDatAnywhere(uuid) {
  for (const w of allWorldDirs()) { const h = playerDatHits(w, uuid); if (h.length) return h; }
  return [];
}
// 在世界里找某个相对路径（datapacks/、bot.rg.json、data/minecraft/scoreboard.dat…），主世界优先
function findInWorlds(rel) {
  for (const w of allWorldDirs()) { const p = path.join(w, rel); try { if (fs.existsSync(p)) return { path: p, world: w }; } catch (e) {} }
  return null;
}
function portOpen(port) {
  return new Promise(res => {
    // net.connect 遇到 NaN/70000 会同步抛 ERR_SOCKET_BAD_PORT（在 Promise executor 里 → reject），
    // 以前 server-port 被写坏一次，/api/status 就永久 500。非法端口直接当"没开"。
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return res(false);
    const s = new net.Socket(); s.setTimeout(700);
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('timeout', () => { s.destroy(); res(false); });
    s.once('error', () => res(false));
    s.connect(p, '127.0.0.1');
  });
}
// RCON 支持视图：给网页一张"当前这台到底要不要插件、插件叫什么、装没装"的清单。
// 只读 server.properties / plugins 目录，不碰网络；真实项目名与版本是 2026-12-12 从 Modrinth 查的。
function paperGlobalFile() {
  for (const rel of [['config', 'paper-global.yml'], ['paper-global.yml'], ['config', 'paper.yml']]) {
    const f = path.join(SERVER_DIR, ...rel);
    try { if (fs.statSync(f).isFile()) return f; } catch (e) {}
  }
  return path.join(SERVER_DIR, 'config', 'paper-global.yml');
}
function paperProxyProtocolState() {
  const f = paperGlobalFile();
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { exists: false, enabled: false, file: f }; }
  let inProxies = false, enabled = false, found = false;
  for (const line of txt.split(/\r?\n/)) {
    if (/^proxies:\s*(?:#.*)?$/.test(line)) { inProxies = true; continue; }
    if (!inProxies) continue;
    if (/^\S/.test(line)) break;
    const m = line.match(/^\s+proxy-protocol\s*:\s*(true|false)\b/i);
    if (m) { enabled = m[1].toLowerCase() === 'true'; found = true; break; }
  }
  return { exists: true, enabled, found, file: f };
}
function velocityProxyProtocolState() {
  const f = path.join(SERVER_DIR, 'velocity.toml');
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { exists: false, enabled: false, file: f }; }
  const m = txt.match(/^\s*proxy-protocol\s*=\s*(true|false)\b/mi);
  return { exists: true, enabled: !!(m && m[1].toLowerCase() === 'true'), found: !!m, file: f };
}
function bungeeProxyProtocolState() {
  const f = path.join(SERVER_DIR, 'config.yml');
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { exists: false, enabled: false, file: f }; }
  const m = txt.match(/^\s*proxy_protocol\s*:\s*(true|false)\b/mi);
  return { exists: true, enabled: !!(m && m[1].toLowerCase() === 'true'), found: !!m, file: f };
}
// HAProxyCompat 1.1.0 的启动配置（config/haproxycompat-startup.toml）。
// 以前面板只看到 mods 里有 haproxycompat 的 jar 就报"已启用"，既不管配置里 enabled 是不是 false，
// 也不管 require_proxy_protocol / trusted_proxies，更不知道 NeoForge 26.3 上上游 1.1.0 会因
// ModConfig.Type.COMMON 直接崩服。下面把这几件事读出来，状态和按钮文案才算说真话。
function parseHaproxyCompatConfigText(text) {
  const out = { enabled: false, requireProxy: false, trustedProxies: [], logConnections: false, kickMessage: '',
    found: { enabled: false, requireProxy: false, trustedProxies: false, logConnections: false, kickMessage: false } };
  const parseVal = raw => {
    const s = String(raw || '').trim();
    if (s.startsWith('"')) {
      const m = s.match(/^"((?:[^"\\]|\\.)*)"/);
      return m ? m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : '';
    }
    if (s.startsWith('[')) {
      const end = s.lastIndexOf(']');
      const body = end > 0 ? s.slice(1, end) : '';
      return (body.match(/"(?:[^"\\]|\\.)*"/g) || []).map(x => x.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
    }
    if (/^true$/i.test(s)) return true;
    if (/^false$/i.test(s)) return false;
    if (/^-?\d+$/.test(s)) return +s;
    return s;
  };
  const stripComment = raw => {
    const s = String(raw || '');
    let out = '', quote = '', esc = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (esc) { out += ch; esc = false; continue; }
      if (quote) {
        if (ch === '\\' && quote === '"') { out += ch; esc = true; continue; }
        if (ch === quote) quote = '';
        out += ch; continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
      if (ch === '#') break;
      out += ch;
    }
    return out.trim();
  };
  // TOML 数组常被写成多行（每项一行、末尾逗号），以前只按单行解析，会误判成"信任列表为空"。
  const arrayClosed = s => {
    let depth = 0, quote = '', esc = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (esc) { esc = false; continue; }
      if (quote) {
        if (ch === '\\' && quote === '"') { esc = true; continue; }
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth <= 0) return true; }
    }
    return false;
  };
  let pending = '';
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let t = stripComment(line);
    if (!t) continue;
    if (pending) {
      pending += ' ' + t;
      if (!arrayClosed(pending)) continue;
      t = pending; pending = '';
    }
    if (t[0] === '[') continue;
    const m = t.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    const rawV = m[2].trim();
    if (rawV.startsWith('[') && !arrayClosed(rawV)) { pending = t; continue; }
    const k = m[1].toLowerCase(), v = parseVal(rawV);
    if (k === 'enabled') { out.enabled = v === true; out.found.enabled = true; }
    else if (k === 'require_proxy_protocol') { out.requireProxy = v === true; out.found.requireProxy = true; }
    else if (k === 'trusted_proxies') { out.trustedProxies = Array.isArray(v) ? v.map(String) : []; out.found.trustedProxies = true; }
    else if (k === 'log_connections') { out.logConnections = v === true; out.found.logConnections = true; }
    else if (k === 'kick_message') { out.kickMessage = String(v == null ? '' : v); out.found.kickMessage = true; }
  }
  return out;
}
function haproxyCompatConfigFile() {
  const dir = path.join(SERVER_DIR, 'config');
  for (const n of ['haproxycompat-startup.toml', 'haproxycompat-common.toml', 'haproxycompat.toml']) {
    const f = path.join(dir, n);
    try { if (fs.statSync(f).isFile()) return f; } catch (e) {}
  }
  return path.join(dir, 'haproxycompat-startup.toml');
}
function haproxyCompatConfigState() {
  const f = haproxyCompatConfigFile();
  let txt = '';
  try { txt = fs.readFileSync(f, 'utf8'); } catch (e) { return { exists: false, file: f, enabled: false, requireProxy: false, trustedProxies: [], logConnections: false, kickMessage: '', found: {} }; }
  const p = parseHaproxyCompatConfigText(txt);
  return Object.assign({ exists: true, file: f }, p);
}
function realIpLoopback(ip) {
  const s = String(ip || '').replace(/^::ffff:/i, '');
  return s === '::1' || s === '127.0.0.1' || /^127\./.test(s);
}
function recentPlayerIps(limit) {
  const out = new Map();
  try {
    const p = path.join(SERVER_DIR, 'logs', 'latest.log');
    const st = fs.statSync(p);
    const take = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(p, 'r');
    const b = Buffer.alloc(take);
    const n = fs.readSync(fd, b, 0, take, Math.max(0, st.size - take));
    fs.closeSync(fd);
    const txt = b.subarray(0, Math.max(0, n)).toString('utf8');
    for (const line of txt.split(/\r?\n/)) {
      if (/RCON (?:Client|Listener)|Query|ping/i.test(line)) continue;
      for (const m of line.matchAll(/\[(?:\/)?([0-9a-fA-F:.]+):\d+\]/g)) {
        const ip = m[1];
        if (!ip) continue;
        out.set(ip, (out.get(ip) || 0) + 1);
      }
    }
  } catch (e) {}
  return [...out.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit || 8)
    .map(([ip, n]) => ({ ip, n, loopback: realIpLoopback(ip) }));
}
function realIpStatus() {
  const rt = serverRuntime();
  const kind = KIND.kind, mc = rt.mc || '';
  const paper = paperProxyProtocolState();
  const velocity = velocityProxyProtocolState();
  const bungee = bungeeProxyProtocolState();
  const proxyState = kind === 'bungee' ? bungee : velocity;
  const proxyName = kind === 'bungee' ? 'BungeeCord/Waterfall' : 'Velocity';
  const hcCfg = haproxyCompatConfigState();
  const isNeo263 = kind === 'neoforge' && /^26\.3(?:$|[.\-])/.test(String(mc || ''));
  let installed = [];
  try {
    const re = /(haproxycompat|proxy[-_]protocol|fabric[-_]proxy|properproxyprotocol|ng[-_]haproxy)/i;
    installed = cachedMods().filter(m => re.test(String(m.modId || '')) || re.test(String(m.file || '')))
      .map(m => {
        const row = { file: m.file, id: m.modId || '', name: m.name || '', version: m.version || '', compatLevel: m.compatLevel || '' };
        if (/haproxycompat/i.test(String(m.modId || '') + ' ' + String(m.file || ''))) {
          let jar = null;
          try { jar = ZL.haproxyCompatJarState(path.join(SERVER_DIR, 'mods', String(m.file || ''))); } catch (e) { jar = null; }
          row.configTypes = jar && jar.configTypes || [];
          row.patched = !!(jar && jar.patched);
          row.neo263Broken = isNeo263 && !!(jar && jar.broken);
          row.neo263Patched = isNeo263 && !!(jar && jar.patched);
          row.jarError = jar && jar.error || '';
        }
        return row;
      });
  } catch (e) {}
  const mode = REALIP_PAPER_KINDS.includes(kind) ? 'paper' : REALIP_MOD_KINDS.includes(kind) ? 'mod'
    : (kind === 'velocity' || kind === 'bungee') ? 'proxy' : 'unsupported';
  const recommended = mode === 'mod' && !mc ? null : realIpModFor(kind, mc);
  const hcMods = installed.filter(x => /haproxycompat/i.test(String(x.id || '') + ' ' + String(x.file || '')));
  const hcBad = hcMods.filter(x => x.neo263Broken);
  let modEnabled;
  if (!installed.length) modEnabled = false;
  else if (hcMods.length) modEnabled = hcCfg.exists ? (hcCfg.enabled && !hcBad.length) : false;
  else modEnabled = true;
  const enabled = mode === 'paper' ? paper.enabled : mode === 'mod' ? modEnabled
    : mode === 'proxy' ? proxyState.enabled : false;
  const recent = recentPlayerIps(8);
  const loopOnly = recent.length > 0 && recent.every(x => x.loopback);
  const port = +(readProps()['server-port'] || 25565) || 25565;
  const snippet = '[[proxies]]\nname = "mc-realip"\ntype = "tcp"\nlocalIP = "127.0.0.1"\nlocalPort = ' + port +
    '\nremotePort = ' + port + '\ntransport.proxyProtocolVersion = "v2"\n';
  const reasons = {
    paper: paper.exists ? (paper.enabled ? 'paper-global.yml 已开 proxies.proxy-protocol' : 'paper-global.yml 还没开 proxies.proxy-protocol')
      : '还没生成 config/paper-global.yml（先启动一次 Paper）',
    mod: installed.length ? (hcMods.length
      ? (!hcCfg.exists ? '已装 HAProxyCompat，但还没生成 ' + path.basename(hcCfg.file) + '（先重启一次服务端让它写配置）'
        : hcBad.length ? '当前 HAProxyCompat 是上游原版 jar：NeoForge 26.3 删掉了 ModConfig.Type.COMMON，启动会直接崩服；请换成面板自动修复版或 proxy-v2 的 patched jar'
        : !hcCfg.enabled ? 'HAProxyCompat 配置里 enabled=false，PROXY 头不会被读取'
        : 'HAProxyCompat 已启用' + (hcCfg.requireProxy ? ' · 仅接受带有效 PROXY 头的连接' : ' · 允许直连和代理混用')
          + ' · 信任 ' + (hcCfg.trustedProxies.length ? hcCfg.trustedProxies.join('、') : '（空列表：谁发的 PROXY 头都不信）'))
      : '已检测到真实 IP 模组：' + installed.map(x => x.name || x.file).join('、'))
      : (!mc ? '还没读到游戏版本：先在「模组」页指定版本，才能匹配真实 IP 模组'
        : (recommended ? '还没装真实 IP 模组，推荐 ' + recommended.name : '这个加载器没有已确认的真实 IP 模组')),
    proxy: proxyState.exists ? (proxyState.enabled ? proxyName + ' 已开 PROXY protocol' : proxyName + ' 还没开 PROXY protocol')
      : proxyName + ' 配置里没找到 proxy-protocol / proxy_protocol',
    unsupported: '这个服务端类型没有原生 PROXY 协议；需要换 Paper/加代理，或使用网络层支持'
  };
  return {
    ok: true, kind, kindLabel: KIND.label, mc, mcSource: rt.mcSource || '', mode, enabled,
    method: mode === 'paper' ? 'Paper 内置 Proxy Protocol' : mode === 'mod' ? 'MOD 读取 PROXY 头'
      : mode === 'proxy' ? '代理入站 Proxy Protocol' : '无原生支持',
    reason: reasons[mode], paper, velocity, bungee,
    mods: { installed, recommended },
    haproxy: {
      exists: hcCfg.exists, file: hcCfg.file, enabled: hcCfg.enabled, requireProxy: hcCfg.requireProxy,
      trustedProxies: hcCfg.trustedProxies, logConnections: hcCfg.logConnections, kickMessage: hcCfg.kickMessage,
      installed: hcMods.length > 0, patched: hcMods.length > 0 && !hcBad.length && hcMods.every(x => x.neo263Patched || !isNeo263),
      needsPatch: isNeo263 && hcBad.length > 0
    },
    preventProxy: String(readProps()['prevent-proxy-connections'] || '').toLowerCase() === 'true',
    recentIps: recent, likelyProxy: loopOnly && !enabled,
    snippet,
    candidates: REALIP_MODS.map(x => ({ id: x.id, name: x.name, version: x.version, games: x.games,
      loaders: x.loaders, license: x.license, auto: x.auto, url: x.url, note: x.note })),
    note: mode === 'paper' ? 'Paper 1.18.2+ 支持 PROXY protocol v2；开启后所有直连（不经过 frp/HAProxy）都会被拒绝。'
      : mode === 'mod' ? (hcMods.length && hcCfg.enabled && hcCfg.requireProxy
          ? 'HAProxyCompat 的 require_proxy_protocol=true：所有连接都必须带有效 PROXY 头；frp 没发 v2 或本机直连会被直接踢掉。trusted_proxies 决定谁的 PROXY 头会被采信。'
          : '装 mod 后必须让 frp/HAProxy 发 PROXY 头；否则直连或没配头的连接会失败。')
      : mode === 'proxy' ? '这是代理入站设置；后端仍要支持转发（Paper modern forwarding 或对应 mod）。'
      : '纯原版/Spigot/Bukkit 没有原生 PROXY；不要为了“真实 IP”硬改 server.properties。'
  };
}
function backupConfigText(file, text, tag) {
  try {
    ensureDir(HIST_DIR);
    const id = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23) + '-' + crypto.randomBytes(2).toString('hex');
    fs.writeFileSync(path.join(HIST_DIR, id + '.' + tag), text);
    fs.writeFileSync(path.join(HIST_DIR, id + '.json'), JSON.stringify({ id, at: Date.now(), note: '真实 IP：修改 ' + file, file, diff: null }));
    return id;
  } catch (e) { return ''; }
}
function setPaperProxyProtocol() {
  if (!REALIP_PAPER_KINDS.includes(KIND.kind)) return { error: '当前不是 Paper 系服务端，PROXY protocol 内置开关不适用。' };
  const st = paperProxyProtocolState();
  if (!st.exists) return { error: '还没生成 ' + st.file + ' —— 先启动一次 Paper，再回来开启。' };
  let txt = '';
  try { txt = fs.readFileSync(st.file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { error: '读不到 ' + st.file + '：' + e.message }; }
  const eol = /\r\n/.test(txt) ? '\r\n' : '\n';
  const lines = txt.split(/\r?\n/);
  let root = -1, key = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^proxies:\s*(?:#.*)?$/.test(lines[i])) { root = i; continue; }
    if (root >= 0 && i > root && /^\S/.test(lines[i])) break;
    if (root >= 0 && i > root && /^\s+proxy-protocol\s*:/i.test(lines[i])) { key = i; break; }
  }
  if (key >= 0) lines[key] = lines[key].replace(/^(\s+proxy-protocol\s*:\s*).*/i, '$1true');
  else if (root >= 0) lines.splice(root + 1, 0, '  proxy-protocol: true');
  else { lines.push('', 'proxies:', '  proxy-protocol: true'); }
  const before = txt;
  const after = lines.join(eol);
  try {
    const tmp = st.file + '.tmp-realip';
    fs.writeFileSync(tmp, after);
    lockFile(tmp);
    fs.renameSync(tmp, st.file);
  } catch (e) { return { error: '写 ' + st.file + ' 失败：' + e.message }; }
  const backup = backupConfigText(st.file, before, 'paper-global.yml');
  let propChanged = false;
  if (String(readProps()['prevent-proxy-connections'] || '') === 'true') {
    try { writeProps({ 'prevent-proxy-connections': 'false' }); propChanged = true; } catch (e) {}
  }
  audit('panel', '开启 Paper 真实 IP：' + st.file + ' proxies.proxy-protocol=true' + (propChanged ? '；prevent-proxy-connections=false' : ''));
  return { ok: true, file: st.file, backup, propChanged,
    note: '已开启 Paper Proxy Protocol。下一步：frpc 对应 proxy 加 transport.proxyProtocolVersion="v2"，然后重启服务端；' +
      '开启后不经过 frp/HAProxy 的直连会被拒绝。' };
}
function setVelocityProxyProtocol() {
  const st = velocityProxyProtocolState();
  if (!st.exists) return { error: '没找到 ' + st.file + '。' };
  let txt = '';
  try { txt = fs.readFileSync(st.file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { error: '读不到 velocity.toml：' + e.message }; }
  const eol = /\r\n/.test(txt) ? '\r\n' : '\n';
  const lines = txt.split(/\r?\n/);
  let hit = -1;
  for (let i = 0; i < lines.length; i++) if (/^\s*proxy-protocol\s*=/i.test(lines[i])) { hit = i; break; }
  if (hit >= 0) lines[hit] = lines[hit].replace(/^(\s*proxy-protocol\s*=\s*).*/i, '$1true');
  else {
    const adv = lines.findIndex(x => /^\s*\[advanced\]\s*$/.test(x));
    if (adv >= 0) lines.splice(adv + 1, 0, 'proxy-protocol = true');
    else lines.push('', '[advanced]', 'proxy-protocol = true');
  }
  const before = txt, after = lines.join(eol);
  try {
    const tmp = st.file + '.tmp-realip';
    fs.writeFileSync(tmp, after);
    lockFile(tmp);
    fs.renameSync(tmp, st.file);
  } catch (e) { return { error: '写 velocity.toml 失败：' + e.message }; }
  const backup = backupConfigText(st.file, before, 'velocity.toml');
  audit('panel', '开启 Velocity 入站 Proxy Protocol：' + st.file);
  return { ok: true, file: st.file, backup,
    note: '已开启 Velocity 的 proxy-protocol。下一步：后端服务器也要开启对应支持（Paper 用 modern forwarding，mod 服用真实 IP mod），再重启代理和后端。' };
}
function setBungeeProxyProtocol() {
  const st = bungeeProxyProtocolState();
  if (!st.exists) return { error: '没找到 BungeeCord/Waterfall 的 config.yml。' };
  let txt = '';
  try { txt = fs.readFileSync(st.file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { return { error: '读不到 config.yml：' + e.message }; }
  const eol = /\r\n/.test(txt) ? '\r\n' : '\n';
  const lines = txt.split(/\r?\n/);
  const hit = lines.findIndex(x => /^\s*proxy_protocol\s*:/i.test(x));
  if (hit < 0) return { error: 'config.yml 的 listeners 里没有 proxy_protocol 这一行；先让 BungeeCord 生成完整配置，或手动在 listeners 下加 proxy_protocol: true。' };
  lines[hit] = lines[hit].replace(/^(\s*proxy_protocol\s*:\s*).*/i, '$1true');
  const before = txt, after = lines.join(eol);
  try {
    const tmp = st.file + '.tmp-realip';
    fs.writeFileSync(tmp, after);
    lockFile(tmp);
    fs.renameSync(tmp, st.file);
  } catch (e) { return { error: '写 config.yml 失败：' + e.message }; }
  const backup = backupConfigText(st.file, before, 'bungee-config.yml');
  audit('panel', '开启 BungeeCord/Waterfall listeners.proxy_protocol=true');
  return { ok: true, file: st.file, backup,
    note: '已开启 BungeeCord/Waterfall 的入站 Proxy Protocol。下一步：frp 发 PROXY v2，重启代理；后端仍要支持转发。' };
}
function rconSupportInfo() {
  const p = readProps();
  const mode = KIND.rcon;
  const proxyKey = KIND.proxy ? KIND.kind : '';
  const guide = proxyKey && RCON_GUIDE.proxy[proxyKey] ? RCON_GUIDE.proxy[proxyKey] : null;
  const ps = proxyKey ? proxyRconState() : null;
  let installed = [];
  if (proxyKey) {
    try {
      installed = fs.readdirSync(path.join(SERVER_DIR, 'plugins'))
        .filter(f => /\.jar$/i.test(f) && /(velocircon|velocity-rcon|bungee.*rcon|rcon.*bungee)/i.test(f));
    } catch (e) {}
  }
  const port = ps ? (+ps.port || +(p['rcon.port'] || 25575) || 25575) : (+(p['rcon.port'] || 25575) || 25575);
  const enabled = ps ? !!ps.enabled : String(p['enable-rcon'] || '').toLowerCase() === 'true';
  const passwordSet = ps ? !!ps.passwordSet : !!String(p['rcon.password'] || '');
  let portOpen = null;
  try { portOpen = listenAddrs().rcon !== null; } catch (e) {}
  const configured = ps ? ps.configured : (enabled && passwordSet && port >= 1 && port <= 65535);
  return {
    ok: true, checkedAt: RCON_GUIDE.checkedAt, kind: KIND.kind, label: KIND.label,
    mode, proxy: !!KIND.proxy, proxyKey, guide,
    builtinNote: RCON_GUIDE.builtinNote,
    props: { enabled, port, passwordSet },
    portOpen, installed, configured,
    proxyState: ps ? { plugin: ps.plugin, file: ps.file, files: ps.files, exists: ps.exists,
      enabled: ps.enabled, port: ps.port, passwordSet: ps.passwordSet, host: ps.host, configured: ps.configured } : null,
    note: mode === 'built-in'
      ? '这台是专用服，RCON 是内置的；写入 server.properties 后重启即可，不用装 mod/插件。'
      : (mode === 'plugin'
        ? (guide ? guide.note : '代理端没有内置 RCON，需要代理插件。')
        : '这个服务端类型没有识别出 RCON 方案，面板不会硬写配置。')
  };
}
// 目录遍历 / git / 数模组这类操作很贵（/api/status 以前每次要 200ms，页面 5 秒问一次
// 就等于常年占着一个核的 4% 在跟游戏服抢 CPU）。结果缓存 + 干完活主动失效。
const MEMO = {};
function memo(key, ttlMs, fn) {
  const c = MEMO[key];
  if (c && Date.now() - c.at < ttlMs) return c.val;
  const val = fn();
  const now = Date.now();
  MEMO[key] = { at: now, val, ttl: ttlMs };
  // 以前只写不删：/api/logwindow 的键带时间戳，每次点时间线都新建一条（500 行日志），
  // 开一天面板能攒出几十 MB。这里按各自 TTL 扫掉过期项，超过硬上限再丢最旧的。
  const ks = Object.keys(MEMO);
  if (ks.length > 160) {
    for (const k of ks) {
      const e = MEMO[k];
      if (e && now - e.at > (e.ttl || 60000)) delete MEMO[k];
    }
    const left = Object.keys(MEMO);
    if (left.length > 240) left.sort((a, b) => (MEMO[a].at || 0) - (MEMO[b].at || 0)).slice(0, left.length - 200).forEach(k => delete MEMO[k]);
  }
  return val;
}
function memoClear(prefix) {
  for (const k of Object.keys(MEMO)) if (!prefix || k.startsWith(prefix)) delete MEMO[k];
}
// 数字查询参数一律走这里。以前满屏是 `+(p.get('n') || 12)` —— 那个 `|| 12` 兜的是**字符串**，
// 而 'abc' 是 truthy，于是 +('abc') = NaN 一路往下传，Math.min/Math.max 碰了 NaN 还是 NaN，
// 最后 slice(0, NaN) 给出一个空列表。实测：/api/feed?limit=abc 回 0 条事件，
// /api/givens?n=abc 回空表还附赠一句"台账里还没有 give/clear 记录"（其实有十几条）——
// 把"这个参数我没读懂"说成"没有数据"，是最难查的一种谎。
function qpNum(p, name, def, lo, hi) {
  const raw = p.get(name);
  let v = (raw === null || String(raw).trim() === '') ? NaN : Number(raw);
  if (!Number.isFinite(v)) v = def;
  if (lo !== undefined) v = Math.max(lo, v);
  if (hi !== undefined) v = Math.min(hi, v);
  return v;
}
function dirSize(p, skipGit) {
  let t = 0;
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    try { if (e.isDirectory()) { if (!(skipGit && e.name === '.git')) walk(f); } else t += fs.statSync(f).size; } catch (err) {} } };
  try { walk(p); } catch (e) { return -1; }
  return t;
}
// 世界体积要两个数：不含 FastBack 快照的、和含的。以前是 dirSize(w,true) + dirSize(w,false)
// —— 同一个目录树递归走两遍，实测这是后台预热里最贵的一项（能把 /api/status 顶到 418ms）。
// 一趟就能同时得到两个数：.git 子树单独累计，别的一起算。
function dirSizeBoth(p) {
  let total = 0, git = 0;
  const walk = (d, inGit) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name), into = inGit || e.name === '.git';
    try { if (e.isDirectory()) walk(f, into); else { const s = fs.statSync(f).size; total += s; if (into) git += s; } } catch (err) {} } };
  try { walk(p, false); } catch (e) { return { total: -1, git: 0 }; }
  return { total, git };
}
// 分片让出的异步遍历：和 dirSizeBoth 同一套口径（一趟同时给「不含 .git / 含 .git」两个数），
// 但按批并行 stat、每批之间把事件循环还回去。磁盘统计要遍历世界树 + 快照仓库，
// 同步走一遍实测冷算 8.8 秒 —— 那 8.8 秒里整个面板（4 秒轮询、按钮、日志滚动）全冻住。
// 用显式栈代替递归：异步递归会让每一层都挂着一个 Promise，深目录上既慢又难让出。
// 批大小与让出频率是量出来的（同一棵 728MB 的世界树，五组参数各跑一遍）：
//   批 64/每批让出 5527ms·最长堵 26ms · 批 256/每批 5759ms·24ms · 批 256/每4批 11875ms·31ms
//   批 1024/每批 14082ms·148ms · 批 1024/每4批 6254ms·30ms
// 取批 64 + 每批让出：总耗时约为同步的 2 倍，但最长阻塞从「整段 2815ms」降到 26ms。
const DU_BATCH = 64;
const duYield = () => new Promise(r => setImmediate(r));
async function walkSizeAsync(p, opt) {
  opt = opt || {};
  let total = 0, git = 0, rootOk = true;
  const stack = [[p, false]];
  while (stack.length) {
    const cur = stack.pop(), d = cur[0], inGit = cur[1];
    let ents;
    try { ents = await fs.promises.readdir(d, { withFileTypes: true }); }
    catch (e) { if (d === p) rootOk = false; continue; }
    const files = [];
    for (const e of ents) {
      const f = path.join(d, e.name), into = inGit || e.name === '.git';
      if (e.isDirectory()) {
        if (opt.skipGit && e.name === '.git') continue;
        if (opt.skip && opt.skip.has(path.resolve(f))) continue;
        stack.push([f, into]);
      } else files.push([f, into]);
    }
    // 按批并行 stat，不是一个文件一次 await：逐个 await 实测比同步遍历还慢 4.7 倍
    // （每个文件都变成一次独立的异步往返，吃不满 libuv 线程池）。一批 64 个并行发出去，
    // 每批之间让出一次事件循环 —— 既不霸占循环，也不把总耗时拖垮。
    for (let i = 0; i < files.length; i += DU_BATCH) {
      const batch = files.slice(i, i + DU_BATCH);
      const sts = await Promise.all(batch.map(x => fs.promises.stat(x[0]).catch(() => null)));
      for (let k = 0; k < sts.length; k++) { const st = sts[k]; if (st) { total += st.size; if (batch[k][1]) git += st.size; } }
      await duYield();
    }
    if (!files.length) await duYield();
  }
  return rootOk ? { total, git } : { total: -1, git: 0 };
}
// 最近一次 metrics.ps1 的采样缓存。必须声明在 javaProc() 之前：那是 let，
// 放在下面会让 javaProc 里对 M 的引用落进暂时性死区（一旦提前调用就是 ReferenceError）。
let M = { java: false, cpuPct: 0, at: 0 };
function javaProc() {
  if (process.platform !== 'win32') { return (M.java && M.pid && Date.now() - (M.at || 0) < 15000) ? { pid: +M.pid, memMB: +(M.workingSetMB || 0) } : null; }
  // 优先用 metrics.ps1 的缓存：那个脚本会按命令行认出"哪个 java 才是我们的服务端"，
  // 而 tasklist 只能拿"第一个 java.exe"。机器上同时跑着别的 java 时两边会挑到不同进程，
  // creds() 的 pid 比对就会错判（表现为面板所有指令静默失效）。顺带省掉一次 execSync。
  // 闲置时采样间隔是 30 秒，回来第一下若按旧的 15 秒窗口就退回 tasklist —— 实测会把事件循环连同
  // 页面其他请求一起堵 0.5~2 秒。采样本身已带 java 结论，放宽到 90 秒直接照抄；有人看时仍按 15 秒。
  const mAge = Date.now() - (M.at || 0);
  if (M.at && mAge < (panelWatched() ? 15000 : 90000) && !M.err) {
    return (M.java && M.pid) ? { pid: +M.pid, memMB: +(M.workingSetMB || 0) } : null;
  }
  try {
    if (JAVA_PROC_FB.at && Date.now() - JAVA_PROC_FB.at < 5000) return JAVA_PROC_FB.val;
    const out = cp.execSync('tasklist /FI "IMAGENAME eq java.exe" /FO CSV /NH', { encoding: 'latin1' });
    const line = out.split(/\r?\n/).find(l => /java\.exe/i.test(l));
    if (!line) return (JAVA_PROC_FB = { at: Date.now(), val: null }).val;
    const c = line.match(/"([^"]*)"/g).map(s => s.slice(1, -1));
    const val = { pid: +c[1], memMB: Math.round(parseInt(c[4].replace(/[^\d]/g, ''), 10) / 1024) };
    JAVA_PROC_FB = { at: Date.now(), val };
    return val;
  } catch (e) { return null; }
}
let JAVA_PROC_FB = { at: 0, val: null };
// 磁盘余量按**服务端所在盘**算，不写死 D:/ —— 开源出去别人的存档不一定在 D 盘，Linux 上更是没有盘符
let DISK_ROOT = SERVER_DIR || ROOT || process.cwd();
// 网页上改完目录要让**当前进程立刻认新地方**，不能逼用户重启面板：
// 上面这七个是启动时算死的，所以集中在这里重算一遍，并把"按路径缓存"的几本账清掉
// （不清的话换了目录还会读到旧目录的模组名/哈希/结果缓存 —— 那是最难查的一种"改了没反应"）。
function reapplyPaths() {
  CFG = loadCfg();
  SERVER_DIR = CFG.serverDir || '';
  PROPS = path.join(SERVER_DIR, 'server.properties');
  LOG = path.join(SERVER_DIR, 'logs', 'latest.log');
  BACKUP_DIR = CFG.backupDir;
  KIND = detectServerKind(SERVER_DIR);
  CLIENT_PACK_MODS = (CFG.clientPackDirs && CFG.clientPackDirs.length ? CFG.clientPackDirs : detectClientPacks()).map(p => path.resolve(p));
  DISK_ROOT = SERVER_DIR || ROOT || process.cwd();
  for (const k of Object.keys(MEMO)) delete MEMO[k];
  SHA_CACHE.clear(); zipCache.clear(); jarCache = null;
  sizeGen++; sizeRefreshing = null;          // 切服前在跑的异步世界大小统计结果作废
  clearModUpdateCache();                         // 更新缓存按服务端/版本区分，切服后不能复用上一台的扫描结果
  for (const k of Object.keys(warmAt)) delete warmAt[k];
  // 自动重建排的是"刚才那台服"的队：切完目录还照着旧队列跑，会拿新服务端的 mods 去建，
  // 或者把旧队拖到新服上。切服就取消，用户在模组页再装一次会重新排。
  try { cancelQueuedAssetBuild('服务端目录已切换'); } catch (e) {}
  WORLDS_CACHE = { at: 0, list: null };      // 世界列表是按服务端目录扫出来的，换了目录必须重扫
  SNAPC.clear();                              // 快照缓存里存的是旧世界的 ref，留着会把旧世界的份数报给新世界
  spawnCache = { at: 0, val: null };          // 出生点/维度也是从世界目录读的
  RUNTIME_CACHE = { at: 0, val: null };       // 模组页的服务端版本/加载器是按目录探测的
  SCAN_CACHE = { at: 0, items: [], truncated: false };  // 附近服务端列表也重置
  // 下面这些也是"按当前服"算出来的短缓存/运行态：切服后不重置会把上一台的名字、能力、数据包、
  // 假人撤回冷却/失败节流原样带过来（最坏是旧服的 RCON 名字被拿去判新服安全项）。
  regCache = { at: 0, count: null, names: null };
  CAPS = { at: 0, val: null };
  DPACK = { at: 0, enabled: [], available: [], guard: null, raw: '', error: '' };
  for (const k of Object.keys(deployFail)) delete deployFail[k];
  for (const k of Object.keys(deployHist)) delete deployHist[k];
  for (const k of Object.keys(deployHold)) delete deployHold[k];
  dollNames.clear();
  listenCache = { at: 0, val: {} };          // 监听地址是按上一台服的端口查的，切服后必须重新探测
  return { serverDir: SERVER_DIR, kind: KIND.kind, label: KIND.label, rcon: KIND.rcon,
    backupDir: BACKUP_DIR, packs: CLIENT_PACK_MODS.length, worlds: allWorldDirs(true).length,
    found: !!SERVER_DIR && hasWorld(SERVER_DIR) };
}
// 面板目录类配置的四个键：设置页与 /api/paths 共用这一张表（键名只有一份，
// 免得"页面发的键"和"后端认的键"漂成两个名字 —— 那种错会写成"保存成功但没生效"）。
const PATH_KEYS = {
  serverDir: { label: '服务端目录', hint: '含 level.dat / server.properties 的那一层', kind: 'dir' },
  backupDir: { label: '备份存放目录', hint: '建议放在服务端目录外面，免得被一起删掉', kind: 'dir' },
  clientPackDirs: { label: '客户端整合包的 mods 目录', hint: '多个用分号隔开；留空 = 自动探测', kind: 'dirs' },
  assetJar: { label: '客户端 jar', hint: '重建物品库时抽贴图/模型用；留空 = 自己找', kind: 'file' },
  worldDir: { label: '主世界目录', hint: '含 level.dat 的那个目录；留空 = 按 level-name 和盘上布局自动判断', kind: 'dir' },
  extraWorldDirs: { label: '其它世界（多世界模组）', hint: '分号隔开；留空 = 自动扫同级目录和 worlds/ 子树', kind: 'dirs' },
  skipWorldDirs: { label: '不当作世界的目录', hint: '这些目录即使含 level.dat 也不算世界、不进备份（留着没删的旧测试存档就填这儿）', kind: 'dirs' }
};
// 校验单个路径值。返回 {err, warn}：err 是"这个值我不写"，warn 是"写了但你可能要再看一眼"。
function checkPathVal(key, raw) {
  const spec = PATH_KEYS[key];
  if (!spec) return { err: key + '：不是面板目录类的键，不写进配置' };
  const v = String(raw || '').trim();
  if (!v) return key === 'serverDir' ? { err: '服务端目录不能空（留空等于叫面板自己猜）' } : { ok: '', warn: '' };
  if (v.length > 1024) return { err: spec.label + '：路径太长了（>1024 字符）' };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v)) return { err: spec.label + '：路径里有控制字符' };
  if (!path.isAbsolute(v)) return { err: spec.label + '：要写绝对路径（现在的"' + v + '"是相对的，换个目录启动就读不到）' };
  // 必须声明：少了这行，模块不是严格模式 → st 会静默变成 globalThis 上的全局变量，
  // 而本文件里另有十几处局部 st（RCON 收包状态机就是其中一个），将来谁在省掉 let 的地方
  // 读写裸 st，就会隔着两个函数互相踩数据 —— 那种"改了配置不生效"最难查。
  let st = null;
  try { st = fs.statSync(v); } catch (e) {
    // 备份目录允许"还没建"：面板第一次做整包备份时会自己创建它。
    // 不许可就是另一种糟糕体验：默认值本来就还没建，用户只动服务端目录也会被这条顶回来。
    if (key === 'backupDir') return { ok: v, warn: '这个备份目录现在还不存在 —— 第一次做整包备份时面板会自己建它。' };
    // 排除名单更该宽松：那个旧测试存档很可能已经被删了，条目还留在配置里。
    // 要求它存在的话，用户连"把这一条从名单里去掉"都做不到（一改就整条 400）。
    if (key === 'skipWorldDirs') return { ok: v, warn: '' };
    return { err: spec.label + '：这个位置不存在或读不到（' + String(e.code || e.message).slice(0, 40) + '）' };
  }
  if (spec.kind === 'file' && !st.isFile()) return { err: spec.label + '：这得是一个文件，您给的是' + (st.isDirectory() ? '目录' : '别的东西') };
  if (spec.kind !== 'file' && !st.isDirectory()) return { err: spec.label + '：这得是一个目录' };
  let warn = '';
  if (key === 'serverDir' && !looksServerDir(v)) warn = '这个目录里既没有 level.dat / server.properties，也没有 velocity.toml / modules.yml —— 面板会显示"没找到服务端"。服务端还没生成的话先这样存，生成完就自动认了。';
  return { ok: v, warn };
}
// 写 panel.config.json：合并已有内容（用户手写的别的键一个都不许丢）、tmp + rename、写完回读校验。
// 回读校验不是多余的：以前犯过"校验用新变量、写盘读旧变量"的错，接口回了成功其实什么都没做。
function savePanelCfgFile(set, del) {
  let f = {};
  // 和 loadCfg 一样先剥 BOM：否则在记事本保存过的配置上点一次"保存"，
  // 读失败 → f={} → 写回去只剩刚改的那一个键，serverDir/assetJar 全被静默清掉。
  // 文件存在但真解析不了时尤其不能当空表写回：那等于用一次开关操作把整份配置清空。
  let raw = '';
  try { raw = fs.readFileSync(CONFIG_F, 'utf8'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (raw) {
    try { f = JSON.parse(raw.replace(/^\uFEFF/, '')) || {}; }
    catch (e) { throw new Error('panel.config.json 不是合法 JSON，拒绝覆盖（先修好它再保存）：' + e.message); }
  }
  const delSet = new Set(del);
  for (const k of del) delete f[k];
  // 同一个键既在 set 又在 del 时按"删掉"算：以前两轮循环各写各的，删完又被空串写回去，回读校验必炸。
  for (const k of Object.keys(set)) if (!delSet.has(k)) f[k] = set[k];
  const body = JSON.stringify(f, null, 2) + '\n';
  const tmp = CONFIG_F + '.tmp';
  fs.writeFileSync(tmp, body);
  lockFile(tmp);
  fs.renameSync(tmp, CONFIG_F);
  const back = json(CONFIG_F, null);
  if (!back || typeof back !== 'object') throw new Error('写完了但读不回来：panel.config.json 现在不是合法 JSON');
  const norm = x => (Array.isArray(x) ? x : String(x || '').split(/[;,]/)).map(s => String(s).trim()).filter(Boolean).join(';');
  for (const k of Object.keys(set)) {
    if (delSet.has(k)) continue;
    const a = back[k], b = set[k];
    // 普通字符串按原样比对：norm 会按 ; , 切分，命令里的 `; echo` 会被拆开再拼回去，
    // 导致 startCommand 这类合法值被误报成"回读对不上"；数组合并仍走 norm 兼容旧逻辑。
    const same = typeof a === typeof b
      ? JSON.stringify(a) === JSON.stringify(b)
      : String(a == null ? '' : a) === String(b == null ? '' : b);
    if (!same && norm(a) !== norm(b)) throw new Error('回读对不上：' + k);
  }
  for (const k of del) if (back[k] !== undefined) throw new Error('回读里还留着已删的键：' + k);
  return back;
}
// Windows 的盘符列表（目录选择器第一屏要用）。
// 关键：**不能在这里用 execFileSync** —— 那是同步的，PowerShell 冷启动一两秒（最坏 6 秒）这段时间
// 整个面板的事件循环是停的：日志轮询排队、RCON 也一起卡。上一版我为了省事写了同步版，正好犯了自己记着的坑。
// 现在走异步 + 缓存 10 分钟（盘符基本不会变），拿不到就回空数组 —— 页面还能靠「上一级 / 根目录 / 手输路径」走。
let winRoots = { at: 0, list: [], busy: false };
async function driveRoots() {
  if (process.platform !== 'win32') return [path.sep];
  if (Date.now() - winRoots.at < 600000) return winRoots.list;
  if (winRoots.busy) return winRoots.list;          // 并发请求只发一次子进程
  winRoots.busy = true;
  const r = await execFileP('powershell.exe', ['-NoProfile', '-Command',
    'Get-PSDrive -PSProvider FileSystem | ForEach-Object { $_.Root }'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
  winRoots.busy = false;
  const list = r.err ? [] : String(r.out || '').split(/\r?\n/).map(s => s.trim()).filter(s => /^[A-Za-z]:[\\/]$/.test(s));
  if (list.length) winRoots = { at: Date.now(), list, busy: false };   // 失败就别把空结果缓存满 10 分钟
  return list;
}
// 能不能真的写这个文件（设置页要提前说清，不能等用户点保存才报错）
function cfgWritable() {
  try { fs.accessSync(CONFIG_F, fs.constants.W_OK); return true; } catch (e) {}
  try { fs.accessSync(__dirname, fs.constants.W_OK); return !fs.existsSync(CONFIG_F); } catch (e) { return false; }
}
function diskFreeGB(d) { try { const s = fs.statfsSync(d || DISK_ROOT); return +(s.bsize * s.bavail / 1073741824).toFixed(1); } catch (e) { return -1; } }

// ==================== 多服务器工作区 / 首次配置扫描（3.35） ====================
// 面板的一个进程一次只**盯**一个服务端（SERVER_DIR 是全局的，RCON/日志/世界全跟着它）。
// 但"本机有多个服"很常见，所以这里提供：登记多个目录、扫描附近、在停止游戏服后一键切换。
// 不做"一个面板同时盯多个"——那会把 RCON、进程、日志、备份全部变成 per-server 状态，
// 不是加一个下拉框能糊过去的；同一个面板切换是安全的中间档，页面上会把边界写清楚。
const SERVERS_F = path.join(__dirname, 'servers.json');
let SCAN_CACHE = { at: 0, items: [], truncated: false };
function looksServerDir(p) {
  try {
    if (hasWorld(p)) return true;
    // 代理端没有世界，但同样是"面板该认的服务端目录"：手动/扫描时别把它们挡掉。
    // 只认特征文件，不认名字——velocity 的启动 jar 经常被改名。
    const files = fs.readdirSync(p).map(f => f.toLowerCase());
    return files.some(f => /^(velocity\.toml|modules\.yml|velocity.*\.jar|bungee.*\.jar|waterfall.*\.jar)$/.test(f));
  } catch (e) { return false; }
}
function scanServerDirs(force) {
  // 附近目录扫描要遍历多个盘根和用户目录（慢时 2~3 秒）：只要扫过一次就把结果留在内存里，
  // 只有点「扫描附近」带来的 ?scan=1（force）或切服重置才重扫，普通 GET /api/servers 永远秒回。
  if (!force && SCAN_CACHE.at) return SCAN_CACHE;
  const t0 = Date.now(), out = [], seen = new Set();
  const add = (p, src) => {
    if (!p || out.length >= 40) return;
    const abs = path.resolve(p);
    if (seen.has(abs) || !looksServerDir(abs)) return;
    seen.add(abs);
    const k = detectServerKind(abs);
    let jars = 0;
    try { jars = fs.readdirSync(path.join(abs, 'mods')).filter(f => /\.jar$/i.test(f)).length; } catch (e) {}
    const rt = runtimeInfoFor(abs, '', true);
    out.push({ dir: abs, name: path.basename(abs) || abs, src, kind: k.kind, label: k.label, mods: jars,
      mc: rt.mc, loader: rt.loader, mcSource: rt.mcSource });
  };
  const roots = [];
  const pushRoot = p => { try { if (p && fs.existsSync(p) && !roots.includes(path.resolve(p))) roots.push(path.resolve(p)); } catch (e) {} };
  pushRoot(ROOT); pushRoot(process.cwd()); pushRoot(path.dirname(SERVER_DIR || process.cwd()));
  for (const d of ['C:\\', 'D:\\', 'E:\\', 'F:\\']) pushRoot(d);
  const home = os.homedir();
  for (const d of ['Desktop', 'Documents', 'Downloads']) pushRoot(path.join(home, d));
  const SKIP = /^(backups?|world|worlds|libraries|logs|mods|plugins|config|cache|node_modules|\.git|panel|_video|crash-reports)$/i;
  add(SERVER_DIR, '当前');
  for (const r of roots) {
    if (Date.now() - t0 > 2500 || out.length >= 40) break;
    add(r, '附近');
    let ents = [];
    try { ents = fs.readdirSync(r, { withFileTypes: true }); } catch (e) { continue; }
    const dirs = ents.filter(e => e.isDirectory() && !SKIP.test(e.name)).slice(0, 80);
    for (const e of dirs) {
      if (Date.now() - t0 > 2500 || out.length >= 40) break;
      const p = path.join(r, e.name);
      add(p, '附近');
      // 常见布局：D:\MC\server 这种"父目录下再套一层 server"，只再看一层，避免把整块盘扫穿。
      add(path.join(p, 'server'), '附近');
    }
  }
  const cur = SERVER_DIR ? path.resolve(SERVER_DIR) : '';
  out.sort((a, b) => (a.dir === cur ? -1 : b.dir === cur ? 1 : a.name.localeCompare(b.name)));
  SCAN_CACHE = { at: Date.now(), items: out, truncated: out.length >= 40 };
  return SCAN_CACHE;
}
function readServerReg() {
  const j = json(SERVERS_F, { list: [] });
  const list = Array.isArray(j && j.list) ? j.list : [];
  const out = [];
  for (const x of list) {
    // 手改坏的 servers.json 里 dir 可能是数字/对象：直接 path.resolve 会抛 TypeError，连带整个 /api/servers 500。
    if (!x || typeof x !== 'object' || typeof x.dir !== 'string' || !x.dir.trim()) continue;
    let dir;
    try { dir = path.resolve(x.dir); } catch (e) { continue; }
    out.push({ name: String(x.name || path.basename(dir)), dir, at: x.at || 0,
      // 每台服自己的版本覆盖：换服时不能把上一台的 26.3 带过去。
      mc: String(x.mc || '').trim() });
  }
  return { active: String((j && j.active) || ''), list: out };
}
function writeServerReg(r) {
  try { return writeJsonSafe(SERVERS_F, { active: r.active || '', list: r.list || [], at: Date.now() }); } catch (e) { return false; }
}
function serversView(forceScan) {
  const reg = readServerReg();
  const scan = scanServerDirs(forceScan);
  const cur = SERVER_DIR ? path.resolve(SERVER_DIR) : '';
  const running = !!javaProc();
  const out = [], seen = new Set();
  const push = (dir, src, regName, regMc) => {
    if (!dir || out.length >= 60) return;
    const abs = path.resolve(dir);
    if (seen.has(abs)) return;
    seen.add(abs);
    const k = detectServerKind(abs);
    let jars = 0;
    try { jars = fs.readdirSync(path.join(abs, 'mods')).filter(f => /\.jar$/i.test(f)).length; } catch (e) {}
    const rt = runtimeInfoFor(abs, regMc || '', true);
    out.push({ dir: abs, name: regName || path.basename(abs) || abs, src, active: abs === cur,
      kind: k.kind, label: k.label, mods: jars, registered: reg.list.some(x => x.dir === abs), exists: fs.existsSync(abs),
      mc: rt.mc, loader: rt.loader, mcSource: rt.mcSource });
  };
  push(SERVER_DIR, '当前', (reg.list.find(x => x.dir === cur) || {}).name, CFG.serverVersion);
  for (const x of reg.list) push(x.dir, '已登记', x.name, x.mc);
  for (const x of scan.items) push(x.dir, x.src);
  return { active: cur, activeName: (out.find(x => x.active) || {}).name || '', items: out, running,
    scanAt: scan.at, truncated: !!scan.truncated,
    note: running ? '本机现在有 java 在跑，面板分不出它是哪一个服务端；切换前先停掉它。' : '' };
}


// ---- 系统指标采样（后台每 4 秒跑一次 metrics.ps1，请求时直接给缓存） ----
const CORES = os.cpus().length;
let lastCpus = os.cpus(), lastAt = Date.now();
let sysCpu = 0;
function sampleSysCpu() {
  const cur = os.cpus(), now = Date.now();
  let idle = 0, total = 0;
  for (let i = 0; i < cur.length; i++) {
    const a = lastCpus[i], b = cur[i];
    idle += b.times.idle - a.times.idle;
    total += (b.times.user - a.times.user) + (b.times.nice - a.times.nice) + (b.times.sys - a.times.sys) + (b.times.idle - a.times.idle) + (b.times.irq - a.times.irq);
  }
  lastCpus = cur; lastAt = now;
  if (total > 0) sysCpu = +((1 - idle / total) * 100).toFixed(1);
}
let onlineCount = 0, onlineAt = 0;
// 约 20 分钟的历史（4 秒一次），总览页画曲线用
const HIST = [];
let lastLag = 0;
function pushHist(j) {
  const lag = cachedLag();
  const cores = Math.max(1, +(j.cores || CORES || 1));
  HIST.push({
    at: j.at || Date.now(),
    // java 的 CPU 是多核累加值（8 核跑满能到 800%），直接画会让人误以为"超过 100% 就是异常"。
    // 这里折算成"占一个核心的百分比"，和整机 CPU 用同一个 0~100 标尺，两条线才可比。
    java: +((+(j.cpuPct || 0) / cores).toFixed(1)),
    javaRaw: +(j.cpuPct || 0),
    cores,
    sys: +(j.systemCpu || 0),
    mem: +(j.workingSetMB || 0),
    thr: +(j.threads || 0),
    lag: lag - lastLag < 0 ? 0 : lag - lastLag,
    online: j.online || 0
  });
  lastLag = lag;
  while (HIST.length > 300) HIST.shift();
}
let lastJavaCpu = null, lastJavaAt = null;
let sampling = false, metricsTimer = 0;
// 这里以前是 execSync：PowerShell 冷启动实测 2.7 秒，而它是每 4 秒跑一次 ——
// 也就是说面板大部分时间都卡在这一下上，任何请求都要排队等它跑完才有响应。
// 换成异步 + 在飞标记（跑完再排下一次），事件循环不再被占住。
// ---- 非 Windows 的指标采样（Linux 读 /proc，macOS 退回 ps）----
// 这台开发机是 Windows，内核里的真实读数我这儿量不到，所以把"算"和"读"分开：
// 下面这几个纯函数只吃文本，selftest 里用合成样本把每一步算术钉死（字段下标写错就等着全绿骗人）。
function parseProcStat(text) {
  const close = text.lastIndexOf(')');                       // comm 里可以带空格和括号，只能从最后一个 ) 之后切
  const f = text.slice(close + 2).split(/\s+/);
  return { state: f[0], threads: +f[17] || 0, utime: +f[11] || 0, stime: +f[12] || 0, startTicks: +f[19] || 0 };
}
function parseProcMem(text, pageBytes) {
  const f = String(text).trim().split(/\s+/).map(Number);
  // statm 的字段是 size resident shared text lib data dt —— 私有页是 resident 减 shared，不是第三个字段
  return { residentMB: Math.round(f[1] * pageBytes / 1048576), privateMB: Math.round(Math.max(0, f[1] - (f[2] || 0)) * pageBytes / 1048576) };
}
function procCpuSeconds(st, hz) { return +((st.utime + st.stime) / hz).toFixed(1); }
function procUptimeSec(st, hz, sysUpSec) { return Math.max(0, Math.round(sysUpSec - st.startTicks / hz)); }
function parseMemInfo(text) {
  const g = k => { const m = String(text).match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')); return m ? Math.round(+m[1] / 1024) : 0; };
  return { totalMB: g('MemTotal'), freeMB: g('MemAvailable') || g('MemFree') };
}
function pickJavaProc(psOut, serverDir) {
  const key = String(serverDir || '').toLowerCase();
  let any = null;
  for (const line of String(psOut || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/); if (!m) continue;
    const args = m[2]; const low = args.toLowerCase();
    if (!/(^|[/\s-])java( |$)|\.jar/i.test(low) || /ps -eo|grep/.test(low)) continue;
    if (!any) any = { pid: +m[1], args };
    if (key && low.includes(key)) return { pid: +m[1], args };
    if (/nogui|server\.jar|fabric-server-launch/i.test(low)) return { pid: +m[1], args };
  }
  return any;
}
// CLK_TCK / PAGESIZE 是内核常量，一次进程生命周期里不会变 —— 以前每次采样都起两个子进程去问，
// 采样间隔只有 4 秒，等于白扔三次 fork。页宽写死 4096 在 ARM64 Linux（16K/64K 页）上会把内存读数整体放大。
let POSIX_HZ = 0, POSIX_PAGE = 0;
function posixConst(name, dflt) {
  try { return +cp.execFileSync('getconf', [name], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || dflt; }
  catch (e) { return dflt; }
}
function posixClkTck() { if (!POSIX_HZ) POSIX_HZ = posixConst('CLK_TCK', 100); return POSIX_HZ; }
function posixPageSize() { if (!POSIX_PAGE) POSIX_PAGE = posixConst('PAGESIZE', 4096); return POSIX_PAGE; }
function sampleMetricsPosix() {
  const j = { java: false, systemCpu: sysCpu, cores: CORES, at: Date.now(), osFreeMB: Math.round(os.freemem() / 1048576), osTotalMB: Math.round(os.totalmem() / 1048576), diskFreeGB: diskFreeGB(DISK_ROOT), online: onlineCount, onlineAt };
  try {
    const ps = cp.execFileSync('ps', ['-eo', 'pid,args'],
      { encoding: 'utf8', maxBuffer: 4e6, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    const p = pickJavaProc(ps, SERVER_DIR);
    if (p) {
      const d = { pid: p.pid };
      if (process.platform === 'linux') {
        const st = parseProcStat(fs.readFileSync('/proc/' + p.pid + '/stat', 'utf8'));
        const mm = parseProcMem(fs.readFileSync('/proc/' + p.pid + '/statm', 'utf8'), posixPageSize());
        const hz = posixClkTck();
        const up = parseFloat(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]) || 0;
        d.cpuSeconds = procCpuSeconds(st, hz); d.threads = st.threads;
        d.workingSetMB = mm.residentMB; d.privateMB = mm.privateMB;
        d.uptimeSec = procUptimeSec(st, hz, up);
        const mi = parseMemInfo(fs.readFileSync('/proc/meminfo', 'utf8'));
        if (mi.totalMB) { j.osTotalMB = mi.totalMB; j.osFreeMB = mi.freeMB; }
        d.started = new Date(Date.now() - d.uptimeSec * 1000).toISOString().slice(0, 16).replace('T', ' ');
      } else {                                     // macOS：没有 /proc，只拿得到内存与 CPU 时间
        const o = cp.execFileSync('ps', ['-o', 'rss=,time=', '-p', String(p.pid)],
          { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
        const f = String(o).trim().split(/\s+/);
        d.workingSetMB = Math.round(+f[0] / 1024); d.privateMB = d.workingSetMB;
        const t = String(f[1] || '00:00:00').split(':').map(Number);
        d.cpuSeconds = (t[0] || 0) * 3600 + (t[1] || 0) * 60 + (t[2] || 0);
      }
      // 读数全部拿到之后才宣布"有 java 在跑"：pid 可能刚好在这几毫秒里退出，
      // 先置 true 再失败会给界面留下一个"在跑但什么数都没有"的进程卡。
      Object.assign(j, d); j.java = true;
    }
  } catch (e) { j.err = e.message; }
  if (j.java && lastJavaCpu !== null && typeof j.cpuSeconds === 'number') {
    const dcpu = j.cpuSeconds - lastJavaCpu, dwall = (j.at - lastJavaAt) / 1000;
    j.cpuPct = dwall > 0 ? +((dcpu / dwall) * 100).toFixed(1) : 0;
    j.cpuPctOfAll = dwall > 0 ? +((dcpu / dwall / CORES) * 100).toFixed(1) : 0;
  } else { j.cpuPct = j.cpuPct || 0; j.cpuPctOfAll = j.cpuPctOfAll || 0; }
  lastJavaCpu = j.java ? j.cpuSeconds : null; lastJavaAt = j.at;
  sampling = false;
  M = j; pushHist(j);
  try { alertTick(); } catch (e) {}
  metricsTimer = setTimeout(sampleMetrics, panelWatched() ? 4000 : 30000);
}
function sampleMetrics() {
  if (sampling) return;
  if (process.platform !== 'win32') { sampling = true; try { sampleMetricsPosix(); } catch (e) { sampling = false; metricsTimer = setTimeout(sampleMetrics, 30000); } return; }
  sampling = true;
  cp.execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', MET_PS1],
    { encoding: 'utf8', timeout: 9000, windowsHide: true, maxBuffer: 4e6 }, (err, so) => {
      sampling = false;
      try {
        if (err || !so || !so.trim()) throw new Error((err && err.message) || 'metrics.ps1 没有输出');
        const j = JSON.parse(so.trim());
        const now = Date.now();
        if (j.java) {
          if (lastJavaCpu !== null) {
            const dcpu = j.cpuSeconds - lastJavaCpu, dwall = (now - lastJavaAt) / 1000;
            j.cpuPct = dwall > 0 ? +((dcpu / dwall) * 100).toFixed(1) : 0;
            j.cpuPctOfAll = dwall > 0 ? +((dcpu / dwall / CORES) * 100).toFixed(1) : 0;
          } else { j.cpuPct = 0; j.cpuPctOfAll = 0; }
          lastJavaCpu = j.cpuSeconds; lastJavaAt = now;
        } else { lastJavaCpu = null; }
        j.systemCpu = sysCpu; j.cores = CORES;
        j.osFreeMB = Math.round(os.freemem() / 1048576);
        j.osTotalMB = Math.round(os.totalmem() / 1048576);
        j.diskFreeGB = diskFreeGB(DISK_ROOT);
        j.at = now;
        j.online = onlineCount;
        j.onlineAt = onlineAt;
        M = j;
        pushHist(j);
        try { alertTick(); } catch (e) {}
      } catch (e) { M = { java: false, err: e.message, systemCpu: sysCpu, cores: CORES, at: Date.now() }; }
      // 没人看面板时放慢到 30 秒一次：PowerShell 冷启动要 2.7 秒，4 秒一次等于整夜拿一个核去起进程，
      // 而这台机器上游戏服和面板在抢同一份内存/CPU。
      metricsTimer = setTimeout(sampleMetrics, panelWatched() ? 4000 : 30000);
    });
}
setInterval(sampleSysCpu, 4000);
// 只要有一个面板页开着（哪怕被游戏挡在后台），后台轮询就继续跑；页面关掉后最多 3 分钟自动静默。
// 页面每 30 秒发一次心跳，关页面时立刻上报 —— 浏览器会把后台标签页的定时器拖到一分钟一次，
// 所以窗口给到 3 分钟，否则你边玩游戏边瞄面板时会看到数据是死的。
// 注意：这两个声明必须在 sampleMetrics() 第一次调用之前 —— 非 Windows 分支是同步跑完再排下一次的，
// 声明晚于首次调用会在 panelWatched() 处撞上 const 的暂时性死区（ReferenceError 被外层 catch 吞掉，
// 首轮指标直接丢失、30 秒后才补采）。
let LASTVISIT = 0;
const panelWatched = () => Date.now() - LASTVISIT < 180000;
sampleMetrics();
setInterval(() => {
  if (!panelWatched()) return;
  refreshRegistered(); refreshOnlineCount(); autoPruneSnapshots();
}, 60000);
async function refreshOnlineCount() {
  try {
    const raw = await rcon.cmd('list');
    const m = String(raw).match(/(\d+)\s*(?:\/|of a max of)\s*(\d+)/i);
    onlineCount = m ? +m[1] : 0;
    onlineAt = Date.now();          // 只有这个时间戳新鲜时，总览页才敢把数字当"在线人数"显示
  } catch (e) { onlineCount = 0; }
}
setTimeout(() => { refreshRegistered(); refreshOnlineCount(); autoPruneSnapshots(); }, 6000);
sampleSysCpu();                     // 先取一次基准，下一轮才有差值（sampleMetrics 自己会排第一轮）

// ============================ 定时任务 ============================
// 存在的理由：这是个长期开着的公网服，"每天凌晨存盘+备份+重启一次"和"要重启前先广播倒计时"
// 是真正会用的操作，但面板原来只有手动按钮。任务表落在 panel/jobs.json，重启面板不丢。
const JOBS_F = path.join(__dirname, 'jobs.json');
let JOBS = [];
let jobSeq = 1;
function loadJobs() {
  const arr = json(JOBS_F, []);
  JOBS = Array.isArray(arr) ? arr.filter(j => j && typeof j.id === 'string' && Array.isArray(j.cmds)) : [];
  jobSeq = JOBS.reduce((m, j) => Math.max(m, +String(j.id).slice(1) || 0), 0) + 1;
  // 面板可能关了好几天：错过的点一律顺延，绝不补跑。
  // 否则"每天 04:30 重启服务器"这种任务会在你下午打开面板的那一刻直接把服踢掉。
  const now = Date.now();
  for (const j of JOBS) {
    if (!j.enabled) continue;
    if (j.kind === 'once') {
      // NaN/0 的 nextRun 既不会过期也不会触发（jobTick 会跳过），会以"启用中"挂在列表里永远不跑；直接停用并写明原因
      if (!Number.isFinite(j.nextRun) || j.nextRun <= 0) { j.enabled = false; j.lastError = '一次性任务缺少有效的执行时间，已停用'; }
      else if (j.nextRun < now - 60000) { j.enabled = false; j.lastError = '一次性任务在面板关闭期间过期，已停用（没有补跑）'; }
      continue;
    }
    if (j.nextRun < now - 90000 || !Number.isFinite(j.nextRun)) { j.nextRun = computeNext(j, now); j.missed = (j.missed || 0) + 1; }
  }
  saveJobs();
}
function saveJobs() { return writeJsonSafe(JOBS_F, JOBS); }
// jobs.json 写不进去时把内存恢复成盘上的旧内容：否则界面回 500，但任务表已经变了，
// 下一次操作/重启又跳回旧值，用户完全看不懂现在到底算哪份。
function reloadJobsFromDisk() {
  if (jsonIsBad(JOBS_F)) return false;
  const arr = json(JOBS_F, []);
  JOBS = Array.isArray(arr) ? arr.filter(j => j && typeof j.id === 'string' && Array.isArray(j.cmds)) : [];
  jobSeq = JOBS.reduce((m, j) => Math.max(m, +String(j.id).slice(1) || 0), 0) + 1;
  return true;
}
function hhmm(s) { const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(s || '').trim()); return m ? { h: +m[1], mi: +m[2] } : null; }
function computeNext(j, from) {
  const now = from || Date.now();
  if (j.kind === 'interval') return now + Math.max(1, +j.everyMin || 60) * 60000;
  if (j.kind === 'once') return +j.nextRun || Infinity;   // 已执行完的 once 不许在启用时被 now 兜成"立刻再跑"
  const t = hhmm(j.at) || { h: 4, mi: 30 };
  const d = new Date(now); d.setHours(t.h, t.mi, 0, 0);
  if (j.kind === 'weekly') {
    // weekday 用 ISO 口径：1=周一 … 7=周日。今天正好是那一天、但时间已过，就顺延 7 天。
    const wd = Math.min(7, Math.max(1, Math.round(+j.weekday) || 1));
    const cur = d.getDay() || 7;
    let delta = (wd - cur + 7) % 7;
    if (delta === 0 && d.getTime() <= now) delta = 7;
    d.setDate(d.getDate() + delta);
    return d.getTime();
  }
  let n = d.getTime();
  if (n <= now) { d.setDate(d.getDate() + 1); n = d.getTime(); }   // 按日期加，跨夏令时不会漂一小时
  return n;
}
function cleanCmds(list) {
  // 只接受字符串数组。以前非数组会被静默当成空表：`cmds:"say hi"` 照样 200，
  // 建出一条永远不执行的"空任务"，而调用方以为保存成功。元素也必须是字符串，
  // 否则 null/对象会被 String() 成 "null"/"[object Object]" 当成真指令发出去。
  if (list !== undefined && list !== null && !Array.isArray(list)) {
    const e = new Error('cmds 要是一个字符串数组（收到 ' + (typeof list) + '）'); e.badRequest = true; throw e;
  }
  if (Array.isArray(list) && list.some(x => typeof x !== 'string')) {
    const e = new Error('cmds 里每一项都必须是字符串'); e.badRequest = true; throw e;
  }
  const out = (Array.isArray(list) ? list : []).map(s => String(s).replace(/[\r\n\0]/g, ' ').trim()).filter(Boolean);
  if (out.length > 12) { const e = new Error('一个任务最多 12 条指令'); e.badRequest = true; throw e; }
  for (const c of out) if (c.length > 900) { const e = new Error('指令过长（>900 字符）'); e.badRequest = true; throw e; }
  return out;
}
// 「登录密码管理」和「假人」两页依赖具体模组/数据包，面板不能假装任何服务器都有。
// 检测依据都是盘上实打实的东西（模组 jar 名 / world/bot.rg.json / datapacks 目录），检测不到就照实说没检测到 ——
// 与其给一个空白页让用户以为面板坏了，不如告诉他这一页需要装什么。
function capabilityInfo() {
  const out = { login: 'none', loginHow: '', loginKind: 'none', authConflict: false, bots: 'none', botsHow: '' };
  let jars = [];
  try { jars = fs.readdirSync(path.join(SERVER_DIR, 'mods')); } catch (e) {}
  const low = jars.map(j => j.toLowerCase());
  const dollJar = low.find(j => /siliconedolls|cobalt.*doll|dolls|player-?doll/.test(j)) || '';
  const hyperJar = low.find(j => /hyper[-_]?login/.test(j)) || '';
  const legacyJar = low.find(j => /login[-_]?pack/.test(j)) || low.find(j => /login|auth/.test(j) && !/hyper[-_]?login/.test(j)) || '';
  let dp = [];
  const dpHit = findInWorlds('datapacks');
  try { dp = dpHit ? fs.readdirSync(dpHit.path).map(f => f.toLowerCase()) : []; } catch (e) {}
  const hyperDp = dp.find(f => /hyper[-_]?login/.test(f)) || '';
  const legacyDp = dp.find(f => /login/.test(f) && !/hyper[-_]?login/.test(f)) || '';
  const rgHit = findInWorlds('bot.rg.json');
  let rg = !!rgHit;
  const wdName = rgHit ? worldLabel(rgHit.world) : worldLabel(worldDir());
  if (rg || dollJar) { out.bots = 'found'; out.botsHow = [rg && wdName + '/bot.rg.json 在', dollJar && '模组 ' + dollJar].filter(Boolean).join(' · '); }
  else out.botsHow = 'mods 里没有假人模组 jar，' + wdName + '/ 下也没有 bot.rg.json —— 这一页需要带 /player 指令的假人模组（本机用的是 SiliconeDolls）';
  if (hyperJar || hyperDp) {
    out.login = 'found'; out.loginKind = 'hyper';
    out.loginHow = [hyperJar && '模组 ' + hyperJar, hyperDp && '数据包 ' + hyperDp].filter(Boolean).join(' · ')
      + '（大写字母 + 数字 + 下划线，游戏内屏幕键盘登录）';
    if (legacyJar || legacyDp) {
      out.authConflict = true;
      out.loginHow += '；⚠ 还同时检测到旧 login_pack（' + [legacyJar, legacyDp].filter(Boolean).join('、') + '），两套登录一起装会互相打架';
    }
  } else if (legacyJar || legacyDp) {
    out.login = 'found'; out.loginKind = 'login_pack';
    out.loginHow = [legacyJar && '模组 ' + legacyJar, legacyDp && '数据包 ' + legacyDp].filter(Boolean).join(' · ');
  } else {
    out.loginHow = 'mods 与 world/datapacks 里都没有带 login 字样的东西 —— 这一页走的是计分板 objectives「login」+ /trigger login，别的登录模组面板不会替你猜接口';
  }
  return out;
}
let CAPS = { at: 0, val: null };
function capabilityCached() { if (!CAPS.val || Date.now() - CAPS.at > 60000) CAPS = { at: Date.now(), val: capabilityInfo() }; return CAPS.val; }
function authBackendInfo() {
  if (!SERVER_DIR) return { kind: 'none', how: '', conflict: false };
  const c = capabilityCached();
  return { kind: c.loginKind || 'none', how: c.loginHow || '', conflict: !!c.authConflict };
}

// ---- Hyper Login（xhl）接入：真正的非纯数字游戏内密码 ----
// 旧的 login_pack 用计分板整数，/trigger 只收整数，所以密码只能是 4-10 位数字；
// Hyper Login 用服务端 dialog 屏幕键盘把大写字母/数字/下划线拼进命令存储 xhl 的字符串里。
// 面板直接操作 world/data/minecraft/command_storage.dat 对应的 xhl 存储：键是玩家 UUID 的 4 个有符号 int 直接拼起来。
function uuidInts(uuid) {
  const h = String(uuid || '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(h)) return null;
  return [0, 8, 16, 24].map(o => parseInt(h.slice(o, o + 8), 16) | 0);
}
function hyperKeyForName(name) {
  const uuid = offlineUUID(String(name || ''));
  const ints = uuidInts(uuid);
  return { uuid, ints, key: ints ? ints.join('') : '' };
}
function hyperKeyForUuid(uuid) {
  const ints = uuidInts(uuid);
  return { ints, key: ints ? ints.join('') : '' };
}
function hyperPwError(pw) {
  const s = String(pw == null ? '' : pw);
  if (!s) return '请输入密码';
  if (/[a-z]/.test(s)) return '游戏内登录键盘没有小写字母，请用大写字母 A-Z、数字 0-9 和下划线 _';
  if (/[^A-Z0-9_]/.test(s)) return '只能用大写字母 A-Z、数字 0-9 和下划线 _（游戏内屏幕键盘只有这些键）';
  if (s.length < 4 || s.length > 24) return '密码长度要 4-24 位（Hyper Login 屏幕键盘支持大写字母/数字/下划线，不再限制纯数字）';
  return '';
}
function genHyperPw() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 100; tries++) {
    let s = '';
    for (let i = 0; i < 10; i++) s += alphabet[crypto.randomInt(0, alphabet.length)];
    if (/[A-Z]/.test(s) && /[0-9]/.test(s)) return s;
  }
  return 'XHL' + crypto.randomBytes(5).toString('hex').toUpperCase().slice(0, 7);
}
function hyperPwCmd(name, pw) {
  const k = hyperKeyForName(name);
  if (!k.key) throw new Error('算不出玩家 UUID');
  return 'data modify storage xhl line_' + k.key + ' set value {uuid0:' + k.ints[0] + ',uuid1:' + k.ints[1]
    + ',uuid2:' + k.ints[2] + ',uuid3:' + k.ints[3] + ',psw_saved:"' + pw + '"}';
}
function parseHyperPwOut(raw) {
  const s = String(raw == null ? '' : raw);
  // 先认清成功回文：密码本身可能正好是 UNKNOWN / COULD_NOT 之类的合法大写串，不能被错误词正则误伤
  const m = s.match(/has the following contents:\s*"((?:[^"\\]|\\.)*)"/);
  if (m) {
    const pw = m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"');
    return { exists: pw.length > 0, pw };
  }
  if (/Found no elements|No such|No data|does not exist|Unknown|not found|could not/i.test(s)) return { exists: false, pw: '' };
  const m2 = s.match(/^\s*"((?:[^"\\]|\\.)*)"\s*$/);
  if (m2) {
    const pw = m2[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"');
    return { exists: pw.length > 0, pw };
  }
  return { exists: false, pw: '' };
}
function hyperReadPassword(name) {
  if (!rconConfigured()) throw new Error('这个面板指向的服务端没开 RCON：server.properties 里要 enable-rcon=true 且 rcon.password 非空，改完重启服务端');
  const k = hyperKeyForName(name);
  return rcon.cmd('data get storage xhl line_' + k.key + '.psw_saved').then(raw => {
    const r = parseHyperPwOut(raw);
    return { exists: r.exists, pw: r.pw, raw: String(raw || ''), key: k.key };
  });
}
function hyperStorageFiles() {
  const wd = worldDir();
  if (!wd) return [];
  return [path.join(wd, 'data', 'minecraft', 'command_storage.dat'), path.join(wd, 'data', 'xhl', 'command_storage.dat')];
}
function hyperKnownNames() {
  const map = new Map();
  const add = (name, uuid) => {
    const n = String(name || '').trim();
    if (!n) return;
    const k1 = uuid ? hyperKeyForUuid(uuid).key : '';
    const k2 = hyperKeyForName(n).key;
    if (k1) map.set(k1, n);
    if (k2) map.set(k2, n);
  };
  try { for (const o of json(path.join(SERVER_DIR, 'ops.json'), [])) if (o && o.name) add(o.name, o.uuid); } catch (e) {}
  try { for (const u of json(path.join(SERVER_DIR, 'usercache.json'), [])) if (u && u.name) add(u.name, u.uuid); } catch (e) {}
  try { for (const w of json(path.join(SERVER_DIR, 'whitelist.json'), [])) if (w && w.name) add(w.name, w.uuid); } catch (e) {}
  return map;
}
function hyperPasswordHolders() {
  const keyToName = hyperKnownNames();
  const found = new Map();
  for (const f of hyperStorageFiles()) {
    let nbt;
    try { nbt = readNBT(f); } catch (e) { continue; }
    const xhl = nbt && nbt.root && nbt.root.data && nbt.root.data.contents && nbt.root.data.contents.xhl;
    if (!xhl || typeof xhl !== 'object') continue;
    for (const k of Object.keys(xhl)) {
      if (!/^line_/.test(k)) continue;
      const e = xhl[k];
      if (!e || typeof e !== 'object') continue;
      if (typeof e.psw_saved !== 'string' || !e.psw_saved) continue;
      const key = k.slice(5);
      found.set(key, { key, pw: e.psw_saved, name: keyToName.get(key) || '' });
    }
  }
  return [...found.values()]
    .map(x => ({ name: x.name || ('未知玩家(' + x.key.slice(0, 12) + '…)'), known: !!x.name, key: x.key, pw: x.pw }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'));
}
function hyperResetCommands(name) {
  const k = hyperKeyForName(name);
  return [
    'data remove storage xhl line_' + k.key,
    'tag ' + name + ' remove xhl_signed_in',
    'tag ' + name + ' remove xhl_logged_in',
    'tag ' + name + ' remove xhl_logging',
    'tag ' + name + ' remove xhl_signing',
    'tag ' + name + ' remove xhl_suspended',
    'tag ' + name + ' remove xhl_in_suspended',
    'scoreboard players reset ' + name + ' xhl_fails',
    'dialog clear ' + name,
    'team leave ' + name
  ];
}
// Hyper Login 解除输错锁定/卡在登录界面：清掉弹窗与登录中的瞬时标签，保留已注册密码和 xhl_signed_in（已注册标记）。
// 不添加 xhl_logged_in —— 普通玩家仍需自己输密码；假人走下面的 loginBypassCmds。
function hyperUnlockCmds(name) {
  return [
    'tag ' + name + ' remove xhl_logging',
    'tag ' + name + ' remove xhl_signing',
    'tag ' + name + ' remove xhl_suspended',
    'tag ' + name + ' remove xhl_in_suspended',
    'scoreboard players reset ' + name + ' xhl_fails',
    'dialog clear ' + name,
    'team leave ' + name
  ];
}
// 假人/受管账号不需要走游戏内登录：旧 login_pack 移除 login_unverified，Hyper Login 先写入已完成登录的两个标签，
// 再清掉登录中/锁定标签、关闭弹窗并退出登录冻结队伍（标签顺序不能反：tick 会趁中间状态重新弹登录键盘）。
function loginBypassCmds(name) {
  if (authBackendInfo().kind === 'hyper') return [
    'tag ' + name + ' add xhl_signed_in',
    'tag ' + name + ' add xhl_logged_in'
  ].concat(hyperUnlockCmds(name));
  return ['tag ' + name + ' remove login_unverified'];
}

// ---- 拉起外部程序（跨平台，而且绝不让面板陪着一起死）----
// 这一处以前是 cp.exec('... cmd.exe ...') 且不带回调：cmd.exe 在 Linux/macOS 上不存在，
// 而子进程的 ENOENT 是**异步 'error' 事件**，try/catch 拦不住它，没有 error 监听就直接把整个面板崩掉 ——
// 表现成"服主点一下启动服务器，或者看门狗到点自动拉起，面板自己先没了"。
function firstExisting(list) {
  for (const p of list) { try { if (p && fs.existsSync(p)) return p; } catch (e) {} }
  return '';
}
function javaBin() {
  const j = process.platform === 'win32' ? 'java.exe' : 'java';
  return firstExisting([
    process.env.MC_PANEL_JAVA,
    path.join(SERVER_DIR, 'jre', 'bin', j),
    path.join(ROOT, 'tools', 'jre', 'bin', j),
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', j) : '',
  ]) || j;
}
// ---------- Java 运行时适配（3.16「Java 运行时不兼容兜底」）----------
// 面板拉起服务端用的是 javaBin()，但从来没检查过这个 java 版本能不能跑得动服务端——
// 默认 java 是 8、服务端却要 21 时，启动会丢一串 java.lang.UnsupportedClassVersionError，服主一脸懵。
// 这一层把"需要的 Java"和"javaBin() 实际的版本"对上，给引导和启动兜底。
// parseJavaVersion 只吃字符串（自检喂假输出即可）；detectJava 的 execFile 可注入，不 stub 真实 java。
function parseJavaVersion(s) {
  // 原来按"最多三段"写死的正则遇上四段版本号（本机实测 `openjdk version "25.0.4.1" 2026-08-18 LTS`）
  // 直接匹配失败 → version=null → 页面把"Java 25 完全够用"报成「不兼容 · 服务端要 Java 21」。
  // 所以改成：取出引号里那串，按 . _ + - 拆开，取第一段数字当大版本（1.x 系列才看第二段）。
  const m = String(s || '').match(/version "([^"]+)"/);
  if (!m) return null;
  const parts = m[1].split(/[._+\-]+/).filter(x => /^\d+$/.test(x)).map(Number);
  if (!parts.length) return null;
  let major = parts[0];
  if (major === 1 && parts.length > 1) major = parts[1]; // "1.8.0_421" → 8
  return Number.isFinite(major) ? major : null;
}
// 当前 Minecraft 版本最低需要的 Java 大版本（按 Mojang 运行时节点）：
// 26.x → 25；1.20.5–1.21.x → 21；1.18–1.20.4 → 17；1.17.x → 16；≤1.16.5 → 8。
// 认不出版本返回 null，由调用方决定是否退回按服务端类型估算。
function javaForMcVersion(mc) {
  const m = String(mc || '').match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2] || 0), c = Number(m[3] || 0);
  if (a >= 26) return 25;
  if (a === 1) {
    if (b > 20 || (b === 20 && c >= 5)) return 21;
    if (b >= 18) return 17;
    if (b === 17) return 16;
    if (b > 0) return 8;
  }
  return null;
}
// 不同服务端对 Java 大版本的要求：已知 Minecraft 版本时优先按版本算（兼容 1.12/1.16/1.20 等同类型旧服），
// 没给版本时退回按服务端类型给默认值；代理端/基岩端的 Java 由自身运行时而定，不套 MC 版本表。
function recommendedJavaFor(kind, mc) {
  const byKind = ({
    neoforge: 21, forge: 21, fabric: 21, quilt: 21,
    paper: 21, purpur: 21, leaves: 21, leaf: 21, gale: 21, plazma: 21,
    canvas: 21, mohist: 21, arclight: 21, magmabukkit: 17, folia: 21, pufferfish: 21,
    catserver: 8, banner: 21, crucible: 8, nukkit: 17, pocketmine: null,
    spigot: 17, craftbukkit: 17, bukkit: 17,
    velocity: 21, waterfall: 17, bungeecord: 17, bungee: 17
  })[kind] || null;
  if (!kind || kind === 'unknown') return null;
  if (['velocity', 'bungee', 'bungeecord', 'waterfall', 'pocketmine', 'nukkit'].includes(kind)) return byKind;
  const byMc = javaForMcVersion(mc);
  return byMc != null ? byMc : byKind;
}
function detectJava(execFile, bin) {
  const ex = execFile || cp.execFile;
  const cmd = bin || (process.platform === 'win32' ? 'java.exe' : 'java');
  return new Promise(resolve => {
    let done = false; const finish = v => { if (!done) { done = true; resolve(v); } };
    try {
      ex(cmd, ['-version'], { timeout: 6000 }, (err, stdout, stderr) => {
        const out = (stdout || '') + '\n' + (stderr || '');
        if (err) return finish({ available: false, version: null, raw: out.trim().split('\n')[0] || '', via: cmd });
        finish({ available: true, version: parseJavaVersion(out), raw: out.trim().split('\n')[0] || '', via: cmd });
      });
    } catch (e) { finish({ available: false, version: null, raw: '', via: cmd }); }
  });
}
// 顺手扫一下本机其它 java 装在哪（给"默认 java 不对、但别处有对的"时的引导用），全守卫、不抛。
function scanJavaPaths() {
  const j = process.platform === 'win32' ? 'java.exe' : 'java';
  const bases = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LocalAppData].filter(Boolean).map(d => path.join(d, 'Java'))
    : ['/usr/lib/jvm', '/opt', '/Library/Java/JavaVirtualMachines'];
  const out = [];
  for (const base of bases) {
    try { for (const e of fs.readdirSync(base)) { const p = path.join(base, e, 'bin', j); if (fs.existsSync(p)) out.push(p); } } catch (e) {}
  }
  return out;
}
// /api/java 以前每次请求都 spawn 一个 `java -version`（JVM 冷启动实测 60-90ms）再扫一遍 Program Files，
// 而"java 装在哪、是什么版本"几周才变一次 —— 它是「进程/穿透」页每次进来都要打的接口，白等。
// 按"用的哪个 bin"缓存 5 分钟：bin 变了（改了 MC_PANEL_JAVA、或事后装了 server\jre）自然失效；
// 想立刻重测带 ?fresh=1（自检与将来的"重新检测"按钮走这条）。
let JAVA_CACHE = { at: 0, bin: '', java: null, suggestions: null };
const JAVA_TTL_MS = 5 * 60 * 1000;
async function javaStatus(bin, force) {
  const now = Date.now();
  if (!force && JAVA_CACHE.java && JAVA_CACHE.bin === String(bin || '') && now - JAVA_CACHE.at < JAVA_TTL_MS)
    return { java: JAVA_CACHE.java, suggestions: JAVA_CACHE.suggestions, cached: true, ageMs: now - JAVA_CACHE.at };
  const java = await detectJava(null, bin);
  const suggestions = scanJavaPaths();
  JAVA_CACHE = { at: now, bin: String(bin || ''), java, suggestions };
  return { java, suggestions, cached: false, ageMs: 0 };
}
// 启动前顺手验 java 版本够不够（3.16「Java 运行时不兼容兜底」的落地点）：不够就返回一条清楚告警，
// 让服主在崩溃前看见根因，而不是事后对着 UnsupportedClassVersionError 发懵。软告警——绝不拦启动（怕误判反而误伤正常装法）。
// detect 可注入（自检喂假 java），默认用真实 detectJava(javaBin())。
async function preflightJavaWarn(detect, mcOverride) {
  let mc = mcOverride;
  if (mc === undefined) {
    try { mc = (typeof serverRuntime === 'function') ? serverRuntime().mc : ''; } catch (e) { mc = ''; }
  }
  const req = recommendedJavaFor(KIND.kind, mc);
  if (!req) return null; // 认不出服务端类型就不啰嗦
  const probe = detect || ((ex, bin) => detectJava(ex, bin));
  const j = await probe(null, javaBin());
  if (!j.available || j.version == null) return null; // 检测不到也不拦
  if (j.version >= req) return null;
  return '【Java 版本太低】当前 javaBin() 是 Java ' + j.version + '，但 ' + (KIND.label || KIND.kind) +
    (mc ? '（Minecraft ' + mc + '）' : '') + ' 服务端需要 Java ' + req + '；强开会报 java.lang.UnsupportedClassVersionError。' +
    '请设 MC_PANEL_JAVA 指到对的 java，或在 startCommand 里写绝对路径。';
}
// 各家加载器的启动 jar 名字都不一样，按"最像启动器"的顺序挑；全都没认出来就如实说没认出来，
// 绝不瞎猜一个跑起来 —— 那会让服主以为服务器起来了。
function serverJarCandidate() {
  let list = [];
  try { list = fs.readdirSync(SERVER_DIR).filter(f => /\.jar$/i.test(f)); } catch (e) { return ''; }
  const order = [/^(server|world)\.jar$/i, /fabric-server-launch/i, /quilt-server-launch/i,
    /neoforge.*universal/i, /forge.*universal/i, /neoforge.*server/i, /forge.*server/i,
    /^(?:paper|purpur|pufferfish|folia|leaf|leaves|gale|spigot|craftbukkit|bukkit)[-_\w.]*\.jar$/i,
    /^(?:mohist|arclight|magma|plazma|catserver|banner|crucible|canvas)[-_\w.]*\.jar$/i,
    /^(?:velocity|bungeecord|waterfall)[-_\w.]*\.jar$/i,
    /^(?:nukkit|powernukkitx)[-_\w.]*\.jar$/i];
  for (const re of order) { const hit = list.find(f => re.test(f)); if (hit) return hit; }
  return '';
}
function serverStartPlan() {
  const custom = String(CFG.startCommand || '').trim();
  if (custom) {
    return process.platform === 'win32'
      ? { cmd: 'cmd.exe', args: ['/d', '/c', custom], cwd: SERVER_DIR || ROOT, label: '配置里的 startCommand' }
      : { cmd: '/bin/sh', args: ['-c', custom], cwd: SERVER_DIR || ROOT, label: '配置里的 startCommand' };
  }
  if (process.platform === 'win32') {
    const bat = firstExisting([path.join(ROOT, '一键启动服务器.bat'), path.join(SERVER_DIR, 'start.bat')]);
    if (bat) return { cmd: 'cmd.exe', args: ['/d', '/c', 'start', 'MC Server', bat], cwd: ROOT, label: path.basename(bat) };
  } else {
    const sh = firstExisting([path.join(SERVER_DIR, 'start.sh'), path.join(ROOT, 'start.sh')]);
    if (sh) return { cmd: '/bin/sh', args: [sh], cwd: SERVER_DIR || ROOT, label: path.basename(sh) };
    const sh2 = firstExisting([path.join(SERVER_DIR, 'run.sh')]);
    if (sh2) return { cmd: '/bin/sh', args: [sh2], cwd: SERVER_DIR || ROOT, label: 'run.sh' };
  }
  const jar = serverJarCandidate();
  if (jar) return { cmd: javaBin(), args: ['-Xmx' + (CFG.javaXmx || '4G'), '-jar', jar, 'nogui'],
    cwd: SERVER_DIR, label: jar };
  return null;
}
function launchPlanInfo() {
  const p = serverStartPlan();
  if (!p) return null;
  const q = x => /[\s"]/.test(String(x)) ? '"' + String(x).replace(/"/g, '\\"') + '"' : String(x);
  const disp = [p.cmd].concat(p.args || []).map(q).join(' ');
  return { label: p.label || '', cmd: p.cmd, args: p.args || [], cwd: p.cwd || '',
    display: disp.length > 400 ? disp.slice(0, 397) + '…' : disp };
}
function launchDetached(cmd, args, cwd) {
  return new Promise(resolve => {
    let c = null;
    try { c = cp.spawn(cmd, args, { cwd: cwd || undefined, detached: true, stdio: 'ignore', windowsHide: true }); }
    catch (e) { resolve({ ok: false, why: e.message || String(e) }); return; }
    c.once('error', e => resolve({ ok: false, why: e.message || String(e) }));
    c.once('spawn', () => { try { c.unref(); } catch (e) {} resolve({ ok: true }); });
  });
}
async function startServer(reason) {
  const plan = serverStartPlan();
  if (!plan) {
    const why = '认不出该怎么启动这台服务端（没找到启动脚本，也没找到启动 jar）。' +
      '在 panel.config.json 里写 startCommand，或设环境变量 MC_PANEL_START 即可。';
    audit('err', (reason ? '拉起服务器失败（' + reason + '）：' : '拉起服务器失败：') + why);
    return { ok: false, why };
  }
  // 启动前 Java 版本软校验（3.16「Java 运行时不兼容兜底」落地点）：仅默认 jar 计划（cmd 即 javaBin()）跑，
  // 因为 .bat/.sh/自定义 startCommand 用的是脚本里的 java，面板猜不准；告警写进审计日志但不拦。
  if (plan.cmd === javaBin()) {
    const warn = await preflightJavaWarn();
    if (warn) audit('warn', (reason ? '拉起服务器前（' + reason + '）：' : '拉起服务器前：') + warn);
  }
  const r = await launchDetached(plan.cmd, plan.args, plan.cwd);
  if (!r.ok) audit('err', (reason ? '拉起服务器失败（' + reason + '）：' : '拉起服务器失败：') + r.why);
  else audit('panel', '已拉起服务器' + (reason ? '（' + reason + '）' : '') + '：' + plan.label);
  return r.ok ? { ok: true, via: plan.label } : { ok: false, why: r.why };
}
// 关服再拉起：和「进程/穿透」页的重启走同一套，别在两处各写一遍。
// 旧实现：rcon.cmd('stop').catch(()=>{}) + 固定 15 秒后 startServer —— RCON 没通时
// 第一个 JVM 根本没收到 stop，15 秒后照样拉起第二个，两个进程抢同一个世界。
// 现在 stop 失败就不排重启；stop 发出后要等 java 真退出（最多 90 秒）才拉起。
let RESTARTING = false;
async function restartServer(reason) {
  if (RESTARTING) return { ok: false, busy: true, why: '已经有一轮重启在进行中，等它结束再点。' };
  RESTARTING = true;
  try {
    let running = !!javaProc();
    if (running) {
      try { await rcon.cmd('stop'); }
      catch (e) {
        RESTARTING = false;
        const why = 'RCON 没连上，stop 没发出去：' + (e.message || e);
        audit('err', '[重启] ' + why + ' —— 没有拉起第二个实例');
        return { ok: false, why };
      }
    } else {
      // javaProc 在 Linux 上依赖 metrics 缓存，面板刚启动那一小会儿可能是 null。
      // 再向 RCON 问一次：能停说明它其实在跑（避免把正在跑的服当成没跑，再拉起第二个）。
      try { await rcon.cmd('stop'); running = true; } catch (e) { /* RCON 也没通：按没在跑处理 */ }
    }
    audit('panel', '[重启] ' + (running ? '已发送 stop，等进程退出后拉起' : '进程本来就不在，直接拉起') + (reason ? '（' + reason + '）' : ''));
    if (!running) {
      // 本来就没跑：拉起是同步知道结果的，别让"认不出启动命令"也回成功。
      const r = await startServer(reason || '定时任务');
      RESTARTING = false;
      return r.ok ? { ok: true, started: true, note: '已启动（走 ' + r.via + '）' } : { ok: false, why: r.why };
    }
    let doneResolve = null;
    const done = new Promise(res => { doneResolve = res; });
    (async () => {
      let fin = { ok: false, why: '重启流程没有给出结果' };
      try {
        // 等"java 没了 + 游戏端口关了"再拉起。只看 javaProc 不够：进程枚举/缓存可能还停在
        // 旧值上，提前 start 就是两个 JVM 抢同一个世界。
        const gp0 = +(readProps()['server-port'] || 25565);
        const gp = Number.isInteger(gp0) && gp0 > 0 && gp0 < 65536 ? gp0 : 0;
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          const alive = javaProc();
          const port = gp ? await portOpen(gp) : false;
          if (!alive && !port) break;
          await new Promise(r => setTimeout(r, 1000));
        }
        const still = javaProc() || (gp ? await portOpen(gp) : false);
        if (still) {
          fin = { ok: false, why: 'stop 已发但 90 秒内 java/端口还没退，为避免双开没有拉起' };
          audit('err', '[重启] ' + fin.why);
          return;
        }
        const r = await startServer(reason || '定时任务');
        fin = r.ok ? { ok: true, via: r.via } : { ok: false, why: r.why };
        if (!r.ok) audit('err', '[重启] 拉起失败：' + r.why);
      } catch (e) {
        fin = { ok: false, why: '拉起异常：' + (e.message || e) };
        audit('err', '[重启] ' + fin.why);
      } finally {
        RESTARTING = false;
        if (typeof doneResolve === 'function') doneResolve(fin);
      }
    })();
    return { ok: true, started: !running, note: running ? '已发送 stop，退出后自动拉起' : '进程不在，正在拉起', done };
  } catch (e) {
    RESTARTING = false;
    return { ok: false, why: e.message || String(e) };
  }
}
// 定时任务用的旧日志清理：和 /api/cleanup 同一筛选口径（latest.log / debug.log 不动，只留最近 logKeep 个旧日志），
// 但只在用户显式创建「清理旧日志」任务时执行，不需要再点一次确认。返回错误不抛，让 runJob 里记到 lastError。
function cleanOldLogsNow() {
  const out = { removed: 0, files: [], failed: '', error: '' };
  try {
    const d = path.join(SERVER_DIR, 'logs');
    const list = [];
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = e.name, low = f.toLowerCase();
      if (low === 'latest.log' || low === 'debug.log' || !/(?:\.log|\.gz)$/i.test(f)) continue;
      try {
        const st = fs.lstatSync(path.join(d, f));
        if (!st.isFile()) continue;
        list.push({ f, t: st.mtimeMs, bytes: st.size });
      } catch (e2) {}
    }
    list.sort((a, b) => b.t - a.t);
    for (const x of list.slice(logKeepN())) {
      try { fs.unlinkSync(path.join(d, x.f)); out.files.push(x.f); }
      catch (e2) { out.failed += x.f + '：' + e2.message + ' '; }
    }
    out.removed = out.files.length;
    if (out.removed) audit('panel', '[定时任务] 清理旧日志 ' + out.removed + ' 个（' + out.files.slice(0, 6).join('、') + (out.removed > 6 ? '…' : '') + '）');
    memoClear('lag');
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) out.error = String((e && e.message) || e).slice(0, 180);
  }
  return out;
}
let jobsBusy = false;
async function runJob(j) {
  j.lastRun = Date.now();
  const startedAt = j.lastRun;
  let err = '';
  // jobs.json 可能被手改过/旧版本写过：坏掉的 cmds 不能让 cleanCmds 把整轮调度抛停（jobTick 以前还没用 finally
  // 释放 jobsBusy，抛一次后所有定时任务就永久卡死），这里降级成这条任务报错，调度继续。
  let cmds = [];
  try { cmds = cleanCmds(j.cmds || []); } catch (e) { err = '任务指令不合法：' + (e.message || String(e)); }
  if (cmds.length) {
    try { await rcon.run(cmds); } catch (e) { err = (err ? err + ' / ' : '') + (e.message || String(e)); }
  }
  if (j.act === 'restart') {
    if (cmds.length) await new Promise(r => setTimeout(r, 1500));
    const rr = await restartServer(j.name);
    if (!rr.ok) err += ' / 重启没开始：' + (rr.why || '');
    else if (rr.done) {
      const fin = await rr.done;
      if (!fin.ok) err += ' / 重启失败：' + (fin.why || '');
    }
  }
  else if (j.act === 'backup') {
    // 以前这里只走 RCON 的 `backup local`（FastBack 快照）—— 可「恢复演练」验的是**面板自己的
    // 多世界整包 tar.gz**，那个包只有网页按钮能打。定时任务定出来的"备份"演练根本验不到，
    // 等于半夜自动做的备份从没进过"能恢复"的循环。现在整包优先（关服也能打），RCON 快照可选跟进。
    try {
      const r = await backupZipNow();
      if (typeof r === 'string' && /BACKUP_FAILED/.test(r)) err += ' / 整包备份失败：' + r.slice(0, 100);
    } catch (e) { err += ' / 整包备份异常：' + (e.message || e); }
    // FastBack 快照只是跟进项：关服时 RCON 不可达是**正常状态**（整包备份本来就是为了关服也能打），
    // 不能把它算进任务失败 —— 否则半夜关服维护，通知群里全是假警报。
    try { await rcon.cmd('backup local'); }
    catch (e) { try { audit('panel', '[定时任务] ' + j.name + ' FastBack 快照跳过（服务端没在跑）：' + (e.message || e).slice(0, 80)); } catch (e2) {} }
  }
  else if (j.act === 'drill') {
    // 备份演练：拿 backups\ 里最新的 tar.gz 真解包验一遍（不碰 server\world），结果进「安全」页
    try {
      const zips = cachedZipBackups();
      if (!zips.length) err += ' / 演练跳过：backups\\ 里没有 tar.gz 可验';
      else {
        const dr = await drillRestore(zips[0].file);
        if (dr.error || dr.busy) err += ' / 演练失败：' + (dr.error || dr.busy);
      }
    } catch (e) { err += ' / 演练异常：' + e.message; }
  }
  else if (j.act === 'verifyall') {
    // 轮询演练：把**还没验过**的包逐个真解包（每个包一生验一次，验过记档），直到本轮时间预算用完。
    // 只验最新一个的话，老包从打包那天起就永远没被打开过 —— 磁盘坏了/被打断的包要等到真恢复那天才知道。
    // 坏包**记档后继续验下一个**：一个坏包 break 掉整轮的话，排在它后面的好包永远轮不到
    // （真跑闸门抓过：verified 一直是空的，因为排序里坏包在前）。坏包进 failed，不再反复重试轰炸通知。
    try {
      const seen = new Set((DRILL_LAST.verified || []).concat(DRILL_LAST.failed || []));
      // 缓存里可能挂着**已经被回收/删除**的包（cachedZipBackups 有 180 秒缓存）——
      // "文件不存在"不是包坏，记进 failed 会把好包冤枉成坏的，还往群里发假警报。开演前先看一眼盘。
      const zips = cachedZipBackups().map(z => z.file).filter(f => !seen.has(f))
        .filter(f => { try { return fs.existsSync(path.join(BACKUP_DIR, f)); } catch (e) { return false; } });
      if (!zips.length) { /* 都验过：安静结束，不算错 */ }
      else {
        let budget = 2;                       // 一轮最多验 2 个（演练一次 5-30 秒，别把半夜的任务拖成通宵）
        for (const f of zips) {
          if (budget-- <= 0) break;
          const dr = await drillRestore(f);
          if (dr.busy) break;                 // 有人（网页上）正跑着演练：这轮让路，下轮再来 —— busy 不是包坏，记档就是冤枉它
          if (dr.error) {
            // drillRestore 内部已经把失败包记进 DRILL_LAST.failed（并移出 verified），这里不要再重复 push。
            err += ' / 演练 ' + f + ' 失败：' + (dr.error || dr.busy);
            continue;
          }
        }
      }
    } catch (e) { err += ' / 轮询演练异常：' + e.message; }
  }
  else if (j.act === 'cleanlogs') {
    try {
      const cr = cleanOldLogsNow();
      if (cr.error) err += ' / 清理旧日志失败：' + cr.error;
      else if (cr.failed) err += ' / 清理旧日志有删不掉的：' + cr.failed.slice(0, 120);
    } catch (e) { err += ' / 清理旧日志异常：' + (e.message || e); }
  }
  else if (j.act === 'trimbackups') {
    try {
      const plan = zipTrimPlan();
      const dropped = trimOldZips();
      memoClear('zip');
      if (dropped) audit('panel', '[定时任务] ' + j.name + ' 清理超限未锁定备份 ' + dropped + ' 份（保留策略 ' + plan.keep + ' 份）');
      const left = plan.files.filter(f => { try { return fs.existsSync(path.join(BACKUP_DIR, f)); } catch (e) { return false; } });
      if (left.length) err += ' / 清理超限备份：还剩 ' + left.length + ' 份没删掉（可能被占用，下次再试）';
    } catch (e) { err += ' / 清理超限备份异常：' + (e.message || e); }
  }
  j.lastError = err;
  // 每次执行的短记录（最多 10 条）：出问题时能看出"是只有这次错，还是连着错了几轮"。
  // 只存时间/耗时/结果，不存指令原文 —— 指令已经在任务本身里，重复存只会把 jobs.json 撑大。
  try {
    const h = Array.isArray(j.history) ? j.history : [];
    h.unshift({ at: startedAt, ms: Math.max(0, Date.now() - startedAt), ok: !err, err: String(err || '').slice(0, 180) });
    j.history = h.slice(0, 10);
  } catch (e) { j.history = j.history || []; }
  audit('panel', '[定时任务] ' + j.name + ' 已执行' + (err ? '（有错：' + err.slice(0, 120) + '）' : ''));
  // 定时任务炸在半夜没人看见 —— 失败必推通知（复用巡检那条链路；没配任何渠道时 notify 是空操作）
  if (err) {
    notify({ title: '定时任务失败：' + j.name, body: String(err).replace(/^\s*\/\s*/, '').slice(0, 500) })
      .catch(() => {});
  }
  if (j.kind === 'once') { j.enabled = false; j.nextRun = 0; }
  else j.nextRun = computeNext(j, Date.now());
  saveJobs();
}
async function jobTick() {
  if (jobsBusy) return;
  jobsBusy = true;
  try {
    const now = Date.now();
    for (const j of JOBS) {
      if (!j.enabled || !Number.isFinite(j.nextRun) || !j.nextRun || j.nextRun > now) continue;
      await runJob(j);
    }
  } catch (e) { audit('err', '定时任务循环异常：' + e.message); }
  finally { jobsBusy = false; }     // 任何意外都必须释放忙锁，否则之后再也不会触发定时任务
}
// 「这条 give/clear 到底成没成」的唯一判据。26.3 把"No player was found"这类失败放在**回文**里，
// err 字段是空的 —— 只判 `!err` 就会把一次没发出去的发放显示成"已发放"（台账里就有这种行）。
// 发放响应(/api/give)和台账(/api/givens)都读这一份，别在两处各写一遍正则慢慢走样。
const GV_FAIL_RE = /no player was found|not found|unknown|incorrect|nothing cleared|no matches/i;
// 玩家操作/传送专用的失败判定：不用裸 unknown/not found，避免把玩家名里带 Unknown 的成功回文误判成失败。
const OP_FAIL_RE = /no player was found|no entity was found|unknown or incomplete command|unknown (?:item|dimension|game mode|effect|objective|scoreboard objective)|incorrect argument|nothing was cleared|no matches|does not exist|must be a player|only one entity is allowed|invalid (?:integer|position|coordinate|selector|count)|could not|can't find|failed to|no targets matched/i;
function newJob(o) {
  const t = hhmm(o.at);
  // 原来 kind 认不出来就悄悄当 daily 建：脚本发 kind:'weekly' 会在服务器里留下一个"每天 04:30"的真任务，
  // 而发请求的人以为建的是每周任务（实测：确实建出来了一条 zzweekly）。猜错就是一个会照点起来的副作用，所以不猜。
  const kind = String(o.kind == null ? '' : o.kind);
  if (!['daily', 'weekly', 'interval', 'once'].includes(kind)) {
    const e = new Error('kind 只能是 daily / weekly / interval / once（现在是「' + (kind || '空').slice(0, 16) + '」）—— '
      + '认不出来我不替你猜成别的，猜错就是一个每天照点起来的真任务'); e.badRequest = true; throw e;
  }
  if ((kind === 'daily' || kind === 'weekly') && !t) { const e = new Error((kind === 'daily' ? '每日' : '每周') + '任务要给 HH:MM 的时间，比如 04:30'); e.badRequest = true; throw e; }
  if (kind === 'weekly' && !(+o.weekday >= 1 && +o.weekday <= 7)) {
    const e = new Error('每周任务要给 weekday（1=周一 … 7=周日），现在是「' + String(o.weekday == null ? '空' : o.weekday).slice(0, 12) + '」'); e.badRequest = true; throw e;
  }
  if (kind === 'interval' && !(+o.everyMin >= 1 && +o.everyMin <= 7 * 1440)) { const e = new Error('间隔要在 1 分钟到 7 天之间'); e.badRequest = true; throw e; }
  if (kind === 'once' && !(Number.isFinite(+o.runAt) && +o.runAt > 0)) { const e = new Error('一次性任务要给 runAt（毫秒时间戳）'); e.badRequest = true; throw e; }
  // 任务名是自由文本，但它同时会进审计日志、通知标题和表格：带换行就等于往审计里伪造一条记录，
  // 带别的控制字符会把终端里的历史搅成乱码。和 kind 一样拒掉，不清洗后收下（悄悄改写用户输入是本面板明令禁止的）。
  const rawName = String(o.name == null ? '' : o.name);
  if (/[\x00-\x1f\x7f]/.test(rawName)) {
    const e = new Error('任务名里不允许有换行或控制字符（现在是「' + rawName.replace(/[\x00-\x1f\x7f]/g, c => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0')).slice(0, 40) + '」）');
    e.badRequest = true; throw e;
  }
  // 额外动作过去认不出来就悄悄落成 none：脚本发 act:'bakcup'（打错一个字母）会建出一条"看起来建成了"
  // 但永远不备份的任务 —— 和上一轮修掉的「kind 被猜成 daily」是同一个洞的另一半。不猜，直接拒。
  const rawAct = String(o.act == null ? 'none' : o.act);
  if (!['none', 'backup', 'restart', 'drill', 'verifyall', 'cleanlogs', 'trimbackups'].includes(rawAct)) {
    const e = new Error('额外动作只能是 none / backup / restart / drill / verifyall / cleanlogs / trimbackups（现在是「' + rawAct.slice(0, 24) + '」）—— '
      + '认不出来我不会把它当成 none 收下，那样等于建出一条少了动作的任务还回你 200'); e.badRequest = true; throw e;
  }
  const j = {
    id: 'j' + (jobSeq++), name: rawName.trim().slice(0, 40) || '未命名任务',
    kind, at: t ? o.at.trim() : '', everyMin: kind === 'interval' ? +o.everyMin : 0,
    weekday: kind === 'weekly' ? Math.round(+o.weekday) : 0,
    runAt: kind === 'once' ? +o.runAt || 0 : 0,
    cmds: cleanCmds(o.cmds), act: rawAct,
    // tag 是给面板自己认亲用的（"这条任务是那次临时封禁的自动解封"），不参与执行；
    // 靠任务名去匹配迟早会把人骗到 —— 名字是自由文本，改一下就对不上了。
    tag: String(o.tag == null ? '' : o.tag).replace(/[\r\n\0]/g, ' ').trim().slice(0, 60),
    enabled: o.enabled !== false, created: Date.now(), lastRun: 0, lastError: '', missed: 0
  };
  j.nextRun = kind === 'once' ? j.runAt : computeNext(j, Date.now());
  return j;
}
// 导入/导出定时任务：导出不带内部 id/tag/运行历史，导入时逐条走 newJob 同一套校验，
// 先去重、再预检、确认后才写盘；一次性任务时间已过的直接跳过，避免导入即触发。
function jobImportSig(j) {
  return [String(j.name || '').trim(), j.kind, j.at || '', j.kind === 'weekly' ? (+j.weekday || 0) : 0,
    j.kind === 'interval' ? (+j.everyMin || 0) : 0, j.kind === 'once' ? (+j.runAt || 0) : 0,
    (j.cmds || []).join('\n'), j.act || 'none'].join('|');
}
function previewJobImport(list) {
  const valid = [], skipped = [];
  const seen = new Set(JOBS.map(jobImportSig));
  const now = Date.now();
  const seq0 = jobSeq;
  try {
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      const label = raw && typeof raw === 'object' && typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 40) : ('#' + (i + 1));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { skipped.push({ index: i + 1, name: label, reason: '不是任务对象' }); continue; }
      if (typeof raw.name !== 'string' || !raw.name.trim()) { skipped.push({ index: i + 1, name: label, reason: '缺少任务名' }); continue; }
      // 只挑允许的字段；tag 不导入（tempban 自动解封这种内部标记不能从外部文件带进来）
      const src = {
        name: raw.name, kind: raw.kind, at: raw.at, weekday: raw.weekday, everyMin: raw.everyMin,
        runAt: raw.runAt, cmds: raw.cmds === undefined ? [] : raw.cmds,
        act: raw.act == null ? 'none' : raw.act, enabled: raw.enabled !== false
      };
      let j;
      try { j = newJob(src); }
      catch (e) { skipped.push({ index: i + 1, name: label, reason: e.message }); continue; }
      if (!j.cmds.length && j.act === 'none') { skipped.push({ index: i + 1, name: j.name, reason: '既没有指令也没有额外动作' }); continue; }
      if (j.kind === 'once' && j.runAt <= now) { skipped.push({ index: i + 1, name: j.name, reason: '一次性任务时间已过' }); continue; }
      const sig = jobImportSig(j);
      if (seen.has(sig)) { skipped.push({ index: i + 1, name: j.name, reason: '已存在同名同内容任务（或文件内重复）' }); continue; }
      seen.add(sig);
      valid.push({ index: i + 1, job: j });
    }
    return { valid, skipped };
  } finally {
    // 预检只是看看，不占任务编号；确认导入时再统一发号
    jobSeq = seq0;
  }
}
loadJobs();
setInterval(jobTick, 20000);
setTimeout(jobTick, 8000);

// ==================== 假人布防（红石站桩用） ====================
// 位置档案本来就在模组手里：world\bot.rg.json（跟着存档走，FastBack 也顺带备份它）。
// 面板只补模组做不到的三件事：① 开服或假人消失后自动把它拉回原来那一格；② `bot load` 之后必须补
// 「解登录锁 + 回位」—— 实测光 load 会被 login_pack 每 tick 甩回 0 10000 0，档案里存的位置根本站不住；
// ③ 把两个设不了的 gamerule（假人常驻 / 离线玩家）在页面上讲清楚，不假装面板能一键开。
// 实测坑：档案名过不了 brigadier 的 word 参数（`bot load 红石站桩` 报 Expected whitespace…），只能用 ASCII；
// desc 是 greedyString，中文没问题。
const BOTS_AUTO_F = path.join(__dirname, 'bots-auto.json');
// 假人登记表可能在任何一个世界里（多世界模组会各存一份）：读的时候找到的那份优先，
// 一份都没有时才落在主世界（新建就写那儿）。
const botFile = () => { const h = findInWorlds('bot.rg.json'); return h ? h.path : path.join(worldDir(), 'bot.rg.json'); };
const BOT_KEY_RE = /^[A-Za-z0-9_.-]{2,16}$/;
// 上面那条正则放得过 __proto__（12 个字符全是下划线和字母）。写进配置文件时
// obj['__proto__'] = 'g' 赋的是对象的原型，赋字符串会被**静默丢弃**，面板却回 ok:true（实测）。
// 黑名单只能逐个比：写成对象字面量 {__proto__:1} 时那个键根本建不出来，第一版就这么被骗过一次。
function botKeyErr(n) {
  const s = String(n == null ? '' : n);
  if (!s) return '要给假人/档案名';
  if (!BOT_KEY_RE.test(s)) return '档案名只能字母数字下划线点横线 2-16 位（实测中文名过不了服务端的参数解析，而且这条会拼进指令）';
  if (s === '__proto__' || s === 'constructor' || s === 'prototype') return '这个名字是 JS 的保留键（' + s + '），写进面板的档案表会静默丢掉，不能当档案名用';
  return '';
}
const botProfilesRaw = () => json(botFile(), {});
const botAutoSet = () => json(BOTS_AUTO_F, {});
function saveBotAuto(o) { return writeJsonSafe(BOTS_AUTO_F, o); }
const deployFail = {};      // 连不上 Mojang 的名字不要在巡检里每分钟撞一次，堆日志也堆告警
const deployHist = {};      // key -> [时间戳]：最近 5 分钟内被自动拉起过几次（真站不住的位置会"上线→死→再拉起"刷日志）
const deployHold = {};      // key -> 时间戳：手动「撤回」后这段时间别自动复活，否则你刚踢掉它就被拉回来
const DEPLOY_WINDOW = 5 * 60000, DEPLOY_MAX = 4, HOLD_AFTER_RETRACT = 3 * 60000;
// 假人分组：模组自己有 /bot group，但实测它不适合当面板的地基 —— 删一个不存在的组会回
// "Group zzg2 already exists"，`group load/unload` 从命令行看不出到底做了什么，成员列表还夹着一堆
// 只有客户端能点的 [↑][↓][🗑] 组件。红石玩家要的就是"这一排站桩假人一起拉起 / 一起撤回"，
// 所以组记在面板自己的文件里，批量动作复用逐条验证过的 deployBot / kill —— 不赌模组的语义。
// 组名可以中文：它只存在面板里，永远不会拼进 brigadier 参数（实测档案名带中文过不了服务端）。
const BOTS_GROUP_F = path.join(__dirname, 'bot-groups.json');
const botGroupsRaw = () => json(BOTS_GROUP_F, {});
function saveBotGroups(o) { return writeJsonSafe(BOTS_GROUP_F, o); }
const GROUP_RE = /^[\w.\u4e00-\u9fa5-]{1,24}$/;
// 组名是用户自由填的，也会被拿去当 groups 统计表的键：__proto__ / constructor / prototype 这类 JS 保留键不能当组名。
function botGroupErr(g) {
  const s = String(g == null ? '' : g).trim();
  if (!s) return '';
  if (!GROUP_RE.test(s)) return '组名只能是中文/字母数字下划线点横线，最长 24 位';
  if (s === '__proto__' || s === 'constructor' || s === 'prototype') return '组名不能用 JS 保留键（' + s + '），换一个名字';
  return '';
}
// 分组统计表同样用无原型对象：即使旧数据/手改文件里已有 __proto__ 组，也不能把 total/online/auto 写到 Object.prototype 上。
function botGroupStats(rows) {
  const groups = Object.create(null);
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const g = r.group || '（没分组）';
    const x = groups[g] || (groups[g] = { total: 0, online: 0, auto: 0 });
    x.total++; if (r.online) x.online++; if (r.auto) x.auto++;
  }
  return groups;
}
// 建档时如果假人还被登录锁吊着，模组存下来的坐标就是 0,10000,0 那种"天上"。
// 实测踩过：这样的档案被自动巡检反复拉起，假人一路掉进虚空摔死，每分钟一轮，日志和告警一起刷爆。
function badPos(p) {
  const ps = (p && p.pos) || {}, y = ps.y;
  if (!Number.isFinite(ps.x) || !Number.isFinite(ps.z)) return '档案里没有有效坐标';
  if (!Number.isFinite(y)) return '档案里没有 Y';
  if (y > 320) return 'Y=' + Math.round(y) + ' 在天顶之外（多半是建档时它还被登录锁吊在 0 10000 0）';
  if (y < -64) return 'Y=' + Math.round(y) + ' 在虚空里';
  if (Math.abs(ps.x) < 1.5 && Math.abs(ps.z) < 1.5 && y > 200) return '位置是 0,0 原点上空（登录锁的那个点）';
  return '';
}
async function onlineNames() {
  try { return ((await rcon.cmd('list')).split('online:')[1] || '').split(',').map(s => s.trim()).filter(Boolean); }
  catch (e) { return []; }
}
// 假人反复死掉时，光说"不在"没用，要说它上次是怎么没的。26.3 的日志里这些行是有的：
// `System chat: X drowned` / `X was killed` / `X fell out of the world` / `X lost connection: <原因>`。
// 注意要**先挑真正写了死因的那行**：`left the game` 总是跟在死因后面出现，取最后一条就只会看到它，等于没说。
function botLastEnd(key) {
  let h;
  try {
    h = fs.openSync(LOG, 'r'); const st = fs.fstatSync(h);
    const take = Math.min(st.size, 300000), buf = Buffer.alloc(take);
    fs.readSync(h, buf, 0, take, st.size - take);
    const safe = String(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const lines = buf.toString('utf8').split(/\r?\n/).filter(l => new RegExp('\\b' + safe + '\\b', 'i').test(l));
    const cause = l => /drowned|was killed|lost connection: (?!.*left)|fell out of the world|blew up|went off|starved|was squashed|was fireballed|screamed|vanished|disconnected/i.test(l);
    const hit = [...lines].reverse().find(cause) || null;
    return hit ? hit.replace(/^\[[^\]]+\]\s*/, '').replace(/\[[^\]]*\]\s*[:/]\s*/, '').replace(/\s+/g, ' ').slice(0, 130) : '';
  } catch (e) { return ''; } finally { if (h !== undefined) try { fs.closeSync(h); } catch (e) {} }
}
async function deployBot(key, src) {
  const ke = botKeyErr(key); if (ke) return { error: ke };
  const p = botProfilesRaw()[key];
  if (!p) return { error: 'world\\bot.rg.json 里没有 ' + key + ' 这个档案' };
  const bad = badPos(p);
  if (bad) return { error: '这个档案的位置站不住：' + bad + '。做法：先点「生成」（面板会自动解登录锁）→ 用「传送」站到目标格子 → 再点「把它现在站的位置存成档案」覆盖它。' };
  // 假人会死（实测：站进水里 48 秒就 drowned）。死了就被巡检拉起来是对的，但无脑拉就是每分钟往水里扔一次，
  // 日志和告警都会被刷爆 —— 所以 5 分钟内最多自动拉 4 次，第 5 次开始停手并要求人来看。
  const nowT = Date.now();
  const hist = (deployHist[key] || (deployHist[key] = [])).filter(t => nowT - t < DEPLOY_WINDOW);
  if (src !== '面板手动' && hist.length >= DEPLOY_MAX)
    return { error: '近 5 分钟已经自动拉起 ' + hist.length + ' 次了，先停下来。它八成站不住（水里 / 虚空 / 被怪围殴），去看这一行的「上次怎么没的」。' };
  if (src !== '面板手动' && deployHold[key] && nowT < deployHold[key])
    return { skipped: '刚手动撤回过，' + Math.ceil((deployHold[key] - nowT) / 1000) + ' 秒内不自动复活' };
  if (src !== '面板手动') hist.push(nowT);
  deployHist[key] = hist;
  delete deployFail[key];
  const log = [];
  // `bot load` 对这种幽灵会回 already logged in 并什么都不做
  // （实测：kill 之后 list 还挂着它）。这种情况先补一刀 kill 再 load。
  let lr = '';
  try { lr = String(await rcon.cmd('bot load ' + key) || '').trim(); }
  catch (e) { return { error: 'bot load 就没成：' + e.message }; }
  log.push('bot load → ' + (lr || '(无回文)'));
  if (/already logged in/i.test(lr)) {
    try { await rcon.cmd('player ' + key + ' kill'); await new Promise(r => setTimeout(r, 2500)); } catch (e) {}
    try { log.push('名单里挂着幽灵，补 kill 后重试 → ' + String(await rcon.cmd('bot load ' + key) || '(无回文)').trim()); } catch (e) { log.push('重试失败：' + e.message); }
  }
  // 假人是异步生成的，实测从指令到 logged in 约 3.4 秒，所以最多再等 12 秒
  let nm = null;
  for (let i = 0; i < 8 && !nm; i++) {
    await new Promise(r => setTimeout(r, 1500));
    nm = (await onlineNames()).find(x => x.toLowerCase() === String(key).toLowerCase()) || null;
  }
  if (!nm) {
    deployFail[key] = (deployFail[key] || 0) + 1;
    return { error: '档案加载了但假人没上线（第 ' + deployFail[key] + ' 次）。多半是这个名字拉不到 Mojang 档案：'
      + '离线玩家那个 gamerule 从 RCON 设不了，得在游戏里设或换一个真实存在的账号名。', log: log.join(' | ') };
  }
  deployFail[key] = 0;
  // 模组会把名字扭成它档案里的写法，后面统一用它认的那个
  try { const o = await rcon.run(loginBypassCmds(nm)); log.push('解登录锁 → ' + (o.map(s => String(s).trim()).filter(Boolean).join(' / ') || '已执行')); }
  catch (e) { log.push('解登录锁失败：' + e.message); }
  const ps = p.pos || {}, fc = p.facing || {};
  if (Number.isFinite(ps.x) && Number.isFinite(ps.y) && Number.isFinite(ps.z)) {
    const t = 'tp ' + nm + ' ' + ps.x + ' ' + ps.y + ' ' + ps.z
      + (Number.isFinite(fc.y) && Number.isFinite(fc.x) ? ' ' + fc.y + ' ' + fc.x : '');
    try { log.push('回到档案位置 → ' + String(await rcon.cmd(t) || '').trim()); } catch (e) { log.push('回位失败：' + e.message); }
  }
  // bot load 不续动作（实测），所以站桩假人被拉回来之后还得由面板把它档案里的动作补发一遍，
  // 否则"一直按着按钮"的站桩每次重启/重拉就瘫了。
  const rp = await replayActions(key);
  if (rp.label) log.push('补发动作 → ' + rp.label + (rp.error ? '（失败：' + rp.error.slice(0, 40) + '）' : ''));
  audit('panel', '[假人布防] 部署 ' + nm + '（' + (src || '手动') + '）· ' + log.join(' | ').slice(0, 220));
  return { name: nm, log: log.join(' | '), pos: ps, facing: fc, replayed: rp.label || '' };
}
async function botsState() {
  const raw = botProfilesRaw(), auto = botAutoSet();
  const pres = await botPresence();
  const set = pres.alive;
  const grpMap = botGroupsRaw();
  // 管理员名提前算出来：它既要给下面的孤儿判定用，也要给每一行打标 —— 拿管理员本人的名字建过站桩档案
  // 是要长期警惕的事，不能只在"有孤儿"的时候提一句（孤儿清完那句话就再也不出现了，实测踩过）。
  const opNames = new Set(json(path.join(SERVER_DIR, 'ops.json'), []).map(o => String(o.name).toLowerCase()));
  const rows = Object.keys(raw).map(k => {
    const p = raw[k] || {}, ps = p.pos || {}, fc = p.facing || {};
    const alive = set.has(k.toLowerCase());
    return { key: k, desc: String(p.desc || ''), group: String(grpMap[k] || ''), dim: String(p.dim_type || ''), mode: String(p.mode || ''),
      flying: !!p.flying, online: alive, auto: !!auto[k], failing: deployFail[k] || 0, managed: opNames.has(k.toLowerCase()),
      ghost: !set.has(k.toLowerCase()) && pres.listed.includes(k.toLowerCase()),
      deploys5m: (deployHist[k] || []).filter(t => Date.now() - t < DEPLOY_WINDOW).length,
      lastEnd: set.has(k.toLowerCase()) ? '' : botLastEnd(k), bad: badPos(p),
      pos: [ps.x, ps.y, ps.z].map(v => Number.isFinite(v) ? Math.round(v * 10) / 10 : null),
      rot: [fc.y, fc.x].map(v => Number.isFinite(v) ? Math.round(v) : null),
      acting: !!(p.actions && p.actions.actions && Object.keys(p.actions.actions).length),
      actList: actionReplay(p).label };
  }).sort((a, b) => a.key.localeCompare(b.key));
  // 残留盘点：在线的用实体 UUID（顺便记进 doll-uuids.json），不在线的用面板记过的那个
  const reg = dollUuidReg();
  for (const r of rows) {
    const u = r.online ? (await captureDollUuid(r.key)) || reg[r.key.toLowerCase()] || '' : (reg[r.key.toLowerCase()] || '');
    r.uuid = u;
    r.uuidV = uuidVersion(u);
    r.leftovers = dollLeftovers(u).map(x => ({ rel: x.rel, bytes: x.bytes }));
  }
  // 没建过档案的假人也要能被清掉：list 里的名字如果"按离线算法该有的人档"不存在，那它就不是真人
  // （实测假人的 UUID 是模组另发的随机/真实账号 UUID，和 OfflinePlayer 算法对不上）。
  for (const nm of await onlineNames()) {
    const lk2 = String(nm).toLowerCase();
    if (raw[lk2] || raw[nm] || rows.some(r => r.key.toLowerCase() === lk2)) continue;
    if (!BOT_KEY_RE.test(nm)) continue;
    if (playerDatAnywhere(offlineUUID(nm)).length) continue;
    if (json(path.join(SERVER_DIR, 'ops.json'), []).some(o => String(o.name).toLowerCase() === lk2)) continue;
    const u = await captureDollUuid(nm);
    if (!u || uuidVersion(u) === '3') continue;   // v3 = 离线真人的 UUID，只是他的 .dat 还没落盘，不是假人
    rows.push({ key: nm, desc: '（没建档的在线假人）', dim: '', mode: '', flying: false, online: true, auto: false,
      failing: 0, ghost: false, deploys5m: 0, lastEnd: '', bad: '',
      pos: [null, null, null], rot: [null, null], acting: false, uuid: u || reg[lk2] || '', uuidV: uuidVersion(u || reg[lk2] || ''),
      leftovers: dollLeftovers(u || reg[lk2] || '').map(x => ({ rel: x.rel, bytes: x.bytes })), noProfile: true });
  }
  const known = new Set(rows.map(r => r.key.toLowerCase()));
  // 孤儿来源三个：面板记过的 UUID、两个缓存反查出来的假人、以及盘上谁也认领不了的 v1/v4 人档
  const cmap = cacheDollMap();
  const orphans = [];
  const seen = new Set();
  let skippedOps = 0;
  // 用 Map 合并而不是 Object.assign({}, cmap, reg)：后者遇到 __proto__ 键会走原型 setter 把条目丢掉。
  const merged = new Map();
  for (const srcMap of [cmap, reg]) for (const k of Object.keys(srcMap)) merged.set(k, srcMap[k]);
  for (const [k, u] of merged) {
    if (known.has(k) || !u || seen.has(u)) continue;
    seen.add(u);
    // 管理员名出现在这里 = 有人拿管理员名造过假人。那是安全上要警惕的事，不是"顺手清掉的垃圾"，
    // 所以列表里不给它按钮（purge 里也另有一道拒绝）。
    if (opNames.has(k)) { skippedOps++; continue; }
    const f = dollLeftovers(u);
    if (f.length) orphans.push({ name: k, uuid: u, uuidV: uuidVersion(u), from: hasOwn(reg, k) ? '面板记过它是假人' : '缓存里这个名字的 UUID 不是 v3，只可能是假人',
      leftovers: f.map(x => ({ rel: x.rel, bytes: x.bytes })) });
  }
  for (const u of unmappedDollFiles()) {
    if (seen.has(u)) continue; seen.add(u);
    const f = dollLeftovers(u);
    if (f.length) orphans.push({ name: '', uuid: u, uuidV: uuidVersion(u), from: '盘上的 v1/v4 人档，两个缓存里都没有它的名字', leftovers: f.map(x => ({ rel: x.rel, bytes: x.bytes })) });
  }
  const groups = botGroupStats(rows);
  // autoOn 以前数的是配置文件里所有真值键 —— 那些永远用不上的野键（空名、20 位名、没档案的名）也会让数字虚高，
  // 而巡检压根不会碰它们。现在只数"确实有档案且勾了常驻"的行，另把对不上的野键单独报出来。
  const autoReal = rows.filter(r => r.auto).length;
  const autoStray = Object.keys(auto).filter(k => hasOwn(auto, k) && auto[k] && !hasOwn(raw, k)).length;
  // 分组表同理：档案删掉之后归组键没人回收（这一条以前真的会漏，remove/purge 都只回收常驻键），
  // 而 groups 统计只按档案行算，所以这些键既不显示也永远不会被带上 —— 只能如实报数并给个回收入口。
  const grpStray = Object.keys(grpMap).filter(k => hasOwn(grpMap, k) && !hasOwn(raw, k)).length;
  return { rows, groups, orphans, skippedOps, path: botFile(), exists: fs.existsSync(botFile()), profiles: rows.length,
    autoOn: autoReal, autoStray: autoStray, groupStray: grpStray };
}
// 档案里的动作 → 该补发哪些指令。bot load 只还原位置/朝向/模式，**不续动作**（2026-10-11 实测：
// 档案带着 forward:1，撤回再 bot load 之后 7 秒位移 0.00 格，而同一条路先前实测能走 4.2 格）。
// 红石站桩要的正是"它一直按着/一直走着"，所以每次拉起之后由面板补发一遍。
// 下面每个符号都是实测出来的（tmp_map.js）：move left→strafing:1、move right→strafing:-1、
// move back→forward:-1、sneak→actions.sneak+sneaking、sprint→只有 sprinting、use/attack→actions 里带 continuous。
function actionReplay(prof) {
  const a = (prof && prof.actions) || {}, out = [];
  const inner = a.actions && typeof a.actions === 'object' ? a.actions : {};
  for (const k of ['use', 'attack', 'sneak']) if (inner[k]) out.push(k === 'use' ? 'use continue' : k === 'attack' ? 'attack continue' : 'sneak');
  if (Number(a.forward) === 1) out.push('move forward');
  else if (Number(a.forward) === -1) out.push('move back');
  if (Number(a.strafing) === 1) out.push('move left');
  else if (Number(a.strafing) === -1) out.push('move right');
  if (a.sprinting) out.push('sprint');
  const cn = { 'use continue': '持续右键', 'attack continue': '持续攻击', sneak: '蹲着', 'move forward': '一直往前走',
    'move back': '一直往后退', 'move left': '一直往左移', 'move right': '一直往右移', sprint: '疾跑' };
  return { cmds: out, label: out.map(c => cn[c] || c).join(' · ') };
}
// 假人动作的单一来源（/api/bot 和站位向导都用它）。下面这些是 2026-10-10 用真上线的假人逐个实测过的，
// 不是照 help 抄的：look/turn 能用 data get entity 的 Rotation 看到确实变了；unsneak/unsprint/mount 服务端收下不报错。
const BOT_ACT = {
  spawn: 'spawn', kill: 'kill', stop: 'stop', jump: 'jump', sneak: 'sneak', sprint: 'sprint', dismount: 'dismount',
  use: 'use continue', use1: 'use', attack: 'attack continue', attack1: 'attack',
  forward: 'move forward', back: 'move back', left: 'move left', right: 'move right',
  unsneak: 'unsneak', unsprint: 'unsprint', mount: 'mount',
  lookUp: 'look up', lookDown: 'look down', lookNorth: 'look north', lookSouth: 'look south',
  lookEast: 'look east', lookWest: 'look west', turnLeft: 'turn left', turnRight: 'turn right',
  hotbar: 'hotbar'
};
// 站位向导里能勾选的"常驻动作"（会写进档案、由面板在每次拉起后补发）
const WIZARD_ACT = { use: '持续右键', attack: '持续攻击', sneak: '蹲着', sprint: '疾跑',
  forward: '一直往前走', back: '一直往后退', left: '一直往左移', right: '一直往右移' };
// 实际补发：一条连接跑完（rcon.run），名字过一遍 safeName，拼出来的指令全部走已验证的动作白名单
async function replayActions(key) {
  const nm = safeName(key); if (!nm) return { cmds: [], skippedName: true };
  const p = botProfilesRaw()[key];
  const { cmds, label } = actionReplay(p);
  if (!cmds.length) return { cmds: [], label: '' };
  try { await rcon.run(cmds.map(c => 'player ' + nm + ' ' + c)); } catch (e) { return { cmds, label, error: e.message }; }
  return { cmds, label };
}
// 站位向导：一步做完"生成 → 解登录锁 → 站到指定格 → 配置动作 → 存档案 → 回读校验 → 可选常驻"。
// 顺序全是这两轮实测出来的，换一步就错：
//  · 不先解 login_unverified，login_pack 每 tick 把它甩回 0,10000,0，tp 完全无效；
//  · bot add 存的是"那一刻"的位置和输入状态，而 bot remove+bot add 之间约有 3 秒 —— 动作开着的话它会边走边偏，
//    所以存之前重新 tp 定一次位，存完再回读档案核对（偏差超过 0.6 格就如实报，不假装成功）；
//  · 档案坐标若是"天上"（登录锁没解时存的），拉起后会一路摔死，所以校验回读。
async function botWizard(o) {
  const steps = [];
  const n = safeName(o.name);
  if (!n) return { error: '假人名字不合法（字母数字下划线 2-16 位），而且要 Mojang 查得到的真实账号名 —— 实测 doll01 这类自创名不会生成' };
  if (savePlayerUUIDs().includes(offlineUUID(n).toLowerCase()))
    return { error: n + ' 在存档里有真人进度（players\\data 下有他的小存档）。假人和真人共用同一个 .dat，拿真人名放假人会把他背包/进度清掉，硬拦。' };
  if (json(path.join(SERVER_DIR, 'ops.json'), []).some(x => String(x.name).toLowerCase() === n.toLowerCase()))
    return { error: n + ' 是管理员号，禁止拿来放假人' };
  const x = Number(o.x), y = Number(o.y), z = Number(o.z);
  if (![x, y, z].every(Number.isFinite)) return { error: '坐标要三个数字 X / Y / Z' };
  // 上限要和 badPos 一致：以前这里放到 400，而校验档案那一步只认 320 —— 中间那截（321~400）会真的把假人
  // 生成出来、传到半空、存成一份"拉起来就摔死"的档案，然后才报错，人还留在服上。
  if (Math.abs(x) > 3e7 || Math.abs(z) > 3e7 || y < -64 || y > 320) return { error: '坐标超出世界范围（X/Z 不超过 3e7，Y 在 -64~320；再高就站不住）' };
  // 这个名字以前被拿来做过的士人 UUID（v1/v4）= 它已经是假人了。真人进度查不到不代表安全，
  // 实测管理员那个名字就挂着一个 v4 UUID，盘上还留着它的 advancements/stats。
  const knownDoll = uuidFromAnyCache(n);
  if (knownDoll && uuidVersion(knownDoll) !== '3')
    return { error: n + ' 以前被拿来放过假人（缓存里它挂的是 ' + knownDoll.slice(0, 8) + '… 这个 UUID，不是离线算法该有的人档）。'
      + '先去「传送与假人」页把残留清干净再建，否则新旧档案会搅在一起。' };
  const yaw = Number.isFinite(Number(o.yaw)) ? Number(o.yaw) : null;
  const acts = (Array.isArray(o.actions) ? o.actions : []).filter(a => hasOwn(WIZARD_ACT, a));
  const desc = String(o.desc || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 40) || '面板向导';

  // ① 上线（已经在线就不重复生成）
  let online = (await onlineNames()).find(v => v.toLowerCase() === n.toLowerCase());
  if (online) { steps.push('已经在服上，跳过生成'); }
  else {
    try { await rcon.cmd('player ' + n + ' spawn'); } catch (e) { return { error: '生成指令就没发出去：' + e.message }; }
    for (let i = 0; i < 9 && !online; i++) {
      await new Promise(r => setTimeout(r, 1500));
      online = (await onlineNames()).find(v => v.toLowerCase() === n.toLowerCase()) || null;
    }
    if (!online) return { error: '发了 spawn 但假人没上线（最多等了 13.5 秒）。多半是这个名字拉不到 Mojang 档案 —— 换一个真实存在过的账号名。', steps };
    steps.push('生成 → ' + online + ' 上线（模组会自己扭名字大小写）');
  }
  const use = online;
  // ② 解登录锁
  try { const o = await rcon.run(loginBypassCmds(use)); steps.push('解登录锁 → ' + (o.map(s => String(s).trim()).filter(Boolean).join(' / ') || '已执行')); }
  catch (e) { steps.push('解登录锁失败：' + e.message); }
  // ③ 站到目标格（带朝向就一起给）
  const tpcmd = 'tp ' + use + ' ' + x + ' ' + y + ' ' + z + (yaw === null ? '' : ' ' + yaw + ' ' + (Number(o.pitch) || 0));
  try { steps.push('就位 → ' + String(await rcon.cmd(tpcmd) || '').trim()); } catch (e) { return { error: '传送失败：' + e.message, steps }; }
  // ④ 配置动作（顺序：先朝向再输入，全部走实测过的动词表）
  if (acts.length) {
    try { await rcon.run(acts.map(a => 'player ' + use + ' ' + BOT_ACT[a])); steps.push('配置动作 → ' + acts.map(a => WIZARD_ACT[a]).join(' · ')); }
    catch (e) { steps.push('动作下发失败：' + e.message); }
  } else steps.push('没选动作：站桩假人只站着不动（要按住按钮/持续攻击就勾上动作）');
  // ⑤ 存档案：先删旧的（实测 bot add 不覆盖已有档案），再定一次位（这 3 秒里它会边走边偏），再存
  try { await rcon.cmd('bot remove ' + use); } catch (e) {}
  try { await rcon.cmd(tpcmd); } catch (e) {}
  let addOut = '';
  try { addOut = String(await rcon.cmd('bot add ' + use + ' ' + desc) || '').trim(); }
  catch (e) { return { error: '存档案失败：' + e.message, steps }; }
  steps.push('存档案 → ' + (addOut || '（模组没回文字）'));
  await new Promise(r => setTimeout(r, 1600));
  // ⑥ 回读校验：位置对不对、动作在不在、坐标是不是"天上"
  const prof = botProfilesRaw()[use] || botProfilesRaw()[n] || null;
  if (!prof) return { error: '档案没写进去（回读 world\\bot.rg.json 找不到 ' + use + '）', steps };
  const ps = prof.pos || {};
  // 比偏差要按"方块中心"比：MC 里整数坐标 -16 指的是这个方块，站上去实测就是 -15.5。
  // 早先直接和输入值比，每次都会虚报 0.5 格偏差 —— 那会把"真走偏了"和"正常的中心差"混在一起。
  const cx = Number.isInteger(x) ? x + 0.5 : x, cz = Number.isInteger(z) ? z + 0.5 : z;
  const off = [ps.x, ps.y, ps.z].map((v, i) => Math.abs(Number(v) - [cx, y, cz][i]));
  const maxOff = Math.max.apply(null, off);
  const bad = badPos(prof);
  const rp = actionReplay(prof);
  steps.push('回读档案 → 存到 ' + [ps.x, ps.y, ps.z].join(', ')
    + '（与目标格中心 ' + cx + ', ' + y + ', ' + cz + ' 偏差 ' + (Number.isFinite(maxOff) ? maxOff.toFixed(2) : '?') + ' 格）· 动作：' + (rp.label || '没存上')
    + (bad ? ' · ★坐标站不住：' + bad : ''));
  if (bad) return { error: '档案存好了但坐标站不住（' + bad + '）。这通常是它还没解登录锁就被存了 —— 再点一次向导即可。', steps };
  // ⑦ 常驻
  if (o.auto) {
    const a = botAutoSet(); a[use] = true; saveBotAuto(a);
    steps.push('已勾常驻：60 秒巡检发现它不在就会自动拉回原位（并补发档案里的动作）');
  }
  audit('panel', '[站位向导] ' + use + ' → ' + x + ',' + y + ',' + z + (yaw === null ? '' : ' 朝向 ' + yaw)
    + ' 动作 ' + (acts.join('/') || '无') + (o.auto ? ' · 常驻' : ''));
  memoClear('bots');
  return { name: use, steps, pos: [ps.x, ps.y, ps.z], drift: Number.isFinite(maxOff) ? Math.round(maxOff * 100) / 100 : null,
    actList: rp.label, auto: !!o.auto };
}
// 巡检：勾了自动布防而人不在服上就重新拉起来。服务器刚重启那一轮也走这里 —— 这就是"一直存在"。
let botTickBusy = false;
async function botWatchTick() {
  if (botTickBusy) return;
  botTickBusy = true;
  try {
    const a = botAutoSet();
    if (!Object.keys(a).some(k => a[k])) return;      // 一个都没勾就完全不碰 RCON，不白刷日志
    if (!javaProc()) return;
    const set = (await botPresence()).alive;
    for (const k of Object.keys(botProfilesRaw())) {
      if (!a[k] || set.has(k.toLowerCase()) || (deployFail[k] || 0) >= 3) continue;
      const res = await deployBot(k, '自动巡检');
      if (res.error) audit('panel', '[假人布防] ' + k + ' 自动上线失败：' + String(res.error).slice(0, 140));
    }
  } catch (e) { /* RCON 断了之类，下一轮再看 */ }
  finally { botTickBusy = false; }
}
setInterval(botWatchTick, 60000);
setTimeout(() => { botWatchTick().catch(() => {}); }, 20000);


// ---- 日志 ----
function tailLog(maxLines, filter) {
  let fd;
  try {
    fd = fs.openSync(LOG, 'r'); const st = fs.fstatSync(fd);
    const size = Math.min(st.size, 800000); const start = st.size - size;
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, start);
    // 只有从文件中间开始读时才丢掉第一行（那半行是截断的）。以前无条件 slice(1)，
    // 小于 800 KB 的日志（新服/刚重启）第一行永远看不到 —— 正好是启动那一行。
    let lines = buf.toString('utf8').split(/\r?\n/);
    if (start > 0) lines = lines.slice(1);
    const F = {
      error: l => /ERROR|Exception|WARN/.test(l),
      join: l => /joined the game|left the game|lost connection|logged in|logged out/i.test(l),
      voice: l => /voicechat/i.test(l),
      sec: l => /Rcon|login|Login|failed|denied|kick|ban|illegally/i.test(l),
      reject: l => /incompatible|missing|rejected|Disconnected|mods are required|server is full|Bad login|failed to verify|outdated|unable to connect|refused/i.test(l),
      crash: l => /crash|Exception in thread|A fatal error|FATAL|watchdog|Stopped/i.test(l),
      lag: l => /Can't keep up|overloaded|tick took/i.test(l)
    };
    if (filter && F[filter]) lines = lines.filter(F[filter]);
    return lines.slice(-maxLines);
  } catch (e) { return ['(读不到日志：' + e.message + ')']; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
}
// ---- 访问记录：把 latest.log 和已滚动的 .log.gz 全扫一遍 ----
const LOG_TIME = /^\[(\d{1,2})(\d{1,2})月(\d{4}) (\d{2}):(\d{2}):(\d{2})/;
function logTimeLocal(line) {
  const m = line.match(LOG_TIME);
  if (!m) return 0;
  const [, d, mo, y, h, mi, s] = m;
  return new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime();
}
function logFiles(daysBack) {
  const dir = path.join(SERVER_DIR, 'logs');
  const cut = Date.now() - (daysBack || 14) * 86400000;
  const out = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (f === 'latest.log') {
        // latest.log 还没生成时保留旧行为（扫描时自然读不到）；但它是目录/符号链接就别混进日志清单
        try { const st = fs.lstatSync(p); if (!st.isFile()) continue; }
        catch (e) { if (e && e.code !== 'ENOENT') continue; }
        out.push({ p, gz: false }); continue;
      }
      if (!/^\d{4}-\d{2}-\d{2}-\d+\.log\.gz$/.test(f)) continue;   // 明确跳过 debug*.log
      try {
        const st = fs.lstatSync(p);
        if (!st.isFile() || st.mtimeMs < cut) continue;
      } catch (e) { continue; }             // 单个坏条目/符号链接不能中断后面日志的扫描
      out.push({ p, gz: true });
    }
  } catch (e) {}
  // 归档名是 `YYYY-MM-DD-N.log.gz`，按字符串排会把 -10/-11 排在 -2 前面；
  // scanVisits 依赖"先登录后登出"的顺序，排错会把会话时长算到当前时间。
  const key = p => {
    const f = path.basename(p);
    if (f === 'latest.log') return '9999-12-31-999999';   // 最新放最后
    const m = f.match(/^(\d{4}-\d{2}-\d{2})-(\d+)\./);
    return m ? m[1] + '-' + String(+m[2]).padStart(6, '0') : f;
  };
  return out.sort((a, b) => key(a.p).localeCompare(key(b.p)));
}
// ---- 实时日志：按行首结构化解析，续行（堆栈、多行输出）并进上一条 ----
// 26.3 实测行首是 `[0410月2026 16:23:51.445] [Server thread/INFO] [net.minecraft.server.MinecraftServer/]: 正文`
const LOG_HDR = /^\[(\d{1,2})(\d{1,2})月(\d{4}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\] \[([^\]]+)\] \[([^\]]*)\]: (.*)$/;
// 面板自己每下发一条指令，服务端就多两行 RCON 连接日志。实时视图默认藏掉，但要告诉用户藏了多少，
// 不能让人以为"没日志"。
const RCON_NOISE = /^Thread RCON Client \/.*?(started|shutting down)$/;
function parseLogLine(line) {
  const m = line.match(LOG_HDR);
  if (!m) return null;
  const [, d, mo, y, h, mi, s, ms, thr, src, msg] = m;
  const t = thr.lastIndexOf('/');
  return {
    at: new Date(+y, +mo - 1, +d, +h, +mi, +s, +ms).getTime(),
    thr: t < 0 ? thr : thr.slice(0, t), lv: t < 0 ? '' : thr.slice(t + 1),
    src: String(src).replace(/\/$/, '').replace(/^net\.minecraft\./, 'mc.').replace(/^org\.neoforged\./, 'nf.'),
    msg
  };
}
function logTextEntries(text) {
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line) continue;
    const e = parseLogLine(line);
    if (e) { e.more = []; out.push(e); }
    else if (out.length) { const p = out[out.length - 1]; if (p.more.length < 8) p.more.push(String(line).slice(0, 240)); }
    else out.push({ at: 0, thr: '', lv: '', src: '', msg: String(line).slice(0, 240), more: [] });
  }
  return out;
}
// 从字节偏移 pos 往后读一块，返回结构化条目 + 新偏移。半行（读块结尾不带换行）留到下次。
function readLogFrom(pos, maxBytes) {
  const res = { entries: [], next: pos, size: 0, hidden: 0, reset: false };
  let fd;
  try { fd = fs.openSync(LOG, 'r'); } catch (e) { return Object.assign(res, { error: '还没生成日志文件' }); }
  try {
    const st = fs.fstatSync(fd);
    res.size = st.size;
    let seeked = false;                                          // 是不是从文件中间开始读的
    if (pos > st.size) { pos = 0; res.reset = true; }             // 重启或滚动，文件变小了
    if (pos === 0 && st.size > maxBytes) { pos = st.size - maxBytes; res.reset = true; seeked = true; }
    const want = Math.min(maxBytes, st.size - pos);
    if (want <= 0) { res.next = pos; return res; }
    const buf = Buffer.alloc(want);
    fs.readSync(fd, buf, 0, want, pos);
    let from = 0;
    // 从中间定位时第一行必然是半截的，丢掉；正常增量读时 pos 本来就落在行首，不能丢
    if (seeked) { const nl = buf.indexOf(0x0a); if (nl < 0) { res.next = pos + want; return res; } from = nl + 1; }
    let end = pos + want;
    if (pos + want < st.size) {                                  // 还没读到文件尾：砍掉最后一截不完整的行
      // 条件必须是"这次读的末尾没到 EOF"。以前写的是 want < st.size，只要 pos>0 就恒真，
      // 于是正常增量读也会去砍最后一行；极端情况（窗口里只剩一个换行）会让 next 退回 pos，客户端反复重读同一段。
      const nl = buf.lastIndexOf(0x0a);
      // 窗口里连一个完整行都没有：不推进 next，等下一次这行写完再读（推进会把半行丢掉）
      if (nl < from) { res.next = pos; return res; }
      end = pos + nl + 1;
    }
    res.entries = logTextEntries(buf.slice(from, end - pos).toString('utf8'));
    res.next = end;
  } catch (e) { res.error = e.message; }
  finally { try { fs.closeSync(fd); } catch (e) {} }
  return res;
}
// ---- 共享日志索引 ----
// feed、访问记录、卡顿时间线、模组健康都要读同一批日志。以前各自 readFileSync + gunzip 一遍
// （实测同样 3MB：feed 冷扫 86ms、visits 冷扫 110ms，解压做两遍）。
// 这里按「文件大小:修改时间」缓存解析好的行：.gz 归档永不变 → 一次解压终身复用；
// latest.log 一直在长，只有它每次重读（本来也躲不掉）。预算 32MB，超了丢最旧的。
const LOGENT = new Map();
function logEntriesFor(f) {
  let st; try { st = fs.statSync(f.p); } catch (e) { return null; }
  const sig = st.size + ':' + Math.round(st.mtimeMs);
  let c = LOGENT.get(f.p);
  if (c && c.sig === sig) return c;
  let text;
  try { const raw = fs.readFileSync(f.p); text = f.gz ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8'); }
  catch (e) { return c || null; }
  c = { sig, bytes: text.length, rawLines: text.split(/\r?\n/).filter(Boolean).length, entries: logTextEntries(text) };
  LOGENT.set(f.p, c);
  let total = 0; for (const v of LOGENT.values()) total += v.bytes;
  while (total > 32e6 && LOGENT.size > 2) {
    const k = LOGENT.keys().next().value; total -= LOGENT.get(k).bytes; LOGENT.delete(k);
  }
  return c;
}
// 返回按时间序（旧 -> 新）的 [{p, entries}]；groups 是引用，调用方只读、别改
function logScan(daysBack) {
  const files = logFiles(daysBack), groups = [];
  let rawLines = 0;
  for (const f of files) {
    const c = logEntriesFor(f);
    if (!c) continue;
    groups.push({ p: f.p, entries: c.entries, lines: c.rawLines });
    rawLines += c.rawLines;
  }
  return { files, groups, rawLines };
}
// ---- 卡顿与异常时间线：把"什么时候开始掉帧"从一堆日志里拎出来 ----
// 只有 26.3 日志里真有的信号才进这张图：Can't keep up（卡顿）、ERROR/Exception（异常）、
// lost connection: Killed（实体被清/被踢）、聊天与系统公告（活跃度）。不猜任何没实测过的行。
function timeline(hoursBack) {
  const span = Math.min(Math.max(+hoursBack || 12, 1), 168) * 3600000;
  const from = Date.now() - span;
  const bucketMs = span > 48 * 3600000 ? 3600000 : 600000;      // 超过两天按小时分格，否则 10 分钟一格
  const buckets = new Map();
  const tot = { lag: 0, err: 0, kick: 0, chat: 0 };
  const scan = logScan(8);                                      // 168 小时上限 = 7 天，扫 8 天足够
  let linesIn = 0;                                              // 窗口里到底有没有日志，和"有没有卡顿"是两件事
  for (const g of scan.groups) {
    for (const e of g.entries) {
      if (!e.at || e.at < from) continue;
      linesIn++;
      const m = e.msg;
      let kind = '';
      if (/^Can't keep up/.test(m)) kind = 'lag';
      else if (e.lv === 'ERROR' || /Exception in thread|Failed to load|A fatal error/.test(m)) kind = 'err';
      else if (/lost connection: Killed$/.test(m)) kind = 'kick';
      else if (/^\[Not Secure\]|^System chat: /.test(m)) kind = 'chat';
      // 四类都不沾的行以前也先把格子建出来（建格在分类之前），结果日志量大的那一小时里冒出
      // 一批"全零格子"，还都算进界面上的「有内容的格子 N 个」——数对不上，点进去又是空的。
      if (!kind) continue;
      const k = Math.floor(e.at / bucketMs) * bucketMs;
      let b = buckets.get(k);
      if (!b) buckets.set(k, b = { at: k, lag: 0, err: 0, kick: 0, chat: 0, sample: '' });
      b[kind]++; tot[kind]++;
      if (!b.sample) {
        if (kind === 'lag') b.sample = m.slice(0, 150);
        else if (kind === 'err') b.sample = (e.src ? e.src + ' · ' : '') + m.slice(0, 150);
      }
    }
  }
  const list = [...buckets.values()].sort((a, b) => a.at - b.at);
  // "最严重的一格"按 lag+err 排，和时间线柱高同一把尺（以前这里是 lag*3+err，两处口径不一样）
  let worst = null;
  for (const b of list) if (!worst || (b.lag + b.err) > (worst.lag + worst.err)) worst = b;
  let lastLogAt = 0;
  for (const g of scan.groups) { const e = g.entries[g.entries.length - 1]; if (e && e.at && e.at > lastLogAt) lastLogAt = e.at; }
  // 以前这里回过一个叫 scannedFiles 的字段：名字说的是"读了几个文件"，给的却是格子数，而且没有任何调用方。
  // 前端要靠"这段时间压根没日志"来分辨「好事」和「服务器没在跑」，所以改成回真指标。
  return { from, to: Date.now(), bucketMs, buckets: list, totals: tot, worst,
    logFiles: scan.files.length, logLines: scan.rawLines, linesIn, lastLogAt };
}

// ---- 模组健康：这次启动里谁在报错、谁在刷告警 ----
function modHealth() {
  // 只看最后一次"启动完成"之后的行：更早的属于上一次进程。
  // 但 latest.log 可能被外部 logrotate 滚动过、启动行已经不在扫描范围里；
  // 以前这时候 booted=0 会把**所有**行都跳过，界面显示"这次启动以来没有模组报错"（假绿）。
  // 现在改成：找不到启动行就退回最近 24 小时，并在返回值里明确标记 windowOnly。
  // 用无原型表：logger 名/模组主干来自日志与文件名，可能是 __proto__ / constructor，
  // 普通对象下标会把错误计数写到 Object.prototype 上，同时该模组的记录从列表里消失。
  const out = Object.create(null); let booted = 0, total = { err: 0, warn: 0 };
  const groups = logScan(3).groups;
  const since = Date.now() - 24 * 3600000;
  // 日志里的 logger 名是全限定类名（com.mrbysco.blockhistory.BlockHistory/），按第一段切会把
  // 一堆模组全塞进 "com" / "net"。所以先拿 jar 文件名的主干去对，对不上再退回"跳过 TLD 前缀取两段"。
  const known = [...new Set(cachedMods().map(m => String(m.file || '').replace(/\.jar$/i, '').split(/[-_]/)[0])
    .filter(x => x.length > 3).map(x => x.toLowerCase()))];
  const SKIP = new Set(['com', 'net', 'org', 'io', 'dev', 'me', 'co', 'mcp', 'mods', 'mod', 'minecraft', 'neoforged', 'fml', 'client', 'server']);
  const labelOf = src => {
    const lc = src.toLowerCase();
    const hit = known.find(k => lc.includes(k));
    if (hit) return hit;
    const seg = lc.split('.').filter(Boolean);
    let i = 0; while (i < seg.length && SKIP.has(seg[i])) i++;
    return seg.slice(i, i + 2).join('.') || lc;
  };
  for (const g of groups) for (const e of g.entries) if (/^Done \([\d.]+s\)!/.test(e.msg)) booted = Math.max(booted, e.at);
  for (const g of groups) {
    for (const e of g.entries) {
      if (booted ? e.at < booted : e.at < since) continue;
      if (e.lv !== 'ERROR' && e.lv !== 'WARN') continue;
      const src = String(e.src || '');
      if (!src || /^mc\./.test(src)) continue;                 // 原版自己刷的不算到模组头上
      const id = labelOf(src);
      const rec = out[id] || (out[id] = { mod: id, src, err: 0, warn: 0, last: 0, sample: '' });
      if (e.lv === 'ERROR') { rec.err++; total.err++; } else { rec.warn++; total.warn++; }
      rec.last = Math.max(rec.last, e.at);
      if (e.lv === 'ERROR' || !rec.sample) rec.sample = e.msg.slice(0, 160);
    }
  }
  const list = Object.values(out).sort((a, b) => b.err - a.err || b.warn - a.warn || b.last - a.last);
  return { bootedAt: booted || null, windowOnly: !booted, since: booted ? null : since,
    mods: list.slice(0, 40), noisy: list.filter(x => x.err > 0).length, total };
}

// 某一时刻前后的完整上下文：时间线里点一格，光看"样例那一行"不够，得知道那一分钟前后到底发生了什么。
// 直接吃共享索引，不重开文件。
function logWindow(atMs, spanSec) {
  const target = Math.round(+atMs || 0);
  // `span` 是整段窗口的秒数（界面写"前后各 4 分钟"时传 480），不是单边半径。
  // 以前按单边算，点一格拿到 ±8 分钟 = 16 分钟，标签还写着 8 分钟。
  const span = Math.min(Math.max(+spanSec || 120, 15), 1800) * 1000;
  const half = Math.round(span / 2);
  const rows = [];
  for (const g of logScan(8).groups) {
    for (const e of g.entries) {
      if (!e.at || e.at < target - half || e.at > target + half) continue;
      if (RCON_NOISE.test(e.msg)) continue;
      rows.push({ at: e.at, lv: e.lv, src: e.src, msg: e.msg.slice(0, 300), more: (e.more || []).slice(0, 4) });
    }
  }
  rows.sort((a, b) => a.at - b.at);
  return { at: target, half, total: rows.length, rows: rows.slice(0, 500) };
}

// ---- 恢复演练：把 tar.gz 真解到临时目录、解析里面的 level.dat，再和活世界比一比，最后删掉临时目录 ----
// 目的只有一个：把"备份到底能不能恢复"从推测变成实测。全程不碰 server\world。
let DRILL_BUSY = false;
const DRILL_F = path.join(__dirname, 'drill-state.json');
// 演练结果落盘：重启面板也不丢 —— 「安全」页那条"上次演练是多久以前"才有意义
let DRILL_LAST = (() => { try { const j = json(DRILL_F, null); if (j && j.at) return j; } catch (e) {} return { at: 0, ok: false, text: '还没演练过' }; })();
const saveDrill = () => { try { fs.writeFileSync(DRILL_F, JSON.stringify(DRILL_LAST)); } catch (e) {} };
function countBy(dir, re, depth) {
  let n = 0;
  const walk = (d, lv) => {
    if (lv > depth) return;
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of es) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f, lv + 1);
      else if (re.test(e.name)) n++;
    }
  };
  walk(dir, 0);
  return n;
}
async function drillRestore(file) {
  if (DRILL_BUSY) return { busy: true, error: '已经有一轮演练在跑，等它结束。' };
  if (!/^world-[0-9A-Za-z_.-]+\.tar\.gz$/.test(String(file || '')) || String(file).includes('..')) return { error: '只能演练本面板产出的 world-*.tar.gz' };
  const zip = path.join(BACKUP_DIR, file);
  if (!fs.existsSync(zip)) return { error: '这份备份文件不存在：' + file };
  // 忙锁必须在第一次 await 之前就置上：以前先 await tar -tzf 读清单、之后才置 busy，
  // 同一时刻来两个演练请求会都通过检查（临时目录同名时后一个还会把前一个正在解包的目录删掉）。
  DRILL_BUSY = true;
  let tmp = '';
  const t0 = Date.now();
  // 每次真解包演练（不管是手动点还是定时任务 verifyall）都把结果记进 verified/failed：
  // 手动演练通过后不再被 verifyall 重复验，失败包也不会被当成没过期；同一包只保留一种结果。
  const record = (ok, text) => {
    if (ok) {
      const v = (DRILL_LAST.verified = DRILL_LAST.verified || []).slice();
      if (!v.includes(file)) v.push(file);
      DRILL_LAST.verified = v;
      if (Array.isArray(DRILL_LAST.failed)) DRILL_LAST.failed = DRILL_LAST.failed.filter(x => x !== file);
    } else {
      const f = (DRILL_LAST.failed = DRILL_LAST.failed || []).slice();
      if (!f.includes(file)) f.push(file);
      DRILL_LAST.failed = f;
      if (Array.isArray(DRILL_LAST.verified)) DRILL_LAST.verified = DRILL_LAST.verified.filter(x => x !== file);
    }
    DRILL_LAST = Object.assign({}, DRILL_LAST, { at: Date.now(), ok, text });
    saveDrill();
  };
  try {
    // 解包前先看条目：备份目录里如果被人塞进一个带 ../ 或绝对路径的 tar，直接解到临时目录
    // 就能把文件写到面板目录外面。演练只需要"能解开"，没理由给这种包任何机会。
    {
      const TARBIN0 = fs.existsSync(TAR_EXE) ? TAR_EXE : 'tar';
      const ls = await execFileP(TARBIN0, ['-tzf', zip], { encoding: 'utf8', maxBuffer: 4e7, timeout: 120000 });
      if (ls.err) {
        const msg = '解包前读清单失败：' + (ls.err.message || ls.err);
        record(false, msg);
        return { error: msg };
      }
      const unsafe = String(ls.out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
        .filter(n => path.isAbsolute(n) || /^[A-Za-z]:[\\/]/.test(n) || n.split(/[\\/]/).includes('..'));
      if (unsafe.length) {
        const msg = '备份包里有不安全路径（' + unsafe.slice(0, 3).join('、') + '），拒绝解包';
        record(false, msg);
        return { error: msg };
      }
    }
    tmp = path.join(ROOT, '_drill-' + Date.now());
    fs.mkdirSync(tmp, { recursive: true });
    const ex = await execFileP(fs.existsSync(TAR_EXE) ? TAR_EXE : 'tar', ['-xzf', zip, '-C', tmp], { timeout: 300000 });
    if (ex.err) { const msg = '解包失败：' + ex.err.message; record(false, msg); return { error: msg }; }
    // 解出来的结构有两种，都得认：
    // ① 现在打的包是"每个世界一个顶层目录"（world/、world_nether/…，因为按父目录分组 -C）；
    // ② 老包（以前那个 .bat）是 server\world\...。写死任一种都会让另一种"演练失败"，
    //    而演练失败的意思是"我以为有备份，其实从来没验过"。
    const foundWorlds = [];
    (function scan(d, depth) {
      if (depth > 4 || foundWorlds.length > 24) return;
      let es = [];
      try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      if (es.some(e => e.isFile() && e.name === 'level.dat')) { foundWorlds.push(d); return; }   // 是_world_就不往里钻（DIM/region 不算独立世界）
      for (const e of es) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'DIM-1' && e.name !== 'DIM1') scan(path.join(d, e.name), depth + 1);
    })(tmp, 0);
    if (!foundWorlds.length) {
      const msg = '解出来的目录里没有任何含 level.dat 的世界目录 —— 打包结构和预期不符，演练中止';
      record(false, msg);
      return { error: msg, dirs: (() => { try { return fs.readdirSync(tmp); } catch (e) { return []; } })() };
    }
    const wd = foundWorlds[0];
    const lvl = path.join(wd, 'level.dat');
    let info = null, lvlErr = '';
    try {
      const nbt = readNBT(lvl);
      const D = (nbt && nbt.root && nbt.root.Data) || null;   // readNBT 回的是 {name, root}，Data 在 root 下面
      if (!D) lvlErr = 'level.dat 解出来了但没有 Data 段';
      else info = { bytes: fs.statSync(lvl).size, name: (D.Version && D.Version.Name) || '', gameType: D.GameType, spawn: D.spawn ? D.spawn.pos : null,
        seed: D.WorldGenSettings ? String(D.WorldGenSettings.seed == null ? '' : D.WorldGenSettings.seed) : '' };
    } catch (e) { lvlErr = 'level.dat 解析失败：' + e.message; }
    // 逐个世界统计并加总（只报主世界的话，多世界包的"演练通过"是假的 —— 另外几个世界根本没看）
    const packList = foundWorlds.map(w => ({
      label: path.basename(w), mca: countBy(w, /\.mca$/, 4), dat: countBy(playerDataDir(w), /^[0-9a-fA-F-]{36}\.dat$/, 2)
    }));
    const mca = packList.reduce((t, x) => t + x.mca, 0), dat = packList.reduce((t, x) => t + x.dat, 0);
    const liveW = allWorldDirs();
    const liveList = liveW.map(w => ({ label: worldLabel(w), mca: countBy(w, /\.mca$/, 4), dat: countBy(playerDataDir(w), /^[0-9a-fA-F-]{36}\.dat$/, 2) }));
    const live = { mca: liveList.reduce((t, x) => t + x.mca, 0), dat: liveList.reduce((t, x) => t + x.dat, 0) };
    const secs = +((Date.now() - t0) / 1000).toFixed(1);
    const ok = !lvlErr && !!info && mca > 0;
    const text = ok
      ? file + ' 解包成功：' + packList.length + ' 个世界（' + packList.map(x => x.label + ' ' + x.mca + ' 区/' + x.dat + ' 档').join('，') + '）'
        + '；level.dat ' + info.bytes + ' 字节可解析' + (info.name ? '（版本 ' + info.name + '）' : '')
        + '；合计区块文件 ' + mca + ' 个（活世界 ' + live.mca + '），玩家档案 ' + dat + ' 份（活世界 ' + live.dat + '）'
        + (info.gameType !== undefined ? '，游戏类型 ' + info.gameType : '')
        + (info.spawn && info.spawn.length ? '，出生点 ' + info.spawn.map(x => Math.round(x)).join(',') : '')
        + '，用时 ' + secs + ' 秒'
      : file + ' 演练失败：' + (lvlErr || '没找到区块文件');
    // **合并**而不是整体替换：verifyall 轮询时靠 DRILL_LAST.verified/failed 记"哪些包验过"，
    // 整体替换会把上一包记的档蒸发掉（真跑闸门抓过：failed=[world-2] 在下一包替换后变 []）。
    record(ok, text);
    audit('panel', '恢复演练：' + text);
    // 失败也要带 error：verifyall 判 dr.error 才把它记进 failed —— 内部判失败、返回值却没 error 的话，
    // 轮询会把坏包当成验证通过（那等于给坏备份盖合格章）。
    const ret = { ok, file, seconds: secs, levelDat: info, levelErr: lvlErr, mca, dat, live, packList, liveList, text, tmpSize: dirSize(tmp, false) };
    if (!ok) ret.error = text;
    return ret;
  } finally {
    DRILL_BUSY = false;
    if (tmp) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { audit('deny', '演练临时目录没删掉：' + tmp + ' ' + e.message); }
  }
}

// ---- 事件流：把日志里的聊天/上下线/死亡/进度/卡顿，加上面板自己的指令台账，拼成一条时间线 ----
const FEED_PATTERNS = [
  ['说话', /^\[Not Secure\] \[([A-Za-z0-9_]{1,16})\] (.*)$/, ['who', 'text']],
  ['动作', /^\[Not Secure\] \* ([A-Za-z0-9_]{1,16}) (.*)$/, ['who', 'text']],
  ['上线', /^System chat: (\S+) joined the game$/, ['who']],
  ['下线', /^System chat: (\S+) left the game$/, ['who']],
  ['死亡', /^System chat: (\S+) (?:was [a-z].{2,60}|died|fell [a-z].{0,40}|blew up|drowned|suffocated|starved to death|went up in flames|hit the ground too hard|spun out of control|got old|disconnected)$/, ['who']],
  ['进度', /^System chat: (\S+) has made the advancement \[(.+)\]$/, ['who', 'text']],
  ['配方', /^System chat: (\S+) has made the following items? (.*)$/, ['who', 'text']],
  ['登录', /^([A-Za-z0-9_]{1,16})\[((?:[^\[\]]|\[[^\[\]]*\])*)\] logged in with entity id (\d+) at \(([^)]*)\)$/, ['who', 'addr', 'eid', 'pos']],
  ['断开', /^(\S+) lost connection: (.*)$/, ['who', 'text']],
  ['指令出错', /^Command exception: (\/.*)$/, ['text']],
  ['卡顿', /^Can't keep up! (.*)$/, ['text']]
  // 注：26.3 里"被管理员踢下线"没有专门的日志行 —— 实测踢人只会留下
  // `aud1 lost connection: Killed`，已经被上面的「断开」规则覆盖，所以不再放一条猜出来的「踢人」模板。
];
// 已知噪音一把尺：事件流与用量看板共用同一份名单，两边的数字才敢放在一起比。
// 每条都要写清"是谁发的、为什么不算故障" —— 加错一条就会把真问题藏起来，所以宁可窄不要宽。
const FEED_NOISE = [
  [/^Thread RCON Client/, '面板自己的 RCON 连接行'],
  [/^Tried to load unrecognized recipe/, '玩家带着仅客户端模组进服时刷的配方书假 ERROR'],
  [/^\[voicechat\]/, 'voicechat 的通道心跳'],
  [/^Removing data for block at position -?\d+ as it's older than \d+ days/, 'BlockHistory 定期清理过期方块记录（模组把它打在 ERROR 级）']
];
function feedNoise(msg) { const m = String(msg || ''); for (const row of FEED_NOISE) if (row[0].test(m)) return row[1]; return ''; }
function feedFromLogs(daysBack, limit) {
  const evts = [];
  const counts = {}; let sysOther = 0, scanned = 0;
  const groups = logScan(daysBack).groups;
  for (let gi = groups.length - 1; gi >= 0; gi--) {      // 从最新往旧走，攒够一屏就停
    const g = groups[gi];
    scanned += g.lines;
    const es = g.entries;
    for (let ei = es.length - 1; ei >= 0; ei--) {
      const e = es[ei];
      // 已知噪音（面板自己的 RCON 行、配方书假 ERROR、voicechat 心跳、BlockHistory 定期清理）不进事件流
      if (feedNoise(e.msg)) continue;
      let hit = null;
      for (const [kind, re, fields] of FEED_PATTERNS) {
        const m = e.msg.match(re);
        if (!m) continue;
        hit = { kind, at: e.at, lv: e.lv, who: '', text: '' };
        fields.forEach((f2, i) => { hit[f2] = m[i + 1]; });
        if (hit.who) hit.who = String(hit.who);
        break;
      }
      if (!hit && /^System chat: /.test(e.msg)) { hit = { kind: '公告', at: e.at, lv: e.lv, who: '', text: e.msg.slice(12) }; sysOther++; }
      if (!hit && (e.lv === 'ERROR' || /Exception|Failed|denied|kick|ban|illegal|Bad login/i.test(e.msg)))
        hit = { kind: '异常', at: e.at, lv: e.lv, who: '', text: e.msg.slice(0, 200) };
      if (hit) { counts[hit.kind] = (counts[hit.kind] || 0) + 1; evts.push(hit); }
      for (const mm of (e.more || [])) if (/^(Caused by|\tat )/.test(mm) && hit && hit.kind === '异常' && !hit.stack) hit.stack = mm.slice(0, 160);
    }
    if (evts.length > (limit || 400) * 6) break;
  }
  evts.sort((a, b) => b.at - a.at);
  return { events: evts.slice(0, limit || 400), counts, scanned, sysOther };
}
// ---- 用量看板（3.31，借 NewAPI 后台「数据看板」那一屏）----
// 一张表回答"这些天谁在用、用在什么上"：同一份数据按 事件类型 / 玩家 / 天 三种切法聚合。
// 分类一律走 FEED_PATTERNS —— 和「聊天与指令」事件流同一把尺，否则两屏的数字迟早对不上。
// 只读日志、不发任何指令；窗口上限 30 天（再多要翻几十兆 gz，代价不值）。
// 噪音过滤和事件流保持一致：面板自己的 RCON 连接行、纯客户端配方书的假 ERROR、voicechat 刷屏都不算事件，
// 但要**单独计数回出去** —— 不说破的话，"这一屏怎么比日志少一大截"就又变成一个谜。
const BOARD_MAX_DAYS = 30, BOARD_TOP = 60;
const BOARD_CHAT = /^(说话|动作|进度|配方|公告)$/;
const BOARD_JOIN = /^(上线|下线|登录|断开)$/;
const BOARD_ERR = /^(异常|指令出错|卡顿)$/;
function boardOf(daysBack) {
  const days = Math.min(Math.max(+daysBack || 7, 1), BOARD_MAX_DAYS);
  const from = Date.now() - days * 86400000;
  const scan = logScan(days + 1);
  const perEvent = new Map(), perPlayer = new Map(), perDay = new Map();
  let linesIn = 0, matched = 0, noise = 0, noTime = 0;
  const noiseKinds = {};   // 噪音按"是谁发的"分开报数：只说"藏了 3.8 万行"和说清"其中 2.4 万是 BlockHistory 清库"是两件事
  const dkOf = t => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  for (const g of scan.groups) {
    for (const e of g.entries) {
      if (!e.at) { noTime++; continue; }   // 认不出时间戳的行既不进窗口也不该装作不存在：单独报数
      if (e.at < from) continue;
      linesIn++;
      const whyNoise = feedNoise(e.msg); if (whyNoise) { noise++; noiseKinds[whyNoise] = (noiseKinds[whyNoise] || 0) + 1; continue; }
      let kind = '', who = '';
      for (const row of FEED_PATTERNS) {
        const m = e.msg.match(row[1]); if (!m) continue;
        kind = row[0]; let w = '';
        row[2].forEach((f2, i) => { if (f2 === 'who') w = m[i + 1]; });
        who = w || ''; break;
      }
      if (!kind && /^System chat: /.test(e.msg)) kind = '公告';
      if (!kind && (e.lv === 'ERROR' || /Exception|Failed|denied|kick|ban|illegal|Bad login/i.test(e.msg))) kind = '异常';
      if (!kind) continue;
      matched++;
      perEvent.set(kind, (perEvent.get(kind) || 0) + 1);
      const dk = dkOf(e.at);
      const d = perDay.get(dk) || { day: dk, events: 0, players: new Set(), chat: 0, join: 0, death: 0, err: 0 };
      perDay.set(dk, d); d.events++;
      if (BOARD_CHAT.test(kind)) d.chat++;
      if (BOARD_JOIN.test(kind)) d.join++;
      if (kind === '死亡') d.death++;
      if (BOARD_ERR.test(kind)) d.err++;
      if (who) {
        const key = String(who).toLowerCase();
        d.players.add(key);
        const pp = perPlayer.get(key) || { name: who, total: 0, byKind: {}, lastAt: 0, firstAt: 0, days: new Set() };
        perPlayer.set(key, pp);
        pp.total++; pp.byKind[kind] = (pp.byKind[kind] || 0) + 1; pp.days.add(dk);
        // 名字大小写以最后一次为准：离线服按名字认人，同一个人的大小写变体要合并成一个（UUID 才分得出，这里只有文本）
        pp.name = e.at >= pp.lastAt ? who : pp.name;
        if (e.at > pp.lastAt) pp.lastAt = e.at;
        if (!pp.firstAt || e.at < pp.firstAt) pp.firstAt = e.at;
      }
    }
  }
  const players = [...perPlayer.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const cut = players.length > BOARD_TOP ? players.length - BOARD_TOP : 0;
  return {
    from, to: Date.now(), days, maxDays: BOARD_MAX_DAYS,
    events: [...perEvent.entries()].map(x => ({ kind: x[0], n: x[1] })).sort((a, b) => b.n - a.n),
    players: players.slice(0, BOARD_TOP).map(p => ({
      name: p.name, total: p.total, chat: (p.byKind['说话'] || 0) + (p.byKind['动作'] || 0),
      logins: (p.byKind['登录'] || 0) + (p.byKind['上线'] || 0), deaths: p.byKind['死亡'] || 0,
      errs: (p.byKind['异常'] || 0) + (p.byKind['指令出错'] || 0) + (p.byKind['卡顿'] || 0),
      activeDays: p.days.size, lastAt: p.lastAt, firstAt: p.firstAt, byKind: p.byKind
    })),
    playerCount: players.length, playerCut: cut,
    byDay: [...perDay.values()].sort((a, b) => a.day < b.day ? -1 : 1)
      .map(d => ({ day: d.day, events: d.events, players: d.players.size, chat: d.chat, join: d.join, death: d.death, err: d.err })),
    totals: { linesIn, matched, noise, noTime, noiseKinds },
    logFiles: scan.files.length, logLines: scan.rawLines
  };
}
function cachedBoard(days) { return memo('board:' + days, 60000, () => boardOf(days)); }
function ledgerFeed(limit, includeAuto) {
  const out = [];
  let skipped = 0;
  try {
    const files = fs.readdirSync(LEDGER_DIR).filter(f => /\.jsonl$/.test(f)).sort().reverse().slice(0, 3);
    for (const f of files) {
      const lines = fs.readFileSync(path.join(LEDGER_DIR, f), 'utf8').split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0 && out.length < (limit || 200); i--) {
        try {
          const j = JSON.parse(lines[i]);
          // 面板自己的定时轮询（list、scoreboard players get…）每几秒一条，不藏掉的话真正有意思的
          // 管理员指令会被淹掉；它仍然全量存在台账里，只是默认不混进事件流。
          if (!includeAuto && j.src === '面板内部') { skipped++; continue; }
          out.push({ kind: '面板指令', at: j.at, who: j.who || '', text: j.cmd, out: j.out, err: j.err, ms: j.ms, src: j.src });
        } catch (e) {}
      }
    }
  } catch (e) {}
  out.sort((a, b) => b.at - a.at);
  return { events: out.slice(0, limit || 200), skipped };
}

// ---- 物品贴图/中文名（panel/build-item-assets.js 生成，运行时不依赖 E 盘） ----
const ASSET_DIR = path.join(__dirname, 'item-assets');
// 发给浏览器的物品库：先把"长得像物品 id 但其实不是"的键剔掉（模型面名 enhanced_quarries:quarry/front、
// 原版 lang 子命名空间 modifiers:head / canUse:unknown / spawn_egg:* 等）。
// 在出口这里筛一次，比让每个前端各自猜可靠，顺带把 payload 缩掉一截。
const META_ITEM_RE = /^[a-z0-9_.-]+:[a-z0-9_.-]+$/;
const META_VER = 4;                 // 出口裁剪逻辑的版本号，改上面的筛法就 +1（ETag 会跟着变，浏览器才拿不到旧缓存）
const META_BAD_NS = new Set(['modifiers', 'canUse', 'spawn_egg', 'op_block_warning', 'item_group', 'death',
  'entity', 'block', 'item', 'enchantment', 'filled_map', 'upgrade', 'default', 'options', 'pack']);
const isItemId = id => META_ITEM_RE.test(id) && !META_BAD_NS.has(String(id).split(':')[0]);
function itemMeta() {
  return memo('itemmeta', 30000, () => {
    const m = json(path.join(ASSET_DIR, 'meta.json'), { tex: {}, cube: {}, cn: {}, counts: {} });
    const tex = {}, cube = {}, cn = {}, en = {};
    for (const k of Object.keys(m.tex || {})) if (isItemId(k)) tex[k] = m.tex[k];
    for (const k of Object.keys(m.cube || {})) if (isItemId(k)) cube[k] = m.cube[k];
    for (const k of Object.keys(m.cn || {})) if (!k.includes(':') ? /^enchantment\./.test(k) : isItemId(k)) cn[k] = m.cn[k];
    for (const k of Object.keys(m.en || {})) if (isItemId(k)) en[k] = m.en[k];
    // enchantment.* 要留着：背包浮窗要把附魔 id 翻成中文
    return Object.assign({}, m, { tex, cube, cn, en });
  });
}

function scanVisits(daysBack) {
  const scan = logScan(daysBack), files = scan.files;
  // 玩家名来自日志，可以是 __proto__ / constructor 这类内置属性名：普通对象下标读写会把它们当原型链，
  // 导致访客记录被算到 Object.prototype 上（甚至污染全局）。这里统一用无原型表。
  const byName = Object.create(null);
  let lines = 0, suspicious = [], rejected = [];
  // 真实 IP 现在可通过 PROXY protocol（HAProxyCompat/Paper）生效，不能再把所有来源都当成 127.0.0.1 穿透；
  // 这里只记录当前真实 IP 是否启用，具体告警按每条登录日志的实际来源地址判断。
  let riState = null;
  try { if (typeof realIpStatus === 'function') riState = realIpStatus(); } catch (e) { riState = null; }
  const realIpOn = !!(riState && riState.enabled);
  // 在线时长的算法：logged in 开一个会话，lost connection / left the game 收一个会话。
  // 崩溃或直接 kill 进程不会有断开行，所以看到"启动完成"标记时，把还挂着的老会话在启动时刻强制收尾 ——
  // 不然时长会一路加到"现在"，一个人能算出几十天。
  const open = Object.create(null); let bootAt = 0;
  const dayKey = ms => { const d = new Date(ms); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
  // 跨天的会话要按本地 0 点切开归到各自那天，整段算到开始那天的话"通宵"会让前一天虚高、后一天为 0
  const spanDays = (e, from, to) => {
    let cur = from;
    while (cur < to) {
      const d = new Date(cur);
      const end = Math.min(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(), to);
      const k = dayKey(cur);
      e.byDay[k] = (e.byDay[k] || 0) + (end - cur);
      cur = end;
    }
  };
  const closeSess = (key, t) => {
    const s = open[key]; if (s === undefined) return;
    delete open[key];
    const e = byName[key]; if (!e || !(t > s)) return;
    e.onlineSec += t - s; e.closedSec += t - s; e.sessions++; spanDays(e, s, t);
  };
  const BADCONN = /(?:Failed login|Bad login|failed to verify|refusing|Rejected|disconnect.*reason|Encountered an issue when handling|unexpected packet)/i;
  const ops = json(path.join(SERVER_DIR, 'ops.json'), []).map(o => String(o.name).toLowerCase());
  // 日志里的来源地址形如 /127.0.0.1:1234 或 /[::1]:1234：以前统一 split(':')[0]，IPv6 会被截成 "["。
  const addrIp = raw => {
    let s = String(raw || '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (s.startsWith('[')) { const k = s.indexOf(']'); return k > 1 ? s.slice(1, k) : s; }
    const c = s.indexOf(':');
    return c > 0 && s.indexOf(':', c + 1) < 0 ? s.slice(0, c) : s;
  };
  // 吃共享索引里解析好的行：`e.msg` 是去掉时间头之后的正文，`e.at` 已经是毫秒时间戳
  const feed = (es) => {
    for (const e of es) {
      const line = e.msg, t = e.at;
      if (!t) continue;
      if (/^Done \([\d.]+s\)!/.test(line)) {
        bootAt = t;
        for (const k of Object.keys(open)) closeSess(k, t);
        continue;
      }
      let m = line.match(/^([A-Za-z0-9_]{2,16})\[((?:[^\[\]]|\[[^\[\]]*\])*)\] logged in with entity id (\d+)/);
      if (m) {
        const name = m[1], addr = m[2];
        const local = addr === 'local';
        const ip = local ? '' : addrIp(addr);
        const lk = name.toLowerCase();
        const rec = byName[lk] || (byName[lk] = { name, joins: 0, leaves: 0, local: 0, remote: 0, ips: Object.create(null), first: t, last: t, lastReason: '', onlineSec: 0, closedSec: 0, sessions: 0, byDay: {} });
        rec.joins++; rec[local ? 'local' : 'remote']++; if (ip) rec.ips[ip] = (rec.ips[ip] || 0) + 1;
        rec.first = Math.min(rec.first || t, t); rec.last = Math.max(rec.last, t);
        open[lk] = t;
        if (!local && ops.indexOf(lk) >= 0) {
          const ipN = String(ip || '').replace(/^::ffff:/i, '');
          const loop = /^127\./.test(ipN) || ipN === '::1' || ipN === '0:0:0:0:0:0:0:1';
          const why = loop
            ? (realIpOn
              ? '回环地址：真实 IP 转发已启用，但这条日志仍是回环（可能是旧日志或 PROXY 头未生效），请核对是否本人'
              : '回环地址：真实 IP 转发尚未确认生效，穿透连接可能显示回环地址，请核对是否本人')
            : '非回环地址，请按来源 IP 核对是否本人';
          suspicious.push({ at: t, name, addr, ip, loop, why });
        }
        continue;
      }
      m = line.match(/^([A-Za-z0-9_]{2,16}) lost connection: (.*)$/);
      if (m) {
        const rec = byName[m[1].toLowerCase()];
        if (rec) { rec.leaves++; rec.last = Math.max(rec.last, t); rec.lastReason = m[2].trim().slice(0, 90); }
        closeSess(m[1].toLowerCase(), t);
        continue;
      }
      m = line.match(/^System chat: ([A-Za-z0-9_]{2,16}) left the game/);
      if (m) { closeSess(m[1].toLowerCase(), t); continue; }
      if (BADCONN.test(line)) rejected.push({ at: t, text: line.slice(0, 160) });
      // 堆栈/续行以前是当普通行扫的，现在被并进 e.more 了 —— 拒绝类信息常出现在异常续行里，补扫一遍
      else for (const extra of (e.more || [])) if (BADCONN.test(extra)) { rejected.push({ at: t, text: extra.slice(0, 160) }); break; }
    }
  };
  for (const g of scan.groups) { lines += g.lines; feed(g.entries); }
  // 扫完还挂着的会话：只有开始时间不早于本段日志最后一次"启动完成"的，才可能真的还在服里；
  // 更早的那些属于上一个进程（没写断开行），上面已经被收尾了，这里绝不给它们补时长。
  const now = Date.now();
  for (const k of Object.keys(open)) {
    const e = byName[k]; if (!e) continue;
    e.openSince = open[k];
    if (bootAt && open[k] >= bootAt) { e.onlineSec += now - open[k]; spanDays(e, open[k], now); e.onlineNow = true; }
  }
  return {
    files: files.map(f => path.basename(f.p)), lines, bootAt: bootAt || null,
    visitors: Object.values(byName).map(v => ({
      ...v,
      avgSec: v.sessions ? Math.round((v.closedSec || 0) / v.sessions / 1000) : 0,
      onlineSec: Math.round(v.onlineSec / 1000),
      byDay: Object.entries(v.byDay || {}).reduce((o, [k, ms]) => (o[k] = Math.round(ms / 1000), o), {}),
      kind: v.remote > 0 ? (v.local > 0 ? 'both' : 'remote') : 'local',
      ipList: Object.keys(v.ips),
      joinText: Object.entries(v.ips).map(([k, n]) => k + '×' + n).join(', ')
    })).sort((a, b) => b.last - a.last),
    suspicious, rejected: rejected.slice(-40),
    opNames: ops,
    realIp: riState
      ? { enabled: realIpOn, method: riState.method || '', mode: riState.mode || '', kindLabel: riState.kindLabel || '' }
      : { enabled: false, method: '', mode: '', kindLabel: '' }
  };
}

function lagCount() {
  let fd;
  try {
    fd = fs.openSync(LOG, 'r'); const st = fs.fstatSync(fd);
    const size = Math.min(st.size, 800000); const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size);
    return (buf.toString('utf8').match(/Can't keep up/g) || []).length;
  } catch (e) { return -1; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
}

// 带缓存的取数入口：状态/概览页只调这些，不直接调裸函数
function cachedSnapshots() { return memo('snap', 40000, snapshots); }
function cachedMods() { return memo('mods', 120000, mods); }
function cachedCrashes() { return memo('crash', 180000, crashes); }
function cachedZipBackups() { return memo('zip', 180000, zipBackups); }
function cachedLag() { return memo('lag', 40000, lagCount); }
// 磁盘分析的数字：只有一个来源，请求路径和后台预热都调它（以前两处各写一遍，加一项很容易只改一边）
const SIZE_TTL = 180000;
let sizeRefreshing = null, sizeGen = 0;
function sizeFields(both) {
  // BlockHistory 的记录库在 mods/ 下，默认配置永不清理，必须一起盯着
  const bh = path.join(SERVER_DIR, 'mods', 'blockhistory');
  return {
    worldMB: Math.round((both.total - both.git) / 1048576),
    worldTotalMB: Math.round(both.total / 1048576),
    modCount: cachedMods().length,
    clientModCount: clientModCount(),
    bhMB: Math.round(dirSize(bh, false) / 1048576)
  };
}
function sizeSnapshot() {
  const w = path.join(SERVER_DIR, readProps()['level-name'] || 'world');
  const both = dirSizeBoth(w);
  return sizeFields(both);
}
// 500 MB 级的世界树同步遍历一次约 1.7 秒：放到预热/缓存过期路径上会把整个面板的轮询和按钮一起冻住。
// 改为分片异步遍历（walkSizeAsync，每批 64 个 stat 后让出事件循环），结果与同步口径一致。
function sizeRefreshKick() {
  if (sizeRefreshing) return sizeRefreshing;
  const c = MEMO.size;
  if (c && c.val && Date.now() - c.at < SIZE_TTL) return Promise.resolve(c.val);
  const gen = sizeGen;
  const run = (async () => {
    try {
      const w = path.join(SERVER_DIR, readProps()['level-name'] || 'world');
      const val = sizeFields(await walkSizeAsync(w));
      if (gen === sizeGen) memoPut('size', val, SIZE_TTL);
      return val;
    } catch (e) { return null; }
    finally { if (gen === sizeGen) sizeRefreshing = null; }
  })();
  sizeRefreshing = run;
  return run;
}
function cachedWorldSizes() {
  const c = MEMO.size;
  if (c && Date.now() - c.at < SIZE_TTL) return c.val;
  // 已有旧值就先回旧值、后台分片重算；只有进程刚起还没算过时才同步兜底一次。
  if (c && c.val) { sizeRefreshKick(); return c.val; }
  const val = sizeSnapshot();
  memoPut('size', val, SIZE_TTL);
  return val;
}
// ---- 后台预热：把贵的事实现在算好，请求路径上一律命中缓存 ----
// 实测这三样都是同步阻塞的：git for-each-ref 90ms、世界目录两遍 dirSize 78ms、netstat 50ms。
// 以前它们的缓存 TTL（20/60/8 秒）比页面 15 秒的状态轮询还短，等于每次刷新都现场重算一遍。
// 现在改成后台按节奏刷新 + 请求只读缓存；没人看面板时刷新节奏自动放慢。
function memoPut(key, val, ttlMs) { MEMO[key] = { at: Date.now(), val, ttl: ttlMs || 60000 }; }
let warmTimer = 0, warming = false, warmKickPending = false;
// 每一项各占一个宏任务 + 各有各的节奏。原来六项挤在一个 tick 里连着跑（git 起子进程 + 世界目录递归 stat + netstat），
// 事件循环整段被堵住 —— 实测 /api/status 中位数 4ms，但会被顶到 422ms；拆成一项一个宏任务后 p90 从 58ms 降到 8ms，
// 剩下那次 400ms 是"世界目录两遍递归 stat"（size）—— 它一分钟也变不了多少，所以按各自的节奏跑，不必 12 秒全算一遍。
const WARM = [
  ['listen', 25000, () => { listenAddrs(); }],
  ['snap', 40000, () => { memoPut('snap', snapshots()); }],
  ['lag', 40000, () => { memoPut('lag', lagCount()); }],
  ['crash', 180000, () => { memoPut('crash', crashes()); }],
  ['zip', 180000, () => { memoPut('zip', zipBackups()); }],
  ['size', 60000, () => { sizeRefreshKick(); }],
  // 完整性扫描（对所有 mod jar 算 SHA1 指纹）是巡检报告里最重的一项，却一直没进预热清单 ——
  // 于是冷报告每次都现场把整包 mod 重算一遍指纹（自检那条 ~2.6s 慢端点就是它）。
  // 和 size/snap/crash/zip 同待遇：后台按 2 分钟节奏算好，报告与"模组一致性"页直接命中缓存。
  ['integrity', 120000, () => { memoPut('integrity', modIntegrity()); }],
  // 磁盘分析：节奏必须短于 DISK_TTL（5 分钟），否则缓存一过期就轮到请求路径现场重算。
  // 它自己是异步分片的（diskKick → walkSizeAsync），放进预热圈不会堵住事件循环。
  ['disk', 240000, () => { diskKick(); }]
];
const warmAt = {};
function warmOnce() {
  if (warming) return;
  if (warmTimer) { clearTimeout(warmTimer); warmTimer = 0; }
  warming = true;
  let i = 0;
  const step = () => {
    while (i < WARM.length) {
      const [k, every, fn] = WARM[i++];
      if (Date.now() - (warmAt[k] || 0) < every) continue;      // 没到自己的节奏就跳过
      warmAt[k] = Date.now();
      try { fn(); } catch (e) {}
      setTimeout(step, 0); return;                                // 一项一个宏任务，别把循环堵死
    }
    warming = false;
    // 没人看面板时这些值没人在读，5 分钟走一圈就够了。
    warmTimer = setTimeout(warmOnce, panelWatched() ? 12000 : 300000);
  };
  step();
}
warmTimer = setTimeout(warmOnce, 1500);

// ---- 备份 ----
// FastBack 把快照存成 refs/heads/gJfg/<时间戳>。只认"末段是时间戳"的 ref ——
// 万一这个世界仓库里出现了别的分支（手工建的、或以后 FastBack 换前缀），
// 清理逻辑绝不能把它当最旧快照删掉。
const SNAP_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;
// FastBack 是**每个世界一个 git 仓库**（world/、world_nether/…各一份 .git）。
// 只认主世界会让多世界服的"快照数"看着像 6 份，其实另外几个世界一份都没备 —— 恢复时才发现。
// 但 git 起子进程是**同步阻塞**的（实测一次 90ms），世界越多就越堵：所以每个世界的结果单独缓存，
// 一轮最多刷 3 个，没轮到就用上次的结果并标 stale —— 数字最多旧一分多钟，事件循环不会被一串 git 卡住。
const SNAPC = new Map();
const SNAP_TTL = 90000, SNAP_PER_CALL = 3;
function snapshotRepos(force) {
  const g = gitBin(); if (!g || !SERVER_DIR) return [];
  const primLow = path.resolve(worldDir()).toLowerCase();
  const out = [];
  let budget = force ? 1e9 : SNAP_PER_CALL;
  for (const dir of allWorldDirs()) {
    // SERVER_DIR 没配上时 path.join('', 'world') 是个**相对路径**，git 会报 "cannot change to 'world'"；
    // 而 execFileSync 不接 stdio 的话子进程 stderr 默认直接透到面板自己的日志里，
    // 于是每次采样都往面板输出里灌一坨外来文本（在 Windows 外面套 cmd 时还会混进 GBK 乱码）。
    try { if (!fs.existsSync(path.join(dir, '.git'))) continue; } catch (e) { continue; }
    const base = { dir, label: worldLabel(dir), primary: dir.toLowerCase() === primLow };
    const c = SNAPC.get(dir);
    if (!force && c && Date.now() - c.at < SNAP_TTL) { out.push(Object.assign(base, { refs: c.refs, stale: false })); continue; }
    if (!force && budget <= 0) { out.push(Object.assign(base, { refs: c ? c.refs : [], stale: true })); continue; }
    budget--;
    try {
      const o = cp.execFileSync(g, ['-C', dir, 'for-each-ref', 'refs/heads', '--format=%(refname)'],
        { encoding: 'latin1', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const refs = String(o).split(/\r?\n/).filter(Boolean).filter(r => SNAP_RE.test(r.split('/').pop()));
      SNAPC.set(dir, { at: Date.now(), refs });
      out.push(Object.assign(base, { refs, stale: false }));
    } catch (e) { /* 这个世界的仓库读不动（git 没装/权限），别的照旧 */ }
  }
  return out;
}
function snapshotRefs() {
  let all = [];
  for (const r of snapshotRepos()) all = all.concat(r.refs);
  return all;
}
// 保留上限按"每个世界仓库"算：多世界服各 4 份合计 8 份时，每个仓库都还没超 6，
// 不能拿总数去触发自动清理/安全告警（界面和 gitPrune 都是每个世界保留 6 份）。
function snapReposOver(repos, keep) {
  const k = keep == null ? 6 : keep;
  return (Array.isArray(repos) ? repos : []).filter(r => r && Array.isArray(r.refs) && r.refs.length > k);
}
function snapshots() {
  // 多世界时 snapshotRefs() 是按仓库顺序拼接的，跨世界并不有序；不排序的话
  // "最近快照"/lastSnapshot 只会拿到最后一个世界的最后一条，而不是全局最新。
  // 快照名固定是 YYYY-MM-DD_HH-MM-SS（SNAP_RE 已卡死），字典序即时间序。
  return snapshotRefs().map(r => r.split('/').pop()).sort();
}
// FastBack 的 `backup prune` 经 RCON 执行是哑的（一条输出都没有，也不会真的删），
// 所以保留上限由面板直接对着 git ref 来做，再用 git lfs prune 回收真正的磁盘。
function gitBin() {
  if (GITBIN !== undefined) return GITBIN;
  // 那两个绝对路径只是 Windows 上 PATH 里没有 git 时的兜底，Linux/macOS 上根本不该去试
  const cands = process.platform === 'win32'
    ? ['git', 'C:/Program Files/Git/cmd/git.exe', 'C:/Program Files/Git/bin/git.exe'] : ['git'];
  for (const c of cands) {
    try {
      cp.execFileSync(c, ['--version'], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 6000, windowsHide: true });
      GITBIN = c; return c;
    } catch (e) {}
  }
  GITBIN = null; return null;
}
// 只回一个"git"字面量不算证据：PATH 里那颗可能是坏壳。把 --version 的输出一起回出来，
// 界面上就能区分"找到了并且真跑得起来"和"只是 PATH 里有这个名字"。
// 但**不许为了拿版本号把面板冻住**：同步 spawn 实测 100ms 级（3.11 就为盘符扫描栽过一次），
// 所以这里异步问一次、缓存住，第一趟先回空 —— 界面上版本号晚一拍出现，比整站卡一下好。
let GITVER = '', GITVER_DONE = false, GITVER_RUN = false;
function gitVersion() {
  if (GITVER_DONE) return GITVER;
  const g = gitBin();
  if (!g) { GITVER_DONE = true; return GITVER = ''; }
  if (!GITVER_RUN) {
    GITVER_RUN = true;
    try {
      cp.execFile(g, ['--version'], { encoding: 'utf8', timeout: 6000, windowsHide: true }, (err, so) => {
        GITVER_DONE = true;
        GITVER = err ? '' : String(so || '').trim().replace(/^git version\s*/, '');
      });
    } catch (e) { GITVER_RUN = false; GITVER_DONE = true; GITVER = ''; }
  }
  return '';
}
// 外部命令一律走 execFile + 参数数组（异步）。以前用 execSync 拼字符串：`git gc` 的超时给到 600 秒、
// `tar -tzf` 给到 120 秒，那段时间整个 Node 事件循环是停的 —— 面板所有轮询排队，页面看起来像死了，
// 而游戏服的 RCON 心跳也一起卡住。参数数组化还顺带去掉了 shell 拼接（文件名不再进命令行解析）。
function execFileP(cmd, args, opts) {
  return new Promise(resolve => {
    cp.execFile(cmd, args, Object.assign({ encoding: 'utf8', windowsHide: true }, opts || {}),
      (err, so, se) => resolve({ err, out: String(so || ''), errOut: String(se || '') }));
  });
}
const TAR_EXE = (process.env.SystemRoot || 'C:\\Windows') + '\\System32\\tar.exe';
async function gitPrune(keep) {
  const g = gitBin();
  if (!g) return '这台机器上找不到 git.exe，快照清理做不了（FastBack 依赖它）。';
  const repos = snapshotRepos(true);   // 用户主动点清理：要准，不能拿一分多钟前的缓存
  if (!repos.length) return '没找到任何世界的 FastBack 仓库（world*/.git），没什么可清理。';
  const byTime = (a, b) => { const x = a.split('/').pop(), y = b.split('/').pop(); return x < y ? -1 : x > y ? 1 : 0; };
  const parts = [];
  for (const rp of repos) {
    const dir = rp.dir;
    const full = rp.refs.slice();                // 只挑末段是时间戳的 ref，见 SNAP_RE
    full.sort(byTime);
    if (full.length <= keep) { parts.push(rp.label + ' ' + full.length + ' 份，没超过 ' + keep + ' 份'); continue; }
    const sizeBefore = dirSize(path.join(dir, '.git'), false);
    const dead = full.slice(0, full.length - keep);
    const msgs = [];
    for (const r of dead) {
      const x = await execFileP(g, ['-C', dir, 'update-ref', '-d', r], { timeout: 30000 });
      if (x.err) msgs.push('删 ' + r.split('/').pop() + ' 失败: ' + x.err.message);
    }
    await execFileP(g, ['-C', dir, 'reflog', 'expire', '--expire=now', '--all'], { timeout: 120000 });
    const gc = await execFileP(g, ['-C', dir, 'gc', '--prune=now'], { timeout: 600000 });
    if (gc.err) msgs.push('git gc 失败: ' + gc.err.message);
    const lf = await execFileP(g, ['-C', dir, 'lfs', 'prune'], { timeout: 600000 });
    const lfs = lf.err ? '（git lfs prune 没跑成，LFS 占的空间还在）' : lf.out.replace(/\s+/g, ' ').slice(0, 100);
    const after = dirSize(path.join(dir, '.git'), false);
    parts.push(rp.label + '：删掉 ' + dead.length + ' 份最旧快照（' + dead.map(x => x.split('/').pop()).join(' ') + '），'
      + '.git ' + Math.round(sizeBefore / 1048576) + 'MB→' + Math.round(after / 1048576) + 'MB'
      + (msgs.length ? ' 问题：' + msgs.join('；') : '') + ' ' + lfs);
  }
  return parts.join(' ｜ ');
}
// tar.gz 整包：两个系统都在面板进程里直接起 tar（Windows 用自带的 System32\tar.exe = bsdtar）。
// 排除规则两边一致 —— session.lock 被服务端独占（bsdtar 撞上会整个失败），
// world/.git 里已经是 FastBack 自己的快照，别再往包里塞一份。
const ZIP_KEEP = 6;
function backupKeepN() {
  try { const n = Math.round(Number(CFG && CFG.backupKeep)); return Number.isFinite(n) && n >= 1 && n <= 50 ? n : ZIP_KEEP; }
  catch (e) { return ZIP_KEEP; }
}
function logKeepN() {
  try { const n = Math.round(Number(CFG && CFG.logKeep)); return Number.isFinite(n) && n >= 1 && n <= 100 ? n : 5; }
  catch (e) { return 5; }
}
function stampTs(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
function zipBackupMeta(file) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, file + '.json'), 'utf8').replace(/^\uFEFF/, ''));
    return (j && typeof j === 'object' && !Array.isArray(j)) ? j : {};
  } catch (e) { return {}; }
}
function zipTrimPlan() {
  const keep = backupKeepN();
  let list = [];
  try { list = fs.readdirSync(BACKUP_DIR).filter(f => /^world-\d{8}-\d{6}\.tar\.gz$/.test(f)).sort(); } catch (e) { return { keep, total: 0, locked: 0, unlocked: 0, files: [] }; }
  // 只认这一种文件名形状：备份目录里手工放的东西、别的工具做的包一律不碰。
  // 带 locked:true 的备份是用户点名保护的：不占"未锁定保留最近 N 份"的名额，自动清理永远跳过它。
  // N 来自保留策略 backupKeep（默认 6，可在「备份」页修改）。
  const unlocked = list.filter(f => !zipBackupMeta(f).locked);
  return { keep, total: list.length, locked: list.length - unlocked.length, unlocked: unlocked.length,
    files: unlocked.slice(0, Math.max(0, unlocked.length - keep)) };
}
function trimOldZips() {
  const plan = zipTrimPlan();
  let n = 0;
  for (const f of plan.files) {
    let gone = false;
    try { fs.unlinkSync(path.join(BACKUP_DIR, f)); gone = true; n++; }
    catch (e) { if (e && e.code === 'ENOENT') gone = true; }
    // 包真的删掉了才清清单：删包失败（被杀软/备份进程占用）时如果先把 .json 删了，
    // 备注/锁定元数据就丢了，下次重试还会把它当无主侧车。
    if (gone) { try { fs.unlinkSync(path.join(BACKUP_DIR, f + '.json')); } catch (e) {} }
  }
  return n;
}
let ZIP_BUSY = false;
async function backupZipNow() {
  if (ZIP_BUSY) return 'BACKUP_FAILED 已经有一轮整包备份在跑，等它结束再点（同时打两个包会把同一个 tar 写坏）';
  ZIP_BUSY = true;
  try { return await backupZipNowInner(); }
  finally { ZIP_BUSY = false; }
}
async function backupZipNowInner() {
  // tar.gz 整包：**把所有世界一起打**，两个系统走同一套代码。
  // 以前 Windows 分支 shell 出去调 backup-now.bat —— 那个 .bat 既没打进发布包（Windows 用户点这个按钮必坏），
  // 又把 server\world 写死（换目录、换 level-name、多世界全都只备到主世界 = 恢复时其它世界凭空消失）。
  const TARBIN = process.platform === 'win32' ? TAR_EXE : 'tar';
  const worlds = allWorldDirs().filter(d => { try { return isWorldDir(d); } catch (e) { return false; } });
  if (!SERVER_DIR || !worlds.length) return 'BACKUP_FAILED 找不到任何世界目录（含 level.dat 的那一层），请在「设置」页把 serverDir / 主世界目录指对';
  // 归档条目是相对父目录的裸目录名；两个世界同名（world/ 与 worlds/world/，或两个 extraWorldDirs
  // 都以 world 结尾）会互相覆盖，恢复时少一个世界。宁可不打，也不产出静默残缺的备份。
  const byName = new Map();
  for (const w of worlds) {
    const nm = path.basename(w);
    if (byName.has(nm) && byName.get(nm) !== w)
      return 'BACKUP_FAILED 有两个世界目录同名（' + nm + '：' + byName.get(nm) + ' 和 ' + w + '），整包备份会互相覆盖；'
        + '请先在设置页给其中一个改名/排除，再备份';
    byName.set(nm, w);
  }
  try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch (e) {}
  // 文件名只到秒：同一秒内连做两次备份会撞名，后一次 tar 直接把前一个合法包覆盖掉（校验失败时还会把它删掉）。
  // 撞名就顺延一秒找空位，保持 world-YYYYMMDD-HHMMSS 的原格式（trimOldZips / listZipBackups 都只认这个形状）。
  let stampD = new Date(), out = '', pickedOut = false;
  for (let i = 0; i < 120; i++) {
    out = path.join(BACKUP_DIR, 'world-' + stampTs(stampD) + '.tar.gz');
    if (!fs.existsSync(out) && !fs.existsSync(out + '.json')) { pickedOut = true; break; }
    stampD = new Date(stampD.getTime() + 1000);
  }
  if (!pickedOut) return 'BACKUP_FAILED 备份文件名一直撞名（同一秒内已有太多同名包），先清理旧备份再试';
  // 按父目录分组，每组一个 -C，条目名保持相对 —— 解包时才能原样放回原位
  const args = ['--exclude', '.git', '--exclude', 'session.lock', '--exclude', 'session.lock.recovery', '-czf', out];
  const byParent = new Map();
  for (const w of worlds) {
    const p = path.dirname(w), nm = path.basename(w);
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(nm);
  }
  for (const [p, names] of byParent) { args.push('-C', p); for (const n of names) args.push(n); }
  const r = await execFileP(TARBIN, args, { timeout: 900000, maxBuffer: 4e6 });
  if (r.err) { try { fs.unlinkSync(out); } catch (e) {} return 'BACKUP_FAILED ' + (r.err.message || String(r.err)) + ' ' + String(r.errOut).replace(/\s+/g, ' ').slice(0, 160); }
  let size = 0;
  try { size = fs.statSync(out).size; } catch (e) {}
  // 不能拿"包小于 1MB"当失败：新开/空世界本来就小于 1MB，旧逻辑会把唯一一份有效备份删掉。
  // 真正该验的是"tar 能读、里面真的有每个世界的 level.dat"。
  if (size < 1024) { try { fs.unlinkSync(out); } catch (e) {} return 'BACKUP_FAILED 打出来的包只有 ' + size + ' 字节，tar 没写出内容，已经删掉'; }
  {
    const chk = await execFileP(TARBIN, ['-tzf', out], { encoding: 'utf8', maxBuffer: 4e7, timeout: 120000 });
    const names = String(chk.out || '').split(/\r?\n/).filter(Boolean);
    const levelCount = names.filter(n => /(^|\/)level\.dat$/.test(n)).length;
    // 不按世界名逐个匹配：Windows 的 tar -tzf 会把中文条目按 GBK 输出，比对会把好包误判成缺世界。
    // level.dat 是 ASCII，数它的个数就能确认每个世界都进去了（多世界包每世界一份）。
    if (chk.err || levelCount < worlds.length) {
      try { fs.unlinkSync(out); } catch (e) {}
      return 'BACKUP_FAILED 包校验失败（' + (chk.err ? (chk.err.message || chk.err) : '只有 ' + levelCount + ' 份 level.dat，应有 ' + worlds.length + ' 份') + '），已删掉这个残缺包';
    }
  }
  // 随包留一份清单：以后"这个包里到底有哪些世界"不用猜（改造之前的老包没有清单，界面会明说"不知道"）
  try {
    fs.writeFileSync(out + '.json', JSON.stringify({
      file: path.basename(out), at: new Date().toISOString(), bytes: size, serverDir: SERVER_DIR,
      worlds: worlds.map(w => ({ label: worldLabel(w), path: w, primary: path.resolve(w) === path.resolve(worldDir()) }))
    }), 'utf8');
  } catch (e) {}
  const dropped = trimOldZips();
  return 'BACKUP_OK ' + path.basename(out) + ' ' + size + ' ' + worlds.length + ' 个世界'
    + (dropped ? '（顺手删掉 ' + dropped + ' 份过期的）' : '');
}
let pruneInfo = { last: '', at: 0 };
// FastBack 的保留策略要在 prune 时才生效，而它自己不会定时 prune —— 面板来补这一步
async function autoPruneSnapshots() {
  const repos = snapshotRepos();
  const over = snapReposOver(repos, 6);
  if (!over.length) return;
  if (Date.now() - pruneInfo.at < 120000) return;
  try {
    const total = repos.reduce((n, r) => n + ((r && r.refs) || []).length, 0);
    const who = over.map(r => r.label + ' ' + r.refs.length + ' 份').join('、');
    pruneInfo = { last: '清理前 ' + total + ' 份（超限世界：' + who + '） -> ' + await gitPrune(6), at: Date.now() };
    audit('panel', '自动清理快照（原 ' + total + ' 份；超限世界：' + who + '）');
    memoClear();
  } catch (e) { pruneInfo = { last: '自动清理失败：' + e.message, at: Date.now() }; }
}
function zipBackups() {
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch (e) { return []; }
  const out = [];
  for (const f of names) {
    if (!/^world-.*\.tar\.gz$/.test(f)) continue;
    try {
      const p = path.join(BACKUP_DIR, f);
      const st = fs.lstatSync(p);
      if (!st.isFile()) continue;            // 目录/符号链接不混进备份列表，单个坏条目也不连累整份列表
      // 包里到底有哪些世界：读随包的清单；老包（3.11 之前打的）没有清单 → null，界面必须说"不知道"而不是猜
      // 同一个清单还存用户备注（note）与保护锁（locked）；锁定的包自动清理跳过、不占保留名额。
      const meta = zipBackupMeta(f);
      const mans = Array.isArray(meta.worlds) ? meta.worlds.map(w => w.label) : null;
      out.push({ file: f, size: st.size, mtime: st.mtimeMs, worlds: mans,
        locked: !!meta.locked, note: String(meta.note || '').slice(0, 200), lockedAt: +meta.lockedAt || 0 });
    } catch (e2) {}
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}
// 不同核心的扩展 jar 放的目录不一样：模组端 mods/、Bukkit 家族 plugins/。
// 以前只扫 mods/，插件服打开"模组"页永远是 0 个 —— 看着像面板坏了，其实是没适配。
function mods() {
  const out = [];
  const rt = serverRuntime();
  const prov = (json(PROV_F, { jars: {} }).jars) || {};
  for (const [sub, kind] of [['mods', 'mod'], ['plugins', 'plugin']]) {
    const dir = path.join(SERVER_DIR, sub);
    let list = [];
    try { list = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.jar')); } catch (e) { continue; }
    for (const f of list) {
      const m = f.match(/([0-9][\w.]*(?:[-+][\w.+-]*)?)\.jar$/i);
      let size = 0, mtime = 0;
      try { const st = fs.statSync(path.join(dir, f)); size = st.size; mtime = st.mtimeMs; } catch (e) {}
      const meta = modMetaOf(path.join(dir, f));
      const compat = modCompat(meta, sub, rt);
      const bad = compat.find(x => x.level === 'bad'), warn = compat.find(x => x.level === 'warn'), info = compat.find(x => x.level === 'info');
      out.push({ file: f, size, mtime, version: meta.version || (m ? m[1] : ''), kind, ext: sub, modId: meta.id,
        format: meta.format || '', loader: meta.format || '', name: meta.name || '', mcRange: meta.mcRange || '',
        environment: meta.environment || '', disabled: false,
        project: prov[f] ? String(prov[f].project || '') : '',
        compat, compatLevel: bad ? 'bad' : warn ? 'warn' : info ? 'unknown' : 'ok',
        compatText: (bad || warn || info || {}).text || '兼容当前服务端' });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}
// 停用目录里的 jar 也是"已经装了的东西"：3.33 起在模组页一起列出来，能一键启用，
// 不用再靠"指纹页底下那行小字"知道它们存在。
function disabledMods() {
  const out = [];
  const rt = serverRuntime();
  const prov = (json(PROV_F, { jars: {} }).jars) || {};
  for (const [sub, ext, kind] of [['mods_disabled', 'mods', 'mod'], ['plugins_disabled', 'plugins', 'plugin']]) {
    const dir = path.join(SERVER_DIR, sub);
    let list = [];
    try { list = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.jar')); } catch (e) { continue; }
    for (const f of list) {
      let size = 0, mtime = 0;
      try { const st = fs.statSync(path.join(dir, f)); size = st.size; mtime = st.mtimeMs; } catch (e) {}
      const meta = modMetaOf(path.join(dir, f));
      const compat = modCompat(meta, ext, rt);
      const bad = compat.find(x => x.level === 'bad'), warn = compat.find(x => x.level === 'warn'), info = compat.find(x => x.level === 'info');
      out.push({ file: f, size, mtime, version: meta.version || '', kind, ext, modId: meta.id,
        format: meta.format || '', loader: meta.format || '', name: meta.name || '', mcRange: meta.mcRange || '',
        environment: meta.environment || '', disabled: true, dir: sub,
        project: prov[f] ? String(prov[f].project || '') : '',
        compat, compatLevel: bad ? 'bad' : warn ? 'warn' : info ? 'unknown' : 'ok',
        compatText: (bad || warn || info || {}).text || '兼容当前服务端' });
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

// ==================== 已安装模组体检（3.50） ====================
// 安装前检查只管"正要装的那一个"；盘上已有的 jar 也会出问题：同一个 modId 装了两份、
// 必需前置被停用、下载中断留下半截 jar。这里扫全部 jar，给出可执行的结论；不自动改文件。
const MODCHECK_LEVEL = { bad: 2, warn: 1, info: 0 };
function modCheckRaw() {
  const rt = serverRuntime();
  const entries = [];
  for (const [dir, kind] of [['mods', 'mod'], ['plugins', 'plugin'], ['mods_disabled', 'mod'], ['plugins_disabled', 'plugin']]) {
    let list = [];
    try { list = fs.readdirSync(path.join(SERVER_DIR, dir)).filter(f => /\.jar$/i.test(f)); } catch (e) { continue; }
    for (const file of list) {
      const abs = path.join(SERVER_DIR, dir, file);
      let st = { size: 0, mtimeMs: 0, file: true };
      try { const s = fs.statSync(abs); st = { size: s.size, mtimeMs: s.mtimeMs, file: s.isFile() }; } catch (e) {}
      const meta = modMetaOf(abs);
      entries.push({
        file, dir, kind, enabled: !/_disabled$/i.test(dir),
        size: st.size, mtime: st.mtimeMs, isFile: st.file,
        id: String(meta.id || '').trim(), name: String(meta.name || ''),
        version: String(meta.version || ''), format: String(meta.format || ''),
        environment: String(meta.environment || ''), error: String(meta.error || ''),
        deps: (Array.isArray(meta.deps) ? meta.deps : []).filter(d => d && d.id).map(d => ({
          id: String(d.id), range: String(d.range || ''), required: d.required !== false,
          side: String(d.side || 'BOTH').toUpperCase()
        })),
        bundled: (Array.isArray(meta.bundled) ? meta.bundled : []).map(String),
        breaks: (Array.isArray(meta.breaks) ? meta.breaks : []).map(String)
      });
    }
  }
  const enabled = entries.filter(e => e.enabled);
  const findings = [];
  const add = (level, code, title, detail, extra) =>
    findings.push(Object.assign({ level, code, title, detail }, extra || {}));

  // ① 同一 modId、同一类（mods/plugins）里有多份启用的 jar
  const groups = new Map();
  for (const e of enabled) {
    if (!e.id) continue;
    const k = e.kind + '|' + e.id.toLowerCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    // 版本号能比就按版本，不能比按 mtime；再按文件名稳定排序，保证预览与执行是同一个结论。
    const sorted = list.slice().sort((a, b) =>
      (verCompare(b.version, a.version) || (b.mtime - a.mtime) || a.file.localeCompare(b.file)));
    const keep = sorted[0];
    const unknown = sorted.some(x => !x.version);
    add('bad', 'duplicate-id', '同一个模组装了 ' + sorted.length + ' 份启用版本',
      'modId「' + keep.id + '」在 ' + keep.dir + '/ 下有 ' + sorted.length + ' 个启用的 jar。服务端只会加载其中一份，'
      + '另一份占空间还可能抢加载；' + (unknown ? '有 jar 读不到版本号，下面的“建议保留”只能按修改时间排，请自己确认。' : '下面按版本号给出建议保留。'),
      { modId: keep.id, kind: keep.kind,
        jars: sorted.map(x => ({ file: x.file, dir: x.dir, version: x.version, size: x.size, mtime: x.mtime, keep: x.file === keep.file })),
        keep: keep.file,
        disable: sorted.slice(1).map(x => ({ file: x.file, dir: x.dir, version: x.version })) });
  }

  // ② 启用的 jar 旁边还有停用副本：不是崩溃源，但清理/回滚时容易弄混
  const disabledById = new Map();
  for (const e of entries) {
    if (e.enabled || !e.id) continue;
    const k = e.kind + '|' + e.id.toLowerCase();
    if (!disabledById.has(k)) disabledById.set(k, []);
    disabledById.get(k).push(e);
  }
  for (const e of enabled) {
    if (!e.id) continue;
    const gkey = e.kind + '|' + e.id.toLowerCase();
    // 已经算进 duplicate-id 的组不再逐份重复一条"旁边有停用副本"，否则同一组会刷 2-3 条一样的提示。
    if ((groups.get(gkey) || []).length > 1) continue;
    const d = disabledById.get(gkey);
    if (!d || !d.length) continue;
    add('info', 'disabled-copy', '启用版旁边还有停用副本',
      '「' + e.id + '」启用的 ' + e.dir + '/' + e.file + ' 旁边，停用目录里还有 ' + d.map(x => x.dir + '/' + x.file).join('、')
      + '；两份不会同时加载，但删/换版本时别弄混。',
      { modId: e.id, files: [e.dir + '/' + e.file].concat(d.map(x => x.dir + '/' + x.file)),
        disabled: d.map(x => ({ file: x.file, dir: x.dir, ext: x.dir.replace(/_disabled$/, ''), version: x.version })) });
  }

  // ③ 坏 jar / 空文件
  for (const e of entries) {
    if (!e.isFile) add('bad', 'broken-jar', '这个 .jar 不是普通文件', e.dir + '/' + e.file + ' 不是文件（可能是目录或符号链接）。', { file: e.file, dir: e.dir });
    else if (!e.size) add('bad', 'broken-jar', 'jar 是 0 字节', e.dir + '/' + e.file + ' 是空文件，zip 读不了，服务端加载时也会跳过。', { file: e.file, dir: e.dir });
    else if (e.error) add('bad', 'broken-jar', 'jar 读不了：' + e.error.slice(0, 100),
      e.dir + '/' + e.file + ' 打不开或元数据解析失败；重新下载这个 jar 再替换。', { file: e.file, dir: e.dir });
  }

  // ④ 必需前置：只认启用的 jar；停用副本单独说明。平台 id（minecraft/neoforge/…）不是缺前置。
  const enabledById = new Map();
  for (const e of enabled) {
    if (!e.id) continue;
    const k = e.kind + '|' + e.id.toLowerCase();
    if (!enabledById.has(k)) enabledById.set(k, []);
    enabledById.get(k).push(e);
  }
  // 嵌套 jar 的文件名一般就是 modId-版本.jar；按 id 前缀认，避免把 JEI 这种自带前置的包误报缺失。
  const bundledHas = (x, low) => (x.bundled || []).some(b => {
    const stem = String(b).replace(/\.jar$/i, '').toLowerCase();
    return stem === low || stem.startsWith(low + '-') || stem.startsWith(low + '_') || stem.startsWith(low + '.');
  });
  const depMap = new Map();
  const noteDep = (code, level, e, dep, extra) => {
    const k = code + '|' + e.kind + '|' + dep.id.toLowerCase();
    let rec = depMap.get(k);
    if (!rec) {
      rec = { code, level, depId: dep.id, ranges: [], requiredBy: [], installed: [], disabled: [] };
      depMap.set(k, rec);
    }
    if (dep.range && !rec.ranges.includes(dep.range)) rec.ranges.push(dep.range);
    rec.requiredBy.push({ file: e.file, dir: e.dir, version: e.version });
    if (extra && extra.installed) rec.installed.push(extra.installed);
    if (extra && extra.disabled) rec.disabled.push(extra.disabled);
  };
  for (const e of enabled) {
    for (const dep of e.deps) {
      if (!dep.required || dep.side === 'CLIENT') continue;
      const low = dep.id.toLowerCase();
      if (!low || MOD_BUILTIN_IDS.has(low)) continue;
      const k = e.kind + '|' + low;
      const hit = (enabledById.get(k) || [])[0];
      if (hit) {
        if (dep.range) {
          const ok = inRange(hit.version, dep.range);
          if (ok === false) noteDep('dep-version', 'bad', e, dep,
            { installed: { file: hit.file, dir: hit.dir, version: hit.version } });
        }
        continue;
      }
      // 顶层没找到，但如果任意启用 jar 里嵌了同名前置（Jar-in-Jar），服务端是能加载到的，不算缺。
      if (enabled.some(x => bundledHas(x, low))) continue;
      const off = (disabledById.get(k) || [])[0];
      if (off) noteDep('dep-disabled', 'bad', e, dep,
        { disabled: { file: off.file, dir: off.dir, ext: off.dir.replace(/_disabled$/, ''), version: off.version } });
      else noteDep('missing-dep', 'bad', e, dep);
    }
  }
  for (const rec of depMap.values()) {
    const by = rec.requiredBy.map(x => x.dir + '/' + x.file).slice(0, 8);
    if (rec.code === 'missing-dep') {
      add('bad', 'missing-dep', '缺少必需前置 ' + rec.depId,
        '这些已启用的 jar 声明必需它：' + by.join('、') + (rec.ranges.length ? '；要求版本 ' + rec.ranges.join(' / ') : '')
        + '。去模组页搜同 id 的前置，或先别启用这些模组。',
        { depId: rec.depId, requiredBy: rec.requiredBy, ranges: rec.ranges });
    } else if (rec.code === 'dep-disabled') {
      const d = rec.disabled[0];
      add('bad', 'dep-disabled', '必需前置 ' + rec.depId + ' 被停用了',
        '这些已启用的 jar 需要它：' + by.join('、') + '；但 ' + d.dir + '/' + d.file + ' 正在停用目录里，服务端启动时不会加载它。'
        + '启用这个前置，或把依赖它的模组一起停用。',
        { depId: rec.depId, requiredBy: rec.requiredBy, disabled: d });
    } else {
      const ins = rec.installed[0];
      add('bad', 'dep-version', '前置 ' + rec.depId + ' 的版本不满足',
        '已装的 ' + ins.dir + '/' + ins.file + ' 是 ' + (ins.version || '版本未知') + '，但依赖方要求 ' + rec.ranges.join(' / ') + '；'
        + '这些 jar 需要它：' + by.join('、') + '。换到范围内的版本，或停用依赖方。',
        { depId: rec.depId, requiredBy: rec.requiredBy, installed: ins, ranges: rec.ranges });
    }
  }

  // ⑤ 客户端专用 jar 装到服务端：不拦，但值得一眼看见
  for (const e of enabled) {
    if (e.environment !== 'client') continue;
    add('warn', 'client-only', '客户端专用模组装在服务端',
      e.dir + '/' + e.file + ' 声明 environment: client；服务端通常不会加载它，还可能刷 “invalid dist” 报错。',
      { file: e.file, dir: e.dir, modId: e.id });
  }

  const counts = { bad: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.level]++;
  return {
    at: Date.now(), runtime: { mc: rt.mc || '', loader: rt.loader || '', kindLabel: rt.kindLabel || '' },
    totals: {
      jars: entries.length, enabled: enabled.length, disabled: entries.length - enabled.length,
      findings: findings.length, duplicateGroups: findings.filter(f => f.code === 'duplicate-id').length,
      missingDeps: findings.filter(f => ['missing-dep', 'dep-disabled', 'dep-version'].includes(f.code)).length,
      bad: counts.bad, warn: counts.warn, info: counts.info
    },
    findings: findings.sort((a, b) => (MODCHECK_LEVEL[b.level] - MODCHECK_LEVEL[a.level]) || a.code.localeCompare(b.code)).slice(0, 120)
  };
}
function modCheck() { return memo('modcheck', 60000, modCheckRaw); }
// 只停用、不删除：保留哪份必须由人确认；服务端只认 enabled 目录，停用后重启才真正不加载。
function quarantineDuplicate(modId, keep, confirm) {
  const id = String(modId || '').trim(), keepFile = String(keep || '').trim();
  if (!id || !keepFile) throw new Error('要带 modId 和 keep（建议保留的文件名）');
  const g = modCheckRaw().findings.find(f => f.code === 'duplicate-id' && f.modId === id);
  if (!g) throw new Error('现在没有 modId 为 ' + id + ' 的重复启用版本（可能已经被处理）');
  if (!g.jars.some(j => j.file === keepFile)) throw new Error('keep 要是这一组里真实存在的那份：' + g.jars.map(j => j.file).join(' / '));
  const target = g.jars.filter(j => j.file !== keepFile);
  if (!target.length) throw new Error('没有需要停用的副本');
  for (const j of target) {
    if (safeFileName(j.file) !== j.file) throw new Error('文件名不合法：' + j.file);
    const to = path.join(SERVER_DIR, j.dir + '_disabled', j.file);
    if (fs.existsSync(to)) throw new Error(j.dir + '_disabled 里已经有同名文件：' + j.file + '，先手动处理它');
  }
  const dirTo = g.kind === 'plugin' ? 'plugins_disabled' : 'mods_disabled';
  if (confirm !== true) return {
    dryRun: true, modId: id, keep: keepFile,
    disable: target.map(j => ({ file: j.file, dir: j.dir, ext: j.dir, version: j.version })),
    note: '会停用 ' + target.length + ' 份，保留 ' + keepFile + '；不删除文件，移到 ' + dirTo + '/。'
  };
  const moved = [], skipped = [];
  for (const j of target) {
    try { moveModFile(j.dir, j.file, j.dir + '_disabled'); moved.push(j.file); }
    catch (e) { skipped.push({ file: j.file, why: e.message || String(e) }); }
  }
  if (moved.length) {
    clearModCaches();
    const assetRebuild = g.kind === 'mod' ? scheduleAssetRebuild('停用重复模组') : null;
    audit('panel', '停用重复模组 ' + id + '：保留 ' + keepFile + '，停用 ' + moved.join('、')
      + (skipped.length ? '；失败 ' + skipped.map(x => x.file + '：' + x.why).join('、') : ''));
    return { ok: true, modId: id, keep: keepFile, moved, skipped, assetRebuild,
      note: '已停用 ' + moved.length + ' 份重复副本（移到 ' + dirTo + '/），没有删除；重启服务端后生效。'
        + (skipped.length ? ' 另外 ' + skipped.length + ' 份没动：' + skipped.map(x => x.file).join('、') : '') };
  }
  audit('err', '停用重复模组失败 ' + id + '：' + skipped.map(x => x.file + '：' + x.why).join('、'));
  return { ok: false, moved, skipped, error: '没有成功停用任何文件：' + skipped.map(x => x.file + '：' + x.why).join('、') };
}

// 客户端整合包一致性：按 modId 比，不按文件名比。
// 另外把"缺哪些、从哪个服务端 jar 补、补到哪个目录"算成一份可预览的计划，页面只负责确认。
function parityPlan() {
  const need = json(path.join(__dirname, 'client-required.json'), { required: [], optional: [], serverOnly: [] });
  const srvJars = cachedMods();
  // parity 是"我刚往整合包里放/删了东西，现在就要看对没对"的场景：强制重扫目录，
  // 不能拿 45 秒前的缓存回答。modIdOf 自己有按大小+mtime 的缓存，重扫不会重读整包。
  const pack = clientPackIndex(true);
  const rows = srvJars.map(m => {
    // 插件服的 jar 在 plugins/，不能一律拼 server/mods。
    const sub = m.ext || (m.kind === 'plugin' ? 'plugins' : 'mods');
    const abs = path.join(SERVER_DIR, sub, m.file);
    const id = m.modId || (() => { try { return modIdOf(abs); } catch (e) { return ''; } })();
    const hit = (id && pack.byId.get(id)) ||
      (pack.files.includes(m.file) ? pack.entries.find(e => e.file === m.file) : null);
    const kind = need.required.includes(id) ? 'required'
      : need.optional.includes(id) ? 'optional'
        : need.serverOnly.includes(id) ? 'server' : 'unknown';
    return { file: m.file, modId: id, kind, dir: sub, size: +m.size || 0,
      inPack: !!hit, packFile: hit ? hit.file : '' };
  });
  const serverIds = new Set(rows.map(r => r.modId).filter(Boolean));
  return {
    rows,
    missing: rows.filter(r => r.kind === 'required' && !r.inPack),
    unknown: rows.filter(r => r.kind === 'unknown'),
    packCount: pack.files.length, serverCount: rows.length,
    packOnly: pack.entries.filter(e => !e.id || !serverIds.has(e.id)).map(e => e.file),
    dirs: CLIENT_PACK_MODS.slice()
  };
}
function syncClientPack(confirm) {
  if (!CLIENT_PACK_MODS.length) throw new Error('还没配置客户端整合包目录（设置 → 客户端整合包的 mods 目录）');
  const target = CLIENT_PACK_MODS.find(d => { try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } });
  if (!target) throw new Error('配置的客户端整合包目录都不存在：' + CLIENT_PACK_MODS.join('、'));
  const plan = parityPlan();
  const jobs = [], skipped = [];
  for (const r of plan.missing) {
    const src = path.join(SERVER_DIR, r.dir, r.file);
    const to = path.join(target, path.basename(r.file));
    if (!fs.existsSync(src)) { skipped.push({ file: r.file, modId: r.modId, why: '服务端这个 jar 已经不在了' }); continue; }
    if (fs.existsSync(to)) { skipped.push({ file: r.file, modId: r.modId, why: '整合包已有同名文件，不覆盖' }); continue; }
    jobs.push({ file: r.file, modId: r.modId, dir: r.dir, size: (() => { try { return fs.statSync(src).size; } catch (e) { return 0; } })() });
  }
  if (confirm !== true) return { dryRun: true, target, missing: plan.missing.length, files: jobs, skipped,
    note: jobs.length ? '会把 ' + jobs.length + ' 个客户端必需的 jar 复制到 ' + target + '（只补缺，不覆盖同名文件）。'
      : '没有需要复制的文件。' };
  const copied = [];
  for (const j of jobs) {
    try {
      fs.copyFileSync(path.join(SERVER_DIR, j.dir, j.file), path.join(target, j.file));
      copied.push(j);
    } catch (e) { skipped.push({ file: j.file, modId: j.modId, why: '复制失败：' + (e.message || e) }); }
  }
  if (copied.length) {
    PACK_IDX = { at: 0, key: '', data: null };
    clearModCaches();
    audit('panel', '补齐客户端整合包：复制 ' + copied.length + ' 个必需模组到 ' + target
      + (skipped.length ? '；跳过 ' + skipped.length + ' 个（' + skipped.map(s => s.file + '：' + s.why).join('、').slice(0, 300) + '）' : ''));
  }
  return { ok: true, target, copied, skipped, missing: plan.missing.length,
    note: copied.length ? '已补 ' + copied.length + ' 个到客户端整合包，朋友重新同步整合包后再进服。'
      : (skipped.length ? '没有复制：' + skipped.map(s => s.file + '（' + s.why + '）').join('、') : '没有缺的必需模组。') };
}

// ==================== 模组安装 / 管理（3.33） ====================
// 面板以前只能"看"模组：列 jar、比指纹、查整合包一致性。想装一个模组只能去开远程桌面。
// 这一节把「装 / 停 / 删 / 换」做进面板：上传或给直链 → 先落在 panel/mod-staging 里解析（不碰服务端目录）
// → 检查加载器 / 游戏版本 / 必需依赖 / 同名 / 同 id → 人确认后才写进 mods|plugins，旧文件先备份。
// 这是唯一会往服务端目录写"可执行 jar"的地方，所以三道闸都在服务端：文件名、目标目录、安装前复检。
const MOD_STAGING = path.join(__dirname, 'mod-staging');
const MOD_BACKUPS = path.join(__dirname, 'mod-backups');
const MOD_TRASH = path.join(__dirname, 'mod-trash');
const MOD_LOG = path.join(__dirname, 'mods-install.json');
const MOD_MAX = 512 * 1024 * 1024;          // 单个文件上限：再大的"模组"通常是整合包，不按 jar 装
const MOD_STAGE_TTL = 24 * 3600e3;
const MOD_BUILTIN_IDS = new Set(['minecraft', 'neoforge', 'forge', 'fabricloader', 'fabric-loader',
  'quilt_loader', 'quilt-loader', 'java', 'sponge', 'spongeapi', 'bukkit', 'spigot', 'paper', 'purpur',
  'folia', 'velocity', 'bungeecord', 'waterfall']);

function ensureDir(p) { try { fs.mkdirSync(p, { recursive: true }); } catch (e) {} }
function verTokens(v) {
  return String(v == null ? '' : v).toLowerCase().replace(/^v/, '').replace(/\+.*$/, '').split(/[.\-_+]/).filter(x => x !== '')
    .map(x => (/^\d+$/.test(x) ? +x : x));
}
// 只用来选"最新的那个版本目录"和比较版本范围，不追求完整 semver：够把 1.21.1 和 1.21.10 分开、
// 够认 [1.21,1.22) 这种 Maven 区间，遇到连数字都拆不出来的值一律当"比较不了"，不硬判。
function verCompare(a, b) {
  const A = verTokens(a), B = verTokens(b);
  for (let i = 0; i < Math.max(A.length, B.length); i++) {
    const x = A[i], y = B[i];
    if (x === undefined) {
      // 1.2.0 vs 1.2.0-beta：短的（正式版）比长的预发布版新。以前直接 return -1，
      // 于是同 id 去重会把 beta 当"建议保留"，把稳定版停用掉。
      const rest = B.slice(i);
      return rest.length && rest.every(t => typeof t !== 'number') ? 1 : -1;
    }
    if (y === undefined) {
      const rest = A.slice(i);
      return rest.length && rest.every(t => typeof t !== 'number') ? -1 : 1;
    }
    if (typeof x === 'number' && typeof y === 'number') { if (x !== y) return x - y; continue; }
    if (typeof x === 'number') return 1;
    if (typeof y === 'number') return -1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
// 返回 true / false / null（null = 版本或范围读不懂，界面必须说"判断不了"，不能当成不兼容）。
function inRange(ver, range) {
  if (!range || !String(range).trim() || String(range).trim() === '*') return true;
  const V = String(ver == null ? '' : ver).trim();
  if (!V) return null;
  const one = t => {
    t = t.trim();
    if (!t) return true;
    // NeoForge 的 versionRange 允许把多个精确版本写成逗号分隔的 OR：
    //   "[1.21.9],[1.21.10],[26.3]"   ← 只认一个就够
    // 这不是 AND，也不是一个带逗号的 Maven 区间；以前会被拆成 every() → 26.3 被误判成不兼容。
    const alts = t.split(/\s*,\s*(?=[\[(])/).map(x => x.trim()).filter(Boolean);
    if (alts.length > 1 && alts.every(x => /^[\[(].*[\])]$/.test(x))) return alts.some(one);
    // 单个精确版本也会写成 [26.3]（NeoForge 的 mods.toml 里很常见），先认这种再认区间
    const exact = t.match(/^\[([^,\]]+)\]$/);
    if (exact) return verCompare(V, exact[1].trim()) === 0;
    // Maven 区间：[1.21,1.22) / (,1.21] / [1.21,)
    const mr = t.match(/^([\[(])([^,\]]*),([^)\]]*)([\])])$/);
    if (mr) {
      const lo = mr[2].trim(), hi = mr[3].trim();
      if (lo) { const c = verCompare(V, lo); if (mr[1] === '[' ? c < 0 : c <= 0) return false; }
      if (hi) { const c = verCompare(V, hi); if (mr[4] === ']' ? c > 0 : c >= 0) return false; }
      return true;
    }
    return t.split(/[\s,]+/).filter(Boolean).every(tok => {
      const m = tok.match(/^(\^|~|>=|<=|>|<|=)?\s*(.+)$/);
      if (!m) return true;
      const op = m[1] || '=';
      const want = m[2].replace(/\*$/, '');
      if (!want || !/\d/.test(want)) return true;
      const c = verCompare(V, want);
      if (op === '>=') return c >= 0;
      if (op === '<=') return c <= 0;
      if (op === '>') return c > 0;
      if (op === '<') return c < 0;
      if (op === '^') {
        const w = verTokens(want);
        const cap = w[0] === 0 ? '0.' + ((w[1] || 0) + 1) : String(w[0] + 1);
        return c >= 0 && verCompare(V, cap) < 0;
      }
      if (op === '~') {
        const w = verTokens(want);
        const cap = w.length <= 1 ? String(w[0] + 1) : w[0] + '.' + (w[1] + 1);
        return c >= 0 && verCompare(V, cap) < 0;
      }
      return c === 0 || V === want || V.startsWith(want + '.');
    });
  };
  return String(range).split('||').some(one);
}
function serverFamily(kind) {
  if (kind === 'neoforge') return 'neoforge';
  if (kind === 'forge' || kind === 'crucible') return 'forge';
  if (kind === 'fabric' || kind === 'canvas') return 'fabric';
  if (kind === 'quilt') return 'quilt';
  if (kind === 'sponge') return 'sponge';
  if (['paper', 'spigot', 'bukkit', 'purpur', 'pufferfish', 'folia', 'leaf', 'leaves', 'gale'].includes(kind)) return 'bukkit';
  if (['mohist', 'arclight', 'magma', 'plazma', 'catserver', 'banner'].includes(kind)) return 'mixed';
  if (['velocity', 'bungee'].includes(kind)) return 'proxy';
  if (['nukkit', 'pocketmine'].includes(kind)) return 'bedrock';
  if (kind === 'vanilla') return 'vanilla';
  return 'unknown';
}
// 服务端版本：日志（最准）+ libraries 目录（日志被清掉也能认）+ version.json（老装法）三路兜底。
// 装模组前必须知道"这是 26.3 的 NeoForge"，否则 mods.toml 里那句 [1.21,1.22) 根本没法判。
let RUNTIME_CACHE = { at: 0, val: null };
// 从服务端根目录的 jar 里再兜一层版本：Paper/Bukkit 的 version.json、原版 jar 的 manifest。
// 这一层只用于"新装、还没启动过、没有 logs/libraries"的目录；NeoForge/Forge 的安装器版本号不是 MC 版本，不能乱认。
function serverJarVersion(dir) {
  const kinds = ['paper', 'spigot', 'bukkit', 'purpur', 'pufferfish', 'folia', 'leaf', 'leaves', 'gale', 'vanilla'];
  const kind = detectServerKind(dir).kind;
  if (!kinds.includes(kind)) return null;
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /\.jar$/i.test(f)).slice(0, 12); } catch (e) { return null; }
  for (const f of files) {
    let z = null;
    try { z = ZL.open(path.join(dir, f)); } catch (e) { continue; }
    try {
      const names = z.names();
      const vn = names.find(n => /^version\.json$/i.test(n));
      if (vn) {
        const vj = z.json(vn, 2 * 1024 * 1024) || {};
        const v = String(vj.id || vj.name || vj.version || '').trim();
        if (/^\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?$/.test(v)) return { mc: v, source: f + ' version.json' };
      }
      const mn = names.find(n => /^META-INF\/MANIFEST\.MF$/i.test(n));
      if (mn) {
        const txt = z.text(mn, 2 * 1024 * 1024) || '';
        const m = txt.match(/^(?:Implementation|Specification)-Version:\s*([^\r\n]+)/mi);
        if (m) {
          const v = m[1].trim().match(/\b(\d+(?:\.\d+){1,3})\b/);
          if (v) return { mc: v[1], source: f + ' 清单' };
        }
      }
    } catch (e) {
    } finally {
      try { if (z && typeof z.close === 'function') z.close(); } catch (e) {}
    }
  }
  return null;
}
function runtimeInfoFor(dir, override, light) {
  const kind = detectServerKind(dir);
  let mc = '', loader = '', loaderName = kind.label, mcSource = '', loaderSource = '';
  const lib = path.join(dir, 'libraries');
  const listDir = p => { try { return fs.readdirSync(p).filter(f => { try { return fs.statSync(path.join(p, f)).isDirectory(); } catch (e) { return false; } }); } catch (e) { return []; } };
  if (dir && !light) {
    // 先读 latest.log；没有/读不到或没解析出东西时再看 debug.log（旧版或日志被轮转后常见）
    for (const logName of ['latest.log', 'debug.log']) {
      if (mc && loader) break;
      try {
        const p = path.join(dir, 'logs', logName);
        const st = fs.statSync(p);
        if (!st.isFile() || st.size <= 0) continue;
        const take = Math.min(st.size, 512 * 1024);
        const fd = fs.openSync(p, 'r');
        const b = Buffer.alloc(take);
        const n = fs.readSync(fd, b, 0, take, Math.max(0, st.size - take));
        fs.closeSync(fd);
        const txt = b.subarray(0, Math.max(0, n)).toString('utf8');
        let m = txt.match(/NeoForge mod loading, version ([\w.\-+]+), for MC ([\w.\-+]+)/i);
        if (!m) m = txt.match(/Forge mod loading, version ([\w.\-+]+), for MC ([\w.\-+]+)/i);
        if (m) { loader = m[1]; mc = m[2]; mcSource = 'logs/' + logName; loaderSource = 'logs/' + logName; }
        if (!mc) { m = txt.match(/Starting minecraft server version ([\w.\-+]+)/i); if (m) { mc = m[1]; mcSource = 'logs/' + logName; } }
        if (!mc) { m = txt.match(/\(MC:\s*([\w.\-+]+)\)/i); if (m) { mc = m[1]; mcSource = 'logs/' + logName; } } // 旧版 Bukkit/Spigot 行尾 (MC: 1.8.8)
        if (!loader) { m = txt.match(/(?:Fabric Loader|fabric-loader)[^\r\n]*?version ([\w.\-+]+)/i); if (m) { loader = m[1]; loaderSource = 'logs/' + logName; } }
        if (!loader) { m = txt.match(/This server is running (Paper|Purpur|Spigot|Folia|Leaf|Gale|Pufferfish|Bukkit|CraftBukkit|Mohist|Arclight|Magma)[^\r\n]*?version[\s:]+([\w.\-+]+)/i); if (m) { loader = m[2]; loaderSource = 'logs/' + logName; } }
      } catch (e) {}
    }
  }
  if (!mc) {
    const v = listDir(path.join(lib, 'net', 'minecraft', 'server')).sort(verCompare).pop();
    if (v) { mc = v; mcSource = 'libraries'; }
  }
  if (!loader) {
    const cands = [
      ['neoforge', ['net', 'neoforged', 'neoforge']], ['neoforge', ['net', 'neoforged', 'forge']],
      ['forge', ['net', 'minecraftforge', 'forge']], ['fabric', ['net', 'fabricmc', 'fabric-loader']],
      ['quilt', ['org', 'quiltmc', 'quilt-loader']], ['sponge', ['org', 'spongepowered', 'spongeapi']]
    ];
    for (const [fam, parts] of cands) {
      const v = listDir(path.join(lib, ...parts)).sort(verCompare).pop();
      if (v) { loader = v; loaderName = fam; loaderSource = 'libraries'; break; }
    }
  }
  if (!mc) {
    try {
      const vj = json(path.join(dir, 'version.json'), null);
      if (vj && (vj.version || vj.id || vj.name)) { mc = String(vj.version || vj.id || vj.name); mcSource = 'version.json'; }
    } catch (e) {}
  }
  if (!mc) {
    const jv = serverJarVersion(dir);
    if (jv) { mc = jv.mc; mcSource = jv.source; }
  }
  if (override) { mc = String(override); mcSource = CFG.src.serverVersion || '手动指定'; }
  return { kind: kind.kind, kindLabel: kind.label, family: serverFamily(kind.kind), mc, mcSource,
    loader, loaderSource, loaderName };
}
function serverRuntime() {
  if (RUNTIME_CACHE.val && Date.now() - RUNTIME_CACHE.at < 60000) return RUNTIME_CACHE.val;
  const info = runtimeInfoFor(SERVER_DIR, CFG.serverVersion, false);
  const val = Object.assign({}, info, { at: Date.now() });
  RUNTIME_CACHE = { at: Date.now(), val };
  return val;
}
function fallbackModId(name) {
  return String(name || '').replace(/\.jar$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
}
function stripTomlComment(line) {
  let q = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q && line[i - 1] !== '\\') q = ''; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '#') return line.slice(0, i);
  }
  return line;
}
function tomlUnquote(v) {
  let s = String(v == null ? '' : v).trim();
  // 先认三引号：mods.toml 的 description 常用 '''…''' / """…"""，只剥一层会把两对引号留在正文里
  if (s.length >= 6 && ((s.startsWith("'''") && s.endsWith("'''")) || (s.startsWith('"""') && s.endsWith('"""')))) s = s.slice(3, -3);
  else if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) s = s.slice(1, -1);
  return s.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
}
function tomlList(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s.startsWith('[')) return s ? [tomlUnquote(s)] : [];
  return s.replace(/^\[|\]$/g, '').split(',').map(tomlUnquote).filter(Boolean);
}
// mods.toml 的两种写法都吃：
//   [[mods]] 段里的 modId=...，以及 Modrinth 生成的一行 mods = [ { modId = "x", ... } ]。
// 依赖在 [[dependencies.<模组id>]] 段里，modId / type / versionRange / side 是四个关键键。
function parseTomlMods(text, format) {
  const out = { id: '', name: '', version: '', description: '', authors: [], license: '', format, kind: 'mod', deps: [], breaks: [], mcRange: '', loaderRange: '' };
  let sec = '', dep = null;
  // 多行三引号先压成一行：不这么做，description 的第一行只会留下半句，后面的行被当成无关键丢掉
  const body = String(text || '')
    .replace(/'''([\s\S]*?)'''/g, (m, s) => JSON.stringify(String(s).replace(/\r?\n/g, ' ')))
    .replace(/"""([\s\S]*?)"""/g, (m, s) => JSON.stringify(String(s).replace(/\r?\n/g, ' ')));
  for (const raw of body.split(/\r?\n/)) {
    const line = stripTomlComment(raw);
    if (!line.trim()) continue;
    const h = line.match(/^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*$/);
    if (h) { sec = h[1].trim().toLowerCase(); dep = null; continue; }
    const kv = line.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/);
    if (!kv) continue;
    const k = kv[1].toLowerCase(), v = kv[2].trim();
    if (sec === 'mods' || sec === 'mod') {
      if (k === 'modid') out.id = tomlUnquote(v);
      else if (k === 'version') out.version = tomlUnquote(v);
      else if (k === 'displayname') out.name = tomlUnquote(v);
      else if (k === 'description') out.description = tomlUnquote(v);
      else if (k === 'authors') out.authors = tomlList(v);
      else if (k === 'license') out.license = tomlUnquote(v);
      else if (k === 'clientsideonly' && /^true$/i.test(tomlUnquote(v))) out.environment = 'client';
      // displayTest="IGNORE_SERVER_VERSION" 只表示"客户端不校验服务端版本"，**不是客户端专用**。
      // 以前把它和 clientSideOnly 混成同一个 environment=client，JEI 这类两边都跑的模组会被误报
      // "客户端专用装到服务端"，装前检查也会多一条不该有的提醒。
    } else if (sec.startsWith('dependencies')) {
      if (k === 'modid') { dep = { id: tomlUnquote(v), range: '', required: true, side: 'BOTH', ordering: '' }; out.deps.push(dep); }
      else if (dep) {
        if (k === 'type') dep.required = /required/i.test(v) && !/optional/i.test(v);
        else if (k === 'versionrange') dep.range = tomlUnquote(v);
        else if (k === 'side') dep.side = tomlUnquote(v).toUpperCase();
        else if (k === 'ordering') dep.ordering = tomlUnquote(v).toUpperCase();
      }
    }
  }
  if (!out.id) {
    const block = (String(text || '').match(/mods\s*=\s*\[([\s\S]*?)\]/) || [])[1] || '';
    const m = block.match(/modId\s*=\s*["']([^"']+)["']/);
    if (m) out.id = m[1];
    const n = block.match(/displayName\s*=\s*["']([^"']+)["']/);
    if (!out.name && n) out.name = n[1];
  }
  // mods.toml 把游戏/加载器版本写成依赖项而不是单独字段：这里把它们提出来，
  // 否则装模组时只会看到"要依赖 minecraft"，却不知道它到底要不要求 26.3。
  const mcDep = out.deps.find(d => d.id === 'minecraft');
  if (mcDep) out.mcRange = mcDep.range;
  const ldDep = out.deps.find(d => ['neoforge', 'forge', 'fabricloader', 'quilt_loader'].includes(d.id));
  if (ldDep) out.loaderRange = ldDep.range;
  return out;
}
function parseFabricMeta(j) {
  const out = { id: String(j.id || ''), name: String(j.name || j.id || ''), version: String(j.version || ''),
    description: String(j.description || ''), license: String(j.license || ''), format: 'fabric', kind: 'mod',
    deps: [], breaks: [], environment: String(j.environment || '') };
  out.authors = (Array.isArray(j.authors) ? j.authors : []).map(a => typeof a === 'string' ? a : String(a && a.name || '')).filter(Boolean);
  for (const [id, range] of Object.entries(j.depends || {})) out.deps.push({ id, range: String(range || ''), required: true, side: 'BOTH' });
  for (const [id, range] of Object.entries(j.recommends || {})) out.deps.push({ id, range: String(range || ''), required: false, side: 'BOTH' });
  for (const id of Object.keys(j.breaks || {})) out.breaks.push(id);
  return out;
}
function parseQuiltMeta(j) {
  const ql = j.quilt_loader || {}, md = ql.metadata || {};
  const out = { id: String(ql.id || ''), name: String(md.name || ql.id || ''), version: String(ql.version || ''),
    description: typeof md.description === 'string' ? md.description : '', license: String(md.license || ''),
    format: 'quilt', kind: 'mod', deps: [], breaks: [], environment: String(md.environment || '') ,
    authors: Object.keys(md.contributors || {}) };
  const add = (list, breaks) => {
    const push = (id, range) => { if (!id) return; if (breaks) out.breaks.push(String(id)); else out.deps.push({ id: String(id), range: String(range || ''), required: true, side: 'BOTH' }); };
    if (Array.isArray(list)) for (const d of list) { if (d && typeof d === 'object') push(d.id || d.mod, d.versions || d.version); else if (d) push(d); }
    else if (list && typeof list === 'object') for (const [id, range] of Object.entries(list)) push(id, range);
  };
  add(ql.depends); add(ql.breaks, true);
  return out;
}
function parseSpongeMeta(j) {
  const p = (j.plugins && j.plugins[0]) || j.plugin || {};
  const out = { id: String(p.id || ''), name: String(p.name || p.id || ''), version: String(p.version || ''),
    description: String(p.description || ''), license: '', format: 'sponge', kind: 'mod', deps: [], breaks: [],
    environment: '', authors: [] };
  for (const d of (p.dependencies || [])) if (d && d.id) out.deps.push({ id: String(d.id), range: String(d.version || ''), required: !d.optional, side: 'BOTH' });
  return out;
}
// Bukkit 的 plugin.yml 是 YAML 的一个小子集：顶层 key: value + 几个 "- 项" 列表。
// 不引 YAML 库（这个面板零依赖），只认装模组要用的那几项；认不出来就留空，不猜。
function parseSimpleYaml(text) {
  const out = {};
  let key = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (/^\s*#/.test(raw) || !raw.trim()) continue;
    const m = raw.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (m && !/^\s/.test(raw)) { key = m[1].toLowerCase(); out[key] = m[2].trim(); continue; }
    const d = raw.match(/^\s*-\s*(.+)$/);
    if (d && key) { out[key + '__list'] = out[key + '__list'] || []; out[key + '__list'].push(tomlUnquote(d[1])); }
  }
  const list = k => out[k] == null ? [] : (out[k + '__list'] || tomlList(out[k]));
  return { get: k => out[k] == null ? '' : tomlUnquote(out[k]), list, raw: out };
}
function parseBukkitMeta(text, format) {
  const y = parseSimpleYaml(text);
  const out = { id: y.get('name'), name: y.get('name'), version: y.get('version'), description: y.get('description'),
    authors: y.list('authors'), license: '', format, kind: 'plugin', deps: [], breaks: [], environment: '',
    apiVersion: y.get('api-version') };
  for (const id of y.list('depend')) out.deps.push({ id, range: '', required: true, side: 'BOTH' });
  for (const id of y.list('softdepend')) out.deps.push({ id, range: '', required: false, side: 'BOTH' });
  // Paper 的 paper-plugin.yml 把依赖写成 dependencies.server.<名字>.required 的嵌套表；
  // 只在能明确读到 required: true 时才算必需，读不到按"可选"处理 —— 不拿猜测去拦住安装。
  const lines = String(text || '').split(/\r?\n/);
  let inServer = false;
  for (const line of lines) {
    if (/^dependencies:\s*$/.test(line)) { inServer = false; continue; }
    if (/^\s{2}server:\s*$/.test(line)) { inServer = true; continue; }
    if (!inServer) continue;
    const m = line.match(/^\s{4}([A-Za-z0-9_.-]+):\s*$/);
    if (m) { if (!out.deps.some(d => d.id === m[1])) out.deps.push({ id: m[1], range: '', required: false, side: 'BOTH' }); out.__last = m[1]; }
    else if (out.__last && /^\s+required:\s*(true|false)/.test(line)) {
      const d = out.deps.find(x => x.id === out.__last);
      if (d) d.required = /true/.test(line);
    }
  }
  delete out.__last;
  return out;
}
// Velocity 的插件元数据在 velocity-plugin.json：和 Bukkit 的 plugin.yml 不是一套，
// 不解析的话代理插件会被当成"没有元数据"，安装前检查就分不清该进 plugins/ 还是 mods/。
// BungeeCord / Waterfall 的元数据是 bungee.yml（老插件也常用 plugin.yml + BungeeCord 的 main）。
// 不解析的话会被当成"没有元数据"，defaultTarget 把代理插件丢进 server/mods/，装完还回成功。
function parseBungeeMeta(text) {
  const m = parseBukkitMeta(text, 'bungee');
  const y = parseSimpleYaml(text);
  // Bungee 用 depends；Bukkit 用 depend。两边都收，缺一不可。
  for (const id of y.list('depends')) if (id && !m.deps.some(d => d.id === id)) m.deps.push({ id, range: '', required: true, side: 'BOTH' });
  return m;
}
function parseVelocityMeta(j) {
  const out = { id: String(j.id || ''), name: String(j.name || j.id || ''), version: String(j.version || ''),
    description: String(j.description || ''), license: String(j.license || ''), format: 'velocity', kind: 'plugin',
    deps: [], breaks: [], environment: '', authors: (Array.isArray(j.authors) ? j.authors : []).map(String).filter(Boolean) };
  for (const d of (Array.isArray(j.dependencies) ? j.dependencies : [])) {
    if (!d || typeof d !== 'object' || !d.id) continue;
    const id = String(d.id);
    // velocity / java / minecraft 是平台自身，不是缺前置；真把它们当依赖会永远报"缺少前置"。
    if (['velocity', 'java', 'minecraft'].includes(id.toLowerCase())) continue;
    out.deps.push({ id, range: '', required: !d.optional, side: 'BOTH' });
  }
  return out;
}
function parseMcmodMeta(arr) {
  const j = Array.isArray(arr) ? (arr[0] || {}) : (arr || {});
  return { id: String(j.modid || j.modId || ''), name: String(j.name || ''), version: String(j.version || ''),
    description: String(j.description || ''), authors: (j.authorList || []).map(String), license: '',
    format: 'forge', kind: 'mod', deps: [], breaks: [], environment: '',
    mcRange: String(j.mcversion || ''), apiVersion: '' };
}
function parseManifest(text) {
  const get = k => (String(text || '').match(new RegExp('^' + k + ':\\s*(.+)$', 'mi')) || [, ''])[1].trim();
  return { id: '', name: get('Implementation-Title') || get('Specification-Title') || '',
    version: get('Implementation-Version') || '', description: '', authors: [], license: '',
    format: '', kind: '', deps: [], breaks: [], environment: '', mcRange: '', apiVersion: '' };
}
// 读一个 jar/zip 的元数据。ZL.open 只读中央目录和要用的几个小条目，不会为看一眼 mods.toml
// 把 200MB 的 jar 整个拉进内存；坏包/加密包只回 error，不抛到路由外。
function readModMeta(file, displayName) {
  const out = { id: '', name: '', version: '', description: '', authors: [], license: '',
    format: '', kind: '', deps: [], breaks: [], environment: '', mcRange: '', loaderRange: '', apiVersion: '',
    packFormat: 0, files: 0, bundled: [], error: '' };
  let z;
  try { z = ZL.open(file); } catch (e) { out.error = String(e.message || e); out.id = fallbackModId(displayName); return out; }
  try {
    const names = z.names();
    // Jar-in-Jar：NeoForge 放在 META-INF/jarjar/、Fabric 放在 META-INF/jars/，前置经常直接塞在这里
    // （实测 JEI 的 mezz_config 就是），只扫顶层 mods/ 会把这种"已经随包带了"的前置误报成缺失。
    out.bundled = names.filter(n => /(^|\/)META-INF\/(?:jars|jarjar)\/[^/]+\.jar$/i.test(n)).map(n => path.basename(n));
    const pick = re => names.find(n => re.test(n)) || '';
    // 元信息只该有几 KB：给解压上限，挡压缩炸弹（坏 jar 也不该把面板进程撑爆）。
    const META_MAX = 4 * 1024 * 1024;
    const zt = n => z.text(n, META_MAX), zj = n => z.json(n, META_MAX);
    let e = '', m = null;
    if ((e = pick(/^META-INF\/neoforge\.mods\.toml$/i))) m = parseTomlMods(zt(e), 'neoforge');
    else if ((e = pick(/^META-INF\/mods\.toml$/i))) m = parseTomlMods(zt(e), 'forge');
    else if ((e = pick(/(^|\/)fabric\.mod\.json$/i))) m = parseFabricMeta(zj(e) || {});
    else if ((e = pick(/(^|\/)quilt\.mod\.json$/i))) m = parseQuiltMeta(zj(e) || {});
    else if ((e = pick(/(^|\/)velocity-plugin\.json$/i))) m = parseVelocityMeta(zj(e) || {});
    else if ((e = pick(/(^|\/)bungee\.yml$/i))) m = parseBungeeMeta(zt(e));
    else if ((e = pick(/^META-INF\/sponge_plugins\.json$/i))) m = parseSpongeMeta(zj(e) || {});
    else if ((e = pick(/(^|\/)paper-plugin\.yml$/i))) m = parseBukkitMeta(zt(e), 'paper');
    else if ((e = pick(/(^|\/)plugin\.yml$/i))) m = parseBukkitMeta(zt(e), 'bukkit');
    else if ((e = pick(/(^|\/)mcmod\.info$/i))) m = parseMcmodMeta(zj(e));
    if (!m && (e = pick(/^META-INF\/MANIFEST\.MF$/i))) m = parseManifest(zt(e));
    if (m) Object.assign(out, m);
    // 不少模组把 version 写成 ${file.jarVersion}（Gradle 的占位符），真正的版本在 MANIFEST.MF 里。
    // 不解析的话，列表和"已装同 id"提示里会一直显示这串占位符。
    if (!out.version || /^\$\{.*\}$/.test(out.version)) {
      const mf = pick(/^META-INF\/MANIFEST\.MF$/i);
      if (mf) { const mv = parseManifest(zt(mf)).version; if (mv) out.version = mv; }
    }
    // 各家的"游戏版本 / 加载器版本"都写在依赖表里，字段名不同；统一在这里提成 mcRange / loaderRange，
    // 后面的安装前检查只认这两个字段，不用为每种格式各写一套。
    if (!out.mcRange) { const d = (out.deps || []).find(x => x.id === 'minecraft'); if (d) out.mcRange = d.range || ''; }
    if (!out.loaderRange) { const d = (out.deps || []).find(x => ['neoforge', 'forge', 'fabricloader', 'quilt_loader'].includes(x.id)); if (d) out.loaderRange = d.range || ''; }
    // 没有模组元数据时再判"数据包 / 整合包"：这两种也必须能上传，但装法不同。
    if (!out.format) {
      if (pick(/^pack\.mcmeta$/i)) {
        const pm = zj(pick(/^pack\.mcmeta$/i)) || {};
        out.format = 'datapack'; out.kind = 'datapack';
        out.packFormat = Number((pm.pack && pm.pack.pack_format) || 0) || 0;
        out.description = typeof (pm.pack && pm.pack.description) === 'string' ? pm.pack.description : '';
      } else if (pick(/^modrinth\.index\.json$/i)) {
        const idx = zj(pick(/^modrinth\.index\.json$/i)) || {};
        out.format = 'mrpack'; out.kind = 'modpack';
        out.id = String(idx.versionId || '');
        out.name = String(idx.name || idx.versionId || '');
        out.files = (idx.files || []).length;
        const dep = idx.dependencies || {};
        out.mcRange = String(dep.minecraft || '');
        out.deps = Object.entries(dep).filter(([k]) => k !== 'minecraft').map(([id, range]) => ({ id, range: String(range || ''), required: true, side: 'BOTH' }));
      }
    }
  } catch (e) { out.error = String(e.message || e); }
  if (!out.id) out.id = fallbackModId(displayName);
  if (!out.kind) out.kind = out.format === 'bukkit' || out.format === 'paper' ? 'plugin' : (out.format ? 'mod' : '');
  if (!out.name) out.name = out.id;
  return out;
}
function hashFileAlgorithms(p, algs) {
  return new Promise((resolve, reject) => {
    const hs = (Array.isArray(algs) && algs.length ? algs : ['sha1']).map(a => [a, crypto.createHash(a)]);
    const s = fs.createReadStream(p);
    s.on('data', d => { for (const [, h] of hs) h.update(d); });
    s.on('end', () => { const out = {}; for (const [a, h] of hs) out[a] = h.digest('hex'); resolve(out); });
    s.on('error', reject);
  });
}
function sha1File(p) { return hashFileAlgorithms(p, ['sha1']).then(h => h.sha1); }
function safeFileName(name, ext) {
  let b = path.basename(String(name || '')).replace(/[\x00-\x1f\u007f<>:"/\\|?*]/g, '_').trim();
  if (!b || b === '.' || b === '..') b = 'upload' + (ext || '');
  if (b.length > 120) b = b.slice(-120);
  return b;
}
function defaultTarget(meta, rt) {
  if (meta.kind === 'datapack') return 'datapacks';
  if (meta.kind === 'modpack') return 'modpack';
  if (meta.kind === 'plugin') return 'plugins';
  if (meta.kind === 'mod') return 'mods';
  return (rt.family === 'bukkit' || rt.family === 'mixed') ? 'plugins' : 'mods';
}
function jarLoaderFit(meta, rt) {
  const fam = rt.family, f = meta.format;
  if (meta.kind === 'datapack') return { ok: true, why: '' };
  if (meta.kind === 'modpack') return { ok: true, why: '' };
  if (meta.kind === 'plugin') {
    if (fam === 'proxy') {
      if (rt.kind === 'velocity') {
        if (f === 'velocity') return { ok: true, why: '' };
        return { ok: false, why: '这是 Bungee/Bukkit 写法；Velocity 只加载带 velocity-plugin.json 的插件。' };
      }
      if (rt.kind === 'bungee') {
        if (f === 'bungee' || f === 'bukkit') return { ok: true, why: '' };
        return { ok: false, why: 'BungeeCord / Waterfall 只加载 bungee.yml（或老式 plugin.yml）的插件，这个包不是。' };
      }
      return { ok: false, why: '这是插件，当前代理端类型没认出来（' + rt.kindLabel + '），没法确认加载器。' };
    }
    if (f === 'bungee') return { ok: false, why: '这是 BungeeCord 代理插件，不能装进 ' + rt.kindLabel + ' 服务端的 plugins/。' };
    if (fam === 'bukkit' || fam === 'mixed') return { ok: true, why: '' };
    return { ok: false, why: '这个服务端是 ' + rt.kindLabel + '，没有 Bukkit/Paper 插件加载器；插件 jar 要放进 plugins/ 也只对插件服有效。' };
  }
  if (!f) return { ok: true, why: '' };                    // 认不出格式的库 jar：提醒，不拦
  if (f === 'neoforge') return fam === 'neoforge' ? { ok: true, why: '' } : { ok: false, why: '这是 NeoForge 模组（mods.toml），当前服务端是 ' + rt.kindLabel + '。' };
  if (f === 'forge') return fam === 'forge' ? { ok: true, why: '' } : { ok: false, why: '这是 Forge 模组（mods.toml），当前服务端是 ' + rt.kindLabel + '；Forge 与 NeoForge 的模组通常不能互换。' };
  if (f === 'fabric') {
    if (fam === 'fabric' || fam === 'quilt' || fam === 'mixed') return { ok: true, why: '' };
    return { ok: false, why: '这是 Fabric 模组（fabric.mod.json），当前服务端是 ' + rt.kindLabel + '。' };
  }
  if (f === 'quilt') {
    if (fam === 'quilt' || fam === 'fabric' || fam === 'mixed') return { ok: true, why: '' };
    return { ok: false, why: '这是 Quilt 模组，当前服务端是 ' + rt.kindLabel + '。' };
  }
  if (f === 'sponge') return fam === 'sponge' ? { ok: true, why: '' } : { ok: false, why: '这是 Sponge 插件，当前服务端是 ' + rt.kindLabel + '。' };
  if (f === 'bukkit' || f === 'paper') return { ok: false, why: '这是 Bukkit/Paper 插件，当前服务端是 ' + rt.kindLabel + '（没有插件加载器）。' };
  return { ok: true, why: '' };
}
// 安装前检查：每条 finding 都带 level（bad 阻止安装，warn/info 只提醒）和一句人话。
// 这里宁可多报一条"判断不了"，也不把"读不到版本"说成"版本不对" —— 后者会把人挡在门外。
function modFindings(meta, target, opts) {
  opts = opts || {};
  const rt = opts.runtime || serverRuntime();
  const installed = opts.installed || installedIndex();
  const batch = opts.batch || new Map();
  const fileName = opts.fileName || '';
  const f = [];
  const add = (level, code, text) => f.push({ level, code, text });
  if (meta.error) add('bad', 'bad-zip', '读不了这个包：' + meta.error);
  if (meta.kind === 'modpack') {
    add('bad', 'modpack', '这是整合包（' + meta.files + ' 个文件），不是单个 jar；面板这一版不直接展开整合包，请把里面的 mods/*.jar 上传。');
    return f;
  }
  if (!meta.format) add('warn', 'unknown-format', '没认出加载器元数据（不是模组/插件 jar，或是很老的格式）。可能是前置库，装之前先确认它到底属于哪个服务端。');
  if (meta.kind === 'datapack' && target !== 'datapacks') add('bad', 'wrong-target', '这是数据包（pack.mcmeta），应该装到世界目录的 datapacks 里。');
  if (meta.kind === 'plugin' && target === 'mods') add('bad', 'wrong-target', '这是插件，不是模组；插件要装到 plugins/。');
  if (meta.kind === 'mod' && target === 'plugins') add('bad', 'wrong-target', '这是模组，不是插件；模组要装到 mods/。');
  const fit = jarLoaderFit(meta, rt);
  if (!fit.ok) add('bad', 'loader-mismatch', fit.why);
  if (meta.environment === 'client') add('warn', 'client-only', '这个 jar 声明了客户端专用（environment: client）—— 装到服务端通常不会被加载，还可能在启动时刷一条 "invalid dist" 报错。');
  if (meta.mcRange && rt.mc) {
    const r = inRange(rt.mc, meta.mcRange);
    if (r === false) add('bad', 'mc-range', '它要求的游戏版本是 ' + meta.mcRange + '，这台服务端是 ' + rt.mc + '。');
    else if (r === null) add('info', 'mc-range-unknown', '版本范围 "' + meta.mcRange + '" 面板读不懂，没法判断是否适配 ' + rt.mc + '。');
  }
  if (meta.loaderRange && rt.loader) {
    const r = inRange(rt.loader, meta.loaderRange);
    if (r === false) add('bad', 'loader-range', '它要求的 ' + (meta.format || '加载器') + ' 版本是 ' + meta.loaderRange + '，这台服务端是 ' + rt.loader + '。');
    else if (r === null) add('info', 'loader-range-unknown', '加载器版本范围 "' + meta.loaderRange + '" 面板读不懂（可能是快照命名），没法判断。');
  }
  if (meta.format === 'bukkit' || meta.format === 'paper') {
    if (rt.mc && meta.apiVersion && /^\d+\.\d+/.test(meta.apiVersion)) {
      const a = meta.apiVersion.split('.').slice(0, 2).join('.'), b = rt.mc.split('.').slice(0, 2).join('.');
      if (a !== b) add('warn', 'api-version', '插件声明 api-version ' + meta.apiVersion + '，服务端是 ' + rt.mc + '；差大版本时 Paper 会拒绝加载（这条只是提醒，以服务端启动日志为准）。');
    }
  }
  const installedIds = new Set([...installed.keys()]);
  // 只有**启用**的 jar 才算满足依赖：前置躺在 mods_disabled/ 里时服务端启动根本不会加载它。
  // 但"同 id 有一份启用的"要优先看启用那份，不能因为停用副本后扫就把它盖成停用。
  const activeIds = new Set([...installed.entries()].filter(([, v]) => v.enabled !== false).map(([id]) => id));
  for (const d of meta.deps || []) {
    if (!d.required || (d.side && d.side === 'CLIENT')) continue;
    if (MOD_BUILTIN_IDS.has(String(d.id).toLowerCase())) continue;
    if (activeIds.has(d.id) || batch.has(d.id)) continue;
    const off = installed.get(d.id);
    if (off && off.enabled === false) {
      add('bad', 'dep-disabled', '必需前置 ' + d.id + ' 已经装了，但现在处于停用状态（' + off.dir + '/' + off.file
        + '）。启用它再装，否则服务端启动时不会加载这个前置。');
    } else {
      add('bad', 'missing-dep', '缺少必需前置 ' + d.id + (d.range ? '（要求 ' + d.range + '）' : '') + '。少了它服务端启动时通常会直接拒绝加载这个模组。');
    }
  }
  for (const id of meta.breaks || []) {
    // 停用中的冲突项不是真冲突（服务端根本不加载它）；只对启用的报 blocking。
    if (activeIds.has(id) || batch.has(id)) add('bad', 'conflict', '它声明与已安装的 ' + id + ' 冲突（breaks/breaks 列表）。');
  }
  const ex = installed.get(meta.id);
  if (ex) {
    if (ex.file === fileName) add('warn', 'same-file', '同名文件已存在（' + ex.dir + '/' + ex.file + '），安装会先把它备份再覆盖。');
    else add('warn', 'same-id', '已经装过同 id 的 ' + meta.id + '（' + ex.dir + '/' + ex.file + '）；安装会用它替换旧文件，旧文件进 panel/mod-backups。');
  }
  return f;
}
function modCompat(meta, target, runtime) {
  const rt = runtime || serverRuntime();
  const f = [];
  const add = (level, code, text) => f.push({ level, code, text });
  if (!meta || meta.error) { add('bad', 'bad-zip', '读不了这个包：' + String((meta && meta.error) || '未知错误')); return f; }
  if (!meta.format) add('info', 'unknown-format', '没认出加载器元数据，无法判断它属于哪个服务端。');
  if (meta.kind === 'plugin' && target === 'mods') add('bad', 'wrong-target', '这是插件，却放在 mods/；插件服应放进 plugins/。');
  if (meta.kind === 'mod' && target === 'plugins') add('bad', 'wrong-target', '这是模组，却放在 plugins/；模组应放进 mods/。');
  const fit = jarLoaderFit(meta, rt);
  if (!fit.ok) add('bad', 'loader-mismatch', fit.why);
  if (meta.environment === 'client') add('warn', 'client-only', '声明为客户端专用，装在服务端通常不会加载。');
  if (!meta.mcRange && rt.mc) add('info', 'mc-range-missing', '这个 jar 没声明游戏版本范围，无法只凭元数据判断；以启动日志为准。');
  if (meta.mcRange && rt.mc) {
    const r = inRange(rt.mc, meta.mcRange);
    if (r === false) add('bad', 'mc-range', '它要求游戏版本 ' + meta.mcRange + '，当前服务端是 ' + rt.mc + '。');
    else if (r === null) add('info', 'mc-range-unknown', '版本范围 "' + meta.mcRange + '" 面板读不懂，无法判断是否适配 ' + rt.mc + '。');
  }
  if (meta.loaderRange && rt.loader) {
    const r = inRange(rt.loader, meta.loaderRange);
    if (r === false) add('bad', 'loader-range', '它要求加载器版本 ' + meta.loaderRange + '，当前是 ' + rt.loader + '。');
    else if (r === null) add('info', 'loader-range-unknown', '加载器版本范围 "' + meta.loaderRange + '" 读不懂。');
  }
  if (meta.format === 'bukkit' || meta.format === 'paper') {
    if (rt.mc && meta.apiVersion && /^\d+\.\d+/.test(meta.apiVersion)) {
      const a = meta.apiVersion.split('.').slice(0, 2).join('.'), b = rt.mc.split('.').slice(0, 2).join('.');
      if (a !== b) add('warn', 'api-version', '插件声明 api-version ' + meta.apiVersion + '，当前服务端是 ' + rt.mc + '。');
    }
  }
  return f;
}
function installedIndex() {
  const map = new Map();
  // 启用目录先扫、停用目录后扫，但**启用的记录不许被停用副本盖掉**：
  // 以前 disabled 后扫会覆盖同名 id，于是安装前检查把"前置只在停用目录里"当成已满足，
  // 装完开服才发现前置根本没加载。这里显式按 enabled 优先合并。
  for (const sub of ['mods', 'plugins', 'mods_disabled', 'plugins_disabled']) {
    const dir = path.join(SERVER_DIR, sub);
    let list = [];
    try { list = fs.readdirSync(dir).filter(f => /\.jar$/i.test(f)); } catch (e) { continue; }
    for (const file of list) {
      try {
        const m = modMetaOf(path.join(dir, file));
        if (!m.id) continue;
        const enabled = !/_disabled$/i.test(sub);
        const old = map.get(m.id);
        if (!old || (enabled && !old.enabled)) {
          map.set(m.id, { file, dir: sub, ext: sub.replace('_disabled', ''), meta: m, enabled });
        }
      } catch (e) {}
    }
  }
  return map;
}
function modStageDir() { ensureDir(MOD_STAGING); return MOD_STAGING; }
const MOD_STAGE_ID_RE = /^[a-f0-9]{16}$/;
const MOD_STAGE_FILE_RE = /^[a-f0-9]{16}\.(?:jar|zip|mrpack)$/;
// 暂存元数据在盘上是可以被手工改的：j.file 若拼成 ../xxx 或绝对路径，清理/安装/删除就会动到暂存目录外的文件。
// 这里统一把"这个 id 对应的暂存二进制"锁死在 panel/mod-staging/<id>.<jar|zip|mrpack> 这一个形状里。
function modStageFileOf(id, file) {
  if (!MOD_STAGE_ID_RE.test(String(id || ''))) return '';
  const f = String(file || '');
  if (!MOD_STAGE_FILE_RE.test(f) || f.slice(0, 16) !== id) return '';
  const base = path.resolve(MOD_STAGING);
  const abs = path.resolve(base, f);
  return path.dirname(abs) === base ? abs : '';
}
function stageRecordOk(j, id) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
  if (typeof id !== 'string' || !MOD_STAGE_ID_RE.test(id) || j.id !== id) return false;
  if (!modStageFileOf(id, j.file)) return false;
  if (!j.meta || typeof j.meta !== 'object' || Array.isArray(j.meta)) return false;
  if (typeof j.name !== 'string' || !j.name || j.name.length > 255 || path.basename(j.name) !== j.name || /[\\/\0]/.test(j.name)) return false;
  return true;
}
function stageForeignServer(j) {
  if (!j || !j.serverDir) return false;
  if (typeof j.serverDir !== 'string') return true;
  try { return path.resolve(j.serverDir) !== path.resolve(SERVER_DIR); } catch (e) { return true; }
}
function cleanModStaging() {
  let list = [];
  try { list = fs.readdirSync(MOD_STAGING); } catch (e) { return 0; }
  let n = 0;
  for (const f of list) {
    const p = path.join(MOD_STAGING, f);
    if (f.endsWith('.json')) {
      const j = json(p, null);
      const bin = j && stageRecordOk(j, typeof j.id === 'string' ? j.id : '') ? modStageFileOf(j.id, j.file) : '';
      let keep = false;
      try { keep = !!(j && j.at && Date.now() - j.at < MOD_STAGE_TTL && bin && fs.existsSync(bin)); } catch (e) {}
      if (!keep) {
        try { fs.unlinkSync(p); } catch (e) {}
        // 只删经过形状校验、确实落在暂存区内的那个文件；元数据被改坏时绝不能顺着 j.file 删到外面去。
        if (bin) { try { fs.unlinkSync(bin); } catch (e) {} }
        n++;
      }
    } else if (!list.includes(f.replace(/\.[^.]+$/, '.json'))) {
      // 没有元数据记录的半截文件（上传中途面板被杀）：超过一天就清掉
      try { if (Date.now() - fs.statSync(p).mtimeMs > MOD_STAGE_TTL) { fs.unlinkSync(p); n++; } } catch (e) {}
    }
  }
  return n;
}
function stagedList() {
  let list = [];
  try { list = fs.readdirSync(MOD_STAGING).filter(f => f.endsWith('.json')); } catch (e) { return []; }
  const out = [];
  for (const f of list) {
    const j = json(path.join(MOD_STAGING, f), null);
    const id = j && typeof j.id === 'string' ? j.id : '';
    if (!stageRecordOk(j, id) || f !== id + '.json') continue;
    const file = modStageFileOf(id, j.file);
    if (!file) continue;
    try { if (!fs.statSync(file).isFile()) continue; } catch (e) { continue; }
    out.push(Object.assign({}, j, { at: j.at || 0 }));
  }
  return out.sort((a, b) => b.at - a.at);
}
function stageView(j, runtime) {
  const rt = runtime || serverRuntime();
  const installed = installedIndex();
  const findings = modFindings(j.meta, j.target, { runtime: rt, installed, fileName: j.name });
  const foreign = stageForeignServer(j);
  if (foreign) findings.unshift({ level: 'bad', code: 'stage-server',
    text: '这个暂存包是为另一台服务端准备的（' + String(j.serverDir) + '），和当前目录不是同一个；切回那台服安装，或重新按当前版本取回。' });
  return {
    id: j.id, at: j.at, name: j.name, target: j.target, size: j.size, sha1: j.sha1, source: j.source || '上传',
    serverDir: typeof j.serverDir === 'string' ? j.serverDir : '', serverMismatch: foreign, stageRuntime: j.stageRuntime || null,
    meta: j.meta, findings
  };
}
function readStage(id) {
  if (!MOD_STAGE_ID_RE.test(String(id || ''))) return null;
  const p = path.join(MOD_STAGING, id + '.json');
  const j = json(p, null);
  if (!stageRecordOk(j, id)) return null;
  const file = modStageFileOf(id, j.file);
  if (!file) return null;
  try { if (!fs.statSync(file).isFile()) return null; } catch (e) { return null; }
  return Object.assign({}, j, { path: file });
}
function clearModCaches() {
  memoClear('mods'); memoClear('integrity'); memoClear('modhealth'); memoClear('modcheck'); memoClear('asset');
  clearModUpdateCache();
  // zipCache / SHA_CACHE 都以「路径 + 大小 + mtime」为键，文件一变就自动失效；不要因为一次装/删模组
  // 把其余几十个 jar 的解析结果和 SHA1 全清掉——否则下一次列表/体检/巡检报告要重读整包（实测冷算 2~3 秒）。
  try { jarCache = null; } catch (e) {}
  try { PACK_IDX = { at: 0, key: '', data: null }; } catch (e) {}
  try { CAPS = { at: 0, val: null }; } catch (e) {}
}
function backupModFile(sub, file, baseDir) {
  const safe = safeFileName(file);
  const destDir = path.join(MOD_BACKUPS, stampTs(new Date()));
  ensureDir(destDir);
  let dest = path.join(destDir, safe), i = 1;
  while (fs.existsSync(dest)) dest = path.join(destDir, safe.replace(/(\.[^.]+)$/, '') + '-' + (i++) + (path.extname(safe) || ''));
  // baseDir 用于数据包这种不在 SERVER_DIR/<sub> 下的目标；不传时仍按老的 mods/plugins 规则。
  const src = baseDir ? path.join(baseDir, file) : path.join(SERVER_DIR, sub, file);
  try { fs.copyFileSync(src, dest); fs.unlinkSync(src); } catch (e) { throw new Error('备份旧文件失败：' + (e.message || e)); }
  return path.relative(__dirname, dest).replace(/\\/g, '/');
}
function logModInstall(entry) {
  try {
    const all = json(MOD_LOG, []);
    const arr = Array.isArray(all) ? all : [];
    arr.unshift(Object.assign({ at: Date.now() }, entry));
    writeJsonSafe(MOD_LOG, arr.slice(0, 500));
  } catch (e) {}
}
function recordProvenance(entry) {
  if (!entry || !entry.market || !entry.market.projectId || !entry.sha1) return;
  try {
    const f = json(PROV_F, { jars: {} });
    const jars = f.jars && typeof f.jars === 'object' ? f.jars : {};
    for (const r of (entry.replaced || [])) delete jars[r.file];
    const pv = entry.provenance && typeof entry.provenance === 'object' ? entry.provenance : null;
    jars[entry.file] = pv && pv.patched
      ? { project: String(entry.market.projectId), version: String(entry.version || ''),
        officialSha1: String(pv.officialSha1 || entry.sha1), localSha1: String(entry.sha1),
        tier: 'patched', note: String(pv.note || '面板安装时自动做的最小兼容修复（其余字节与官方一致）。') }
      : { project: String(entry.market.projectId), version: String(entry.version || ''),
        officialSha1: String(entry.sha1), tier: 'official', note: '面板从 ' + (entry.market.source || '外部源') + ' 安装（' +
          (entry.market.versionName || entry.version || '') + '）' };
    f.jars = jars;
    writeJsonSafe(PROV_F, f);
  } catch (e) {}
}
// 模组安装记录 / 一键回滚：只认 panel/mods-install.json 里真有的条目，不认前端传路径。
// 安装时旧 jar 已复制到 panel/mod-backups/<时间戳>/；回滚就是把当前 jar 再移进 mod-trash，
// 然后把当时备份的旧 jar 复制回原目录（备份本身保留，回滚一次后悔还能再来）。
function modHistoryView(e) {
  const dir = String(e && e.dir || '');
  const old = Array.isArray(e && e.replaced) ? e.replaced : [];
  // 安装台账是面板级的，但面板可以随时切服务端：不带 serverDir 的老记录分不清是哪台服，
  // 拿它回滚就可能把另一台服的同名 jar 移进回收站。宁可标"不可回滚"，也不冒险。
  let foreign = true;
  try { foreign = !e.serverDir || path.resolve(String(e.serverDir)) !== path.resolve(SERVER_DIR); } catch (x) { foreign = true; }
  const replaced = old.map(r => {
    const rel = String(r && r.backup || '');
    let exists = false, bytes = 0;
    try {
      const abs = path.resolve(__dirname, rel);
      const relToRoot = path.relative(path.resolve(MOD_BACKUPS), abs);
      exists = !!relToRoot && !relToRoot.startsWith('..') && !path.isAbsolute(relToRoot) && fs.existsSync(abs);
      if (exists) bytes = fs.statSync(abs).size;
    } catch (x) {}
    return { file: String(r && r.file || ''), backup: rel, exists, bytes };
  });
  let current = '';
  const curFile = String(e && e.file || '');
  // 和 modRollbackPlan 用同一套文件名校验：坏记录里的 ../xxx 不能拿来探测 SERVER_DIR 外的文件、更不能因此标成可回滚。
  try {
    if (['mods', 'plugins'].includes(dir) && curFile && safeFileName(curFile) === curFile && path.basename(curFile) === curFile) {
      for (const sub of [dir, dir + '_disabled']) {
        if (fs.existsSync(path.join(SERVER_DIR, sub, curFile))) { current = curFile; break; }
      }
    }
  } catch (x) {}
  return {
    at: +e.at || 0, file: String(e.file || ''), dir, target: String(e.target || dir),
    name: String(e.name || ''), version: String(e.version || ''), source: String(e.source || '上传'),
    size: +e.size || 0, current, replaced,
    canRollback: !foreign && ['mods', 'plugins'].includes(dir) && (!!current || replaced.some(r => r.exists)),
    why: foreign ? '这条安装记录不属于当前服务端（或早于 3.46 没有 serverDir），不回滚以免动到另一台服的文件'
      : (['mods', 'plugins'].includes(dir) ? '' : '这条记录的目标是 ' + (dir || '?') + '，暂不支持一键回滚（只支持 mods / plugins）')
  };
}
function modInstallHistory() {
  const all = json(MOD_LOG, []);
  return (Array.isArray(all) ? all : []).slice(0, 40).map(modHistoryView);
}
function modRollbackPlan(entry) {
  const dir = String(entry.dir || '');
  if (!['mods', 'plugins'].includes(dir)) throw new Error('只支持回滚 mods / plugins，这条记录是 ' + (dir || '未知') + '（数据包请手动恢复）');
  const file = String(entry.file || '');
  if (!file || safeFileName(file) !== file || path.basename(file) !== file) throw new Error('记录里的文件名不合法');
  const base = path.join(SERVER_DIR, dir);
  ensureDir(base);
  const olds = [];
  for (const r of (Array.isArray(entry.replaced) ? entry.replaced : [])) {
    const oldFile = String(r && r.file || '');
    const rel = String(r && r.backup || '');
    if (!oldFile || safeFileName(oldFile) !== oldFile || path.basename(oldFile) !== oldFile) throw new Error('旧版本文件名不合法');
    const abs = path.resolve(__dirname, rel);
    const relToRoot = path.relative(path.resolve(MOD_BACKUPS), abs);
    if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) throw new Error('备份路径不在 panel/mod-backups 下');
    if (!fs.existsSync(abs)) continue;                      // 备份被手工删了：跳过，但下面会如实报出来
    olds.push({ file: oldFile, abs, backup: rel });
  }
  let cur = null;
  for (const sub of [dir, dir + '_disabled']) {
    try { if (fs.existsSync(path.join(SERVER_DIR, sub, file))) { cur = { file, sub }; break; } } catch (x) {}
  }
  if (!cur && !olds.length) throw new Error('当前 jar 和旧版本备份都不在，没有可回滚的内容');
  return { dir, file, base, olds, cur };
}
function rollbackModInstall(at, file, confirm) {
  const all = json(MOD_LOG, []);
  const entry = (Array.isArray(all) ? all : []).find(e => +e.at === +at && String(e.file) === String(file));
  if (!entry) throw new Error('安装记录里找不到这一条（可能已被清理）');
  if (!entry.serverDir || path.resolve(String(entry.serverDir)) !== path.resolve(SERVER_DIR))
    throw new Error('这条安装记录不属于当前服务端（或早于 3.46 没有 serverDir），不能拿它回滚');
  const plan = modRollbackPlan(entry);
  const view = modHistoryView(entry);
  if (confirm !== true) {
    return { dryRun: true, entry: view, note: '会先把当前 ' + (plan.cur ? plan.cur.sub + '/' + plan.cur.file : '（没有当前文件）')
      + ' 移进 panel/mod-trash/，再恢复 ' + plan.olds.length + ' 个旧版本。备份不会删除。' };
  }
  const trashed = [], restored = [];
  if (plan.cur) trashed.push({ file: plan.cur.file, dir: plan.cur.sub, trash: trashModFile(plan.cur.sub, plan.cur.file) });
  for (const old of plan.olds) {
    const dest = path.join(plan.base, old.file);
    if (fs.existsSync(dest)) trashed.push({ file: old.file, dir: plan.dir, trash: trashModFile(plan.dir, old.file) });
    fs.copyFileSync(old.abs, dest);
    restored.push({ file: old.file, dir: plan.dir, from: old.backup });
  }
  clearModCaches();
  const assetRebuild = plan.dir === 'mods' ? scheduleAssetRebuild('回滚模组') : null;
  audit('panel', '回滚模组安装：' + plan.file + '（' + plan.dir + '）'
    + '；移入回收站 ' + trashed.length + ' 个，恢复 ' + restored.length + ' 个旧版本');
  return { ok: true, restored, trashed, restart: true, assetRebuild,
    note: '已恢复 ' + restored.length + ' 个旧文件' + (trashed.length ? '，当前 ' + trashed.length + ' 个文件进了 panel/mod-trash/' : '')
      + '。要重启游戏服才会生效。' };
}
function streamToFile(req, dest, max) {
  return new Promise((resolve, reject) => {
    let n = 0, done = false, ws = null;
    const rmPart = () => { try { fs.unlinkSync(dest); } catch (e2) {} };
    const fail = e => {
      if (done) return; done = true;
      try { req.unpipe(ws); } catch (e2) {}
      try { req.destroy(); } catch (e2) {}
      // 写流要先销毁、等它 close（文件句柄关掉）再删：Windows 上句柄还开着时 unlink 会 EPERM，
      // 旧写法把错误吞掉，半个 .part 就留在 mod-staging 里了。
      if (ws && !ws.destroyed) { ws.once('close', rmPart); try { ws.destroy(); } catch (e2) { rmPart(); } }
      else rmPart();
      reject(e);
    };
    const cl = +req.headers['content-length'] || 0;
    if (cl > max) return fail(new Error('文件超过 ' + Math.round(max / 1048576) + ' MB 上限'));
    ws = fs.createWriteStream(dest, { flags: 'wx' });
    req.on('data', c => { n += c.length; if (n > max) fail(new Error('文件超过 ' + Math.round(max / 1048576) + ' MB 上限')); });
    req.on('aborted', () => fail(new Error('上传中断')));
    req.on('error', fail);
    ws.on('error', fail);
    ws.on('finish', () => { if (!done) { done = true; resolve(n); } });
    req.pipe(ws);
  });
}
function ipv4Private(p) {
  if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  if (p[0] >= 224) return true;
  return false;
}
function ipv6Bytes(ip) {
  let s = String(ip || '').trim().toLowerCase().split('%')[0];
  if (!s.includes(':')) return null;
  const dbl = s.split('::');
  if (dbl.length > 2) return null;
  const v4 = arr => {
    if (!arr.length) return arr;
    const last = arr[arr.length - 1];
    if (!net.isIPv4(last)) return arr;
    const p = last.split('.').map(Number);
    return arr.slice(0, -1).concat([((p[0] << 8) | p[1]).toString(16), ((p[2] << 8) | p[3]).toString(16)]);
  };
  const head = v4(dbl[0] ? dbl[0].split(':') : []);
  const tail = v4(dbl.length === 2 && dbl[1] ? dbl[1].split(':') : []);
  if (dbl.length === 1) { if (head.length !== 8) return null; }
  const missing = 8 - head.length - tail.length;
  if (dbl.length === 2 ? missing < 1 : missing !== 0) return null;
  const parts = head.concat(new Array(dbl.length === 2 ? missing : 0).fill('0'), tail);
  if (parts.length !== 8 || parts.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const b = [];
  for (const g of parts) { const v = parseInt(g, 16); b.push(v >> 8, v & 255); }
  return b;
}
function isPrivateAddress(ip) {
  const raw = String(ip || '').trim();
  if (!raw) return true;
  if (net.isIPv4(raw)) return ipv4Private(raw.split('.').map(Number));
  const b = ipv6Bytes(raw);
  if (!b) return false;
  if (b.every(x => x === 0)) return true;                               // ::
  if (b.slice(0, 15).every(x => x === 0) && b[15] === 1) return true;   // ::1
  if ((b[0] & 0xfe) === 0xfc) return true;                              // ULA fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;             // link-local fe80::/10
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true;             // site-local fec0::/10
  if (b[0] === 0xff) return true;                                       // multicast ff00::/8
  // IPv4-mapped (::ffff:a.b.c.d / ::ffff:7f00:1) 与 IPv4-compatible (::a.b.c.d) 都要拆出低 32 位再判
  if (b.slice(0, 10).every(x => x === 0) && ((b[10] === 0xff && b[11] === 0xff) || (b[10] === 0 && b[11] === 0)))
    return ipv4Private([b[12], b[13], b[14], b[15]]);
  if (b[0] === 0x20 && b[1] === 0x02) return ipv4Private([b[2], b[3], b[4], b[5]]);   // 6to4 2002::/16 内嵌 IPv4
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return ipv4Private([b[12], b[13], b[14], b[15]]); // NAT64
  return false;
}
// 从直链取 jar：只收 https、每一跳都重新解析并检查"是不是内网地址"（挡 SSRF / DNS 重绑定），
// 直接连解析出来的 IP（TLS 仍按原域名校验证书），大小有上限、跳转有次数上限。
async function fetchUrlToFile(rawUrl, dest, max) {
  const dns = require('dns');
  let url = String(rawUrl || '').trim();
  if (!/^https:\/\//i.test(url)) { const e = new Error('只接受 https:// 直链。http 链接请先下载到本机再上传。'); e.badRequest = true; throw e; }
  for (let hop = 0; hop <= 5; hop++) {
    const u = new URL(url);
    if (u.protocol !== 'https:') { const e = new Error('跳转到了非 https 地址，已停止'); e.badRequest = true; throw e; }
    if (u.username || u.password) { const e = new Error('链接里不能带用户名/密码'); e.badRequest = true; throw e; }
    const host = u.hostname;
    if (!host || /^(localhost|.*\.local|metadata\.google\.internal|169\.254\.169\.254)$/i.test(host)) {
      const e = new Error('这个主机名不允许从面板访问'); e.badRequest = true; throw e;
    }
    let addrs = [];
    try { addrs = await dns.promises.lookup(host, { all: true, verbatim: true }); } catch (e) { throw new Error('解析不了域名 ' + host + '：' + e.message); }
    if (!addrs.length) throw new Error('解析不了域名 ' + host);
    if (addrs.some(a => isPrivateAddress(a.address))) throw new Error('链接指向内网地址（' + host + '），面板拒绝访问');
    // 这台机器上 IPv6 是坏的（TCP 连上却不回/直接挂）：Modrinth 的 CDN 第一个地址常常是 IPv6。
    // 因此只挑 IPv4 直连；没有 IPv4 就明确失败，不要拿 addrs[0] 去赌。
    const v4 = addrs.filter(a => a.family === 4 || net.isIPv4(a.address));
    if (!v4.length) throw new Error('这个域名没有 IPv4 地址（本机 IPv6 不可用），下载不了：' + host);
    const ip = v4[0].address;
    const res = await new Promise((resolve, reject) => {
      const r = require('https').request({
        protocol: 'https:', hostname: ip, port: u.port || 443, path: u.pathname + u.search, method: 'GET', family: 4,
        ecdhCurve: MARKET.PQ_TLS_GROUP || undefined,
        servername: host, headers: { Host: u.host, 'User-Agent': 'MC-Server-Panel/' + VERSION, Accept: '*/*' }, timeout: 60000
      }, resolve);
      r.on('timeout', () => r.destroy(new Error('下载超时（60 秒）')));
      r.on('error', reject);
      r.end();
    });
    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      const loc = res.headers.location;
      res.resume();
      if (!loc) throw new Error('服务器返回了跳转，但没有 Location');
      url = new URL(loc, u).toString();
      continue;
    }
    if (res.statusCode !== 200) { res.resume(); throw new Error('下载失败：HTTP ' + res.statusCode); }
    const len = +res.headers['content-length'] || 0;
    if (len > max) { res.destroy(); throw new Error('文件超过 ' + Math.round(max / 1048576) + ' MB 上限'); }
    await new Promise((resolve, reject) => {
      let n = 0, done = false;
      const ws = fs.createWriteStream(dest, { flags: 'wx' });
      const rmPart = () => { try { fs.unlinkSync(dest); } catch (e2) {} };
      // 和 streamToFile 同一个坑：Windows 上句柄没关时 unlink 会 EPERM 且被吞掉，半个文件留在暂存区。
      // 所以先停管道、销毁写流，等它 close（文件句柄关掉）再删。
      const fail = e => {
        if (done) return; done = true;
        try { res.unpipe(ws); } catch (e2) {}
        try { res.destroy(); } catch (e2) {}
        if (!ws.destroyed) { ws.once('close', rmPart); try { ws.destroy(); } catch (e2) { rmPart(); } }
        else rmPart();
        reject(e);
      };
      res.on('data', c => { n += c.length; if (n > max) fail(new Error('文件超过 ' + Math.round(max / 1048576) + ' MB 上限')); });
      res.on('error', fail); ws.on('error', fail);
      ws.on('finish', () => { if (!done) { done = true; resolve(n); } });
      res.pipe(ws);
    });
    return { bytes: fs.statSync(dest).size, url };
  }
  throw new Error('跳转次数过多（超过 5 次）');
}
// 安装：只认 staging 里的记录（不认客户端传路径），目标目录由服务端按 kind 决定。
// 同名/同 id 的旧文件先复制到 panel/mod-backups/<时间戳>/ 再删 —— 面板不提供"直接覆盖不备份"。
function installStaged(st, opts) {
  opts = opts || {};
  if (!SERVER_DIR) throw new Error('还没找到服务端目录');
  const target = ['mods', 'plugins', 'datapacks'].includes(st.target) ? st.target : defaultTarget(st.meta, serverRuntime());
  const dirName = target === 'datapacks' ? 'datapacks' : target;
  if (target === 'datapacks' && !worldDir()) throw new Error('找不到世界目录，装不了数据包（去「设置」页把主世界目录指一下）');
  const base = target === 'datapacks' ? path.join(worldDir(), 'datapacks') : path.join(SERVER_DIR, dirName);
  if (!base) throw new Error('找不到世界目录，装不了数据包');
  ensureDir(base);
  const destName = safeFileName(st.name);
  const dest = path.join(base, destName);
  if (path.dirname(dest) !== path.resolve(base)) throw new Error('文件名不合法');
  const replaced = [];
  // 同 id 的旧版本（文件名通常带版本号）先挪走，避免 mods/ 里同时存在两份同 id。
  // 旧文件可能在 *_disabled 里：同名时也必须先处理，否则启用时两目录各一份、以后永远报
  // 「mods 里已经有同名文件」（audit 里这条是实测踩到的）。
  const idx = installedIndex();
  const old = idx.get(st.meta.id);
  if (old) {
    const oldBase = path.join(SERVER_DIR, old.dir);
    if (old.file !== destName || path.resolve(oldBase) !== path.resolve(base)) {
      replaced.push({ file: old.file, backup: backupModFile(old.dir, old.file, oldBase) });
    }
  }
  if (fs.existsSync(dest)) replaced.push({ file: destName, backup: backupModFile(dirName, destName, base) });
  const tmp = path.join(base, '.' + destName + '.tmp-' + process.pid);
  fs.copyFileSync(st.path, tmp);
  try { fs.renameSync(tmp, dest); } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw new Error('写入失败：' + (e.message || e)); }
  const entry = { file: destName, dir: dirName, target, id: st.meta.id, name: st.meta.name, version: st.meta.version,
    sha1: st.sha1, size: st.size, source: st.source || '上传', replaced, at: Date.now(), market: st.market || null,
    provenance: st.provenance || null, serverDir: SERVER_DIR };
  logModInstall(entry);
  recordProvenance(entry);
  audit('panel', '安装' + (target === 'plugins' ? '插件' : target === 'datapacks' ? '数据包' : '模组') + ' ' + destName
    + '（id=' + st.meta.id + '，sha1=' + String(st.sha1 || '').slice(0, 10) + '…，来源 ' + (st.source || '上传') + '）'
    + (replaced.length ? '；旧文件已备份：' + replaced.map(r => r.backup).join('、') : ''));
  return entry;
}
// 把"一批暂存文件"从预检走到安装。上传路由和外部模组源共用这一份，避免两边各写一套
// 检查顺序（一边先装后查、一边先查后装，迟早出现"网页说拦住了，实际已经写进去"）。
function installStagedBatch(stages, force, opts) {
  opts = opts || {};
  if (!Array.isArray(stages) || !stages.length) return { ok: false, error: '没有可安装的文件（暂存区为空，或文件已被清理）' };
  const rt = opts.runtime || serverRuntime();
  const installed = installedIndex();
  const batch = new Map();
  for (const st of stages) batch.set(st.meta.id, st.name);
  // Map 按 id 去重，同 id 的两份会被折叠成一份；以前 batch-dup 检查拿它反查自己，
  // 永远不可能命中，于是同一批里的两个同 id 包会依次安装、后者把前者覆盖。
  const idCount = new Map();
  for (const st of stages) idCount.set(st.meta.id, (idCount.get(st.meta.id) || 0) + 1);
  const dupIds = new Set([...idCount].filter(([, n]) => n > 1).map(([id]) => id));
  const blocked = [];
  for (const st of stages) {
    const findings = modFindings(st.meta, st.target, { runtime: rt, installed, batch, fileName: st.name });
    if (dupIds.has(st.meta.id)) findings.push({ level: 'bad', code: 'batch-dup',
      text: '这一批里有两份同 id（' + st.meta.id + '）的包，服务端只会认其中一份；一次只装一份，或先确认哪份要保留。' });
    if (findings.some(x => x.level === 'bad')) blocked.push({ id: st.id, name: st.name, meta: st.meta, findings });
  }
  if (blocked.length && force !== true) {
    return { ok: false, blocked, staged: stages.map(st => stageView(st)),
      note: '有会阻止安装的项。确认要装就带 force:true 再发一次 —— 面板会照装，但服务端可能起不来。' };
  }
  const rows = [];
  let failed = '';
  for (const st of stages) {
    try {
      rows.push(installStaged(st, {}));
      try { fs.unlinkSync(st.path); } catch (e) {}
      try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e) {}
    } catch (e) {
      failed = '安装 ' + st.name + ' 失败：' + (e.message || e);
      break;
    }
  }
  // 中途失败也要清缓存：前面的文件已经落盘了，旧代码直接 return，模组列表/指纹/更新扫描
  // 会一直拿着安装前的缓存，页面看起来"明明装了却搜不到"。
  clearModCaches();
  const needRestart = rows.some(r => r.target !== 'datapacks');
  const assetRebuild = rows.some(r => r.target === 'mods') && opts.deferAssetRebuild !== true
    ? scheduleAssetRebuild('安装模组') : null;
  if (failed) return { ok: false, error: failed, installed: rows, restart: needRestart, assetRebuild };
  return { ok: true, installed: rows, restart: needRestart, assetRebuild,
    note: needRestart ? '已装好 ' + rows.length + ' 个，需要重启游戏服才会加载（面板不替你重启）。'
      + (assetRebuild && (assetRebuild.scheduled || assetRebuild.queued) ? ' ' + assetRebuild.note : '')
      : '数据包已放好；启停/重载数据包用 RCON 的 datapack 指令或重启服务端。' };
}
// 外部模组源：解析出"要下载哪些文件"后，逐个落到暂存区，复用上传路径的校验/预检。
// 依赖只自动取 required；遇到作者禁止第三方下载（CurseForge downloadUrl=null）或取不到前置时，
// 把原因写成一条红项留在暂存区，不静默跳过、也不假装装好了。
async function stageMarketProject(source, projectId, opts) {
  opts = opts || {};
  const rt = opts.runtime || serverRuntime();
  const kind = opts.kind === 'plugin' ? 'plugin' : 'mod';
  const apiKey = CFG.curseforgeApiKey || '';
  const root = await MARKET.resolve({ source, projectId, kind, runtime: rt, apiKey, preferStable: opts.preferStable === true });
  if (!root.ok) return { ok: false, error: root.error || '取不到这个项目' };
  if (root.downloadable === false || !root.file || !root.file.url)
    return { ok: false, error: '作者没有开放第三方下载，面板不能直接取。到项目页手动下载后再上传：' + (root.url || '') };
  ensureDir(MOD_STAGING);
  const installed = installedIndex();
  const seen = new Set(), queue = [root], staged = [], errors = [];
  const depthMax = 4;
  for (let depth = 0; depth < depthMax && queue.length; depth++) {
    const level = queue.splice(0);
    for (const res of level) {
      const key = String(res.source || source) + ':' + String(res.projectId || '');
      if (!res.projectId || seen.has(key)) continue;
      seen.add(key);
      const fname = safeFileName(res.file && res.file.name, '.jar');
      if (!/\.(jar|zip)$/i.test(fname)) { errors.push('不是 jar/zip：' + fname); continue; }
      const id = crypto.randomBytes(8).toString('hex');
      const ext = path.extname(fname).toLowerCase();
      const dest = path.join(MOD_STAGING, id + ext);
      let gotHashes = { sha1: '' };
      try {
        await fetchUrlToFile(res.file.url, dest, MOD_MAX);
        const want1 = String(res.file.sha1 || '').trim().toLowerCase();
        const want512 = String(res.file.sha512 || '').trim().toLowerCase();
        // 以前只看 sha1：源站只给 sha512（或 sha1 缺失）时等于完全不校验；现在有一份就校验一份。
        // sha1 总是顺手算出来写进暂存记录，后续更新扫描/指纹比对都要用。
        gotHashes = await hashFileAlgorithms(dest, want512 ? ['sha1', 'sha512'] : ['sha1']);
        const got1 = String(gotHashes.sha1 || '').toLowerCase();
        const got512 = String(gotHashes.sha512 || '').toLowerCase();
        if (want1 && got1 !== want1) throw new Error('SHA1 对不上（可能是下载镜像/代理改过内容）');
        if (want512 && got512 !== want512) throw new Error('SHA-512 对不上（可能是下载镜像/代理改过内容）');
      } catch (e) {
        try { fs.unlinkSync(dest); } catch (e2) {}
        errors.push((res.title || fname) + '：' + (e.message || e));
        continue;
      }
      const meta = readModMeta(dest, fname);
      if (meta.error) {
        try { fs.unlinkSync(dest); } catch (e) {}
        errors.push(fname + '：' + meta.error);
        continue;
      }
      // 自动取回依赖时不要顺手把已安装的前置替换成"最新版"：那等于在用户没确认的情况下升级前置。
      // 已装就跳过，让根模组的依赖检查按现有 jar 去判；要升级前置请单独点它。
      if (depth > 0 && installed.has(meta.id)) {
        try { fs.unlinkSync(dest); } catch (e) {}
        continue;
      }
      const target = defaultTarget(meta, rt);
      const batch = new Map(staged.map(s => [s.meta.id, s.name]));
      const findings = modFindings(meta, target, { runtime: rt, installed, batch, fileName: fname });
      const rec = { id, at: Date.now(), name: fname, file: id + ext, target, size: fs.statSync(dest).size,
        serverDir: SERVER_DIR, stageRuntime: { mc: rt.mc, kind: rt.kind, label: rt.kindLabel },
        sha1: String(res.file.sha1 || gotHashes.sha1 || '').toLowerCase(), source: (res.source || source) + ' · ' + (res.title || res.slug || res.projectId),
        market: { source: res.source || source, projectId: String(res.projectId), versionId: res.versionId || '', versionName: res.versionName || '', url: res.url || '' },
        meta, findings };
      if (!writeJsonSafe(path.join(MOD_STAGING, id + '.json'), rec)) {
        try { fs.unlinkSync(dest); } catch (e) {}
        return { ok: false, error: '暂存记录写不下来' };
      }
      staged.push(rec);
      // 依赖：Modrinth/CurseForge 的 required 项继续解析；optional 只提示，不自动装。
      for (const dep of (res.dependencies || [])) {
        if (dep.type !== 'required' || !dep.projectId) continue;
        try {
          const d = await MARKET.resolve({ source: res.source || source, projectId: dep.projectId, kind, runtime: rt, apiKey, preferStable: opts.preferStable === true });
          if (!d.ok || d.downloadable === false || !d.file || !d.file.url) {
            rec.findings.push({ level: 'bad', code: 'market-dep', text: '必需前置 ' + dep.projectId + ' 取不到：' + ((d && d.error) || '作者未开放第三方下载') });
          } else queue.push(d);
        } catch (e) {
          rec.findings.push({ level: 'bad', code: 'market-dep', text: '必需前置 ' + dep.projectId + ' 解析失败：' + (e.message || e) });
        }
      }
    }
  }
  for (const e of errors.slice(0, 8)) if (staged[0]) staged[0].findings.push({ level: 'warn', code: 'market-partial', text: e });
  return { ok: true, staged: staged.map(s => stageView(s, rt)), errors };
}
function moveModFile(fromSub, file, toSub) {
  const from = path.join(SERVER_DIR, fromSub, file), to = path.join(SERVER_DIR, toSub, file);
  if (!fs.existsSync(from)) throw new Error('找不到 ' + fromSub + '/' + file);
  ensureDir(path.join(SERVER_DIR, toSub));
  if (fs.existsSync(to)) throw new Error(toSub + ' 里已经有同名文件：' + file);
  try { fs.renameSync(from, to); } catch (e) {
    // 跨盘（面板和服务端不在同一个分区）时 rename 会 EXDEV，退化成复制+删除
    fs.copyFileSync(from, to); fs.unlinkSync(from);
  }
  return path.basename(to);
}
function trashModFile(sub, file) {
  const destDir = path.join(MOD_TRASH, stampTs(new Date()));
  ensureDir(destDir);
  let dest = path.join(destDir, safeFileName(file)), i = 1;
  while (fs.existsSync(dest)) dest = path.join(destDir, safeFileName(file).replace(/(\.[^.]+)$/, '') + '-' + (i++) + (path.extname(file) || ''));
  const src = path.join(SERVER_DIR, sub, file);
  if (!fs.existsSync(src)) throw new Error('找不到 ' + sub + '/' + file);
  try { fs.copyFileSync(src, dest); fs.unlinkSync(src); } catch (e) { throw new Error('移进回收站失败：' + (e.message || e)); }
  return path.relative(__dirname, dest).replace(/\\/g, '/');
}

// ---- 模组 jar 指纹 ----
// mods 目录里是别人编译好的字节，装完就没法再靠肉眼看"现在跑的还是不是当初那一份"。
// 官方 SHA1 记在 mods-provenance.json（下载当场校验过），基线记 mods-baseline.json（上一次重设时的全量指纹）。
// tier=patched 是显式承认"这个 jar 我本地改过"，只有在这条记录里的差异才不算 drift。
const PROV_F = path.join(__dirname, 'mods-provenance.json');
const JARBASE_F = path.join(__dirname, 'mods-baseline.json');
const SHA_CACHE = new Map();          // 文件 -> {size, mtimeMs, sha1}，字节没动就不重新读整包
function sha1Jar(p, st) {
  const c = SHA_CACHE.get(p);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.sha1;
  let sha = '';
  try { sha = crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'); } catch (e) {}
  SHA_CACHE.set(p, { size: st.size, mtimeMs: st.mtimeMs, sha1: sha });
  return sha;
}
function jarRowsIn(dir, tag) {
  const out = [];
  let list = [];
  try { list = fs.readdirSync(dir).filter(f => f.endsWith('.jar')); } catch (e) { return out; }
  for (const f of list) {
    const p = path.join(dir, f);
    let st = { size: 0, mtimeMs: 0 };
    try { st = fs.statSync(p); } catch (e) {}
    out.push({ file: f, where: tag, size: st.size, mtime: st.mtimeMs, sha1: sha1Jar(p, st), modId: modIdOf(p) });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}
function modIntegrity() {
  const prov = json(PROV_F, { jars: {} }).jars || {};
  const base = json(JARBASE_F, { at: 0, jars: {} });
  const baseJars = base.jars || {};
  const live = jarRowsIn(path.join(SERVER_DIR, 'mods'), 'mods');
  for (const r of jarRowsIn(path.join(SERVER_DIR, 'plugins'), 'plugins')) live.push(r);   // 插件服的 jar 同样要能被指纹比对
  const rest = jarRowsIn(path.join(SERVER_DIR, 'mods_disabled'), 'disabled');
  const rows = live.map(r => {
    const pv = prov[r.file], bs = baseJars[r.file];
    let status = 'untracked', why = '没记官方哈希，只跟基线比';
    if (pv && pv.officialSha1) {
      if (pv.tier === 'patched' && pv.localSha1 === r.sha1) { status = 'patched'; why = '本地改过（已记录）'; }
      else if (r.sha1 === pv.officialSha1) { status = 'official'; why = '与官方文件字节一致'; }
      else { status = 'drift'; why = '和官方哈希不同，溯源表里也没记这一改'; }
    }
    if (bs && bs.sha1 && bs.sha1 !== r.sha1 && status !== 'patched') {
      status = 'drift'; why = '与上次基线（' + new Date(base.at).toLocaleString('zh-CN', { hour12: false }) + '）字节不同';
    }
    return Object.assign({}, r, {
      status, why, project: pv ? pv.project : '', note: pv ? String(pv.note || '').slice(0, 200) : '',
      official: pv ? pv.officialSha1 : '', since: bs ? bs.sha1 : ''
    });
  });
  const c = {};
  for (const r of rows) c[r.status] = (c[r.status] || 0) + 1;
  const inBase = new Set(Object.keys(baseJars)), now = new Set(rows.map(r => r.file));
  return {
    rows, counts: c, baselineAt: base.at || 0,
    total: rows.length, disabled: rest.map(r => ({ file: r.file, size: r.size, modId: r.modId })),
    added: rows.filter(r => !inBase.has(r.file)).map(r => r.file),
    removed: [...inBase].filter(f => !now.has(f)),
    provenanceFiles: Object.keys(prov).length
  };
}
function saveJarBaseline() {
  const it = modIntegrity();
  const jars = {};
  for (const r of it.rows) jars[r.file] = { sha1: r.sha1, size: r.size, modId: r.modId };
  fs.writeFileSync(JARBASE_F, JSON.stringify({ at: Date.now(), note: '重设基线时的 server\\mods 全量指纹', jars }, null, 1) + '\n');
  memoClear('integrity');
  return it.rows.length;
}
const cachedIntegrity = () => memo('integrity', 120000, modIntegrity);

// ==================== 后量子密码（3.41） ====================
// 这一层刻意不碰管理员密码哈希：scrypt 不是 Shor 算法攻破的对象，硬把 ML-KEM
// 塞进密码校验只会变成安全剧场。PQ 用在这里：导出配置的机密性、备份完整性、
// 审计检查点签名，以及出站 HTTPS 的混合密钥交换。
const PQ_VAULT_F = path.join(__dirname, 'pq-vault.json');
const PQ_EXPORT_DIR = path.join(__dirname, 'pq-exports');
const PQ_AUDIT_F = path.join(__dirname, 'pq-audit-checkpoints.json');
const PQ_STATE = { keys: null, at: 0 };
const PQ_UNLOCK_FAIL = new Map();
const PQ_UNLOCK_MAX = 5, PQ_UNLOCK_LOCK_MS = 60000;

function pqCaps() { return PQ.capabilities(); }
function pqVaultRaw() { try { return json(PQ_VAULT_F, null); } catch (e) { return null; } }
function pqVaultUnlocked() { return !!(PQ_STATE.keys && PQ_STATE.keys.kemPrivate && PQ_STATE.keys.sigPrivate); }
function pqLock() { PQ_STATE.keys = null; PQ_STATE.at = 0; }
function pqFingerprintShort(fp) { return String(fp || '').slice(0, 16); }
function pqVaultStatus() {
  const caps = pqCaps(), v = pqVaultRaw();
  return {
    exists: !!v,
    unlocked: pqVaultUnlocked(),
    fp: v ? String(v.fp || '') : '',
    fpShort: v ? pqFingerprintShort(v.fp) : '',
    at: v ? v.at || '' : '',
    alg: v ? v.alg || '' : '',
    caps,
    tls: { group: MARKET.PQ_TLS_GROUP || '', outbound: MARKET.PQ_TLS_GROUP ? 'hybrid' : 'classical' },
    tokenBits: TOKEN.length * 4,
    sessionBits: 384,
    password: { alg: 'scrypt:N16384,r8,p1', pqKem: false, note: '密码哈希不是 Shor 攻击目标；这里不把 ML-KEM 冒充成密码哈希。' },
    lastError: '',
  };
}
function pqSaveVault(v) {
  if (!writeJsonSafe(PQ_VAULT_F, v)) throw new Error('保险库写不下来（目录不可写或磁盘满）');
  lockFile(PQ_VAULT_F);
}
function pqUnlockGuard(ip) {
  const now = Date.now();
  const rec = PQ_UNLOCK_FAIL.get(ip);
  if (rec && rec.until && now < rec.until) return Math.ceil((rec.until - now) / 1000);
  return 0;
}
function pqUnlockFail(ip) {
  const now = Date.now();
  const rec = PQ_UNLOCK_FAIL.get(ip) || { n: 0, until: 0 };
  rec.n += 1;
  if (rec.n >= PQ_UNLOCK_MAX) { rec.until = now + PQ_UNLOCK_LOCK_MS; rec.n = 0; }
  PQ_UNLOCK_FAIL.set(ip, rec);
  return rec.until ? Math.ceil((rec.until - now) / 1000) : 0;
}
function pqUnlock(passphrase) {
  const v = pqVaultRaw();
  if (!v) throw new Error('还没有创建后量子保险库');
  const keys = PQ.unlockVault(v, passphrase);
  PQ_STATE.keys = keys;
  PQ_STATE.at = Date.now();
  for (const k of Object.keys(PQ_STATE.keys)) if (PQ_STATE.keys[k] === undefined) delete PQ_STATE.keys[k];
  return { fp: keys.fp, fpShort: pqFingerprintShort(keys.fp) };
}
function pqNeedKeys() {
  if (!pqVaultUnlocked()) { const e = new Error('后量子保险库还没解锁：先到「安全 → 后量子密码」解锁'); e.statusCode = 400; throw e; }
  return PQ_STATE.keys;
}
function pqSafeBackupFile(name, exts) {
  const base = path.basename(String(name || ''));
  if (base !== String(name || '') || !base) throw new Error('文件名不合法');
  if (!exts.some(x => base.toLowerCase().endsWith(x))) throw new Error('文件类型不支持：' + base);
  const abs = path.resolve(BACKUP_DIR, base);
  if (path.dirname(abs) !== path.resolve(BACKUP_DIR)) throw new Error('文件不在备份目录里');
  if (!fs.existsSync(abs)) throw new Error('文件不存在：' + base);
  return { base, abs };
}
function pqListFiles() {
  const out = { encrypted: [], signed: [], plain: [], exports: [], audit: [] };
  try {
    for (const f of fs.readdirSync(BACKUP_DIR)) {
      const p = path.join(BACKUP_DIR, f);
      let st; try { st = fs.statSync(p); } catch (e) { continue; }
      if (/\.tar\.gz$/i.test(f)) out.plain.push({ file: f, size: st.size, mtime: st.mtimeMs });
      if (/\.pqenc$/i.test(f)) out.encrypted.push({ file: f, size: st.size, mtime: st.mtimeMs });
      if (/\.pq\.sig\.json$/i.test(f)) out.signed.push({ file: f, size: st.size, mtime: st.mtimeMs });
    }
    out.plain.sort((a, b) => b.mtime - a.mtime);
    out.encrypted.sort((a, b) => b.mtime - a.mtime);
    out.signed.sort((a, b) => b.mtime - a.mtime);
  } catch (e) {}
  try {
    for (const f of fs.readdirSync(PQ_EXPORT_DIR)) {
      const p = path.join(PQ_EXPORT_DIR, f);
      let st; try { st = fs.statSync(p); } catch (e) { continue; }
      if (/\.pqenc$/i.test(f)) out.exports.push({ file: f, size: st.size, mtime: st.mtimeMs });
    }
    out.exports.sort((a, b) => b.mtime - a.mtime);
  } catch (e) {}
  try { out.audit = (json(PQ_AUDIT_F, []) || []).slice(0, 20).map(r => Object.assign({}, r, { verified: pqAuditVerify(r) })); } catch (e) {}
  return out;
}
function pqAuditCheckpoint() {
  const keys = pqNeedKeys();
  const p = path.join(__dirname, 'audit.log');
  let bytes = 0, lines = 0, text = '';
  try {
    const buf = fs.readFileSync(p);
    bytes = buf.length;
    text = buf.toString('utf8');
    lines = text ? text.split('\n').length : 0;
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const sig = PQ.signBuffer(Buffer.from(hash, 'hex'), keys.sigPrivate);
    const rec = {
      v: 1, alg: PQ.SIG_ALG, at: new Date().toISOString(),
      bytes, lines, hash, sig: PQ.b64u(sig),
      fp: keys.fp, fpShort: pqFingerprintShort(keys.fp),
      note: '对 audit.log 当时全文的 SHA-256 做 ML-DSA-65 签名；之后日志新增不会影响这份检查点。',
    };
    const all = json(PQ_AUDIT_F, []);
    const arr = Array.isArray(all) ? all : [];
    arr.unshift(rec);
    writeJsonSafe(PQ_AUDIT_F, arr.slice(0, 100));
    return rec;
  } catch (e) { throw new Error('签发审计检查点失败：' + (e.message || e)); }
}
function pqAuditVerify(rec) {
  if (!rec || !rec.hash || !rec.sig) return false;
  const v = pqVaultRaw();
  if (!v || !v.sigPublic) return false;
  return PQ.verifyBuffer(Buffer.from(String(rec.hash), 'hex'), PQ.unb64u(rec.sig), v.sigPublic);
}
async function pqBackupEncrypt(file) {
  const keys = pqNeedKeys();
  const src = pqSafeBackupFile(file, ['.tar.gz']);
  const dest = src.abs + '.pqenc';
  if (fs.existsSync(dest)) throw new Error('目标已存在：' + path.basename(dest) + '（先删掉或换一份）');
  const v = pqVaultRaw();
  const out = await PQ.sealFile(src.abs, dest, v.kemPublic);
  audit('panel', '后量子加密备份 ' + src.base + ' → ' + path.basename(dest) + '（ML-KEM-768 + AES-256-GCM，' + out.bytes + ' B）');
  return { file: path.basename(dest), bytes: out.bytes, header: { alg: out.header.alg, fp: out.header.fp, at: out.header.at, size: out.header.size } };
}
async function pqBackupDecrypt(file) {
  const keys = pqNeedKeys();
  const src = pqSafeBackupFile(file, ['.pqenc']);
  const base = src.base.replace(/\.pqenc$/i, '');
  let dest = path.join(BACKUP_DIR, base);
  if (fs.existsSync(dest)) dest = path.join(BACKUP_DIR, base.replace(/\.tar\.gz$/i, '') + '.restored-' + stampTs(new Date()) + '.tar.gz');
  if (fs.existsSync(dest)) throw new Error('目标已存在：' + path.basename(dest));
  const out = await PQ.openFile(src.abs, dest, keys.kemPrivate);
  audit('panel', '后量子解密备份 ' + src.base + ' → ' + path.basename(dest) + '（' + out.bytes + ' B）');
  return { file: path.basename(dest), bytes: out.bytes, source: src.base };
}
async function pqExportSecrets() {
  const keys = pqNeedKeys();
  ensureDir(PQ_EXPORT_DIR);
  const bundle = {
    v: 1, at: new Date().toISOString(),
    note: '面板敏感配置快照。解密需要创建它时的后量子保险库口令；明文不在导出文件里。',
    panelConfig: json(CONFIG_F, null),
    notify: json(path.join(__dirname, 'notify.json'), null),
    serverProperties: (() => { try { return fs.readFileSync(PROPS, 'utf8'); } catch (e) { return ''; } })(),
  };
  const env = await PQ.sealBuffer(Buffer.from(JSON.stringify(bundle, null, 2), 'utf8'), pqVaultRaw().kemPublic);
  const f = path.join(PQ_EXPORT_DIR, 'panel-secrets-' + stampTs(new Date()) + '.pqenc');
  fs.writeFileSync(f, Buffer.from(JSON.stringify(env), 'utf8'));
  lockFile(f);
  audit('panel', '导出后量子加密配置快照 ' + path.basename(f) + '（ML-KEM-768 + AES-256-GCM）');
  return { file: path.basename(f), bytes: fs.statSync(f).size, at: env.at || new Date().toISOString() };
}
async function pqConfigDecrypt(file) {
  const keys = pqNeedKeys();
  const base = path.basename(String(file || ''));
  if (base !== String(file || '') || !/\.pqenc$/i.test(base)) throw new Error('文件名不合法');
  const p = path.join(PQ_EXPORT_DIR, base);
  if (!fs.existsSync(p)) throw new Error('配置快照不存在：' + base);
  const env = json(p, null);
  if (!env || !env.kem) throw new Error('配置快照格式不对');
  const raw = await PQ.openBuffer(env, keys.kemPrivate);
  let data; try { data = JSON.parse(raw.toString('utf8')); } catch (e) { throw new Error('解密后不是 JSON'); }
  const out = path.join(PQ_EXPORT_DIR, base.replace(/\.pqenc$/i, '') + '.decrypted.json');
  if (fs.existsSync(out)) throw new Error('目标已存在：' + path.basename(out));
  fs.writeFileSync(out, JSON.stringify(data, null, 2));
  lockFile(out);
  audit('panel', '解密后量子配置快照 ' + base + ' → ' + path.basename(out) + '（明文只落本机文件，不通过 HTTP 返回）');
  return { file: path.basename(out), bytes: fs.statSync(out).size, note: '明文已写到本机 panel/pq-exports/，不通过接口返回。' };
}
async function pqSignBackup(file) {
  const keys = pqNeedKeys();
  const src = pqSafeBackupFile(file, ['.tar.gz', '.pqenc']);
  const rec = await PQ.signFile(src.abs, keys.sigPrivate);
  rec.fp = keys.fp; rec.fpShort = pqFingerprintShort(keys.fp); rec.file = src.base;
  const out = path.join(BACKUP_DIR, src.base + '.pq.sig.json');
  if (!writeJsonSafe(out, rec)) throw new Error('签名文件写不下来');
  audit('panel', '后量子签名备份 ' + src.base + '（ML-DSA-65，SHA-256 ' + rec.hash.slice(0, 12) + '…）');
  return { file: path.basename(out), target: src.base, hash: rec.hash, fp: rec.fp, sig: rec.sig, at: rec.at };
}
async function pqVerifyBackup(file) {
  const base = path.basename(String(file || ''));
  if (base !== String(file || '') || !/\.tar\.gz$|\.pqenc$/i.test(base)) throw new Error('文件名不合法');
  const target = path.join(BACKUP_DIR, base);
  if (!fs.existsSync(target)) throw new Error('文件不存在：' + base);
  const sigF = target + '.pq.sig.json';
  if (!fs.existsSync(sigF)) throw new Error('没有找到签名：' + path.basename(sigF));
  const rec = json(sigF, null), v = pqVaultRaw();
  if (!rec || !v || !v.sigPublic) throw new Error('签名记录或公钥缺失');
  const ok = await PQ.verifyFile(target, rec, v.sigPublic);
  return { ok, file: base, hash: await PQ.sha256File(target), expected: rec.hash, fp: rec.fpShort || '', at: rec.at || '' };
}

// ==================== 模组更新中心（3.41） ====================
// 只信三样东西：本地 jar 的 SHA1、Modrinth 的 hash 反查、以及按当前游戏版本/加载器
// 过滤后的最新版本。查不到就写"查不到"，不拿文件名/版本号猜更新。
const MOD_UPDATES_TTL = 10 * 60e3;
const MOD_UPDATES_CACHE = { at: 0, key: '', data: null };
const MOD_LATEST_CACHE = new Map();   // projectId|mc|kind -> {at, data}
let MOD_UPDATES_BUSY = null;

function modUpdateCacheKey(rt) {
  return [SERVER_DIR, rt && rt.mc, rt && rt.kind, rt && rt.loader].join('|');
}
function clearModUpdateCache() {
  MOD_UPDATES_CACHE.at = 0; MOD_UPDATES_CACHE.key = ''; MOD_UPDATES_CACHE.data = null;
  MOD_LATEST_CACHE.clear();
}
async function sha1JarAsync(p, st) {
  const c = SHA_CACHE.get(p);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.sha1;
  const sha = await sha1File(p);
  SHA_CACHE.set(p, { size: st.size, mtimeMs: st.mtimeMs, sha1: sha });
  return sha;
}
async function mapLimit(items, limit, fn) {
  const src = Array.isArray(items) ? items.slice() : [];
  const out = new Array(src.length);
  let next = 0;
  const worker = async () => {
    while (next < src.length) {
      const i = next++;
      try { out[i] = await fn(src[i], i); }
      catch (e) { out[i] = { error: (e && e.message) || String(e) }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit || 1), Math.max(1, src.length)) }, worker));
  return out;
}
async function modUpdateScan(opts) {
  opts = opts || {};
  if (!SERVER_DIR) return { ok: false, error: '还没找到服务端目录' };
  const rt = serverRuntime();
  const key = modUpdateCacheKey(rt);
  if (!opts.force && MOD_UPDATES_CACHE.data && MOD_UPDATES_CACHE.key === key && Date.now() - MOD_UPDATES_CACHE.at < MOD_UPDATES_TTL) {
    return Object.assign({}, MOD_UPDATES_CACHE.data, { cached: true, cacheAge: Date.now() - MOD_UPDATES_CACHE.at });
  }
  if (opts.force) MOD_LATEST_CACHE.clear();   // 主动重扫就别拿 10 分钟前的"最新版"糊弄
  // 同一时刻只允许一轮扫描；第二个人复用同一个 Promise，不再打一遍 Modrinth。
  if (MOD_UPDATES_BUSY) return MOD_UPDATES_BUSY;
  MOD_UPDATES_BUSY = (async () => {
    const started = Date.now();
    const rows = mods().concat(disabledMods());
    const files = [];
    for (const row of rows) {
      const sub = row.disabled ? (row.dir || (row.ext + '_disabled')) : row.ext;
      const p = path.join(SERVER_DIR, sub, row.file);
      let st;
      try { st = fs.statSync(p); } catch (e) { continue; }
      files.push({ row, sub, p, st });
    }
    const hashes = (await mapLimit(files, 4, async f => {
      try { return await sha1JarAsync(f.p, f.st); } catch (e) { return ''; }
    })).map(x => (x && x.error) ? '' : String(x || ''));
    const hashList = [...new Set(hashes.filter(Boolean))];
    const lookup = await MARKET.lookupHashes(hashList);
    const byHash = lookup.map || {};
    const prov = (json(PROV_F, { jars: {} }).jars) || {};
    const projectIds = new Set();
    const projectKinds = {};
    for (let i = 0; i < files.length; i++) {
      const cur = byHash[hashes[i]];
      const p = cur && cur.project_id;
      if (p) { projectIds.add(String(p)); projectKinds[String(p)] = files[i].row.kind || 'mod'; }
      else if (prov[files[i].row.file] && prov[files[i].row.file].project) {
        const q = String(prov[files[i].row.file].project);
        projectIds.add(q); projectKinds[q] = files[i].row.kind || 'mod';
      }
    }
    const projects = await MARKET.projectsByIds([...projectIds]);
    const projectMap = projects.map || {};
    const latestPairs = await mapLimit([...projectIds], 4, async id => {
      const ck = id + '|' + rt.mc + '|' + rt.kind + '|' + (projectKinds[id] || 'mod');
      const c = MOD_LATEST_CACHE.get(ck);
      if (c && Date.now() - c.at < MOD_UPDATES_TTL) return { id, data: c.data };
      const data = await MARKET.latestForProject(id, rt, projectKinds[id] || 'mod');
      MOD_LATEST_CACHE.set(ck, { at: Date.now(), data });
      return { id, data };
    });
    const latestMap = {};
    for (const x of latestPairs) if (x && x.id && x.data) latestMap[x.id] = x.data;
    const outRows = [], errors = new Set(lookup.errors || []);
    for (const e of (projects.errors || [])) errors.add(e);
    for (const x of latestPairs) if (x && x.data && x.data.ok === false && x.data.error) errors.add('最新版本：' + x.data.error);
    for (let i = 0; i < files.length; i++) {
      const f = files[i], row = f.row, sha = hashes[i] || '';
      const cur = byHash[sha] || null;
      const provRow = prov[row.file] || null;
      const pid = cur && cur.project_id ? String(cur.project_id) : (provRow && provRow.project ? String(provRow.project) : '');
      const proj = pid ? projectMap[pid] : null;
      const latestRes = pid ? latestMap[pid] : null;
      const latestAny = latestRes && latestRes.ok ? latestRes.version : null;
      const latestStable = latestRes && latestRes.ok ? latestRes.release : null;
      // 已装的是正式版 → 优先正式版；已装的是测试版 → 允许继续看最新测试版。
      const curChannel = (cur && cur.version_type) || 'release';
      const latest = (curChannel === 'release') ? (latestStable || latestAny) : latestAny;
      let status = 'unknown', reason = '', canUpdate = false;
      if (!sha) { reason = '算不出 SHA1（文件读不到）'; }
      else if (!cur) {
        reason = provRow ? '文件被改过或不是 Modrinth 原包，不拿版本号猜更新' : 'Modrinth 上没有这个 SHA1（可能是 CurseForge / 自建 / 改过的包）';
      } else if (!latestRes) { reason = '没有拿到这个项目的最新版本'; }
      else if (latestRes.ok === false) { reason = '查最新版本失败：' + (latestRes.error || '未知错误'); }
      else if (!latest) { reason = latestRes.note || '没有匹配当前游戏版本/加载器的版本'; }
      else if (latest.id === cur.id) { status = 'current'; }
      else {
        const a = Date.parse(latest.publishedAt || '') || 0;
        const b = Date.parse(cur.date_published || '') || 0;
        if (a > b || (a === b && String(latest.id) !== String(cur.id))) status = 'update';
        else { status = 'current'; reason = '项目最新版本并不比已装的新'; }
      }
      if (status === 'update') {
        canUpdate = !row.disabled && !!(latest && latest.file && latest.file.url);
        if (row.disabled) reason = '停用中：先启用再更新，面板不会偷偷把它放回 mods/';
        else if (!latest || !latest.file || !latest.file.url) reason = '最新版本没有可下载文件，去项目页手动下载';
      }
      const page = pid ? 'https://modrinth.com/project/' + encodeURIComponent(pid) : '';
      outRows.push({
        file: row.file, dir: f.sub, kind: row.kind, disabled: !!row.disabled,
        name: (proj && proj.title) || (cur && (cur.name || cur.version_number)) || row.name || row.file,
        modId: row.modId || (cur && cur.id) || '', sha1: sha,
        currentVersion: (cur && (cur.version_number || cur.name)) || row.version || '',
        currentName: (cur && cur.name) || row.name || '',
        currentChannel: (cur && cur.version_type) || '',
        currentAt: (cur && cur.date_published) || '',
        projectId: pid, projectUrl: page,
        icon: (proj && proj.icon_url) || '', title: (proj && proj.title) || '',
        latestVersion: latest ? latest.versionName : '',
        latestName: latest ? latest.name : '',
        latestChannel: latest ? latest.channel : '',
        latestAt: latest ? latest.publishedAt : '',
        latestFile: latest && latest.file ? latest.file : null,
        page: (latestRes && latestRes.page) || page,
        changelog: latest ? String(latest.changelog || '').slice(0, 600) : '',
        status, canUpdate, reason,
      });
    }
    outRows.sort((a, b) => {
      const rank = { update: 0, unknown: 1, current: 2 };
      return (rank[a.status] - rank[b.status]) || a.file.localeCompare(b.file);
    });
    const data = {
      ok: !(lookup.checked > 0 && Object.keys(byHash).length === 0 && (lookup.errors || []).length),
      source: 'modrinth', checkedAt: Date.now(), tookMs: Date.now() - started,
      runtime: { mc: rt.mc, kind: rt.kind, label: rt.kindLabel, loader: rt.loader || '' },
      total: outRows.length, matched: Object.keys(byHash).length,
      updates: outRows.filter(x => x.status === 'update'),
      current: outRows.filter(x => x.status === 'current'),
      unknown: outRows.filter(x => x.status === 'unknown'),
      rows: outRows,
      errors: [...errors].slice(0, 8),
      note: '只查 Modrinth 的 SHA1。CurseForge 独有、作者没上传或本地改过的 jar 会显示「查不到」，不会被当成过期。',
    };
    if (data.ok) { MOD_UPDATES_CACHE.at = Date.now(); MOD_UPDATES_CACHE.key = key; MOD_UPDATES_CACHE.data = data; }
    return data;
  })();
  try { return await MOD_UPDATES_BUSY; }
  finally { MOD_UPDATES_BUSY = null; }
}

// 批量更新：一次请求最多处理 12 个，避免前端循环触发 /api/modmarket/stage 的每分钟 6 次写限流。
// 每个目标都要重新确认：文件仍在 mods/、项目 id 合法、下载/校验/备份/安装全走原来的安装闸门。
async function applyModUpdates(items) {
  const requested = Array.isArray(items) ? items.slice() : [];
  if (!requested.length) return { ok: false, error: '没有要更新的项目' };
  if (requested.length > 12) return { ok: false, error: '一次最多更新 12 个，分两批来' };
  const list = requested;
  const installed = new Set(mods().map(x => x.file));
  const applied = [], failed = [];
  for (const item of list) {
    const file = safeFileName(String(item && item.file || ''), '.jar');
    const projectId = String(item && item.projectId || '').replace(/[^\w-]/g, '');
    const kind = item && item.kind === 'plugin' ? 'plugin' : 'mod';
    if (!projectId) { failed.push({ file, error: '项目 id 不合法' }); continue; }
    if (!file || !/\.jar$/i.test(file) || !installed.has(file)) {
      failed.push({ file: file || '(空)', error: '这个 jar 已经不在 mods/ 里了，重新检查一遍更新列表' });
      continue;
    }
    try {
      const out = await stageMarketProject('modrinth', projectId, {
        kind, preferStable: item.allowPrerelease !== true,
      });
      if (!out.ok) { failed.push({ file, error: out.error || '取回失败' }); continue; }
      const stages = (out.staged || []).map(s => readStage(s.id)).filter(Boolean);
      // 批量更新先别一个个排重建：12 个更新会排 12 轮。整个循环结束再合并成一轮。
      const ins = installStagedBatch(stages, false, { deferAssetRebuild: true });
      if (!ins.ok) {
        // 一个批次里可能前几个已经装好了、后面的失败；这些也算"改动过模组"，最后仍要重建一轮。
        const done = ins.installed || [];
        if (done.length) applied.push({ file, projectId, installed: done, replaced: [],
          note: '部分安装：' + done.length + ' 个已落盘；' + (ins.error || '后面的失败了') });
        failed.push({ file, error: (ins.note || ins.error || (ins.blocked && ins.blocked.length ? '安装前检查有阻止项' : '安装失败')) });
        continue;
      }
      const replaced = (ins.installed || []).reduce((a, r) => a.concat(r.replaced || []), []);
      applied.push({ file, projectId, installed: ins.installed || [], replaced,
        note: ins.note || '已安装；重启游戏服后加载' });
    } catch (e) {
      failed.push({ file, error: (e && e.message) || String(e) });
    }
  }
  let assetRebuild = null;
  if (applied.length) {
    clearModUpdateCache();
    assetRebuild = scheduleAssetRebuild('批量更新模组');
  }
  return { ok: true, applied, failed, total: list.length, at: Date.now(), assetRebuild,
    note: applied.length ? '已更新 ' + applied.length + ' 个，需要重启游戏服才会加载'
      + (assetRebuild && (assetRebuild.scheduled || assetRebuild.queued) ? '；' + assetRebuild.note : '') : '' };
}

// ---- 数据包状态 ----
// 实测 26.3 的 /datapack list 长这样（括号里一整项是一个包，第二条行是没启用的）：
//   There are 4 data pack(s) enabled: [file/mcpanel_auth_guard (world)], [vanilla (built-in)], [mod_data], [trade_rebalance (feature)]
//   There are no more data packs available
// 登录锁定护栏 mcpanel_auth_guard 是 world 里的 file 包：回档/换存档会跟着一起没，
// 所以它必须能被机器看见，而不是记在我脑子里。
let DPACK = { at: 0, enabled: [], available: [], guard: null, raw: '', error: '' };
async function refreshDatapacks(force) {
  if (!force && DPACK.guard !== null && Date.now() - DPACK.at < 45000) return DPACK;
  let raw = '', err = '';
  try { raw = await rcon.cmd('datapack list'); } catch (e) { err = String(e.message || e); }
  const br = s => (String(s).match(/\[([^\]]+)\]/g) || []).map(x => x.slice(1, -1).trim());
  const lines = String(raw || '').split(/\r?\n/);
  const enLine = lines.find(l => /enabled/i.test(l)) || '';
  const avLine = lines.filter(l => l !== enLine && /\[/.test(l)).join('\n');
  const enabled = br(enLine);
  DPACK = {
    at: Date.now(), enabled, available: br(avLine), raw: String(raw || '').trim(), error: err,
    guard: err || !enabled.length ? null : enabled.some(x => /mcpanel_auth_guard/.test(x))
  };
  return DPACK;
}

const CRASH_FILE_RE = /^crash-[\w.:\- ]{1,80}\.txt$/;
// 只读文件开头一小段：崩溃报告可能很大，以前 readFileSync 整份读进来再 slice，
// 大文件会把内存和事件循环一起拖住（列表每份都要读一次 Description）。
function readCrashHead(p, maxBytes, enc) {
  let fd = -1;
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile()) return null;          // 目录、符号链接都不当成普通崩溃报告
    fd = fs.openSync(p, 'r');
    const len = Math.min(maxBytes, Math.max(1, st.size));
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, 0);
    return buf.slice(0, n).toString(enc);
  } catch (e) { return null; }
  finally { if (fd >= 0) try { fs.closeSync(fd); } catch (e) {} }
}
function crashes() {
  try {
    const dir = path.join(SERVER_DIR, 'crash-reports');
    const out = [];
    for (const f of fs.readdirSync(dir)) {
      if (!CRASH_FILE_RE.test(f)) continue;  // 解压工具留下的目录/说明文件/符号链接不能混进崩溃列表
      try {
        const p = path.join(dir, f);
        const st = fs.lstatSync(p);
        if (!st.isFile()) continue;
        // 顺手把崩溃报告里的 Description 行带出来：列表上就能看出是模组加载失败还是世界数据炸了，
        // 不用一个个点开
        const head = readCrashHead(p, 4000, 'latin1') || '';
        const m = head.match(/^Description: (.+)$/m);
        out.push({ file: f, mtime: st.mtimeMs, size: st.size, desc: m ? m[1].trim().slice(0, 120) : '' });
      } catch (e) {}
    }
    return out.sort((a, b) => b.mtime - a.mtime).slice(0, 12);
  } catch (e) { return []; }
}
function crashHead(name) {
  const f = String(name || '');
  if (!CRASH_FILE_RE.test(f)) return '(读不到)';
  const text = readCrashHead(path.join(SERVER_DIR, 'crash-reports', f), 65536, 'utf8');
  if (text === null) return '(读不到)';
  return text.split(/\r?\n/).slice(0, 30).join('\n');
}

// ---- 读 jar 里的元信息：统一走 zip-lite（零依赖、按 fd 懒读）----
// 3.33 起 readModMeta 同时认 NeoForge/Forge 的 mods.toml、Fabric、Quilt、Sponge、
// Bukkit 的 plugin.yml、Paper 的 paper-plugin.yml、老 Forge 的 mcmod.info，以及数据包 pack.mcmeta。
// 这里只做"按文件大小+mtime 缓存"，装模组/列表/依赖检查共用同一份结果，不会各读一套。
const zipCache = new Map();          // jarPath -> {size, mtime, id, kind, ...meta}，字节没动就不重开包
function modMetaOf(jarPath) {
  let st = { size: 0, mtimeMs: 0 };
  try { st = fs.statSync(jarPath); } catch (e) {}
  const hit = zipCache.get(jarPath);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit;
  let meta;
  try { meta = readModMeta(jarPath, path.basename(jarPath)); } catch (e) { meta = { id: fallbackModId(path.basename(jarPath)), kind: '', format: '', error: String(e.message || e) }; }
  const out = Object.assign({}, meta, { size: st.size, mtime: st.mtimeMs });
  zipCache.set(jarPath, out);
  return out;
}
function modIdOf(jarPath) { return modMetaOf(jarPath).id; }
function clientModCount() {
  return readPackJars().length;
}

// ---- 身份 ----
function offlineUUID(name) {
  const b = crypto.createHash('md5').update(Buffer.from('OfflinePlayer:' + name, 'UTF-8')).digest();
  b[6] = (b[6] & 0x0f) | 0x30; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
}
function savePlayerUUIDs() {
  // 自己再拼一遍 SERVER_DIR+level-name 会绕过 worldDir()（配置里显式指了世界、或 worlds/ 布局时就读成空）
  const set = new Set();
  for (const w of allWorldDirs()) for (const d of PDATA_SUB.map(s => path.join(w, s))) {
    try { for (const f of fs.readdirSync(d)) { const m = f.match(/^([0-9a-fA-F-]{36})\.dat(_old)?$/); if (m) set.add(m[1].toLowerCase()); } } catch (e) {}
  }
  return [...set];
}
// 维护审计文件字节数，避免每次写都来一次同步 statSync（审计在启动/定时任务/RCON 里频繁触发，stat 虽快但也是一次阻塞系统调用）。
// 只在累计超过阈值时才真正读文件做轮转；轮转后重新按"实际留下的内容"计数，不靠 stat。
let auditBytes = (() => { try { return fs.statSync(AUDIT).size; } catch (e) { return 0; } })();
let auditLines = (() => { try { return fs.readFileSync(AUDIT, 'utf8').split(/\r?\n/).filter(Boolean).length; } catch (e) { return 0; } })();
// 审计是一行一条记录：任何来源带来的换行都会凭空多出一条"记录"（任务名、配置值、文件名都是自由文本），
// 控制字符还会把终端里的历史搅乱。所以在这里统一清洗 —— 各处调用点不用记得自己过滤，
// 行首时间戳和 [来源] 的格式才永远可信。
const AUDIT_CTL = /[\x00-\x1f\x7f]+/g;
function audit(who, text) {
  try {
    const line = new Date().toISOString().replace('T', ' ').slice(0, 19) + '  [' + String(who).replace(AUDIT_CTL, ' ') + ']  '
      + String(text == null ? '' : text).replace(AUDIT_CTL, ' ') + '\n';
    fs.appendFileSync(AUDIT, line);
    auditBytes += Buffer.byteLength(line);
    auditLines += 1;
    if (auditBytes > 1500000) {
      const keep = fs.readFileSync(AUDIT, 'utf8').split(/\r?\n/).filter(Boolean).slice(-500);
      // 轮转走"临时文件 + rename"：直接 writeFileSync 覆盖时进程若在中途被杀，审计历史就整份没了
      const rot = AUDIT + '.rot';
      const kept = keep.join('\n') + '\n';
      fs.writeFileSync(rot, kept);
      fs.renameSync(rot, AUDIT);
      const notice = new Date().toISOString().replace('T', ' ').slice(0, 19) + '  [panel]  审计日志已轮转（原 ' + Math.round(auditBytes / 1024) + ' KB）\n';
      fs.appendFileSync(AUDIT, notice);
      auditBytes = Buffer.byteLength(kept) + Buffer.byteLength(notice); // 轮转后文件只剩这 500 行 + 这条通知
      auditLines = keep.length + 1; // 文件被重写：只剩这 500 行 + 这条通知，重数
    }
  } catch (e) {}
}
// 只读文件末尾 n 行：不把整份审计文件读进内存再切数组（逼近 1.5MB 轮转阈值时整份读很浪费，且是同步阻塞）。
// 从末尾按 64KB 分块往前读，数到 n+1 个换行就停；首段若落在半行中间就丢那半行（最多少显示一行的边界情况，搜索/翻页能补回）。
function auditTail(n) {
  let fd;
  try { fd = fs.openSync(AUDIT, 'r'); } catch (e) { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return [];
    const CH = 65536;
    let pos = size, buf = Buffer.alloc(0), nl = 0, reachedStart = false;
    while (pos > 0 && nl <= n + 1) {
      const take = Math.min(CH, pos);
      const c = Buffer.alloc(take);
      pos -= take;
      fs.readSync(fd, c, 0, take, pos);
      buf = Buffer.concat([c, buf]);
      for (let i = 0; i < c.length; i++) if (c[i] === 10) nl++;
      if (pos === 0) reachedStart = true;
    }
    const parts = buf.toString('utf8').split(/\r?\n/);
    let lines = parts.filter(Boolean);
    if (!reachedStart && lines.length && parts[0] !== '') lines = lines.slice(1); // 首段多半是半行，丢
    return lines.slice(-n);
  } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
}

// ---- 世界出生点：26.3 没有 /worldspawn 指令，只能从 level.dat 读 ----
function readNBT(file, opts) {
  const NBT_MAX_FILE = 64 * 1024 * 1024, NBT_MAX_COUNT = 2000000, NBT_MAX_DEPTH = 512;
  // 第二参数 bigLongs：区块 block_states.data 的位打包必须保留 64 位整型精度，普通 Number 会在 >2^53 丢位；
  // 其余调用方（level.dat / 玩家档案 / 自检）不传，仍返回 Number，保持原契约。
  const bigLongs = !!(opts && opts.bigLongs);
  let buf;
  if (typeof file === 'string') {
    let st0;
    try { st0 = fs.statSync(file); } catch (e) { throw e; }
    if (!st0.isFile()) throw new Error('NBT 不是普通文件');
    if (st0.size > NBT_MAX_FILE) throw new Error('NBT 文件过大（上限 64 MB）');
    buf = fs.readFileSync(file);
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
      try { buf = zlib.gunzipSync(buf, { maxOutputLength: NBT_MAX_FILE }); }
      catch (e) { throw new Error('NBT gzip 解压失败或解压后过大'); }
    }
  } else {
    if (!file || typeof file.length !== 'number' || typeof file.readInt32BE !== 'function')
      throw new Error('NBT 数据无效');
    if (file.length > NBT_MAX_FILE) throw new Error('NBT 数据过大（上限 64 MB）');
    buf = file;
  }
  let p = 0;
  // 所有读取统一先查剩余字节：截断/伪造长度必须抛受控错误，而不是让 Buffer.read* 抛 RangeError 或静默读出空字符串。
  const need = n => { if (!Number.isFinite(n) || n < 0 || n > buf.length - p) throw new Error('NBT 数据被截断或长度非法'); };
  const rb = () => { need(1); return buf[p++]; };
  const i8 = () => { need(1); return buf.readInt8(p++); };
  const i16 = () => { need(2); const v = buf.readInt16BE(p); p += 2; return v; };
  const u16 = () => { need(2); const v = buf.readUInt16BE(p); p += 2; return v; };
  const i32 = () => { need(4); const v = buf.readInt32BE(p); p += 4; return v; };
  const i64 = () => { need(8); const v = Number(buf.readBigInt64BE(p)); p += 8; return v; };
  const nm = () => { const n = u16(); need(n); const s = buf.toString('utf8', p, p + n); p += n; return s; };
  // 计数一律设上限：文件被截断/损坏时，一个假的巨大 n 会让这里死循环或撑爆内存，
  // 面板是单进程，卡住就等于整个面板没响应。
  const cnt = n => { if (!Number.isInteger(n) || n < 0 || n > NBT_MAX_COUNT) throw new Error('NBT 计数异常 ' + n); return n; };
  const body = (t, depth) => {
    if (depth > NBT_MAX_DEPTH) throw new Error('NBT 嵌套过深');
    if (t === 1) return i8();                       // TAG_Byte 是有符号的：以前直接 buf[p++] 把 -1 读成 255
    if (t === 2) return i16();                      // TAG_Short 同样有符号
    if (t === 3) return i32();
    if (t === 4) return i64();
    if (t === 5) { need(4); const v = buf.readFloatBE(p); p += 4; return v; }
    if (t === 6) { need(8); const v = buf.readDoubleBE(p); p += 8; return v; }
    if (t === 7) { const n = cnt(i32()); need(n); const v = buf.slice(p, p + n); p += n; return v; }
    if (t === 8) return nm();
    if (t === 9) {
      const et = rb(), n = cnt(i32());
      if (et < 1 || et > 12) { if (et === 0 && n === 0) return []; throw new Error('NBT 列表元素类型非法 ' + et); }
      if (n > buf.length - p) throw new Error('NBT 列表长度超过剩余数据');
      const a = []; for (let i = 0; i < n; i++) a.push(body(et, depth + 1)); return a;
    }
    if (t === 10) {
      // 用无原型对象：键名是 __proto__ 时不再改写对象原型（否则字段凭空继承/丢失），也避免伪造标签污染后续判断。
      const o = Object.create(null); let count = 0;
      for (;;) {
        const et = rb(); if (!et) break;
        if (et > 12) throw new Error('未知 NBT 标签类型 ' + et);
        const key = nm(); o[key] = body(et, depth + 1); count++;
        if (count > NBT_MAX_COUNT) throw new Error('NBT 复合标签过大');
      }
      return o;
    }
    if (t === 11) { const n = cnt(i32()); if (n > Math.floor((buf.length - p) / 4)) throw new Error('NBT 数组长度超过剩余数据'); const a = []; for (let i = 0; i < n; i++) a.push(i32()); return a; }
    if (t === 12) {
      const n = cnt(i32()); if (n > Math.floor((buf.length - p) / 8)) throw new Error('NBT 数组长度超过剩余数据');
      const a = [];
      if (bigLongs) { for (let i = 0; i < n; i++) { a.push(buf.readBigInt64BE(p)); p += 8; } }
      else { for (let i = 0; i < n; i++) a.push(i64()); }
      return a;
    }   // TAG_Long_Array：以前缺这一支，带长整数组的 level.dat 直接解析失败
    throw new Error('未知 NBT 标签类型 ' + t);
  };
  const rt = rb();
  if (rt < 1 || rt > 12) throw new Error('未知 NBT 根标签类型 ' + rt);
  return { name: nm(), root: body(rt, 0) };
}
let spawnCache = { at: 0, val: null };
function worldSpawn() {
  if (Date.now() - spawnCache.at < 15000) return spawnCache.val;
  let v = null;
  try {
    const D = (readNBT(path.join(worldDir(), 'level.dat')).root || {}).Data || {};
    const sp = D.spawn;
    if (sp && Array.isArray(sp.pos)) {
      v = { x: sp.pos[0], y: sp.pos[1], z: sp.pos[2],
        dim: String(sp.dimension || 'minecraft:overworld').replace(/^minecraft:/, '') };
    }
  } catch (e) { v = null; }
  spawnCache = { at: Date.now(), val: v };
  return v;
}
// ---- 玩家第一人称视角：服务端读区块 + 实时姿态，浏览器本地光线步进渲染 ----
// 不用客户端上传截图：区块按需从 .mca 读（只读头表 + 该区块扇区，带 LRU），玩家姿态从 RCON 现取；
// 输出一个小体积方块盒（1 字节/格 + base64）给浏览器，由 Canvas 2D 逐像素做 DDA 光线步进。
const PV_R = 24, PV_DOWN = 12, PV_UP = 22;
const PV_CHUNK_CACHE = new Map();
const PV_CHUNK_CACHE_MAX = 220;
const PV_VIEW_CACHE = new Map();
const PV_VIEW_CACHE_MAX = 8;
let PV_BIG0 = null;
function pvBig0() { if (PV_BIG0 === null) { try { PV_BIG0 = BigInt(0); } catch (e) { PV_BIG0 = 0; } } return PV_BIG0; }
function pvPaletteName(e) {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') return String(e[''] || e.id || e.Name || e.name || '');
  return '';
}
function pvCanonDim(dim) {
  const raw = String(dim || 'minecraft:overworld').trim().replace(/^"|"$/g, '');
  let ns = 'minecraft', id = raw;
  const ci = raw.indexOf(':');
  if (ci >= 0) { ns = raw.slice(0, ci) || 'minecraft'; id = raw.slice(ci + 1); }
  if (!ns || !id || !/^[A-Za-z0-9_.-]+$/.test(ns) || !/^[A-Za-z0-9_./-]+$/.test(id) || id.split('/').includes('..')) return null;
  return { id: ns + ':' + id, ns, name: id };
}
function pvDimensionDir(dim) {
  const c = pvCanonDim(dim);
  if (!c) return null;
  const base = path.resolve(worldDir());
  const { ns, name: id } = c;
  const cands = [path.join(base, 'dimensions', ns, id)];
  if (ns === 'minecraft' && id === 'overworld') cands.push(base);
  if (ns === 'minecraft' && id === 'the_nether') cands.push(path.join(base, 'DIM-1'));
  if (ns === 'minecraft' && id === 'the_end') cands.push(path.join(base, 'DIM1'));
  for (const p of cands) {
    try {
      const r = path.resolve(p);
      if (r !== base && !r.startsWith(base + path.sep)) continue;
      if (fs.existsSync(path.join(r, 'region')) && fs.statSync(path.join(r, 'region')).isDirectory()) return r;
    } catch (e) {}
  }
  return null;
}
function pvListDims() {
  const out = [];
  const add = (id, name) => { if (!out.some(d => d.id === id) && pvDimensionDir(id)) out.push({ id, name: name || id }); };
  add('minecraft:overworld', '主世界');
  add('minecraft:the_nether', '下界');
  add('minecraft:the_end', '末地');
  let base;
  try { base = path.resolve(worldDir()); } catch (e) { return out; }
  try {
    const droot = path.join(base, 'dimensions');
    if (!fs.existsSync(droot)) return out;
    for (const ns of fs.readdirSync(droot)) {
      if (!/^[A-Za-z0-9_.-]+$/.test(ns)) continue;
      const nd = path.join(droot, ns);
      let st; try { st = fs.statSync(nd); } catch (e) { continue; }
      if (!st.isDirectory()) continue;
      for (const id of fs.readdirSync(nd)) {
        const full = ns + ':' + id;
        if (!out.some(d => d.id === full) && pvDimensionDir(full)) out.push({ id: full, name: full });
      }
    }
  } catch (e) {}
  return out;
}
function pvDecodeSectionIndices(palLen, data) {
  const a = new Uint16Array(4096);
  if (!Array.isArray(data) || !data.length || palLen <= 1) return a;
  const bits = Math.max(4, Math.ceil(Math.log2(Math.max(1, palLen))));
  const per = Math.floor(64 / bits), mask = (1 << bits) - 1;
  const B32 = BigInt(32), M32 = BigInt(0xffffffff);
  let k = 0;
  for (let li = 0; li < data.length && k < 4096; li++) {
    const raw = data[li];
    let lo = 0, hi = 0;
    try {
      const v = typeof raw === 'bigint' ? raw : BigInt(Math.trunc(Number(raw) || 0));
      lo = Number(v & M32) >>> 0;
      hi = Number((v >> B32) & M32) >>> 0;
    } catch (e) {}
    for (let j = 0; j < per && k < 4096; j++, k++) {
      const o = j * bits;
      let id;
      if (o >= 32) id = (hi >>> (o - 32)) & mask;
      else if (o + bits <= 32) id = (lo >>> o) & mask;
      else id = ((lo >>> o) | (hi << (32 - o))) & mask;
      a[k] = id < palLen ? id : 0;
    }
  }
  return a;
}
function pvChunk(world, cx, cz) {
  const rx = Math.floor(cx / 32), rz = Math.floor(cz / 32);
  const file = path.join(world, 'region', 'r.' + rx + '.' + rz + '.mca');
  let meta;
  try { const st = fs.statSync(file); meta = st.mtimeMs + ':' + st.size; } catch (e) { return null; }
  const key = file + '|' + cx + ',' + cz + '|' + meta;
  if (PV_CHUNK_CACHE.has(key)) {
    const hit = PV_CHUNK_CACHE.get(key); PV_CHUNK_CACHE.delete(key); PV_CHUNK_CACHE.set(key, hit); return hit;
  }
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const lx = ((cx % 32) + 32) % 32, lz = ((cz % 32) + 32) % 32;
    const head = Buffer.alloc(4);
    if (fs.readSync(fd, head, 0, 4, (lx + lz * 32) * 4) < 4) return null;
    const loc = head.readUInt32BE(0);
    if (!loc) return null;
    const sector = loc >>> 8, count = loc & 0xff;
    if (sector < 2 || !count) return null;
    const want = Math.min(count * 4096, 16 * 1024 * 1024);
    const block = Buffer.alloc(want);
    const got = fs.readSync(fd, block, 0, want, sector * 4096);
    if (got < 5) return null;
    const len = block.readUInt32BE(0);
    if (len < 1 || len > got - 5) return null;
    const comp = block[4];
    let data = block.subarray(5, 5 + len);
    if (comp === 1) data = zlib.gunzipSync(data, { maxOutputLength: 16 * 1024 * 1024 });
    else if (comp === 2) data = zlib.inflateSync(data, { maxOutputLength: 16 * 1024 * 1024 });
    else if (comp === 3) { /* uncompressed */ }
    else return null;
    const nbt = readNBT(data, { bigLongs: true });
    const root = nbt && nbt.root && typeof nbt.root === 'object' ? nbt.root : null;
    if (!root) return null;
    const sections = Object.create(null);
    for (const s of (Array.isArray(root.sections) ? root.sections : [])) {
      if (!s || s.Y === undefined || !s.block_states) continue;
      const bs = s.block_states;
      const pal = Array.isArray(bs.palette) ? bs.palette.map(pvPaletteName) : [];
      if (!pal.length) continue;
      // 单一空气/纯装饰的 section 直接丢掉：既不进内存，也不会在逐格渲染/编码时白跑 4096 次
      if (pal.length === 1 && !pvBlockLook(pal[0])) continue;
      const bits = Math.max(4, Math.ceil(Math.log2(Math.max(1, pal.length))));
      const idx = pal.length > 1 ? pvDecodeSectionIndices(pal.length, Array.isArray(bs.data) ? bs.data : null) : null;
      sections[Number(s.Y)] = { pal, bits, uniform: pal.length === 1, idx };
    }
    const out = { sections, key, file, meta };
    PV_CHUNK_CACHE.set(key, out);
    if (PV_CHUNK_CACHE.size > PV_CHUNK_CACHE_MAX) PV_CHUNK_CACHE.delete(PV_CHUNK_CACHE.keys().next().value);
    return out;
  } catch (e) { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
}
function pvSectionIndices(sec) {
  if (sec.idx) return sec.idx;
  const pal = sec.pal || [];
  if (sec.uniform) {
    const a = new Uint16Array(4096);
    sec.idx = a; return a;
  }
  sec.idx = pvDecodeSectionIndices(pal.length, sec.data);
  return sec.idx;
}
function pvHsl(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const r = h < 60 ? c : h < 120 ? x : h < 180 ? 0 : h < 240 ? 0 : h < 300 ? x : c;
  const g = h < 60 ? x : h < 120 ? c : h < 180 ? c : h < 240 ? x : h < 300 ? 0 : 0;
  const b = h < 60 ? 0 : h < 120 ? 0 : h < 180 ? x : h < 240 ? c : h < 300 ? c : x;
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}
function pvBlockLook(name) {
  const n = String(name || '').replace(/^minecraft:/, '');
  if (!n || /^(air|cave_air|void_air|structure_void|barrier|light|moving_piston)$/.test(n)) return null;
  // 第一视角光线步进按整格方块求交：火把、门、栅栏、花草等非整格装饰如果按整格画会变成一堵墙，直接当空气跳过。
  if (/(torch|lantern|candle|button|lever|sign|banner|pressure_plate|tripwire|redstone_wire|repeater|comparator|rail|door|trapdoor|fence|gate|glass_pane|iron_bars|ladder|vine|sapling|fern|tall_grass|short_grass|dandelion|poppy|tulip|orchid|allium|cornflower|lily|flower_pot|potted_|seagrass|kelp|sugar_cane|sweet_berry|crop|wheat|carrots|potatoes|beetroots|stem|nether_wart|berry|bush|mushroom$|fungus|roots$|sprouts|lichen|carpet|chain$|bell$|skull|head$|bed$|brewing_stand|cauldron|composter|lectern|anvil|daylight_detector|hopper$|snow$|leaf_litter|pink_petals|wildflowers|cactus_flower|spore_blossom|sculk_vein|resin_clump|decorated_pot)/.test(n)) return null;
  // 0 实心，2 水（可透视、脚下/水面单独叠加蓝色），3 发光，4 玻璃/冰（透明或半透明），5 树叶（镂空贴图）
  const FL = (n === 'water' || n === 'bubble_column') ? 2
    : /^(glass|tinted_glass|ice|packed_ice|blue_ice|frosted_ice|.*_stained_glass)$/.test(n) ? 4
    : /_leaves$/.test(n) ? 5
    : /(torch|candle|lantern|glowstone|shroomlight|froglight|sea_lantern|lava|magma)/.test(n) ? 3 : 0;
  const EX = {
    grass_block: [116, 168, 78], dirt: [134, 96, 67], coarse_dirt: [128, 91, 63], rooted_dirt: [144, 104, 76],
    podzol: [116, 86, 54], mycelium: [125, 112, 126], farmland: [97, 66, 44], dirt_path: [150, 128, 90], path: [150, 128, 90],
    stone: [138, 138, 138], cobblestone: [116, 116, 116], deepslate: [76, 76, 80], cobbled_deepslate: [92, 92, 96],
    granite: [154, 106, 90], diorite: [188, 188, 188], andesite: [132, 132, 132], tuff: [108, 109, 104],
    sand: [219, 207, 160], red_sand: [186, 110, 66], gravel: [132, 126, 122], clay: [159, 164, 179],
    water: [52, 110, 190], lava: [214, 92, 24], ice: [145, 183, 230], packed_ice: [129, 163, 214],
    snow: [238, 242, 245], snow_block: [240, 244, 248], powder_snow: [230, 240, 248],
    bedrock: [45, 45, 45], obsidian: [24, 18, 34], crying_obsidian: [42, 26, 76], netherrack: [112, 54, 54],
    soul_sand: [82, 63, 51], soul_soil: [75, 58, 48], end_stone: [218, 216, 162], prismarine: [94, 150, 148],
    glass: [190, 220, 230], tinted_glass: [50, 50, 60], glowstone: [240, 210, 130],
    oak_planks: [166, 132, 84], birch_planks: [196, 179, 123], spruce_planks: [114, 84, 51],
    jungle_planks: [160, 114, 80], acacia_planks: [168, 91, 50], dark_oak_planks: [78, 53, 32], bamboo_planks: [194, 168, 88],
    oak_log: [110, 88, 57], birch_log: [216, 214, 205], spruce_log: [75, 57, 35], jungle_log: [98, 78, 46], dark_oak_log: [56, 42, 26],
    oak_leaves: [74, 128, 52], birch_leaves: [111, 153, 73], spruce_leaves: [58, 94, 55], dark_oak_leaves: [62, 106, 50],
    bricks: [150, 82, 68], stone_bricks: [123, 123, 123], mossy_stone_bricks: [98, 122, 92],
    deepslate_bricks: [74, 74, 78], sandstone: [208, 192, 145], red_sandstone: [186, 110, 66],
    terracotta: [152, 94, 68], white_terracotta: [210, 178, 161], black_terracotta: [37, 23, 16],
    torch: [255, 210, 90], wall_torch: [255, 210, 90], lantern: [255, 220, 120], soul_lantern: [170, 220, 220],
    crafting_table: [156, 118, 72], furnace: [115, 115, 115], chest: [166, 124, 50], bookshelf: [140, 108, 72],
    iron_block: [220, 220, 220], gold_block: [240, 205, 70], diamond_block: [90, 210, 210],
    emerald_block: [70, 200, 110], redstone_block: [200, 45, 45], quartz_block: [235, 230, 220],
    copper_block: [190, 110, 80], amethyst_block: [150, 105, 200], lapis_block: [40, 80, 190],
    coal_block: [28, 28, 28], hay_block: [190, 160, 50], pumpkin: [196, 120, 30], melon: [120, 150, 40],
    moss_block: [105, 140, 54], cactus: [70, 130, 55], bamboo_block: [144, 160, 64],
    rail: [130, 125, 120], ladder: [150, 120, 80], vine: [70, 120, 50]
  };
  if (EX[n]) return { c: EX[n], f: FL };
  if (/water|bubble_column/.test(n)) return { c: [52, 110, 190], f: 2 };
  if (/lava|magma/.test(n)) return { c: [214, 92, 24], f: 3 };
  if (/_leaves$/.test(n)) return { c: [76, 132, 58], f: 5 };
  if (/_planks$/.test(n)) return { c: [162, 128, 82], f: 0 };
  if (/(_log|_wood|_stem|_hyphae)$/.test(n)) return { c: [102, 82, 55], f: 0 };
  if (/(_wool|_carpet|_concrete|_concrete_powder)$/.test(n)) {
    const WC = { white: [235, 235, 235], orange: [224, 130, 50], magenta: [190, 90, 180], light_blue: [100, 170, 220],
      yellow: [240, 210, 70], lime: [120, 200, 60], pink: [240, 150, 180], gray: [90, 95, 100], light_gray: [170, 172, 175],
      cyan: [50, 160, 170], purple: [130, 70, 180], blue: [60, 90, 180], brown: [115, 80, 55], green: [80, 130, 60],
      red: [170, 50, 50], black: [36, 36, 40] };
    const k = Object.keys(WC).find(x => n.startsWith(x + '_'));
    return { c: k ? WC[k] : [150, 150, 150], f: 0 };
  }
  if (/(_ore$|ore_)/.test(n)) return { c: [124, 124, 128], f: 0 };
  if (/(glass|pane)/.test(n)) return { c: [190, 220, 230], f: 4 };
  if (/(torch|candle|lantern|glowstone|shroomlight|froglight|sea_lantern)/.test(n)) return { c: [245, 210, 110], f: 3 };
  if (/(grass|moss|fern|vine|lily|bush|bamboo|sugar_cane|flower|poppy|dandelion|tulip|orchid|allium|cornflower|rose|berries|sapling)/.test(n)) return { c: [94, 150, 64], f: 0 };
  if (/(snow|ice)/.test(n)) return { c: [222, 236, 245], f: /ice/.test(n) ? 4 : 0 };
  if (/(sand|sandstone|quartz)/.test(n)) return { c: [212, 198, 158], f: 0 };
  if (/(brick|terracotta|mud)/.test(n)) return { c: [146, 92, 74], f: 0 };
  if (/(stone|deepslate|andesite|granite|diorite|tuff|cobble|copper|iron_block|gold_block|diamond_block|emerald_block)/.test(n)) return { c: [125, 125, 127], f: 0 };
  if (/(wood|fence|door|trapdoor|sign|planks|log)/.test(n)) return { c: [146, 112, 70], f: 0 };
  let h = 0; for (let i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) >>> 0;
  return { c: pvHsl(h % 360, 0.22, 0.45), f: 0 };
}
function pvVolumePlan(pose) {
  const world = pvDimensionDir(pose.dim);
  if (!world) throw new Error('找不到维度「' + String(pose.dim || '?') + '」的区块目录');
  const pos = pose.pos || [];
  if (pos.length < 3 || !pos.slice(0, 3).every(Number.isFinite)) throw new Error('玩家位置无效');
  const eye = [Number(pos[0]), Number(pos[1]) + 1.62, Number(pos[2])];
  const bx = Math.floor(eye[0]), by = Math.floor(eye[1]), bz = Math.floor(eye[2]);
  const minX = bx - PV_R, maxX = bx + PV_R, minY = by - PV_DOWN, maxY = by + PV_UP, minZ = bz - PV_R, maxZ = bz + PV_R;
  const dx = maxX - minX + 1, dy = maxY - minY + 1, dz = maxZ - minZ + 1;
  const cx0 = Math.floor(minX / 16), cx1 = Math.floor(maxX / 16);
  const cz0 = Math.floor(minZ / 16), cz1 = Math.floor(maxZ / 16);
  const sigs = [], seen = new Set();
  for (let cx = cx0; cx <= cx1; cx++) for (let cz = cz0; cz <= cz1; cz++) {
    const rx = Math.floor(cx / 32), rz = Math.floor(cz / 32), rk = rx + ',' + rz;
    if (seen.has(rk)) continue; seen.add(rk);
    const rf = path.join(world, 'region', 'r.' + rx + '.' + rz + '.mca');
    try { const st = fs.statSync(rf); sigs.push(rk + ':' + st.mtimeMs + ':' + st.size); }
    catch (e) { sigs.push(rk + ':0'); }
  }
  pvBlockTexData();
  const key = String(pose.dim || '') + '|' + bx + ',' + by + ',' + bz + '|' + PV_TEX_SIG + '|' + sigs.join(';');
  return { world, eye, bx, by, bz, minX, maxX, minY, maxY, minZ, maxZ, dx, dy, dz, cx0, cx1, cz0, cz1, key };
}
function pvPoseMeta(pose, eye) {
  const pos = pose.pos || [];
  return {
    name: pose.name,
    dim: String(pose.dim || 'minecraft:overworld').replace(/^minecraft:/, ''),
    pos: pos.slice(0, 3).map(Number),
    eye,
    rot: Array.isArray(pose.rot) && pose.rot.length >= 2 ? pose.rot.slice(0, 2).map(Number) : [0, 0],
    source: pose.source || 'live'
  };
}
function pvBuildVolume(pose, plan) {
  const P = plan || pvVolumePlan(pose);
  const { world, eye, minX, maxX, minY, maxY, minZ, maxZ, dx, dy, dz, cx0, cx1, cz0, cz1 } = P;
  const vol = new Uint8Array(dx * dy * dz);
  const colors = [[0, 0, 0]], flags = [0], textures = [null];
  const palMap = new Map();
  const paletteId = rawName => {
    const key = String(rawName || '').replace(/^minecraft:/, '');
    if (!key) return 0;
    if (palMap.has(key)) return palMap.get(key);
    const look = pvBlockLook(key);
    if (!look) { palMap.set(key, 0); return 0; }
    if (colors.length >= 256) { palMap.set(key, 1); return 1; }
    const id = colors.length;
    colors.push(look.c.map(v => Math.max(0, Math.min(255, Math.round(v)))));
    flags.push(look.f || 0);
    const tx = pvBlockTextures(key);
    textures.push(tx ? { top: tx.top, side: tx.side, front: tx.front, bottom: tx.bottom } : null);
    palMap.set(key, id);
    return id;
  };
  for (let cx = cx0; cx <= cx1; cx++) for (let cz = cz0; cz <= cz1; cz++) {
    const ch = pvChunk(world, cx, cz);
    if (!ch) continue;
    for (const ys of Object.keys(ch.sections)) {
      const Y = Number(ys);
      const y0 = Math.max(minY, Y * 16), y1 = Math.min(maxY, Y * 16 + 15);
      if (y0 > y1) continue;
      const x0 = Math.max(minX, cx * 16), x1 = Math.min(maxX, cx * 16 + 15);
      const z0 = Math.max(minZ, cz * 16), z1 = Math.min(maxZ, cz * 16 + 15);
      const sec = ch.sections[ys], pal = sec.pal || [];
      const ids = new Uint8Array(pal.length);
      for (let i = 0; i < pal.length; i++) ids[i] = paletteId(pal[i]);
      if (sec.uniform) {
        const gid = ids[0] || 0;
        if (!gid) continue;
        for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
          const base = ((y - minY) * dz + (z - minZ)) * dx - minX;
          for (let x = x0; x <= x1; x++) vol[base + x] = gid;
        }
        continue;
      }
      const idx = pvSectionIndices(sec);
      for (let y = y0; y <= y1; y++) {
        const ly = (y & 15) << 8;
        for (let z = z0; z <= z1; z++) {
          const lz = (z & 15) << 4;
          const base = ((y - minY) * dz + (z - minZ)) * dx - minX;
          for (let x = x0; x <= x1; x++) {
            const sid = idx[((x & 15) + lz + ly)] || 0;
            const gid = ids[sid] || 0;
            if (gid) vol[base + x] = gid;
          }
        }
      }
    }
  }
  const meta = pvPoseMeta(pose, eye);
  return {
    pose: meta,
    origin: [minX, minY, minZ],
    size: [dx, dy, dz],
    colors, flags, textures,
    data: Buffer.from(vol.buffer, vol.byteOffset, vol.byteLength).toString('base64')
  };
}
async function pvLivePose(name) {
  if (!rconConfigured()) throw new Error('RCON 未配置');
  const vals = await rcon.run(['Pos', 'Rotation', 'Dimension'].map(t => 'data get entity ' + name + ' ' + t));
  const strip = s => String(s == null ? '' : s).replace(/^.*?:\s*/, '').trim();
  const bracketNums = s => {
    const t = strip(s);
    const m = t.match(/\[([^\]]*)\]/);
    const body = m ? m[1] : t;
    const nums = body.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
    return nums ? nums.map(Number) : [];
  };
  const pos = bracketNums(vals[0]).slice(0, 3);
  if (pos.length < 3 || !pos.every(Number.isFinite)) throw new Error('没读到玩家实时位置');
  const rotRaw = bracketNums(vals[1]);
  const rot = [Number.isFinite(rotRaw[0]) ? rotRaw[0] : 0, Number.isFinite(rotRaw[1]) ? rotRaw[1] : 0];
  const rawDim = strip(vals[2]);
  const q = rawDim.match(/"([^"]+)"/);
  const dim = q ? q[1] : (rawDim || 'minecraft:overworld');
  return { name, pos, rot, dim, source: 'live' };
}
function pvSavedPose(name) {
  try {
    const p = playerProfile(name);
    if (p && p.found && Array.isArray(p.pos) && p.pos.length === 3 && p.pos.every(Number.isFinite))
      return { name, pos: p.pos.map(Number), rot: Array.isArray(p.rot) && p.rot.length >= 2 ? p.rot.slice(0, 2).map(Number) : [0, 0], dim: p.dim || 'minecraft:overworld', source: 'saved' };
  } catch (e) {}
  return null;
}
function pvPattern(name) {
  const n = String(name || '').replace(/^minecraft:/, '');
  if (/(planks|_log|_wood|_stem|_hyphae|bamboo_block)$/.test(n)) return 1;
  if (/(bricks|stone_bricks|deepslate_bricks|nether_bricks|mud_bricks|tuff_bricks)$/.test(n)) return 2;
  if (/(leaves|grass_block|moss|dirt|podzol|mycelium|sand|gravel|snow|wool|concrete|end_stone|netherrack)/.test(n)) return 3;
  return 0;
}
// ---- 世界实时浏览：按区块流式下发紧凑方块段供浏览器本地渲染 ----
const PV_CHUNK_ENC = new Map();
const PV_CHUNK_ENC_MAX = 180;
const PV_TEX_CACHE = new Map();
let PV_TEX_DATA = null, PV_TEX_SIG = '';
function pvBlockTexData() {
  let sig = '';
  try { const sm = fs.statSync(path.join(ASSET_DIR, 'meta.json')); sig = sm.size + ':' + sm.mtimeMs; } catch (e) { sig = '0'; }
  try { const st = fs.statSync(path.join(ASSET_DIR, 'tex')); sig += '|' + st.mtimeMs + ':' + st.size; } catch (e) { sig += '|0'; }
  if (PV_TEX_DATA && sig === PV_TEX_SIG) return PV_TEX_DATA;
  const set = new Set();
  try {
    for (const f of fs.readdirSync(path.join(ASSET_DIR, 'tex'))) if (/\.png$/i.test(f)) set.add(f.slice(0, -4));
  } catch (e) {}
  let meta = { tex: {}, cube: {} };
  try { meta = json(path.join(ASSET_DIR, 'meta.json'), { tex: {}, cube: {} }); } catch (e) {}
  PV_TEX_DATA = { set, tex: meta.tex || {}, cube: meta.cube || {} };
  PV_TEX_SIG = sig;
  PV_TEX_CACHE.clear(); // 物品库重建后材质目录/索引变化，立刻按新库解析
  PV_CHUNK_ENC.clear();
  return PV_TEX_DATA;
}
function pvCleanTex(v) {
  const s = String(v == null ? '' : v).replace(/\.png$/i, '');
  return /^[a-z0-9_-]{1,90}$/i.test(s) ? s : '';
}
// 把存档里的方块 id 映射到 panel/item-assets/tex 下的 16x16 材质文件名（顶/侧/正面/底）。
// 客户端拿到后按面采样真实贴图，映射不到的方块继续用原来的纯色+程序纹理兜底。
function pvBlockTextures(rawName) {
  const key = String(rawName || '').trim();
  if (!key) return null;
  if (PV_TEX_CACHE.has(key)) return PV_TEX_CACHE.get(key);
  const d = pvBlockTexData();
  const full = key.includes(':') ? key : 'minecraft:' + key;
  const ci = full.indexOf(':');
  const ns = ci > 0 ? full.slice(0, ci) : 'minecraft';
  const id = ci > 0 ? full.slice(ci + 1) : full;
  const has = n => { const c = pvCleanTex(n); return c && d.set.has(c) ? c : ''; };
  let direct = has(ns + '-block_' + id.replace(/\//g, '_'));
  // 水/岩浆在物品库里只有动态静帧贴图，没有 block_water / block_lava 这个名字
  if (!direct && ns === 'minecraft') {
    if (id === 'water' || id === 'bubble_column') direct = has('minecraft-block_water_still');
    else if (id === 'lava') direct = has('minecraft-block_lava_still');
  }
  // 箱子没有导出方块材质，物品图标回退会错映射成橡木木板：宁可走纯色兜底，也不要显示错误贴图
  if (!direct && ns === 'minecraft' && /^(trapped_|ender_)?chest$/.test(id)) {
    if (PV_TEX_CACHE.size > 4096) PV_TEX_CACHE.clear();
    PV_TEX_CACHE.set(key, null);
    return null;
  }
  const primary = direct || has(d.tex[full]);
  const cubeRaw = Array.isArray(d.cube[full]) ? d.cube[full] : null;
  let top = '', side = '', front = '', bottom = '';
  if (cubeRaw && cubeRaw.length) {
    top = has(cubeRaw[0]);
    side = has(cubeRaw[1] || cubeRaw[0]);
    if (cubeRaw.length > 2) front = has(cubeRaw[2]);
  }
  const base0 = primary || top || side;
  if (base0) {
    const root = base0.replace(/_(top|side|front|bottom)(?:_[a-z0-9]+)*$/i, '');
    if (!top) top = has(root + '_top') || base0;
    if (!side) side = has(root + '_side') || base0;
    if (!front) front = has(root + '_front');
    if (!bottom) {
      if (/^(grass_block|podzol|mycelium|farmland|dirt_path)$/.test(id)) bottom = has('minecraft-block_dirt');
      if (!bottom) bottom = has(root + '_bottom');
    }
    if (!bottom && id === 'bone_block') bottom = top;
  }
  top = top || side || base0;
  side = side || top || base0;
  if (!top && !side) {
    if (PV_TEX_CACHE.size > 4096) PV_TEX_CACHE.clear();
    PV_TEX_CACHE.set(key, null);
    return null;
  }
  front = front || side;
  bottom = bottom || side;
  // 发射器/投掷器只导出了正面贴图，侧面和顶面沿用熔炉的石头底材，但不能把正面也画成熔炉
  if (ns === 'minecraft' && (id === 'dispenser' || id === 'dropper')) {
    const specialFront = has('minecraft-block_' + id + '_front');
    if (specialFront) front = specialFront;
  }
  const out = { top, side, front, bottom };
  if (PV_TEX_CACHE.size > 4096) PV_TEX_CACHE.clear();
  PV_TEX_CACHE.set(key, out);
  return out;
}
function pvEncodeChunk(dim, world, cx, cz) {
  pvBlockTexData(); // 每次按材质库时间戳检查一次，重建物品库后自动失效区块缓存
  const ch = pvChunk(world, cx, cz);
  if (!ch) return { found: false, dim, cx, cz };
  if (PV_CHUNK_ENC.has(ch.key)) {
    const hit = PV_CHUNK_ENC.get(ch.key); PV_CHUNK_ENC.delete(ch.key); PV_CHUNK_ENC.set(ch.key, hit); return hit;
  }
  const pal = [[0, 0, 0, 0, 0]];
  const palKey = new Map();
  const nameCache = new Map();
  const lookId = rawName => {
    const key = String(rawName || '');
    if (nameCache.has(key)) return nameCache.get(key);
    const look = pvBlockLook(key);
    if (!look) { nameCache.set(key, 0); return 0; }
    const rgb = look.c.map(v => Math.max(0, Math.min(255, Math.round(v))));
    const t = pvPattern(key);
    const tx = pvBlockTextures(key);
    const pk = rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + (look.f || 0) + ',' + t + (tx ? '|' + tx.top + ',' + tx.side + ',' + tx.front + ',' + tx.bottom : '');
    let id = palKey.get(pk);
    if (!id) {
      id = pal.length;
      pal.push(tx ? [rgb[0], rgb[1], rgb[2], look.f || 0, t, tx.top, tx.side, tx.front, tx.bottom]
        : [rgb[0], rgb[1], rgb[2], look.f || 0, t]);
      palKey.set(pk, id);
    }
    nameCache.set(key, id);
    return id;
  };
  const plan = [];
  for (const ys of Object.keys(ch.sections)) {
    const Y = Number(ys), sec = ch.sections[ys], palNames = sec.pal || [];
    if (!palNames.length) continue;
    const sp = new Uint16Array(palNames.length);
    let allZero = true;
    for (let i = 0; i < palNames.length; i++) {
      sp[i] = lookId(palNames[i]);
      if (sp[i]) allZero = false;
    }
    if (allZero) continue;
    if (sec.uniform) { if (sp[0]) plan.push({ y: Y, u: sp[0] }); continue; }
    const src = sec.idx || pvSectionIndices(sec);
    const mapped = new Uint16Array(4096);
    let first = -1, same = true;
    for (let i = 0; i < 4096; i++) {
      const g = sp[src[i]] || 0;
      mapped[i] = g;
      if (first < 0) first = g;
      else if (g !== first) same = false;
    }
    if (same) { if (first) plan.push({ y: Y, u: first }); }
    else plan.push({ y: Y, arr: mapped });
  }
  const width = pal.length <= 256 ? 1 : 2;
  const secs = [];
  let base = 0, hasSec = false;
  for (const it of plan) {
    if (it.u !== undefined) {
      if (!it.u) continue;
      secs.push({ y: it.y, u: it.u });
    } else if (it.arr) {
      const a = it.arr;
      let buf;
      if (width === 1) {
        buf = Buffer.allocUnsafe(4096);
        for (let i = 0; i < 4096; i++) buf[i] = a[i] & 255;
      } else {
        buf = Buffer.allocUnsafe(8192);
        for (let i = 0; i < 4096; i++) buf.writeUInt16LE(a[i] & 65535, i * 2);
      }
      secs.push({ y: it.y, d: buf.toString('base64') });
    }
    if (!hasSec || it.y < base) { base = it.y; hasSec = true; }
  }
  secs.sort((a, b) => a.y - b.y);
  const out = { found: true, dim, cx, cz, base: hasSec ? base : 0, w: width, pal, secs };
  PV_CHUNK_ENC.set(ch.key, out);
  if (PV_CHUNK_ENC.size > PV_CHUNK_ENC_MAX) PV_CHUNK_ENC.delete(PV_CHUNK_ENC.keys().next().value);
  return out;
}
// ---- 离线玩家档案：直接读 players/data/<离线UUID>.dat，人不在线也能看 ----
function itemBrief(it) {
  if (!it || !it.id) return null;
  const comps = it.components && typeof it.components === 'object' ? it.components : {};
  const keys = Object.keys(comps);
  const dmg = comps['minecraft:damage'];
  const enchObj = comps['minecraft:enchantments'];
  // 1.21.5+ 的 enchantments 组件把等级表包在 levels 里（还可能有 show_in_tooltip 之类的同级字段）；旧格式是平铺 id->等级
  const enchMap = enchObj && typeof enchObj === 'object' && enchObj.levels && typeof enchObj.levels === 'object' ? enchObj.levels : enchObj;
  const ench = enchMap && typeof enchMap === 'object'
    ? Object.keys(enchMap).map(k => ({ id: k, lvl: Number(enchMap[k]) })).filter(e => Number.isFinite(e.lvl)) : [];
  // custom_name 可能是纯文本，也可能是整段 JSON 组件（游戏里改名牌写进去的就是 JSON）
  let custom = '';
  const rawName = comps['minecraft:custom_name'];
  if (typeof rawName === 'string') {
    if (/^\s*\{.*\}\s*$/.test(rawName)) { try { custom = flatComponentText(JSON.parse(rawName)); } catch (e) { custom = rawName; } }
    else custom = rawName;
  } else if (rawName && typeof rawName === 'object') custom = flatComponentText(rawName);
  const pot = comps['minecraft:potion_contents'] && comps['minecraft:potion_contents'].potion;
  // container 组件在 1.20.5+ 里是 [{slot, item:{id,count,components}}] 包装项，直接 map(itemBrief) 永远得不到 id；
  // 兼容直接是物品栈的旧形状，并把包装层的 slot 转成 itemBrief 认识的 Slot。
  const rawCont = comps['minecraft:container'];
  const cont = Array.isArray(rawCont)
    ? rawCont.map(x => itemBrief(x && typeof x === 'object' && x.item && typeof x.item === 'object'
      ? { ...x.item, Slot: x.slot } : x)).filter(Boolean)   // 展开而不是 Object.assign：NBT 里若带 __proto__ 键不会改掉目标原型
    : [];
  let extra = [];
  if (dmg !== undefined) extra.push('损耗 ' + dmg);
  if (ench.length) extra.push('附魔 ' + ench.length + ' 项');
  if (custom) extra.push('改名');
  if (cont.length) extra.push('内含 ' + cont.length + ' 格');
  if (pot) extra.push('药水 ' + String(pot).replace(/^minecraft:/, ''));
  return {
    slot: it.Slot, full: String(it.id), id: String(it.id).replace(/^minecraft:/, ''),
    count: Number(it.count || 1), dmg: dmg === undefined ? null : Number(dmg),
    ench, custom, potion: pot ? String(pot) : '', container: cont,
    comps: keys.map(c => String(c).replace(/^minecraft:/, '')).slice(0, 8),
    note: extra.join('、')
  };
}
function flatComponentText(c) {
  if (c == null) return '';
  if (typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean') return String(c);
  if (Array.isArray(c)) return c.map(flatComponentText).join('');
  let t = String(c.text ?? c.value ?? c.translate ?? '');
  if (Array.isArray(c.with)) t += ' ' + c.with.map(flatComponentText).join(' ');   // 畸形 NBT/JSON 里 with 不一定是数组，别让整个背包接口 500
  if (c.extra) t += flatComponentText(c.extra);
  return t.replace(/§./g, '').trim();
}
// NBT 里的 Float 会带着二进制噪声直接冲进界面：Health 存成 12.999999046325684，
// 背包/档案页就照着显示「生命 12.999999046325684/20」。pos / rot 早就各自取整了，血量饱和度也补上。
const r1 = v => (typeof v === 'number' && Number.isFinite(v)) ? Math.round(v * 10) / 10 : v;
// 按名字找 .dat 不能只算"离线名 MD5"那一个 UUID：假人的档案是模组去 Mojang 取了真档案再落盘的，
// 用的是 Mojang 那个 UUID（Notch 实测盘上是 069a79f4-…，而 MD5("OfflinePlayer:Notch") 是 b50ad385-…），
// 所以只算一个的话，在线假人的背包/档案永远查不开。候选按"先真人、后面板见过的假人、再缓存里同名"排。
function playerUuidCandidates(name) {
  const n = String(name || '').trim(), lk = n.toLowerCase();
  const out = [offlineUUID(n).toLowerCase()];
  const ok = u => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(u || '').toLowerCase());
  const push = u => { if (ok(u)) { const s = String(u).toLowerCase(); if (!out.includes(s)) out.push(s); } };
  push(dollUuidReg()[lk]); push(cacheDollMap()[lk]);
  try { const j = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'usernamecache.json'), 'utf8').replace(/^\uFEFF/, ''));
    for (const [u, v] of Object.entries(j)) if (String(typeof v === 'string' ? v : (v && v.name) || '').toLowerCase() === lk) push(u); } catch (e) {}
  try { for (const e2 of JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'usercache.json'), 'utf8').replace(/^\uFEFF/, '')))
    if (String(e2.name || '').toLowerCase() === lk) push(e2.uuid); } catch (e) {}
  return out;
}
function playerProfile(name) {
  // 每个世界都有可能有他的一份档案（多世界模组各存一份），所以候选目录 = 所有世界 × 两代布局
  const dirs = [];
  for (const w of allWorldDirs()) for (const d of [path.join(w, 'players', 'data'), path.join(w, 'playerdata')]) dirs.push(d);
  const cands = playerUuidCandidates(name);
  const uu = cands[0];
  let file = null;
  for (const u of cands) { let hit = null;
    for (const d of dirs) { const p = path.join(d, u + '.dat'); if (fs.existsSync(p)) { hit = p; break; } }
    if (hit) { file = hit; break; } }
  if (!file) return { found: false, uuid: uu, tried: cands, name };
  const used = path.basename(file, '.dat');
  const st = fs.statSync(file);
  let P = null;
  try { P = readNBT(file).root; } catch (e) { return { found: true, uuid: used, name, error: 'NBT 解析失败：' + e.message, savedAt: st.mtimeMs }; }
  // 26.3 把装备单独存进 equipment{head,chest,legs,feet,offhand}；旧格式是 Inventory 里的
  // 100~103（鞋/腿/胸/头）和 -106（副手）。两种都归一到同一份网格，面板才不用猜版本。
  const hot = new Array(9), main = new Array(27), eq = {};
  const invRaw = Array.isArray(P.Inventory) ? P.Inventory : [];
  for (const it of invRaw) {
    const b = itemBrief(it); if (!b) continue;
    const s = Number(it.Slot);
    if (s >= 0 && s <= 8) hot[s] = b;
    else if (s >= 9 && s <= 35) main[s - 9] = b;
    else if (s >= 100 && s <= 103) eq[['feet', 'legs', 'chest', 'head'][s - 100]] = b;
    else if (s === -106) eq.offhand = b;
    else eq['slot' + s] = b;
  }
  const EQ = P.equipment && typeof P.equipment === 'object' ? P.equipment : {};
  for (const k of ['head', 'chest', 'legs', 'feet', 'offhand', 'body']) {
    if (eq[k]) continue;
    const b = itemBrief(EQ[k]); if (b) eq[k] = b;
  }
  const end = new Array(27);
  for (const it of (Array.isArray(P.EnderItems) ? P.EnderItems : [])) {
    const b = itemBrief(it); if (b && b.slot >= 0 && b.slot < 27) end[b.slot] = b;
  }
  const inv = invRaw.map(itemBrief).filter(Boolean);
  const pos = Array.isArray(P.Pos) ? P.Pos.map(n => Math.round(n * 10) / 10) : null;
  const rsp = P.RespawnPosition && typeof P.RespawnPosition === 'object' ? P.RespawnPosition : null;
  // viaDoll 原来只看"用的 UUID 和按名字算出来的是不是同一个"，可这会把**大小写不同的另一个身份**也说成假人：
  // 查某个名字的小写变体时兜到了大写那个档案（v3 离线 UUID），面板却写着"这是个假人"。
  // 两种"不是自己"要分开：v3 = 别的拼写的离线档案（多半只差大小写），v1/v4 = Mojang 档案（才是真假人）。
  const usedVer = uuidVersion(used), other = used !== uu;
  return {
    found: true, uuid: used, viaDoll: other && usedVer !== '3', viaOtherName: other && usedVer === '3',
    name: String(P.CustomName && P.CustomName.text ? P.CustomName.text : name),
    savedAt: st.mtimeMs, bytes: st.size, dataVersion: P.DataVersion,
    dim: String(P.Dimension || '').replace(/^minecraft:/, ''),
    pos, rot: Array.isArray(P.Rotation) ? P.Rotation.map(n => Math.round(n)) : null,
    health: r1(P.Health), maxHealth: r1(P.MaxHealth), level: P.XpLevel, totalXp: P.XpTotal,
    food: P.foodLevel, sat: r1(P.foodSaturationLevel), air: P.Air, fire: P.Fire,
    gamemode: P.playerGameType, tags: Array.isArray(P.Tags) ? P.Tags.map(String) : [],
    held: Number(P.SelectedItemSlot || 0),
    respawn: rsp ? { x: rsp.X, y: rsp.Y, z: rsp.Z, dim: String(P.RespawnDimension || '').replace(/^minecraft:/, '') } : null,
    dead: P.Health === 0,
    invCount: inv.length, enderCount: end.filter(Boolean).length,
    hotbar: hot, main, equipment: eq, inventory: inv,
    ender: end, enderItems: end.filter(Boolean)
  };
}
// 磁盘占用 ----
// 以前这里是 memo('disk', 300000, diskReportRaw)：缓存 5 分钟，但只在开机预热一次。
// 于是开机 5 分钟之后，谁打开备份页谁就在请求路径上同步重算整棵目录树 —— 实测冷算 8.8 秒，
// 那 8.8 秒里面板所有轮询和按钮一起冻住（ PRODUCT.md 的「不抢资源」直接被违反）。
// 现在改成 stale-while-revalidate：请求永远立刻拿缓存（过期了就标 stale 并后台重算），
// 一次都还没有结果时如实回 pending，让页面写「正在统计」而不是画一个假的 0。
const DISK_TTL = 300000;
let diskBusy = false;
function diskKick() {
  if (diskBusy) return;
  diskBusy = true;
  Promise.resolve().then(() => diskReportRaw())
    .then(v => { MEMO.disk = { at: Date.now(), val: v, ttl: DISK_TTL }; })
    .catch(() => {})
    .then(() => { diskBusy = false; });
}
function diskReport() {
  const c = MEMO.disk;
  if (c && Date.now() - c.at < DISK_TTL) return c.val;
  diskKick();
  if (c) return Object.assign({}, c.val, { stale: true, at: c.at });
  return { items: [], total: 0, dFreeGB: -1, dTotalGB: -1, pending: true };
}
// 只统计"这个目录里除 exclude 这些子树以外"的字节数。以前算「服务端程序文件」是
// dirSize(SERVER_DIR) - ΣdirSize(world)：先连世界一起整棵走一遍，再把每个世界单独走一遍，
// 多世界服等于把几十 GB 的世界读两遍（/api/disk 实测 0.9~1.1 秒，同步阻塞整个面板）。
function dirSizeSkip(p, skipPaths) {
  let t = 0;
  const walk = d => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!skipPaths.has(path.resolve(f))) walk(f); }
      else { try { t += fs.statSync(f).size; } catch (err) {} }
    }
  };
  try { walk(p); } catch (e) { return -1; }
  return t;
}
// 磁盘剩余空间：statfs 失败（目录被卸载/无权限/盘符消失）时给 -1，不再让整个 /api/disk 500
function diskSpaceInfo(root) {
  try {
    const st = fs.statfsSync(root || process.cwd());
    return { dFreeGB: +(st.bsize * st.bavail / 1073741824).toFixed(1), dTotalGB: +(st.bsize * st.blocks / 1073741824).toFixed(1) };
  } catch (e) { return { dFreeGB: -1, dTotalGB: -1 }; }
}
// 整包备份体积：只统计普通 .tar.gz 文件，目录/符号链接不混入，单条坏了也只跳过它
function tarBackupBytes(dir) {
  let t = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.tar.gz')) continue;
      try { const st = fs.lstatSync(path.join(dir, f)); if (st.isFile()) t += st.size; } catch (e) {}
    }
  } catch (e) {}
  return t;
}
async function diskReportRaw() {
  const kb = b => Math.round(b / 1024);
  const items = [];
  // dirSize 对不存在的目录返回 -1（哨兵值）。以前这个 -1 一路传到界面上，显示成 "-0.0MB" ——
  // 别人机器上目录名不一样是常态（没有 tools/、没有 .git），界面就该老老实实写"没有这个目录"，不是负数。
  // 每一项之间让出一次事件循环：整份报告不再是一段连续的同步重活。
  const add = async (label, p, fn) => {
    if (!fs.existsSync(p)) { items.push({ label, bytes: 0, missing: true, dir: (path.relative(ROOT, p) || '.') + '（没有这个目录）' }); return; }
    try { const b = await fn(p); items.push({ label, bytes: Math.max(0, b), dir: path.relative(ROOT, p) || '.' }); }
    catch (e) { items.push({ label, bytes: 0, dir: path.relative(ROOT, p), err: String(e.message || e).slice(0, 60) }); }
    await duYield();
  };
  // 每个世界单独一行：只报主世界会让"这 40GB 是什么"在多世界服上完全对不上账。
  // 每棵世界树只走一遍，同时给"不含快照 / 快照"两个数；世界树是这份报告里最贵的一项（实测 875ms），
  // 所以走分片让出的 walkSizeAsync，而不是同步的 dirSizeBoth —— 口径完全一样，只是不再霸占事件循环。
  const worldPaths = allWorldDirs();
  for (const w of worldPaths) {
    const lab = worldLabel(w);
    const both = await walkSizeAsync(w);
    items.push({ label: '世界本体 · ' + lab + '（不含快照）', bytes: Math.max(0, both.total - both.git), dir: path.relative(ROOT, w) || '.' });
    items.push({ label: 'FastBack 快照 · ' + lab + '/.git', bytes: Math.max(0, both.git), dir: path.relative(ROOT, path.join(w, '.git')) });
    await duYield();
  }
  await add('backups 里的 tar.gz', BACKUP_DIR, tarBackupBytes);
  await add('服务端日志', path.join(SERVER_DIR, 'logs'), p => dirSize(p, false));
  await add('服务端模组', path.join(SERVER_DIR, 'mods'), p => dirSize(p, false));
  // 单独列这一项，但它是 mods\\ 的子集，total 里不能再算一遍（sub 标记）
  items.push({ label: '　└ BlockHistory 记录库（只涨不缩，已含在上一行里）', sub: true,
    bytes: Math.max(0, dirSize(path.join(SERVER_DIR, 'mods', 'blockhistory'), false)), dir: path.relative(ROOT, path.join(SERVER_DIR, 'mods', 'blockhistory')) });
  // 减掉的必须是**真那些世界目录**：以前写死 'world'，别人 level-name 叫别的（或多世界、世界放在上一级）时减不掉，
  // 就等于把整个世界又算进"服务端程序文件"一遍 —— 数字看着正常，其实翻倍。
  // 现在直接把世界子树跳过，不再"整棵加完再减"。这一项实测 77ms（libraries 那几千个小文件），
  // 与预热清单里已有的 size 项同量级，保留同步实现；最贵的世界树已经改成分片异步。
  const skip = new Set(worldPaths.map(w => path.resolve(w)));
  await add('服务端程序文件（libraries / 启动器 / 配置）', SERVER_DIR, p => dirSizeSkip(p, skip));
  // 客户端整合包：按配置/探测到的目录列。以前写死 ROOT 下那个中文目录名，换个人的装法就永远显示 0 字节。
  if (CLIENT_PACK_MODS.length) {
    for (const md of CLIENT_PACK_MODS) await add('客户端整合包 · ' + path.basename(path.dirname(md)), path.dirname(md), p => dirSize(p, false));
  } else items.push({ label: '客户端整合包', bytes: 0, dir: '（clientPackDirs 没配，根目录下也没找到带 jar 的 mods/）' });
  let mrp = '', mrpSize = 0;
  try {
    for (const f of fs.readdirSync(ROOT)) {
      if (!/\.mrpack$/i.test(f)) continue;
      try { const st = fs.lstatSync(path.join(ROOT, f)); if (st.isFile()) { mrp = f; mrpSize = st.size; break; } } catch (e) {}
    }
  } catch (e) {}
  items.push({ label: '整合包 mrpack', bytes: mrpSize, dir: mrp || '（根目录下没有 .mrpack）' });
  await add('自带 JRE', path.join(ROOT, 'tools'), p => dirSize(p, false));
  const total = items.reduce((t, x) => t + (x.sub ? 0 : Math.max(0, x.bytes)), 0);
  const ds = diskSpaceInfo(DISK_ROOT);
  return { items: items.sort((a, b) => b.bytes - a.bytes).map(x => ({ ...x, MB: kb(x.bytes) / 1024 })), total,
    dFreeGB: ds.dFreeGB, dTotalGB: ds.dTotalGB, at: Date.now() };
}
// ---- 备份可用性校验：用 tar -tzf 看里面到底有没有关键文件 ----
async function verifyBackup(file) {
  const p = path.join(BACKUP_DIR, file);
  if (!fs.existsSync(p)) return { error: '文件不存在' };
  const st = fs.statSync(p);
  let list = '';
  try {
    const t = await execFileP(fs.existsSync(TAR_EXE) ? TAR_EXE : 'tar', ['-tzf', p], { encoding: 'utf8', maxBuffer: 4e7, timeout: 120000 });
    if (t.err) throw t.err;
    list = t.out;
  } catch (e) { return { error: 'tar 读不出来，这份备份大概率已经坏了：' + e.message, sizeMB: +(st.size / 1048576).toFixed(1) }; }
  const names = list.split(/\r?\n/).filter(Boolean);
  // 精确匹配文件名，不用 includes：`level.dat.bak` / `session.lock.recovery` 不能冒充正文。
  const has = s => names.some(n => n === s || n.endsWith('/' + s));
  // 两代布局都认：老式是 <世界>/playerdata/<uuid>.dat，26.x 是 <世界>/players/data/<uuid>.dat。
  // 只认一套的话，别人用 1.20/1.21 打的包会被判成「一个玩家都没有」，而包其实是完整的。
  const datCount = names.filter(n => /(?:players\/data|playerdata)\/[0-9a-fA-F-]{36}\.dat$/.test(n)).length;
  const regionCount = names.filter(n => /\.mca$/.test(n)).length;
  const problems = [], warnings = [];
  if (!has('level.dat')) problems.push('缺 level.dat：这份备份不能用来恢复世界');
  // 全新/还没人进过的服本来就没有玩家 .dat：当成硬问题会把一份完全健康的备份判成“别当唯一保险”。
  // 只有明确缺玩家目录才提醒（放在 warnings 里，不改变 ok）。
  if (datCount === 0) warnings.push('两种玩家目录（players/data 与 playerdata）里都没有 .dat：如果这服还没人进过是正常的；如果曾经有人玩过，背包/位置/经验可能没备份进去');
  if (regionCount === 0) problems.push('一个区块文件都没有：地形是空的');
  if (names.some(n => n === 'session.lock' || n.endsWith('/session.lock'))) problems.push('打包时包含了 session.lock（说明打包瞬间服务器在跑，内容可能不一致）');
  if (names.some(n => n.includes('/.git/'))) problems.push('包含了 world/.git（FastBack 快照历史），体积会大很多');
  // 备份按"父目录分组 -C"打的，归档条目只有裸世界名；多父目录的世界全解到一处会放错位置。
  // 自己写的清单里存了每个世界的原路径，这里据此给逐条解包命令，别让恢复提示误导成"解到 server 就行"。
  const man = json(p + '.json', null);
  const groups = new Map();
  if (man && Array.isArray(man.worlds)) {
    for (const w of man.worlds) {
      if (!w || !w.path) continue;
      const par = path.dirname(String(w.path)), base = path.basename(String(w.path));
      const k = path.resolve(par);
      if (!groups.has(k)) groups.set(k, { parent: par, names: [] });
      const g = groups.get(k); if (!g.names.includes(base)) g.names.push(base);
    }
  }
  const restoreSteps = [];
  let layoutWarn = '';
  if (groups.size) {
    if (groups.size === 1 && path.resolve([...groups.values()][0].parent) === path.resolve(SERVER_DIR)) {
      const g = [...groups.values()][0];
      restoreSteps.push('tar -xzf "' + file + '" -C "' + g.parent + '" ' + g.names.map(n => '"' + n + '"').join(' '));
    } else {
      layoutWarn = '这份包的世界来自多个父目录（或不在当前 server 目录），不能整包解到 server：按下面每条解回原来的父目录。';
      for (const g of groups.values())
        restoreSteps.push('tar -xzf "' + file + '" -C "' + g.parent + '" ' + g.names.map(n => '"' + n + '"').join(' '));
    }
  }
  return {
    file, sizeMB: +(st.size / 1048576).toFixed(1), mtime: st.mtimeMs, entries: names.length,
    datCount, regionCount, levelDat: has('level.dat'),
    advancements: names.filter(n => /(?:players\/advancements|advancements)\/[0-9a-fA-F-]{36}\.json$/.test(n)).length,
    // 世界目录名是 level-name 决定的（不叫 world 的人多了），所以只能按"某一级 datapacks/"匹配；
    // stats 同样两代布局都要认，否则老式包里的进度统计永远显示 0。
    stats: names.filter(n => /(?:players\/stats|stats)\/[0-9a-fA-F-]{36}\.json$/.test(n)).length,
    datapacks: names.filter(n => /(^|\/)datapacks\//.test(n)).length,
    problems, warnings, ok: problems.length === 0, layoutWarn, restoreSteps,
    restoreHint: restoreSteps.length
      ? '关服 → 先把现有世界目录改名留底 → 按下面 restoreSteps 解到各自的原父目录 → 进控制台执行 backup init 重建快照历史'
      : '关服 → 把现有世界目录改名留底 → 在服务端目录执行 tar -xzf "<备份目录>/' + file + '" -C "." → 会解出 world/（多世界包会解出多个同级世界目录，按 level-name 放回）→ 进控制台执行 backup init 重建快照历史'
  };
}
// 本面板这次运行内生成过的假人名，只有这些允许再点「移除」
const dollNames = new Set();
// 假人生成失败时，服务端日志里几乎一定有一句真原因 —— 面板以前只给三条通用猜测，
// 等于让人自己去翻日志。这里把已知形状的原因抓出来，原话带上，并给对应的做法。
const DOLL_CAUSES = [
  { re: /Couldn't find profile with name:\s*(\S+)/i,
    why: n => 'Mojang 查不到这个用户名（SiliconeDolls 生成假人前必须先向 Mojang 拉到 TA 的档案，离线服也一样要拉）。',
    fix: '换一个真实存在过的用户名再点；面板给的推荐名不保证在 Mojang 上存在。' },
  { re: /(Failed to read from https:\/\/sessionserver\.mojang\.com[^\n]{0,160}due to [A-Za-z ]*timed out)/i,
    why: () => '名字在 Mojang 上查到了，但**拉签名档案那一步超时**（sessionserver.mojang.com 读超时）。这一步不通，假人就不会上线，而且指令是静默失败的。',
    fix: '挂上能连 Mojang 的代理/加速器再点一次（NeoLink 配置里那个 socks 是干这个的）；或者过一两分钟重试 —— 这是网络抖动，不是面板或模组坏了。' },
  { re: /(com\.mojang\.authlib\.exceptions\.\w+Exception:[^\n]{0,160})/i,
    why: () => 'authlib 向 Mojang 取档案时抛了异常，假人没生成。',
    fix: '按上面那句原文处理：连不上就重试/走代理，查无此人就换名字。' },
  { re: /(SocketTimeoutException|UnknownHostException|Connection refused)[^\n]{0,120}/i,
    why: () => '连 Mojang 的网络层就不通（超时/DNS/被拒）。',
    fix: '先确认本机能不能出网到 mojang.com；面板概览页右下角可以查日志原文。' }
];
function dollSpawnCause(logText, name) {
  const safe = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mine = new RegExp('Couldn\'t find profile with name:\\s*' + safe + '\\b', 'i');
  for (const c of DOLL_CAUSES) {
    const m = (c.re === DOLL_CAUSES[0].re ? mine : c.re).exec(logText);
    if (m) return { why: c.why(name), fix: c.fix, line: String(m[1] || m[0]).trim().slice(0, 200) };
  }
  return null;
}
// 光看 `list` 不够：假人**死掉**（实测淹死）之后名单里会挂着它 —— 实体已经没了但名字还在，
// 于是"缺席就复活"的巡检以为它还在，永远不动。所以名单里的名字要用实体探针确认一次。
async function botPresence() {
  const listed = (await onlineNames()).map(s => s.toLowerCase());
  const alive = [];
  for (const nm of listed) {
    if (!/^[A-Za-z0-9_.-]{2,16}$/.test(nm)) continue;
    let out = '';
    try { out = String(await rcon.cmd('data get entity ' + nm + ' Pos') || ''); } catch (e) { continue; }
    if (/has the following entity data/.test(out)) alive.push(nm);
  }
  return { listed, alive: new Set(alive) };
}
// ---- 假人残留 ----
// 实测：`player X kill` 能把实体和名单清干净（0.8 秒内实体就没了），但盘上一定留货：
// players/data/<uuid>.dat(+.dat_old)、advancements/<uuid>.json、stats/<uuid>.json，外加 usernamecache 里的条目。
// 红石玩家反复建/删假人会攒一堆孤儿档案，所以面板自己记下"我亲眼见过这个 UUID 是假人"，只删这些。
const DOLL_UUID_F = path.join(__dirname, 'doll-uuids.json');
function uuidFromInts(s) {
  const m = String(s).match(/-?\d+/g);
  if (!m || m.length < 4) return '';
  const p = m.slice(0, 4).map(n => (Number(n) >>> 0).toString(16).padStart(8, '0'));
  return p[0] + '-' + p[1].slice(0, 4) + '-' + p[1].slice(4) + '-' + p[2].slice(0, 4) + '-' + p[2].slice(4) + p[3];
}
function dollUuidReg() {
  // 名字当键：返回无原型表，查不存在的 __proto__ / constructor 时不会返回原型上的东西，写这类名字键也不会被 setter 吞掉。
  const j = json(DOLL_UUID_F, {});
  const out = Object.create(null);
  if (j && typeof j === 'object' && !Array.isArray(j)) for (const k of Object.keys(j)) out[k] = j[k];
  return out;
}
async function captureDollUuid(name) {
  if (!/^[A-Za-z0-9_.-]{2,16}$/.test(String(name || ''))) return '';
  let u = '';
  try { u = uuidFromInts(await rcon.cmd('data get entity ' + name + ' UUID')); } catch (e) { return ''; }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u)) return '';
  const reg = dollUuidReg();
  if (reg[String(name).toLowerCase()] !== u) {
    reg[String(name).toLowerCase()] = u;
    try { writeJsonSafe(DOLL_UUID_F, reg); } catch (e) {}
  }
  return u;
}
// 两代布局 × 各扩展名**全枚举**。只列一套的后果不是"少显示一行"，
// 而是清理/忘掉之后盘上还留着半个档案，下次同名上线拿回一份旧数据（.dat_old 就漏过一次）。
const PLAYER_FILE_SPEC = [[PDATA_SUB, ['dat', 'dat_old']], [PADV_SUB, ['json']], [PSTATS_SUB, ['json']]];

// 第 13 个十六进制位是 UUID 版本号：3 = 离线模式真玩家的算法产物，这种一律不许当假人删
function uuidVersion(u) { const x = String(u || ''); return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x) ? x[14] : ''; }
function dollLeftovers(u) {
  if (!/^[0-9a-f-]{36}$/.test(String(u || ''))) return [];
  const out = [];
  // 跨所有世界找：只看主世界的话，副本世界里那半个档案会悄悄留着，下次同名上线拿回一份旧数据
  for (const wd of allWorldDirs()) {
    const tag = worldLabel(wd);
    for (const [subs, exts] of PLAYER_FILE_SPEC) for (const sub of subs) for (const ext of exts) {
      const rel = sub + path.sep + u + '.' + ext;
      const abs = path.join(wd, rel);
      try { if (fs.existsSync(abs)) out.push({ rel: (tag + '/' + rel).split(path.sep).join('\\'), abs, bytes: fs.statSync(abs).size }); } catch (e) {}
    }
  }
  return out;
}
// 从两个缓存里反查"这个名字的 UUID 不是离线算法能算出来的" —— 那它就不可能是离线模式进服的真人，
// 只能是模组另发 UUID 的假人（真人不管是破解还是正版，在这台服上拿到的都是 v3）。
// 有了这条，以前测试攒下来的一堆假人（档案早没了、面板也没记过）才还有办法认出来并清掉。
// **只对离线服成立**：正版服上每个真人都是 v4，照这条会把所有正版玩家当假人（purgeAll 会真删档）。
// server.properties 的布尔值跟原版一致，不区分大小写；键不存在时才用默认值（online-mode 缺省为 true）。
function propBool(p, key, def) {
  const raw = p ? p[key] : undefined;
  const s = raw === undefined || raw === null ? (def ? 'true' : 'false') : String(raw);
  return s.trim().toLowerCase() === 'true';
}
function serverOfflineMode() {
  // server.properties 没写 online-mode 时服务端默认 true；只有显式 false 才是离线服。
  return !propBool(readProps(), 'online-mode', true);
}
function cacheDollMap() {
  const out = Object.create(null);   // 名字来自 usercache/usernamecache，可能是 __proto__，普通对象会让赋值静默丢失并让查表拿到 Object.prototype
  if (!serverOfflineMode()) return out;
  const add = (name, uuid) => {
    const n = String(name || '').trim(), u = String(uuid || '').toLowerCase();
    if (!n || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u)) return;
    if (u[14] === '3') return;                             // v3 = 离线真人，跳过
    if (offlineUUID(n).toLowerCase() === u) return;        // 双保险
    out[n.toLowerCase()] = u;
  };
  try { for (const e of JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'usercache.json'), 'utf8').replace(/^\uFEFF/, ''))) add(e.name, e.uuid); } catch (e) {}
  try { const j = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'usernamecache.json'), 'utf8').replace(/^\uFEFF/, ''));
    for (const [u, v] of Object.entries(j)) add(typeof v === 'string' ? v : (v && v.name), u); } catch (e) {}
  return out;
}
function uuidFromCache(name) { return cacheDollMap()[String(name || '').toLowerCase()] || ''; }
// 不分在线/离线模式地从两张缓存里找这个名字的真实 UUID。只给"别拿真人名造假人"的预检用，
// 绝不能拿来判定孤儿假人（正版服上每个真人都是 v4）。
function uuidFromAnyCache(name) {
  const lk = String(name || '').trim().toLowerCase();
  if (!lk) return '';
  try {
    for (const e of JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'usercache.json'), 'utf8').replace(/^\uFEFF/, ''))) {
      if (String(e.name || '').toLowerCase() === lk && /^[0-9a-f-]{36}$/i.test(String(e.uuid || ''))) return String(e.uuid).toLowerCase();
    }
  } catch (e) {}
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SERVER_DIR, 'usernamecache.json'), 'utf8').replace(/^\uFEFF/, ''));
    for (const [u, v] of Object.entries(j)) {
      if (String(typeof v === 'string' ? v : (v && v.name) || '').toLowerCase() === lk && /^[0-9a-f-]{36}$/i.test(u)) return u.toLowerCase();
    }
  } catch (e) {}
  return '';
}
// 彻底删除一个假人 = 踢实体 → save-all 逼落盘 → 删盘上残留 → 摘缓存 → 删站桩档案。
// 只碰"能证明它是假人"的 UUID（面板见过它上线，或缓存里它的 UUID 不是 v3）；v3 = 离线真人，一律拒绝。
async function purgeOne(nm, opt) {
  const o = opt || {};
  const n = String(nm || '').trim();
  const ke = botKeyErr(n); if (ke) return { error: ke + '，不敢拿去拼指令' };
  const lk = n.toLowerCase();
  const opsF = path.join(SERVER_DIR, 'ops.json');
  const opsArr = json(opsF, []);
  if (jsonIsBad(opsF)) return { error: 'ops.json 读不出来（文件在但解析失败），分不清谁是管理员 —— 这次不敢清任何人。先修好 ops.json 再来。' };
  if (opsArr.some(x => String(x.name).toLowerCase() === lk))
    return { error: n + ' 是管理员号，禁止按假人清理（管理员的名字本来也不许拿来造假人）' };
  const reg = dollUuidReg(), regU = String(reg[lk] || '').toLowerCase();
  const hasProfile = !!botProfilesRaw()[n] || !!botProfilesRaw()[n.toLowerCase()] || !!botProfilesRaw()[n.toUpperCase()];
  // 正版服：v4 是真人常态，绝不能凭缓存/文件名猜。只有面板亲眼记过 UUID、有站桩档案、
  // 或本次会话亲手生成过的名字才允许清（仍然过管理员/v3/文件枚举）。
  if (!serverOfflineMode() && !regU && !hasProfile && !dollNames.has(lk))
    return { error: '在线模式（online-mode=true）下无法证明 ' + n + ' 是假人 —— v4 UUID 是正版真人常态。'
      + '只有面板亲自生成/记过 UUID 的假人或 world\\bot.rg.json 里有站桩档案的名字才能清理。' };
  let u = regU || uuidFromCache(n) || '';
  if (o.uuidHint && /^[0-9a-f-]{36}$/.test(o.uuidHint) && uuidVersion(o.uuidHint) !== '3') {
    // 在线模式只接受与面板登记一致的 hint：否则调用方可以拿任意真人的 UUID 让面板删档。
    if (serverOfflineMode() || !regU || String(o.uuidHint).toLowerCase() === regU) u = String(o.uuidHint).toLowerCase();
  }
  let alive = false;
  try { alive = /has the following entity data/.test(String(await rcon.cmd('data get entity ' + n + ' Pos') || '')); } catch (e) {}
  if (alive) u = (await captureDollUuid(n)) || u;
  if (u && uuidVersion(u) === '3') return { error: '这个 UUID 是 v3（离线模式真玩家的名字算出来的），不是假人，拒绝删除：' + u };
  if (!u && !hasProfile) return { error: '面板没见过 ' + n + ' 的 UUID，它也没有站桩档案 —— 不敢凭名字猜文件，先让它上线一次再说' };
  let files = dollLeftovers(u);
  if (!o.confirm) return { dryRun: true, name: n, uuid: u, online: alive, profile: hasProfile,
    files: files.map(x => ({ rel: x.rel, bytes: x.bytes })), bytes: files.reduce((t, x) => t + x.bytes, 0),
    note: '确认后才会动手：踢实体 → save-all 逼落盘 → 删这些文件 + 从 usercache / usernamecache 摘名字（这两个缓存服务端存盘时会整份写回，名字可能复活，要根治只能关服后再删）' };
  const did = [];
  try { await rcon.cmd('player ' + n + ' kill'); did.push(alive ? '已踢掉实体' : '补了一刀 kill（清名单里可能挂着的幽灵）'); } catch (e) { did.push('踢实体失败：' + e.message); }
  if (hasProfile) { try { await rcon.cmd('bot remove ' + n); did.push('已删站桩档案'); } catch (e) { did.push('删档案失败：' + e.message); } }
  const a = botAutoSet(); delete a[n]; delete a[n.toLowerCase()]; saveBotAuto(a);
  const gm = botGroupsRaw(); let hadGroup = false;
  for (const k of [n, n.toLowerCase()]) if (hasOwn(gm, k)) { delete gm[k]; hadGroup = true; }
  if (hadGroup) saveBotGroups(gm);
  delete deployFail[n]; delete deployHist[n]; delete deployHold[n];
  // 关键顺序：kill 之后服务端会把这个玩家**再写盘一次**（实测那三个文件就是这么在原地处复活的）。
  // 所以先 kill、再 save-all 把落盘逼出来、等一会儿，然后才删；没删干净之前绝不忘掉 UUID ——
  // 忘了就再也认不出这批孤儿文件了。
  if (alive) { await new Promise(r => setTimeout(r, 1200)); try { await rcon.cmd('save-all'); } catch (e) {} await new Promise(r => setTimeout(r, 2600)); }
  files = dollLeftovers(u);
  let bytes = 0;
  for (const x of files) { try { fs.unlinkSync(x.abs); bytes += x.bytes; } catch (e) { did.push('删不掉 ' + x.rel + '：' + e.code); } }
  if (files.length) did.push('删掉 ' + files.length + ' 个残留文件（' + Math.round(bytes / 1024) + ' KB）');
  await new Promise(r => setTimeout(r, 1600));
  const back = dollLeftovers(u);
  if (back.length) did.push('又出现 ' + back.length + ' 个（服务端还在落盘），已保留 UUID 记录，稍后再点一次就清干净');
  else if (u) {
    const r2 = dollUuidReg(); delete r2[lk];
    try { writeJsonSafe(DOLL_UUID_F, r2); } catch (e) {}
    const g = dropCacheEntries([u]); if (g.length) did.push('缓存：' + g.join('，'));
  }
  audit('panel', '[假人布防] 彻底删除 ' + n + '：' + did.join('；').slice(0, 200));
  memoClear('bots');
  return { name: n, uuid: u, files: files.map(x => ({ rel: x.rel, bytes: x.bytes })), done: did };
}
// 实际躺在盘上的孤儿（名字都查不到、但 UUID 不是 v3 的人档）也一并列出来，别让它悄悄占着
function unmappedDollFiles() {
  // 正版服上 v4 是每个真人的正常 UUID，不能按"没在缓存里"猜成孤儿；只能清面板亲自记过 UUID 的。
  if (!serverOfflineMode()) return [];
  const out = [];
  const known = new Set(Object.values(cacheDollMap()));
  for (const v of Object.values(dollUuidReg())) known.add(String(v).toLowerCase());
  // 跨所有世界扫孤儿档案（多世界服上副本世界里也有一份 players/data）
  for (const wd of allWorldDirs()) {
    for (const sub of PDATA_SUB) {
      let list = [];
      try { list = fs.readdirSync(path.join(wd, sub)).filter(f => /\.dat(_old)?$/.test(f)); } catch (e) { continue; }
      for (const f of list) {
        const u = f.replace(/\.dat(_old)?$/, '');
        if (u[14] === '3' || known.has(u) || out.includes(u)) continue;
        out.push(u);
      }
    }
  }
  return out;
}
function dropCacheEntries(uuids) {
  const gone = [];
  for (const f of ['usercache.json', 'usernamecache.json']) {
    const abs = path.join(SERVER_DIR, f);
    try {
      const j = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
      if (Array.isArray(j)) {
        const keep = j.filter(x => !uuids.includes(String(x.uuid || '').toLowerCase().replace(/-/g, '')) && !uuids.includes(String(x.uuid || '')));
        if (keep.length !== j.length) { fs.writeFileSync(abs, JSON.stringify(keep)); gone.push(f + ' 删 ' + (j.length - keep.length) + ' 条'); }
      } else if (j && typeof j === 'object') {
        const keys = Object.keys(j).filter(k => uuids.includes(k.toLowerCase()));
        if (keys.length) { for (const k of keys) delete j[k]; fs.writeFileSync(abs, JSON.stringify(j, null, 2)); gone.push(f + ' 删 ' + keys.length + ' 条'); }
      }
    } catch (e) { gone.push(f + ' 没改成（读或写失败）'); }
  }
  return gone;
}
// ---- 实际在听哪些地址（系统命令实测，比看 server.properties 靠谱） ----
// 三套命令输出格式不同，但都满足同一套取数规则：行里含 LISTEN（Windows 是 LISTENING），
// 再把该行所有 addr:port 里命中游戏端口/RCON 端口的那个当本地地址 —— 监听行的对端一律是 *:*/0.0.0.0:0，不会误命中。
function listenCmd() {
  if (process.platform === 'win32') {
    return { cmd: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe'), args: ['-ano', '-p', 'tcp'] };
  }
  if (process.platform === 'darwin') return { cmd: 'lsof', args: ['-nP', '-iTCP', '-sTCP:LISTEN'] };
  return { cmd: 'ss', args: ['-ltn'] };
}
let listenCache = { at: 0, val: {} };
// ---- 代理端 RCON 插件配置读取（Velocircon / Velocity-rcon）----
// Velocity/Bungee 没有内置 RCON，要靠代理插件。以前面板只看 server.properties，代理端永远显示“未配置”，
// 自动配置也接不上。这里统一读插件 YAML 的顶层标量，只支持能自动写配置的两个插件。
const PROXY_RCON_CFG = {
  velocircon: { dir: ['plugins', 'velocircon', 'rcon.yml'], enableKey: 'enable', hostKey: 'host', portKey: 'port', passKey: 'password' },
  'velocity-rcon': { dir: ['plugins', 'velocity-rcon', 'config.yml'], enableKey: 'enabled', hostKey: 'host', portKey: 'port', passKey: 'password' }
};
function yamlTopScalars(txt) {
  const out = {};
  for (const line of String(txt || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || /^\s*#/.test(line)) continue;
    const m = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    let raw = m[2].trim();
    let val = '';
    if (raw[0] === '"') {
      let end = -1;
      for (let i = raw.length - 1; i > 0; i--) { if (raw[i] === '"' && raw[i - 1] !== '\\') { end = i; break; } }
      try { val = end > 0 ? JSON.parse(raw.slice(0, end + 1)) : raw.slice(1); } catch (e) { val = raw.slice(1, end > 0 ? end : undefined); }
    } else if (raw[0] === "'") {
      let end = -1;
      for (let i = raw.length - 1; i > 0; i--) { if (raw[i] === "'" && raw[i - 1] !== "'") { end = i; break; } }
      val = (end > 0 ? raw.slice(1, end) : raw.slice(1)).replace(/''/g, "'");
    } else {
      const i = raw.search(/\s#/);
      if (i >= 0) raw = raw.slice(0, i).trim();
      val = raw;
    }
    out[m[1]] = val;
  }
  return out;
}
function yamlScalarStr(s) { return JSON.stringify(String(s == null ? '' : s)); }
function proxyRconPluginFiles() {
  const out = [];
  try {
    for (const f of fs.readdirSync(path.join(SERVER_DIR, 'plugins'))) {
      if (!/\.jar$/i.test(f)) continue;
      if (/velocircon/i.test(f)) out.push({ plugin: 'velocircon', file: f });
      else if (/velocity-rcon/i.test(f)) out.push({ plugin: 'velocity-rcon', file: f });
      else if (/(bungee.*rcon|rcon.*bungee)/i.test(f)) out.push({ plugin: 'bungee', file: f });
    }
  } catch (e) {}
  return out;
}
function proxyRconState() {
  if (!KIND || !KIND.proxy) return null;
  const files = proxyRconPluginFiles();
  const chosen = files.find(f => f.plugin === 'velocircon') || files.find(f => f.plugin === 'velocity-rcon') || null;
  const st = { plugin: chosen ? chosen.plugin : '', file: chosen ? chosen.file : '', files: files.map(f => f.file),
    exists: false, configured: false, enabled: false, port: 25575, pass: '', passwordSet: false, host: '', cfgPath: '' };
  if (!chosen) return st;
  const spec = PROXY_RCON_CFG[chosen.plugin];
  const abs = path.join(SERVER_DIR, ...spec.dir);
  st.cfgPath = abs;
  let txt = '';
  try { txt = fs.readFileSync(abs, 'utf8'); st.exists = true; } catch (e) {}
  if (!st.exists) return st;
  const kv = yamlTopScalars(txt);
  const en = String(kv[spec.enableKey] || '').trim().toLowerCase() === 'true';
  const port = +(kv[spec.portKey] || 25575);
  const pass = String(kv[spec.passKey] || '');
  st.enabled = en;
  st.port = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
  st.pass = pass;
  st.passwordSet = !!pass.trim();
  st.host = String(kv[spec.hostKey] || '');
  st.configured = st.enabled && st.passwordSet && !!st.port
    && !/^(change[_ -]?me|password|rcon|123456|admin)$/i.test(pass.trim());
  return st;
}
// "这个面板自己的服务端开了 RCON 吗"——判据是**自己的 server.properties**（enable-rcon=true 且密码非空），
// 不能只看"本机这个端口有没有人听"：干净安装/第二块面板指向空目录时，25575 可能被**同一台机器上**
// 另一个真服占着 —— 端口在听、密码却是空的，发起 RCON 必然 reject，仪表盘就炸 500
// （3.19.4 干净安装复检在 Windows 上当场炸出 7 条红，Linux 因网络命名空间独立反而不炸 —— 平台差其实是串台差）。
function rconConfigProblem() {
  if (KIND && KIND.proxy) {
    const ps = proxyRconState();
    if (!ps || !ps.files.length)
      return '代理端没有内置 RCON：需要先装 RCON 插件（Velocircon / Velocity-rcon），装完重启代理';
    if (!ps.plugin)
      return '已装的 RCON 插件不在自动支持列表（仅自动识别 Velocircon / Velocity-rcon）：请按插件文档配置后重启代理';
    if (!ps.exists)
      return '找到 ' + ps.plugin + ' 插件但还没生成配置：启动一次代理或到「服务器配置」页点「一键自动配置 RCON」';
    if (!ps.enabled)
      return '代理端 RCON 插件还没启用：' + path.basename(ps.cfgPath) + ' 里把 ' + PROXY_RCON_CFG[ps.plugin].enableKey + ' 设为 true，改完重启代理';
    if (!ps.passwordSet)
      return '代理端 RCON 插件密码为空：请在 ' + path.basename(ps.cfgPath) + ' 设置非空 password 并重启代理';
    if (!ps.port)
      return '代理端 RCON 插件端口不合法：请在 ' + path.basename(ps.cfgPath) + ' 设置为 1–65535 的整数';
    if (/^(change[_ -]?me|password|rcon|123456|admin)$/i.test(ps.pass.trim()))
      return '代理端 RCON 插件还在用默认密码：请改成随机密码并重启代理';
    return '';
  }
  const p = readProps();
  if (String(p['enable-rcon']).trim() !== 'true')
    return '这个面板指向的服务端没开 RCON：server.properties 里要 enable-rcon=true 且 rcon.password 非空，改完重启服务端';
  if (!String(p['rcon.password'] || '').trim())
    return 'server.properties 里 rcon.password 是空的：填一个非空密码并重启服务端，面板才能发指令';
  const port = +(p['rcon.port'] || 25575);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return 'server.properties 里的 rcon.port 不合法（现在是「' + String(p['rcon.port']).slice(0, 20) + '」）：要 1–65535 的整数，改完重启服务端';
  return '';
}
function rconConfigured() {
  return !rconConfigProblem();
}
function listenAddrs() {
  if (Date.now() - listenCache.at < 25000) return listenCache.val;   // 要 50ms，由后台预热兜着
  const val = { game: null, rcon: null };
  try {
    const lc = listenCmd();
    const out = cp.execFileSync(lc.cmd, lc.args, { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] });
    const p = readProps();
    const ps = KIND && KIND.proxy ? proxyRconState() : null;
    const gamePort = KIND && KIND.proxy ? '' : (p['server-port'] || 25565);
    const rconPort = ps ? (ps.port || p['rcon.port'] || 25575) : (p['rcon.port'] || 25575);
    const want = { game: gamePort ? ':' + gamePort : null, rcon: ':' + rconPort };
    for (const line of String(out).split(/\r?\n/)) {
      if (!/LISTEN/i.test(line)) continue;
      for (const m of line.match(/(\S+):(\d+)/g) || []) {
        const port = m.slice(m.lastIndexOf(':'));
        const kind = want.game && port === want.game ? 'game' : port === want.rcon ? 'rcon' : null;
        if (!kind) continue;
        // IPv6 的 `[::]:25575`：含义和 0.0.0.0 一样是所有网卡，`[::1]` 才等价于本机回环。
        // 不归一的话安全体检会拿到 "[::" 这种谁都认不出的地址，既不报高危也不报安全。
        let addr = m.slice(0, m.lastIndexOf(':')).replace(/[\[\]]/g, '').replace(/%\d+$/, '');
        if (addr === '::' || addr === '0.0.0.0' || addr === '*') addr = '0.0.0.0';
        else if (addr === '::1') addr = '127.0.0.1';
        // 0.0.0.0（所有网卡）是最坏情况，一旦记上就不覆盖
        if (addr === '0.0.0.0') val[kind] = '0.0.0.0';
        else if (val[kind] !== '0.0.0.0') val[kind] = addr;
      }
    }
  } catch (e) { /* 命令拿不到就维持上次结果（比如系统里没有 ss/netstat） */ }
  listenCache = { at: Date.now(), val };
  return val;
}
// ---- 已注册密码的人数（异步采样，安全体检里同步读缓存） ----
let regCache = { at: 0, count: null, names: null };
async function refreshRegistered() {
  // 26.3 的 `scoreboard players list <objective>` 是坏的 —— 有条目也一律回 "has no scores to show"，
  // 所以逐个名字用 scoreboard players get 判定（实时、权威），全量清单再从落盘的 scoreboard.dat 里补。
  const list = json(path.join(SERVER_DIR, 'ops.json'), []).map(o => String(o.name || '')).filter(n => NAME_RE.test(n));
  const names = [];
  try {
    const outs = await rcon.run(list.map(n => 'scoreboard players get ' + n + ' login_password'));
    outs.forEach((out, i) => {
      if (/has (-?\d+) \[login_password\]/.test(String(out))) names.push(list[i].toLowerCase());
    });
  } catch (e) { return; }
  regCache = { at: Date.now(), count: names.length, names };
}
// 缓存过期也要把上一次的结果交出去，绝不能返回 count:null 让调用方"跳过这一项"。
// 以前超过 5 分钟就返回 null，而 refreshRegistered 只在有人开着面板时才跑 ——
// 于是页面放一晚，第二天打开时"管理员号没设密码"这条高危警告会凭空消失（最该说话的一项静默）。
function scoreboardRegisteredNames() { return regCache; }
// 存档里所有 login_password 持有者（落盘有几分钟延迟，只用于展示清单）
function storedPasswordHolders() {
  // 计分板是每个世界各存一份的（world/data/minecraft/scoreboard.dat），多世界服上只读主世界会漏人
  const out = [];
  for (const wd of allWorldDirs()) {
    try {
      const f = path.join(wd, 'data', 'minecraft', 'scoreboard.dat');
      if (!fs.existsSync(f)) continue;
      const D = readNBT(f).root.data || {};
      for (const s of (D.PlayerScores || []).filter(x => x.Objective === 'login_password')) {
        const nm = String(s.Name || '');
        if (!out.some(o => o.name.toLowerCase() === nm.toLowerCase())) out.push({ name: nm, score: s.Score, world: worldLabel(wd) });
      }
    } catch (e) { /* 某个世界读不动不影响其余 */ }
  }
  return out;
}

const NAME_RE = /^[A-Za-z0-9_]{2,16}$/;
// 选择器方括号里的内容以前是 [^\]]{0,60}，把换行也放进来 —— 于是 {"target":"@a[\nstop]"}
// 能带着真换行拼进指令发给 RCON（/api/cmd 专门禁了换行，这两个口漏了）。改成排除全部控制字符。
const SEL_RE = /^(@[a-z](\[[^\]\r\n\u0000\t]{0,60}\])?|[A-Za-z0-9_]{2,16})$/;
const NUM_RE = /^-?\d{1,9}(\.\d{1,2})?$/;
const CTRL_RE = /[\r\n\u0000\t]/;
// give 的物品 id：命名空间可省（缺省补 minecraft:），只允许物品注册名合法字符，长度封顶，杜绝塞进空格/花括号/换行的注入
const GIVE_ID_RE = /^(?:[a-z0-9_.-]{1,64}:)?[a-z0-9_.-]{1,96}$/;
const ENCH_ID_RE = /^[a-z0-9_.:-]{2,80}$/;
// 26.3 实测出来的两条写法：附魔等级是 map 的直值（1.21 那种 {levels:{...}} 包装会被组件解析器拒），
// 等级硬范围 [1:255]（超了报 "Value 9999 outside of range [1:255]"），附魔书要走 stored_enchantments。
// 组件赋值必须写 = ：漏掉它服务端回 "Expected '='"（这条也是实测撞出来的）。
function enchSuffix(itemId, list) {
  const pairs = [];
  const arr = Array.isArray(list) ? list : [];
  for (const e of arr.slice(0, 12)) {
    let id = String((e && e.id) || '').trim().toLowerCase();
    const lvl = parseInt(e && e.lvl, 10);
    if (!id) continue;
    if (!ENCH_ID_RE.test(id)) return { error: '附魔 ID 不合法：' + id.slice(0, 40) };
    if (!Number.isFinite(lvl) || lvl < 1 || lvl > 255)
      return { error: '附魔等级要 1-255：26.3 组件解析器的硬范围就是 [1:255]，写 256 会被直接拒' };
    if (!id.includes(':')) id = 'minecraft:' + id;
    pairs.push("'" + id + "':" + lvl);
  }
  if (!pairs.length) return {};
  const key = /:enchanted_book$/.test(itemId) ? 'minecraft:stored_enchantments' : 'minecraft:enchantments';
  return { comp: '[' + key + '={' + pairs.join(',') + '}]' };
}

function safeName(s) { const n = String(s || '').trim(); return !CTRL_RE.test(n) && NAME_RE.test(n) ? n : null; }
function safeSel(s) { const n = String(s || '').trim(); return !CTRL_RE.test(n) && SEL_RE.test(n) ? n : null; }
// 封禁/踢出理由：以前只认 ASCII + 汉字，带中文标点（「，。！？」）的理由会被静默丢掉，
// 玩家看到的就是一条没写原因的封禁。控制字符仍清掉、长度仍封顶，但不该再按字符集拒绝正常中文。
function banReasonText(s) {
  return String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 40).trim();
}
// 计分板指令的失败回文五花八门：reset 分支以前只认一半（缺 could not / failed to / invalid），
// set/gen/get 各写一套也早晚漂移。统一一处判断，失败就明确报错，别把没生效说成成功。
function scoreCmdFailed(out) {
  return /unknown scoreboard objective|no player was found|that player does not exist|has no score|has not made any progress|unable to find|could not|can't find|failed to|invalid (?:score|objective|player)|none is set/i.test(String(out || ''));
}
// 密码这类值默认只露首尾，中间打码（计分板里的分数就是玩家的登录密码本身）
function maskPw(v) { const s = String(v == null ? '' : v); return s.length <= 2 ? '**' : s[0] + '*'.repeat(Math.min(8, s.length - 2)) + s[s.length - 1]; }
// 回给浏览器的错误消息要脱敏：Node 抛的 e.message 经常夹着绝对路径（例如 "permission denied, open" 后面跟的那个路径），
// 原样回前端等于把磁盘布局 / 用户名目录泄露出去。这里只保留"是什么错"、把路径抿成 <路径>，堆栈不出网。
// 其余 e.message（RCON 命令回文、审计日志）按原信任级别处理，不动。
function safeErr(e) {
  let m = String((e && (e.message || e)) || '服务器内部错误').split('\n')[0];
  m = m.replace(/[A-Za-z]:\\[^\s'"]*/g, '<路径>');                                  // Windows 绝对路径
  m = m.replace(/(^|[\s(])\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g, '$1<路径>');   // Unix 绝对路径（≥2 段）
  m = m.replace(/'[^'\n]*[\\/][^'\n]*'/g, "'<路径>'");                              // 引号里夹着路径分隔符的
  return m.slice(0, 200) || '服务器内部错误';
}
function num(v, what) { const s = String(v).trim(); if (!NUM_RE.test(s)) { const e = new Error(what + ' 不是合法数字'); e.badRequest = true; throw e; } return s; }

// ---- 可编辑的配置项元数据（哪些要重启、类型、中文说明） ----
const KEYMETA = {
  'max-players': ['最大人数', 0], 'motd': ['服务器介绍 MOTD', 0], 'view-distance': ['玩家视距', 0],
  'simulation-distance': ['模拟距离', 0], 'difficulty': ['难度', 0], 'gamemode': ['默认游戏模式', 0],
  'level-name': ['世界文件夹名', 1], 'level-seed': ['世界种子', 1], 'level-type': ['世界类型', 1],
  'generate-structures': ['生成结构', 1], 'spawn-protection': ['出生点保护半径', 0],
  'white-list': ['白名单开关', 1], 'enforce-whitelist': ['强制白名单', 1], 'online-mode': ['正版验证', 1],
  'enforce-secure-profile': ['强制聊天签名', 1], 'function-permission-level': ['数据包指令权限（密码机制要 4）', 1],
  'op-permission-level': ['OP 默认权限级', 1], 'pause-when-empty-seconds': ['没人时暂停世界', 0],
  'enable-query': ['查询协议（占 UDP 25565）', 1], 'query.port': ['查询端口', 1],
  'allow-flight': ['允许飞行', 0], 'player-idle-timeout': ['空闲踢出秒数', 0],
  'max-tick-time': ['单 tick 超时毫秒', 1], 'hide-online-players': ['隐藏在线列表', 0],
  'broadcast-console-to-ops': ['控制台消息发给管理员', 0], 'broadcast-rcon-to-ops': ['RCON 消息发给管理员', 0],
  'server-port': ['游戏端口（改后要重启，穿透也要同步）', 1], 'server-ip': ['绑定 IP', 1],
  'network-compression-threshold': ['网络压缩阈值', 1], 'sync-chunk-writes': ['同步写盘（关=快但掉电有风险）', 1],
  'use-native-transport': ['本地网络传输优化', 1], 'entity-broadcast-range-percentage': ['实体广播范围', 1],
  'enable-status': ['允许服务器列表 ping', 0], 'enable-jmx-monitoring': ['JMX 监控', 1],
  'enable-rcon': ['启用 RCON（面板依赖它，别关）', 1], 'rcon.port': ['RCON 端口', 1],
  'require-resource-pack': ['强制资源包', 0], 'resource-pack': ['资源包地址', 0],
  'force-gamemode': ['进服强制游戏模式', 0], 'hardcore': ['极限模式', 1],
  'log-ips': ['记录玩家 IP（关掉后封 IP 失效）', 1],
  'text-filtering-config': ['聊天过滤配置', 0], 'bug-report-link': ['反馈链接', 0],
  'chat-spam-threshold-seconds': ['聊天刷屏阈值秒', 0], 'command-spam-threshold-seconds': ['指令刷屏阈值秒', 0],
  'max-world-size': ['最大世界边界', 0], 'prevent-proxy-connections': ['禁止代理连接（破解服必须关）', 1],
  'accepts-transfers': ['接受转发', 1], 'rate-limit': ['每秒数据包限速（0=不限速）', 0],
  'initial-enabled-packs': ['初始启用数据包', 1], 'initial-disabled-packs': ['初始禁用数据包', 1],
  'generator-settings': ['世界生成参数', 1], 'region-file-compression': ['区块压缩方式', 1],
  'enable-code-of-conduct': ['显示行为准则', 0], 'rcon.password': ['RCON 密码（面板不让在这里改）', 1],
  'status-heartbeat-interval': ['服务器列表心跳秒', 0], 'text-filtering-version': ['聊天过滤版本', 0],
  'max-chained-neighbor-updates': ['邻区连锁更新上限', 1],
  'resource-pack-id': ['资源包 UUID', 0], 'resource-pack-prompt': ['资源包提示文字', 0], 'resource-pack-sha1': ['资源包 SHA1', 0],
  'management-server-enabled': ['内置 HTTP 管理接口开关（建议关）', 1],
  'management-server-port': ['内置 HTTP 管理端口', 1], 'management-server-host': ['内置 HTTP 监听地址', 1],
  'management-server-secret': ['内置 HTTP 管理密钥', 1],
  'management-server-allowed-origins': ['内置 HTTP 允许的跨域来源', 1],
  'management-server-tls-enabled': ['内置 HTTP 启用 TLS', 1],
  'management-server-tls-keystore': ['内置 HTTP 密钥库', 1], 'management-server-tls-keystore-password': ['内置 HTTP 密钥库密码', 1]
};
function keyType(k, v) {
  if (/^(true|false)$/i.test(String(v == null ? '' : v))) return 'bool';
  if (/^\d+$/.test(v)) return 'num';
  if (k === 'difficulty') return 'sel:peaceful,easy,normal,hard';
  if (k === 'gamemode') return 'sel:survival,creative,adventure,spectator';
  return 'txt';
}

// ---- 服务器配置管理（「服务器配置」页）----
// 把散在 server.properties 里的常用项按玩法/安全/性能/消息分组，前端直接渲染成下拉框/开关/输入框，
// 不用用户手改文件。字段白名单也是写入校验的白名单：新页面只能改这里列出的键。
const SERVER_CFG_GROUPS = [
  { id: 'game', title: '玩法与模式', hint: '难度、游戏模式、人数与出生点规则；保存会写入 server.properties。', items: [
    { key: 'difficulty', label: '游戏难度', type: 'select', default: 'easy', live: 'difficulty',
      options: [['peaceful', '和平'], ['easy', '简单'], ['normal', '普通'], ['hard', '困难']],
      hint: '服务器运行时还会立刻执行 /difficulty，当前世界马上切换；同时写入下次启动配置。' },
    { key: 'gamemode', label: '默认游戏模式', type: 'select', default: 'survival', live: 'defaultgamemode',
      options: [['survival', '生存'], ['creative', '创造'], ['adventure', '冒险'], ['spectator', '旁观']],
      hint: '新玩家/新世界的默认模式；运行中会执行 /defaultgamemode 立即调整默认值。' },
    { key: 'force-gamemode', label: '进服强制使用默认模式', type: 'bool', default: 'false',
      hint: '开启后玩家每次进服都会被切到上面的默认游戏模式。' },
    { key: 'hardcore', label: '极限模式', type: 'bool', default: 'false', danger: true,
      hint: '死亡后会变成旁观者；世界创建后再切换风险较高，请先备份。' },
    { key: 'allow-flight', label: '允许飞行', type: 'bool', default: 'false',
      hint: '关闭时生存/冒险模式飞行会被踢出；创造模式和管理员不受影响。' },
    { key: 'max-players', label: '最大玩家数', type: 'int', default: '20', min: 1, max: 1000, unit: '人' },
    { key: 'motd', label: '服务器列表介绍（MOTD）', type: 'text', default: 'A Minecraft Server', max: 120,
      placeholder: '显示在多人游戏列表里的服务器名' },
    { key: 'player-idle-timeout', label: '空闲自动踢出', type: 'int', default: '0', min: 0, max: 1440, unit: '分钟',
      hint: '玩家多久没操作会被踢出；0 表示不踢出。' },
    { key: 'pause-when-empty-seconds', label: '没人时暂停世界', type: 'int', default: '0', min: 0, max: 86400, unit: '秒',
      hint: '服务器里没有玩家超过这个秒数后暂停世界；0 表示不暂停。' },
    { key: 'spawn-protection', label: '出生点保护半径', type: 'int', default: '16', min: 0, max: 512, unit: '格',
      hint: '非管理员不能破坏这个范围内的方块；0 表示关闭保护。' }
  ] },
  { id: 'access', title: '世界与访问安全', hint: '白名单、正版验证、列表显示与防代理连接；修改后重启服务器生效。', items: [
    { key: 'generate-structures', label: '生成结构', type: 'bool', default: 'true',
      hint: '新世界是否生成村庄、要塞等结构；只影响之后新生成的地形。' },
    { key: 'max-world-size', label: '最大世界边界', type: 'int', default: '29999984', min: 1, max: 29999984, unit: '格' },
    { key: 'white-list', label: '启用白名单', type: 'bool', default: 'false', danger: true,
      hint: '只有名单里的玩家能进服；名单为空时谁都进不来，先到「封禁与名单」添加名字。' },
    { key: 'enforce-whitelist', label: '强制白名单', type: 'bool', default: 'false',
      hint: '开启后移除名单的玩家会被立刻踢出。' },
    { key: 'online-mode', label: '正版验证', type: 'bool', default: 'true', danger: true,
      hint: '开启时只允许正版账号进入；离线服请关闭并确认登录密码机制正常。' },
    { key: 'enforce-secure-profile', label: '强制安全聊天签名', type: 'bool', default: 'true',
      hint: '要求玩家使用带聊天签名的客户端；离线客户端开启后可能无法连接。' },
    { key: 'hide-online-players', label: '隐藏在线玩家列表', type: 'bool', default: 'false',
      hint: '开启后服务器列表不显示在线玩家名字。' },
    { key: 'enable-status', label: '允许服务器列表查询', type: 'bool', default: 'true',
      hint: '关闭后服务器列表会显示为离线；面板的状态检测不受影响。' },
    { key: 'prevent-proxy-connections', label: '禁止代理连接', type: 'bool', default: 'false',
      hint: '使用内网穿透/反向代理时保持关闭，否则玩家会连不上。' },
    { key: 'log-ips', label: '记录玩家 IP', type: 'bool', default: 'true',
      hint: '关闭后无法按 IP 封禁和管理访问记录。' }
  ] },
  { id: 'perf', title: '性能与网络', hint: '视距、实体范围、压缩与写盘策略；调低视距通常能明显减轻卡顿。', items: [
    { key: 'view-distance', label: '玩家视距', type: 'int', default: '10', min: 3, max: 32, unit: '区块',
      hint: '服务器发给客户端的地形范围；越大越吃带宽和 CPU。' },
    { key: 'simulation-distance', label: '模拟距离', type: 'int', default: '10', min: 3, max: 32, unit: '区块',
      hint: '怪物、红石、农作物等实际运算的范围。' },
    { key: 'entity-broadcast-range-percentage', label: '实体广播范围', type: 'int', default: '100', min: 10, max: 1000, unit: '%' },
    { key: 'network-compression-threshold', label: '网络压缩阈值', type: 'int', default: '256', min: -1, max: 65535, unit: '字节',
      hint: '-1 关闭压缩；0 全部压缩；默认 256。' },
    { key: 'max-tick-time', label: '单 tick 超时', type: 'int', default: '60000', min: -1, max: 600000, unit: '毫秒',
      hint: '单次 tick 超过该值会被看门狗判定卡死；-1 关闭看门狗。' },
    { key: 'rate-limit', label: '每玩家数据包限速', type: 'int', default: '0', min: 0, max: 1000000, unit: '包/秒',
      hint: '0 表示不限制。' },
    { key: 'sync-chunk-writes', label: '同步写入区块', type: 'bool', default: 'true',
      hint: '开启更安全（掉电不容易丢区块），关闭可能更流畅。' },
    { key: 'use-native-transport', label: '本地网络传输优化', type: 'bool', default: 'true',
      hint: 'Linux 上可优化网络读写；遇到兼容问题可关闭。' }
  ] },
  { id: 'resource', title: '资源包与消息', hint: '服务器资源包、刷屏阈值与管理员广播。', items: [
    { key: 'require-resource-pack', label: '强制资源包', type: 'bool', default: 'false',
      hint: '未接受资源包的玩家会被踢出。' },
    { key: 'resource-pack', label: '资源包地址', type: 'text', default: '', max: 1000, placeholder: 'https://…（留空表示不启用）' },
    { key: 'resource-pack-prompt', label: '资源包提示文字', type: 'text', default: '', max: 200, placeholder: '可选，用中文告诉玩家为什么需要资源包' },
    { key: 'broadcast-console-to-ops', label: '控制台消息发给管理员', type: 'bool', default: 'true' },
    { key: 'broadcast-rcon-to-ops', label: 'RCON 消息发给管理员', type: 'bool', default: 'true' },
    { key: 'chat-spam-threshold-seconds', label: '聊天刷屏阈值', type: 'int', default: '10', min: 0, max: 3600, unit: '秒' },
    { key: 'command-spam-threshold-seconds', label: '指令刷屏阈值', type: 'int', default: '10', min: 0, max: 3600, unit: '秒' }
  ] }
];
const SERVER_CFG_INDEX = {};
for (const g of SERVER_CFG_GROUPS) for (const it of g.items) SERVER_CFG_INDEX[it.key] = Object.assign({ group: g.id, groupTitle: g.title }, it);

function serverCfgValue(it, raw) {
  if (raw === undefined || raw === null) return it.default !== undefined ? String(it.default) : '';
  const s = String(raw);
  if (it.type === 'bool') {
    const low = s.trim().toLowerCase();
    if (low === 'true' || low === 'false') return low;
    return it.default || 'false';
  }
  return s;
}
function validateServerCfgPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'patch 要是一个对象（{"键":"值"}）' };
  const keys = Object.keys(patch);
  if (!keys.length) return { error: '没有要保存的改动' };
  const out = {};
  for (const k of keys) {
    const it = SERVER_CFG_INDEX[k];
    if (!it) return { error: '不支持在这里修改配置项：' + String(k).slice(0, 40) };
    const raw = patch[k];
    if (raw !== null && typeof raw === 'object') return { error: it.label + ' 的值格式不对' };
    const v = String(raw === undefined || raw === null ? '' : raw).trim();
    if (it.type === 'bool') {
      if (v !== 'true' && v !== 'false') return { error: it.label + ' 只能是开启或关闭' };
      out[k] = v;
    } else if (it.type === 'select') {
      if (!it.options.some(o => o[0] === v)) return { error: it.label + ' 不在允许的选项中' };
      out[k] = v;
    } else if (it.type === 'int') {
      if (!/^-?\d+$/.test(v)) return { error: it.label + ' 要填整数（现在是「' + v.slice(0, 20) + '」）' };
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n < it.min || n > it.max)
        return { error: it.label + ' 要在 ' + it.min + '–' + it.max + ' 之间' };
      out[k] = String(n);
    } else {
      if (/[\r\n\0]/.test(v)) return { error: it.label + ' 不能包含换行或控制字符' };
      if (v.length > (it.max || 200)) return { error: it.label + ' 最多 ' + (it.max || 200) + ' 个字符' };
      out[k] = v;
    }
  }
  return { values: out };
}

// 更新/新建代理端 RCON 插件 YAML：保留已有其它键与注释，只改 enable/host/port/password；
// 已有配置里 host 是 0.0.0.0 / :: 时改回 127.0.0.1（面板只从本机连 RCON，没必要对外网暴露）。
function updateProxyRconYaml(plugin, old, port, pass) {
  const spec = PROXY_RCON_CFG[plugin];
  let lines = String(old || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const top = new Map();
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i] || /^\s/.test(lines[i]) || /^\s*#/.test(lines[i])) continue;
    const m = lines[i].match(/^([A-Za-z0-9_-]+)\s*:/);
    if (m && !top.has(m[1])) top.set(m[1], i);
  }
  const oldKv = yamlTopScalars(old || '');
  const setTop = (k, v) => {
    if (top.has(k)) lines[top.get(k)] = k + ': ' + v;
    else { lines.push(k + ': ' + v); top.set(k, lines.length - 1); }
  };
  setTop(spec.enableKey, 'true');
  const oldHost = String(oldKv[spec.hostKey] || '').trim();
  setTop(spec.hostKey, !oldHost || oldHost === '0.0.0.0' || oldHost === '::' ? '127.0.0.1' : oldHost);
  setTop(spec.portKey, String(port));
  setTop(spec.passKey, yamlScalarStr(pass));
  if (plugin === 'velocircon') {
    if (!top.has('colors')) lines.push('colors: true');
    if (!top.has('console-output')) lines.push('console-output: true');
    if (!top.has('permissions')) lines.push('permissions:', '  luck-perms:', '    enable: false', '    group: ""', '  regex:', '    enable: true', '    regex: ".*"');
  } else {
    if (!top.has('allowed-ips')) lines.push('allowed-ips:', '  - "127.0.0.1"');
    if (!top.has('max-clients')) lines.push('max-clients: 3');
    if (!top.has('response-delay-ms')) lines.push('response-delay-ms: 100');
  }
  return lines.join('\n') + '\n';
}
function writeProxyRconConfig(plugin, port, pass) {
  const spec = PROXY_RCON_CFG[plugin];
  if (!spec) throw new Error('不支持的代理 RCON 插件：' + plugin);
  const abs = path.join(SERVER_DIR, ...spec.dir);
  const exists = fs.existsSync(abs);
  let old = '';
  try { old = fs.readFileSync(abs, 'utf8'); } catch (e) {}
  const txt = updateProxyRconYaml(plugin, old, port, pass);
  if (old === txt) return { ok: true, path: abs, changed: false };
  if (exists) { try { snapshotConfigFile(abs, '自动配置代理 RCON'); } catch (e) {} }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, txt);
  try { lockFile(abs); } catch (e) {}
  return { ok: true, path: abs, changed: true };
}
async function chooseRconPort(preferred) {
  const p = Number(preferred);
  if (Number.isInteger(p) && p >= 1 && p <= 65535 && !(await portOpen(p))) return p;
  for (let q = 25575; q <= 25625; q++) {
    if (await portOpen(q)) continue;
    return q;
  }
  return null;
}

// ============================ 安全体检（带一键修复） ============================
function securityChecks() {
  const p = readProps();
  const out = [];
  const add = (level, title, detail, fix, patch, needRestart, extra) =>
    out.push(Object.assign({ level, title, detail, fix: fix || '', patch: patch || null, needRestart: !!needRestart }, extra || {}));
  const ops = json(path.join(SERVER_DIR, 'ops.json'), []).map(o => o.name);
  const authK = authBackendInfo();
  const reposSn = snapshotRepos();
  const overSn = snapReposOver(reposSn, 6);
  const snTotal = reposSn.reduce((n, r) => n + ((r && r.refs) || []).length, 0);

  if (!propBool(p, 'white-list'))
    add('high', '白名单未开启', '任何知道地址的人都能连上（进服后还有登录密码挡，但少一道闸）。',
      // 不给一键 patch：白名单开了但名单是空的会把包括你在内的所有人关在外面，必须手动先加名字
      '先去「封禁与名单」页把自己加进白名单，再去「设置」页把 white-list 改成 true', null, true);
  if (p['function-permission-level'] !== '4')
    add('high', 'function-permission-level 不是 4',
      authK.kind === 'hyper'
        ? '数据包函数仍按这个等级决定谁能 /function；低于 4 时普通玩家可能直接调用数据包内部函数。'
        : '登录密码靠数据包动态 deop/op；低于 4 时玩家可以自己调用 login:op 提权，密码形同虚设。',
      '设为 4', { 'function-permission-level': '4' }, true);
  if ((p['rcon.password'] || '').length < 12)
    add('high', 'RCON 密码太短（' + (p['rcon.password'] || '').length + ' 位）', 'RCON 能执行包括 op/give/stop 在内的一切指令。',
      '轮换 RCON 密码（专用按钮，见本页顶部）', null, true);
  if (propBool(p, 'prevent-proxy-connections'))
    add('high', 'prevent-proxy-connections 是开的', '它会拒绝经过代理的连接 —— 你用内网穿透，开了这个朋友会连不上。',
      '关闭它', { 'prevent-proxy-connections': 'false' }, true);
  try {
    const ri = realIpStatus();
    if (ri.likelyProxy)
      add('high', '最近日志来源全是回环地址（真实 IP 可能未生效）', '最近日志里的来源地址全是 127.0.0.1（或本机回环），且真实 IP 转发当前未启用：此时 IP 封禁会误伤所有人，访问记录也分不清谁是谁。如果日志是重启前留下的，有玩家重新连接后再看。',
        '去「进程/穿透」页启用真实 IP（Paper 内置 / NeoForge/Fabric 模组装 HAProxyCompat）', '', null, false);
    else if (ri.mode === 'unsupported' && ri.recentIps.length)
      add('mid', '这个服务端类型没有原生真实 IP 支持', '当前是 ' + ri.kindLabel + '：纯原版/Spigot/Bukkit 没有 PROXY protocol。要让穿透后看到真实 IP，需要换 Paper、加代理或使用网络层方案。',
        '去「进程/穿透」页看支持矩阵', '', null, false);
    else if (ri.enabled)
      add('info', '真实 IP 转发已启用', ri.method + '：' + ri.reason, '', null, false);
  } catch (e) {}
  if (propBool(p, 'online-mode', true))
    add('info', '正版验证是开的', '破解版客户端进不来。', '不用改：保持开启最安全；只有明确要开离线服时才需要关掉', null, false);
  else
    add('mid', '正版验证已关闭（破解可进）', '身份完全靠名字，登录密码是唯一防线。', '确认每个 op 名都已注册密码', null, false);
  if (propBool(p, 'enforce-secure-profile'))
    add('mid', 'enforce-secure-profile 为 true', '破解客户端无法向 Mojang 签名聊天，可能连不上或聊天被丢。',
      '关闭它', { 'enforce-secure-profile': 'false' }, true);
  if (ops.length > 1)
    add('mid', '管理员名有 ' + ops.length + ' 个：' + ops.join('、'), '离线模式下每个 op 名都是一个要冒名保护的目标。', '', null, false);
  if (propBool(p, 'enable-query'))
    add('high', 'query 协议开着', '它和语音模组抢同一个 UDP 25565，会让服务端起不来；穿透也只转发一个端口。',
      '关闭 enable-query', { 'enable-query': 'false' }, true);
  if (propBool(p, 'management-server-enabled'))
    add('high', '内置 HTTP 管理接口开着', '26.3 新加的远程管理口，开着等于多一个能被爆破的入口。',
      '关掉它', { 'management-server-enabled': 'false' }, true);
  if (propBool(p, 'white-list') && !json(path.join(SERVER_DIR, 'whitelist.json'), []).length)
    add('high', '白名单开了但名单是空的', '包括你自己在内谁都进不来。先把自己加进「封禁与名单」页再开 white-list。', '', null, false);
  if (propBool(p, 'allow-flight'))
    add('low', 'allow-flight 为 true', '等于放行飞行类作弊。', '关闭飞行', { 'allow-flight': 'false' }, false);
  if (+p['spawn-protection'] === 0)
    add('low', '出生点保护为 0', '任何人都能改出生点附近地形。', '设为 16', { 'spawn-protection': '16' }, false);
  if (+p['max-players'] > 20)
    add('low', '最大人数设成了 ' + p['max-players'], '原版默认是 20 人；调大通常是误配，也会放大被扫描和挤占资源的风险。', '改回 20', { 'max-players': '20' }, false);
  if (overSn.length)
    add('mid', 'FastBack 快照超过每个世界上限 6 份：' + overSn.map(r => (r.label || '世界') + ' ' + r.refs.length + ' 份').join('、'),
      '保留策略按每个世界保留 6 份执行；现在共 ' + snTotal + ' 份，有世界超限，磁盘会一直涨。', '去「备份」页点清理旧快照', null, false);
  const df = diskFreeGB(DISK_ROOT);
  if (df >= 0 && df < 10) add('high', '服务端所在盘只剩 ' + df + ' GB', '世界和备份都写在服务端目录所在的盘（' + DISK_ROOT + '），写满会直接损坏存档。', '清理备份目录或换盘', null, false);
  // BlockHistory 的 SQLite 是唯一一个"只涨不缩"的文件：mod 自己没有任何清库指令，出厂 removeOlderThanDays=0 就是永不清理。
  // 所以既要报当前体积，也要报配置本身 —— 服务器停机时 mod 有可能把这个 toml 写回默认值，只改一次不保证长期有效。
  {
    const bhMB = cachedWorldSizes().bhMB || 0;
    let days = null;
    try {
      const s = fs.readFileSync(path.join(SERVER_DIR, 'config', 'blockhistory-synced.toml'), 'utf8');
      const mm = s.match(/^\s*removeOlderThanDays\s*=\s*(\d+)/m);
      days = mm ? +mm[1] : null;
    } catch (e) {}
    if (bhMB > 200)
      add('high', 'BlockHistory 记录库已涨到 ' + bhMB + ' MB',
        'server\\mods\\blockhistory\\ 下面这个 SQLite 会跟着玩家拆方块的数量一直涨，mod 自己没有清库指令。'
        + (days === null ? '配置文件里也没找到 removeOlderThanDays。'
          : days === 0 ? '保留天数现在是 0（=永不清理），下次启动也不会裁。'
          : '保留天数现在是 ' + days + ' 天，下次启动它会按这个值裁。'),
        '去「配置文件」页编辑 config/blockhistory-synced.toml', null, false);
    else if (days === 0 || days === null)
      add('mid', 'BlockHistory 的记录永不清理（removeOlderThanDays=' + (days === null ? '缺省' : days) + '）',
        '当前库 ' + bhMB + ' MB 还小，但这个值出厂就是 0（=不删），迟早吃磁盘。改成 30 之类以后它会按保留天数裁。'
        + '实测这个 mod 带 FileWatcher，改完配置文件会立刻热加载（日志里会留一条 "config just got changed on the file system"），不用重启。',
        '去「配置文件」页编辑 config/blockhistory-synced.toml，改成 30', null, false);
  }
  // 面板自检结果也要进体检项：光在页面上摆个按钮等于没人点，回归就还是静悄悄
  if (!SELFTEST_LAST.at)
    add('info', '面板自检还没跑过', '启动 5 秒后自动跑一轮只读冒烟（十几秒），完整自检要在「进程/穿透」页手动点一次（它会真发写入指令）。', '', null, false);
  else if (SELFTEST_LAST.code !== 0)
    add('high', (SELFTEST_LAST.mode === 'smoke' ? '面板开机冒烟发现接口不对：' : '面板接口自检没通过：') + SELFTEST_LAST.summary,
      '面板自己的接口或护栏回归了。' + (SELFTEST_LAST.code === -1 ? '这一轮没跑完，可能是 panel/selftest.js 缺失或 node 找不到。'
        : (SELFTEST_LAST.bad && SELFTEST_LAST.bad.length ? '不对的是这些：' + SELFTEST_LAST.bad.join('；') : '每一行 FAIL 都写清了它要什么。')),
      '去「进程/穿透」页点「跑一轮自检」看输出', null, false);
  else
    add('info', (SELFTEST_LAST.mode === 'full' ? '面板完整自检 ' : '面板开机冒烟（只读） ') + SELFTEST_LAST.summary
      + '（' + new Date(SELFTEST_LAST.at).toLocaleString('zh-CN', { hour12: false }) + '）',
      SELFTEST_LAST.mode === 'smoke'
        ? '开机这一轮只打只读接口，并检查"任何响应里都不许出现 RCON 密码"。带写入的那几百项（真发 /give、真写通知配置、真建任务）没跑 —— 要点「跑一轮自检」才会，因为那些会进你的审计台账、也会动到你的游戏服。'
        : '这一轮是真完整自检：会往游戏服发指令、会覆盖通知配置，所以只在你主动点的时候跑。', '', null, false);
  // ---- 模组 jar 指纹：第三方 jar 是别人编译的字节，这一条把「装的时候对过官方哈希」变成持续检查 ----
  // 全量 SHA1 只在第一次读盘（之后按 size+mtime 命中缓存），所以放得进体检项；暖机时会先算一遍。
  const ints = cachedIntegrity();
  if (ints.counts.drift)
    add('high', ints.counts.drift + ' 个模组 jar 的字节和记录不一致',
      '这些 jar 既不是溯源表里记的官方哈希，也不是上次基线的哈希：要么被人换过，要么下载/复制坏了。'
      + (ints.added.length ? '本轮新增：' + ints.added.join('、') + '。' : '')
      + (ints.removed.length ? '基线里有但现在不见了：' + ints.removed.join('、') + '。' : ''),
      '确认来源后重新下载校验，或在「模组」页点「重设指纹基线」把现状认定为新基线', null, false);
  else if (!ints.total)
    add('mid', '读不到 server\\mods 里的任何 jar', '模组目录路径不对或者被移走，面板的模组页/指纹页都会是空的。', '检查 server.properties 同级目录结构', null, false);
  else
    add('info', '模组 jar 指纹：' + (ints.counts.official || 0) + ' 个与官方一致 · ' + (ints.counts.patched || 0) + ' 个本地改过（已记录） · ' + (ints.counts.untracked || 0) + ' 个只跟基线比',
      '溯源表 panel/mods-provenance.json 记了每个 jar 的 Modrinth 官方 SHA1；本地改过的必须写明改了哪一处才算合法差异（现在只有 super-enchants 的 26.3 注册表补丁）。'
      + (ints.baselineAt ? ' 基线时间 ' + new Date(ints.baselineAt).toLocaleString('zh-CN', { hour12: false }) + '。' : ' 还没重设过基线，所以暂时只能跟官方比。'),
      '', null, false);
  if (ints.disabled.length)
    add('info', 'server\\mods_disabled 里停着 ' + ints.disabled.length + ' 个 jar',
      ints.disabled.map(d => d.file).join('、') + '。这些不加载，换服/重装时容易忘掉它们存在；要恢复就移回 mods\\ 并重启。', '', null, false);
  // ---- 数据包：登录锁定护栏是 login_pack 的配套；切到 Hyper Login 后不再强制要求它 ----
  if (authK.kind === 'hyper') {
    if (authK.conflict)
      add('high', 'Hyper Login 和旧 login_pack 同时启用，两套登录会互相打架',
        authK.how + '。请把旧 login_pack 模组/数据包和 mcpanel_auth_guard 移出 mods / world\\datapacks，只留 Hyper Login。',
        '停服后把 login_pack .jar 移到 mods_disabled、把 mcpanel_auth_guard 移出 datapacks，再启动', null, false);
    if (DPACK.guard)
      add('mid', '旧的登录护栏 mcpanel_auth_guard 还在启用',
        '它按 login_pack 的 login_unverified 标签工作，和 Hyper Login（xhl_* 标签）不是一套；留着只会多一层无用的每 tick 检查。',
        '停服后把 world\\datapacks\\mcpanel_auth_guard 移走，重启或 /reload', null, false);
    else if (DPACK.guard === null)
      add('info', '数据包状态还没查到' + (DPACK.error ? '（RCON 失败：' + DPACK.error.slice(0, 60) + '）' : ''),
        '面板启动时会查一次，也可以在「世界」页点「重新查」。查不到就不判它有没有坏。', '', null, false);
    else
      add('info', '数据包 ' + DPACK.enabled.length + ' 个启用（登录由 Hyper Login 接管，不再要求 mcpanel_auth_guard）',
        DPACK.enabled.join('、') + (DPACK.available.length ? '；另有未启用 ' + DPACK.available.join('、') : ''), '', null, false);
  } else if (DPACK.guard === null)
    add('info', '数据包状态还没查到' + (DPACK.error ? '（RCON 失败：' + DPACK.error.slice(0, 60) + '）' : ''),
      '面板启动时会查一次，也可以在「世界」页点「重新查」。查不到就不判它有没有坏。', '', null, false);
  else if (!DPACK.guard)
    add('high', '登录锁定护栏 mcpanel_auth_guard 不在启用的数据包里',
      '没有它，冒名的人可以在公网地址上无限次试密码而不被踢（当前启用的：' + DPACK.enabled.join('、') + '）。',
      '控制台执行 datapack enable "file/mcpanel_auth_guard" first 再 reload', null, false);
  else
    add('info', '数据包 ' + DPACK.enabled.length + ' 个启用，登录锁定护栏在位',
      DPACK.enabled.join('、') + (DPACK.available.length ? '；另有未启用 ' + DPACK.available.join('、') : ''), '', null, false);
  const cr = cachedCrashes().filter(c => c.mtime > Date.now() - 86400000);
  if (cr.length) add('mid', '最近 24 小时有 ' + cr.length + ' 个崩溃报告',
    cr.map(c => c.file + (c.desc ? '：' + c.desc : '')).join('；'), '本页下方可展开看内容', null, false);
  const zips = cachedZipBackups();
  if (!zips.length) add('mid', '还没有跨目录备份', 'FastBack 快照就在 world\\.git 里，世界目录整个没了会一起没。', '去「备份」页点 tar.gz 打包', null, false);
  else if (Date.now() - zips[0].mtime > 3 * 86400000) add('low', '最近一次 tar.gz 备份已超过 3 天', zips[0].file, '去「备份」页点一次', null, false);
  // 备份节奏有没有人管：光看"有几份备份"不够 —— 定时任务被删掉之后，备份会悄悄停掉而没人发现
  const bkJob = JOBS.find(j => j.enabled && (j.act === 'backup' || (j.cmds || []).some(c => /^save-all\b/i.test(String(c)))));
  if (!bkJob)
    add('mid', '没有任何定时存盘 / 备份任务',
      'FastBack 只有关服或手动才落快照，autoback-action 出厂是 none，所以半夜没人存盘。'
      + '现在 panel/jobs.json 里一个启用的存盘/备份任务都没有（今天 09:36 那条「凌晨存盘备份」被删掉了，审计里没记发起方，已补上）。',
      '去「定时任务」页新建一个每天 04:30 的任务：say + save-all，动作选「额外打快照」', null, false);
  // 备份演练：光有备份不算数，要定期证明它真能解出来
  if (!DRILL_LAST.at)
    add('info', '备份还没做过恢复演练', '「备份」页点一次「做一次恢复演练」（真解包 + 解析 level.dat，不碰 server\\world），或在「定时任务」页建一个动作选「备份演练」的任务每天自动做。', '', null, false);
  else if (!DRILL_LAST.ok)
    add('mid', '最近一次备份演练失败', DRILL_LAST.text, '去「备份」页重跑演练看原因', null, false);
  else if (Date.now() - DRILL_LAST.at > 7 * 86400000)
    add('low', '上一次备份演练已是 ' + Math.round((Date.now() - DRILL_LAST.at) / 86400000) + ' 天前', DRILL_LAST.text, '建一个动作选「备份演练」的每日任务，让它自动保持新鲜', null, false);
  else
    add('info', '备份演练通过（' + new Date(DRILL_LAST.at).toLocaleString('zh-CN', { hour12: false }) + '）', DRILL_LAST.text, '', null, false);
  if (M.java && M.workingSetMB > 7200) add('mid', 'java 占用 ' + M.workingSetMB + ' MB 接近 8G 上限', '堆上限是 8G，长期顶满会频繁 GC 卡顿。', '考虑提高 -Xmx 或减模组', null, false);

  // ---- 这一批是公开服的实际攻击面，值都能一键改 ----
  if (!propBool(p, 'hide-online-players'))
    add('low', '在线名单对外可见', '连上服务器的人（包括没登录的）能直接列出全部玩家名，等于把要冒名的目标清单送出去。',
      '隐藏在线名单', { 'hide-online-players': 'true' }, false);
  if (+p['player-idle-timeout'] === 0)
    add('low', '不踢挂机', '10 个槽位，有人挂着不管就能把服务器占满（也占着内存）。',
      '设成 900 秒', { 'player-idle-timeout': '900' }, false);
  if (+p['max-chained-neighbor-updates'] > 200000)
    add('mid', 'max-chained-neighbor-updates = ' + p['max-chained-neighbor-updates'],
      '连锁区块更新没有实际上限。公开服上有人丢区块炸弹/红石卡机时，这个数决定你是卡一下还是整个服崩掉。',
      '降到 100000', { 'max-chained-neighbor-updates': '100000' }, true);
  if (+p['rate-limit'] === 0)
    add('mid', 'rate-limit = 0（不限发包速率）', '任何客户端都能用超高速数据包打满上行，内网穿透的带宽本来就小。',
      '设成 5000', { 'rate-limit': '5000' }, true);
  if (propBool(p, 'broadcast-rcon-to-ops'))
    add('mid', 'RCON 输出会广播给管理员', '面板的每条指令结果都会推给所有 op，别人能看到你在做什么。',
      '关掉', { 'broadcast-rcon-to-ops': 'false' }, false);
  if (propBool(p, 'accepts-transfers'))
    add('low', 'accepts-transfers 开着', '允许别的服务器把世界转发进来，等于多一个写入存档的入口。',
      '关掉', { 'accepts-transfers': 'false' }, true);
  // ---- 再补一批真实攻击面/数据风险，全部能用一键改（值都是本机能实测的） ----
  if (p['log-ips'] !== undefined && !propBool(p, 'log-ips', true))
    add('mid', 'log-ips 已关闭', '服务端不再记录玩家 IP，于是 banned-ips.json 永远是空的 —— 「封 IP」这条手段整体失效。',
      '恢复记录 IP', { 'log-ips': 'true' }, true);
  if (propBool(p, 'enable-jmx-monitoring'))
    add('mid', 'JMX 监控开着', 'JMX 端口没有默认鉴权，同网段机器可以直接调 MBean（等于另一个管理入口）。',
      '关掉 JMX', { 'enable-jmx-monitoring': 'false' }, true);
  if (String(p['rcon.port'] || '25575') === String(p['server-port'] || '25565'))
    add('high', 'RCON 端口和游戏端口相同', '两个服务抢同一个端口，穿透转发的游戏端口后面可能是 RCON —— 那等于把指令权限挂在公网地址上。',
      // 端口这类东西一键改不得：改了文件里是新端口，跑着的服务端还在旧端口上听，面板会立刻连不上
      '去「设置」页把 rcon.port 改成 25575 并立刻重启服务器（rcon.port 要重启才生效）', null, true);
  const motd = String(p['motd'] || '');
  const leakName = json(path.join(SERVER_DIR, 'ops.json'), []).map(o => String(o.name)).filter(n => n && motd.toLowerCase().includes(n.toLowerCase()));
  if (leakName.length)
    add('mid', 'MOTD 里出现了管理员名字：' + leakName.join('、'),
      'MOTD 是公开的（服务器列表、ping 都能拿到），写上去等于把要冒名的目标告诉所有人。',
      '改成中性介绍', { 'motd': 'NeoForge 26.3 服' }, false);
  if (p['sync-chunk-writes'] !== undefined && !propBool(p, 'sync-chunk-writes', true))
    add('info', 'sync-chunk-writes=false（异步写盘）', '存档写入更快，但突然断电时区块损坏的概率更高 —— 你这份世界只有一份，建议配合定时 tar.gz。', '', null, false);
  if (p['enable-status'] !== undefined && !propBool(p, 'enable-status', true))
    add('info', '服务器列表 ping 已关闭', '公网列表里看不到你，朋友只能手输地址 —— 穿透场景下这通常正是你要的。', '', null, false);
  if (propBool(p, 'require-resource-pack') && !String(p['resource-pack'] || '').trim())
    add('mid', '要求资源包但地址是空的', '客户端拿不到资源包会直接连不上。', '关掉强制资源包', { 'require-resource-pack': 'false' }, false);
  // 面板自身状态也进体检：出问题要能自己说出来
  const pend = json(RSTATE_F, null);
  if (pend && pend.inUse)
    add('mid', 'RCON 密码已轮换，但服务器还没重启',
      'server.properties 里已经是新密码，跑着的服务端还在用旧密码；面板已经记住并同时用旧密码连（所以现在是正常的），'
      + '等你下次重启服务器就自动切到新密码。', '去「进程/穿透」页重启服务器', null, false);
  let auditKB = 0;
  try { auditKB = Math.round(fs.statSync(AUDIT).size / 1024); } catch (e) {}
  if (auditKB > 1200) add('info', '审计日志已经 ' + auditKB + ' KB', '超过 1.5 MB 会自动截到最近 500 条。', '', null, false);
  const la = listenAddrs();
  if (la.rcon === '0.0.0.0')
    add('mid', 'RCON 正在监听所有网卡（' + (p['rcon.port'] || 25575) + '）',
      '穿透只转发游戏端口，公网到不了；但同局域网（含 Radmin VPN / VMware 网卡）的机器能直连 RCON，拿到指令权限。'
      + '本机防火墙策略库已损坏（netsh 报 0x2），挡不住这条，只能靠密码本身。',
      '轮换一个长 RCON 密码（按钮在本页顶部）；要彻底堵死就把 server-ip 设成 127.0.0.1 并让 NeoLink 连 127.0.0.1', null, false);
  else if (la.rcon === '127.0.0.1') add('info', 'RCON 只监听 127.0.0.1', '局域网机器连不到 RCON，这条已经安全。', '', null, false);
  else if (la.rcon === null) add('info', 'RCON 当前没在监听', '服务器没起来，或者 enable-rcon 是 false。', '', null, false);
  if (la.game === '0.0.0.0')
    add('info', '游戏端口监听所有网卡（' + (p['server-port'] || 25565) + '）',
      '这是内网穿透要的正常状态；同局域网的人可以直接连你内网 IP 进服，不用走穿透地址。', '', null, false);
  const reg = scoreboardRegisteredNames();
  if (authK.kind === 'hyper') {
    let hHolders = [];
    try { hHolders = hyperPasswordHolders(); } catch (e) {}
    const hNames = new Set(hHolders.filter(h => h.known).map(h => String(h.name).toLowerCase()));
    const naked = ops.filter(o => !hNames.has(String(o).toLowerCase()));
    if (naked.length)
      add('high', '管理员号还没设 Hyper Login 密码：' + naked.join('、'),
        '离线模式下名字就是身份。现在任何人只要把客户端名字改成 ' + naked[0] + ' 进服，在首次注册界面抢先设一个密码就拿到了 op。'
        + '去「登录密码」页给每个管理员号设一个只有你知道的 4-24 位大写字母/数字/下划线密码，或者立刻生成随机密码。',
        '立刻生成随机密码（只显示一次）', null, false, { opnames: naked });
    else add('mid', 'Hyper Login 已注册密码 ' + hHolders.length + ' 人，管理员号都有密码',
      '继续保持：只给自己这一个名字设密码，别人别 op。', '', null, false);
    add('info', '登录由 Hyper Login 接管（支持字母+数字+下划线，密码明文存在存档命令存储里）',
      'Hyper Login 把密码存在 world\\data\\minecraft\\command_storage.dat 的 xhl 存储里，有存档/面板权限的人都能读到；'
      + '它不再要求 login_pack 的 mcpanel_auth_guard。离线服仍建议少给 op、只留一个管理员名。', '', null, false);
  } else if (!reg.at) {
    // 一次都没查成功过（比如面板启动时服务器还没起来）：这必须当高危说出来，
    // 而不是"没数据就不显示这一项"—— 那等于把最重要的警告静默吞掉。
    add('high', '还没法确认谁注册了登录密码',
      '面板没能通过 RCON 查到 login_password 计分板（服务器当时可能还没起来）。'
      + '去「登录密码」页点一次「查已注册名单」，或确认 RCON 通不通。', '去「登录密码」页查一次', null, false);
  } else {
    const naked = ops.filter(o => !reg.names.includes(String(o).toLowerCase()));
    const age = Math.round((Date.now() - reg.at) / 1000);
    if (naked.length)
      add('high', '管理员号没设登录密码：' + naked.join('、'),
      '离线模式下名字就是身份。现在任何人只要把客户端名字改成 ' + naked[0] + ' 进服，登录工作包会先 deop 再等他输密码；'
        + '但他只要先用 /trigger login set 随便设一个，就正式拿到 op —— 等于指令权限对外公开。'
        + '去「登录密码」页给每个管理员号设一个只有你知道的 4-10 位数字密码。',
        '立刻生成随机密码（只显示一次）', null, false, { opnames: naked });
    else add('mid', '已注册密码 ' + reg.count + ' 人，管理员号都有密码', '继续保持：只给自己这一个名字设密码，别人别 op。', '', null, false);
  }
  if (authK.kind !== 'hyper') {
    add('info', '登录密码是明文计分板（已注册 ' + (reg.at ? reg.count + ' 人' : '还没查过') + '）'
        + (reg.at && Date.now() - reg.at > 90000 ? ' · 这份判定是 ' + Math.round((Date.now() - reg.at) / 1000) + ' 秒前的' : ''),
        'login_pack 把密码存在 scoreboard 里，任何 op 一条指令就能读走全部。所以少给 op、只留一个管理员名，比什么策略都管用。', '', null, false);
  }
  add('info', '面板只监听 127.0.0.1、需要一次性令牌、并校验 Origin',
      '响应带 CSP / frame-ancestors / nosniff；带 Origin 又不是本页的一律 403；令牌 60 秒内连错 30 次就拒绝服务 60 秒；'
      + 'RCON 密码不会出现在配置编辑器里；任何未捕获异常都不会让面板退出。', '', null, false);
  // 有文件在但读不出来 = 面板正在按"什么都没有"做判断，而任何一次写回都会把它清空。
  // 这类事必须显式说出来（会冒到总览告警条），不能只反映在数字上。
  const bad = badJsonList();
  if (bad.length)
    add('high', '有 ' + bad.length + ' 个配置/缓存文件读不出来',
      bad.map(b => b.file + '（' + b.bytes + ' 字节 · ' + b.err + '）').join('；')
        + ' —— 面板只能把它们当"空的"用，而写回会覆盖原文件；现在这类写回已经被拦住，不会被静默清空。',
      '先关面板和服务端，手工看这份文件（多半是上次写的时候被 kill / 断电 / 磁盘满），必要时从 panel/config-history 或 backups 里挑一份换回去', null, false);
  return out;
}

// server.properties 里缺某一行是合法状态（精简过的配置、别的服务端版本、手工删注释）。
// 报告里绝不能因此印出 "undefined" —— 缺就写"未设置"，让人一眼知道是没配而不是配错了。
const pv = v => (v === undefined || v === '' ? '未设置' : v);
// ============================ 巡检报告 ============================
// 一段能直接复制发走的纯文本。只复用各页已有的函数，不重新算第二套口径 ——
// 否则"报告说一套、页面显示另一套"迟早出现。绝不含 RCON 密码和面板令牌（自检会拿这两个原文扫所有响应）。
async function buildReport() {
  const p = readProps(), sz = cachedWorldSizes(), sn = cachedSnapshots();
  const port = +(p['server-port'] || 25565);
  const running = await portOpen(port);
  const jp = javaProc();
  const feed = feedFromLogs(1, 1200);
  const chk = securityChecks();
  const lv = k => chk.filter(c => c.level === k).map(c => c.title);
  const bots = await botsState();
  let ints = {};
  try { ints = cachedIntegrity() || {}; } catch (e) { ints = { err: String(e.message).slice(0, 60) }; }
  const onl = running ? (await onlineNames()) : [];
  const L = [];
  const dur = ms => { const m = Math.round(ms / 60000); return m < 60 ? m + ' 分钟' : Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分'; };
  L.push('MC 26.3 服务器巡检报告 · ' + new Date().toLocaleString('zh-CN', { hour12: false }));
  L.push('面板 v' + VERSION + ' · 只监听 127.0.0.1:' + PANEL_PORT);
  L.push('');
  L.push('【服务器】');
  L.push('  运行：' + (running ? '在跑' : '没在跑') + (jp ? '（java PID ' + jp.pid + '）' : '') +
    ' · 端口 ' + port + ' · RCON ' + (listenAddrs().rcon ? '开' : '关') +
    ' · 世界 ' + (p['level-name'] || 'world') + '（' + sz.worldMB + ' MB 区块 / 共 ' + sz.worldTotalMB + ' MB）');
  L.push('  在线 ' + onl.length + ' / 上限 ' + (p['max-players'] || '?') +
    (onl.length ? '：' + onl.slice(0, 10).join('、') : '') +
    // 只报 server.properties 里真有的项，缺的一律写「未设置」：以前 online-mode / white-list
    // 是裸拼的，配置里没有这两行时报告正文直接印出 undefined（Linux 真机最小配置当场量到）。
    // "作弊"是 gamerule、不在这个文件里，写在这儿就是编的。
    ' · online-mode=' + pv(p['online-mode']) + ' · white-list=' + pv(p['white-list']) +
    ' · 命令方块=' + pv(p['enable-command-block']) +
    ' · op 权限等级 ' + (p['function-permission-level'] || '默认 4'));
  if (running && jp) {
    const cores = Math.max(1, +(M.cores || CORES || 1));
    L.push('  java 内存 ' + (M.workingSetMB || jp.memMB || '?') + ' MB（堆上限 8G）· java CPU 折单核 ' +
      (M.cpuPct !== undefined ? Math.round((M.cpuPct / cores) * 10) / 10 : '?') + '%（整机 ' + (M.systemCpu !== undefined ? Math.round(M.systemCpu) : '?') +
      '% / ' + cores + ' 核）· 线程 ' + (M.threads || '?') + ' · 已跑 ' + (M.uptimeSec ? dur(M.uptimeSec * 1000) : '?') +
      ' · 系统空闲 ' + (M.freeMB || M.osFreeMB ? Math.round((M.freeMB || M.osFreeMB) / 102.4) / 10 : '?') + ' G · 磁盘剩 ' + diskFreeGB(DISK_ROOT) + ' G');
  }
  const cc = feed.counts || {};
  L.push('  今天（近 24 小时日志）：登录 ' + (cc.登录 || 0) + ' 次 · 说话 ' + (cc.说话 || 0) + ' · 死亡 ' + (cc.死亡 || 0) +
    ' · 卡顿 ' + (cc.卡顿 || 0) + ' · 异常 ' + (cc.异常 || 0) + ' · 指令出错 ' + (cc.指令出错 || 0) +
    '（扫了 ' + feed.scanned + ' 行）');
  L.push('');
  L.push('【备份】');
  // 快照列表的元素是**字符串**（形如 2026-10-11_02-53-30），不是对象。
  // 千万别写 `x.at ? ... : ...` 来探类型：'abc'.at 是 ES6 的 String.prototype.at（函数，真值），
  // 那样永远走"有 .at"这条分支，new Date(函数) 就变成 Invalid Date —— 我这轮就是这么翻的。
  const fmtSnap = x => {
    const raw = (x && typeof x === 'object') ? String(x.name || x.at || '') : String(x == null ? '' : x);
    const m = raw.match(/(\d{4})-(\d{2})-(\d{2})[_ ](\d{2})[:.-](\d{2})[:.-](\d{2})/);
    return m ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6] : (raw || '（无）');
  };
  L.push('  FastBack 快照 ' + sn.length + ' 份 · tar.gz ' + cachedZipBackups().length + ' 份（FastBack 每个世界保留 6 份、tar.gz 未锁定保留 ' + backupKeepN() + ' 份）· BlockHistory ' + sz.bhMB + ' MB');
  L.push('  最近快照：' + (sn.length ? fmtSnap(sn[sn.length - 1]) : '（无）') +
    ' · 最近一次备份校验：' + (DRILL_LAST.at ? (DRILL_LAST.ok ? '通过' : '失败') + '（' + new Date(DRILL_LAST.at).toLocaleString('zh-CN', { hour12: false }) + '）' : '还没跑过'));
  L.push('');
  L.push('【定时任务】共 ' + JOBS.length + ' 条，启用 ' + JOBS.filter(j => j.enabled).length + ' 条');
  for (const j of JOBS.filter(x => x.enabled).slice(0, 8)) {
    L.push('  · ' + j.name + '（' + (j.kind === 'daily' ? '每天 ' + j.at : j.kind === 'interval' ? '每 ' + j.everyMin + ' 分钟' : '一次性') +
      (j.act && j.act !== 'none' ? ' + ' + j.act : '') + '）· 指令 ' + (j.cmds || []).length + ' 条' +
      (j.nextRun ? ' · ' + (j.nextRun > Date.now() ? '还有 ' + dur(j.nextRun - Date.now()) : '该跑了') + ' · 累计顺延 ' + (j.missed || 0) + ' 次' : ''));
  }
  L.push('');
  L.push('【假人】档案 ' + bots.rows.length + ' 个 · 在线 ' + bots.rows.filter(r => r.online).length +
    ' · 常驻 ' + bots.autoOn + ' · 盘上残留孤儿 ' + bots.orphans.length + ' 个 · 面板表悬空键 常驻 ' + bots.autoStray + '/分组 ' + bots.groupStray +
    (bots.skippedOps ? ' · ★有 ' + bots.skippedOps + ' 个管理员名在缓存里带着假人 UUID（要查是谁）' : ''));
  L.push('');
  L.push('【模组】服务端 ' + sz.modCount + ' 个 · 客户端整合包 ' + sz.clientModCount + ' 个 · 已停用 ' +
    ((ints && ints.disabled || []).length) + ' 个 · jar 指纹漂移 ' + ((ints && ints.counts && ints.counts.drift) || 0) + ' 个' +
    ((ints && ints.added || []).length ? ' · 基线之后新增 ' + ints.added.length + ' 个' : ''));
  const ops = json(path.join(SERVER_DIR, 'ops.json'), []), wl = json(path.join(SERVER_DIR, 'whitelist.json'), []);
  const bp = json(path.join(SERVER_DIR, 'banned-players.json'), []), bi = json(path.join(SERVER_DIR, 'banned-ips.json'), []);
  L.push('【名单】管理员 ' + ops.length + ' 个（' + (ops.map(o => o.name).join('、') || '无') + '）· 白名单 ' + wl.length + ' 人（开关 ' + pv(p['white-list']) + '）' +
    ' · 封禁 玩家 ' + bp.length + ' / IP ' + bi.length);
  L.push('');
  L.push('【安全】高危 ' + lv('high').length + (lv('high').length ? '：' + lv('high').join('；') : '') +
    ' · 中危 ' + lv('mid').length + (lv('mid').length ? '：' + lv('mid').join('；') : '') +
    ' · 低危 ' + lv('low').length);
  const badf = badJsonList();
  if (badf.length) L.push('  ★ 读不出来的文件：' + badf.map(b => b.file + '（' + b.bytes + ' 字节）').join('、') + ' —— 写回已被拦住');
  L.push('');
  L.push('【面板自身】' + (SELFTEST_LAST.at ? SELFTEST_LAST.summary + '（' + new Date(SELFTEST_LAST.at).toLocaleString('zh-CN', { hour12: false }) + '）' : '还没跑过') +
    ' · RCON：成功 ' + (rcon.stats.ok || 0) + ' 次 / 失败 ' + (rcon.stats.fail || 0) +
    (rcon.stats.lastMs ? ' · 上一条 ' + String(rcon.stats.lastCmd).slice(0, 24) + ' 用了 ' + rcon.stats.lastMs + 'ms' : '') +
    ' · 卡顿告警累计 ' + (cachedLag() || 0) + ' 条');
  const text = L.join('\n');
  return { text, bytes: Buffer.byteLength(text), at: Date.now(), high: lv('high').length,
    highTitles: lv('high'), midTitles: lv('mid'), nOnline: onl.length, nZips: cachedZipBackups().length,
    nSnaps: sn.length, nMods: sz.modCount, nBots: bots.rows.length, nJobs: JOBS.filter(j2 => j2.enabled).length,
    nBadFiles: badf.length };
}

// 报告归档：每次手动"重新生成"存一份快照（文本 + 几个可对比的数字），只留最近 20 份。
// 有了历史才谈得上"比上次多了什么"，那才是巡检真正的价值 —— 单张快照只是现状，看不出趋势。
const REPORT_DIR = path.join(__dirname, 'reports');
function reportSnap(r) {
  return { at: r.at, high: r.highTitles || [], mid: r.midTitles || [], bytes: r.bytes,
    online: r.nOnline, zips: r.nZips, snaps: r.nSnaps, mods: r.nMods, bots: r.nBots, jobs: r.nJobs, badFiles: r.nBadFiles };
}
function saveReport(r) {
  try {
    if (!fs.existsSync(REPORT_DIR)) fs.mkdirSync(REPORT_DIR);
    const st = reportSnap(r);
    const tag = new Date(r.at).toISOString().replace(/[-:T]/g, '').slice(0, 14);
    fs.writeFileSync(path.join(REPORT_DIR, tag + '.json'), JSON.stringify(st, null, 1));
    fs.writeFileSync(path.join(REPORT_DIR, tag + '.txt'), r.text);
    const j = fs.readdirSync(REPORT_DIR).filter(f2 => /\.(json|txt)$/.test(f2)).sort();
    while (j.length > 40) { try { fs.unlinkSync(path.join(REPORT_DIR, j.shift())); } catch (e) { break; } }
    return true;
  } catch (e) { audit('err', '报告归档失败：' + e.message); return false; }
}
function listReports() {
  const out = [];
  try {
    for (const f2 of fs.readdirSync(REPORT_DIR).filter(x => x.endsWith('.json')).sort().reverse().slice(0, 20)) {
      const j = json(path.join(REPORT_DIR, f2), null);
      if (j && j.at) out.push(j);
    }
  } catch (e) {}
  return out;
}
function reportDelta(now, prev) {
  if (!prev) return { first: true, note: '这是面板存下的第一份归档，没有可对比的上一次。' };
  const added = (now.high || []).filter(x => !(prev.high || []).includes(x));
  const gone = (prev.high || []).filter(x => !(now.high || []).includes(x));
  const num = (k, label, unit) => { const a = now[k] || 0, b = prev[k] || 0; return a === b ? '' : label + ' ' + b + ' → ' + a + (unit || ''); };
  return {
    first: false, addedHigh: added, goneHigh: gone,
    lines: [num('zips', 'tar.gz 备份'), num('snaps', 'FastBack 快照'), num('mods', '服务端模组'), num('bots', '假人档案'),
      num('jobs', '定时任务'), num('badFiles', '读不出来的文件')].filter(Boolean),
    quiet: !added.length && !gone.length
  };
}

// ============================ HTTP ============================
function readBody(req) {
  const st = REQCTX.getStore();   // 必须在这里同步取：req 的 I/O 回调是 socket 触发的，那时 getStore() 已经丢了上下文
  return new Promise((resolve, reject) => {
    // 必须收 Buffer 再一次性解码。`s += d` 会按每个 TCP 块分别 toString('utf8')：
    // 一个汉字/emoji 正好跨在两块中间时，两边各解出半个替换字符（U+FFFD），
    // 而 JSON.parse 仍然成功 —— 于是页面把一段 200 KB 的中文配置保存成"每块边界一处乱码"。
    const parts = [];
    let bytes = 0, done = false;
    const fail = e => { if (done) return; done = true; reject(e); };
    req.on('data', d => {
      if (done) return;
      bytes += d.length;
      if (bytes > 4e6) {   // 按字节限，不按 JS 字符数；超限也不能 destroy 得比 413 响应还早
        fail(Object.assign(new Error('请求体过大（上限 4 MB）'), { badRequest: true, tooLarge: true }));
        return;
      }
      parts.push(d);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      let j = null;
      try { j = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}; }
      // 语法错误是客户端问题，标 badRequest 让统一出口回 400（以前落到中央 catch 变成 500）
      catch (e) { reject(Object.assign(new Error('JSON 解析失败'), { badRequest: true })); return; }
      // JSON.parse('null') / '123' / 'true' 都是**合法** JSON，直接给出去就是 b = null，
      // 后面每一条 b.act 都要抛 TypeError：好心的路由回 500，带 catch 的路径干脆把异常咽了、
      // 报一次"办好了"（实测 /api/cleanup 收到 null 请求体时回 {removed:0,files:[]}）。
      // 所以在入口统一要求：要么是没有内容，要么是一个对象。
      if (j === null || j === undefined) j = {};
      // 这里必须 reject 不能 throw：抛在 req 的事件回调里，Promise 收不到，会变成整个进程的未捕获异常
      if (typeof j !== 'object' || Array.isArray(j)) { reject(Object.assign(new Error('请求体要是一个 JSON 对象'), { badRequest: true })); return; }
      // 台账里「这条指令是冲着谁发的」：各路由都用 name/target/player 之一传目标，这里统一记一次，
      // 免得十几个路由各写一遍（漏一个就永远显示空）。真正的玩家名正则校验在路由里做，这里只是给日志打标。
      if (st && j && typeof j === 'object') {
        const t = j.name || j.target || j.player || '';
        if (typeof t === 'string' && t) st.who = t.slice(0, 24);
      }
      resolve(j);
    });
    req.on('error', e => fail(e));
  });
}
let zipResult = '';
const PW_MASK = '__面板不显示这个值，改它请用「安全」页的轮换 RCON 密码按钮__';
// 这几个键面板一律"读不到也写不进"：读的时候打码，写的时候要么还原成原值、要么直接丢掉。
// 以前只有 rcon.password 享受这个待遇，management-server-secret 在配置文件页是明文（口径不一致）。
const SECRET_KEYS = ['rcon.password', 'management-server-secret', 'management-server-tls-keystore-password'];
const isSecretKey = k => SECRET_KEYS.includes(String(k || ''));
// 展示层也要打码、但不拦截写入的键：level-seed（世界种子）属于信息泄漏——拿到种子能反推地形/要塞位置，
// 但"新建世界前填种子"是合法操作，不能在 /api/config 写补丁里像真密钥那样直接删掉（否则新建世界没法设种子）。
const DISPLAY_MASK_KEYS = SECRET_KEYS.concat(['level-seed']);
const isMaskKey = k => DISPLAY_MASK_KEYS.includes(String(k || ''));
// Host 白名单：默认只认本机名（挡 DNS 重绑定）。绑定到 0.0.0.0 时**不会**自动放开 Host ——
// 要在 panel.config.json 里写 extraHosts:["mc.lan:8899"]（或环境变量 MC_PANEL_HOSTS）才认，
// 免得有人把面板暴露到公网还一无所知。
function makeAllowSets() {
  const p = PANEL_PORT;
  const hosts = new Set(['127.0.0.1:' + p, 'localhost:' + p, '127.0.0.1', 'localhost']);
  const names = new Set(['127.0.0.1', 'localhost']);
  const addHost = raw => {
    let v = String(raw || '').trim().toLowerCase().replace(/\.$/, '');   // FQDN 尾点
    if (!v) return;
    let name = v, hp = '';
    if (/^\[[^\]]+\](:\d+)?$/.test(v)) { name = v.replace(/^\[|\](:\d+)?$/g, ''); hp = /:\d+$/.test(v) ? v : '[' + name + ']:' + p; }
    else if (/:\d+$/.test(v)) { hp = v; name = v.replace(/:\d+$/, ''); }
    else if (v.includes(':')) { name = v; hp = '[' + v + ']:' + p; }
    else { name = v; hp = v + ':' + p; hosts.add(v); }                    // 反代常把 Host 写成不带端口
    hosts.add(hp);
    names.add(name);
    if (!name.includes(':')) hosts.add(name);                            // 反代 `proxy_set_header Host $host` 不带端口
    if (name.includes(':')) names.add('[' + name + ']');                 // new URL().hostname 的 IPv6 形如 [::1]
  };
  if (CFG.host && CFG.host !== '0.0.0.0' && CFG.host !== '::') addHost(CFG.host);
  for (const h of CFG.extraHosts) addHost(h);
  return { hosts, names };
}
// Origin 不能只按 `http://host:端口` 精确比：HTTPS 卸载在反代时浏览器发的是
// `https://mc.lan`（scheme 不是 http、没有内网端口），Host 那边却可能是 `mc.lan:8899`。
// 结果就是整页 GET 正常、所有 POST 403「来源不被允许」—— 登录都进不去。
// 这里按 hostname + 端口防 CSRF：端口只认默认 80/443、面板端口或不写。
function originAllowed(raw) {
  if (!raw) return true;
  let o;
  try { o = new URL(String(raw)); } catch (e) { return false; }
  if (!/^https?:$/.test(o.protocol)) return false;
  if (ALLOW_HOST.has(o.host.toLowerCase())) return true;
  const port = o.port;
  return ALLOW_NAME.has(o.hostname.toLowerCase()) && (!port || port === '80' || port === '443' || +port === PANEL_PORT);
}
const __allow0 = makeAllowSets();
let ALLOW_HOST = __allow0.hosts, ALLOW_NAME = __allow0.names;
// CSP 之所以要放行 unsafe-inline：整页是单文件、脚本和样式都内联（没有外部资源可加载），
// 但 connect-src 'self' + frame-ancestors 'none' + object-src 'none' 仍然把外部脚本注入和点击劫持堵住了。
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  // 原来这里还发了一条 Cross-Origin-Embedder-Policy: same-origin —— 那个值不合法（COEP 只认
  // require-corp / credentialless），浏览器直接忽略它，等于一条"看着有其实没有"的加固头。
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Permitted-Cross-Domain-Policies': 'none',
  // ambient-light-sensor 已经从规范里删掉了：留着每次进页面浏览器都在控制台报
  // "Unrecognized feature: 'ambient-light-sensor'"（真机控制台实测）
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), clipboard-read=(), clipboard-write=()',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; "
    + "connect-src 'self'; font-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};
// ---- 限流与令牌校验 ----
// 令牌 + Origin 已经挡住了外部网页，这里挡的是"自己这一侧失控"：脚本死循环点按钮、
// 心跳风暴、或者拿到令牌的本机程序狂刷 op/give/封禁。阈值按人手点按钮的量级放得很宽。

// 限流桶按来源 IP 分。以前是三个全局数组：任何一个来源都能把「150 GET/10 秒」的额度吃光，
// 别的来源被连坐 —— 单机 loopback 看不出问题，公网/反代多客户端部署时这就是现成的互相饿死。
const RL = new Map();                 // ip -> {get:[], post:[], asset:[], last:时间戳}
const RL_IP_MAX = 4096;
function rlBucket(ip) {
  const now = Date.now();
  let b = RL.get(ip);
  if (!b) {
    // 伪造源地址能造出无穷多个键：接近上限时把 10 秒窗口早就过期的来源清掉（面板并发极低，扫表可忽略）
    if (RL.size >= RL_IP_MAX) for (const [k, v] of RL) if (now - v.last > 10000) RL.delete(k);
    b = { get: [], post: [], asset: [], read: {}, write: {}, last: now }; RL.set(ip, b);
  }
  b.last = now;
  return b;
}
// /tex 和 /api/itemmeta 是免令牌的（浏览器给 <img> 发不了自定义头），所以它们走不到下面那道
// 限流，必须单独给一条口子：一次搜索页就能合法地甩出 90 张贴图，所以窗口放得很宽，
// 但不再是"随便打"—— 本机任何进程或用户访问的任意网页都不该能无限刷。
const ASSET_LIMIT = 600;           // 每 10 秒
function assetLimited(ip) {
  const now = Date.now();
  const b = rlBucket(ip);
  const arr = b.asset = b.asset.filter(t => now - t < 10000);
  if (arr.length >= ASSET_LIMIT) { audit('deny', '贴图/物品库请求过于频繁（来自 ' + ip + '），已限流'); return true; }
  arr.push(now);
  return false;
}
const WRITE_LIMITS = { default: 120, '/api/cmd': 40, '/api/batch': 20, '/api/talk': 30, '/api/bot': 60, '/api/give': 40, '/api/fix': 20, '/api/harden': 5, '/api/rotate-rcon': 3, '/api/server': 6, '/api/backup': 6, '/api/backups/protect': 30, '/api/backups/delete': 30, '/api/backups/trim': 30, '/api/retention': 30, '/api/cleanup': 3, '/api/download': 10, '/api/password': 30, '/api/ban': 30, '/api/banip': 20, '/api/whitelist/bulk': 10, '/api/playerop': 40, '/api/tp': 40, '/api/prophistory': 20, '/api/jobs': 60, '/api/jobs/import': 20, '/api/notes': 40, '/api/notes/import': 10, '/api/modintegrity': 3, '/api/bots': 60, '/api/ops': 8, '/api/rebuild-assets': 3, '/api/alerts': 30, '/api/alerts/check': 10, '/api/mod/stage': 20, '/api/mod/fetch': 6, '/api/mod/install': 12, '/api/mod/stage/remove': 30, '/api/mod/toggle': 20, '/api/mod/delete': 10, '/api/mod/rollback': 8, '/api/modcheck/quarantine': 6, '/api/filehistory': 20,
  '/api/servers': 20, '/api/setup/rcon': 5, '/api/rcon/auto': 5, '/api/servercfg': 20, '/api/setup/scan': 10, '/api/rcon/plugin': 3, '/api/runtime': 20, '/api/realip/enable': 5, '/api/realip/mod': 3,
  '/api/modmarket/stage': 6, '/api/modmarket/key': 10, '/api/crash/analyze': 30, '/api/mod/updates/apply': 4,
  '/api/pq/create': 3, '/api/pq/unlock': 6, '/api/pq/lock': 20, '/api/pq/rotate-token': 3, '/api/pq/backup/encrypt': 4,
  '/api/pq/backup/decrypt': 4, '/api/pq/backup/sign': 6, '/api/pq/backup/verify': 20,
  '/api/pq/audit/sign': 10, '/api/pq/config/export': 3, '/api/pq/config/decrypt': 4 };
// 少数 GET 也很贵（要出去打 Modrinth、逐个项目查最新版）：给它们单独按来源限次。
// 普通读接口仍然只受 10 秒 150 次总闸约束，别因为这一条把正常轮询也限死。
const READ_LIMITS = { '/api/mod/updates': 6 };
// ---- 接口自检：把面板自己当外部攻击者打一遍（panel/selftest.js）----
// 固定命令行、不吃任何用户输入，所以 execFile 是安全的；同一时刻只允许跑一轮。
let SELFTEST_BUSY = false, SELFTEST_LAST = { at: 0, code: -1, summary: '还没跑过' };
function runSelftest() {
  return new Promise(resolve => {
    if (SELFTEST_BUSY) return resolve({ busy: true, code: -1, text: '已经有一轮自检在跑，等它结束再看。' });
    SELFTEST_BUSY = true;
    // 台账里给这一段打上起止标记：这一轮会真发 /give、真改通知配置、真建任务，
    // 不留标记的话测试记录就和服主当天的真实操作混在一起（本机曾积累 1674 条没人分得清）。
    audit('panel', '[自检] 开始一轮完整自检（端口 ' + PANEL_PORT + '）：从这里到「这一轮结束」之间的 give / 通知 / 定时任务都是测试');
    // 必须显式告诉子进程"打我这个端口"。以前不传：selftest.js 默认 8899，
    // 于是第二套面板（换端口跑的开发实例）一开机就拿隔壁那套生产面板开练 ——
    // 写它的通知渠道、建它的定时任务、往它的游戏服发 /give，还会把 127.0.0.1 的"令牌错太多次"锁定给踩响。
    cp.execFile(process.execPath, [path.join(__dirname, 'selftest.js'), '--verbose'],
      { encoding: 'utf8', timeout: 180000, maxBuffer: 8e6, windowsHide: true,
        env: Object.assign({}, process.env, { MC_SELFTEST_PORT: String(PANEL_PORT) }) },
      (err, so, se) => {
        SELFTEST_BUSY = false;
        const text = String(so || '') + (se ? '\n[stderr]\n' + String(se) : '');
        // 只要自检打印了最终汇总行，就说明它跑完了：exit 1 是"有断言失败"，不是"进程崩了"。
        // 旧代码用 /failed/ 猜崩溃，而报告写的是大写 FAIL，于是任何真实失败都被误报成"没跑完"，
        // 安全页还会让人去查 selftest.js 是不是丢了。
        const hasReport = /自检：\s*\d+\s*通过/.test(text);
        const crashed = !hasReport && (!!err || !/自检：/.test(text));
        const out = crashed ? { busy: false, code: -1, text: text + '\n自检进程没跑完：' + ((err && err.message) || '没有最终汇总行') }
          : { busy: false, code: err ? 1 : 0, text };
        SELFTEST_LAST = { at: Date.now(), code: out.code, mode: 'full',
          note: '完整自检：会真发 POST（含 /api/give 之类的写入），所以只在人主动点的时候跑。',
          // 只取"自检："后面的那半句，拼进体检项标题时才不会读成"面板自检 自检：44 通过"
          summary: (out.text.match(/自检：\s*([^\r\n]*)/) || [, crashed ? '自检没跑完' : '没有汇总行'])[1].trim() };
        audit('panel', '[自检] 这一轮结束：' + (out.code === 0 ? '没有失败项' : out.code === 1 ? '有失败项' : '没跑完') +
          ' · ' + SELFTEST_LAST.summary + ' · 上面这一段是自检发的（测试用的玩家名固定是 zz_panel_offline）');
        resolve(out);
      });
  });
}

// ---- 开机那一轮：只读冒烟（3.30 起）----
// 以前开机 5 秒直接 execFile 跑完整 selftest.js。那一套里有 17 个接口要真发 POST 才验得动：
// /api/give 会把指令发给**真游戏服**、/api/notify 会覆盖你配好的推送渠道、/api/jobs 会建任务、
// 而所有这些都会进审计台账 —— 本机实测 audit.log 里躺着 1674 条测试记录（give zz_panel_offline、
// 拒绝跨站来源 evil.example.com），真正的操作被埋在里面。面板每开一次机就重来一遍。
// 所以开机只打只读接口 + 扫密钥泄露；破坏性那几百项留给「跑一轮自检」按钮 —— 那是人主动按的。
// 清单是量出来的：后端有 84 条 `u.pathname === '/api/…'` 路由，其中约 30 条只收 POST，
// 剩下的里 6 条要带 query（不带就 400/读不到）、/api/audit 与 /api/logctx 各要 1.2 秒（翻 35.6MB 日志）、
// /api/log 是 SSE、/api/download 会真打包 —— 都不适合开机跑。这 16 个是逐个现打过的：
// 全部 200，单条 2~36ms（本机实测），整轮 0.1~0.3 秒。
const SMOKE_GETS = ['/', '/api/status', '/api/whoami', '/api/paths', '/api/datapacks', '/api/jobs',
  '/api/bans', '/api/notify', '/api/backups', '/api/disk', '/api/timeline', '/api/players',
  '/api/mods', '/api/security', '/api/metrics', '/api/selftest'];
function smokeGet(pth) {
  const host = (CFG.host === '0.0.0.0' || CFG.host === '::' || !CFG.host) ? '127.0.0.1' : CFG.host;
  return new Promise(resolve => {
    const t0 = Date.now();
    const q = http.request({ host, port: PANEL_PORT, path: pth, method: 'GET',
      headers: { Host: host + ':' + PANEL_PORT, 'x-panel-token': TOKEN } }, res => {
      let b = '', n = 0;
      res.on('data', d => { n += d.length; if (b.length < 400000) b += d; });
      res.on('end', () => resolve({ path: pth, status: res.statusCode, ms: Date.now() - t0, bytes: n, text: b }));
    });
    q.on('error', e => resolve({ path: pth, status: 0, ms: Date.now() - t0, bytes: 0, text: String(e.message || e) }));
    q.setTimeout(8000, () => { q.destroy(); resolve({ path: pth, status: 0, ms: Date.now() - t0, bytes: 0, text: 'timeout' }); });
    q.end();
  });
}
async function bootSmoke() {
  const t0 = Date.now();
  let secrets = [];
  try {
    const p = readProps();
    secrets = ['rcon.password', 'management-server-secret', 'management-server-tls-keystore-password']
      .map(k => String(p[k] || '').trim()).filter(s => s.length > 3);
  } catch (e) { secrets = []; }
  // 报出去的那半截响应体里可能正好含着要抓的密钥，所以先就地打掉再进 bad 列表
  const scrub = s => secrets.reduce((x, k) => x.split(k).join('***'), s);
  const bad = [];
  for (const pth of SMOKE_GETS) {
    const r = await smokeGet(pth);
    let why = '';
    if (r.status !== 200) why = 'HTTP ' + r.status + ' ' + scrub(String(r.text).replace(/\s+/g, ' ')).slice(0, 40);
    else if (pth !== '/' && !/^\s*[{[]/.test(r.text)) why = '回的不是 JSON（' + scrub(r.text.slice(0, 30)) + '）';
    else { const s = secrets.find(x => r.text.includes(x)); if (s) why = '响应里出现了密钥（' + s.slice(0, 3) + '***）'; }
    if (why) bad.push(pth + '：' + why);
  }
  const ms = Date.now() - t0;
  const summary = '开机只读冒烟 ' + SMOKE_GETS.length + ' 个接口 · ' + (bad.length ? bad.length + ' 个不对'
    : '全部 200' + (secrets.length ? ' 且不含密钥' : '（这台机器上没有可比对的密钥）')) + '（' + Math.max(1, Math.round(ms / 10)) / 100 + ' 秒）';
  SELFTEST_LAST = { at: Date.now(), code: bad.length ? 1 : 0, mode: 'smoke',
    checked: SMOKE_GETS.length, bad, summary,
    // 明说这一轮没做什么，别让它读起来像"每一项都过了"
    note: '只读冒烟：不打 POST、不发指令给游戏服、不写任何配置。带写入的那几百项要点「跑一轮自检」。' };
  return SELFTEST_LAST;
}

// ---- 物品库（贴图 / 中文名）状态与一键重建 ----
// 装完新模组贴图不会自己长出来：build-item-assets.js 得有人跑。以前只能开终端手敲，
// 面板上看不见"库比模组旧"这件事 —— 于是背包里就是文字方块。3.47 给了手动按钮；
// 3.48 起装完 / 回滚 / 删除 / 启停模组后会自动排一轮，批量安装只排一次，正在跑就排到它结束之后。
const ASSET_LOG = path.join(__dirname, 'asset-build.log');
const ASSET_LOCK = path.join(__dirname, 'asset-build.lock');
const ASSET_HISTORY_F = path.join(__dirname, 'asset-build.json');
const ASSET_HISTORY_MAX = 12;
const ASSET_MAX_MS = 15 * 60000;            // 实测正常 2-4 分钟；15 分钟还没完就是卡住了
function assetHistoryRead() {
  const a = json(ASSET_HISTORY_F, []);
  return Array.isArray(a) ? a.filter(x => x && typeof x === 'object' && +x.at > 0).slice(0, ASSET_HISTORY_MAX) : [];
}
let ASSET_HISTORY = assetHistoryRead();
let ASSET_BUILD = Object.assign({ running: false, at: 0, code: null, startedAt: 0, endedAt: 0, tail: '',
  trigger: '', reason: '', duration: 0, counts: null }, ASSET_HISTORY[0] || {});
ASSET_BUILD.running = false;                 // 历史记录永远不会是"正在跑"，面板重启后不能把按钮锁死
let ASSET_CHILD = null;
// 自动重建队列：pending 只保留一个原因，批量装 12 个也只在最后跑一轮。
// timer 用 unref：面板没有别的事要干时不应该被一个排队定时器拖着不退。
let ASSET_AUTO = { pending: false, pendingReason: '', timer: null, retries: 0, requestAt: 0,
  lastTrigger: '', lastRequestAt: 0, lastSkip: '', last: null };
function assetAutoEnabled() { return CFG.autoRebuildAssets !== false; }
function assetAutoView() {
  return {
    enabled: assetAutoEnabled(), pending: !!ASSET_AUTO.pending, pendingReason: ASSET_AUTO.pendingReason || '',
    requestAt: ASSET_AUTO.requestAt || 0, lastTrigger: ASSET_AUTO.lastTrigger || '',
    lastRequestAt: ASSET_AUTO.lastRequestAt || 0, lastSkip: ASSET_AUTO.lastSkip || '',
    last: ASSET_AUTO.last || ASSET_HISTORY.find(x => x.trigger === 'auto') || null,
    source: String(process.env.MC_PANEL_AUTO_ASSETS || '').trim() ? '环境变量 MC_PANEL_AUTO_ASSETS' : 'panel.config.json'
  };
}
let jarCache = null;                       // 87 个 jar 的 stat 结果缓存 5 秒（build 状态本身仍实时）
function scanModJars() {
  if (jarCache && Date.now() - jarCache.at < 5000) return jarCache.list;
  const jars = [];
  for (const rel of [[SERVER_DIR ? '服务端' : 'server', path.join(SERVER_DIR, 'mods')]].concat(CLIENT_PACK_MODS.map(p => ['整合包', p]))) {
    const d = rel[1];
    let list = [];
    try { list = fs.readdirSync(d).filter(f => /\.jar$/i.test(f)); } catch (e) {}
    for (const f of list) {
      let mt = 0; try { mt = fs.statSync(path.join(d, f)).mtimeMs; } catch (e) {}
      jars.push({ where: rel[0], f, mt });
    }
  }
  jarCache = { at: Date.now(), list: jars };
  return jars;
}
function assetStatusRaw() {
  watchAssetBuild();
  const m = json(path.join(ASSET_DIR, 'meta.json'), null);
  const builtMs = m && m.built ? Date.parse(m.built) : 0;
  const jars = scanModJars();
  const newer = builtMs ? jars.filter(j => j.mt > builtMs) : [];
  const c = (m && m.counts) || {};
  const lock = assetLockInfo();
  return {
    built: (m && m.built) || null, src: (m && m.src) || null,
    builtAgeMin: builtMs ? Math.round((Date.now() - builtMs) / 60000) : null,
    tex: Object.keys((m && m.tex) || {}).length, cube: Object.keys((m && m.cube) || {}).length,
    cn: Object.keys((m && m.cn) || {}).filter(k => k.includes(':')).length,
    en: Object.keys((m && m.en) || {}).filter(k => k.includes(':')).length,
    noName: Object.keys((m && m.tex) || {}).filter(k => !(m.cn && m.cn[k]) && !(m.en && m.en[k])).length,
    noPic: m ? (m.noPic || []).length : null,
    fake: (c.fakeTex || 0) + (c.fakeCube || 0) + (c.fakeCn || 0),
    jars: jars.length, newer: newer.length, newerList: newer.slice(0, 6).map(j => j.where + '/' + j.f),
    build: ASSET_BUILD,
    auto: assetAutoView(),
    // 面板重启后内存里的 running 没了，但子进程还活着：必须让页面看见"另一轮在跑"，
    // 否则按钮看起来能点，点下去才回一句 busy。
    external: (!ASSET_BUILD.running && lock) ? { pid: lock.pid, at: +lock.at || 0 } : null,
    history: ASSET_HISTORY.slice(0, 6).map(x => ({ at: +x.at || 0, startedAt: +x.startedAt || 0, endedAt: +x.endedAt || 0,
      code: x.code, trigger: x.trigger || 'manual', reason: x.reason || '', duration: +x.duration || 0, counts: x.counts || null }))
  };
}
// 物品库每次重建都会把旧库改名成 item-assets.bak-YYYYMMDD-HHMMSS。库本身不大（1-2 MB），
// 但长期跑会一直堆；这里只列/清这些明确匹配的备份目录，绝不碰当前 item-assets。
const ASSET_BAK_RE = /^item-assets\.bak-\d{8}-\d{6}$/;
// 清理旧库只接受 1-50 的整数：以前 Number('abc')||0 会变成 0，等于把"确认清理"执行成"全删"。
// 0 也不放行 —— 真要全清就先只留 1 个，再手动处理；这条 API 不该提供一键清空。
function assetBackupKeep(v) {
  if (v === undefined || v === null || v === '') return 3;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 50) {
    const e = new Error('keep 要是 1-50 的整数（不传默认保留 3 个）');
    e.badRequest = true;
    throw e;
  }
  return n;
}
// 旧库备份体积缓存：每个备份有 2800+ 个贴图文件，以前每次 GET /api/assetbackups 都同步 dirSize 递归 stat，
// Windows 上一次要十几秒还会把整个面板事件循环卡死。这里改成缓存 + 异步后台统计：请求立刻返回，
// 新备份/改动的目录排进后台队列慢慢量，量完下一次请求就是真实体积。
const ASSET_BAK_SIZES = new Map();     // name -> { mtimeMs, bytes }
const ASSET_BAK_QUEUE = new Set();
let ASSET_BAK_WORKING = false;
function assetBakScanNext() {
  if (ASSET_BAK_WORKING) return;
  const it = ASSET_BAK_QUEUE.values().next();
  if (it.done) return;
  ASSET_BAK_QUEUE.delete(it.value);
  const name = it.value;
  if (!ASSET_BAK_RE.test(name)) { setImmediate(assetBakScanNext); return; }
  const abs = path.join(__dirname, name);
  ASSET_BAK_WORKING = true;
  (async () => {
    let total = 0, mtimeMs = 0;
    try {
      const st = await fs.promises.stat(abs);
      if (!st.isDirectory()) return;
      mtimeMs = st.mtimeMs;
      const stack = [abs];
      while (stack.length) {
        const dir = stack.pop();
        let ents;
        try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { continue; }
        await Promise.all(ents.map(async ent => {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) { stack.push(p); return; }
          if (!ent.isFile()) return;
          try { total += (await fs.promises.stat(p)).size; } catch (e) {}
        }));
      }
      ASSET_BAK_SIZES.set(name, { mtimeMs, bytes: total });
    } catch (e) {}
  })().finally(() => { ASSET_BAK_WORKING = false; setImmediate(assetBakScanNext); });
}
function assetBakSizeOf(name, mtimeMs) {
  const hit = ASSET_BAK_SIZES.get(name);
  if (hit && hit.mtimeMs === mtimeMs) return { bytes: hit.bytes, pending: false };
  if (!ASSET_BAK_QUEUE.has(name)) { ASSET_BAK_QUEUE.add(name); setImmediate(assetBakScanNext); }
  return { bytes: hit ? hit.bytes : 0, pending: true };
}
function assetBackupList() {
  let names = [];
  try { names = fs.readdirSync(__dirname).filter(n => ASSET_BAK_RE.test(n)); } catch (e) {}
  const items = [];
  const seen = new Set();
  for (const name of names) {
    seen.add(name);
    const abs = path.join(__dirname, name);
    try {
      const st = fs.statSync(abs);
      if (!st.isDirectory()) continue;
      const sz = assetBakSizeOf(name, st.mtimeMs);
      items.push({ name, bytes: sz.bytes, pending: sz.pending, at: st.mtimeMs });
    } catch (e) {}
  }
  for (const k of ASSET_BAK_SIZES.keys()) if (!seen.has(k)) ASSET_BAK_SIZES.delete(k);
  items.sort((a, b) => b.name.localeCompare(a.name));     // 目录名里就是时间戳，新的在前
  const total = items.reduce((n, x) => n + (x.bytes > 0 ? x.bytes : 0), 0);
  return { items, pendingSizes: items.some(x => x.pending), totalMB: +(total / 1048576).toFixed(1), diskFreeGB: diskFreeGB(__dirname), keep: 3 };
}
function cleanAssetBackups(keep) {
  const n = assetBackupKeep(keep);
  const list = assetBackupList().items;
  const del = list.slice(n);
  const deleted = [];
  for (const it of del) {
    if (!ASSET_BAK_RE.test(it.name)) continue;
    const abs = path.resolve(__dirname, it.name);
    if (path.dirname(abs) !== path.resolve(__dirname)) continue;   // 双保险：只动 panel 下一层
    try { fs.rmSync(abs, { recursive: true, force: true }); deleted.push(it); }
    catch (e) { audit('err', '清物品库旧备份失败：' + it.name + ' · ' + (e.message || e)); }
  }
  audit('panel', '清理物品库旧备份：保留最近 ' + n + ' 个，删掉 ' + deleted.length + ' 个'
    + (deleted.length ? '（' + deleted.map(x => x.name).join('、') + '）' : ''));
  return { ok: true, keep: n, deleted: deleted.map(x => ({ name: x.name, bytes: x.bytes })),
    kept: list.slice(0, n).map(x => ({ name: x.name, bytes: x.bytes })),
    totalMB: +(deleted.reduce((a, x) => a + (x.bytes > 0 ? x.bytes : 0), 0) / 1048576).toFixed(1) };
}

// 上一轮的子进程还活着吗（面板重启后它不会跟着死，所以必须看锁文件，不能只看内存里的标志）
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }   // EPERM 也算活着
}
function assetLockInfo() {
  try {
    const o = JSON.parse(fs.readFileSync(ASSET_LOCK, 'utf8').replace(/^\uFEFF/, ''));
    if (o && o.pid && pidAlive(o.pid) && Date.now() - (o.at || 0) < ASSET_MAX_MS) return o;
  } catch (e) {}
  return null;
}
// 没有超时的子进程 = 一个永远按不下去的按钮：卡住之后 running 一直是 true，
// 面板除了重启没有任何办法。所以配一个看门狗 + 一个手动中止入口。
function assetLogTail(n) {
  try { return fs.readFileSync(ASSET_LOG, 'utf8').split(/\r?\n/).filter(Boolean).slice(-(n || 12)).join('\n'); }
  catch (e) { return ''; }
}
function assetBuildCounts() {
  const m = json(path.join(ASSET_DIR, 'meta.json'), null);
  if (!m) return null;
  return { tex: Object.keys(m.tex || {}).length, cube: Object.keys(m.cube || {}).length,
    cn: Object.keys(m.cn || {}).filter(k => k.includes(':')).length,
    en: Object.keys(m.en || {}).filter(k => k.includes(':')).length,
    noPic: m.noPic ? m.noPic.length : null, built: m.built || null };
}
// 一轮结束只记一次：看门狗和子进程 exit 可能先后都到，不能让历史里出现两条。
function finishAssetBuild(code, tail) {
  if (!ASSET_BUILD.running) return;
  const endedAt = Date.now();
  ASSET_BUILD.running = false;
  ASSET_BUILD.code = code === 0 ? 0 : (code === null ? -1 : code);
  ASSET_BUILD.endedAt = endedAt;
  if (tail !== undefined && tail !== null) ASSET_BUILD.tail = String(tail);
  else ASSET_BUILD.tail = assetLogTail(12);
  const startedAt = +ASSET_BUILD.startedAt || endedAt;
  const rec = {
    at: endedAt, startedAt, endedAt, code: ASSET_BUILD.code,
    trigger: ASSET_BUILD.trigger || 'manual', reason: ASSET_BUILD.reason || '',
    duration: Math.max(0, Math.round((endedAt - startedAt) / 1000)),
    counts: assetBuildCounts(), tail: String(ASSET_BUILD.tail || '').slice(-1800)
  };
  ASSET_HISTORY = [rec].concat(ASSET_HISTORY).slice(0, ASSET_HISTORY_MAX);
  writeJsonSafe(ASSET_HISTORY_F, ASSET_HISTORY);
  Object.assign(ASSET_BUILD, { duration: rec.duration, counts: rec.counts });
  if (rec.trigger === 'auto') {
    ASSET_AUTO.last = { at: rec.at, code: rec.code, reason: rec.reason, duration: rec.duration, counts: rec.counts };
  }
  audit('panel', '物品库重建' + (rec.trigger === 'auto' ? '（自动·' + rec.reason + '）' : '（手动）') + '结束：'
    + (rec.code === 0 ? '成功' : '失败 code=' + rec.code) + '，用了 ' + rec.duration + ' 秒'
    + (rec.counts ? '，' + rec.counts.tex + ' 个物品 / ' + rec.counts.cn + ' 条中文名' : ''));
}
function watchAssetBuild() {
  if (!ASSET_BUILD.running) return;
  if (Date.now() - ASSET_BUILD.startedAt <= ASSET_MAX_MS) return;
  try { if (ASSET_CHILD) ASSET_CHILD.kill(); } catch (e) {}
  finishAssetBuild(-1, '超过 ' + Math.round(ASSET_MAX_MS / 60000) + ' 分钟没结束，面板已强制中止这一轮（物品库没被改动：新库是先建到 item-assets.new 再整体换目录的）');
  try { fs.unlinkSync(ASSET_LOCK); } catch (e) {}
}
// 自动队列：只保留一个 pending，批量安装 / 连续启停都会合并成"结束之后跑一轮"。
function armAssetAuto(ms) {
  if (ASSET_AUTO.timer) { try { clearTimeout(ASSET_AUTO.timer); } catch (e) {} }
  ASSET_AUTO.timer = setTimeout(() => { ASSET_AUTO.timer = null; runQueuedAssetBuild(); }, Math.max(200, +ms || 1200));
  if (ASSET_AUTO.timer.unref) ASSET_AUTO.timer.unref();
}
function cancelQueuedAssetBuild(why) {
  const was = !!ASSET_AUTO.pending;
  ASSET_AUTO.pending = false; ASSET_AUTO.pendingReason = ''; ASSET_AUTO.retries = 0;
  if (ASSET_AUTO.timer) { try { clearTimeout(ASSET_AUTO.timer); } catch (e) {} ASSET_AUTO.timer = null; }
  if (was) ASSET_AUTO.lastSkip = '已取消排队' + (why ? '：' + why : '');
  return was;
}
function runQueuedAssetBuild() {
  if (!ASSET_AUTO.pending) return;
  if (!assetAutoEnabled()) { cancelQueuedAssetBuild('自动重建已关闭'); return; }
  if (ASSET_BUILD.running) { armAssetAuto(2500); return; }        // 当前这一轮结束会再叫我们
  const lock = assetLockInfo();
  if (lock) {
    // 另一轮在跑（面板重启前起的，或另一个面板进程）：等它结束再补，最多等 15 分钟。
    ASSET_AUTO.retries = (+ASSET_AUTO.retries || 0) + 1;
    if (ASSET_AUTO.retries > 180) { cancelQueuedAssetBuild('另一轮重建 ' + Math.round(ASSET_MAX_MS / 60000) + ' 分钟还没结束'); return; }
    armAssetAuto(5000); return;
  }
  const reason = ASSET_AUTO.pendingReason || '模组变动';
  ASSET_AUTO.pending = false; ASSET_AUTO.pendingReason = ''; ASSET_AUTO.retries = 0;
  const r = startAssetBuild({ trigger: 'auto', reason });
  if (r && (r.error || r.busy)) {
    ASSET_AUTO.last = { at: Date.now(), code: -1, reason, duration: 0, counts: null, error: r.error || '已有一轮在跑' };
    ASSET_AUTO.lastSkip = '自动重建没起来：' + (r.error || '已有一轮在跑');
  }
}
// 装完 / 回滚 / 删除 / 启停模组后调用。返回值给接口一起回给页面，前端据此提示。
function scheduleAssetRebuild(reason) {
  const why = String(reason || '模组变动').slice(0, 80);
  ASSET_AUTO.lastTrigger = why; ASSET_AUTO.lastRequestAt = Date.now();
  if (!assetAutoEnabled()) {
    ASSET_AUTO.lastSkip = '自动重建已关闭（' + why + '）';
    return { enabled: false, skipped: 'autoRebuildAssets=false', note: '装完模组自动重建已关闭；要更新物品库请手动点「重建物品库」' };
  }
  if (!SERVER_DIR) {
    ASSET_AUTO.lastSkip = '没有服务端目录';
    return { enabled: true, skipped: 'no-server', note: '没有服务端目录，没法自动重建物品库' };
  }
  ASSET_AUTO.pending = true; ASSET_AUTO.pendingReason = why; ASSET_AUTO.requestAt = Date.now();
  ASSET_AUTO.lastSkip = '';
  if (ASSET_BUILD.running) {
    return { enabled: true, queued: true, note: '物品库正在重建，这一轮结束后会自动再跑一次（只排一次）' };
  }
  const lock = assetLockInfo();
  if (lock) {
    armAssetAuto(5000);
    return { enabled: true, queued: true, note: '另一轮重建在跑（pid ' + lock.pid + '），结束后会自动补一次' };
  }
  armAssetAuto(1200);
  return { enabled: true, scheduled: true, note: '装完模组，物品库会在后台自动重建一次（约 2-4 分钟）' };
}
function startAssetBuild(opts) {
  opts = opts || {};
  watchAssetBuild();
  if (ASSET_BUILD.running) return { busy: true };
  const lock = assetLockInfo();
  if (lock) return { busy: true, error: '有一轮重建在跑（pid ' + lock.pid + '，不是本面板起的），等它结束或去任务管理器结束那个 node 进程' };
  const now = Date.now();
  const trigger = opts.trigger === 'auto' ? 'auto' : 'manual';
  const reason = String(opts.reason || (trigger === 'auto' ? '模组变动' : '手动触发')).slice(0, 120);
  ASSET_BUILD = { running: true, at: now, code: null, startedAt: now, endedAt: 0, tail: '',
    trigger, reason, duration: 0, counts: null };
  let out = null;
  try {
    // 日志只留最近一轮的上下文：旧版一直 append，跑几十次之后 open/read 都变慢。
    try { if (fs.statSync(ASSET_LOG).size > 2 * 1024 * 1024) fs.writeFileSync(ASSET_LOG, ''); } catch (e) {}
    out = fs.openSync(ASSET_LOG, 'a');
    fs.appendFileSync(ASSET_LOG, '\n==== ' + new Date().toISOString() + ' 开始重建物品库（' + (trigger === 'auto' ? '自动：' + reason : '手动') + '） ====\n');
  } catch (e) {}
  try {
    const args = [path.join(__dirname, 'build-item-assets.js')];
    // 面板可能是用 --server 起的，而 build-item-assets.js 只读配置文件；不把当前目录传下去，
    // 自动/手动重建都会去扫配置里那台旧服（切服后表现为"重建了但物品还是旧的"）。
    if (SERVER_DIR) args.push('--server', SERVER_DIR);
    const child = cp.spawn(process.execPath, args,
      { cwd: __dirname, windowsHide: true, stdio: out === null ? 'ignore' : ['ignore', out, out] });
    ASSET_CHILD = child;
    try { fs.writeFileSync(ASSET_LOCK, JSON.stringify({ pid: child.pid, at: Date.now() })); } catch (e) {}
    child.on('error', e => {
      finishAssetBuild(-1, String(e.message || e));
      ASSET_CHILD = null; try { fs.unlinkSync(ASSET_LOCK); } catch (e2) {}
    });
    child.on('exit', code => {
      if (ASSET_BUILD.running) finishAssetBuild(code === null ? -1 : code);
      ASSET_CHILD = null; jarCache = null;
      memoClear('itemmeta');
      try { fs.unlinkSync(ASSET_LOCK); } catch (e) {}
      if (out !== null) { try { fs.closeSync(out); } catch (e) {} }
      if (ASSET_AUTO.pending && assetAutoEnabled()) armAssetAuto(1500);
    });
  } catch (e) {
    if (out !== null) { try { fs.closeSync(out); } catch (e2) {} }
    finishAssetBuild(-1, String(e.message));
    return { error: '起不了子进程：' + e.message };
  }
  return { started: true, pid: ASSET_CHILD.pid, trigger, reason };
}
function cancelAssetBuild() {
  if (!ASSET_BUILD.running || !ASSET_CHILD) {
    if (cancelQueuedAssetBuild('用户中止')) return { ok: true, cancelled: 'queued', note: '已取消排队中的自动重建（还没有开始跑）' };
    return { ok: false, error: '现在没有正在跑的重建' };
  }
  // 用户点"中止这一轮"时，也把排队中的下一轮一起取消；否则页面说停了，1 秒后又自己起来。
  cancelQueuedAssetBuild('用户中止这一轮');
  const pid = ASSET_CHILD.pid;
  try { ASSET_CHILD.kill(); } catch (e) { return { ok: false, error: '中止失败：' + e.message }; }
  return { ok: true, pid };
}

function rateLimited(ip, pathname, method) {  const now = Date.now();
  const b = rlBucket(ip);
  // 1) 每个来源：10 秒滑动窗口（GET 宽松、POST 收紧）
  const kind = method === 'POST' ? 'post' : 'get';
  const arr = b[kind] = b[kind].filter(t => now - t < 10000);
  if (arr.length >= (kind === 'post' ? 40 : 150)) {
    audit('deny', 'API 请求过于频繁（' + kind + '，来自 ' + ip + '），已限流');
    return '整体请求过于频繁（10 秒内超过 ' + (kind === 'post' ? 40 : 150) + ' 次）';
  }
  arr.push(now);
  if (method !== 'POST') {
    const limit = READ_LIMITS[pathname];
    if (!limit) return '';
    const r = b.read[pathname] || (b.read[pathname] = []);
    while (r.length && now - r[0] > 60000) r.shift();
    if (r.length >= limit) {
      audit('deny', '读操作限流：' + pathname + ' 一分钟内超过 ' + limit + ' 次（来自 ' + ip + '）');
      return pathname + ' 一分钟内的次数已经超过 ' + limit + ' 次';
    }
    r.push(now);
    return '';
  }
  // 2) 每个来源 × 每个接口：每分钟上限
  const per = WRITE_LIMITS[pathname] || WRITE_LIMITS.default;
  const w = b.write[pathname] || (b.write[pathname] = []);
  while (w.length && now - w[0] > 60000) w.shift();
  if (w.length >= per) {
    audit('deny', '写操作限流：' + pathname + ' 一分钟内超过 ' + per + ' 次（来自 ' + ip + '）');
    return pathname + ' 一分钟内的次数已经超过 ' + per + ' 次';
  }
  w.push(now);
  return '';
}
// 未授权流量分两类计数，而且都必须**按来源 IP 分桶**。
// 上一版是全局的、还把"压根没带凭据的请求"也算进去：任何人（未登录页面自己的轮询、
// 我那 15 条免令牌探针都算）一分钟凑够 30 条，就能让面板对**所有人**闭嘴 60 秒 ——
// 那是现成的拒绝服务放大器，而且让安全闸门间歇性跳过（会跳过的闸门等于没闸门）。
// 现在：带错凭据 = 猜令牌的信号，30 次/分钟就锁这个来源 60 秒；不带凭据 = 正常浏览状态，
// 阈值放宽到 300 次/分钟（浏览器登录页根本不发轮询，量到不了），超限也只锁这个 IP。
const NT_BAD = new Map(), NT_ANON = new Map(), NT_LOCK = new Map();
const NT_WIN = 60000, NT_BAD_MAX = 30, NT_ANON_MAX = 300, NT_LOCK_MS = 60000, NT_IP_MAX = 4096;
function tooManyDenied(ip, hasCredential) {
  const now = Date.now();
  const until = NT_LOCK.get(ip);
  if (until !== undefined) {
    if (now < until) return true;
    NT_LOCK.delete(ip);
  }
  // 伪造源地址可以造出无穷多个键，所以接近上限就把过期条目一次性扫掉（面板并发极低，扫表不构成开销）
  if (NT_BAD.size > NT_IP_MAX || NT_ANON.size > NT_IP_MAX || NT_LOCK.size > NT_IP_MAX) {
    for (const [k, v] of NT_BAD) if (!v.some(t => now - t < NT_WIN)) NT_BAD.delete(k);
    for (const [k, v] of NT_ANON) if (!v.some(t => now - t < NT_WIN)) NT_ANON.delete(k);
    for (const [k, v] of NT_LOCK) if (now >= v) NT_LOCK.delete(k);
  }
  const map = hasCredential ? NT_BAD : NT_ANON;
  const max = hasCredential ? NT_BAD_MAX : NT_ANON_MAX;
  const arr = (map.get(ip) || []).filter(t => now - t < NT_WIN);
  arr.push(now); map.set(ip, arr);
  if (arr.length >= max) {
    NT_LOCK.set(ip, now + NT_LOCK_MS); map.delete(ip);
    audit('deny', (hasCredential ? '令牌错误' : '不带凭据请求') + '次数过多（来自 ' + ip + '），该来源暂停 60 秒');
    return true;
  }
  return false;
}
// 令牌比较用恒定时间，避免理论上的计时侧信道（两个令牌都是 128 位随机值，这里再收一道口子）。
function tokenEq(a, b) {
  const x = Buffer.from(String(a == null ? '' : a)), y = Buffer.from(String(b == null ? '' : b));
  if (x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch (e) { return false; }
}

// ==================== 登录：管理员密码 + 会话 ====================
// 开源给别人用，就不能再玩"令牌写死在首页 HTML 里"那一套：
// 谁能在浏览器里打开这个端口，谁就等于拿到全部管理权。改成真正的登录 ——
// 密码只以 scrypt 派生值落盘（不可逆），登录后发一个 HttpOnly / SameSite=Strict 的会话 cookie。
// 原来的随机令牌保留给脚本和命令行（MC_PANEL_TOKEN 可以固定它），但它**不再出现在未登录的页面里**。
const AUTH_F = path.join(__dirname, 'panel.auth.json');
const SESSIONS = new Map();                 // sid -> {exp, epoch}
// 会话必须能被"另一个进程"吊销：--reset-password 是在第二个 node 进程里跑的，
// 它清不掉正在监听的那个面板的内存 Map —— 实测过：换完密码，攻击者手里的旧 Cookie 照样能用（http=200）。
// 所以给会话绑一个"密码文件版本"= panel.auth.json 的 mtime+大小：谁改了密码（不管在哪个进程里改），
// 所有进程里的旧会话下一次请求就作废。这里绝不加时间缓存 —— 加过，2 秒缓存把吊销拖成了 2 秒空窗，
// 真机上旧 Cookie 照样打进 /api/status 拿 200。一次 stat 换吊销即时，值。
// 把敏感文件权限收紧到「只本机 owner + 本地管理员 + SYSTEM 能读」。
// 关键坑：Windows 上 fs.chmodSync(0o600) 其实**没用**——它只能改 owner 那几位 DACL，文件从父目录继承的
// BUILTIN\Users:(RX) / Authenticated Users:(M) 这类 ACE 它动不了，于是 panel.token / server.properties（含 rcon 密码）
// / panel.auth.json（密码哈希）落到任意本地用户可读，等于把管理员令牌和 RCON 密码敞开给同机的其他账户。
// 所以 Windows 这边必须走 icacls：能拿到当前跑面板的身份(whoami)就用 /inheritance:r 重设 ACL（去掉继承项、只授权 owner+管理员+SYSTEM），
// 拿不到身份就保守地 /inheritance:d 保留现有显式 ACE 再删掉那两个“所有人可读”的组——无论如何不锁死面板自己。
function lockFile(f) {
  if (!f || !fs.existsSync(f)) return;
  if (process.platform !== 'win32') { try { fs.chmodSync(f, 0o600); } catch (e) {} return; }
  try {
    // 当前用户的身份用 **SID** 而不是 whoami 的名字：名字在中文用户名/中文系统上会被
    // execFileSync 的 utf8 解码搞成乱码（whoami 输出是 OEM 代码页），grant 一条乱码 ACE 直接失败；
    // SID 是纯 ASCII 且 locale 无关。`whoami /user` 里那串 S-1-5-… 就是它。
    // **必须用绝对路径**：从 Git Bash 启动面板时 PATH 里 /usr/bin 在前，
    // 裸 `whoami` 会解析到 Unix 版（实测它把 /user 当多余参数直接报错）——System32 的才是 Windows 版。
    // SID 在进程生命周期内不会变：缓存到 lockFile._sid，启动时四个敏感文件各锁一遍只查一次 whoami
    // （每次 spawn 在本机实测要 1 秒级，重复查 4 次就是十几秒的启动卡顿）。
    let sid = lockFile._sid || '';
    if (!sid) {
      try {
        const whoExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
        const out = cp.execFileSync(whoExe, ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8', timeout: 8000 });
        const m = String(out).match(/S-1-5-\d+(?:-\d+)*/);
        if (m) { sid = '*' + m[0]; lockFile._sid = sid; }   // icacls 的 SID 形式要带星号前缀
      } catch (e) {}
    }
    const grants = ['*S-1-5-32-544:(F)', '*S-1-5-18:(F)'];   // 本地 Administrators 组、SYSTEM（SID 写法，locale 无关）
    if (sid) {
      cp.execFileSync('icacls', [f, '/inheritance:r', '/grant:r'].concat(grants).concat([sid + ':(F)']), { windowsHide: true, timeout: 8000 });
    } else {
      // 兜底分支同样用 SID：中文/其它 locale 上这些组的**名字**可能不存在（icacls 找不到就报错，
      // 会被下面的 catch 吞成一条 warn —— 等于"收紧失败但看起来只是警告"，文件照样人人可读）
      cp.execFileSync('icacls', [f, '/inheritance:d'], { windowsHide: true, timeout: 8000 });
      cp.execFileSync('icacls', [f, '/remove:g', '*S-1-5-32-545', '*S-1-5-11'], { windowsHide: true, timeout: 8000 });  // Users、Authenticated Users
    }
  } catch (e) { try { audit('warn', '收紧 ' + f + ' 权限失败：' + e.message); } catch (e2) {} }
}
// 启动时给多个敏感文件收紧权限不能走同步 spawn：本机实测每个 icacls/whoami 要 1 秒级，
// 在 listen 回调里同步跑 4 个文件会把整个面板冻十几秒才回第一个请求。这里用异步子进程排队做，
// 服务可以立刻监听；SID 缓存与同步 lockFile 共用，失败只记 warn，不拦启动。
function execFileQuiet(cmd, args) {
  return new Promise(resolve => {
    try {
      cp.execFile(cmd, args, { windowsHide: true, encoding: 'utf8', timeout: 8000 }, (err, so) => resolve({ err, out: String(so || '') }));
    } catch (e) { resolve({ err: e, out: '' }); }
  });
}
function lockFilesAsync(files) {
  const list = (Array.isArray(files) ? files : [files]).filter(f => f && fs.existsSync(f));
  if (!list.length) return Promise.resolve();
  if (process.platform !== 'win32') {
    for (const f of list) { try { fs.chmodSync(f, 0o600); } catch (e) {} }
    return Promise.resolve();
  }
  const run = async () => {
    let sid = lockFile._sid || '';
    if (!sid) {
      try {
        const whoExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
        const r = await execFileQuiet(whoExe, ['/user', '/fo', 'csv', '/nh']);
        const m = !r.err && String(r.out).match(/S-1-5-\d+(?:-\d+)*/);
        if (m) { sid = '*' + m[0]; lockFile._sid = sid; }
      } catch (e) {}
    }
    const grants = ['*S-1-5-32-544:(F)', '*S-1-5-18:(F)'];
    for (const f of list) {
      if (!fs.existsSync(f)) continue;
      try {
        let r;
        if (sid) r = await execFileQuiet('icacls', [f, '/inheritance:r', '/grant:r'].concat(grants).concat([sid + ':(F)']));
        else {
          r = await execFileQuiet('icacls', [f, '/inheritance:d']);
          if (!r.err) r = await execFileQuiet('icacls', [f, '/remove:g', '*S-1-5-32-545', '*S-1-5-11']);
        }
        if (r && r.err) { try { audit('warn', '收紧 ' + f + ' 权限失败：' + (r.err.message || r.err)); } catch (e2) {} }
      } catch (e) {}
    }
  };
  const prev = lockFile._queue || Promise.resolve();
  lockFile._queue = prev.then(run, run).catch(() => {});
  return lockFile._queue;
}
function authEpochNow() {
  try { const s = fs.statSync(AUTH_F); return s.mtimeMs + ':' + s.size; } catch (e) { return 'none'; }
}
const SESSION_MS = 12 * 3600 * 1000;        // 12 小时不动就掉线，动一下自动续
const LOGIN_MAX_FAIL = 8, LOGIN_LOCK_MS = 10 * 60000;
const loginFail = new Map();                // ip -> {n, until}
function hashPw(pw, salt) {
  return crypto.scryptSync(String(pw), Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function authInfo() {
  const a = json(AUTH_F, null);
  return a && typeof a.h === 'string' && typeof a.k === 'string' ? a : null;
}
// 没设过密码 = 面板处于"首次设置"模式：只开放设置密码这一个动作
function setupNeeded() { return !authInfo() && !(process.env.MC_PANEL_PASSWORD || ''); }
function pwProblem(pw) {
  const s = String(pw || '');
  if (s.length < 10) return '密码至少 10 位';
  if (s.length > 200) return '密码太长了';
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) return '要同时包含字母和数字';
  if (/^(.)\1{3,}|0123456789|abcdefghij/i.test(s)) return '太规律了（重复字符或顺子）';
  return '';
}
function writeAuth(pw, via) {
  const k = crypto.randomBytes(16).toString('hex');
  const body = JSON.stringify({ v: 1, alg: 'scrypt:N16384,r8,p1', k, h: hashPw(pw, k), at: new Date().toISOString(), via: via || 'setup' });
  const tmp = AUTH_F + '.tmp';
  fs.writeFileSync(tmp, body);
  lockFile(tmp);
  fs.renameSync(tmp, AUTH_F);
}
function checkPw(pw) {
  const a = authInfo(); if (!a) return false;
  const h = hashPw(pw, a.k);
  try { return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(String(a.h), 'hex')); } catch (e) { return false; }
}
function cookieVal(req, name) {
  const h = String(req.headers.cookie || '');
  for (const part of h.split(';')) {
    const i = part.indexOf('='); if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      // 畸形百分号转义（Cookie: mcpanel_sid=%）会让 decodeURIComponent 抛 URIError。
      // 这一行在鉴权闸之前执行，抛出去就是"请求永远不回包 + 一条未处理拒绝"，必须就地吞掉。
      try { return decodeURIComponent(part.slice(i + 1).trim()); }
      catch (e) { return ''; }
    }
  }
  return '';
}
function newSession(req) {
  const sid = crypto.randomBytes(48).toString('base64url');   // 384 bit：给 Grover 留出与经典 192 bit 同级的余量
  SESSIONS.set(sid, { exp: Date.now() + SESSION_MS, epoch: authEpochNow() });
  if (SESSIONS.size > 500) { const now = Date.now(); for (const [k, v] of SESSIONS) if (v.exp < now) SESSIONS.delete(k); }
  return 'mcpanel_sid=' + sid + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(SESSION_MS / 1000);
}
function sessionOk(req) {
  const sid = cookieVal(req, 'mcpanel_sid'); if (!sid) return false;
  const s = SESSIONS.get(sid); if (!s) return false;
  if (Date.now() > s.exp) { SESSIONS.delete(sid); return false; }
  if (authEpochNow() !== s.epoch) { SESSIONS.delete(sid); return false; }   // 密码被改过（含别的进程改的）
  s.exp = Date.now() + SESSION_MS;                                          // 滑动过期：在用就不掉线
  return true;
}
function dropSession(req) { const sid = cookieVal(req, 'mcpanel_sid'); if (sid) SESSIONS.delete(sid); }
function clientIp(req) { return String(req.socket && req.socket.remoteAddress || '?'); }
function isLoopback(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  return s === '127.0.0.1' || s === '::1' || s === 'localhost' || s.startsWith('127.');
}
function loginGuarded(ip) {
  const r = loginFail.get(ip);
  if (!r) return 0;
  if (r.until && Date.now() < r.until) return Math.ceil((r.until - Date.now()) / 1000);
  if (r.until) loginFail.delete(ip);
  return 0;
}
function loginFailNote(ip) {
  const r = loginFail.get(ip) || { n: 0, until: 0 };
  r.n++;
  if (r.n >= LOGIN_MAX_FAIL) { r.until = Date.now() + LOGIN_LOCK_MS; r.n = 0; }
  loginFail.set(ip, r);
  return r.until ? Math.round(LOGIN_LOCK_MS / 60000) : 0;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of SESSIONS) if (v.exp < now) SESSIONS.delete(k);
  for (const [k, v] of loginFail) if (v.until && v.until < now) loginFail.delete(k);
}, 600000).unref();

// 只允许编辑这些配置文件
const CONFIG_TOP_FILES = ['server.properties', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json'];
const CONFIG_TEXT_RE = /\.(toml|json5|json|properties|conf|cfg|yacon)$/i;
// 配置文件列表与内容搜索共用同一份枚举：两边允许的路径必须一致，否则搜得到却打不开。
// 符号链接/刚被删掉的文件逐个跳过，别让一个坏条目打断整个目录。
function listConfigEntries() {
  const out = [];
  const walk = (d, rel) => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) { walk(path.join(d, e.name), r); continue; }
    if (!e.isFile() || !CONFIG_TEXT_RE.test(e.name)) continue;
    try { const st = fs.lstatSync(path.join(d, e.name)); if (st.isFile()) out.push({ rel: 'config/' + r, abs: path.join(d, e.name), size: st.size, mtime: st.mtimeMs }); } catch (e2) {}
  } } catch (err) {} };
  walk(path.join(SERVER_DIR, 'config'), '');
  for (const f of CONFIG_TOP_FILES) {
    const p = path.join(SERVER_DIR, f);
    try { const st = fs.lstatSync(p); if (st.isFile()) out.push({ rel: f, abs: p, size: st.size, mtime: st.mtimeMs }); } catch (e) {}
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}
// ==================== 玩家备注（只存在面板里，不进存档） ====================
const NOTES_F = path.join(__dirname, 'player-notes.json');
let PLAYER_NOTES = Object.create(null);
const PNOTE_RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
function loadPlayerNotes() {
  const raw = json(NOTES_F, {});
  const out = Object.create(null);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const name = safeName(v.name || k);
      if (!name) continue;
      const key = name.toLowerCase();
      if (PNOTE_RESERVED.has(key)) continue;
      let note = '';
      if (typeof v.note === 'string') note = v.note.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 300);
      const tags = [];
      if (Array.isArray(v.tags)) for (const t of v.tags) {
        if (typeof t !== 'string') continue;
        const tt = t.trim();
        if (!tt || tt.length > 12 || /[\x00-\x1f\x7f]/.test(tt) || tags.includes(tt)) continue;
        tags.push(tt);
        if (tags.length >= 5) break;
      }
      if (!note && !tags.length) continue;
      out[key] = { name, note, tags, updatedAt: Number.isFinite(+v.updatedAt) && +v.updatedAt > 0 ? +v.updatedAt : 0 };
    }
  }
  PLAYER_NOTES = out;
}
function listPlayerNotes() {
  return Object.keys(PLAYER_NOTES).map(k => ({
    key: k, name: PLAYER_NOTES[k].name, note: PLAYER_NOTES[k].note,
    tags: PLAYER_NOTES[k].tags.slice(), updatedAt: PLAYER_NOTES[k].updatedAt
  })).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.name.localeCompare(b.name));
}
function parsePlayerNoteInput(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: '每条备注必须是对象' };
  const nm = safeName(v.name);
  if (!nm) return { error: '玩家名只能是 2-16 位字母、数字或下划线' };
  const key = nm.toLowerCase();
  if (PNOTE_RESERVED.has(key)) return { error: '这个保留键不能当玩家名' };
  if (v.note !== undefined && typeof v.note !== 'string') return { error: '备注要是文本' };
  const rawNote = String(v.note === undefined ? '' : v.note).replace(/\r\n?/g, '\n');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawNote)) return { error: '备注里不能有控制字符' };
  const note = rawNote.trim();
  if (note.length > 300) return { error: '备注最多 300 个字符' };
  const tags = [];
  if (v.tags !== undefined) {
    if (!Array.isArray(v.tags)) return { error: 'tags 要是字符串数组' };
    if (v.tags.length > 20) return { error: '标签太多（最多 5 个）' };
    for (const rawTag of v.tags) {
      if (typeof rawTag !== 'string') return { error: '标签必须是字符串' };
      const t = rawTag.trim();
      if (!t) continue;
      if (t.length > 12) return { error: '单个标签最多 12 个字符' };
      if (/[\x00-\x1f\x7f]/.test(t)) return { error: '标签里不能有换行或控制字符' };
      if (!tags.includes(t)) tags.push(t);
    }
  }
  if (tags.length > 5) return { error: '最多 5 个标签' };
  if (!note && !tags.length) return { error: '备注和标签至少要填一项（要删除请点删除）' };
  return { name: nm, key, note, tags };
}
loadPlayerNotes();
function safeConfigPath(rel) {
  const r = String(rel || '');
  if (!r || r.includes('\0')) return null;
  const abs = path.resolve(SERVER_DIR, r);
  const okDir = path.resolve(SERVER_DIR, 'config');
  const okFiles = ['server.properties', 'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json']
    .map(f => path.join(SERVER_DIR, f));
  if (!(okFiles.includes(abs) || abs.startsWith(okDir + path.sep))) return null;
  // Windows 的 junction / 符号链接可以让 config\ 里的一个"文件"指到盘上任何地方，
  // 所以再按真实路径判一次：已存在的按 realpath 判；不存在的"新建配置"按**父目录真实路径**判。
  // 以前 realpath 一抛异常就无条件放行 —— 可一个指向目录外的悬空符号链接同样让 realpath 抛 ENOENT，
  // 随后 writeFileSync 顺着它就把文件建到了盘上任意位置。
  const realDir = (() => { try { return fs.realpathSync(okDir); } catch (e) { return ''; } })();
  const realFiles = okFiles.map(f => { try { return fs.realpathSync(f); } catch (e) { return ''; } });
  const inOk = real => !!real && (realFiles.includes(real) || (realDir && (real === realDir || real.startsWith(realDir + path.sep))));
  let exists = fs.existsSync(abs);
  if (!exists) { try { fs.lstatSync(abs); exists = true; } catch (e) {} }   // 悬空链接：exists 为 false，但 lstat 看得到
  if (exists) {
    let real = '';
    try { real = fs.realpathSync(abs); } catch (e) { return null; }   // 读不穿（悬空链接等）一律拒
    return inOk(real) ? abs : null;
  }
  if (!realDir) return abs;   // 连 config 目录本身都还没有：按老规则放行（写入路由还会再查父目录必须存在）
  let realParent = '';
  try { realParent = fs.realpathSync(path.dirname(abs)); } catch (e) { return null; }
  if (!(realParent === realDir || realParent.startsWith(realDir + path.sep))) return null;
  return inOk(path.join(realParent, path.basename(abs))) ? abs : null;
}

// 首页模板里的标题来自 panel.config.json，属于"用户可改的文本"，不能直接拼进 HTML。
// 以前 title 写成 `</title><script>…` 就是存储型 XSS；写成带 `$&` 的字符串还会被 String.replace
// 当成替换模式展开。两个出口分开：HTML 用实体，JS 字符串用 JSON + <>& / U+2028/2029 转义
// （后者还防 `</script>` 提前闭合内联脚本）。
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function jsStr(s) {
  return JSON.stringify(String(s == null ? '' : s))
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, type, extra) => {
    const hdr = Object.assign({ 'Content-Type': (type || 'application/json') + '; charset=utf-8', 'Cache-Control': 'no-store' }, SEC_HEADERS, extra || {});
    const txt = typeof body === 'string' ? body : JSON.stringify(body);
    // 大响应一律 gzip：/api/itemmeta 是几百 KB 的物品库、/api/feed 和实时日志一次能回几十 KB，
    // 本机回环虽然不慢，但下载和浏览器内存都被砍掉八成（实测 meta 600KB → 108KB）。
    const gz = txt.length >= 1500 && /gzip/.test(String(req.headers['accept-encoding'] || ''));
    if (!gz) { res.writeHead(code, hdr); return res.end(txt); }
    hdr['Content-Encoding'] = 'gzip'; hdr['Vary'] = 'Accept-Encoding';
    zlib.gzip(txt, (e, buf) => {
      if (res.writableEnded) return;
      if (e) { delete hdr['Content-Encoding']; res.writeHead(code, hdr); return res.end(txt); }
      res.writeHead(code, hdr); res.end(buf);
    });
  };
  // Host 名大小写不敏感，FQDN 尾点等价；反代也常把端口省掉。以前大写/尾点直接 403。
  const hostHdr = String(req.headers.host || '').trim().toLowerCase().replace(/\.(?=:\d+$|$)/, '');
  if (!ALLOW_HOST.has(hostHdr)) return send(403, 'forbidden', 'text/plain');
  // 绝对形式的畸形请求目标（如 `GET http://[ HTTP/1.1`）会让 URL 构造函数抛 TypeError；
  // 这一句在 try 之外，抛出去同样是"不回包 + 未处理拒绝"，所以单独兜住。
  let u;
  try { u = new URL(req.url, 'http://x'); }
  catch (e) { return send(400, 'bad request', 'text/plain'); }
  const IP = clientIp(req);            // 所有计数/限流桶的键；只取 socket 地址，不信任何可伪造的头
  // 子路径部署（basePath）：**必须在任何路由之前**把前缀剥掉。只认"整段前缀 + /"，
  // 免得 `/mcpanelx/api/status` 也被当成 `/mcpanel` 剥掉（那等于多开了一扇门）。
  // 没带前缀的请求**照旧放行**，不是 404 —— 反向代理有两种写法：`proxy_pass ...:8899/;`（带斜杠，前缀被剥掉，
  // 面板收到的就是 `/api/...`）和 `proxy_pass ...:8899;`（不带斜杠，前缀原样转过来）。
  // 前一档根本看不见这个前缀，所以"配了 basePath 就拒掉裸路径"会把第一种装法整个弄成 404。
  const BP = CFG.basePath || '';
  if (BP) {
    if (u.pathname === BP || u.pathname === BP + '/') u.pathname = '/';
    else if (u.pathname.startsWith(BP + '/')) u.pathname = u.pathname.slice(BP.length);
  }
  // 浏览器的跨站请求一定带 Origin；非浏览器工具不带，所以只拒绝"带了且不是我们自己"的。
  // Referer 是完整 URL，要先把路径切掉再比 origin。
  const raw = req.headers.origin || req.headers.referer || '';
  if (!originAllowed(raw)) {
    audit('deny', '拒绝跨站来源: ' + String(raw).slice(0, 80) + ' ' + u.pathname);
    return send(403, { error: '来源不被允许' });
  }

  const AUTHED = tokenEq(req.headers['x-panel-token'], TOKEN) || sessionOk(req);
  if (u.pathname === '/' || u.pathname === '/index.html') {
    // 页面本身不含任何机密（令牌槽位一律填空），未登录也能拿到 —— 前端第一件事是问 /api/whoami，
    // 没登录就只渲染登录/首次设置那一屏，其他接口全部 401，看不到任何服务器数据。
    let page = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8')
      .replace(/__PANEL_TOKEN__/g, '').replace(/__PANEL_VERSION__/g, () => VERSION)
      .replace(/__PANEL_TITLE__/g, () => escHtml(CFG.title))
      .replace(/__PANEL_TITLE_JS__/g, () => jsStr(CFG.title))
      .replace(/__PANEL_KIND__/g, () => escHtml(KIND.label));
    return send(200, page, 'text/html');
  }
  // 物品贴图：内容是 Mojang 公开的材质，不含任何服务器机密，所以不要求令牌 —— 浏览器给 <img> 发不了自定义头。
  // 文件名严格白名单，只可能是 panel/item-assets/tex 下那一个目录里的 png。
  if (u.pathname.startsWith('/tex/')) {
    if (assetLimited(IP)) return send(429, { error: 'too many' }, 'text/plain');
    let f = '';
    try { f = decodeURIComponent(u.pathname.slice(5)); } catch (e) { return send(400, { error: '地址编码不合法' }, 'text/plain'); }
    if (!/^[a-z0-9_-]{1,90}\.png$/i.test(f)) return send(400, { error: 'bad name' }, 'text/plain');
    const p = path.join(ASSET_DIR, 'tex', f);
    if (path.dirname(p) !== path.join(ASSET_DIR, 'tex') || !fs.existsSync(p)) return send(404, { error: 'no such texture' }, 'text/plain');
    res.writeHead(200, Object.assign({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800, immutable', 'Cross-Origin-Resource-Policy': 'same-origin' }, SEC_HEADERS));
    return res.end(fs.readFileSync(p));
  }
  if (u.pathname === '/api/itemmeta') {
    if (assetLimited(IP)) return send(429, { error: '请求过于频繁' });
    // 重新抽过贴图后不想再吃一小时的旧缓存：带 ETag 的协商缓存，没变就 304（几百 KB 只走头部）。
    // META_VER 是出口裁剪逻辑的版本号 —— 只按文件 mtime 算的话，改了裁剪规则浏览器还会拿旧缓存
    // （实测：裁剪上线后浏览器仍拿到 6116 个键）。改裁剪逻辑就把这个号 +1。
    let st = { mtimeMs: 0, size: 0 };
    try { st = fs.statSync(path.join(ASSET_DIR, 'meta.json')); } catch (e) {}
    const tag = 'W/"' + Math.round(st.mtimeMs) + '-' + st.size + '-v' + META_VER + '"';
    if ((req.headers['if-none-match'] || '') === tag) { res.writeHead(304, Object.assign({ 'ETag': tag }, SEC_HEADERS)); return res.end(); }
    const m = JSON.stringify(itemMeta());
    const hdr = Object.assign({
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'ETag': tag
    }, SEC_HEADERS);
    if (!/gzip/.test(String(req.headers['accept-encoding'] || ''))) { res.writeHead(200, hdr); return res.end(m); }
    hdr['Content-Encoding'] = 'gzip'; hdr['Vary'] = 'Accept-Encoding';
    zlib.gzip(m, (e, buf) => {
      if (res.writableEnded) return;
      if (e) { delete hdr['Content-Encoding']; res.writeHead(200, hdr); return res.end(m); }
      res.writeHead(200, hdr); res.end(buf);
    });
    return;
  }
  // ---------- 登录 / 首次设置 / 登出 ----------
  // 这三条必须在鉴权闸之前（它们就是鉴权本身），所以每一条都单独守住自己能做的最小动作：
  // whoami 只回"有没有登录、要不要设密码"，login/setup 只吃密码，logout 只清自己的会话。
  if (u.pathname === '/api/whoami') {
    return send(200, {
      version: VERSION, authed: AUTHED, setup: setupNeeded(), title: CFG.title,
      kind: KIND.kind, kindLabel: KIND.label, rconWay: KIND.rcon, proxy: !!KIND.proxy,
      serverFound: !!SERVER_DIR && hasWorld(SERVER_DIR),
      // 未登录只给目录名，不给绝对路径；deploy 里有 execPath/cwd/__filename，同理只在登录后给。
      serverDir: AUTHED ? (SERVER_DIR || '') : (SERVER_DIR ? path.basename(SERVER_DIR) : ''),
      // 代理端没有世界：目录本身指对了就算"找到了"，引导文案按 proxy 分支说话
      dirFound: !!SERVER_DIR,
      host: CFG.host, port: CFG.port, base: CFG.basePath || '',
      // 装在哪套目录里：给自检核对"我打的这套面板就是我待着的这套"（隔壁实例会被写坏）。
      // 只在登录后给 —— 未登录的探测不该拿到本机绝对路径。
      panelDir: AUTHED ? __dirname : '',
      deploy: AUTHED ? detectDeploy() : null            // 3.15：面板自己的部署形态（容器/子路径/监听面），给引导与自托管用
    });
  }
  if (u.pathname === '/api/logout') {
    dropSession(req);
    return send(200, { ok: true }, 'application/json', { 'Set-Cookie': 'mcpanel_sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
  }
  if (u.pathname === '/api/setup' && req.method === 'POST') {
    if (!setupNeeded()) return send(400, { error: '管理员密码已经设置过了，这里不能再设' });
    // 抢注防护：还没设密码的这段时间里，谁先调这个接口谁就是管理员。
    // 面板一旦绑到 0.0.0.0 或被人端口转发出去，公网上一句 curl 就能占走管理权 ——
    // 所以首次设置只接受本机回环，要远程设置请自己到机器上做。
    // 反代会把 socket 来源变成 127.0.0.1，所以再看 Host 和转发头：只有"浏览器确实在
    // 本机访问 127.0.0.1/localhost"才算本机；带 X-Forwarded-* 的一律当远程。
    const hk = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    const localHost = hk === '127.0.0.1' || hk === 'localhost' || hk === '[::1]' || hk === '::1';
    const fwd = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded'];
    if (!isLoopback(clientIp(req)) || !localHost || fwd) {
      audit('deny', '拒绝从非本机地址进行首次设置：socket=' + clientIp(req) + ' Host=' + String(req.headers.host || '') + (fwd ? ' 带转发头' : ''));
      return send(403, { error: '首次设置只能在服务器本机上、用 127.0.0.1 或 localhost 打开面板完成。'
        + '通过反向代理/域名访问时这里会拒绝（否则谁先访问谁就成管理员）。请到那台机器上设置。' });
    }
    let b = {}; try { b = await readBody(req) || {}; } catch (e) { return send(400, { error: '请求体不是合法 JSON' }); }
    const pw = String(b.password || '');
    const bad = pwProblem(pw);
    if (bad) return send(400, { error: bad });
    if (String(b.confirm || '') !== pw) return send(400, { error: '两次输入的密码不一致' });
    try { writeAuth(pw, 'wizard'); } catch (e) { return send(500, { error: '密码存不下来：' + safeErr(e) }); }
    audit('panel', '首次设置：管理员密码已创建（scrypt 派生，明文不落盘）');
    return send(200, { ok: true }, 'application/json', { 'Set-Cookie': newSession(req) });
  }
  if (u.pathname === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const wait = loginGuarded(ip);
    if (wait) return send(429, { error: '失败次数太多，已锁定，请 ' + wait + ' 秒后再试' });
    if (setupNeeded()) return send(400, { error: '还没有设置管理员密码，请先走首次设置' });
    let b = {}; try { b = await readBody(req) || {}; } catch (e) { return send(400, { error: '请求体不是合法 JSON' }); }
    if (checkPw(String(b.password || ''))) {
      loginFail.delete(ip);
      audit('panel', '登录成功（来自 ' + ip + '）');
      return send(200, { ok: true }, 'application/json', { 'Set-Cookie': newSession(req) });
    }
    const locked = loginFailNote(ip);
    audit('deny', '登录失败（来自 ' + ip + '）' + (locked ? '，已锁定 ' + locked + ' 分钟' : ''));
    return send(401, { error: locked ? '密码不对，已连续失败太多次 —— 锁定 ' + locked + ' 分钟' : '密码不对' });
  }
  if (!AUTHED) {
    // 带了凭据却不对（错令牌 / 过期会话）才是猜令牌的信号；完全不带凭据是未登录页面的正常状态，分开计。
    const hasCred = !!req.headers['x-panel-token'] || /(?:^|;\s*)mcpanel_sid=/.test(String(req.headers.cookie || ''));
    if (tooManyDenied(IP, hasCred)) {
      return send(429, { error: hasCred ? '令牌错误次数过多，面板暂时拒绝这个来源 60 秒'
        : '这个来源不带凭据的请求过多，面板暂时拒绝 60 秒' });
    }
    return send(401, { error: '还没登录（或会话已过期），请刷新页面重新登录' });
  }
  // 换密码：必须带当前密码（不能让一个忘关的面板被顺手改走凭据）；换完清掉所有会话，只留这一次登录
  if (u.pathname === '/api/changepw' && req.method === 'POST') {
    if (!authInfo()) return send(400, { error: '还没设置过管理员密码' });
    // 与 /api/login 同一道锁：把守必须放在最前（只提示"已锁定"却不拦，脚本仍能一直猜下去）。
    const ip0 = clientIp(req);
    const wait0 = loginGuarded(ip0);
    if (wait0) return send(429, { error: '失败次数太多，已锁定，请 ' + wait0 + ' 秒后再试' });
    // 这条路由在主 try 之外（它必须排在"已登录"之后、"限流"之前）。readBody 失败时必须在这里
    // 自己回 400 —— 否则 rejected promise 逃出 async handler，客户端永远等不到响应。
    let b = {};
    try { b = await readBody(req); } catch (e) { return send(400, { error: safeErr(e) }); }
    if (!checkPw(String(b.old || ''))) {
      const locked = loginFailNote(clientIp(req));
      audit('deny', '换密码时当前密码输错' + (locked ? '，已锁定 ' + locked + ' 分钟' : ''));
      return send(401, { error: locked ? '当前密码不对，且已锁定 ' + locked + ' 分钟' : '当前密码不对' });
    }
    const bad = pwProblem(String(b.new || ''));
    if (bad) return send(400, { error: '新密码不合要求：' + bad });
    if (String(b.new) !== String(b.confirm)) return send(400, { error: '两次输入的新密码不一致' });
    try { writeAuth(String(b.new), 'changepw'); } catch (e) { return send(500, { error: '存不下来：' + safeErr(e) }); }
    SESSIONS.clear();
    loginFail.delete(ip0);
    audit('panel', '管理员密码已更换（所有登录会话已失效，需要重新登录）');
    return send(200, { ok: true, note: '已更换。其他浏览器需要重新登录。' }, 'application/json', { 'Set-Cookie': newSession(req) });
  }
  const wasWatched = panelWatched();
  LASTVISIT = Date.now();          // 只有带对令牌的请求才算"有人在用面板"（后台轮询靠它保持，见 panelWatched）
  // 闲置超过 3 分钟后后台预热会退到 5 分钟一圈，缓存大多已过期；用户一回来就立刻唤醒预热，
  // 别让他打开页面时撞上冷的世界大小/完整性/快照计算（免得首个请求慢 1~3 秒）。
  if (!wasWatched && !warming && !warmKickPending) {
    warmKickPending = true;
    if (warmTimer) { clearTimeout(warmTimer); warmTimer = 0; }
    setTimeout(() => { warmKickPending = false; warmOnce(); }, 50);
    // 闲置指标采样是 30 秒一次，回来后立刻异步补采一次（execFile 不阻塞事件循环），
    // 页面很快拿到新鲜的进程/CPU 数据，javaProc 也不用再退回同步 tasklist。
    if (!sampling) {
      if (metricsTimer) { clearTimeout(metricsTimer); metricsTimer = 0; }
      sampleMetrics();
    }
  }
  {
    const rl = rateLimited(IP, u.pathname, req.method);
    if (rl) return send(429, { error: '请求过于频繁：' + rl + '。面板在本机正常轮询不可能触发，请检查是否有脚本在死循环刷接口。' });
  }

  try {
    REQCTX.enterWith({ route: u.pathname, at: Date.now() });   // 指令台账里记「这条 RCON 是哪个页面发出来的」
    // 升级日志：内容是 markdown 文件，不含机密，但它描述的就是这台服务器的薄弱点，所以照样要令牌
    if (u.pathname === '/api/changelog') {
      let txt = '', st = { mtimeMs: 0 };
      try { st = fs.statSync(CHANGELOG_F); txt = fs.readFileSync(CHANGELOG_F, 'utf8').slice(0, 200000); }
      catch (e) { return send(404, { error: '找不到 CHANGELOG.md' }); }
      return send(200, { version: VERSION, mtime: st.mtimeMs, text: txt });
    }
    // 跑一轮接口自检（实测不到 1 秒）：只读端点 + 安全护栏 + "响应里不能出现 RCON 密码"这条不变量。
    // 它会在本机起一个 node 子进程，所以必须在令牌校验之后 —— 不能是个免令牌的"执行"入口。
    if (u.pathname === '/api/selftest') {
      // GET 只回上一轮的结果。以前不看方法：一个 GET 就会 execFile 起一整轮自检 ——
      // 实测 1.28 秒、面板自己打自己 94 个请求、写十几条审计、顺手覆盖掉上次结果，还可能撞自己的限流。
      // 浏览器预取、脚本探活、我在外面量接口，任何一个都能不小心触发，所以跑必须走 POST。
      if (req.method !== 'POST') return send(200, { version: VERSION, cached: true, busy: SELFTEST_BUSY,
        code: SELFTEST_LAST.code, at: SELFTEST_LAST.at, summary: SELFTEST_LAST.summary,
        mode: SELFTEST_LAST.mode || '', note: SELFTEST_LAST.note || '', bad: SELFTEST_LAST.bad || [],
        checked: SELFTEST_LAST.checked || 0, text: '' });
      const r = await runSelftest();
      audit('panel', '接口自检：' + (r.busy ? '已有一轮在跑' : (r.code === 0 ? '全绿' : '有失败项 code=' + r.code)));
      return send(200, { version: VERSION, code: r.code, busy: !!r.busy, mode: 'full',
        at: SELFTEST_LAST.at, summary: SELFTEST_LAST.summary, note: SELFTEST_LAST.note, text: r.text });
    }
    // 物品库状态：贴图/中文名是抽于什么时候、有几个模组 jar 比它还新（这些决定了背包里会不会是文字方块）
    if (u.pathname === '/api/assetstatus') return send(200, assetStatusRaw());
    if (u.pathname === '/api/rebuild-assets' && req.method === 'POST') {
      // 和自检同一套跑法：命令行写死、不吃任何用户输入，只有 confirm=true 才真跑
      const st = assetStatusRaw();
      const b = await readBody(req);
      if (b.cancel === true) {
        const c = cancelAssetBuild();
        audit('panel', c.ok ? '中止物品库重建（pid ' + c.pid + '）' : '中止没成功：' + (c.error || ''));
        return send(200, c);
      }
      if (b.confirm !== true) return send(200, {
        dryRun: true,
        note: '会重扫客户端 jar 与 ' + st.jars + ' 个模组 jar 的模型/贴图/语言文件，重建 panel/item-assets。' +
          '实测约 2-4 分钟，跑在子进程里不占面板；旧库自动改名 item-assets.bak-时间戳，随时能换回去。',
        willWrite: ['panel/item-assets/**', 'panel/asset-build.log'],
        now: { built: st.built, tex: st.tex, cube: st.cube, cn: st.cn, noPic: st.noPic },
        auto: st.auto, external: st.external, newer: st.newerList
      });
      if (st.build.running) return send(200, { busy: true, error: '已经有一轮重建在跑，等它结束再看' });
      if (st.external) return send(200, { busy: true, error: '另一轮重建在跑（pid ' + st.external.pid + '），等它结束再看' });
      // 手动重建覆盖装模组自动排的那一轮：这一轮本来就包含新 jar，再自动补一轮是白跑。
      if (st.auto && st.auto.pending) cancelQueuedAssetBuild('改为手动重建');
      const r = startAssetBuild({ trigger: 'manual' });
      if (!r.started) return send(200, Object.assign({ ok: false, busy: !!r.busy,
        error: r.error || '已经有一轮重建在跑，等它结束再看' }, r));
      audit('panel', '触发物品库重建（模组 jar ' + st.jars + ' 个 · 比库新的 ' + st.newer + ' 个）');
      return send(200, Object.assign({ ok: true, started: true }, r));
    }
    // 装完模组自动重建的开关。只写 panel.config.json 里一个布尔键；不改服务端、不触发构建。
    if (u.pathname === '/api/assetauto' && req.method === 'POST') {
      const b = await readBody(req);
      if (typeof b.enabled !== 'boolean') return send(400, { error: '要带 enabled:true 或 enabled:false' });
      if (!cfgWritable()) return send(400, { error: 'panel.config.json 写不动，改不了这个开关（命令行/环境变量给的设置也不会被网页覆盖）' });
      try { savePanelCfgFile({ autoRebuildAssets: b.enabled }, []); }
      catch (e) { return send(500, { error: '保存开关失败：' + safeErr(e) }); }
      CFG = loadCfg();
      if (!b.enabled) cancelQueuedAssetBuild('用户关闭自动重建');
      audit('panel', '装完模组自动重建物品库：' + (assetAutoEnabled() ? '开启' : '关闭'));
      return send(200, { ok: true, enabled: assetAutoEnabled(), auto: assetAutoView(),
        note: b.enabled ? '已开启：装完 / 回滚 / 删除 / 启停模组后会自动重建一次物品库。'
          : '已关闭：装完模组不再自动重建，仍可在模组页手动点「重建物品库」。' });
    }
    // 物品库旧备份：只列/删 item-assets.bak-*，当前 item-assets 永远不动。
    if (u.pathname === '/api/assetbackups') {
      if (req.method === 'GET') return send(200, assetBackupList());
      if (req.method !== 'POST') return send(405, { error: '只支持 GET / POST' });
      const b = await readBody(req);
      // 不带 keep 时默认保留最近 3 个；带了非法值直接 400，绝不把 Number('abc')||0 当成"全删"。
      let keep;
      try { keep = assetBackupKeep(b.keep); }
      catch (e) { return send(400, { error: String((e && e.message) || e) }); }
      const list = assetBackupList();
      if (b.confirm !== true) return send(200, { dryRun: true, keep, target: list.items.length,
        delete: list.items.slice(keep).map(x => ({ name: x.name, bytes: x.bytes })),
        totalMB: list.totalMB, diskFreeGB: list.diskFreeGB,
        note: '会删掉最近 ' + keep + ' 个之外的 ' + Math.max(0, list.items.length - keep) + ' 个旧库备份；当前 item-assets 不动。' });
      const r = cleanAssetBackups(keep);
      return send(200, r);
    }
    // ---------- 状态与指标 ----------
    if (u.pathname === '/api/status') {
      const p = readProps();
      // 手改坏的端口不能让首页永久 500：非整数就按默认 25565 显示/探测（writeProps 那头也会拦新写入）。
      const gamePort = (() => { const n = +(p['server-port'] || 25565); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 25565; })();
      const maxPlayers = (() => { const n = +(p['max-players'] || 0); return Number.isFinite(n) && n >= 0 ? n : 0; })();
      const ws = cachedWorldSizes();
      const sn = cachedSnapshots();
      const rtInfo = serverRuntime();
      const opsArr = json(path.join(SERVER_DIR, 'ops.json'), []); // 同一份 ops.json 只读一次，下面 ops 和 names 复用
      return send(200, {
        version: VERSION,
        kind: KIND.kind, kindLabel: KIND.label,
        mc: rtInfo.mc || '', loader: rtInfo.loader || '', mcSource: rtInfo.mcSource || '',
        running: await portOpen(gamePort),
        // RCON 是否开着改用 netstat 判断：以前每次 status 都真去 connect 一下 RCON 端口，
        // 服务端因此每 15 秒就多两行 "RCON Client started/shutting down"，把日志灌满。
        // rconConfigured 是"这个面板自己的 server.properties 开了 RCON 吗"——与"端口有没有人听"分开说，
        // 干净安装指空目录时前者是 false（哪怕本机别的服占着 25575），界面与自检据此判"没有内容可验"。
        rconPortOpen: listenAddrs().rcon !== null, rconConfigured: rconConfigured(), rcon: rcon.stats,
        maxPlayers, onlineMode: propBool(p, 'online-mode', true),
        whitelistOn: propBool(p, 'white-list'), port: gamePort,
        worldSizeMB: ws.worldMB,
        worldTotalMB: ws.worldTotalMB,
        modCount: ws.modCount, clientModCount: ws.clientModCount,
        bhMB: ws.bhMB,
        worldName: p['level-name'] || 'world',
        caps: capabilityCached(),
        selftest: SELFTEST_LAST,
        ops: opsArr.map(o => o.name),
        // 名字候选：所有"要填玩家名"的框共用一份 datalist。搭在这条本来每 4 秒就发的轮询上，
        // 不另开请求 —— usercache/ops/whitelist 都是几百字节的小文件，读一次比前端多打一个接口便宜。
        names: (() => { const s = new Set();
          for (const e of json(path.join(SERVER_DIR, 'usercache.json'), [])) if (e && e.name) s.add(String(e.name));
          for (const o of opsArr) if (o && o.name) s.add(String(o.name));
          for (const w of json(path.join(SERVER_DIR, 'whitelist.json'), [])) if (w && w.name) s.add(String(w.name));
          return [...s].slice(0, 60); })(),
        snapshots: sn.length, zips: cachedZipBackups().length, diskFreeGB: diskFreeGB(DISK_ROOT),
        // 下一个要跑的定时任务：总览页摆一行，让"服务器半夜自己重启"这种事不是暗地里发生的
        nextJob: (() => { const on = JOBS.filter(j => j.enabled && j.nextRun); if (!on.length) return null; on.sort((a, b) => a.nextRun - b.nextRun); return { name: on[0].name, at: on[0].nextRun }; })(),
        lastSnapshot: sn[sn.length - 1] || null, lagWarnings: cachedLag()
      });
    }
    // ---------- 部署形态（3.15）----------
    // 面板自己跑在什么环境：容器 / 子路径 / 是否公网监听，给"部署形态适配"的引导和自托管用。
    if (u.pathname === '/api/deploy') {
      return send(200, detectDeploy());
    }
    // 生成"面板开机自启"的自托管配置：Linux systemd 单元 + Windows 任务计划（schtasks / XML）。
    // 只在内存里生成文本返回，绝不自己写系统目录——落盘由用户自己来（也避开了权限/路径的坑）。
    if (u.pathname === '/api/deploy-unit' && req.method === 'POST') {
      const b = await readBody(req);
      const d = detectDeploy();
      const fargs = ['--port', String(d.port)];
      // 0.0.0.0 也必须写进自启配置：不带 --host 时面板按配置/默认回落 127.0.0.1，
      // 生成的自启单元会把"对外提供服务"悄悄变成只监听本机。
      if (d.host && d.host !== '127.0.0.1') fargs.push('--host', d.host);
      if (d.basePath) fargs.push('--base', d.basePath);
      const nodeArgs = [d.script].concat(fargs).map(s => JSON.stringify(String(s))).join(' ');
      // systemd 的 WorkingDirectory **不剥引号**（systemd.exec(5)：只有 ExecStart 做引号解析）——
      // 写成 WorkingDirectory="/path" 会被当成带引号的相对路径，systemd-analyze 直接报
      // "path is not absolute" + fatal error（WSL systemd 255 实测）。所以这里必须裸路径。
      // 路径里的空格对 WorkingDirectory 无影响（整行冒号后的值原样取）。
      // svcUser 进的是 systemd 单元的 User= 行 —— **必须白名单**：多行值可以注入任意单元指令
      // （比如把 ExecStart 换掉）。Linux 用户名的合法形态就够用：小写字母开头，字母数字下划线连字符。
      const rawUser = String((b && b.user) || '').trim();
      const svcUser = /^[a-z_][a-z0-9_-]{0,31}$/.test(rawUser) ? rawUser : (d.root ? 'root' : 'mc');
      const systemd =
`[Unit]
Description=MC 服务器管理面板
After=network.target

[Service]
Type=simple
WorkingDirectory=${path.dirname(d.script)}
ExecStart=${JSON.stringify(d.node)} ${nodeArgs}
Restart=on-failure
RestartSec=5
User=${svcUser}

[Install]
WantedBy=multi-user.target
`;
      // schtasks 的 /TR 是著名深坑：整个 /TR 值套一层引号后，**内层路径的引号必须写成 \"**，
      // 否则 node 装在 Program Files（默认安装位，路径带空格）时任务一跑就把路径从空格处切断。
      // 生成物里把 node.exe 和参数串各套一层 \"，任务执行时才还原成带引号的完整命令行。
      // schtasks 的 /TR 是著名深坑：整个 /TR 值套一层引号后，**每个内层参数**都要写成 \"…\"，
      // 且不能 JSON.stringify（那会把 Windows 路径的反斜杠翻倍）。以前只给 node.exe 加引号、
      // 脚本路径还是裸引号，装在 "Program Files" 或用户目录带空格时任务一跑就从空格处断开。
      const qWin = s => '\\"' + String(s).replace(/"/g, '\\"') + '\\"';
      const trInner = [d.node, d.script].concat(fargs).map(qWin).join(' ');
      const winArgs = [d.script].concat(fargs).map(s => '"' + String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;') + '"').join(' ');
      const winCmd = `schtasks /Create /TN "MC服务器管理面板" /TR "${trInner}" /SC ONLOGON /F`;
      const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const windows =
`<!-- 任务计划程序导入：直接跑上面 winCmd 那条 schtasks，或把本文件存成 mc-panel-task.xml 后在"任务计划程序"里"导入任务"。
     想要"开机就起"而不是"登录才起"，把 /SC ONLOGON 换成 /SC ONSTART，并勾"不管用户是否登录都要运行"。
     注意 Command/Arguments 里若 node 或脚本路径带空格，导入 XML 时任务计划程序自己会处理；winCmd 那条已经写好转义。 -->
<Task xmlns="http://schemas.microsoft.com/windows/2004/02/mitask">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Actions><Exec><Command>${xmlEsc(d.node)}</Command><Arguments>${winArgs}</Arguments></Exec></Actions>
  <Settings><Hidden>false</Hidden></Settings>
</Task>`;
      return send(200, {
        systemd, windows, winCmd, init: d.init,
        node: d.node, script: d.script, port: d.port, basePath: d.basePath || '',
        notes: [
          'systemd：把 systemd 那段写到 /etc/systemd/system/mc-panel.service，再 sudo systemctl daemon-reload && sudo systemctl enable --now mc-panel（可用 systemd-analyze verify 先静态校验）',
          'Windows：用管理员 PowerShell 跑 winCmd；想开机自启就把 /SC ONLOGON 换成 /SC ONSTART。winCmd 已处理 node 路径带空格（Program Files）的 /TR 转义',
          '面板与游戏服在同一台机器（硬约束），面板开机自启 = 你随时能连上，不用手动起'
        ]
      });
    }
    // 反向代理子路径片段（nginx/caddy/apache）：给挂在反代后面的面板生成配置文本，绝不自己写文件。
    if (u.pathname === '/api/deploy-proxy' && req.method === 'POST') {
      const b = await readBody(req);
      const kind = String((b && b.kind) || 'nginx');
      if (!['nginx', 'caddy', 'apache'].includes(kind)) return send(400, { error: '只支持 nginx / caddy / apache' });
      const d = detectDeploy();
      return send(200, {
        kind, snippet: proxySnippet(kind, { host: d.host, port: d.port, basePath: d.basePath }),
        notes: [
          '反向代理只转发面板流量（含 /api 与 WebSocket），绝不自动写配置——复制后你自己落盘到反代配置里。',
          '子路径部署时面板要设 --base ' + (d.basePath || '<前缀>') + '，代理剥/不剥前缀都要和 basePath 对上（见「部署形态」页说明）。',
          'WebSocket（控制台实时输出、监控刷新）必须转发 Upgrade 头，上面片段已带。'
        ]
      });
    }
    // ---------- Java 运行时适配（3.16）----------
    // 面板会拿 javaBin() 去拉服务端，但从没确认过这个 java 版本够不够——这里把"需要的"和"实际的"对上，
    // 给页面引导和启动兜底（不兼容时让服主一眼看到，而不是等 UnsupportedClassVersionError）。
    if (u.pathname === '/api/java') {
      const bin = javaBin();
      const r = await javaStatus(bin, u.searchParams.get('fresh') === '1');
      const j = r.java;
      const rt = serverRuntime();
      const required = recommendedJavaFor(KIND.kind, rt.mc);
      // version 读不出来时必须是 null（页面显示"无法判定"），不能算成 false ——
      // `null >= 21` 在 JS 里是 false，那会把"没解析出版本"演成「Java 版本太低」，
      // 而服主看到的是一个大字报：明明 Java 25 够用。
      const ok = (j.available && required && j.version != null) ? (j.version >= required) : null;
      return send(200, { java: j, required, ok, kind: KIND.kind, label: KIND.label,
        mc: rt.mc || '', mcSource: rt.mcSource || '', mcRequiredJava: javaForMcVersion(rt.mc),
        suggestions: r.suggestions, cached: !!r.cached, ageMs: r.ageMs });
    }
    if (u.pathname === '/api/metrics') return send(200, Object.assign({}, M, { hist: HIST }));

    // 阈值告警（3.26.0）：规则写在 alerts.json，最近触发记录在 alerts-state.json。
    // "立即检查"默认只回读数与会不会触发，不发通知；自检与手工排障可以带 send:true 真发一次。
    if (u.pathname === '/api/alerts') {
      if (!AUTHED) return send(401, { error: '未登录' });
      if (req.method === 'GET')
        return send(200, { config: AL, current: alertCurrent(), events: AL_EVENTS, active: AL_ACTIVE, channels: notifyTargetCount() });
      if (req.method === 'POST') {
        const b = await readBody(req);
        try { const saved = saveAlerts(b); return send(200, { ok: true, config: saved, channels: notifyTargetCount() }); }
        catch (e) { return send(400, { error: String(e.message || e) }); }
      }
      return send(405, { error: '方法不被允许' });
    }
    if (u.pathname === '/api/alerts/check' && req.method === 'POST') {
      if (!AUTHED) return send(401, { error: '未登录' });
      const b = await readBody(req);
      const cur = alertCurrent();
      const hits = alertEval(cur, false);
      if (b.send === true) {
        if (!notifyTargetCount()) return send(400, { error: '还没有配置任何通知目标：先在上面填 webhook 或邮件，告警才有地方发', current: cur, wouldFire: hits });
        const results = [];
        for (const h of hits) results.push(await alertFire(h, cur, true));
        return send(200, { ok: results.every(x => !x.results || x.results.every(y => y.ok)), current: cur, wouldFire: hits, results });
      }
      return send(200, { current: cur, wouldFire: hits });
    }
    // 通知推送：配置读写 + 测试发送。回显一律打码（webhook 含 token、smtp 含密码），
    // 前端编辑时原样带回落保存（遮罩值由 saveNotify 保留原值）。
    if (u.pathname === '/api/notify') {
      if (!AUTHED) return send(401, { error: '未登录' });
      if (req.method === 'GET') {
        const n = NOTIFY;
        return send(200, Object.assign({}, n, {
          discord: maskUrl(n.discord), dingtalk: maskUrl(n.dingtalk), feishu: maskUrl(n.feishu),
          email: n.email,                       // 收件箱不是机密（它要作为 To 展示）
          custom: n.custom ? Object.assign({}, n.custom, { token: n.custom.token ? MASK : '' }) : null,
          smtp: n.smtp ? Object.assign({}, n.smtp, { pass: n.smtp.pass ? MASK : '' }) : null,
          configured: { discord: !!n.discord, dingtalk: !!n.dingtalk, feishu: !!n.feishu, custom: !!(n.custom && n.custom.url), email: !!(n.email && n.smtp && n.smtp.host) }
        }));
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        const saved = saveNotify(b);
        return send(200, { ok: true, notify: Object.assign({}, saved, {
          discord: maskUrl(saved.discord), dingtalk: maskUrl(saved.dingtalk), feishu: maskUrl(saved.feishu),
          custom: saved.custom ? Object.assign({}, saved.custom, { token: saved.custom.token ? MASK : '' }) : null,
          smtp: saved.smtp ? Object.assign({}, saved.smtp, { pass: saved.smtp.pass ? MASK : '' }) : null
        }) });
      }
      return send(405, { error: '方法不被允许' });
    }
    if (u.pathname === '/api/notify/test' && req.method === 'POST') {
      if (!AUTHED) return send(401, { error: '未登录' });
      const text = '如果你在群里看到这条，说明通知渠道配置正确。时间：' + new Date().toLocaleString('zh-CN');
      const r = await notify({ title: 'MC 面板测试通知', body: text });
      // 诚实汇总：一个目标都没配就不许报"成功"（3.18 第一版拿到 ok:true 但什么都没发 —— 报成功其实没做）
      const total = notifyTargetCount();
      if (!total) return send(400, { error: '还没有配置任何通知目标：先在下面填 Discord / 钉钉 / 飞书的 webhook，或把邮件的 smtp.host 和收件箱都填好' });
      return send(200, { ok: r.every(x => x.ok), total, results: r.map(x => ({ platform: x.platform, ok: x.ok, err: x.err || '', status: x.status || 0 })) });
    }

    // 页面心跳：普通请求（含 beat）都会刷新"有人在看"；w=close 让面板立刻安静下来
    if (u.pathname === '/api/ping') {
      if (String(u.searchParams.get('w') || '') === 'close') LASTVISIT = 0;
      return send(200, { ok: 1, watched: panelWatched() });
    }

    // ---------- 实时日志（从字节偏移增量读，一屏多少条由前端按窗口高度算） ----------
    if (u.pathname === '/api/loglive') {
      const pos = qpNum(u.searchParams, 'pos', 0, 0);
      const max = qpNum(u.searchParams, 'max', 80000, 4000, 400000);
      const lv = String(u.searchParams.get('lv') || '').split(',').filter(Boolean);
      const q = String(u.searchParams.get('q') || '').slice(0, 60).toLowerCase();
      const r = readLogFrom(pos, max);
      const scanned = r.entries.length;          // 过滤前读到的行数，前端那句"共读了 N 条"要用它
      let hidden = 0;
      let es = r.entries.filter(e => { if (RCON_NOISE.test(e.msg)) { hidden++; return false; } return true; });
      if (lv.length) es = es.filter(e => lv.includes(e.lv));
      if (q) es = es.filter(e => (e.msg + ' ' + e.thr + ' ' + e.src + ' ' + e.more.join(' ')).toLowerCase().includes(q));
      return send(200, { entries: es, next: r.next, size: r.size, reset: !!r.reset, hidden, scanned, error: r.error || '' });
    }

    // ---------- 事件流：聊天/上下线/死亡/进度/卡顿/指令出错 + 面板指令台账 ----------
    // "自上次查看以来有什么新事件"：给后台标签页的标题角标和导航未读点用。
    // 故意不并入 /api/feed 的缓存键 —— 它要一直带面板指令，而事件流页默认可能把「面板指令」筛掉。
    if (u.pathname === '/api/newevents') {
      const since = qpNum(u.searchParams, 'since', 0, 0);
      const f = memo('ne', 20000, () => {
        const evs = feedFromLogs(2, 500).events;
        // 只去掉面板自己的后台轮询（src=面板内部），管理员从控制台发的指令仍然进事件流；
        // 以前把 list 这类每 60 秒一条也塞进未读，角标永远清不掉。
        try { for (const e of ledgerFeed(120, true)) if (e.src !== '面板内部') evs.push(e); } catch (e) {}
        evs.sort((a, b) => b.at - a.at);
        return { events: evs.slice(0, 600) };
      });
      const fresh = f.events.filter(e => e.at > since);
      // 一次进服会留两条日志（`登录`=网络层，带地址；`上线`=聊天层），一次离开也留两条（`断开`=lost connection、
      // `下线`=left the game）。角标以前把它们各算一遍 —— 实测"未读 369"其实是两百来次进出，数字虚高一倍。
      // 事件列表和访问记录仍然保留两条（信息不同），只有这份计数按"同一人、同一族、3 秒内算一次"折叠。
      const lastOf = {}; const one = [];
      for (const e of fresh.slice(0, 400)) {
        const fam = e.kind === '上线' || e.kind === '登录' ? 'in' : (e.kind === '下线' || e.kind === '断开' ? 'out' : '');
        if (fam && e.who) {
          const k = fam + '|' + String(e.who).toLowerCase();
          if (lastOf[k] !== undefined && Math.abs(lastOf[k] - e.at) <= 3000) continue;
          lastOf[k] = e.at;
        }
        one.push(e);
      }
      const counts = {}; const list = [];
      for (const e of one) { counts[e.kind] = (counts[e.kind] || 0) + 1; list.push([e.at, e.kind, e.who || '']); }
      return send(200, { since, total: one.length, raw: fresh.length, counts, list, newest: fresh.length ? fresh[0].at : 0 });
    }
    if (u.pathname === '/api/feed') {
      const days = qpNum(u.searchParams, 'days', 7, 1, 14);
      const limit = qpNum(u.searchParams, 'limit', 400, 50, 1500);
      const kind = String(u.searchParams.get('kind') || '').split(',').filter(Boolean);
      const q = String(u.searchParams.get('q') || '').slice(0, 60).toLowerCase();
      const inc = String(u.searchParams.get('inc') || 'log,cmd').split(',');
      // 全量翻日志很贵（近 7 天要解析几万行 + 解 gzip），所以默认吃 45 秒缓存；
      // 页面上手动点「刷新」带 fresh=1 才现场重算。
      const fresh = u.searchParams.get('fresh') === '1';
      const f = fresh ? feedFromLogs(days, limit) : memo('feed' + days + '_' + limit, 45000, () => feedFromLogs(days, limit));
      let evts = [];
      if (inc.includes('log')) evts = evts.concat(f.events);
      let lf = { events: [], skipped: 0 };
      // counts 必须拷一份再改：f 是 memo 缓存里共享的对象，直接写 f.counts 会把
      // 「面板指令」泄漏给后面不带台账的请求（实测：inc=log 也报面板指令 300，事件里却一条都没有）。
      const counts = Object.assign({}, f.counts);
      if (inc.includes('cmd')) {
        lf = fresh ? ledgerFeed(300, u.searchParams.get('auto') === '1')
          : memo('ledgerfeed' + (u.searchParams.get('auto') === '1' ? 'a' : ''), 15000,
            () => ledgerFeed(300, u.searchParams.get('auto') === '1'));
        evts = evts.concat(lf.events);
        if (lf.events.length) counts['面板指令'] = lf.events.length;
      }
      evts.sort((a, b) => (b.at || 0) - (a.at || 0));
      if (kind.length) evts = evts.filter(e => kind.includes(e.kind));
      if (q) evts = evts.filter(e => ((e.who || '') + ' ' + (e.text || '') + ' ' + (e.out || '')).toLowerCase().includes(q));
      return send(200, { events: evts.slice(0, limit), counts, scanned: f.scanned, sysOther: f.sysOther, ledger: inc.includes('cmd'), folded: lf.skipped });
    }

    if (u.pathname === '/api/players') {
      // 服务端没在监听 RCON 端口时直接回离线结构（200），别让面板在关服时炸出一串 RCON 报错
      if (!rconConfigured() || !listenAddrs().rcon) return send(200, { offline: true, online: 0, max: 0, names: [], raw: '' });
      const raw = await rcon.cmd('list');
      const m = raw.match(/(\d+)\s*(?:\/|of a max of)\s*(\d+)/i);
      const names = (raw.split('online:')[1] || '').split(',').map(s => s.trim()).filter(Boolean);
      return send(200, { raw, online: m ? +m[1] : 0, max: m ? +m[2] : 0, names });
    }

    // 第一人称视角：RCON 取实时坐标/朝向 + 服务端读区块，交给浏览器本地渲染，不需要客户端上传截图
    if (u.pathname === '/api/playerview') {
      const pn = safeName(u.searchParams.get('name'));
      if (!pn) return send(400, { error: '名字不合法（字母数字下划线 2-16 位）' });
      let pose = null, live = false, pwarn = '';
      try { pose = await pvLivePose(pn); live = true; }
      catch (e) { pwarn = String(e && e.message || e); }
      if (!pose) {
        const saved = pvSavedPose(pn);
        if (saved) { pose = saved; pwarn = '玩家当前不在线或读不到实时位置，显示的是存档里的上次视角'; }
      }
      if (!pose) return send(404, { error: '看不到 ' + pn + ' 的视角：玩家不在线，存档里也没有带坐标的角色数据' + (pwarn ? '（' + pwarn.slice(0, 90) + '）' : '') });
      try {
        const plan = pvVolumePlan(pose);
        const pm = pvPoseMeta(pose, plan.eye);
        const etag = String(u.searchParams.get('etag') || '');
        let view = PV_VIEW_CACHE.get(plan.key);
        if (view && etag && etag === plan.key) {
          PV_VIEW_CACHE.delete(plan.key); PV_VIEW_CACHE.set(plan.key, view);
          // 玩家没挪到新方块、周围区块和材质库也没变：只回姿态，不再重传一百多 KB 的方块盒
          return send(200, { unchanged: true, etag: plan.key, pose: pm, name: pn, online: live, source: pm.source, warning: pwarn, at: Date.now() });
        }
        if (!view) {
          view = pvBuildVolume(pose, plan);
          PV_VIEW_CACHE.set(plan.key, view);
          if (PV_VIEW_CACHE.size > PV_VIEW_CACHE_MAX) PV_VIEW_CACHE.delete(PV_VIEW_CACHE.keys().next().value);
        } else {
          PV_VIEW_CACHE.delete(plan.key); PV_VIEW_CACHE.set(plan.key, view);
        }
        return send(200, Object.assign({}, view, { etag: plan.key, pose: pm, name: pn, online: live, source: pm.source, warning: pwarn, at: Date.now() }));
      } catch (e) {
        return send(500, { error: '生成视角失败：' + String(e && e.message || e).slice(0, 120) });
      }
    }

    // 世界实时浏览：维度清单 + 出生点，以及按区块流式读取（同一区块的编码结果带 LRU 缓存）
    if (u.pathname === '/api/worldmeta') {
      const dims = pvListDims();
      const sp = worldSpawn();
      let spawn = sp && [sp.x, sp.y, sp.z].every(Number.isFinite)
        ? { dim: 'minecraft:' + String(sp.dim || 'overworld').replace(/^minecraft:/, ''), x: Number(sp.x), y: Number(sp.y), z: Number(sp.z) }
        : { dim: 'minecraft:overworld', x: 0, y: 90, z: 0 };
      if (!dims.some(d => d.id === spawn.dim)) spawn.dim = dims[0] ? dims[0].id : 'minecraft:overworld';
      return send(200, { dims, spawn });
    }
    if (u.pathname === '/api/worldchunk') {
      const dimObj = pvCanonDim(u.searchParams.get('dim') || 'minecraft:overworld');
      const cxRaw = String(u.searchParams.get('cx') == null ? '' : u.searchParams.get('cx'));
      const czRaw = String(u.searchParams.get('cz') == null ? '' : u.searchParams.get('cz'));
      if (!dimObj || !/^-?\d{1,7}$/.test(cxRaw) || !/^-?\d{1,7}$/.test(czRaw))
        return send(400, { error: '维度或区块坐标不合法（cx/cz 必须是整数）' });
      const cx = Number(cxRaw), cz = Number(czRaw);
      if (Math.abs(cx) > 1875000 || Math.abs(cz) > 1875000) return send(400, { error: '区块坐标超出可浏览范围' });
      const world = pvDimensionDir(dimObj.id);
      if (!world) return send(404, { error: '找不到维度「' + dimObj.id + '」的区块目录' });
      try {
        return send(200, pvEncodeChunk(dimObj.id, world, cx, cz));
      } catch (e) {
        return send(500, { error: '读取区块失败：' + String(e && e.message || e).slice(0, 120) });
      }
    }

    // 在线玩家逐个补全属性：一次连接把 7 个标签全问了（原来 8 条指令 = 8 条连接，日志会被自己刷屏）
    if (u.pathname === '/api/online') {
      // 同上：没监听 RCON 就回离线结构，避免仪表盘玩家区在关服时显示红色 RCON 报错
      if (!rconConfigured() || !listenAddrs().rcon) return send(200, { offline: true, online: 0, players: [] });
      const raw = await rcon.cmd('list');
      const names = (raw.split('online:')[1] || '').split(',').map(s => s.trim()).filter(Boolean);
      const players = [];
      const GM = { 0: '生存', 1: '创造', 2: '冒险', 3: '旁观' };
      // 是不是管理员要一起回：界面上才能把「给OP」显示成「取消OP」，而不是永远只有一个方向
      const OPS = new Set(json(path.join(SERVER_DIR, 'ops.json'), []).map(o => String(o.name).toLowerCase()));
      const WL = new Set(json(path.join(SERVER_DIR, 'whitelist.json'), []).map(o => String(o.name).toLowerCase()));
      const TAGS = ['Dimension', 'Pos', 'Health', 'XpLevel', 'foodLevel', 'playerGameType', 'Tags'];
      const authKind = authBackendInfo().kind;
      for (const n of names.slice(0, 12)) {
        const nm = safeName(n); if (!nm) continue;
        const rec = { name: nm };
        let vals = [];
        try { vals = await rcon.run(TAGS.map(t => 'data get entity ' + nm + ' ' + t)); }
        catch (e) { rec.error = e.message; players.push(rec); continue; }
        const grab = i => String(vals[i] || '').trim().replace(/^.*?:\s*/, '');
        rec.dim = grab(0).replace(/"/g, '').replace(/^minecraft:/, '');
        rec.pos = grab(1); rec.hp = grab(2); rec.lvl = grab(3); rec.food = grab(4); rec.mode = grab(5); rec.tags = grab(6);
        rec.modeName = GM[parseInt(rec.mode, 10)] || rec.mode;
        // \l 在正则里就是个没有意义的恒等转义，写错不自知：这里要的是词边界
        const tagStr = String(rec.tags);
        rec.locked = authKind === 'hyper'
          ? /\bxhl_(?:suspended|signing|logging)\b/.test(tagStr) || !/\bxhl_logged_in\b/.test(tagStr)
          : /\blogin_unverified\b/.test(tagStr);
        // 假人的 UUID 是随机的（v4），离线真人的是 MD5("OfflinePlayer:"+名) 造出来的（v3），
        // 所以"按这个名字算出来的 .dat 在不在"就能区分：不在 = 假人（或刚进服还没落盘的真人）。
        rec.noSave = !playerDatAnywhere(offlineUUID(nm)).length;
        rec.op = OPS.has(nm.toLowerCase());
        rec.wl = WL.has(nm.toLowerCase());
        players.push(rec);
      }
      return send(200, { online: names.length, players });
    }

    // ---------- 假人布防档案（world\bot.rg.json） ----------
    if (u.pathname === '/api/bots') {
      if (req.method === 'GET') return send(200, Object.assign(await botsState(), { cap: capabilityCached() }));
      const b = await readBody(req);
      const act = String(b.act || ''), n = String(b.name || '').trim();
      if (act === 'wizard') {
        const r = await botWizard({ name: n, x: b.x, y: b.y, z: b.z, yaw: b.yaw, pitch: b.pitch,
          desc: b.desc, actions: b.actions, auto: !!b.auto });
        return r.error ? send(400, r) : send(200, r);
      }
      // 只有要拼进指令的动作才校验名字；批量入口没有名字，被这道校验挡掉过一次（实测），别再犯
      if (act === 'save') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        const d = String(b.desc || '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 40) || n;
        const exists = !!botProfilesRaw()[n];
        // 实测：`bot add` 对已存在的名字回 "X is already save" 并且**不更新位置** —— 不覆盖就直接存，
        // 用户会以为档案已经改成新站点了，其实存的还是几个月前那个坐标。所以更新必须"先删再存"。
        if (exists && !b.overwrite)
          return send(400, { error: n + ' 已经有档案了。模组的 bot add 不覆盖旧档案（实测回 “already save”，位置仍是旧的），要更新得先删再存。', needsOverwrite: true });
        let pre = '';
        if (exists) { pre = '（先删旧档案：' + String(await rcon.cmd('bot remove ' + n) || '').trim() + '）'; await new Promise(r => setTimeout(r, 600)); }
        const cmd = 'bot add ' + n + ' ' + d;
        audit('panel', cmd + (exists ? ' [覆盖]' : ''));
        const out = (await rcon.cmd(cmd)).trim();
        // 存完立刻验一遍坐标：实测过"假人还被登录锁吊在天上时建档"，模组存的就是 0,10000,0，
        // 那种档案拉起来只会摔死，所以必须当场说，别等巡检刷日志才发现。
        const just = botProfilesRaw()[n] || {}, bad = badPos(just);
        if (bad) return send(200, { cmd, bad: true,
          out: ((pre + ' ' + out).trim() + ' —— 但刚存进去的坐标站不住：' + bad
            + '。原因是建档那一刻它还被登录锁吊着。重来一次：先点「生成」（面板会自动解锁）→「传送」到目标格子 → 再存。').trim() });
        return send(200, { cmd, pos: just.pos, out: (pre + ' ' + out).trim(),
          note: '存的是它此刻站的位置、朝向、维度和游戏模式（写进 world\\bot.rg.json，跟存档走）' });
      }
      if (act === 'load') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        const r = await deployBot(n, '面板手动');
        return r.error ? send(400, r) : send(200, r);
      }
      if (act === 'replay') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        if (!botProfilesRaw()[n]) return send(400, { error: 'world\\bot.rg.json 里没有 ' + n + ' 这个档案 —— 没档案就没动作可回放' });
        const r = await replayActions(n);
        if (!r.cmds.length) return send(200, { name: n, cmds: [], note: '这个档案里没存动作（要存动作：先让它在线、按上面按钮做出动作、再点「把它现在站的位置存成档案」）' });
        audit('panel', '[假人布防] 给 ' + n + ' 补发动作：' + r.cmds.join('，'));
        memoClear('bots');
        return send(200, { name: n, cmds: r.cmds.map(c => 'player ' + n + ' ' + c), label: r.label, error: r.error || '' });
      }
      if (act === 'retract') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        deployHold[n] = Date.now() + HOLD_AFTER_RETRACT;   // 刚踢掉就自动复活等于没踢
        const cmd = 'player ' + n + ' kill';
        audit('panel', cmd);
        let out = (await rcon.cmd(cmd)).trim();
        await new Promise(r => setTimeout(r, 1800));
        let gone = false;
        try { gone = !/has the following entity data/.test(String(await rcon.cmd('data get entity ' + n + ' Pos') || '')); } catch (e) {}
        return send(200, { cmd, out: out || (gone ? '实体已经没了（名单里可能还挂着名字，那是模组的幽灵写法，不影响）' : '（模组不回文字；刷新看它还在不在）'), gone });
      }
      if (act === 'remove') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        const cmd = 'bot remove ' + n;
        audit('panel', cmd);
        const out = (await rcon.cmd(cmd)).trim();
        const a = botAutoSet(); delete a[n]; saveBotAuto(a); delete deployFail[n];
        // 档案没了，分组键也就永远不会被带上（整组按档案名取成员），顺手一起回收，别留悬空引用
        const gm = botGroupsRaw(), hadGroup = hasOwn(gm, n);
        if (hadGroup) { delete gm[n]; saveBotGroups(gm); }
        memoClear('bots');
        return send(200, { cmd, out: out || ('（已删档案' + (hadGroup ? '，分组归属也一起回收了' : '') + '；假人本身若在线要用「撤回」踢掉）'), hadGroup: hadGroup });
      }
      if (act === 'auto') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        // 巡检只遍历 world\bot.rg.json 里的档案名（botWatchTick），所以没档案的名字勾了常驻 = 写一条永远用不上的键。
        // 实测以前这里连名字都不校验：空串、20 位、__proto__ 都能"设置成功"，接口回 ok 而什么都不会发生。
        if (!hasOwn(botProfilesRaw(), n)) {
          if (!b.on) { const a0 = botAutoSet(); if (!hasOwn(a0, n)) return send(200, { ok: true, name: n, auto: false, note: '本来就没勾，不用取消' }); }
          return send(400, { error: n + ' 在 world\\bot.rg.json 里没有站桩档案 —— 常驻的意思是"掉了以后拉回哪一格"，没档案就没地方可拉。先点「把它现在站的位置存成档案」（或用上面的站位向导），再勾常驻。' });
        }
        const a = botAutoSet();
        a[n] = !!b.on;
        if (!a[n]) { delete a[n]; delete deployFail[n]; }
        if (!saveBotAuto(a)) return send(500, { error: '常驻设置没能落盘（bots-auto.json 读不出来或写失败）—— 刚才那个勾选不会生效，别当成功了。' });
        memoClear('bots');
        audit('panel', '[假人布防] ' + n + (b.on ? ' 设为开服/缺席自动上线' : ' 取消自动'));
        return send(200, { ok: true, name: n, auto: !!b.on });
      }
      if (act === 'group') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        const g = String(b.group || '').trim();
        const ge = botGroupErr(g); if (ge) return send(400, { error: ge });
        // 分组表也是"名字当键"，整组拉起时只按档案名取成员，所以给没档案的名字归组同样是写一条永远用不上的键。
        // 实测：并发 14 个归组请求全都回 200、盘上也真写了 14 个键，但 /api/bots 的 groups 是 {} —— 因为一行档案都没有，
        // 这些键既不显示也没有任何入口能清，就是永久垃圾（以前只有常驻有这个问题，上一轮修了常驻，这条是同一个洞的另一半）。
        if (!hasOwn(botProfilesRaw(), n)) {
          if (!g && !hasOwn(botGroupsRaw(), n)) return send(200, { ok: true, name: n, group: '', note: '本来就没归组，不用移' });
          return send(400, { error: n + ' 在 world\\bot.rg.json 里没有站桩档案 —— 整组拉起/撤回是按档案名取成员的，没档案的名字归了组也不会被带上。先用「站位向导」把它放好。' });
        }
        const m = botGroupsRaw();
        if (g) m[n] = g; else delete m[n];
        if (!saveBotGroups(m)) return send(500, { error: '分组没能落盘（bot-groups.json 读不出来或写失败）—— 刚才那个组名不会生效。' });
        memoClear('bots');
        audit('panel', '[假人布防] ' + n + (g ? ' 归入组「' + g + '」' : ' 移出分组'));
        return send(200, { ok: true, name: n, group: g });
      }
      if (act === 'groupLoad' || act === 'groupRetract') {
        const g = String(b.group || '').trim();
        if (!g) return send(400, { error: '要给组名' });
        const m = botGroupsRaw(), raw = botProfilesRaw();
        const members = Object.keys(raw).filter(k => m[k] === g);
        if (!members.length) return send(400, { error: '组「' + g + '」里没有档案 —— 先在每行的「组」格里填上这个组名' });
        if (members.length > 24) members.length = 24;   // 每个都要走一次 Mojang 取档，一批封顶 24，别把一次请求拖成几分钟
        // 服务器没在跑时逐个试会撞满一长串 RCON 超时（每个最多十几秒），界面就是干等一分钟看一堆重复报错。
        if (!javaProc()) return send(400, { error: '服务端现在没在跑 —— 整组' + (act === 'groupLoad' ? '拉起' : '撤回') + '要连 RCON，先启动服务器再点。' });
        const done = [];
        for (const k of members) {
          // 档案键来自 world\bot.rg.json，可能是手改坏/恶意写入的；这里会直接拼 RCON，必须先过同一道名字校验。
          const ke = botKeyErr(k);
          if (ke) { done.push(String(k).slice(0, 24) + '：名字不合法，跳过'); continue; }
          if (act === 'groupLoad') {
            // 整组动作是人按下去的，和「拉回原位」一样算手动：不能被"刚撤回过 3 分钟内不复活"和
            // 5 分钟 4 次的自动刹车拦住 —— 那两条是给无人值守的巡检用的。
            const r = await deployBot(k, '面板手动');
            done.push(k + '：' + (r.error ? '失败 ' + String(r.error).slice(0, 46)
              : r.skipped ? '没拉（' + r.skipped + '）'
              : r.pos ? '站回 ' + r.pos.x + ', ' + r.pos.y + ', ' + r.pos.z : '已拉起'));
          } else {
            deployHold[k] = Date.now() + HOLD_AFTER_RETRACT;   // 刚踢掉就被巡检拉回来，等于没撤回
            try { await rcon.cmd('player ' + k + ' kill'); done.push(k + '：已撤回'); }
            catch (e) { done.push(k + '：撤回失败 ' + String(e.message).slice(0, 40)); }
          }
        }
        audit('panel', '[假人布防] 整组' + (act === 'groupLoad' ? '拉起' : '撤回') + '「' + g + '」共 ' + members.length + ' 个');
        memoClear('bots');
        return send(200, { group: g, count: members.length, done });
      }
      if (act === 'purgeAll') {
        const list = (await botsState()).orphans.filter(o => o.name);
        if (b.confirm !== true) return send(200, { dryRun: true, targets: list.length,
          files: list.reduce((t, o) => t + o.leftovers.length, 0),
          bytes: list.reduce((t, o) => t + o.leftovers.reduce((a, x) => a + x.bytes, 0), 0),
          note: '确认后逐个执行：每个都是「踢实体 + 删档案 + 删文件 + 摘缓存」，认不出名字的不动' });
        const done = [];
        for (const o of list) {
          if (done.length >= 60) { done.push('一次最多清 60 个，剩下的下一轮再来'); break; }
          const r = await purgeOne(o.name, { confirm: true, uuidHint: o.uuid });
          done.push(o.name + '：' + (r.error ? r.error.slice(0, 60) : ((r.done || []).join('；').slice(0, 70) || '好了')));
        }
        audit('panel', '[假人布防] 批量彻底删除 ' + list.length + ' 个假人残留');
        return send(200, { cleared: list.length, done });
      }
      if (act === 'purge') {
        const ke = botKeyErr(n); if (ke) return send(400, { error: ke });
        const r = await purgeOne(n, { confirm: !!b.confirm, uuidHint: String(b.uuid || '') });
        return r.error ? send(400, r) : send(200, r);
      }
      if (act === 'sweep') {
        // 三张表的悬空引用回收：档案是唯一真相，常驻表和分组表里凡是档案没有的名字都算悬空。
        // 这是删东西的入口，所以和其它破坏性动作一样：先给预览，确认了才动。
        const raw2 = botProfilesRaw(), a2 = botAutoSet(), m2 = botGroupsRaw();
        const strayA = Object.keys(a2).filter(k => hasOwn(a2, k) && a2[k] && !hasOwn(raw2, k));
        const strayG = Object.keys(m2).filter(k => hasOwn(m2, k) && !hasOwn(raw2, k));
        if (!strayA.length && !strayG.length) return send(200, { clean: true, auto: 0, group: 0, note: '两张表里没有悬空键' });
        if (b.confirm !== true) return send(200, { dryRun: true, auto: strayA, group: strayG,
          note: '这些名字在 world\\bot.rg.json 里没有档案，所以常驻/分组里留着它们也不会发生任何事。'
            + '确认后只删面板自己的两个 json，不碰服务端、不碰存档、不踢任何假人。' });
        for (const k of strayA) delete a2[k];
        for (const k of strayG) delete m2[k];
        const okA = saveBotAuto(a2), okG = saveBotGroups(m2);
        if (!okA || !okG) return send(500, { error: '悬空键回收没能全部落盘（常驻 ' + (okA ? 'ok' : '失败') + ' / 分组 ' + (okG ? 'ok' : '失败') + '），界面刷新后可能还在' });
        memoClear('bots');
        audit('panel', '[假人布防] 回收悬空键：常驻 ' + strayA.length + ' 个（' + strayA.slice(0, 6).join('、') + '）'
          + ' · 分组 ' + strayG.length + ' 个（' + strayG.slice(0, 6).join('、') + '）');
        return send(200, { auto: strayA.length, group: strayG.length, autoNames: strayA, groupNames: strayG });
      }
      return send(400, { error: '未知动作（save / load / replay / retract / remove / auto / group / groupLoad / groupRetract / purge / purgeAll / sweep）' });
    }

    // ---------- 假人 ----------
    if (u.pathname === '/api/bot' && req.method === 'POST') {
      const b = await readBody(req);
      const n = safeName(b.name); if (!n) return send(400, { error: '假人名字不合法（字母数字下划线 2-16 位）' });
      const A = BOT_ACT;
      const act = String(b.action || '');
      if (!hasOwn(A, act)) return send(400, { error: '未知假人动作' });
      let verb = A[act];
      // 快捷栏要带格号。实测 1-8 收（1=第一格，写 5 之后 SelectedItemSlot 变 4），
      // 9 被服务端拒成 "Invalid slot"、0 被下界拦 —— 第 9 格用这条指令切不过去。
      if (act === 'hotbar') {
        const s = parseInt(b.slot, 10);
        if (!(s >= 1 && s <= 8)) return send(400, { error: '快捷栏格号要 1-8（实测 9 服务端回 Invalid slot，第 9 格切不过去）' });
        verb = 'hotbar ' + s;
      }
      if (act === 'spawn' || act === 'kill') {
        // SiliconeDolls 的假人和真人共用 players/data/<uuid>.dat，而且假人身上没有可辨认的标记：
        // 拿真玩家的名字生成/移除假人，写回同一个文件的就是假人的空背包 —— 真人进度直接没了。
        // 判据：存档里已有 .dat（= 有真实进度）或这个名字是管理员，就硬拦。
        const uu = offlineUUID(n).toLowerCase();
        const inSave = savePlayerUUIDs().includes(uu);
        const isOp = json(path.join(SERVER_DIR, 'ops.json'), []).some(o => String(o.name).toLowerCase() === n.toLowerCase());
        // 在线模式（正版）下真人的 UUID 是 v4，按名字算的离线 UUID 查不到他的 .dat；
        // 但两张缓存里挂着这个名字的 v4，说明它已经是真实账号 —— 除非是面板自己生成的假人/站桩档案。
        const cachedU = uuidFromAnyCache(n);
        const panelDoll = dollNames.has(n.toLowerCase()) || !!dollUuidReg()[n.toLowerCase()]
          || !!(botProfilesRaw()[n] || botProfilesRaw()[n.toLowerCase()] || botProfilesRaw()[n.toUpperCase()]);
        const cachedReal = !!cachedU && uuidVersion(cachedU) !== '3' && !panelDoll;
        if (inSave || isOp || cachedReal) {
          return send(400, {
            error: '拒绝' + (act === 'spawn' ? '生成' : '移除') + '假人 ' + n
              + (inSave ? '：这个名字在存档里已经有真人角色（players\\data\\ 下有 TA 的 .dat）' : '')
              + (cachedReal ? '：缓存里这个名字挂着 ' + cachedU.slice(0, 8) + '… 的 UUID（正版账号），不是面板生成的假人' : '')
              + (isOp ? '，而且它是管理员号' : '')
              + '。实测 SiliconeDolls 给假人另发随机 UUID，不会直接覆盖真人的 .dat，'
              + '但同名的两个角色会让 tp/op/deop/kick/计分板 全都分不清打到谁，登录锁也可能把真人的背包当成假人清掉。'
              + (act === 'spawn' ? '换一个名字：必须是 **Mojang 上真实存在过的账号**（实测 doll01 这类自创名查不到档案，会静默不生成），或者先在游戏里把 gamerule allowSpawningOfflinePlayers 打开。' : '要移除就去「控制台」自己打 player ' + n + ' kill，清楚后果再用。')
          });
        }
        if (act === 'kill') {
          const on = ((await rcon.cmd('list')).split('online:')[1] || '').split(',').map(s => s.trim()).filter(Boolean);
          if (!on.some(x => x.toLowerCase() === n.toLowerCase()))
            return send(200, { cmd: 'player ' + n + ' kill', out: n + ' 现在没在线，不用移除。' + (dollNames.has(n.toLowerCase()) ? '' : '（注：只有这个面板生成过的假人才会自动跳过真人检查，所以这里先确认了一遍）') });
        }
      }
      // 记下发指令前日志有多大：找失败原因只能在"这次新增的那一段"里找。
      // 上一版是拿整个日志尾部去匹配，结果把几分钟前那次超时的旧行当成这次的原因报了 —— 那不是诊断，是编故事。
      let logFrom = 0;
      try { logFrom = fs.statSync(LOG).size; } catch (e) {}
      const cmd = 'player ' + n + ' ' + verb;
      audit('panel', cmd);
      let out = (await rcon.cmd(cmd)).trim();
      let online = null;
      if (act === 'spawn') {
        // 假人的档案是异步向 Mojang 拉的：实测 `player Notch spawn` 从下发指令到日志里出现
        // "Notch[local] logged in" 用了约 3.4 秒。以前这里只等 1.5 秒就去查 list，
        // 结果把已经生成成功的假人报成"没上线"——那是面板在骗人。改成最多轮询 12 秒。
        for (let i = 0; i < 8 && !online; i++) {
          await new Promise(r => setTimeout(r, 1500));
          const names = ((await rcon.cmd('list')).split('online:')[1] || '').split(',').map(s => s.trim()).filter(Boolean);
          online = names.find(x => x.toLowerCase() === n.toLowerCase()) || null;
        }
        if (online) {
          dollNames.add(online.toLowerCase()); dollNames.add(n.toLowerCase());
          const bypass = loginBypassCmds(online);
          for (const t of bypass) audit('panel', t);
          await rcon.run(bypass);
          // 解掉锁定后假人还挂在 0,10000,0 的空中，会一路掉进虚空摔死 —— 顺手放到世界出生点
          const w = worldSpawn();
          let moved = '';
          if (w) {
            const tpCmd = 'tp ' + online + ' ' + w.x + ' ' + w.y + ' ' + w.z;
            audit('panel', tpCmd);
            moved = (await rcon.cmd(tpCmd)).trim();
          }
          out = online + ' 已上线（模组会自己改大小写），解掉了登录保护，并放到世界出生点'
            + (w ? ' ' + w.dim + ' ' + w.x + ',' + w.y + ',' + w.z : '')
            + '。旧 login_pack 会把没解锁的假人每 tick 丢回 0 10000 0，Hyper Login 会弹登录键盘把假人卡住；'
            + '光解锁不挪位置它会从一万格高空一路掉进虚空摔死。';
        } else {
          // 实测两种失败都见过：①SiliconeDolls 生成前要先向 Mojang 查这个名字的档案，查不到或拉不到就**静默不生成**
          // （日志里是 "Couldn't find profile with name: xxx"，或者 sessionserver 读超时）；
          // ②面板自己的 RCON 半开时 list 永远读不到人（假人其实上线了）。所以先看日志再下结论。
          let tail = '';
          let fd;
          try {
            fd = fs.openSync(LOG, 'r'); const st = fs.fstatSync(fd);
            const from = Math.max(0, Math.min(logFrom, st.size));
            const take = Math.min(st.size - from, 200000);
            const buf = Buffer.alloc(take);
            fs.readSync(fd, buf, 0, take, from);
            tail = buf.toString('utf8');
          } catch (e) {}
          finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) {} }
          const cause = tail ? dollSpawnCause(tail, n) : null;
          out = cause
            ? '假人没上线，服务端日志给了原因：' + cause.why + '\n日志原文：' + cause.line + '\n怎么做：' + cause.fix
            : '指令发出去了，但紧接着的 list 里没有它，而且这条指令之后新增的日志里（' + (tail.length ? Math.round(tail.length / 1024) + ' KB' : '一行都没多') + '）没有已知的失败形状。可能原因：①名字已被占用或已经满 10 人；'
              + '②它刚上线就被怪物打死或掉进虚空（实测假人在出生点会被僵尸围殴，死得太快 list 查不到）；'
              + '③面板到 RCON 这条链路有问题（看概览页 RCON 灯的耗时/失败次数）。'
              + '日志页搜 logged in 或 profile 就能确认。另外别用真玩家的名字造假人，那会覆盖他的存档，面板已经拦掉了。';
        }
      } else if (act === 'kill') {
        dollNames.delete(n.toLowerCase()); dollNames.delete((online || n).toLowerCase());
        out = '已移除 ' + n + '（如果它其实没上线，这句也照样返回，模组对所有动作都不回文字）。';
      }
      return send(200, { cmd, out: out || '(模组无文字返回，动作已执行)', online });
    }

    // ---------- 指令 ----------
    if (u.pathname === '/api/cmd' && req.method === 'POST') {
      const b = await readBody(req);
      // 换行会被服务端当成多条指令，那等于把"只能发一条"的边界捅穿了，直接拒
      if (/[\r\n\0]/.test(String(b.cmd || ''))) return send(400, { error: '指令里不允许有换行' });
      if (!b.cmd) return send(400, { error: '空命令' });
      if (String(b.cmd).length > 900) return send(400, { error: '指令过长（>900 字符）' });
      // 这个面板的服务端没开 RCON 时给诚实的 400，而不是让 RCON 层 reject 炸成 500
      // （干净安装/空目录 + 同机另一个服占着 25575 时以前就是这条 500，Windows 复检当场红过 7 条）
      if (!rconConfigured()) return send(400, { error: '这个面板指向的服务端没开 RCON：server.properties 里要 enable-rcon=true 且 rcon.password 非空，改完重启服务端' });
      audit('panel', b.cmd);
      const cmdOut = await rcon.cmd(b.cmd);
      return send(200, { cmd: b.cmd, ok: !OP_FAIL_RE.test(String(cmdOut || '')), out: cmdOut });
    }

    // ---------- 喊话：广播 / 私聊 / 动作，文本先清洗再拼指令 ----------
    if (u.pathname === '/api/talk' && req.method === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '').replace(/[\r\n\0§]/g, '').slice(0, 100).trim();
      if (!text) return send(400, { error: '要说的话是空的' });
      const act = String(b.act || 'say');
      let cmd = '';
      if (act === 'say') cmd = 'say ' + text;
      else if (act === 'me') cmd = 'me ' + text;
      else if (act === 'tell') {
        const n = safeName(b.to);
        if (!n) return send(400, { error: '私聊对象名字不合法' });
        cmd = 'tell ' + n + ' ' + text;
      } else return send(400, { error: '未知的喊话方式' });
      audit('panel', '[talk] ' + cmd);
      const out = (await rcon.cmd(cmd)).trim();
      const ok = !OP_FAIL_RE.test(out);
      return send(200, { cmd, ok, out: out || '已发出（私聊只对方能看到，服务端不回文字）' });
    }

    // ---------- 搭把手：给某个玩家回血/喂食/解锁/传回出生点 ----------
    if (u.pathname === '/api/assist' && req.method === 'POST') {
      const b = await readBody(req);
      const n = safeName(b.name);
      if (!n) return send(400, { error: '玩家名字不合法' });
      const authK = authBackendInfo();
      const loginUnlockCmds = authK.kind === 'hyper'
        ? hyperUnlockCmds(n)
        : ['tag ' + n + ' remove login_unverified'];
      const A = {
        heal: ['effect give ' + n + ' minecraft:regeneration 6 4 true', '回血：6 秒 IV 级再生（约 20 点）'],
        feed: ['effect give ' + n + ' minecraft:saturation 6 4 true', '喂食：6 秒 IV 级饱和（直接满饱食度）'],
        clear: ['effect clear ' + n, '清掉这个玩家身上所有状态效果'],
        unlock: [loginUnlockCmds, authK.kind === 'hyper'
          ? '解除 Hyper Login 的输错锁定、关闭锁定弹窗并清零失败次数（在线时会重新弹出登录键盘）'
          : '解开 login_pack 的悬空锁定（它只是不再被每 tick 扔回高空，位置不会自己变）'],
      };
      const act = String(b.action || '');
      if (act === 'spawn' || act === 'rescue') {
        const w = worldSpawn();
        if (!w) return send(400, { error: '读不到世界出生点（level.dat 里没有 Data.spawn？）' });
        // 维度必须带 minecraft: 前缀（worldSpawn 返回的是去掉前缀的），否则服务端判 Unknown dimension
        const cmds = [...loginUnlockCmds,
          'execute in minecraft:' + w.dim + ' run tp ' + n + ' ' + w.x + ' ' + w.y + ' ' + w.z];
        if (act === 'rescue') cmds.unshift('effect give ' + n + ' minecraft:regeneration 6 4 true');
        audit('panel', '[assist] ' + act + ' ' + n);        // 先记账再执行：RCON 挂了也要留下"试过"的痕迹
        const outs = await rcon.run(cmds);
        const joined = outs.map(s => String(s).trim()).filter(Boolean).join(' / ') || '已执行';
        return send(200, { acted: cmds, ok: !OP_FAIL_RE.test(joined), out: joined });
      }
      if (!hasOwn(A, act)) return send(400, { error: '未知的帮助动作' });
      audit('panel', '[assist] ' + act + ' ' + n);
      const cmds = Array.isArray(A[act][0]) ? A[act][0] : [A[act][0]];
      const outs = await rcon.run(cmds);
      const joined = outs.map(s => String(s).trim()).filter(Boolean).join(' / ') || '已执行';
      return send(200, { cmd: cmds.join(' ; '), desc: A[act][1], ok: !OP_FAIL_RE.test(joined), out: joined });
    }
    // ---------- 物品发放 / 没收：id 与数量都严格校验后再拼指令，避免从页面注入任意指令 ----------
    if (u.pathname === '/api/give' && req.method === 'POST') {
      const b = await readBody(req);
      // 目标允许真名/假人名，也允许 @a @p @r 这几个"只选玩家"的选择器（实测 26.3 没有 @rr）；
      // @e 不放进来：它会把非玩家实体也选上，服务端直接报参数错，点了像坏了。
      const raw = String(b.name || '').trim();
      const n = safeName(raw) || (/^@(a|p|r)$/.test(raw) ? raw : null);
      if (!n) return send(400, { error: '目标不合法：要 2-16 位玩家名，或 @a / @p / @r' });
      let id = String(b.item || '').trim().toLowerCase();
      if (!GIVE_ID_RE.test(id) || id.length > 160) return send(400, { error: '物品 ID 不合法' });
      if (!id.includes(':')) id = 'minecraft:' + id;   // 省略命名空间时补原版
      let cnt = parseInt(b.count, 10); if (!Number.isFinite(cnt)) cnt = 1;
      const askedCnt = cnt;
      cnt = Math.max(1, Math.min(cnt, 6400));   // 原版一条 give/clear 的件数区间
      // mode=take 走 clear：26.3 的 clear <人> <物品> <上限数> 就是"最多没收这么多"，
      // 反作弊时比把人踢下线再翻背包快得多。给和没收共用同一套校验，不给第二条口子。
      const take = String(b.mode || '') === 'take';
      // 同 /api/cmd：服务端没开 RCON 时给诚实的 400，不让 RCON 层的 reject 炸成 500
      if (!rconConfigured()) return send(400, { error: '这个面板指向的服务端没开 RCON：server.properties 里要 enable-rcon=true 且 rcon.password 非空，改完重启服务端' });
      let suffix = '';
      if (!take && b.enchants) {
        const e = enchSuffix(id, b.enchants);
        if (e.error) return send(400, { error: e.error });
        suffix = e.comp || '';
      }
      const cmd = take ? 'clear ' + n + ' ' + id + ' ' + cnt : 'give ' + n + ' ' + id + suffix + ' ' + cnt;
      audit('panel', (take ? '[take] ' : '[give] ') + cmd);
      const out = (await rcon.cmd(cmd)).trim();
      // 服务端把"这人不在"这类失败写在回文里、err 字段是空的 —— 只看有没有异常就会弹一句"已发给"（实测过）。
      // 判定只在这里做一次，界面读 r.ok，免得两边各写一份失败正则慢慢走样。
      const gok = !GV_FAIL_RE.test(out);
      return send(200, { cmd, cnt, ok: gok, mode: take ? 'take' : 'give',
        note: cnt !== askedCnt ? ('数量按 ' + cnt + ' 执行：你给的是 ' + askedCnt + '，一条指令的件数只能在 1~6400 之间') : '',
        out: out || (take ? '没收到（他身上可能就没有这个物品）' : '已发放（服务端没回文字通常就是成功）') });
    }
    if (u.pathname === '/api/batch' && req.method === 'POST') {
      const b = await readBody(req);
      const cmds = (Array.isArray(b.cmds) ? b.cmds : String(b.cmds || '').split('\n'))
        .map(s => String(s).replace(/[\r\n\0]/g, ' ').trim()).filter(Boolean).slice(0, 40);
      if (!cmds.length) return send(400, { error: '没有要执行的指令' });
      // 同一份能力必须同一套规矩：/api/cmd 有 900 字符上限，这里以前没有，
      // 于是"太长会被拒"的那条指令换个入口就能发出去。
      const tooLong = cmds.findIndex(c => c.length > 900);
      if (tooLong >= 0) return send(400, { error: '第 ' + (tooLong + 1) + ' 条超过 900 字符（和「控制台」单条发的上限一致），这条没发出去' });
      cmds.forEach(c => audit('panel', '[batch] ' + c));
      // 一条连接跑完整个批次：以前是一条连接一条指令，40 条就是 80 行 RCON 日志
      let outs = null, err = '';
      try { outs = await rcon.run(cmds); } catch (e) { err = e.message; }
      const short = outs && outs.length !== cmds.length;
      return send(200, {
        results: cmds.map((c, i) => ({ cmd: c, out: outs ? String(outs[i] === undefined ? '' : outs[i]).trim() : '错误: ' + err })),
        error: err || '',
        // 一条连接跑 40 条时中途断掉，回文会比指令少；少了的那些绝不能显示成"空白但成功"
        warn: short ? ('只收到 ' + outs.length + ' / ' + cmds.length + ' 条回文，后面 ' + (cmds.length - outs.length) +
          ' 条到底发没发出去不确定（服务端可能中途断了），去日志里核对一下' + (err ? '；错误：' + err : '')) : ''
      });
    }

    if (u.pathname === '/api/givens') {
      // 「最近给过什么」读的是磁盘指令台账，所以面板重启过也还在；一键重发只是把那条指令填回输入框，不替你发
      const want = qpNum(u.searchParams, 'n', 12, 1, 40);
      const rows = [];
      try {
        const days = fs.readdirSync(LEDGER_DIR).filter(f2 => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f2)).sort().reverse().slice(0, 3);
        for (const f2 of days) {
          const ls = fs.readFileSync(path.join(LEDGER_DIR, f2), 'utf8').split('\n').filter(Boolean);
          for (let i = ls.length - 1; i >= 0 && rows.length < want; i--) {
            let e = null; try { e = JSON.parse(ls[i]); } catch (er) {}
            if (!e || !e.cmd) continue;
            if (!/^(give|clear)\b/i.test(e.cmd)) continue;
            // err 为空不等于成功：判据和 /api/give 共用文件上方的 GV_FAIL_RE，别在两处各写一份正则
            rows.push({ at: e.at, cmd: e.cmd, who: e.who || '', out: e.out || '', err: e.err || '',
              ok: !e.err && !GV_FAIL_RE.test(String(e.out || '')) });
          }
          if (rows.length >= want) break;
        }
      } catch (e) {}
      return send(200, { rows, note: rows.length ? '' : '台账里还没有 give/clear 记录（发过一次东西之后这里就会有内容）' });
    }
    if (u.pathname === '/api/find') {
      // 全局找人：一个名字进来，把"他到底算什么状态"一次说完（在线/存档/缓存/名单/假人/UUID 对不对得上）
      const nm = String(u.searchParams.get('name') || '').trim();
      const safe = safeName(nm);
      if (!safe) return send(400, { error: '名字不合法（只能字母数字下划线 2-16 位）' });
      const uu = offlineUUID(safe);
      const cache = json(path.join(SERVER_DIR, 'usercache.json'), []);
      const uname = json(path.join(SERVER_DIR, 'usernamecache.json'), {});
      const inCache = cache.filter(e => String(e.name || '').toLowerCase() === safe.toLowerCase()).map(e => ({ uuid: e.uuid, v: uuidVersion(e.uuid) }));
      const unames = Object.entries(uname).filter(([k, v]) => String(typeof v === 'string' ? v : (v && v.name) || '').toLowerCase() === safe.toLowerCase())
        .map(([k]) => ({ uuid: k, v: uuidVersion(k) }));
      const ops = json(path.join(SERVER_DIR, 'ops.json'), []).filter(o => String(o.name).toLowerCase() === safe.toLowerCase());
      const wl = json(path.join(SERVER_DIR, 'whitelist.json'), []).filter(o => String(o.name).toLowerCase() === safe.toLowerCase());
      const ban = json(path.join(SERVER_DIR, 'banned-players.json'), []).filter(o => String(o.name).toLowerCase() === safe.toLowerCase());
      const doll = dollUuidReg()[safe.toLowerCase()] || '';
      const running = await portOpen(+(readProps()['server-port'] || 25565));
      const onl = running ? (await onlineNames()).filter(x => x.toLowerCase() === safe.toLowerCase()) : [];
      const files = [];
      // 盘上的档案文件名是带横线的 UUID（4bd0428b-f70c-…）；以前这里把所有候选都去掉横线再 stat，
      // 于是 32 位裸 hex 永远找不到文件，页面显示"盘上没有档案"，而 /api/playerinfo 能打开同一份。
      const dashUuid = u => {
        const s = String(u || '').toLowerCase(), h = s.replace(/-/g, '');
        return /^[0-9a-f]{32}$/.test(h) ? [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-') : s;
      };
      for (const u2 of new Set([uu, ...inCache.map(x => dashUuid(x.uuid)), ...unames.map(x => dashUuid(x.uuid)), dashUuid(doll)]
        .map(x => String(x || '').toLowerCase()).filter(Boolean))) {
        // players/data 下是 .dat **和 .dat_old**，advancements / stats 下是 .json ——
        // 后缀搞错（或者漏了 .dat_old）就会"查不到"却让人以为真没有：/api/forget 就漏过一次，搬完还剩半个。
        for (const [subs, exts] of PLAYER_FILE_SPEC) for (const sub of subs) {
          for (const ext of exts) {
            // 跨所有世界找：多世界服上副本世界里也有一份，只看主世界会报"没档案"
            for (const wd of allWorldDirs()) {
              const p2 = path.join(wd, sub, u2 + '.' + ext);
              try { const st2 = fs.statSync(p2);
                files.push({ where: worldLabel(wd) + '/' + sub.replace(path.sep, '/'), uuid: u2.slice(0, 8) + '…', name: ext, bytes: st2.size, mtime: st2.mtimeMs });
                break; } catch (e2) {}
            }
          }
        }
      }
      // 不能只比离线 UUID：假人/正版档案用的是 Mojang UUID（盘上真文件名），
      // 以前这里 hasSave=false 而下面 files 又列出一个文件，页面自相矛盾。
      const hasSave = files.length > 0;
      const verdict = [];
      if (onl.length) verdict.push('现在在线');
      if (ban.length) verdict.push('在封禁名单里');
      if (ops.length) verdict.push('是管理员（ops.json 有 ' + ops.length + ' 条）');
      if (wl.length) verdict.push('在白名单里');
      if (hasSave) verdict.push('存档里有他的角色数据');
      if (doll || unames.some(x => x.v !== '3') || inCache.some(x => x.v !== '3')) verdict.push('有名字带着非离线 UUID —— 可能被拿来造过假人');
      if (!verdict.length) verdict.push('哪儿都不在：没在线、没存档、没缓存、不在任何名单里');
      return send(200, { name: safe, offlineUUID: uu, verdict, online: onl.length > 0, hasSave, ops: ops.length, whitelist: wl.length,
        banned: ban.length, inUsercache: inCache, inUsernamecache: unames, dollUuid: doll, files: files.sort((a, b2) => b2.mtime - a.mtime) });
    }
    if (u.pathname === '/api/log') {
      const n = qpNum(u.searchParams, 'n', 300, 1, 1200);
      return send(200, { lines: tailLog(n, u.searchParams.get('f')) });
    }

    // ---------- 身份 ----------
    if (u.pathname === '/api/notes/export') {
      if (req.method !== 'GET') return send(405, { error: 'GET only' });
      return send(200, {
        format: 'mcpanel-notes', version: 1, exportedAt: Date.now(),
        notes: listPlayerNotes().map(x => ({ name: x.name, note: x.note, tags: x.tags.slice(), updatedAt: x.updatedAt || 0 }))
      });
    }
    if (u.pathname === '/api/notes/import') {
      if (req.method !== 'POST') return send(405, { error: 'POST only' });
      const b = await readBody(req);
      if (b.format !== undefined && b.format !== 'mcpanel-notes') return send(400, { error: '不是面板导出的玩家备注文件（format 应为 mcpanel-notes）' });
      if (b.version !== undefined && Number(b.version) !== 1) return send(400, { error: '不支持的备注文件版本' });
      if (!Array.isArray(b.notes)) return send(400, { error: 'notes 要是数组' });
      if (b.notes.length > 1000) return send(400, { error: '一次最多导入 1000 条备注' });
      const valid = [], skipped = [], seen = new Set();
      for (let i = 0; i < b.notes.length; i++) {
        const raw = b.notes[i];
        const p = parsePlayerNoteInput(raw);
        const label = raw && typeof raw === 'object' && typeof raw.name === 'string' ? raw.name.slice(0, 24) : ('第 ' + (i + 1) + ' 条');
        if (p.error) { skipped.push({ index: i, name: label, reason: p.error }); continue; }
        if (seen.has(p.key)) { skipped.push({ index: i, name: p.name, reason: '同一次导入里名字重复，已跳过后一条' }); continue; }
        seen.add(p.key);
        const ts = Number(raw.updatedAt);
        const updatedAt = Number.isFinite(ts) && ts > 0 && ts < 4102444800000 ? Math.floor(ts) : Date.now();
        valid.push({ name: p.name, key: p.key, note: p.note, tags: p.tags, updatedAt });
      }
      const existing = valid.filter(x => PLAYER_NOTES[x.key]).length;
      if (!b.confirm) return send(200, {
        dryRun: true, total: b.notes.length, overwrite: existing, newCount: valid.length - existing,
        valid: valid.map(x => ({ name: x.name, tags: x.tags.slice(), noteLen: x.note.length })), skipped
      });
      if (!valid.length) return send(400, { error: '没有可导入的有效备注' + (skipped.length ? '（跳过 ' + skipped.length + ' 条）' : '') });
      const next = Object.create(null);
      for (const k of Object.keys(PLAYER_NOTES)) next[k] = PLAYER_NOTES[k];
      for (const x of valid) next[x.key] = { name: x.name, note: x.note, tags: x.tags.slice(), updatedAt: x.updatedAt };
      if (!writeJsonSafe(NOTES_F, next)) return send(500, { error: '导入没能写进 player-notes.json（文件读坏了或面板目录不可写），未改动原备注。' });
      PLAYER_NOTES = next;
      audit('panel', '导入玩家备注 ' + valid.length + ' 条（覆盖 ' + existing + '，跳过 ' + skipped.length + '）');
      return send(200, { ok: true, dryRun: false, imported: valid.length, overwrite: existing, skipped, notes: listPlayerNotes() });
    }
    if (u.pathname === '/api/notes') {
      if (req.method === 'GET') {
        const bad = jsonIsBad(NOTES_F);
        return send(200, {
          notes: listPlayerNotes(), bad,
          note: bad ? 'player-notes.json 读不出来，修改前先在面板目录里修好或删掉它。' : '备注保存在 panel/player-notes.json，不进游戏存档。'
        });
      }
      if (req.method !== 'POST') return send(405, { error: 'POST only' });
      const b = await readBody(req);
      const nm = safeName(b.name);
      if (!nm) return send(400, { error: '玩家名只能是 2-16 位字母、数字或下划线' });
      const key = nm.toLowerCase();
      if (PNOTE_RESERVED.has(key)) return send(400, { error: '这个保留键不能当玩家名' });
      const act = b.action === undefined ? 'save' : String(b.action);
      if (act === 'delete') {
        if (!PLAYER_NOTES[key]) return send(404, { error: '找不到这个玩家的备注' });
        const prev = PLAYER_NOTES[key];
        delete PLAYER_NOTES[key];
        if (!writeJsonSafe(NOTES_F, PLAYER_NOTES)) {
          PLAYER_NOTES[key] = prev;
          return send(500, { error: '删除没能写进 player-notes.json（文件读坏了或面板目录不可写），备注已恢复。' });
        }
        audit('panel', '删除玩家备注 ' + prev.name);
        return send(200, { ok: true, notes: listPlayerNotes() });
      }
      if (act !== 'save') return send(400, { error: 'action 只认 save / delete' });
      if (b.note !== undefined && typeof b.note !== 'string') return send(400, { error: '备注要是文本' });
      const rawNote = String(b.note === undefined ? '' : b.note).replace(/\r\n?/g, '\n');
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawNote)) return send(400, { error: '备注里不能有控制字符' });
      const note = rawNote.trim();
      if (note.length > 300) return send(400, { error: '备注最多 300 个字符' });
      const tags = [];
      if (b.tags !== undefined) {
        if (!Array.isArray(b.tags)) return send(400, { error: 'tags 要是字符串数组' });
        if (b.tags.length > 20) return send(400, { error: '标签太多（最多 5 个）' });
        for (const rawTag of b.tags) {
          if (typeof rawTag !== 'string') return send(400, { error: '标签必须是字符串' });
          const t = rawTag.trim();
          if (!t) continue;
          if (t.length > 12) return send(400, { error: '单个标签最多 12 个字符' });
          if (/[\x00-\x1f\x7f]/.test(t)) return send(400, { error: '标签里不能有换行或控制字符' });
          if (!tags.includes(t)) tags.push(t);
        }
      }
      if (tags.length > 5) return send(400, { error: '最多 5 个标签' });
      if (!note && !tags.length) return send(400, { error: '备注和标签至少要填一项（要删除请点删除）' });
      const prev = PLAYER_NOTES[key] ? Object.assign({}, PLAYER_NOTES[key]) : null;
      PLAYER_NOTES[key] = { name: nm, note, tags, updatedAt: Date.now() };
      if (!writeJsonSafe(NOTES_F, PLAYER_NOTES)) {
        if (prev) PLAYER_NOTES[key] = prev; else delete PLAYER_NOTES[key];
        return send(500, { error: '备注没能写进 player-notes.json（文件读坏了或面板目录不可写），已恢复原内容。' });
      }
      audit('panel', '保存玩家备注 ' + nm + (tags.length ? '（标签：' + tags.join('、') + '）' : ''));
      return send(200, { ok: true, note: Object.assign({}, PLAYER_NOTES[key]), notes: listPlayerNotes() });
    }
    if (u.pathname === '/api/identity') {
      const cache = json(path.join(SERVER_DIR, 'usercache.json'), []);
      const map = {}; for (const c of cache) map[String(c.uuid).toLowerCase()] = c.name;
      const ops = json(path.join(SERVER_DIR, 'ops.json'), []);
      // usercache 会被清/过期，ops.json 里的名字是常驻的，拿它兜底至少管理员不会显示成裸 UUID
      for (const o of ops) if (o && o.uuid && o.name && !map[String(o.uuid).toLowerCase()]) map[String(o.uuid).toLowerCase()] = String(o.name);
      const inSave = savePlayerUUIDs();
      const rows = inSave.map(uuid => ({ uuid, name: map[uuid] || null, isOp: ops.some(o => String(o.uuid).toLowerCase() === uuid) }));
      for (const c of cache) { const uu = String(c.uuid).toLowerCase();
        if (!inSave.includes(uu)) rows.push({ uuid: uu, name: c.name, isOp: ops.some(o => String(o.uuid).toLowerCase() === uu) }); }
      const reg = scoreboardRegisteredNames();
      const authK = authBackendInfo();
      if (authK.kind === 'hyper') {
        const hs = hyperPasswordHolders();
        const opNames = new Set(ops.map(o => String(o && o.name || '').toLowerCase()).filter(Boolean));
        return send(200, { rows, unnamed: rows.filter(r => !r.name).length,
          registeredNote: 'Hyper Login 的密码在命令存储 xhl 里，不在 login_password 计分板里；这份清单从落盘的 command_storage.dat 读，可能有几分钟延迟。',
          holders: hs.map(h => ({ name: h.name, world: '' })),
          adminsWithPw: hs.filter(h => h.known && opNames.has(String(h.name).toLowerCase())).map(h => String(h.name).toLowerCase()) });
      }
      return send(200, { rows, unnamed: rows.filter(r => !r.name).length,
        registeredNote: '`scoreboard players list` 在 26.3 是坏的（有条目也回 no scores to show），这份清单改从落盘的 scoreboard.dat 读，可能有几分钟延迟。',
        // 这里只给名字，不给 score：scoreboard 的分数就是登录密码本身，
        // 之前原样塞进响应体，等于把所有人的明文密码发到「身份」页的 DevTools/HAR 里。
        holders: storedPasswordHolders().map(h => ({ name: h.name, world: h.world })),
        adminsWithPw: Array.isArray(reg.names) ? reg.names : null });
    }
    if (u.pathname === '/api/reverse' && req.method === 'POST') {
      const b = await readBody(req);
      const names = String(b.names || '').split(/[\s,，、;；]+/).map(s => s.trim()).filter(Boolean).slice(0, 200);
      const inSave = new Set(savePlayerUUIDs());
      const cmap = {}; for (const c of json(path.join(SERVER_DIR, 'usercache.json'), [])) cmap[String(c.uuid).toLowerCase()] = c.name;
      audit('panel', '反查名字: ' + names.join(','));
      return send(200, { results: names.map(n => {
        if (!NAME_RE.test(n)) return { name: n, error: '名字不合法' };
        const uu = offlineUUID(n);
        return { name: n, uuid: uu, inSave: inSave.has(uu), cachedAs: cmap[uu] || null };
      }), saveUUIDs: [...inSave] });
    }

    // ---------- 传送 ----------
    if (u.pathname === '/api/tp' && req.method === 'POST') {
      const b = await readBody(req);
      const tgt = safeSel(b.target); if (!tgt) return send(400, { error: '目标不合法（玩家名或 @a/@p/@e 选择器）' });
      const mode = b.mode || 'xyz';
      let cmd, useDim = b.dim;
      if (mode === 'to') {
        const dest = safeSel(b.dest); if (!dest) return send(400, { error: '目的地目标不合法' });
        cmd = 'tp ' + tgt + ' ' + dest;
      } else if (mode === 'spawn') {
        cmd = 'tp ' + tgt + ' ' + num(b.x || 0, 'X') + ' ' + num(b.y || 100, 'Y') + ' ' + num(b.z || 0, 'Z');
      } else if (mode === 'world') {
        const w = worldSpawn();
        if (!w) return send(400, { error: '读不到 level.dat 里的世界出生点' });
        cmd = 'tp ' + tgt + ' ' + w.x + ' ' + w.y + ' ' + w.z;
        useDim = w.dim;
      } else {
        cmd = 'tp ' + tgt + ' ' + num(b.x, 'X') + ' ' + num(b.y, 'Y') + ' ' + num(b.z, 'Z');
        if (b.yaw !== undefined && b.yaw !== '' && b.pitch !== undefined && b.pitch !== '') {
          cmd += ' ' + num(b.yaw, '朝向') + ' ' + num(b.pitch, '俯仰');
        }
      }
      if (useDim) {
        const d = String(useDim).trim().toLowerCase();
        // 26.3 里下界叫 minecraft:the_nether，写 nether 会被服务端判成 Unknown dimension
        const alias = { overworld: 'minecraft:overworld', nether: 'minecraft:the_nether', the_nether: 'minecraft:the_nether',
          the_end: 'minecraft:the_end', end: 'minecraft:the_end' };
        // 用普通对象查表时必须 hasOwn：alias['constructor'] 是真值，会绕过校验把
        // "function Object()..." 拼进 RCON 指令（和 /api/ban 那次同类）。
        let full = hasOwn(alias, d) ? alias[d] : '';
        if (!full) {
          if (!/^[a-z0-9_.-]+:[a-z0-9_:.\/-]+$/.test(d)) return send(400, { error: '维度名不合法' });
          full = d;
        }
        cmd = 'execute in ' + full + ' run ' + cmd;
      }
      audit('panel', cmd);
      const out = (await rcon.cmd(cmd)).trim();
      const ok = !OP_FAIL_RE.test(out);
      return send(200, { cmd, ok, out: out || '已执行' });
    }

    // ---------- 玩家操作 ----------
    if (u.pathname === '/api/playerop' && req.method === 'POST') {
      const b = await readBody(req);
      const t = safeSel(b.target); if (!t) return send(400, { error: '目标不合法' });
      let cmd = null;
      if (b.op === 'gamemode') { const g = ['survival', 'creative', 'adventure', 'spectator'].includes(b.v) ? b.v : null; if (!g) return send(400, { error: '模式不合法' }); cmd = 'gamemode ' + g + ' ' + t; }
      else if (b.op === 'heal') cmd = 'effect give ' + t + ' minecraft:instant_health 1 4 true';
      else if (b.op === 'feed') cmd = 'effect give ' + t + ' minecraft:saturation 1 4 true';
      else if (b.op === 'xp') {
        const xs = String(b.v == null ? '' : b.v).trim();
        if (!/^\d{1,6}$/.test(xs)) return send(400, { error: '经验值要是 1~100000 的整数（原版 /xp add 不收小数）' });
        const n = parseInt(xs, 10);
        if (n < 1 || n > 100000) return send(400, { error: '经验值要在 1~100000 之间' });
        cmd = 'xp add ' + t + ' ' + n + ' points';
      }
      else if (b.op === 'kill') cmd = 'kill ' + t;
      else if (b.op === 'give') {
        // 和 /api/give 同一套口径：以前这里允许 a:b:c、数量也不封顶，等于从"在线玩家"页能绕过发放页的限制
        let it = String(b.item || '').trim().toLowerCase();
        if (!GIVE_ID_RE.test(it) || it.length > 160) return send(400, { error: '物品 ID 不合法' });
        if (!it.includes(':')) it = 'minecraft:' + it;
        let c = parseInt(b.count === undefined || b.count === '' ? '1' : b.count, 10);
        if (!Number.isFinite(c)) c = 1;
        c = Math.max(1, Math.min(c, 6400));
        cmd = 'give ' + t + ' ' + it + ' ' + c;
      }
      else if (b.op === 'effect') cmd = 'effect clear ' + t;
      if (!cmd) return send(400, { error: '未知操作' });
      audit('panel', cmd);
      const out = (await rcon.cmd(cmd)).trim();
      const ok = !OP_FAIL_RE.test(out);
      return send(200, { cmd, ok, out: out || '已执行' });
    }

    // ---------- 封禁 ----------
    if (u.pathname === '/api/bans') {
      const bp = json(path.join(SERVER_DIR, 'banned-players.json'), []);
      const bi = json(path.join(SERVER_DIR, 'banned-ips.json'), []);
      const wl = json(path.join(SERVER_DIR, 'whitelist.json'), []);
      const bad = {
        players: jsonIsBad(path.join(SERVER_DIR, 'banned-players.json')),
        ips: jsonIsBad(path.join(SERVER_DIR, 'banned-ips.json')),
        whitelist: jsonIsBad(path.join(SERVER_DIR, 'whitelist.json'))
      };
      return send(200, {
        players: bp,
        ips: bi,
        whitelist: wl,
        unreadable: bad,
        warn: bad.players || bad.ips || bad.whitelist
          ? '这些名单文件解析不了，下面显示的不是"名单为空"：' + [bad.players && 'banned-players.json', bad.ips && 'banned-ips.json', bad.whitelist && 'whitelist.json'].filter(Boolean).join('、')
            + '。先修文件（或在服务端里重新执行一次名单命令）再相信这一页。'
          : '',
        // 排了自动解封 ≠ 会跑成：面板当时没在跑，一次性任务会过期停用而且不补跑，那时人还封着、
        // 界面上却什么都没说。所以把"任务还活着吗 / 跑的时候有没有报错 / 这人现在还在封禁名单里吗"一起回出去。
        tempbans: JOBS.filter(j => /^tempban:/.test(String(j.tag || ''))).map(j => {
          const nm = String(j.tag).slice(8);
          return { name: nm, at: +j.runAt || 0, jobId: j.id, enabled: !!j.enabled, err: String(j.lastError || ''), lastRun: +j.lastRun || 0,
            stillBanned: bp.some(x => String(x.name).toLowerCase() === nm.toLowerCase()) };
        }).sort((a, b) => a.at - b.at)
      });
    }
    if (u.pathname === '/api/ban' && req.method === 'POST') {
      const b = await readBody(req);
      const a = b.action, n = safeName(b.name);
      if (a !== 'list' && !n) return send(400, { error: '名字不合法（只能字母数字下划线 2-16 位）' });
      // 临时封禁的分钟数在**发 ban 之前**就要判掉：判晚了就是"人已经封了，回你一个 400"，
      // 用户看到的是一句报错，而游戏里人真被封住了、还永远不会自动解。
      let tempMins = 0;
      if (a === 'ban' && b.tempMin !== undefined && b.tempMin !== '' && b.tempMin !== null) {
        tempMins = +b.tempMin;
        if (!(tempMins >= 1 && tempMins <= 1440)) {
          return send(400, { error: '临时封禁要在 1 到 1440 分钟之间（现在是「' + String(b.tempMin).slice(0, 12) + '」）—— 不像样的数我不替你猜一个' });
        }
      }
      const map = { ban: 'ban ' + n, pardon: 'pardon ' + n, kick: 'kick ' + n,
        wladd: 'whitelist add ' + n, wlremove: 'whitelist remove ' + n,
        op: 'op ' + n, deop: 'deop ' + n, list: 'whitelist list' };
      if (!hasOwn(map, a)) return send(400, { error: '未知动作' });
      const br = (a === 'ban' || a === 'kick') ? banReasonText(b.reason) : '';
      if (br) map[a] += ' ' + br;
      audit('panel', map[a]);
      const out = await rcon.cmd(map[a]);
      const res = { cmd: map[a], out, ok: !OP_FAIL_RE.test(String(out || '')) };
      // /ban 对"服务端不认识的离线名"会正常返回一句话而不抛异常；只有回读 banned-players.json
      // 才能知道到底封没封上。临时封禁尤其不能先排自动解封 —— 人没封上、任务却到点 pardon。
      if (a === 'ban') {
        const bannedNow = json(path.join(SERVER_DIR, 'banned-players.json'), [])
          .some(x => String((x && x.name) || '').toLowerCase() === n.toLowerCase());
        if (!bannedNow && tempMins) {
          audit('warn', '封禁没有生效（' + n + '，服务端回：' + String(out).replace(/\s+/g, ' ').slice(0, 100) + '），没有排自动解封');
          return send(409, { cmd: map[a], out, error: '服务端没有把 ' + n + ' 写进封禁名单，这次没有排自动解封。'
            + '原样回文：' + String(out).replace(/\s+/g, ' ').slice(0, 160) });
        }
        if (!bannedNow) res.warn = '命令跑完了，但 banned-players.json 里没有 ' + n + ' —— 服务端可能不认这个名字，去「封禁列表」确认一眼。';
        if (!bannedNow) res.ok = false;
      }
      if (a === 'ban' && tempMins) {
        const same = [];
        for (let i = JOBS.length - 1; i >= 0; i--) if (JOBS[i].tag === 'tempban:' + n) { same.push(JOBS[i].id); JOBS.splice(i, 1); }
        const at = Date.now() + tempMins * 60000;
        const j = newJob({ name: '自动解封 ' + n, kind: 'once', runAt: at, cmds: ['pardon ' + n], tag: 'tempban:' + n });
        JOBS.push(j);
        if (!saveJobs()) res.warn = (res.warn ? res.warn + ' ' : '') + '自动解封任务只在内存里，没能写进 jobs.json（重启面板后会消失）—— 请手动记一下到点解封。';
        audit('panel', '排入自动解封 ' + n + '（' + tempMins + ' 分钟后，任务 ' + j.id + '）'
          + (same.length ? '；先撤掉了同一人的 ' + same.length + ' 条旧自动解封任务' : ''));
        res.unbanAt = at; res.unbanJob = j.id; res.unbanMin = tempMins; res.replaced = same;
      }
      // op / deop 是最容易骗人的两个：命令回 "Nothing changed. The player is not an operator"，
      // 而盘上那条还在 —— 离线服按名字算 UUID，旧 op 名的大小写两种拼法是两个不同的人，deop 只会碰到缓存里那个。
      // 所以回查 ops.json 才算数，不然界面看着像成功。
      if (a === 'op' || a === 'deop') {
        const still = json(path.join(SERVER_DIR, 'ops.json'), []).some(o => String(o.name).toLowerCase() === n.toLowerCase());
        res.isOp = still; res.want = a === 'op';
        if (still !== (a === 'op')) { res.ok = false; res.warn = '命令跑完了，但 ops.json 没按预期变化 —— 这个大小写的名字在档案缓存里对应另一个 UUID，'
          + '/op 和 /deop 都碰不到它。要清掉盘上那条，去「安全」页用「从 ops.json 里摘掉」（面板会先备份、留审计）。';
        }
      }
      return send(200, res);
    }

    // ---------- ops.json 直改：处理命令删不掉的孤儿管理员条目 ----------
    if (u.pathname === '/api/ops' && req.method === 'GET') {
      const cache = json(path.join(SERVER_DIR, 'usercache.json'), []);
      const opsBad = jsonIsBad(path.join(SERVER_DIR, 'ops.json'));
      return send(200, { ops: json(path.join(SERVER_DIR, 'ops.json'), []).map(o => {
        const nm = String(o.name || '');
        return { name: nm, uuid: String(o.uuid || ''), level: o.level,
          // 条目的 UUID 是不是"这个名字本身"算出来的；不是就说明它和 deop 解析的是两个人
          selfUUID: offlineUUID(nm).toLowerCase() === String(o.uuid || '').toLowerCase(),
          inCache: cache.some(e => String(e.name || '').toLowerCase() === nm.toLowerCase()) };
      }), unreadable: opsBad,
      // 没有这条标记时，"读不出来"会和"真的一个管理员都没有"长得一模一样
      warn: opsBad ? 'ops.json 现在解析不了，下面这份名单不可信（不是"没有管理员"）' : '' });
    }
    if (u.pathname === '/api/ops' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.act !== 'drop') return send(400, { error: '只支持 act=drop（命令能做的请走「取消OP」）' });
      const n = safeName(b.name); if (!n) return send(400, { error: '名字不合法' });
      const F = path.join(SERVER_DIR, 'ops.json');
      const all = json(F, []);
      if (jsonIsBad(F)) return send(500, { error: 'ops.json 读不出来（文件在但解析失败），不改这个文件 —— 这种情况下写回等于把管理员名单清空。' });
      if (!Array.isArray(all)) return send(500, { error: 'ops.json 内容不是一个数组，不敢照着改' });
      const hit = all.filter(o => String(o.name).toLowerCase() === n.toLowerCase());
      if (!hit.length) return send(400, { error: 'ops.json 里没有 ' + n + '，不需要摘' });
      const keep = all.filter(o => String(o.name).toLowerCase() !== n.toLowerCase());
      if (b.confirm !== true) return send(200, { dryRun: true, name: n, removed: hit.map(o => ({ name: o.name, uuid: o.uuid })),
        left: keep.map(o => o.name),
        note: '确认后：先把整份 ops.json 备份进 panel\\config-history，再删掉这些条目。'
          + '服务端内存里可能还留着 —— 下次任何人跑 /op 或 /deop，服务端会按内存整份写回，这条可能复活；要根治只能重启游戏服。' });
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const bak = path.join(__dirname, 'config-history', 'ops-' + stamp + '.json');
      try { fs.copyFileSync(F, bak); } catch (e) { return send(500, { error: '备份 ops.json 失败，已取消不动原文件：' + e.message }); }
      // 先写到同目录临时文件再整体替换：写一半失败/进程被杀时，ops.json 不会变成半截 JSON。
      if (!writeJsonSafe(F, keep)) return send(500, { error: '写入失败（备份已在 ' + path.basename(bak) + '）：ops.json 没被改动，请检查面板目录/服务端目录是否可写' });
      audit('panel', '[ops.json 直改] 摘掉 ' + n + ' 的 ' + hit.length + ' 条管理员记录（备份 ' + path.basename(bak)
        + '，剩下：' + (keep.map(o => o.name).join('/') || '一个都不剩') + '）');
      return send(200, { name: n, removed: hit.map(o => ({ name: o.name, uuid: o.uuid })), left: keep.map(o => o.name),
        backup: path.basename(bak),
        note: '盘上已经摘掉。但服务端内存里可能还有这一条：下次有 /op 或 /deop 时它会按内存整份写回 ops.json，条目可能复活。'
          + '要彻底确认就得重启游戏服（重启由你决定）。' });
    }
    // ---------- 在线玩家批量操作（10 人服出事时最缺的一个动作）----------
    // 规矩：指令模板固定写死在这里，人名逐个过 safeName，一次最多 10 个，且必须"预览 → 确认"两步。
    // 面板不做"任意指令批量版"那种事 —— 那是控制台该干的，而且它有单条长度上限和审计。
    const BULK_GM = ['survival', 'creative', 'adventure', 'spectator'];
    if (u.pathname === '/api/playerbulk' && req.method === 'POST') {
      const b = await readBody(req);
      const act = String(b.action || '');
      const LABEL = { kick: '踢出下线', to: '传送到某人身边', spawn: '传送到世界出生点', gm: '改游戏模式' };
      if (!hasOwn(LABEL, act)) return send(400, { error: 'action 只能是 kick / to / spawn / gm（现在是 ' + act.slice(0, 16) + '）' });
      const raw = Array.isArray(b.targets) ? b.targets : String(b.targets || '').split(/[\s,，、;；]+/);
      const names = [], bad = [];
      for (const x0 of raw) {
        const s = String(x0 || '').trim(); if (!s) continue;
        const nm = safeName(s);
        if (nm) { if (!names.some(v => v.toLowerCase() === nm.toLowerCase())) names.push(nm); } else bad.push(s.slice(0, 20));
      }
      if (!names.length) return send(400, { error: '一个合法玩家名都没有' + (bad.length ? '（被拒：' + bad.join('、') + '）' : '') });
      if (names.length > 10) return send(400, { error: '一次最多 10 个人（现在 ' + names.length + ' 个）—— 确认框要能一眼看完都动了谁' });
      const w0 = act === 'spawn' ? worldSpawn() : null;
      if (act === 'spawn' && !w0) return send(500, { error: '读不到世界出生点（level.dat 里没有 Data.spawn），这条不发' });
      const wDim = w0 ? (String(w0.dim || 'overworld').includes(':') ? String(w0.dim) : 'minecraft:' + String(w0.dim || 'overworld')) : '';
      let dest = '', mode = '';
      if (act === 'to') { dest = safeName(String(b.dest || '').trim()) || ''; if (!dest) return send(400, { error: '要传送到谁身边？给一个合法玩家名' }); }
      if (act === 'gm') { mode = String(b.mode || ''); if (BULK_GM.indexOf(mode) < 0) return send(400, { error: '游戏模式只能是 ' + BULK_GM.join(' / ') }); }
      const cmds = names.map(n => act === 'kick' ? 'kick ' + n + ' ' + String(b.note || '面板批量踢出').replace(/[\r\n\0]/g, ' ').slice(0, 60)
        : act === 'to' ? 'tp ' + n + ' ' + dest
          : act === 'spawn' ? 'execute in ' + wDim + ' run tp ' + n + ' ' + w0.x + ' ' + w0.y + ' ' + w0.z
            : 'gamemode ' + mode + ' ' + n);
      // 荒唐组合要在"给预览"之前就拒，否则确认框会先邀请用户确认一条根本没意义的指令
      if (act === 'to' && dest && names.some(n => n.toLowerCase() === dest.toLowerCase()))
        return send(400, { error: dest + ' 既在被操作名单里又是传送目标 —— 把自己传给自己没意义，把它从名单里去掉' });
      if (b.confirm !== true) return send(200, {
        dryRun: true, action: act, label: LABEL[act], targets: names, cmds,
        note: '确认后一次连接发 ' + cmds.length + ' 条指令（' + LABEL[act] + '）。这是会把人从游戏里弄走的动作，看清楚名单再确认。'
      });
      if (!javaProc()) return send(400, { error: '服务端现在没在跑 —— 批量' + LABEL[act] + '要连 RCON，一条都不会发出去。' });
      audit('panel', '[批量' + LABEL[act] + '] ' + names.length + ' 人：' + names.join('、'));
      let outs = null, err = '';
      try { outs = await rcon.run(cmds); } catch (e) { err = e.message; }
      // /api/online 本来就是实时读 RCON、没有缓存；有缓存的是事件流和新事件计数
      memoClear('feed'); memoClear('ne');
      const short = outs && outs.length !== cmds.length;
      return send(200, {
        action: act, label: LABEL[act], targets: names,
        results: names.map((n, i) => ({ name: n, cmd: cmds[i], out: outs ? String(outs[i] === undefined ? '' : outs[i]).trim() : '错误: ' + err })),
        error: err,
        warn: short ? ('只收到 ' + outs.length + ' / ' + cmds.length + ' 条回文，后面 ' + (cmds.length - outs.length) + ' 条发没发出去不确定，去日志核对') : ''
      });
    }

    if (u.pathname === '/api/forget' && req.method === 'POST') {
      // 「忘掉这个名字」：把 /api/find 查出来的残留一次清掉。和假人的 purge 是两码事 ——
      // 那条只处理假人（拒绝管理员名和 v3 UUID），这条专门收尾"真人名字留下的空壳"：
      // 一次失败的档案查询会在 usercache 里留一条，一个进过服的人会在盘上留 .dat。
      // 关键取舍：**文件是移走不是删掉**，移到 panel/forget-backup/<时间戳>/ 下面，随时能还原。
      const b = await readBody(req);
      const n = safeName(String(b.name || ''));
      if (!n) return send(400, { error: '名字不合法（只能字母数字下划线 2-16 位）' });
      const lk = n.toLowerCase(), uu = offlineUUID(n);
      const running = await portOpen(+(readProps()['server-port'] || 25565));
      const onl = running ? (await onlineNames()).filter(x => x.toLowerCase() === lk) : [];
      if (onl.length) return send(400, { error: n + ' 现在在线（' + onl[0] + '）—— 他下线时服务端会把名字再写回缓存，先踢掉或等他走' });
      const uuids = new Set();
      const addU = x => { const s = String(x || '').toLowerCase(); if (!s) return; uuids.add(s); uuids.add(s.replace(/-/g, '')); };
      addU(uu);
      const cache = json(path.join(SERVER_DIR, 'usercache.json'), []);
      const uname = json(path.join(SERVER_DIR, 'usernamecache.json'), {});
      const cacheRows = Array.isArray(cache) ? cache.filter(e => String(e.name || '').toLowerCase() === lk) : [];
      const unameRows = Object.entries(uname || {}).filter(([k, v]) => String(typeof v === 'string' ? v : (v && v.name) || '').toLowerCase() === lk);
      cacheRows.forEach(e => addU(e.uuid)); unameRows.forEach(([k]) => addU(k));
      const doll = dollUuidReg()[lk] || ''; if (doll) addU(doll);
      const files = [];
      // players/data 下是 .dat **和 .dat_old**（服务端每次存盘把上一份改名成 _old）。
      // 只列 .dat 会"清完还剩半个"—— 实测搬完 3 个文件后 8667ba71….dat_old 仍在原地。
      for (const u2 of uuids) {
        if (!/^[0-9a-f]{32}$/.test(u2.replace(/-/g, ''))) continue;
        for (const [subs, exts] of PLAYER_FILE_SPEC) for (const sub of subs) {
          for (const ext of exts) {
            // 跨所有世界收：只搬主世界的话，副本世界里那份会在下次同名上线时被人"复活"
            for (const wd of allWorldDirs()) {
              const p2 = path.join(wd, sub, u2 + '.' + ext);
              try { const st = fs.statSync(p2);
                if (st.isFile()) files.push({ p: p2, rel: worldLabel(wd) + '/' + sub.replace(path.sep, '/') + '/' + u2 + '.' + ext, bytes: st.size }); } catch (e2) {}
            }
          }
        }
      }
      const opsF = path.join(SERVER_DIR, 'ops.json');
      const opsAll = json(opsF, []);
      if (jsonIsBad(opsF)) return send(500, { error: 'ops.json 读不出来（文件在但解析失败），分不清 ' + n + ' 是不是管理员 —— 这次不动任何文件。先修好 ops.json 再来。' });
      const opsHit = opsAll.filter(o => String(o.name).toLowerCase() === lk);
      const bytes = files.reduce((t, x) => t + x.bytes, 0);
      // 硬闸：管理员名 + 盘上真有角色文件 = 拒绝。这一条是给"手滑点了自己号"兜底的 ——
      // 管理员本人的预览里会列出 5 个文件 125 KB，那是要命的数据，移到备份目录也是把角色搬走。
      // 只清名字缓存（只有名字缓存、盘上没档案的那种）不受这条影响。
      if (opsHit.length && files.length) return send(400, {
        error: n + ' 是管理员（ops.json 里有他），而且盘上有 ' + files.length + ' 个角色文件（' + bytes + ' B）—— '
          + '这里不动管理员的存档。要清管理员名下的残留，先在「身份与名字」页取消 OP；只是想看他有几个文件，用上面的「查他在哪儿」。'
      });
      if (b.confirm !== true) return send(200, {
        dryRun: true, name: n, uuids: [...uuids].filter(x => x.length === 36), files: files.map(x => ({ rel: x.rel, bytes: x.bytes })),
        bytes, cacheRows: cacheRows.length + unameRows.length, ops: opsHit.length, doll: !!doll,
        note: '确认后：' + (files.length ? files.length + ' 个文件先移到 panel/forget-backup\\<时间戳>\\（不删，可还原）' : '盘上没有这个名的文件')
          + '，再从 usercache / usernamecache 摘掉这个名字' + (doll ? '，并清掉面板的假人 UUID 登记' : '') + '。'
          // 2026-10-11 实测：面板摘掉的缓存条目**在服务端运行期间一定会回来** —— 同一行（UUID 和 expiresOn 逐字节相同）
          // 被内存里那份表整份写回。不是"可能"，是"会"。要彻底断只能重启游戏服。
          // 但这只是 MC 的 name→UUID 缓存：不给任何权限、不动任何存档，所以复活不等于这次清理白做了。
          + '【实测】服务端运行期间这两张表会由内存整份写回，摘掉的条目**会复活**（实测逐字节相同地回来）；要彻底断只能重启游戏服。'
          + '它只是 name→UUID 缓存，不给权限、不动存档，所以清理本身对存档/名单仍然生效。'
          + (opsHit.length ? '　★ 注意：这个名字还在 ops.json 里（管理员），这里只清残留，不动 ops 条目。' : '')
      });
      const moved = [], failed = [];
      if (files.length) {
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const bak = path.join(__dirname, 'forget-backup', stamp + '-' + lk);
        try { fs.mkdirSync(bak, { recursive: true }); } catch (e3) { }
        for (const x of files) {
          try {
            const dst = path.join(bak, x.rel.replace(/\//g, path.sep));
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            // 面板和服务端目录可能在不同分区（C:\ vs D:\）：rename 会 EXDEV，退化成复制 + 删源。
            try { fs.renameSync(x.p, dst); }
            catch (e5) {
              if (e5.code !== 'EXDEV') throw e5;
              fs.copyFileSync(x.p, dst); fs.unlinkSync(x.p);
            }
            moved.push(x.rel);
          } catch (e4) { failed.push(x.rel + '：' + e4.message); }
        }
      }
      const dropped = dropCacheEntries([...uuids]);
      if (doll) { try { const reg = dollUuidReg(); delete reg[lk];
        writeJsonSafe(DOLL_UUID_F, reg) || failed.push('假人登记没写回去（那个文件读坏了，已拒绝覆盖）'); } catch (e5) { failed.push('假人登记：' + e5.message); } }
      audit('panel', '[忘掉名字] ' + n + '：移走 ' + moved.length + ' 个文件（' + bytes + ' B）· 缓存 ' + dropped.join(' / ') + (failed.length ? ' · 失败：' + failed.join(' / ') : ''));
      return send(200, { name: n, moved, bytes, dropped, failed, ops: opsHit.length,
        // 缓存那一步是"会复活"的（见上面预览那条 note 的实测），文件移走才是这次真正留下的效果
        note: (dropped.length ? '缓存条目服务端运行期间会由内存整份写回（实测会复活）—— 要彻底断只能重启游戏服；' : '')
          + (moved.length ? '移走的 ' + moved.length + ' 个文件在 panel/forget-backup\\' + ' 里，随时能还原' : '盘上本来就没有这个名的文件'),
        warn: failed.length ? ('有 ' + failed.length + ' 项没做成：' + failed.join(' / ')) : '' });
    }

    if (u.pathname === '/api/whitelist/bulk' && req.method === 'POST') {
      const b = await readBody(req);
      const verb = b.action === 'remove' ? 'whitelist remove ' : 'whitelist add ';
      const names = String(b.names || '').split(/[\s,，、;；]+/).map(s => s.trim()).filter(Boolean).slice(0, 50);
      const good = [], bad = [];
      for (const n of names) { const nm = safeName(n); if (nm) good.push(nm); else bad.push(n + ': 名字不合法'); }
      good.forEach(nm => audit('panel', verb + nm));
      let outs = [], err = '', rconDown = false;
      // 一条连接跑完整批（以前一个名字一条连接，50 个名字就是 100 行 RCON 日志）
      if (good.length) { try { outs = await rcon.run(good.map(nm => verb + nm)); } catch (e) { err = e.message || String(e); rconDown = !!e.rconDown; } }
      // 整批失败时不能把"这一批整体失败"塞进 done 再回 200：界面会把它当第 N 个人名，
      // 弹绿色「处理了 N 个」，看起来像都成功了。失败就明确 409（RCON 不可用时）/ 502，一条都没发出去。
      if (err) return send(rconDown ? 409 : 502, { error: '这一批没有发出去：' + err, done: [], failed: good, bad, rconDown });
      const done = good.map((nm, i) => nm + ': ' + String(outs[i] === undefined ? '' : outs[i]).trim()).concat(bad);
      const rejected = good.filter((nm, i) => OP_FAIL_RE.test(String(outs[i] === undefined ? '' : outs[i])));
      return send(200, { done, warn: [
        outs.length !== good.length ? ('只收到 ' + outs.length + ' / ' + good.length + ' 条回文，后面几条发没发出去不确定，去日志核对') : '',
        rejected.length ? ('服务端没接受这 ' + rejected.length + ' 个名字：' + rejected.slice(0, 8).join('、')) : ''
      ].filter(Boolean).join('；') });
    }
    if (u.pathname === '/api/banip' && req.method === 'POST') {
      const b = await readBody(req);
      // 不认的动作不能默认成封禁：以前写错一个字母（pradon）会**把 IP 封掉**。
      if (b.action !== 'ban' && b.action !== 'pardon')
        return send(400, { error: 'action 只认 ban / pardon（收到「' + String(b.action).slice(0, 20) + '」），我不会替你猜' });
      const ip = String(b.ip || '').trim();
      if (!net.isIP(ip)) return send(400, { error: 'IP 格式不对' });
      const c = (b.action === 'pardon' ? 'pardon-ip ' : 'ban-ip ') + ip;
      audit('panel', c);
      const out = String(await rcon.cmd(c) || '').trim();
      return send(200, { cmd: c, ok: !OP_FAIL_RE.test(out), out });
    }

    // ---------- 登录密码 ----------
    if (u.pathname === '/api/password' && req.method === 'POST') {
      const b = await readBody(req);
      const a = b.action, n = safeName(b.name);
      if (a !== 'check' && !n) return send(400, { error: '名字不合法（只能字母数字下划线 2-16 位）' });
      const auth = authBackendInfo();
      if (auth.kind === 'hyper') {
        const rc = { backend: 'hyper', keyboard: '大写字母 A-Z、数字 0-9、下划线 _（4-24 位，游戏内屏幕键盘没有小写字母）' };
        if (a === 'check') {
          audit('panel', '查已注册密码（Hyper Login）');
          let holders = [];
          try { holders = hyperPasswordHolders(); } catch (e) {}
          const shown = holders.map(h => ({ name: h.name, pw: b.reveal ? h.pw : maskPw(h.pw), masked: !b.reveal, known: h.known }));
          let adminRows = null;
          if (rconConfigured()) {
            try {
              adminRows = [];
              for (const o of json(path.join(SERVER_DIR, 'ops.json'), [])) {
                const nm = safeName(o && o.name); if (!nm) continue;
                const st = await hyperReadPassword(nm);
                adminRows.push({ name: nm, hasPw: st.exists });
              }
            } catch (e) { adminRows = null; }
          }
          const out = 'Hyper Login 存储里已注册的名字（来自 command_storage.dat，未保存的改动可能延迟）：\n'
            + (shown.length ? shown.map(h => '  ' + h.name + ' = ' + h.pw).join('\n') : '  （一个都没有）')
            + '\n\n管理员号实时核对：\n' + (adminRows
              ? (adminRows.length ? adminRows.map(o => '  ' + o.name + ' -> ' + (o.hasPw ? '已设密码' : '没设密码 = 裸奔')).join('\n') : '  （ops.json 里没有管理员）')
              : '  （这次没查到：RCON 不可达或服务端没开；这不是"都没设密码"，去确认服务端/RCON 后再查）');
          return send(200, Object.assign({ out, holders: shown,
            adminsWithPw: adminRows ? adminRows.filter(x => x.hasPw).map(x => x.name.toLowerCase()) : null,
            note: 'Hyper Login 把密码以明文存在存档命令存储 xhl 里；面板查 RCON 做管理员实时核对。'
              + (b.reveal ? '（已明文显示，注意别截图外传）' : '密码默认打码，要看清点「明文显示」。') }, rc));
        }
        if (!rconConfigured()) return send(400, { error: '这个操作需要 RCON：server.properties 里要 enable-rcon=true 且 rcon.password 非空，改完重启服务端' });
        if (a === 'get') {
          let r;
          try { r = await hyperReadPassword(n); }
          catch (e) { if (e.rconDown) return send(400, { error: 'RCON 不可用：' + e.message }); throw e; }
          audit('panel', (b.reveal ? '明文查看' : '查看') + '某人密码 ' + n + '（Hyper Login）');
          if (!r.exists) return send(200, Object.assign({ out: '没有密码（尚未在 Hyper Login 注册）',
            note: 'Hyper Login 的命令存储 xhl 里没有 ' + n + ' 的 psw_saved。' }, rc));
          const shown = b.reveal ? r.pw : maskPw(r.pw);
          return send(200, Object.assign({ out: 'Storage minecraft:xhl line_' + r.key + '.psw_saved = "' + shown + '"',
            note: b.reveal ? '已明文显示，注意别截图外传。' : '密码默认打码，要看清就勾「明文显示」。' }, rc));
        }
        if (a === 'set' || a === 'gen') {
          let pw = a === 'gen' ? genHyperPw() : String(b.pw || '').trim();
          if (!pw) pw = genHyperPw();
          const err = hyperPwError(pw);
          if (err) return send(400, { error: err });
          let out = '', chk = null;
          try {
            out = String(await rcon.cmd(hyperPwCmd(n, pw)) || '').trim();
            chk = await hyperReadPassword(n);
          } catch (e) { if (e.rconDown) return send(400, { error: 'RCON 不可用：' + e.message }); throw e; }
          if (!chk || !chk.exists || chk.pw !== pw)
            return send(400, { error: '服务端没有接受这条 Hyper Login 密码指令：' + (out || '写入后读不到密码').slice(0, 160), out });
          audit('panel', (a === 'gen' ? '为 ' + n + ' 生成随机登录密码' : '设置密码 ' + n) + '（Hyper Login）');
          return send(200, Object.assign({ out, pw, name: n,
            note: (a === 'gen' ? n + ' 的密码现在是 ' : '已把 ' + n + ' 的密码设为 ') + pw + '（只显示这一次）。'
              + '进服后在登录屏幕键盘输入：大写字母 A-Z、数字 0-9、下划线 _ 可用（没有小写字母）。'
              + '如果对方正在线，让他退出重进一次最稳。' }, rc));
        }
        if (a === 'reset') {
          let outs = [], chk = null;
          try {
            outs = await rcon.run(hyperResetCommands(n));
            chk = await hyperReadPassword(n);
          } catch (e) { if (e.rconDown) return send(400, { error: 'RCON 不可用：' + e.message }); throw e; }
          if (chk && chk.exists)
            return send(400, { error: '服务端没有接受 Hyper Login 重置指令：密码记录还在', backend: 'hyper' });
          audit('panel', '吊销密码并强制重注册 ' + n + '（Hyper Login）');
          return send(200, Object.assign({ out: outs.map(x => String(x || '').trim()).filter(Boolean).join(' / ').slice(0, 300) || '已移除',
            name: n, note: '已移除 ' + n + ' 的 Hyper Login 密码和登录标签：下次进服会进入注册屏幕键盘。'
              + '若他正在线，登录弹窗已清掉并会在下一 tick 重新弹出注册键盘。' }, rc));
        }
        return send(400, { error: '未知动作' });
      }
      if (a === 'check') {
        audit('panel', '查已注册密码');
        await refreshRegistered();
        const holders = storedPasswordHolders();
        // 计分板里的分数就是密码本身（4-10 位纯数字），默认打码：这一屏很容易被截图/投屏出去，
        // 而"谁注册了"和"密码是多少"是两个完全不同敏感级别的问题。
        const shown = holders.map(h => ({ name: h.name, score: b.reveal ? h.score : maskPw(h.score), masked: !b.reveal }));
        const regNames = Array.isArray(regCache.names) ? regCache.names : null;
        return send(200, {
          out: '存档里持有 login_password 的名字（来自 scoreboard.dat，落盘可能延迟几分钟）：\n'
            + (shown.length ? shown.map(h => '  ' + h.name + ' = ' + h.score).join('\n') : '  （一个都没有）')
            + '\n\n管理员号实时核对：\n' + (regNames
              ? json(path.join(SERVER_DIR, 'ops.json'), [])
                .map(o => '  ' + o.name + ' -> ' + (regNames.includes(String(o.name).toLowerCase()) ? '已设密码' : '没设密码 = 裸奔')).join('\n')
              : '  （这次没查到：RCON 不可达或服务端没开；这不是"都没设密码"，去确认服务端/RCON 后再查）'),
          holders: shown, adminsWithPw: regNames,
          note: '26.3 的 `scoreboard players list` 坏了，所以这里用文件 + 逐名 get 两路核对。'
            + (b.reveal ? '（已明文显示，注意别截图外传）' : '密码默认打码，要看清点「明文显示」。')
        });
      }
      if (a === 'get') {
        const raw = await rcon.cmd('scoreboard players get ' + n + ' login_password');
        audit('panel', (b.reveal ? '明文查看' : '查看') + '某人密码 ' + n);
        const m = String(raw).match(/has (-?\d+) \[login_password\]/);
        // 打码只动 "has <分数>" 里那串数字：以前用 raw.replace(m[1], …) 替换的是全文第一次出现的
        // 同形子串，玩家名里恰好带这串数字（如 Steve123 / 密码 123）时会把名字打掉、密码反倒原样露出来。
        const out = (m && !b.reveal) ? String(raw).replace(/(has\s+)(-?\d+)/, (s0, hd, num) => hd + maskPw(num)) : raw;
        return send(200, { out, note: scoreCmdFailed(raw) ? '这个人还没有密码（没注册过）。' : '' });
      }
      if (a === 'set') {
        let pw = String(b.pw || '');
        if (pw && !/^\d{4,10}$/.test(pw)) return send(400, { error: '密码只能是 4-10 位纯数字' });
        // 留空就是代生成：用 crypto 而不是 Math.random（同一个文件里 gen 用的就是 crypto，
        // 密码这种东西不该出现两种随机源）
        if (!pw) pw = String(crypto.randomInt(100000, 1000000));
        const out = await rcon.cmd(`scoreboard players set ${n} login_password ${pw}`);
        // RCON 对失败也正常 resolve（"Unknown scoreboard objective" 之类）。以前不看清回文，
        // 直接回 200 + pw，管理员会把一个根本没生效的密码当成已经保护好了。
        if (scoreCmdFailed(out))
          return send(400, { error: '服务端没有接受这条密码指令：' + String(out).trim().slice(0, 160), out });
        audit('panel', '设置密码 ' + n);
        await refreshRegistered();
        return send(200, { out, pw, name: n, note: '已把 ' + n + ' 的密码设为 ' + pw + '。他下次进服输 /trigger login set ' + pw + ' 即可。' });
      }
      if (a === 'gen') {
        // 随机 6 位数字，只在这次响应里出现一次，面板不留副本
        const pw = String(crypto.randomInt(100000, 1000000));
        const out = await rcon.cmd(`scoreboard players set ${n} login_password ${pw}`);
        if (scoreCmdFailed(out))
          return send(400, { error: '服务端没有接受这条密码指令：' + String(out).trim().slice(0, 160), out });
        audit('panel', '为 ' + n + ' 生成随机登录密码');
        await refreshRegistered();
        return send(200, { out, pw, name: n,
          note: n + ' 的密码现在是 ' + pw + '（只显示这一次）。他进服后输 /trigger login set ' + pw + ' 就能登录。'
            + '注意：这条指令的返回里带着明文密码，别把这个页面截图给别人。' });
      }
      if (a === 'reset') {
        // 查过 login_pack 的函数：它根本没有叫 login_password 的 tag（那只是计分板项名），
        // 注册状态就等价于"这条分数在不在"。所以只 reset 分数就是完整吊销；
        // 绝不能顺手 remove login_unverified —— 那是把人的登录锁解开。
        const out = await rcon.cmd(`scoreboard players reset ${n} login_password`);
        if (scoreCmdFailed(out))
          return send(400, { error: '服务端没有接受这条吊销指令：' + String(out).trim().slice(0, 160), out });
        audit('panel', '吊销密码并强制重注册 ' + n);
        await refreshRegistered();
        return send(200, { out: String(out).trim() || '（服务端没回文字）',
          name: n, note: '已吊销 ' + n + ' 的密码：他下次进服会走「新注册」流程，自己重新设一个。'
            + '若他正在线，需要退出重进一次才会生效。' });
      }
      return send(400, { error: '未知动作' });
    }

    // ---------- 安全 ----------
    if (u.pathname === '/api/report') {
      // 巡检报告：把散在 8 个页面上的状态汇成一段能直接复制发出去的纯文本。
      // 只用已有函数、只读、绝不碰 RCON（服务端没在跑也能出一份"停着"的报告）。
      // ?fresh=1：刚做完操作再点"重新生成"，不该看到 12 秒前的快照
      // rep0 原来声明成 const，而 ?save=1 那一路要 rep0 = Object.assign(...) —— 一点「重新生成」就
      // 500（"Assignment to constant variable"）。首次打开不带 save 所以是好的，坏在第二下点击，
      // 这种"只有刷新才炸"的分支必须单独有一条断言盯着。
      const wantSave = u.searchParams.get('save') === '1';
      const rep0 = u.searchParams.get('fresh') === '1' ? await buildReport() : await memo('report', 12000, buildReport);
      const hist = listReports();
      const delta = reportDelta(reportSnap(rep0), hist[0]);
      const saved = wantSave ? saveReport(rep0) : null;   // null = 这次没要求归档，不等于归档失败
      // 巡检报告存盘且开了「报告有高危项通知」：把高危那几行推到群里（fire-and-forget，失败不挡返回）
      if (wantSave && saved && NOTIFY.events.reportHigh && /高危|🔴|high/i.test(rep0.text || '')) {
        notify({
          title: '巡检报告发现高危项',
          body: ((rep0.text || '').split('\n').filter(l => /高危|🔴|high/i.test(l)).slice(0, 6).join('\n') || '详见面板巡检报告').slice(0, 900),
          level: 'high'
        }).catch(() => {});
      }
      return send(200, Object.assign({}, rep0, { archived: hist.length + (saved ? 1 : 0), saved, delta }));
    }
    if (u.pathname === '/api/security') {
      // 有人在看安全数据就把注册判定捞新鲜（后台那个 60 秒轮询只在开着页面时跑，
      // 面板关一晚回来会拿到很旧的结论）。不 await：这一帧先用上一次的结果，15 秒后的下一次就新了。
      if (Date.now() - regCache.at > 60000) refreshRegistered().catch(() => {});
      const chk = securityChecks();
      // 「安全体检有高危」通知：开关开着、本次确有高危项、且高危集合跟上一次不同才推（去重，
      // 避免安全页轮询反复轰群）。fire-and-forget，失败不挡返回。
      try {
        if (NOTIFY.events.securityHigh) {
          const hi = chk.filter(c => c.level === 'high').map(c => c.title);
          if (hi.length) {
            const key = JSON.stringify(hi);
            if (key !== lastSecNotify) { lastSecNotify = key; notify({ title: '安全体检发现高危项', body: hi.slice(0, 12).join('\n'), level: 'high' }).catch(() => {}); }
          } else lastSecNotify = '';
        }
      } catch (e) {}
      return send(200, { checks: chk, audit: auditTail(50), crashFiles: crashes() });
    }
    if (u.pathname === '/api/fix' && req.method === 'POST') {
      const b = await readBody(req);
      const patch = b.patch && typeof b.patch === 'object' ? b.patch : null;
      if (!patch) return send(400, { error: '没有要改的项' });
      const clean = {};
      // 一键修复只允许改"改错也不会把人关在门外/不会让面板自己断线"的项。
      // 下面这些必须走「设置」页由你手动确认：改错了朋友进不来、穿透失效、或者面板再也连不上 RCON。
      const FIX_DENY = new Set(['server-ip', 'server-port', 'rcon.port', 'query.port',
        'online-mode', 'white-list', 'level-name', 'level-seed', 'enable-rcon']);
      const skipped = [];
      for (const k of Object.keys(patch)) {
        // 密钥类键和 FIX_DENY 一样踢掉（rcon.password 本来就在 SECRET_KEYS 里）；
        // __proto__ / constructor / prototype 单独点名：它们能过上面那个字符正则，但赋给普通对象
        // 会撞上原型 setter，静默什么也不写 —— 与其悄悄丢掉不如明说。
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k) || FIX_DENY.has(k) || isSecretKey(k)
          || k === '__proto__' || k === 'constructor' || k === 'prototype') { skipped.push(k); continue; }
        clean[k] = String(patch[k]).slice(0, 300);
      }
      if (!Object.keys(clean).length) return send(400, { error: '没有合法的配置项' + (skipped.length ? '（' + skipped.join('、') + ' 属于要手动确认的高危项）' : '') });
      writeProps(clean);
      audit('panel', '一键修复 ' + Object.entries(clean).map(([k, v]) => k + '=' + v).join(' '));
      return send(200, { ok: true, changed: clean, skipped, note: '需要重启的项已在旁边标注' });
    }
    if (u.pathname === '/api/harden' && req.method === 'POST') {
      // 一次把公开服该收的口都收掉；不改 white-list / online-mode（那是你要的"破解版能进"，也不该我替你决定）
      const b = await readBody(req);
      const bundle = {
        'hide-online-players': 'true',
        'player-idle-timeout': '900',
        'max-chained-neighbor-updates': '100000',
        'rate-limit': '5000',
        'broadcast-rcon-to-ops': 'false',
        'allow-flight': 'false',
        'accepts-transfers': 'false',
        'enable-query': 'false',
        'management-server-enabled': 'false',
        'function-permission-level': '4',
        'prevent-proxy-connections': 'false',
        'enforce-secure-profile': 'false'
      };
      // 这是 12 项一起改的批量写入，不能只靠页面上的 confirm()：脚本/curl 空 POST 也会直接落盘。
      if (b.confirm !== true) return send(200, { dryRun: true, willChange: bundle,
        note: '会一次写入 12 项安全配置。确认后再带 confirm:true 发一次；只改 server.properties，不改白名单/正版验证。' });
      writeProps(bundle);
      audit('panel', '一键加固 ' + Object.keys(bundle).length + ' 项');
      return send(200, { ok: true, changed: bundle,
        note: '已写入 12 项。其中 max-chained-neighbor-updates / rate-limit / accepts-transfers / enable-query / management-server-enabled '
          + '要重启才生效 —— 去「进程/穿透」页点重启。白名单和正版验证我没动，那是你要的"破解版能进"。' });
    }
    if (u.pathname === '/api/crash' && req.method === 'POST') {
      const b = await readBody(req);
      const f = String(b.file || '');
      if (!CRASH_FILE_RE.test(f)) return send(400, { error: '文件名不合法' });
      return send(200, { text: crashHead(f) });
    }
    // 崩溃自动分析：只读报告文本；不联网、不执行、不改模组。
    if (u.pathname === '/api/crash/analyze' && req.method === 'POST') {
      const b = await readBody(req);
      const files = crashes();
      const want = String(b.file || '').trim() || (files[0] && files[0].file) || '';
      if (!CRASH_FILE_RE.test(want)) return send(400, { error: '文件名不合法' });
      const p = path.join(SERVER_DIR, 'crash-reports', want);
      let cst = null;
      try { cst = fs.lstatSync(p); } catch (e) {}
      if (!cst) return send(404, { error: '没有这份崩溃报告' });
      if (!cst.isFile()) return send(400, { error: '只能分析普通的崩溃报告文件（目录/符号链接都不认）' });
      let text = '';
      try {
        if (cst.size > 8 * 1048576) return send(400, { error: '报告超过 8 MB，面板只分析这个尺寸以内的文件' });
        text = fs.readFileSync(p, 'utf8');
      } catch (e) { return send(500, { error: '读不到崩溃报告：' + e.message }); }
      const modRows = mods().map(m => ({ file: m.file, id: m.modId, name: m.name, version: m.version }));
      const rt = serverRuntime();
      const out = analyzeCrash(text, { file: want, at: (files.find(x => x.file === want) || {}).mtime || 0,
        mc: rt.mc, loader: rt.loader, mods: modRows });
      audit('panel', '分析崩溃报告 ' + want + '（' + out.findings.length + ' 条结论，可疑模组 ' + out.suspects.slice(0, 3).map(x => x.modId).join('、') + '）');
      return send(200, out);
    }
    if (u.pathname === '/api/rotate-rcon' && req.method === 'POST') {
      const rb = await readBody(req);
      const before = readProps()['rcon.password'] || '';
      if (rb.confirm !== true) return send(200, { dryRun: true, note: '会生成一个 24 位随机密码写进 server.properties（这一项要重启游戏服才真正生效；重启前面板继续用旧密码连，不会突然失灵）。确认后再带 confirm:true 发一次。' });
      const pw = crypto.randomBytes(18).toString('base64url');   // 24 位 ≈ 144 bit；12 位对公网服偏短
      if (pw === before) return send(500, { error: '随机出来的密码和当前相同，再点一次即可' });
      writeProps({ 'rcon.password': pw });
      const jp = javaProc();
      if (jp) {
        // 连续轮换时，"服务器还在用的密码"永远是第一次轮换之前的那一个：
        // 只要还是同一个 java 进程，就沿用上一条记录的 inUse —— 之前把中间那次的新密码当成在用密码，
        // 面板一重启 RCON 就全断（自检抓到的）。
        const prev = json(RSTATE_F, null);
        const inUse = (prev && prev.pid === jp.pid && prev.inUse) ? prev.inUse : before;
        try { fs.writeFileSync(RSTATE_F, JSON.stringify({ inUse, pid: jp.pid, at: Date.now() })); } catch (e) {}
      }
      audit('panel', '轮换 RCON 密码');
      // 新密码**不回显**：前端从来不展示它（只弹 note），明文躺进 HTTP 响应/任何中间日志纯属暴露 ——
      // 与 rcon.password 在配置页打码同一个口径。要看原文去服务器目录打开 server.properties；
      // 面板侧不需要你抄：重启前自动用旧密码、重启后自动换新（rcon-state.json 记着"在用的"是哪个）。
      return send(200, { note: jp
        ? '新密码已写进 server.properties（不在响应里回显）。这一项要重启服务器才生效：重启前面板继续拿旧密码连（已自动记下，不用你管），重启后自动改用新密码。要看密码原文，打开服务端目录里的 server.properties。'
        : '新密码已写进 server.properties（不在响应里回显），服务器下次启动即用新密码。要看原文，打开服务端目录里的 server.properties。' });
    }
    // ---------- 区块预生成（Chunky）与世界信息 ----------
    if (u.pathname === '/api/chunky' && req.method === 'GET') {
      const Q = ['chunky selection', 'chunky progress'];
      let outs = [];
      try { outs = await rcon.run(Q); } catch (e) { outs = Q.map(() => '(取不到：' + e.message + ')'); }
      return send(200, { selection: String(outs[0] || '').trim(), progress: String(outs[1] || '').trim() });
    }
    if (u.pathname === '/api/chunky' && req.method === 'POST') {
      const b = await readBody(req);
      const act = String(b.action || '');
      let cmd = null;
      if (['start', 'pause', 'continue', 'cancel', 'spawn', 'worldborder', 'silent', 'reload'].includes(act)) cmd = 'chunky ' + act;
      else if (act === 'radius') cmd = 'chunky radius ' + num(b.value, '半径');
      else if (act === 'center') {
        const parts = String(b.value || '').trim().split(/[\s,]+/);
        if (parts.length !== 2 || !parts.every(x => NUM_RE.test(x))) return send(400, { error: '中心点要两个数字：X Z' });
        cmd = 'chunky center ' + parts[0] + ' ' + parts[1];
      }
      else if (act === 'corners') {
        const parts = String(b.value || '').trim().split(/[\s,]+/);
        if (parts.length !== 4 || !parts.every(x => NUM_RE.test(x))) return send(400, { error: '角点要四个数字：X1 Z1 X2 Z2' });
        cmd = 'chunky corners ' + parts.join(' ');
      }
      else if (act === 'shape') {
        if (!['square', 'circle'].includes(String(b.value))) return send(400, { error: '形状只能是 square 或 circle' });
        cmd = 'chunky shape ' + b.value;
      }
      else if (act === 'pattern') {
        if (!['spiral', 'regions', 'concentricsquares'].includes(String(b.value))) return send(400, { error: '图案不在允许列表里' });
        cmd = 'chunky pattern ' + b.value;
      }
      else if (act === 'quiet') cmd = 'chunky quiet ' + num(b.value, '间隔');
      else return send(400, { error: '未知预生成动作' });
      audit('panel', cmd);
      let out;
      try { out = (await rcon.cmd(cmd)).trim(); }
      catch (e2) {
        // RCON 不通（服务端没开/没配 enable-rcon）不能回 200 让界面弹绿色"已执行"。
        return send(e2 && e2.rconDown ? 409 : 502, { error: '预生成指令没发出去：' + String((e2 && e2.message) || e2).slice(0, 160), cmd, rconDown: !!(e2 && e2.rconDown) });
      }
      let sel = '', prog = '';
      try { sel = (await rcon.cmd('chunky selection')).trim(); prog = (await rcon.cmd('chunky progress')).trim(); } catch (e2) {}
      const ok = !OP_FAIL_RE.test(out);
      return send(200, { cmd, ok, out: out || '(指令已执行，模组没回文字)', selection: sel, progress: prog });
    }
    if (u.pathname === '/api/worldinfo') {
      const w = worldSpawn();
      // 五条查询走一条连接：以前一条一个连接，除了慢（0.8 秒）还会在服务端日志里留 10 行 RCON 噪音
      const Q = ['worldborder get', 'forceload query', 'time query day', 'time query gametime', 'difficulty'];
      let outs = [];
      try { outs = await rcon.run(Q); } catch (e) { outs = Q.map(() => '(不可用：' + e.message + ')'); }
      return send(200, {
        border: String(outs[0] || '').trim(), forceload: String(outs[1] || '').trim(),
        timeDay: String(outs[2] || '').trim(), timeGame: String(outs[3] || '').trim(),
        difficulty: String(outs[4] || '').trim(),
        spawn: w ? (w.dim + ' ' + w.x + ', ' + w.y + ', ' + w.z) : '(读不到 level.dat)'
      });
    }

    if (u.pathname === '/api/usercache/clean' && req.method === 'POST') {
      const b = await readBody(req);
      const p = path.join(SERVER_DIR, 'usercache.json');
      const all = json(p, []);
      const inSave = new Set(savePlayerUUIDs());
      // offlineUUID 对名字大小写敏感（OfflinePlayer:Steve ≠ OfflinePlayer:steve），
      // 以前先 toLowerCase 再算 UUID，在线且还没写 playerdata 的大写名玩家会被判成"可删"。
      const on = await onlineNames();
      const keep = all.filter(x => {
        const uu = String(x.uuid).toLowerCase();
        return inSave.has(uu) || on.some(n => offlineUUID(n) === uu);
      });
      if (jsonIsBad(p)) return send(500, { error: 'usercache.json 读不出来（文件在但解析失败），这次不清、也不写回 —— 现在动手会把整份缓存清空。' });
      const dropped = all.filter(x => !keep.includes(x));
      if (!dropped.length) return send(200, { before: all.length, after: keep.length, dryRun: true, dropped: [], note: '没有需要清的：缓存里的名字在存档里都查得到对应角色。' });
      if (b.confirm !== true)
        return send(200, { before: all.length, after: keep.length, dryRun: true,
          dropped: dropped.map(x => ({ name: x.name, uuid: x.uuid })),
          note: '这些条目的 UUID 在 world\\players\\data 里没有对应角色，可以删。删掉只影响「身份与名字」页显示谁有名字，不影响任何玩家数据。要删就再点一次确认。' });
      if (!writeJsonSafe(p, keep)) return send(500, { error: 'usercache.json 没写进去（面板目录/服务端目录不可写或文件读坏了），这次一条都没删。' });
      audit('panel', '清理名单缓存，删掉 ' + dropped.length + ' 条（' + dropped.map(x => x.name).join(',') + '）');
      return send(200, { before: all.length, after: keep.length, dropped: dropped.map(x => ({ name: x.name, uuid: x.uuid })),
        note: '已删 ' + dropped.length + ' 条。注意：此刻在线的玩家和以后新进服的人，服务器会自己把名字写回缓存，这是正常的。' });
    }

    if (u.pathname === '/api/watchdog') {
      const f = path.join(__dirname, 'watchdog.log');
      let lines = [];
      try { lines = fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).slice(-60); } catch (e) { lines = []; }
      return send(200, { lines, exists: fs.existsSync(f) });
    }
    if (u.pathname === '/api/timeline') { const h = qpNum(u.searchParams, 'hours', 12, 1, 168); return send(200, memo('tl' + h, 20000, () => timeline(h))); }
    // 用量看板：days 走 qpNum（`?days=abc` 必须当成"没读懂"回到默认 7，不能一路 NaN 变成空表）
    if (u.pathname === '/api/board') { const d = qpNum(u.searchParams, 'days', 7, 1, BOARD_MAX_DAYS); return send(200, cachedBoard(d)); }
    if (u.pathname === '/api/modhealth') return send(200, memo('modh', 30000, modHealth));
    if (u.pathname === '/api/logwindow') {
      const at = +u.searchParams.get('at') || 0, span = +u.searchParams.get('span') || 120;
      if (at < 1e12 || at > 9e12) return send(400, { error: 'at 要是一个毫秒时间戳' });
      return send(200, memo('lw' + Math.round(at / 1000) + ':' + span, 30000, () => logWindow(at, span)));
    }
    if (u.pathname === '/api/visits') { const dd = qpNum(u.searchParams, 'days', 14, 1, 60); return send(200, memo('visits' + dd, 15000, () => scanVisits(dd))); }
    if (u.pathname === '/api/disk') return send(200, diskReport());
    if (u.pathname === '/api/playerinfo') {
      const n = safeName(u.searchParams.get('name'));
      if (!n) return send(400, { error: '名字不合法（字母数字下划线 2-16 位）' });
      return send(200, playerProfile(n));
    }
    if (u.pathname === '/api/verify') {
      const f = String(u.searchParams.get('file') || '');
      if (!/^world-[0-9A-Za-z_.-]+\.tar\.gz$/.test(f) || f.includes('..')) return send(400, { error: '只能校验本面板产出的 world-*.tar.gz 备份' });
      return send(200, await verifyBackup(f));
    }
    // 恢复演练：真解包 + 真解析 level.dat，解到临时目录后立刻删掉，全程不碰 server\world
    if (u.pathname === '/api/drill' && req.method === 'POST') {
      const b = await readBody(req);
      const r = await drillRestore(String(b.file || ''));
      if (r.error) return send(400, { error: r.error, busy: !!r.busy });
      return send(200, r);
    }
    if (u.pathname === '/api/drill') return send(200, { last: DRILL_LAST, busy: DRILL_BUSY });

    if (u.pathname === '/api/prophistory') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (b.restore) { const r = restoreProps(String(b.restore), b.confirm === true); return send(r.error ? 400 : 200, r); }
        if (b.diff) {
          const id = String(b.diff).replace(/[^\w.-]/g, '');
          if (!id || id.includes('..')) return send(400, { error: '快照编号不合法' });
          const f = path.join(HIST_DIR, id + '.properties');
          if (!fs.existsSync(f)) return send(404, { error: '找不到这个快照' });
          const j = json(path.join(HIST_DIR, id + '.json'), {});
          return send(200, { id, note: j.note, diff: maskDiff(j.diff || propsDiff(parsePropsText(fs.readFileSync(f, 'utf8')), readProps())),
            text: redactPropsText(fs.readFileSync(f, 'utf8')) });
        }
        return send(400, { error: '要 restore 还是 diff？' });
      }
      const list = propsHistory();
      for (const h of list) { const j = json(path.join(HIST_DIR, h.id + '.json'), {}); h.diff = maskDiff(j.diff).slice(0, 30); }
      return send(200, { items: list, dir: path.relative(ROOT, HIST_DIR) });
    }
    if (u.pathname === '/api/audit') {
      const q = String(u.searchParams.get('q') || '').toLowerCase();
      const limit = qpNum(u.searchParams, 'limit', 300, 1, 2000);
      let lines = [];
      try {
        if (q) lines = fs.readFileSync(AUDIT, 'utf8').split(/\r?\n/).filter(Boolean); // 搜索要全量扫
        else lines = auditTail(limit);                                                // 仅看最近 N 条：只读尾部，不整份读
      } catch (e) {}
      const hit = q ? lines.filter(l => l.toLowerCase().includes(q)) : lines;
      return send(200, { total: auditLines, matched: hit.length, lines: hit.slice(-limit).reverse() });
    }

    if (u.pathname === '/api/cleanup' && req.method === 'POST') {
      const b = await readBody(req);
      const keepN = logKeepN();
      const gone = [];
      let doomed = [], files = 0, err = '';
      try {
        const d = path.join(SERVER_DIR, 'logs');
        // 只收普通文件：名为 xxx.log 的目录、失效/指向别处的符号链接都不能算进清理列表，
        // 否则一次 stat 失败会把整次清理打成 500（或把目录当文件去 unlink）。
        const list = [];
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = e.name, low = f.toLowerCase();
          if (low === 'latest.log' || low === 'debug.log' || !/(?:\.log|\.gz)$/i.test(f)) continue;
          try {
            const st = fs.lstatSync(path.join(d, f));
            if (!st.isFile()) continue;
            list.push({ f, t: st.mtimeMs, bytes: st.size });
          } catch (e2) {}
        }
        list.sort((a, b2) => b2.t - a.t);
        files = list.length;
        doomed = list.slice(keepN);
        // 和面板里其它删东西的入口一样：先给预览，确认了才动手（以前是点一下就删，连"要删哪些"都不看）
        if (b.confirm !== true) return send(200, { dryRun: true, willRemove: doomed.length,
          bytes: doomed.reduce((t, x) => t + x.bytes, 0), files: doomed.map(x => x.f), kept: Math.min(keepN, list.length), keep: keepN, total: files,
          note: '只留最近 ' + keepN + ' 个旧日志，其余 ' + doomed.length + ' 个会删掉（latest.log / debug.log 永远不动）。确认后才会真删。' });
        for (const x of doomed) { try { fs.unlinkSync(path.join(d, x.f)); gone.push(x.f); } catch (e2) { err += x.f + '：' + e2.message + ' '; } }
      } catch (e) {
        // 这条以前是整个块套一个 catch(e){}：日志目录读不到 / 文件被占用时，接口照样回 {removed:0,files:[]}，
        // 界面显示"清理完成"。一个把失败说成成功的清理按钮比没有这个按钮更糟。
        if (e && e.code === 'ENOENT') return send(200, { removed: 0, files: [], failed: '', note: '还没有 logs 目录：服务端还没启动过，没有日志可清。' });
        return send(500, { error: '清理没跑成：' + e.message });
      }
      if (gone.length) audit('panel', '清理旧日志 ' + gone.length + ' 个（' + gone.slice(0, 6).join('、') + (gone.length > 6 ? '…' : '') + '）'
        + (err ? ' · 有删不掉的：' + err.slice(0, 120) : ''));
      memoClear('lag');
      return send(200, { removed: gone.length, files: gone, failed: err ? err.trim() : '',
        note: gone.length || err ? '' : '本来就没有超出"最近 ' + keepN + ' 个"的旧日志（当前 ' + files + ' 个），这次一个都没动' });
    }

    // ---------- 多服务器 / 首次配置 ----------
    if (u.pathname === '/api/servers') {
      if (req.method === 'GET') return send(200, Object.assign(serversView(u.searchParams.get('scan') === '1'), {
        note2: '同一个面板一次只盯一个服务端；这里登记/切换，切换后所有页面立即改看新目录。'
      }));
      const b = await readBody(req);
      const act = String(b.action || '');
      if (!['add', 'remove', 'switch'].includes(act)) return send(400, { error: 'action 只认 add / remove / switch' });
      const dirRaw = String(b.dir || '').trim();
      if (!dirRaw) return send(400, { error: '要带 dir（服务端目录）' });
      const dir = path.resolve(dirRaw);
      // remove 只要求"这条登记存在"，不要求目录还在：盘符换了/目录删了时，
      // 旧登记仍然必须能从列表里摘掉（以前 existsSync 先拦，坏条目永远删不掉）。
      if (act !== 'remove') {
        if (!fs.existsSync(dir)) return send(400, { error: '目录不存在：' + dir });
        if (!looksServerDir(dir)) return send(400, { error: '这个目录里既没有 level.dat 也没有 server.properties，不像服务端目录：' + dir });
      }
      let pathWarn = '';
      if (act !== 'remove') {
        const chk = checkPathVal('serverDir', dir);
        if (chk.err) return send(400, { error: chk.err });
        pathWarn = chk.warn || '';
      }
      const reg = readServerReg();
      if (act === 'remove') {
        const before = reg.list.length;
        reg.list = reg.list.filter(x => x.dir !== dir);
        if (!writeServerReg(reg)) return send(500, { error: '登记表没写成（servers.json 读坏了或面板目录不可写），这次移除没有落盘。' });
        audit('panel', '从多服务器列表移除 ' + dir + (before === reg.list.length ? '（本来就不在列表里）' : ''));
        return send(200, { ok: true, items: serversView(false).items });
      }
      if (!reg.list.some(x => x.dir === dir)) reg.list.push({ name: path.basename(dir) || dir, dir, at: Date.now() });
      if (act === 'add') {
        if (!writeServerReg(reg)) return send(500, { error: '登记表没写成（servers.json 读坏了或面板目录不可写），这次登记没有落盘。' });
        audit('panel', '登记多服务器目录 ' + dir);
        return send(200, { ok: true, warn: pathWarn, items: serversView(false).items });
      }
      // switch
      if (path.resolve(SERVER_DIR) === dir) return send(200, { ok: true, same: true, note: '已经在这个服务端上了。' });
      if (/命令行|环境变量/.test(String(CFG.src.serverDir || '')))
        return send(400, { error: '启动时用了 --server 或 MC_PANEL_SERVER，它会盖住网页上选的目录。去掉那个参数重启面板后再切换。' });
      if (javaProc()) return send(409, { error: '本机还有 java 在跑。先到「进程/穿透」页停掉游戏服再切换 —— 面板分不出那个 java 是哪个服务端的，硬切会让 RCON/日志对错门。' });
      if (!cfgWritable()) return send(400, { error: 'panel.config.json 写不动（只读盘或权限不够），没法切换。' });
      try {
        const entry = reg.list.find(x => x.dir === dir) || {};
        const set = { serverDir: dir };
        const del = [];
        // 每台服自己的版本覆盖：目标服有就带过去，没有就删掉上一台的值，绝不让 26.3 跟着切到 1.21。
        if (entry.mc) set.serverVersion = entry.mc; else del.push('serverVersion');
        savePanelCfgFile(set, del);
      } catch (e) { return send(500, { error: '写配置失败：' + e.message }); }
      reg.active = dir;
      const regSaved = writeServerReg(reg);
      const applied = reapplyPaths();
      audit('panel', '切换面板指向的服务端：' + dir);
      return send(200, { ok: true, applied, warn: pathWarn + (regSaved ? '' : '（切换已生效，但 servers.json 没写成，重启面板后会回到原来的登记）'),
        items: serversView(false).items,
        note: '已切换，所有页面立即改看 ' + dir + '。定时任务/备份目录跟着新服务端，请到「备份」页确认一眼；要再切回来点上面的切换。' });
    }
    if (u.pathname === '/api/setup/scan') {
      if (req.method !== 'GET' && req.method !== 'POST') return send(405, { error: 'GET/POST only' });
      const v = serversView(true);
      // 首次配置只列"真像服务端"的目录：刚建的空白目录（serverDir 指向它但什么都没有）不该出现在"用这个"里。
      const items = v.items.filter(x => looksServerDir(x.dir));
      return send(200, { items, scannedAt: v.scanAt, truncated: v.truncated,
        note: '扫描的是面板附近、当前盘符根目录和桌面的前两层；没扫到就把路径直接填进「设置 → 面板看哪个目录」。' });
    }
    if (u.pathname === '/api/runtime') {
      if (req.method === 'GET') return send(200, { ok: true, runtime: serverRuntime(),
        override: CFG.serverVersion || '', source: CFG.src.serverVersion || '', file: CFG.file.serverVersion || '' });
      const b = await readBody(req);
      const raw = String(b.mc || '').trim();
      if (raw && (!/^\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9._-]+)?$/.test(raw) || raw.length > 32))
        return send(400, { error: '游戏版本只收 26.3 / 1.21.4 / 1.21.4-pre1 这类写法；不要填加载器版本或 latest。' });
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录，先选目录。' });
      if (!cfgWritable()) return send(400, { error: 'panel.config.json 写不动，改不了版本覆盖。' });
      try {
        if (raw) savePanelCfgFile({ serverVersion: raw }, []);
        else savePanelCfgFile({}, ['serverVersion']);
      } catch (e) { return send(500, { error: '保存版本覆盖失败：' + e.message }); }
      // 每台服各记一份：切回这台服时仍用同一版本，不会被别的服盖掉。
      const reg = readServerReg();
      const cur = path.resolve(SERVER_DIR);
      const entry = reg.list.find(x => x.dir === cur);
      if (entry) { if (raw) entry.mc = raw; else delete entry.mc; writeServerReg(reg); }
      reapplyPaths();
      audit('panel', raw ? '手动指定当前服游戏版本 ' + raw + '（只影响搜索/校验，不改服务端文件）' : '恢复当前服游戏版本自动探测');
      return send(200, { ok: true, runtime: serverRuntime(), override: raw,
        note: raw ? '已把当前服按 ' + raw + ' 匹配模组；切到别的服会用那台服自己的版本。' : '已恢复自动探测。' });
    }
    if (u.pathname === '/api/realip/status') {
      return send(200, realIpStatus());
    }
    if (u.pathname === '/api/realip/enable' && req.method === 'POST') {
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录。' });
      const b = await readBody(req);
      const target = String(b.target || '');
      if (!['paper', 'velocity', 'bungee'].includes(target)) return send(400, { error: 'target 只认 paper / velocity / bungee。' });
      // 改完会拒绝不带 PROXY 头的直连；页面有 confirm()，接口也要自己拦一道，
      // 免得空 POST 把一台还能正常进的服改成只认反代。
      if (b.confirm !== true) return send(200, { dryRun: true, target,
        note: '会写 ' + (target === 'paper' ? 'config/paper-global.yml' : target === 'velocity' ? 'velocity.toml' : 'config.yml')
          + '，并可能关闭 prevent-proxy-connections。确认后带 confirm:true 再发一次。' });
      let out;
      if (target === 'paper') out = setPaperProxyProtocol();
      else if (target === 'velocity') out = setVelocityProxyProtocol();
      else out = setBungeeProxyProtocol();
      if (out.error) return send(400, out);
      reapplyPaths();
      return send(200, Object.assign({ status: realIpStatus() }, out));
    }
    if (u.pathname === '/api/realip/mod' && req.method === 'POST') {
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录。' });
      const b = await readBody(req);
      const entry = REALIP_MODS.find(x => x.id === String(b.id || ''));
      if (!entry) return send(400, { error: '不认识的真实 IP 模组。' });
      if (!entry.loaders.includes(KIND.kind)) return send(400, { error: entry.name + ' 不支持当前服务端类型（' + KIND.label + '）。' });
      if (!entry.auto) return send(200, { ok: false, manual: true, plugin: entry,
        note: entry.name + ' 的许可证不是开源许可，面板只给项目页，请手动下载后放到 mods/：' + entry.url });
      const rt = serverRuntime();
      const needNeoPatch = entry.id === 'haproxycompat' && rt.kind === 'neoforge' && /^26\.3(?:$|[.\-])/.test(String(rt.mc || ''));
      const haveNow = (realIpStatus().mods.installed || []).filter(x => String(x.id || '') === entry.id || (entry.id === 'haproxycompat' && /haproxycompat/i.test(String(x.file || ''))));
      if (haveNow.length && !haveNow.some(x => x.neo263Broken)) return send(200, { ok: false, already: true, plugin: entry,
        note: entry.name + ' 已经装好了（' + haveNow.map(x => x.file).join('、') + '），不重复安装；要换版本先停服并删旧 jar 再装。' });
      if (b.confirm !== true) return send(200, { dryRun: true, plugin: entry,
        note: '会从 Modrinth 取回 ' + entry.name + '（匹配 ' + (rt.mc || '当前版本') + '），装进 mods/；'
          + (needNeoPatch ? 'NeoForge 26.3 会先自动把上游 1.1.x 的 COMMON 配置类型改成 STARTUP 再安装；' : '')
          + '装完要重启服务端。' });
      let staged = [];
      try {
        const out = await stageMarketProject('modrinth', entry.projectId, { kind: 'mod', runtime: rt });
        if (!out.ok) return send(200, { ok: false, error: out.error || '取不到这个模组', plugin: entry });
        staged = (out.staged || []).map(s => readStage(s.id)).filter(Boolean);
        if (!staged.length) return send(200, { ok: false, error: (out.errors || []).join('；') || '取回后没有可安装的 jar', plugin: entry });
        let patched = false;
        if (needNeoPatch) {
          for (const st of staged) {
            if (!/haproxycompat/i.test(String(st.file || '') + ' ' + String(st.name || ''))) continue;
            if (ZL.haproxyCompatJarState(st.path).patched) { patched = true; continue; }
            const officialSha1 = String(st.sha1 || '');
            const outFile = st.path + '.patched';
            try {
              ZL.patchHAProxyCompatNeoForge263(st.path, outFile);
              fs.copyFileSync(outFile, st.path);
              try { fs.unlinkSync(outFile); } catch (e2) {}
            } catch (e) {
              try { fs.unlinkSync(outFile); } catch (e2) {}
              for (const s of staged) { try { fs.unlinkSync(s.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, s.id + '.json')); } catch (e2) {} }
              return send(200, { ok: false, error: '下载到的 jar 不是可识别的 HAProxyCompat（自动修复失败：' + (e.message || e) + '），没有安装', plugin: entry });
            }
            st.sha1 = crypto.createHash('sha1').update(fs.readFileSync(st.path)).digest('hex');
            st.size = fs.statSync(st.path).size;
            st.name = safeFileName(String(st.name || 'haproxycompat-1.1.x.jar').replace(/\.jar$/i, '') + '-neoforge263-patched.jar', '.jar');
            const stVer = String((st.market && st.market.versionName) || (st.meta && st.meta.version) || '').trim() || '1.1.x';
            st.provenance = { patched: true, officialSha1,
              note: 'HAProxyCompat ' + stVer + ' 在 NeoForge 26.3 的兼容修复：仅把 NeoForge 类常量池中的 ModConfig.Type.COMMON 改为 STARTUP，其余条目原样重打包（面板安装时自动完成）。' };
            st.source = String(st.source || 'Modrinth') + ' · 26.3 自动修复版';
            const rec = Object.assign({}, st); delete rec.path;
            writeJsonSafe(path.join(MOD_STAGING, st.id + '.json'), rec);
            patched = true;
          }
        }
        const ins = installStagedBatch(staged, false, { runtime: rt });
        if (!ins.ok) {
          for (const st of staged) { try { fs.unlinkSync(st.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e2) {} }
          return send(200, { ok: false, error: ins.error || ins.note || '安装前检查没通过', blocked: ins.blocked || [], plugin: entry });
        }
        clearModCaches();
        return send(200, { ok: true, plugin: entry, installed: ins.installed || [], patched, restart: true,
          note: '已装好 ' + entry.name + ' 到 mods/' + (patched ? '（NeoForge 26.3 已自动修复 COMMON→STARTUP）' : '')
            + '；重启服务端后，frp 发来的 PROXY 头才会被读取。' });
      } catch (e) {
        for (const st of staged) { try { fs.unlinkSync(st.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e2) {} }
        return send(200, { ok: false, error: '安装失败：' + (e.message || e), plugin: entry });
      }
    }
    if (u.pathname === '/api/rcon/support') {
      return send(200, rconSupportInfo());
    }
    if (u.pathname === '/api/rcon/plugin' && req.method === 'POST') {
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录，先在上面选一个。' });
      if (!KIND.proxy) return send(400, { error: '当前目录不是 Velocity/Bungee 代理端；专用服直接用内置 RCON，不需要这个。' });
      const b = await readBody(req);
      const guide = RCON_GUIDE.proxy[KIND.kind] || null;
      const entry = guide && (guide.plugins || []).find(x => x.id === String(b.id || ''));
      if (!entry) return send(400, { error: '不认识的插件；只收清单里的 Velocircon / Velocity-rcon / Bungeecord RCON。' });
      if (!entry.auto) return send(200, { ok: false, manual: true, plugin: entry,
        note: entry.name + ' 是 SpigotMC 资源，面板没有它的 API 下载权限；打开项目页下载后把 jar 放进 ' + path.join(SERVER_DIR, 'plugins') + '，再重启代理。' });
      // 两个 RCON 插件会抢同一个监听端口：已经装了一个就不再装第二个（先删旧的）。
      const have = rconSupportInfo().installed || [];
      const selfRe = entry.id === 'velocircon' ? /^velocircon/i : /^velocity-rcon/i;
      if (have.some(f => selfRe.test(f))) return send(200, { ok: false, already: true, plugin: entry,
        note: 'plugins/ 里已经有 ' + have.filter(f => selfRe.test(f)).join('、') + '，不重复装；要换版本先删旧 jar 再装。' });
      if (have.length) return send(200, { ok: false, conflict: true, plugin: entry,
        note: 'plugins/ 里已有另一个 RCON 插件（' + have.join('、') + '）。两个同时开会抢端口，先删掉旧的再装这个。' });
      if (b.confirm !== true) return send(200, { dryRun: true, plugin: entry,
        note: '会从 Modrinth 取回 ' + entry.name + ' ' + entry.version + '，校验 SHA1 后装进 ' + path.join(SERVER_DIR, 'plugins') + '；代理要重启才会加载。' });
      // 代理端没有 Minecraft 版本/加载器概念：这里不按 mc/loader 过滤，取项目最新版；
      // 版本兼容性写在 guide 里，装之前人已经看到。取回后仍走同一套 jar 预检。
      const rt = Object.assign({}, serverRuntime(), { kind: KIND.kind, family: 'proxy', mc: '', loader: '', loaderName: KIND.label });
      let staged = [];
      try {
        const out = await stageMarketProject('modrinth', entry.projectId, { kind: 'plugin', runtime: rt });
        if (!out.ok) return send(200, { ok: false, plugin: entry, error: out.error || '取不到这个插件' });
        staged = (out.staged || []).map(s => readStage(s.id)).filter(Boolean);
        if (!staged.length) return send(200, { ok: false, plugin: entry, error: (out.errors || []).join('；') || '取回后没有可安装的 jar' });
        const ins = installStagedBatch(staged, false, { runtime: rt });
        if (!ins.ok) {
          for (const st of staged) { try { fs.unlinkSync(st.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e2) {} }
          return send(200, { ok: false, plugin: entry, blocked: ins.blocked || [], error: ins.error || ins.note || '安装前检查没通过' });
        }
        return send(200, { ok: true, plugin: entry, installed: ins.installed || [], restart: true,
          note: '已装好 ' + entry.name + ' ' + entry.version + ' 到 plugins/；重启代理后 RCON 端口才会开。' });
      } catch (e) {
        for (const st of staged) { try { fs.unlinkSync(st.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e2) {} }
        return send(200, { ok: false, plugin: entry, error: '安装失败：' + (e.message || e) });
      }
    }
    if (u.pathname === '/api/setup/rcon' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.confirm !== true) return send(200, { dryRun: true, note: '会检查服务端类型；能内置 RCON 的就写 enable-rcon/rcon.port/rcon.password，需要插件/模组的会明确告诉你。确认后带 confirm:true。' });
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录，先在上面选一个。' });
      if (KIND.rcon === 'plugin') {
        const guide = RCON_GUIDE.proxy[KIND.kind] || null;
        return send(200, { ok: false, needsPlugin: true, mode: 'proxy', proxy: KIND.kind,
          plugins: (guide && guide.plugins) || [],
          note: KIND.label + ' 没有内置 RCON（代理端没有 server.properties）。' +
            (guide ? '推荐插件：' + guide.plugins.map(x => x.name + ' ' + x.version).join(' / ') + '；点「RCON 支持」可直接装。' : '') });
      }
      if (KIND.rcon !== 'built-in') return send(200, { ok: false, mode: KIND.rcon || 'unknown',
        note: '这个服务端类型（' + KIND.label + '）没有可用的内置 RCON 方案，面板不硬写 server.properties。' });
      const p = readProps();
      const enabled = String(p['enable-rcon'] || '').toLowerCase() === 'true';
      const port = String(p['rcon.port'] || '25575').trim() || '25575';
      // 已经配好就直接报 already，不要因为服正在跑而回 409 —— 之前顺序反了，点「检查/补全配置」明明没问题却被拒。
      if (enabled && p['rcon.password'] && /^\d{1,5}$/.test(port) && +port >= 1 && +port <= 65535) {
        return send(200, { ok: true, already: true, port: +port, note: 'enable-rcon 已经开着，端口 ' + port + '，密码也在；直接重启游戏服让面板连上。' });
      }
      if (javaProc()) return send(409, { error: '游戏服正在跑。改 RCON 密码/端口要重启才生效，先停服再开启，免得面板和服各用一套密码。' });
      const pw = p['rcon.password'] || crypto.randomBytes(18).toString('base64url');
      if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) return send(400, { error: 'rcon.port 不是合法端口：' + port + '（先在「设置」页改好再点）' });
      writeProps({ 'enable-rcon': 'true', 'rcon.port': port, 'rcon.password': pw });
      audit('panel', '首次配置：写入内置 RCON（端口 ' + port + '，密码随机生成，不在响应里回显）');
      return send(200, { ok: true, port: +port,
        note: '已写好 enable-rcon=true、rcon.port=' + port + ' 和一条随机密码（不回显）。下一步：到「进程/穿透」页启动游戏服，等它启动完成后面板会自动连上。' });
    }
    // ---------- 自动识别 + 一键配置 RCON（专用服内置 / 代理端插件） ----------
    if (u.pathname === '/api/rcon/auto' && req.method === 'POST') {
      const b = await readBody(req);
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录，先到「设置」页指定服务端目录。' });
      const mode = KIND.rcon || 'unknown';
      const guide = KIND.proxy ? (RCON_GUIDE.proxy[KIND.kind] || null) : null;
      const sanitizedProxy = () => {
        const ps = proxyRconState();
        if (!ps) return null;
        return { plugin: ps.plugin, file: ps.file, files: ps.files, exists: ps.exists, enabled: ps.enabled,
          port: ps.port, passwordSet: ps.passwordSet, host: ps.host, configured: ps.configured };
      };
      if (b.confirm !== true) {
        let action = 'none';
        if (mode === 'built-in') action = rconConfigured() ? 'check' : (javaProc() ? 'needsStop' : 'configure');
        else if (mode === 'plugin') {
          const ps = proxyRconState();
          if (ps && ps.configured) action = 'check';
          else if (!ps || !ps.files.length) action = (guide && (guide.plugins || []).some(x => x.auto)) ? 'installAndConfigure' : 'manual';
          else if (ps.plugin) action = 'configure';
          else action = 'manual';
        }
        return send(200, { dryRun: true, mode, kind: KIND.kind, label: KIND.label, action,
          proxyState: sanitizedProxy(),
          note: mode === 'built-in'
            ? '会检查内置 RCON；没开时生成随机密码并写入 server.properties，默认还会自动启动已停止的游戏服。'
            : mode === 'plugin'
              ? '代理端会检查 RCON 插件；未安装时自动安装带 API 的兼容插件并写入配置，已装则补全配置。密码不会回显。'
              : '当前服务端类型（' + KIND.label + '）没有可自动配置的 RCON 方案。' });
      }
      if (mode === 'built-in') {
        const p = readProps();
        const enabled = String(p['enable-rcon'] || '').toLowerCase() === 'true';
        const rawPort = String(p['rcon.port'] || '').trim();
        const curPort = /^\d{1,5}$/.test(rawPort) ? +rawPort : 0;
        const curPw = String(p['rcon.password'] || '');
        if (enabled && curPw.trim() && curPort >= 1 && curPort <= 65535) {
          let active = false;
          try { active = await portOpen(curPort); } catch (e2) {}
          let connected = false, probeNote = '';
          if (active) {
            try { await rcon.cmd('list'); connected = true; }
            catch (e) { probeNote = safeErr(e); }
          }
          let started = false, startErr = '';
          if (!active && !javaProc() && b.start !== false) {
            try {
              const sr = await startServer('检查 RCON 配置后启动游戏服');
              started = !!sr.ok;
              if (!sr.ok) startErr = sr.why || '启动失败';
            } catch (e) { startErr = safeErr(e); }
          }
          return send(200, { ok: true, already: true, active, connected, port: curPort, mode, kind: KIND.kind, label: KIND.label,
            started, startError: startErr,
            note: connected
              ? '内置 RCON 已经就绪并能连上（端口 ' + curPort + '）。'
              : active
                ? 'RCON 端口在监听，但连接测试没通过：' + probeNote
                : started
                  ? '内置 RCON 配置已就绪（端口 ' + curPort + '），已自动启动游戏服，启动完成后面板会自动连上。'
                  : '内置 RCON 配置已就绪（端口 ' + curPort + '），'
                    + (startErr ? ('自动启动失败：' + startErr + '。') : '游戏服当前没在运行，启动后即可连接。') });
        }
        if (javaProc()) return send(200, { ok: false, needsStop: true, mode, kind: KIND.kind, label: KIND.label,
          note: '检测到 RCON 还没配置好，但游戏服正在运行。改 RCON 要重启一次才生效：请先到「进程/穿透」停服，再回来点「一键自动配置 RCON」。' });
        let port = 0;
        try { port = await chooseRconPort(curPort || 25575); } catch (e2) {}
        if (!port) return send(200, { ok: false, error: '找不到可用的 RCON 端口（25575 起都已占用），先释放一个端口再试。' });
        const reusePw = !!curPw.trim();
        const pw = reusePw ? curPw : crypto.randomBytes(18).toString('base64url');
        writeProps({ 'enable-rcon': 'true', 'rcon.port': String(port), 'rcon.password': pw });
        listenCache.at = 0;
        audit('panel', '自动配置内置 RCON：端口 ' + port + '，密码' + (reusePw ? '沿用已填写的值' : '随机生成，不在响应里回显'));
        let started = false, startErr = '';
        if (b.start !== false) {
          try {
            const sr = await startServer('自动配置 RCON 后启动');
            started = !!sr.ok;
            if (!sr.ok) startErr = sr.why || '启动失败';
          } catch (e) { startErr = safeErr(e); }
        }
        return send(200, { ok: true, configured: true, already: false, port, mode, kind: KIND.kind, label: KIND.label,
          started, startError: startErr,
          note: '已自动写入 RCON 配置（端口 ' + port + '，' + (reusePw ? '沿用已填写的密码' : '随机密码不回显') + '）。'
            + (started ? '已自动启动游戏服，启动完成后面板会自动连上。'
              : b.start === false ? '未自动启动；下次启动游戏服后生效。'
                : '没能在配置后自动启动游戏服：' + (startErr || '原因未知') + '。请到「进程/穿透」手动启动。') });
      }
      if (mode === 'plugin') {
        let ps = proxyRconState();
        if (ps && ps.configured) {
          let active = false;
          try { active = await portOpen(ps.port); } catch (e2) {}
          let started = false, startErr = '';
          if (!active && !javaProc() && b.start !== false) {
            try {
              const sr = await startServer('检查代理 RCON 配置后启动代理');
              started = !!sr.ok;
              if (!sr.ok) startErr = sr.why || '启动失败';
            } catch (e) { startErr = safeErr(e); }
          }
          return send(200, { ok: true, already: true, active, port: ps.port, mode, kind: KIND.kind, label: KIND.label,
            plugin: ps.plugin, proxyState: sanitizedProxy(), started, startError: startErr,
            note: '代理端 RCON（' + ps.plugin + '）已经配置好（端口 ' + ps.port + '）'
              + (active ? '，端口正在监听。' : started ? '，已自动启动代理，启动完成后即可连接。'
                : startErr ? ('，自动启动失败：' + startErr + '。') : '；启动/重启代理后生效。') });
        }
        if (ps && ps.files.length && !ps.plugin) {
          return send(200, { ok: false, manual: true, installed: ps.files, plugins: (guide && guide.plugins) || [],
            mode, kind: KIND.kind, label: KIND.label,
            note: 'plugins/ 里已有 ' + ps.files.join('、') + '，但它不在自动配置支持列表（仅 Velocircon / Velocity-rcon）。请按插件文档填写配置并重启代理。' });
        }
        let chosen = ps && ps.plugin ? ps.plugin : '';
        if (!chosen) {
          const entry = guide && (guide.plugins || []).find(x => x.auto) || null;
          if (!entry) {
            return send(200, { ok: false, manual: true, plugins: (guide && guide.plugins) || [],
              mode, kind: KIND.kind, label: KIND.label,
              note: KIND.label + ' 没有可自动下载的 RCON 插件；请到「设置」页 RCON 卡片查看手动安装说明。' });
          }
          // 自动安装与 /api/rcon/plugin 相同的流程：Modrinth 取回 → SHA1 校验 → 预检 → 安装
          const rt = Object.assign({}, serverRuntime(), { kind: KIND.kind, family: 'proxy', mc: '', loader: '', loaderName: KIND.label });
          let staged = [];
          try {
            const out = await stageMarketProject('modrinth', entry.projectId, { kind: 'plugin', runtime: rt });
            if (!out.ok) return send(200, { ok: false, plugin: entry, error: out.error || '取不到这个插件' });
            staged = (out.staged || []).map(s => readStage(s.id)).filter(Boolean);
            if (!staged.length) return send(200, { ok: false, plugin: entry, error: (out.errors || []).join('；') || '取回后没有可安装的 jar' });
            const ins = installStagedBatch(staged, false, { runtime: rt });
            if (!ins.ok) {
              for (const st of staged) { try { fs.unlinkSync(st.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e2) {} }
              return send(200, { ok: false, plugin: entry, blocked: ins.blocked || [], error: ins.error || ins.note || '安装前检查没通过' });
            }
            chosen = entry.id;
          } catch (e) {
            for (const st of staged) { try { fs.unlinkSync(st.path); } catch (e2) {} try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e2) {} }
            return send(200, { ok: false, plugin: entry, error: '安装插件失败：' + safeErr(e) });
          }
        }
        if (!PROXY_RCON_CFG[chosen]) {
          return send(200, { ok: false, manual: true, mode, kind: KIND.kind, label: KIND.label,
            note: '插件 ' + chosen + ' 不在自动配置支持列表，请手动配置。' });
        }
        ps = proxyRconState();
        let port = 0;
        try { port = await chooseRconPort(ps && ps.port ? ps.port : 25575); } catch (e2) {}
        if (!port) return send(200, { ok: false, error: '找不到可用的 RCON 端口（25575 起都已占用），先释放一个端口再试。' });
        const weakPass = /^(change[_ -]?me|password|rcon|123456|admin)$/i.test(String((ps && ps.pass) || '').trim());
        const reuseProxyPw = !!(ps && ps.passwordSet && !weakPass);
        const pass = reuseProxyPw ? ps.pass : crypto.randomBytes(18).toString('base64url');
        try { writeProxyRconConfig(chosen, port, pass); }
        catch (e) { return send(200, { ok: false, error: '写代理 RCON 配置失败：' + safeErr(e) }); }
        listenCache.at = 0;
        const running = !!javaProc();
        audit('panel', '自动配置代理 RCON：' + chosen + '，端口 ' + port + '，密码' + (reuseProxyPw ? '沿用已有值' : '随机生成，不在响应里回显'));
        let started = false, startErr = '', needsRestart = running;
        if (!running && b.start !== false) {
          try {
            const sr = await startServer('自动配置代理 RCON 后启动');
            started = !!sr.ok;
            if (!sr.ok) startErr = sr.why || '启动失败';
          } catch (e) { startErr = safeErr(e); }
        }
        return send(200, { ok: true, configured: true, already: false, plugin: chosen, port, mode, kind: KIND.kind, label: KIND.label,
          proxyState: sanitizedProxy(), started, needsRestart, startError: startErr,
          note: '已自动配置代理 RCON（' + chosen + '，端口 ' + port + '，'
            + (reuseProxyPw ? '沿用已有密码' : '随机密码不回显') + '）。'
            + (needsRestart ? '代理正在运行：请到「进程/穿透」重启代理后 RCON 才会加载新配置。'
              : started ? '已自动启动代理，启动完成后即可连接。'
                : b.start === false ? '未自动启动；下次启动代理后生效。'
                  : '没能在配置后自动启动代理：' + (startErr || '原因未知') + '。请到「进程/穿透」手动启动。') });
      }
      return send(200, { ok: false, mode, kind: KIND.kind, label: KIND.label,
        note: '这个服务端类型（' + KIND.label + '）没有可自动配置的 RCON 方案。' });
    }
    // ---------- 服务器配置管理（友好分组表单，取代手改 server.properties） ----------
    if (u.pathname === '/api/servercfg') {
      if (req.method === 'GET') {
        const p = readProps();
        const rt = serverRuntime();
        let rinfo;
        try { rinfo = rconSupportInfo(); } catch (e) { rinfo = { ok: false, mode: KIND.rcon, note: safeErr(e) }; }
        const javaRunning = !!javaProc();
        const gamePort = +(p['server-port'] || 25565) || 25565;
        let gameOpen = false;
        try { gameOpen = await portOpen(gamePort); } catch (e2) {}
        const groups = SERVER_CFG_GROUPS.map(g => ({
          id: g.id, title: g.title, hint: g.hint,
          items: g.items.map(it => {
            const present = Object.prototype.hasOwnProperty.call(p, it.key);
            return Object.assign({}, it, { value: serverCfgValue(it, present ? p[it.key] : undefined), present });
          })
        }));
        const warnings = [];
        if (!SERVER_DIR || !path.isAbsolute(String(PROPS))) warnings.push('还没找到服务端目录，当前显示的是默认值，不能保存。请先到「设置」页指定服务端目录。');
        if (propBool(p, 'white-list')) {
          let wl = null;
          try { wl = json(path.join(SERVER_DIR, 'whitelist.json'), []); } catch (e2) {}
          if (!Array.isArray(wl) || !wl.length) warnings.push('白名单已开启，但 whitelist.json 是空的：包括你在内谁都进不来。请先到「封禁与名单」添加玩家名字。');
        }
        if (p['online-mode'] !== undefined && !propBool(p, 'online-mode', true)) warnings.push('正版验证已关闭：离线客户端也能进服，请确认登录密码机制正常工作。');
        return send(200, {
          ok: true,
          server: { dir: SERVER_DIR || '', found: !!(SERVER_DIR && (hasWorld(SERVER_DIR) || KIND.proxy || KIND.kind !== 'unknown')),
            kind: KIND.kind, kindLabel: KIND.label, proxy: !!KIND.proxy,
            mc: rt.mc || '', mcSource: rt.mcSource || '', loader: rt.loader || '', loaderName: rt.loaderName || '',
            javaRunning, running: javaRunning || gameOpen, gameOpen,
            gamePort, worldName: p['level-name'] || 'world' },
          rcon: Object.assign({}, rinfo, { stats: rcon.stats }),
          groups, warnings,
          editUrl: '/api/config', histUrl: '/api/prophistory'
        });
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (!b || !b.patch || typeof b.patch !== 'object' || Array.isArray(b.patch))
          return send(400, { error: 'patch 要是一个对象（{"键":"值"}）' });
        if (!SERVER_DIR || !path.isAbsolute(String(PROPS)))
          return send(400, { error: '还没找到服务端目录，不能改 server.properties（先到「设置」页指定服务端目录）' });
        const v = validateServerCfgPatch(b.patch);
        if (v.error) return send(400, { error: v.error });
        const p = readProps();
        const diff = [], patch = {};
        for (const k of Object.keys(v.values)) {
          const old = p[k] === undefined ? '' : String(p[k]);
          if (old === v.values[k]) continue;
          patch[k] = v.values[k];
          diff.push({ key: k, label: SERVER_CFG_INDEX[k].label, from: old, to: v.values[k] });
        }
        if (!Object.keys(patch).length) return send(200, { ok: true, changed: 0, diff: [], applied: [], restartNeeded: [], warnings: [], note: '没有实际改动（值都和当前配置一样）。' });
        if (b.confirm !== true) return send(200, { dryRun: true, changed: Object.keys(patch).length, patch, diff,
          note: '确认后会写入 server.properties，并自动留一份可回滚的快照。' });
        // 立即生效命令只在保存前 RCON 本来就可连时尝试，避免刚写进去的 difficulty 误导成“已经可用”
        const liveWanted = [];
        for (const k of Object.keys(patch)) {
          const it = SERVER_CFG_INDEX[k];
          if (!it.live) continue;
          liveWanted.push({ key: k, label: it.label, cmd: it.live + ' ' + patch[k] });
        }
        const wasRconReady = rconConfigured();
        let wasRconActive = false;
        if (liveWanted.length && wasRconReady) { try { wasRconActive = listenAddrs().rcon !== null; } catch (e2) {} }
        try { writeProps(patch); }
        catch (e) { return send(e.badRequest ? 400 : 500, { error: safeErr(e) }); }
        audit('panel', '服务器配置页保存：' + diff.map(d => d.key + '=' + String(d.to).slice(0, 60)).join(' '));
        const applied = [], applyErrors = [];
        if (liveWanted.length && wasRconReady && wasRconActive) {
          for (const a of liveWanted) {
            try { await rcon.cmd(a.cmd); applied.push({ key: a.key, label: a.label, value: patch[a.key], cmd: a.cmd }); }
            catch (e) { applyErrors.push(a.label + '：' + safeErr(e)); break; }
          }
        } else if (liveWanted.length && wasRconReady && !wasRconActive) {
          applyErrors.push('RCON 端口当前未监听，未执行立即切换命令');
        }
        const appliedKeys = new Set(applied.map(a => a.key));
        const restartNeeded = Object.keys(patch).filter(k => !appliedKeys.has(k))
          .map(k => ({ key: k, label: SERVER_CFG_INDEX[k].label }));
        // 基于保存后的配置再提示一次白名单/正版验证风险
        const pNow = readProps();
        const warnings = [];
        if (propBool(pNow, 'white-list')) {
          let wl = null; try { wl = json(path.join(SERVER_DIR, 'whitelist.json'), []); } catch (e2) {}
          if (!Array.isArray(wl) || !wl.length) warnings.push('白名单已开启但名单为空：现在包括你在内谁都进不来，请到「封禁与名单」添加玩家名字。');
        }
        if (patch['online-mode'] === 'false') warnings.push('正版验证已关闭：离线客户端可以进服，请确认登录密码机制正常。');
        if (patch['hardcore'] === 'true') warnings.push('极限模式已开启：世界创建后切换有风险，建议先备份存档。');
        const running = !!javaProc();
        let note;
        if (applied.length) note = '已保存 ' + diff.length + ' 项；' + applied.map(a => a.label).join('、') + ' 已在运行中的服务器立即生效'
          + (applyErrors.length ? '（部分立即生效失败：' + applyErrors.join('；') + '）' : '')
          + (restartNeeded.length ? '；其余 ' + restartNeeded.length + ' 项需重启服务器后生效。' : '。');
        else if (running) note = '已保存 ' + diff.length + ' 项到 server.properties；' + (restartNeeded.length ? '需要重启服务器后生效' : '已生效')
          + (applyErrors.length ? '（' + applyErrors.join('；') + '）' : '') + '。';
        else note = '已保存 ' + diff.length + ' 项到 server.properties；服务器当前没在运行，下次启动时生效。';
        return send(200, { ok: true, changed: diff.length, diff, applied, restartNeeded,
          restart: restartNeeded.length > 0, warnings, note });
      }
      return send(405, { error: '只支持 GET / POST' });
    }

    // ---------- 配置 ----------
    // ===== 面板自己看哪些目录：让用户在网页上指定，不用去手编辑 panel.config.json =====
    // 这是新用户装完第一步要做的事（"告诉面板服务端在哪"），以前只有命令行/环境变量/手写 JSON 三条路，
    // 而首页这时候只显示"没找到服务端"，不告诉人下一步敲什么。
    if (u.pathname === '/api/paths') {
      const items = Object.keys(PATH_KEYS).map(k => {
        const spec = PATH_KEYS[k];
        // 在不在，要**逐个**目录查。上一版把整串（分号连接的多个目录）拿去 stat，
        // 于是配了两个客户端包就显示"★读不到" —— 一个完全正常的配置被报成坏的。
        const raw = spec.kind === 'dirs' ? (CFG[k] || []).map(String) : [String(CFG[k] || '')];
        const v = raw.join(';');
        const bad = [];
        let isDir = null;
        for (const p of raw) {
          if (!p) continue;
          try { const s = fs.statSync(p); isDir = s.isDirectory(); if (spec.kind === 'file' ? !s.isFile() : !s.isDirectory()) bad.push(p); }
          catch (e) { bad.push(p); }
        }
        return { key: k, label: spec.label, hint: spec.hint, value: v, kind: spec.kind,
          n: raw.filter(Boolean).length, bad, missing: bad.length,
          file: String(CFG.file[k] || ''), src: CFG.src[k] || '',
          exists: raw.some(Boolean) ? bad.length === 0 : null, isDir };
      });
      // 世界这一项光给"配置值"不够：多数人是留空自动判断的，得让他们看到面板到底认了哪几个世界
      const worlds = allWorldDirs().map(d => ({ path: d, label: worldLabel(d), primary: path.resolve(d) === path.resolve(worldDir()) }));
      if (req.method !== 'POST') return send(200, { items, writable: cfgWritable(), configFile: CONFIG_F,
        serverFound: !!SERVER_DIR && hasWorld(SERVER_DIR), dirFound: !!SERVER_DIR, proxy: !!KIND.proxy,
        kind: KIND.kind, worlds,
        resolvedWorld: SERVER_DIR ? worldDir() : '',
        note: '这几项是**面板**看哪儿的配置，和下面 server.properties（游戏服自己的配置）是两件事。' });
      const b = await readBody(req);
      const set = (b && b.set) || {};
      const keys = Object.keys(set);
      if (!keys.length) return send(400, { error: '没说要改哪个目录' });
      const errs = [], warns = [], out = {}, del = [];
      for (const k of keys) {
        if (!PATH_KEYS[k]) { errs.push(k + '：不是面板目录类的键（这里只收 ' + Object.keys(PATH_KEYS).join(' / ') + '）'); continue; }
        let raw = set[k];
        if (Array.isArray(raw)) raw = raw.join(';');
        const one = String(raw || '').trim();
        // 只有"多个目录"那类键才按分隔号拆。单值键也跟着拆的话，含逗号的合法路径
        // （目录名叫「备份,周二」这种真有人起）会被切成两段再拼回去，用户收到的报错
        // 说的还是被自己改烂的那半截 —— 属"静默改写输入"那一类。
        const parts = PATH_KEYS[k].kind === 'dirs' ? one.split(/[;,]/).map(s => s.trim()).filter(Boolean) : (one ? [one] : []);
        if (PATH_KEYS[k].kind === 'dirs') {                    // 可以多个：逐个验，错一个就整条不写
          const good = [];
          let rejected = false;
          for (const p of parts) {
            const r = checkPathVal(k, p);
            if (r.err) { errs.push(r.err); rejected = true; break; }
            good.push(path.resolve(r.ok));
          }
          if (rejected) continue;
          // 清空 = 删掉这个键，不要再往 out 里放空串：同键同时进 set/del 会让回读校验报"已删的键还在"（必 500）。
          if (!parts.length) del.push(k);
          else out[k] = good.length === 1 ? good[0] : good;
          continue;
        }
        const r = checkPathVal(k, one);
        if (r.err) { errs.push(r.err); continue; }
        if (r.warn) warns.push(r.warn);
        if (!r.ok) del.push(k);
        else out[k] = path.resolve(one);
      }
      if (errs.length) return send(400, { error: errs.join('；') });
      if (out.serverDir && path.resolve(out.serverDir) !== path.resolve(SERVER_DIR)) {
        // 运行中换目录会把 RCON/日志/备份/配置编辑全部指到另一台服，而旧服还在跑 ——
        // 面板从此"看着新服、命令发给旧服"。和 /api/servers 的 switch 用同一道闸。
        if (javaProc()) return send(409, { error: '本机还有 java 在跑。先到「进程/穿透」页停掉游戏服再换服务端目录 —— '
          + '面板分不出那个 java 是哪个服务端的，硬换会让 RCON/日志/备份对错门。' });
        // 手动改目录等于换了一台服：上一台的版本覆盖不能跟过去。
        if (!del.includes('serverVersion')) del.push('serverVersion');
        warns.push('服务端目录已换，旧的手动版本覆盖已清掉；新服请在模组页按实际版本重新指定（或让它自动探测）。');
      }
      if (!cfgWritable()) return send(400, { error: '配置文件写不动（只读盘或权限不够）。可以手动编辑：' + CONFIG_F });
      try { savePanelCfgFile(out, del); } catch (e) { return send(500, { error: '写配置失败：' + e.message }); }
      const applied = reapplyPaths();
      // 把主世界写进排除名单是不生效的（其它页面都按它读数据，排除了就变成"页面在读、备份不备"）——
      // 静默忽略最坏，所以当场说清是哪几条没生效。
      const primSkips = skipHitsPrimary();
      if (primSkips.length) warns.push('排除名单里这几条就是主世界本身，不会生效（主世界永远会被备份）：' + primSkips.join('、'));
      // 命令行/环境变量还在的话，文件写了也轮不到它 —— 这一层不说破就是"保存成功但没生效"。
      const shadow = {};
      for (const k of Object.keys(out)) { const s = String(CFG.src[k] || ''); if (/命令行|环境变量/.test(s)) shadow[k] = s; }
      audit('panel', '面板目录已改（设置页）：' + Object.keys(out).map(k => k + '=' +
        (Array.isArray(out[k]) ? out[k].join(';') : out[k])).join(' ') + (del.length ? ' 清掉:' + del.join(',') : ''));
      return send(200, { ok: true, applied, warns, shadow,
        note: Object.keys(shadow).length
          ? '已写进 panel.config.json，但这次运行里 ' + Object.keys(shadow).map(k => PATH_KEYS[k].label + '被' + shadow[k] + '盖着').join('、')
            + '；去掉那个启动参数/环境变量再重启面板，才会用网页上填的。'
          : '已写进 panel.config.json，并对当前进程立即生效（不用重启面板）。' });
    }
    // 目录选择器要的列举：只回目录名，一个文件内容都不回。
    if (u.pathname === '/api/browse') {
      let d = String(u.searchParams.get('dir') || '');
      if (d.length > 1024 || /[\x00-\x1f]/.test(d)) return send(400, { error: '路径不合法' });
      // UNC（\\主机\共享）一律拒：目标机不应答时系统调用能卡十几秒，而这是单线程面板 ——
      // 一个管理员点开就够把整个页面冻住。真放在共享盘上就在输入框里手输完整路径保存。
      if (/^\\\\/.test(d)) return send(400, { error: '这里不浏览网络路径（\\\\开头的 UNC）：卡住的共享会把面板整个冻住。要用的话请在输入框里直接写完整路径。' });
      if (!d) d = process.cwd();
      // 光一个 `D:` 在 Windows 上是"该盘的相对路径"（isAbsolute 认它不是绝对路径），
      // 交给 resolve 会得到"面板自己所在的目录"，用户点的是盘符却看见面板的家。
      if (/^[A-Za-z]:$/.test(d)) d += path.sep;
      if (!path.isAbsolute(d)) d = path.resolve(d);
      let ents = [];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); }
      catch (e) { return send(200, { dir: d, entries: [], parent: null,
        error: '读不到这个目录：' + String((e && e.code) || e.message || '').slice(0, 60) }); }
      const dirs = [];
      for (const e of ents) { if (!e.isDirectory()) continue; dirs.push(e.name); if (dirs.length >= 400) break; }
      // isDirectory() 对符号链接返回 false → 链接一律不进这里，所以不会有软链成环、跨设备卡死
      dirs.sort((a, b) => String(a).toLowerCase() < String(b).toLowerCase() ? -1 : 1);
      const mark = dirs.length <= 120;          // 每个子目录标"像不像服务端目录"要 stat，多了不值
      return send(200, { dir: d,
        parent: path.dirname(d) === d ? null : path.dirname(d),
        roots: await driveRoots(),
        entries: dirs.map(n => ({ name: n, path: path.join(d, n), server: mark ? hasWorld(path.join(d, n)) : null })),
        serverHere: hasWorld(d), truncated: dirs.length >= 400,
        note: mark ? '' : '子目录多于 120 个，这次没逐个标"像不像服务端目录"' });
    }
    if (u.pathname === '/api/config') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        // patch 必须是普通对象：以前传字符串/数组时 Object.keys('abc') 得到 0/1/2，
        // writeProps 会把它们当成真配置键写进 server.properties（实测多出 0=x、1=y 两行）。
        if (b.patch !== undefined && (b.patch === null || typeof b.patch !== 'object' || Array.isArray(b.patch)))
          return send(400, { error: 'patch 要是一个对象（{"键":"值"}）' });
        const patch = b.patch || {};
        // 密钥类键不能在这里改（页面显示的是打码文本，写回去会把密码改成掩码）。
        // 不静默丢掉：把被忽略的键名回给界面，让"改了没生效"当场可见。
        const ignored = [];
        for (const k of Object.keys(patch)) {
          if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k)) return send(400, { error: '配置键名不合法：' + String(k).slice(0, 40) });
          if (isSecretKey(k)) { ignored.push(k); delete patch[k]; }
        }
        const keys = Object.keys(patch);
        if (!keys.length) return send(200, { ok: true, changed: 0, ignored,
          note: ignored.length ? '这些密钥键不能在设置页改，请到「安全」页用轮换按钮：' + ignored.join('、')
            : '没有可写入的改动' });
        writeProps(patch);
        audit('panel', '改配置 ' + (keys.map(k => k + '=' + (isMaskKey(k) ? PW_MASK : patch[k])).join(' ') || '（无有效改动）'));
        return send(200, { ok: true, changed: keys.length, ignored,
          note: '标了需重启的项要重启才生效' + (ignored.length ? '；以下密钥键没有写入：' + ignored.join('、') : '') });
      }
      const p = readProps();
      const items = Object.keys(p).sort().map(k => ({
        key: k, value: p[k], type: keyType(k, p[k]),
        label: KEYMETA[k] ? KEYMETA[k][0] : '', needRestart: KEYMETA[k] ? !!KEYMETA[k][1] : false
      }));
      const known = new Set(Object.keys(KEYMETA));
      const masked = {}; for (const k of Object.keys(p)) masked[k] = p[k];
      for (const k of DISPLAY_MASK_KEYS)
        if (masked[k]) masked[k] = '••••••••（不显示）';
      return send(200, { raw: masked, items: items.map(i => {
          if (!isMaskKey(i.key)) return i;
          // 真密钥（secret:true）走原来的"隐藏+轮换按钮"样式；种子只是打码，不挂轮换按钮
          const secret = isSecretKey(i.key);
          return Object.assign({}, i, { value: masked[i.key], type: secret ? 'hidden' : i.type, secret });
        }),
        undocumented: items.filter(i => !known.has(i.key)).length });
    }
    if (u.pathname === '/api/launch-config') {
      const launchState = () => ({
        startCommand: CFG.startCommand || '', javaXmx: CFG.javaXmx || '4G',
        fileStartCommand: (CFG.file && CFG.file.startCommand) || '', fileJavaXmx: (CFG.file && CFG.file.javaXmx) || '',
        envStart: !!process.env.MC_PANEL_START, envXmx: !!process.env.MC_PANEL_XMX,
        writable: cfgWritable(), plan: launchPlanInfo(), platform: process.platform
      });
      if (req.method === 'GET') return send(200, launchState());
      if (req.method !== 'POST') return send(405, { error: 'GET or POST only' });
      const b = await readBody(req);
      const hasStart = Object.prototype.hasOwnProperty.call(b, 'startCommand');
      const hasXmx = Object.prototype.hasOwnProperty.call(b, 'javaXmx');
      if (!hasStart && !hasXmx) return send(400, { error: '要带 startCommand 或 javaXmx' });
      const set = {}, del = [];
      if (hasStart) {
        if (b.startCommand != null && typeof b.startCommand !== 'string') return send(400, { error: 'startCommand 要是字符串' });
        const cmd = String(b.startCommand == null ? '' : b.startCommand).trim();
        if (cmd.length > 1024) return send(400, { error: '启动命令太长（最多 1024 个字符）' });
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(cmd) || cmd.includes('\n') || cmd.includes('\r'))
          return send(400, { error: '启动命令只能写一行，不能包含换行或控制字符' });
        if (cmd) set.startCommand = cmd; else del.push('startCommand');
      }
      if (hasXmx) {
        if (b.javaXmx != null && typeof b.javaXmx !== 'string') return send(400, { error: 'javaXmx 要是字符串，例如 4G / 512M' });
        const xmx = String(b.javaXmx == null ? '' : b.javaXmx).trim().replace(/([kmg])$/i, m => m.toUpperCase());
        if (xmx && !/^[1-9]\d{0,3}[KMG]$/.test(xmx)) return send(400, { error: 'javaXmx 格式不对：要像 4G / 512M（1-4 位数字 + K/M/G），现在是「' + xmx.slice(0, 16) + '」' });
        if (xmx) set.javaXmx = xmx; else del.push('javaXmx');
      }
      if (!cfgWritable()) return send(400, { error: '配置文件写不动（只读盘或权限不够）。可以手动编辑：' + CONFIG_F });
      try { savePanelCfgFile(set, del); } catch (e) { return send(500, { error: '写配置失败：' + e.message }); }
      // 支持只提交其中一项：没带的那一项必须沿用当前值，不能用空串/环境变量回退把内存配置改坏。
      if (hasStart) {
        CFG.startCommand = set.startCommand || process.env.MC_PANEL_START || '';
        if (CFG.file) CFG.file.startCommand = set.startCommand || '';
      }
      if (hasXmx) {
        CFG.javaXmx = set.javaXmx || process.env.MC_PANEL_XMX || '4G';
        if (CFG.file) CFG.file.javaXmx = set.javaXmx || '';
      }
      const changed = [];
      if (hasStart) changed.push('startCommand=' + (set.startCommand || '（自动识别）'));
      if (hasXmx) changed.push('javaXmx=' + (set.javaXmx || '4G'));
      audit('panel', '启动设置已改：' + changed.join(' '));
      let note = '已保存并立即生效，不用重启面板。';
      if (hasStart && !set.startCommand && process.env.MC_PANEL_START) note = '已清空 startCommand，当前回退到环境变量 MC_PANEL_START。';
      else if (hasXmx && !set.javaXmx && process.env.MC_PANEL_XMX) note = '已清空 javaXmx，当前回退到环境变量 MC_PANEL_XMX。';
      return send(200, Object.assign({ ok: true, note }, launchState()));
    }
    if (u.pathname === '/api/retention') {
      const retState = () => ({
        backupKeep: backupKeepN(), logKeep: logKeepN(),
        defaults: { backupKeep: ZIP_KEEP, logKeep: 5 },
        fileBackupKeep: (CFG.file && CFG.file.backupKeep) || '',
        fileLogKeep: (CFG.file && CFG.file.logKeep) || '',
        writable: cfgWritable(),
        note: '保存后立即生效：未锁定的 tar.gz 只保留最近 N 份，旧日志清理保留最近 M 份；调小上限不会立刻删除已有的旧备份。'
      });
      if (req.method === 'GET') return send(200, retState());
      if (req.method !== 'POST') return send(405, { error: 'GET or POST only' });
      const b = await readBody(req);
      const hasB = Object.prototype.hasOwnProperty.call(b, 'backupKeep');
      const hasL = Object.prototype.hasOwnProperty.call(b, 'logKeep');
      if (!hasB && !hasL) return send(400, { error: '要带 backupKeep 或 logKeep' });
      const set = {}, del = [];
      for (const spec of [['backupKeep', hasB, 50, '备份保留份数'], ['logKeep', hasL, 100, '旧日志保留份数']]) {
        const k = spec[0], has = spec[1], max = spec[2], label = spec[3];
        if (!has) continue;
        const raw = b[k];
        if (raw === '' || raw === null) { del.push(k); continue; }
        if (typeof raw === 'boolean' || (typeof raw !== 'number' && typeof raw !== 'string'))
          return send(400, { error: label + '（' + k + '）要是 1–' + max + ' 的整数' });
        const s = String(raw).trim();
        if (!/^\d+$/.test(s)) return send(400, { error: label + '（' + k + '）要是 1–' + max + ' 的整数（现在是「' + s.slice(0, 16) + '」）' });
        const n = Number(s);
        if (!Number.isSafeInteger(n) || n < 1 || n > max) return send(400, { error: label + '（' + k + '）要在 1 到 ' + max + ' 之间（现在是 ' + n + '）' });
        set[k] = n;
      }
      if (!cfgWritable()) return send(400, { error: '配置文件写不动（只读盘或权限不够）。可以手动编辑：' + CONFIG_F });
      try { savePanelCfgFile(set, del); } catch (e) { return send(500, { error: '写配置失败：' + e.message }); }
      if (hasB) { CFG.backupKeep = set.backupKeep || ZIP_KEEP; if (CFG.file) CFG.file.backupKeep = set.backupKeep ? String(set.backupKeep) : ''; }
      if (hasL) { CFG.logKeep = set.logKeep || 5; if (CFG.file) CFG.file.logKeep = set.logKeep ? String(set.logKeep) : ''; }
      memoClear('zip');
      audit('panel', '保留策略已改：未锁定 tar.gz 保留 ' + backupKeepN() + ' 份，旧日志保留 ' + logKeepN() + ' 份');
      return send(200, Object.assign({ ok: true, note: '已保存并立即生效；调小上限不会立刻删除已有的旧备份，下次打包或清理时才按新上限回收。' }, retState()));
    }
    if (u.pathname === '/api/files') {
      const files = listConfigEntries().map(f => ({ rel: f.rel, size: f.size, mtime: f.mtime }));
      return send(200, { files });
    }
    if (u.pathname === '/api/files/search') {
      const q = String(u.searchParams.get('q') || '').trim();
      if (!q) return send(400, { error: '要带 q（搜什么内容）' });
      if (q.length > 60) return send(400, { error: '搜索词太长（最多 60 个字符）' });
      if (/[\x00-\x1f\x7f]/.test(q)) return send(400, { error: '搜索词里不能有换行或控制字符' });
      const needle = q.toLowerCase();
      const hits = [], skippedBig = [];
      let scanned = 0, truncated = false, scanLimited = false, bytesRead = 0;
      const MAX_HITS = 200, MAX_SCAN_BYTES = 24 * 1024 * 1024;
      for (const f of listConfigEntries()) {
        if (f.size > 2e6) { skippedBig.push(f.rel); continue; }
        // 配置目录可能塞满大文件：限制一轮最多读 24 MB，宁可少搜也不要把面板事件循环冻住
        if (bytesRead + f.size > MAX_SCAN_BYTES) { scanLimited = true; break; }
        let text;
        try { text = fs.readFileSync(f.abs, 'utf8'); } catch (e) { continue; }
        bytesRead += Buffer.byteLength(text, 'utf8');
        // 顶层 server.properties 先打码再搜，避免搜索结果把 RCON 密码等密钥原文带出来
        if (f.rel === 'server.properties') text = redactPropsText(text);
        const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
        scanned++;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (!line.toLowerCase().includes(needle)) continue;
          if (hits.length >= MAX_HITS) { truncated = true; break; }
          hits.push({ rel: f.rel, line: i + 1, text: line.length > 240 ? line.slice(0, 240) + '…' : line });
        }
        if (truncated) break;
      }
      return send(200, { q, hits, scanned, skippedBig, truncated, scanLimited });
    }
    if (u.pathname === '/api/file' && req.method === 'GET') {
      const abs = safeConfigPath(u.searchParams.get('p'));
      if (!abs) return send(400, { error: '路径不在允许范围内' });
      if (!fs.existsSync(abs)) return send(404, { error: '文件不存在：' + u.searchParams.get('p') });
      const st = fs.statSync(abs);
      if (!st.isFile()) return send(400, { error: '不是普通文件' });
      // 以前只读前 400KB 却在页面上当成整份：500KB 的配置点一次保存就被截掉 100KB。
      // 现在超过 2MB 明确拒绝，避免"看着能编辑、保存后内容少了"。
      if (st.size > 2e6) return send(413, { error: '文件超过 2 MB，面板编辑器不打开这么大的文件（请用本机编辑器）' });
      let text = fs.readFileSync(abs, 'utf8');
      // 只有最顶层的 server.properties 走密钥打码；config/ 下同名文件是模组自己的配置，不能套这套规则。
      // 统一走 redactPropsText：它先剥 BOM 再对所有密钥/种子键打码，BOM 开头文件的首行密钥不会漏出来。
      if (abs === path.resolve(PROPS)) text = redactPropsText(text);
      return send(200, { text, path: u.searchParams.get('p'), bytes: st.size });
    }
    if (u.pathname === '/api/file' && req.method === 'POST') {
      const b = await readBody(req);
      const abs = safeConfigPath(b.path);
      if (!abs) return send(400, { error: '路径不在允许范围内（只能编辑 server\\config 下的文件和几个白名单文件）' });
      if (typeof b.text !== 'string' || b.text.length > 2e6) return send(400, { error: '内容不合法' });
      // 目标如果是目录 / 父目录不存在，写文件会抛 EISDIR/ENOENT 变成 500；这是请求问题，明确回 400。
      if (fs.existsSync(abs)) {
        if (!fs.statSync(abs).isFile()) return send(400, { error: '目标不是普通文件：' + String(b.path).slice(0, 80) });
      } else if (!fs.existsSync(path.dirname(abs))) {
        return send(400, { error: '目标文件所在目录不存在：' + path.dirname(abs) });
      }
      // 改前快照：server.properties 进设置页的配置历史，其余文件进 file-history。
      // 失败就取消保存 —— 页面上写着"改前有快照、改后可回滚"，不能报成功却没有退路。
      let snapshot = null;
      if (fs.existsSync(abs)) {
        snapshot = abs === path.resolve(PROPS)
          ? snapshotProps('通过配置文件编辑器修改')
          : snapshotConfigFile(abs, '通过配置文件编辑器修改');
        if (!snapshot) return send(500, { error: '改动前的快照没存下来（panel/config-history 或 panel/file-history 不可写），已取消保存' });
      }
      let text = b.text;
      if (abs === path.resolve(PROPS)) {
        text = String(text).replace(/^\uFEFF/, '');
        if (fs.existsSync(abs)) {
          const cur = fs.readFileSync(abs, 'utf8');
          // 编辑器永远读不到也改不掉这些密钥：占位符还原成原值，手打的新值一律丢弃。
          // 原文件里本来没有这一行时不要凭空补（rcon.password 才有"丢了就补回去"的必要）。
          text = mergePropsSecrets(cur, text);
        }
      }
      fs.writeFileSync(abs, text.replace(/\r?\n/g, '\r\n'));
      audit('panel', '编辑配置文件 ' + b.path + (snapshot ? '（旧版快照 ' + snapshot.id + '）' : '（新文件）'));
      return send(200, { ok: true, snapshot, note: '多数模组配置要重启才生效' + (snapshot ? '；改动前的版本已留快照，可在下方回滚。' : '。') });
    }

    // 配置文件编辑器历史快照：GET 列表 / GET id 看正文 / POST restore 回滚。
    // server.properties 走 /api/prophistory（按键脱敏、能回填密钥），这里只列其它配置文件。
    if (u.pathname === '/api/filehistory') {
      if (req.method === 'GET') {
        const id = u.searchParams.get('id');
        if (id) {
          const one = fileHistoryGet(id);
          return send(one.error ? 400 : 200, one.error ? { error: one.error } : one);
        }
        const p = u.searchParams.get('p') || '';
        if (p) {
          const abs = safeConfigPath(p);
          if (!abs) return send(400, { error: '路径不在允许范围内' });
          return send(200, fileHistoryList(fileHistRel(abs)));
        }
        return send(200, fileHistoryList(''));
      }
      if (req.method !== 'POST') return send(405, { error: '只支持 GET / POST' });
      const b = await readBody(req);
      if (!b.restore) return send(400, { error: '要带 restore（快照 id）' });
      const r = restoreConfigFile(String(b.restore), b.confirm === true);
      return send(r.error ? 400 : 200, r);
    }

    // ---------- 外部模组源（Modrinth / CurseForge） ----------
    if (u.pathname === '/api/modmarket/status') {
      // status 会真打 API 探测（async），不 await 的话响应里是 {}，页面就会显示“未配置/不可用”。
      const [mr, cf] = await Promise.all([
        MARKET.status({ source: 'modrinth' }),
        MARKET.status({ source: 'curseforge', apiKey: CFG.curseforgeApiKey })
      ]);
      return send(200, { ok: true, modrinth: mr, curseforge: cf, runtime: serverRuntime() });
    }
    if (u.pathname === '/api/modmarket/search') {
      const q = String(u.searchParams.get('q') || '').trim().slice(0, 80);
      if (!q) return send(400, { error: '要带 q（搜什么）' });
      const source = String(u.searchParams.get('source') || 'modrinth').toLowerCase();
      const kind = String(u.searchParams.get('kind') || 'mod').toLowerCase();
      if (!['modrinth', 'curseforge'].includes(source)) return send(400, { error: 'source 只认 modrinth / curseforge' });
      if (!['mod', 'plugin'].includes(kind)) return send(400, { error: 'kind 只认 mod / plugin' });
      const r = await MARKET.search({ source, query: q, kind, runtime: serverRuntime(), apiKey: CFG.curseforgeApiKey, limit: 12 });
      return send(200, r);
    }
    if (u.pathname === '/api/modmarket/stage' && req.method === 'POST') {
      const b = await readBody(req);
      const source = String(b.source || 'modrinth').toLowerCase();
      const projectId = String(b.projectId || '').replace(/[^\w-]/g, '');
      if (!['modrinth', 'curseforge'].includes(source)) return send(400, { error: 'source 只认 modrinth / curseforge' });
      if (!projectId) return send(400, { error: '要带 projectId' });
      const out = await stageMarketProject(source, projectId, { kind: b.kind === 'plugin' ? 'plugin' : 'mod' });
      if (!out.ok) return send(400, out);
      if (b.auto === true) {
        const stages = out.staged.map(s => readStage(s.id)).filter(Boolean);
        const ins = installStagedBatch(stages, false);
        return send(ins.ok ? 200 : 200, Object.assign({ market: true, staged: out.staged }, ins));
      }
      return send(200, { ok: true, staged: out.staged, errors: out.errors,
        note: '已取回 ' + out.staged.length + ' 个文件到暂存区，确认后再安装；有阻止项时不会自动装。' });
    }
    if (u.pathname === '/api/modmarket/key' && req.method === 'POST') {
      const b = await readBody(req);
      const key = String(b.key || '').trim();
      if (key.length > 300 || /[\r\n\0]/.test(key)) return send(400, { error: 'key 不合法' });
      if (!cfgWritable()) return send(400, { error: 'panel.config.json 写不动，改不了 key。' });
      try { savePanelCfgFile(key ? { curseforgeApiKey: key } : {}, key ? [] : ['curseforgeApiKey']); }
      catch (e) { return send(500, { error: '保存 key 失败：' + e.message }); }
      CFG = loadCfg();
      audit('panel', key ? '配置 CurseForge API key（已保存，不回显）' : '清除 CurseForge API key');
      return send(200, { ok: true, configured: !!key, note: key ? '已保存；下次搜索 CurseForge 生效。' : '已清除。' });
    }

    // ---------- 模组与整合包 ----------
    // 上传：body 是原始字节（application/octet-stream），文件名走 query。不用 multipart：
    // 零依赖手写 multipart 解析器是这一节最容易被一个边界字符搞坏的地方，而浏览器用 XHR 发 File 更省内存。
    if (u.pathname === '/api/mod/stage' && req.method === 'POST') {
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录（去「设置」页指一下）' });
      const rawName = String(u.searchParams.get('name') || 'upload.jar');
      const name = safeFileName(rawName, path.extname(rawName) || '.jar');
      const ext = path.extname(name).toLowerCase();
      if (!['.jar', '.zip', '.mrpack'].includes(ext)) return send(400, { error: '只收 .jar / .zip / .mrpack 文件' });
      const targetHint = String(u.searchParams.get('target') || 'auto');
      ensureDir(MOD_STAGING);
      const id = crypto.randomBytes(8).toString('hex');
      const part = path.join(MOD_STAGING, id + '.part');
      const dest = path.join(MOD_STAGING, id + ext);
      let size = 0;
      try { size = await streamToFile(req, part, MOD_MAX); } catch (e) { try { fs.unlinkSync(part); } catch (e2) {} return send(400, { error: '上传失败：' + (e.message || e) }); }
      try { fs.renameSync(part, dest); } catch (e) { try { fs.unlinkSync(part); } catch (e2) {} return send(500, { error: '暂存失败：' + (e.message || e) }); }
      const meta = readModMeta(dest, name);
      if (meta.error) { try { fs.unlinkSync(dest); } catch (e) {} return send(400, { error: '这个文件不是能读的 jar/zip：' + meta.error }); }
      if (meta.kind === 'modpack') { try { fs.unlinkSync(dest); } catch (e) {} return send(400, { error: '这是整合包（.mrpack），这一版不整包展开；请把包里的 mods/*.jar 拖进来，或先解压再上传。' }); }
      const rt = serverRuntime();
      const target = ['mods', 'plugins', 'datapacks'].includes(targetHint) ? targetHint : defaultTarget(meta, rt);
      if (!['mods', 'plugins', 'datapacks'].includes(target)) { try { fs.unlinkSync(dest); } catch (e) {} return send(400, { error: '这个包应该装到哪里没判断出来（' + (meta.kind || '未知类型') + '）' }); }
      const sha1 = await sha1File(dest);
      const findings = modFindings(meta, target, { runtime: rt, installed: installedIndex(), fileName: name });
      const rec = { id, at: Date.now(), name, file: id + ext, target, size, sha1, source: '上传', meta, findings,
        serverDir: SERVER_DIR, stageRuntime: { mc: rt.mc, kind: rt.kind, label: rt.kindLabel } };
      if (!writeJsonSafe(path.join(MOD_STAGING, id + '.json'), rec)) { try { fs.unlinkSync(dest); } catch (e) {} return send(500, { error: '暂存记录写不下来' }); }
      audit('panel', '上传待安装包 ' + name + '（' + Math.round(size / 1024) + ' KB，' + meta.id + '，判为 ' + target + '）');
      return send(200, { ok: true, item: stageView(rec) });
    }
    // 从直链取回：只收 https，并挡内网地址；取回后和上传走同一套解析/复检。
    if (u.pathname === '/api/mod/fetch' && req.method === 'POST') {
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录（去「设置」页指一下）' });
      const b = await readBody(req);
      const raw = String(b.url || '').trim();
      if (!raw) return send(400, { error: '要带 url' });
      let name = String(b.name || '').trim();
      if (!name) { try { name = decodeURIComponent(new URL(raw).pathname.split('/').pop() || ''); } catch (e) { name = ''; } }
      if (!/\.(jar|zip|mrpack)$/i.test(name)) name = (name || 'download') + '.jar';
      name = safeFileName(name, '.jar');
      const ext = path.extname(name).toLowerCase();
      if (!['.jar', '.zip', '.mrpack'].includes(ext)) return send(400, { error: '链接指向的不是 .jar / .zip / .mrpack' });
      ensureDir(MOD_STAGING);
      const id = crypto.randomBytes(8).toString('hex');
      const dest = path.join(MOD_STAGING, id + ext);
      try { await fetchUrlToFile(raw, dest, MOD_MAX); } catch (e) { try { fs.unlinkSync(dest); } catch (e2) {} return send(400, { error: '取回失败：' + (e.message || e) }); }
      const meta = readModMeta(dest, name);
      if (meta.error) { try { fs.unlinkSync(dest); } catch (e) {} return send(400, { error: '下载到的文件不是能读的 jar/zip：' + meta.error }); }
      if (meta.kind === 'modpack') { try { fs.unlinkSync(dest); } catch (e) {} return send(400, { error: '这是整合包（.mrpack），这一版不整包展开；请先解压再把 mods/*.jar 上传。' }); }
      const rt = serverRuntime();
      const targetHint = String(b.target || 'auto');
      const target = ['mods', 'plugins', 'datapacks'].includes(targetHint) ? targetHint : defaultTarget(meta, rt);
      if (!['mods', 'plugins', 'datapacks'].includes(target)) { try { fs.unlinkSync(dest); } catch (e) {} return send(400, { error: '这个包应该装到哪里没判断出来' }); }
      const sha1 = await sha1File(dest);
      const findings = modFindings(meta, target, { runtime: rt, installed: installedIndex(), fileName: name });
      const rec = { id, at: Date.now(), name, file: id + ext, target, size: fs.statSync(dest).size, sha1, source: '链接 ' + raw.slice(0, 120), meta, findings,
        serverDir: SERVER_DIR, stageRuntime: { mc: rt.mc, kind: rt.kind, label: rt.kindLabel } };
      if (!writeJsonSafe(path.join(MOD_STAGING, id + '.json'), rec)) { try { fs.unlinkSync(dest); } catch (e) {} return send(500, { error: '暂存记录写不下来' }); }
      audit('panel', '从链接取回待安装包 ' + name + '（' + meta.id + '）');
      return send(200, { ok: true, item: stageView(rec) });
    }
    if (u.pathname === '/api/mod/install' && req.method === 'POST') {
      if (!SERVER_DIR) return send(400, { error: '还没找到服务端目录' });
      const b = await readBody(req);
      const ids = Array.isArray(b.ids) ? b.ids.map(String).slice(0, 50) : [];
      if (!ids.length) return send(400, { error: '要带 ids（先上传到暂存区）' });
      const stages = [];
      for (const id of ids) { const st = readStage(id); if (!st) return send(404, { error: '暂存文件不存在或已过期：' + id }); stages.push(st); }
      // 切服后旧暂存包仍留在 panel/mod-staging（这是面板级目录）：不拦的话，一台 26.3 的包可能被装进 1.21.4 的服。
      const foreign = stages.filter(st => stageForeignServer(st));
      if (foreign.length) return send(400, { error: '这些暂存包属于另一台服务端，不能装进当前目录：' +
        foreign.map(st => st.name + '（' + st.serverDir + '）').join('、') + '。请切回那台服，或重新按当前版本取回。',
        foreign: foreign.map(st => ({ id: st.id, name: st.name, serverDir: st.serverDir })) });
      const out = installStagedBatch(stages, b.force === true);
      return send(out.ok ? 200 : (out.error ? 500 : 200), out);
    }
    if (u.pathname === '/api/mod/stage/remove' && req.method === 'POST') {
      const b = await readBody(req);
      const st = readStage(String(b.id || ''));
      if (!st) return send(404, { error: '暂存文件不存在' });
      try { fs.unlinkSync(st.path); } catch (e) {}
      try { fs.unlinkSync(path.join(MOD_STAGING, st.id + '.json')); } catch (e) {}
      audit('panel', '丢弃待安装包 ' + st.name);
      return send(200, { ok: true });
    }
    if (u.pathname === '/api/mod/toggle' && req.method === 'POST') {
      const b = await readBody(req);
      const orig = String(b.file || '');
      const file = safeFileName(orig, '.jar');
      if (file !== orig || !/\.jar$/i.test(file)) return send(400, { error: '文件名不合法' });
      const ext = b.ext === 'plugins' ? 'plugins' : 'mods';
      const enable = b.enable === true;
      const from = enable ? ext + '_disabled' : ext;
      const to = enable ? ext : ext + '_disabled';
      try { moveModFile(from, file, to); } catch (e) { return send(400, { error: e.message || String(e) }); }
      clearModCaches();
      // 物品库只扫 mods/：启用会让新物品进包，停用会让旧物品变成点不出来的死卡片，两边都得跟上。
      const assetRebuild = ext === 'mods' ? scheduleAssetRebuild(enable ? '启用模组' : '停用模组') : null;
      audit('panel', (enable ? '启用' : '停用') + (ext === 'plugins' ? '插件 ' : '模组 ') + file + '（' + from + ' → ' + to + '）');
      return send(200, { ok: true, file, dir: to, assetRebuild, note: (enable ? '已放回 ' + ext + '/，要重启游戏服才会加载。' : '已移到 ' + to + '/，要重启游戏服才会真正卸载。')
        + (assetRebuild && (assetRebuild.scheduled || assetRebuild.queued) ? ' ' + assetRebuild.note : '') });
    }
    if (u.pathname === '/api/mod/delete' && req.method === 'POST') {
      const b = await readBody(req);
      const dir = String(b.dir || '');
      if (!['mods', 'plugins', 'mods_disabled', 'plugins_disabled'].includes(dir)) return send(400, { error: 'dir 只认 mods / plugins / mods_disabled / plugins_disabled' });
      const orig = String(b.file || '');
      const file = safeFileName(orig, '.jar');
      if (file !== orig || !/\.jar$/i.test(file)) return send(400, { error: '文件名不合法' });
      if (b.confirm !== true) return send(200, { dryRun: true, note: '会把 ' + dir + '/' + file + ' 移到 panel/mod-trash/<时间戳>/，可以再拿回来。确认后带 confirm:true 再发一次。' });
      let rel = '';
      try { rel = trashModFile(dir, file); } catch (e) { return send(400, { error: e.message || String(e) }); }
      clearModCaches();
      const assetRebuild = dir === 'mods' ? scheduleAssetRebuild('删除模组') : null;
      audit('panel', '删除' + (dir.includes('plugins') ? '插件 ' : '模组 ') + file + '（已移到 ' + rel + '，可恢复）');
      return send(200, { ok: true, trash: rel, assetRebuild, note: '已移到面板的回收站（' + rel + '），没有直接删掉。'
        + (assetRebuild && (assetRebuild.scheduled || assetRebuild.queued) ? ' ' + assetRebuild.note : '') });
    }
    if (u.pathname === '/api/mod/updates' && req.method === 'GET') {
      const r = await modUpdateScan({ force: u.searchParams.get('force') === '1' });
      return send(r && r.ok ? 200 : 502, r);
    }
    if (u.pathname === '/api/mod/updates/apply' && req.method === 'POST') {
      const b = await readBody(req);
      const r = await applyModUpdates(b.items);
      return send(r.ok ? 200 : 400, r);
    }
    if (u.pathname === '/api/mod/history' && req.method === 'GET') {
      return send(200, { installs: modInstallHistory(), note: '只列面板装过的 jar；旧版本备份在 panel/mod-backups，回滚时当前文件会进 panel/mod-trash。' });
    }
    if (u.pathname === '/api/mod/rollback' && req.method === 'POST') {
      const b = await readBody(req);
      let r;
      try { r = rollbackModInstall(b.at, b.file, b.confirm === true); }
      catch (e) { return send(400, { error: e.message || String(e) }); }
      return send(200, r);
    }
    if (u.pathname === '/api/mods') {
      // 每次进模组页顺手清一遍过期暂存（24 小时）；失败不影响列表。
      try { cleanModStaging(); } catch (e) {}
      const rt = serverRuntime();
      const modRows = mods(), disRows = disabledMods();
      const allRows = modRows.concat(disRows);
      const compat = { ok: allRows.filter(x => x.compatLevel === 'ok').length,
        warn: allRows.filter(x => x.compatLevel === 'warn').length,
        bad: allRows.filter(x => x.compatLevel === 'bad').length,
        unknown: allRows.filter(x => x.compatLevel === 'unknown').length, total: allRows.length };
      return send(200, {
        mods: modRows, disabled: disRows, staged: stagedList().map(s => stageView(s)),
        runtime: rt, compat,
        limits: { maxMB: Math.round(MOD_MAX / 1048576), exts: ['.jar', '.zip', '.mrpack'] },
        dirs: { mods: path.join(SERVER_DIR, 'mods'), plugins: path.join(SERVER_DIR, 'plugins'),
          datapacks: worldDir() ? path.join(worldDir(), 'datapacks') : '' }
      });
    }
    // 已安装模组体检：重复版本 / 缺前置 / 前置被停用 / 坏 jar。只读，结果缓存 60 秒。
    if (u.pathname === '/api/modcheck') {
      if (u.searchParams.get('fresh') === '1') memoClear('modcheck');
      return send(200, modCheck());
    }
    // 只停用重复副本，不删除；默认只回预览，confirm:true 才移动文件。
    if (u.pathname === '/api/modcheck/quarantine' && req.method === 'POST') {
      const b = await readBody(req);
      try { return send(200, quarantineDuplicate(b.modId, b.keep, b.confirm === true)); }
      catch (e) { return send(400, { error: String((e && e.message) || e) }); }
    }
    // jar 指纹：官方哈希比对 + 上次基线比对。重设基线是写操作，要显式带 action。
    if (u.pathname === '/api/modintegrity') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (String(b.action || '') !== 'snapshot') return send(400, { error: '只支持 action=snapshot（把当前 server\\mods 记成新基线）' });
        const n = saveJarBaseline();
        audit('panel', '重设模组 jar 指纹基线（' + n + ' 个 jar）· 来自 ' + ((REQCTX.getStore() || {}).who || '面板'));
        return send(200, { ok: true, jars: n, at: Date.now() });
      }
      return send(200, cachedIntegrity());
    }
    if (u.pathname === '/api/datapacks') {
      const dpNow = await refreshDatapacks(u.searchParams.get('fresh') === '1');
      const loginKind = capabilityCached().loginKind || '';
      return send(200, Object.assign({}, dpNow, { loginKind, guardNeeded: loginKind !== 'hyper' }));
    }
    // 原版附魔 id + 中文名：id 列表来自 unlimited-enchantments 覆盖的 43 个 json（和 26.3 原版逐个比过，只差 max_level），
    // 中文名取自 26.3 客户端资产索引里的 zh_cn，不是手写对照表。
    if (u.pathname === '/api/enchants') {
      const zh = json(path.join(__dirname, 'enchant-zh.json'), {});
      return send(200, {
        note: '43 个原版附魔（26.3 的 id 清单）。等级 1-255 是组件解析器的硬范围，超过会被直接拒。',
        list: Object.keys(zh).sort().map(id => ({ id: 'minecraft:' + id, cn: zh[id] }))
      });
    }
    if (u.pathname === '/api/parity') return send(200, parityPlan());
    if (u.pathname === '/api/parity/sync' && req.method === 'POST') {
      const b = await readBody(req);
      let r;
      try { r = syncClientPack(b.confirm === true); }
      catch (e) { return send(400, { error: e.message || String(e) }); }
      return send(200, r);
    }

    // ---------- 备份 ----------
    if (u.pathname === '/api/pq/status' && req.method === 'GET') {
      return send(200, Object.assign({ ok: true }, pqVaultStatus(), { files: pqListFiles() }));
    }
    if (u.pathname === '/api/pq/create' && req.method === 'POST') {
      const b = await readBody(req);
      if (pqVaultRaw()) return send(400, { error: '后量子保险库已经存在；要换口令请先删掉 panel/pq-vault.json（会失去旧文件解密能力）' });
      const pw = String(b.passphrase || '');
      const bad = pwProblem(pw) || (pw.length < 12 ? '后量子保险库口令至少 12 位' : '');
      if (bad) return send(400, { error: bad });
      if (String(b.confirm || '') !== pw) return send(400, { error: '两次输入的口令不一致' });
      try {
        const v = PQ.createVault(pw);
        pqSaveVault(v);
        const keys = PQ.unlockVault(v, pw);
        PQ_STATE.keys = keys; PQ_STATE.at = Date.now();
        audit('panel', '创建后量子保险库（ML-KEM-768 + ML-DSA-65，指纹 ' + pqFingerprintShort(keys.fp) + '…）');
        return send(200, Object.assign({ ok: true }, pqVaultStatus(), { files: pqListFiles() }));
      } catch (e) { return send(400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/unlock' && req.method === 'POST') {
      const wait = pqUnlockGuard(IP);
      if (wait) return send(429, { error: '后量子保险库解锁失败次数太多，请 ' + wait + ' 秒后再试' });
      const b = await readBody(req);
      try {
        const r = pqUnlock(String(b.passphrase || ''));
        PQ_UNLOCK_FAIL.delete(IP);
        audit('panel', '解锁后量子保险库（指纹 ' + r.fpShort + '…）');
        return send(200, Object.assign({ ok: true }, pqVaultStatus(), { files: pqListFiles() }));
      } catch (e) {
        const wait2 = pqUnlockFail(IP);
        audit('deny', '后量子保险库解锁失败' + (wait2 ? '，已暂停 ' + wait2 + ' 秒' : ''));
        return send(wait2 ? 429 : 401, { error: (e && e.message) || String(e) });
      }
    }
    if (u.pathname === '/api/pq/lock' && req.method === 'POST') {
      pqLock();
      audit('panel', '锁定后量子保险库');
      return send(200, Object.assign({ ok: true }, pqVaultStatus(), { files: pqListFiles() }));
    }
    if (u.pathname === '/api/pq/rotate-token' && req.method === 'POST') {
      try {
        const b = await readBody(req);
        // 换脚本令牌会让所有旧脚本在下次重启后失效；页面有 confirm()，接口也必须自己拦一道。
        if (b.confirm !== true) return send(200, { dryRun: true,
          note: '会生成新的 256 bit 脚本令牌并写入 panel.token，重启面板后旧令牌失效。确认后带 confirm:true 再发一次。' });
        const t = crypto.randomBytes(32).toString('hex');
        fs.writeFileSync(TOKEN_F, t + '\n');
        lockFile(TOKEN_F);
        audit('panel', '生成 256 bit 脚本令牌（写入 panel.token，重启面板后生效）');
        return send(200, { ok: true, bits: 256, note: '新的 256 bit 令牌已写入 panel/panel.token；重启面板后生效。当前进程和旧脚本仍使用旧令牌，直到重启。' + (process.env.MC_PANEL_TOKEN ? ' 注意：当前使用 MC_PANEL_TOKEN 环境变量，它会覆盖文件，删掉环境变量才会用新令牌。' : '') });
      } catch (e) { return send(500, { error: '写 panel.token 失败：' + (e.message || e) }); }
    }
    if (u.pathname === '/api/pq/backup/encrypt' && req.method === 'POST') {
      try { const b = await readBody(req); const r = await pqBackupEncrypt(String(b.file || '')); return send(200, Object.assign({ ok: true }, r)); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/backup/decrypt' && req.method === 'POST') {
      try { const b = await readBody(req); const r = await pqBackupDecrypt(String(b.file || '')); return send(200, Object.assign({ ok: true }, r)); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/backup/sign' && req.method === 'POST') {
      try { const b = await readBody(req); const r = await pqSignBackup(String(b.file || '')); return send(200, Object.assign({ ok: true }, r)); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/backup/verify' && req.method === 'POST') {
      try { const b = await readBody(req); const r = await pqVerifyBackup(String(b.file || '')); return send(200, Object.assign({ ok: true }, r)); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/audit/sign' && req.method === 'POST') {
      try { return send(200, Object.assign({ ok: true }, pqAuditCheckpoint())); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/config/export' && req.method === 'POST') {
      try { const r = await pqExportSecrets(); return send(200, Object.assign({ ok: true }, r)); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }
    if (u.pathname === '/api/pq/config/decrypt' && req.method === 'POST') {
      try { const b = await readBody(req); const r = await pqConfigDecrypt(String(b.file || '')); return send(200, Object.assign({ ok: true }, r)); }
      catch (e) { return send(e.statusCode || 400, { error: (e && e.message) || String(e) }); }
    }

    if (u.pathname === '/api/backups') {
      const fb = {};
      try {
        // .git/config 是 [section] + key = value 的两段式，不是 section.key = value
        let sec = '';
        const cfgF = allWorldDirs().map(w => path.join(w, '.git', 'config')).find(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
        for (const l of fs.readFileSync(cfgF || path.join(worldDir(), '.git', 'config'), 'utf8').split(/\r?\n/)) {
          const s = l.match(/^\s*\[([^\]]+)\]\s*$/);
          if (s) { sec = s[1].trim().toLowerCase(); continue; }
          const kv = l.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/);
          if (kv && sec === 'fastback') fb['fastback.' + kv[1].toLowerCase()] = kv[2].trim();
        }
      } catch (e) {}
      return send(200, { dirs: { server: SERVER_DIR, world: worldDir(), backups: BACKUP_DIR },
        worlds: allWorldDirs().map(w => ({ path: w, label: worldLabel(w), primary: path.resolve(w) === path.resolve(worldDir()) })),
        snapRepos: snapshotRepos().map(r => ({ label: r.label, n: r.refs.length, primary: r.primary, stale: !!r.stale })),
        snapshots: cachedSnapshots(), zips: cachedZipBackups(), lastZip: zipResult,
        fastback: fb, git: gitBin(), gitVer: gitVersion(), prune: pruneInfo.last });
    }
    if (u.pathname === '/api/backups/protect' && req.method === 'POST') {
      const b = await readBody(req);
      const f = String(b.file || '');
      if (!/^world-\d{8}-\d{6}\.tar\.gz$/.test(f) || f.includes('..'))
        return send(400, { error: '只能保护本面板产出的 world-YYYYMMDD-HHMMSS.tar.gz 整包备份' });
      const abs = path.join(BACKUP_DIR, f);
      let st = null;
      try { st = fs.lstatSync(abs); } catch (e) {}
      if (!st || !st.isFile()) return send(404, { error: '没有这份备份：' + f });
      const hasLock = Object.prototype.hasOwnProperty.call(b, 'locked');
      const hasNote = Object.prototype.hasOwnProperty.call(b, 'note');
      if (!hasLock && !hasNote) return send(400, { error: '要带 locked（true/false）或 note' });
      const meta = zipBackupMeta(f);
      if (hasLock) {
        if (typeof b.locked !== 'boolean') return send(400, { error: 'locked 只能是 true 或 false' });
        if (b.locked) { meta.locked = true; meta.lockedAt = Date.now(); }
        else { delete meta.locked; delete meta.lockedAt; }
      }
      if (hasNote) {
        const note = String(b.note == null ? '' : b.note).trim();
        if (note.length > 120) return send(400, { error: '备份备注最多 120 个字符' });
        if (/[\x00-\x1f\x7f]/.test(note)) return send(400, { error: '备注里不能有换行或控制字符' });
        if (note) meta.note = note; else delete meta.note;
      }
      if (!meta.file) meta.file = f;
      if (!writeJsonSafe(abs + '.json', meta, true)) return send(500, { error: '备份清单写不下来（面板目录只读或磁盘满）' });
      memoClear('zip');
      audit('panel', '备份 ' + f
        + (hasLock ? (meta.locked ? ' 已锁定（自动清理跳过）' : ' 已取消锁定') : '')
        + (hasNote ? ' 备注：' + (meta.note || '（清空）') : ''));
      return send(200, { ok: true, file: f, locked: !!meta.locked, note: meta.note || '', lockedAt: +meta.lockedAt || 0 });
    }
    if (u.pathname === '/api/backups/delete' && req.method === 'POST') {
      const b = await readBody(req);
      const f = String(b.file || '');
      if (!/^world-\d{8}-\d{6}\.tar\.gz$/.test(f) || f.includes('..'))
        return send(400, { error: '只能删除本面板产出的 world-YYYYMMDD-HHMMSS.tar.gz 整包备份' });
      const abs = path.join(BACKUP_DIR, f);
      let st = null;
      try { st = fs.lstatSync(abs); } catch (e) {}
      if (!st || !st.isFile()) return send(404, { error: '没有这份备份：' + f });
      if (zipBackupMeta(f).locked) return send(409, { error: '这是锁定的备份，先解锁再删（锁定就是防止误删）' });
      if (b.confirm !== true) return send(400, { error: '要带 confirm:true 才会真删' });
      if (ZIP_BUSY) return send(409, { error: '正在打包整包备份，等这一轮结束再删' });
      if (DRILL_BUSY) return send(409, { error: '正在做恢复演练，等它结束再删（演练正在读备份包）' });
      try { fs.unlinkSync(abs); } catch (e) { return send(500, { error: '删除失败：' + e.message }); }
      let sideWarn = '';
      try { fs.unlinkSync(abs + '.json'); } catch (e) { if (e.code !== 'ENOENT') sideWarn = '清单文件没删掉：' + e.message; }
      try {
        if (Array.isArray(DRILL_LAST.verified)) DRILL_LAST.verified = DRILL_LAST.verified.filter(x => x !== f);
        if (Array.isArray(DRILL_LAST.failed)) DRILL_LAST.failed = DRILL_LAST.failed.filter(x => x !== f);
        if (typeof saveDrill === 'function') saveDrill();
      } catch (e) {}
      memoClear('zip');
      audit('panel', '删除整包备份 ' + f + (sideWarn ? '（' + sideWarn.slice(0, 100) + '）' : ''));
      return send(200, { ok: true, file: f, note: '已删除备份 ' + f + (sideWarn ? '（' + sideWarn + '）' : '') });
    }
    if (u.pathname === '/api/backups/trim' && req.method === 'POST') {
      const b = await readBody(req);
      const plan = zipTrimPlan();
      if (b.confirm !== true) return send(200, { dryRun: true, keep: plan.keep, total: plan.total, locked: plan.locked,
        unlocked: plan.unlocked, willRemove: plan.files.length, files: plan.files,
        note: plan.files.length
          ? '会删掉 ' + plan.files.length + ' 份最旧的未锁定 tar.gz（保留最新 ' + plan.keep + ' 份；锁定 ' + plan.locked + ' 份不占名额、永远不删）'
          : '没有超出保留策略的未锁定旧备份（当前保留 ' + plan.keep + ' 份，锁定 ' + plan.locked + ' 份）' });
      if (ZIP_BUSY) return send(409, { error: '正在打包整包备份，等这一轮结束再清理' });
      if (DRILL_BUSY) return send(409, { error: '正在做恢复演练，等它结束再清理（演练正在读备份包）' });
      if (!plan.files.length) return send(200, { ok: true, removed: 0, files: [], failed: 0, remaining: [],
        keep: plan.keep, locked: plan.locked, unlocked: plan.unlocked,
        note: '没有超出保留策略的未锁定旧备份，这次一个都没删' });
      const removed = trimOldZips();
      memoClear('zip');
      const left = plan.files.filter(f => { try { return fs.existsSync(path.join(BACKUP_DIR, f)); } catch (e) { return false; } });
      try { audit(left.length ? 'warn' : 'panel', '清理超限未锁定备份：计划 ' + plan.files.length + '，删除 ' + removed + '，剩余 ' + left.length + '（保留策略 ' + plan.keep + ' 份）'); } catch (e) {}
      return send(200, { ok: true, removed, files: plan.files.filter(f => !left.includes(f)), failed: left.length, remaining: left,
        keep: plan.keep, locked: plan.locked, unlocked: plan.unlocked,
        note: left.length
          ? '已删掉 ' + removed + ' 份，还有 ' + left.length + ' 份没删掉（可能被占用，稍后重试）'
          : '已清理 ' + removed + ' 份超出保留策略的未锁定旧备份（保留最新 ' + plan.keep + ' 份）' });
    }
    // 把文件拉到自己电脑上（异地存一份才真防误删；日志/崩溃报告则是为了出门也能看）。
    // 三个目录各自一套文件名白名单，绝不允许越出所在目录。
    if (u.pathname === '/api/download') {
      const f = String(u.searchParams.get('file') || '');
      const kind = String(u.searchParams.get('kind') || 'backup');
      let DIR = BACKUP_DIR, OK = /^[\w.\- ]{1,120}\.(tar\.gz|tgz|zip|json|log|txt)$/;
      if (kind === 'log') { DIR = path.join(SERVER_DIR, 'logs'); OK = /^(latest\.log|\d{4}-\d{2}-\d{2}-\d{1,3}\.log(\.gz)?)$/; }
      else if (kind === 'crash') { DIR = path.join(SERVER_DIR, 'crash-reports'); OK = /^crash-[\w.:\- ]{1,80}\.txt$/; }
      else if (kind !== 'backup') return send(400, { error: 'kind 只认 backup / log / crash' });
      if (!OK.test(f) || f.includes('..') || f.includes('/') || f.includes('\\'))
        return send(400, { error: '文件名不在允许清单里（' + kind + '）' });
      const abs = path.resolve(DIR, f);
      if (path.dirname(abs) !== path.resolve(DIR)) return send(400, { error: '路径不合法' });
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return send(404, { error: '没有这个文件' });
      // 目录里如果被人放了一个指向别处的符号链接， realpath 会露馅，这里按真实路径再卡一次
      let real = '';
      try { real = fs.realpathSync(abs); } catch (e) { return send(400, { error: '读不到真实路径' }); }
      let realDir = '';
      try { realDir = fs.realpathSync(DIR); } catch (e) { realDir = path.resolve(DIR); }
      if (path.dirname(real) !== realDir) return send(400, { error: '不在允许的目录内' });
      const st = fs.statSync(abs);
      audit('panel', '[download] ' + f + ' (' + Math.round(st.size / 1048576) + ' MB)');
      res.writeHead(200, Object.assign({
        'Content-Type': 'application/octet-stream', 'Content-Length': st.size,
        'Content-Disposition': 'attachment; filename="' + f.replace(/"/g, '') + '"',
        'Cache-Control': 'no-store'
      }, SEC_HEADERS));
      if (st.size === 0) { res.end(); return; }
      // 活跃日志还在追加：只发 stat 时声明的那段字节，避免多出的内容越过 Content-Length 把连接写错位
      const rs = fs.createReadStream(abs, { start: 0, end: st.size - 1 });
      // 流读错（文件被删/被锁）不处理的话会抛到全局兜底，响应永远悬着
      rs.on('error', () => { try { res.destroy(); } catch (e) {} });
      rs.pipe(res);
      return;
    }
    if (u.pathname === '/api/backup' && req.method === 'POST') {
      const b = await readBody(req);
      memoClear();
      if (b.kind === 'fastback') {
        const out = await rcon.cmd('backup local');
        audit('panel', '备份 fastback（backup local）');
        if (/unknown|not found|failed|error|incorrect/i.test(String(out))) return send(409, { error: 'FastBack 没接受 backup local：' + String(out).slice(0, 160), out });
        return send(200, { out });
      }
      if (b.kind === 'prune') {
        if (b.confirm !== true) return send(200, { dryRun: true,
          note: '会只保留每个世界最新 6 份 FastBack 快照，删掉的 git ref 回不来（tar.gz 备份不受影响）；确认后再带 confirm:true 发一次。' });
        const out = await gitPrune(6);
        audit('panel', '备份 prune（清 FastBack 旧快照 + gc）');
        // gitPrune 用返回文案表示失败（找不到 git / 没仓库 / update-ref 失败），不能一律回 200 已触发。
        const bad = /找不到 git|做不了|失败/.test(String(out));
        const warn = /问题：|没跑成/.test(String(out)) ? String(out) : '';
        return send(bad ? 409 : 200, bad ? { error: String(out).slice(0, 300), out } : { out, warn });
      }
      if (b.kind === 'zip') {
        // 两处都要查：第一次点下后到 backupZipNow 真正置位之间还有 3 秒 save-all 窗口，
        // 只查开头会让两个标签页都回"已开始"，第二个在后台静默失败。
        if (ZIP_BUSY) return send(409, { error: '已经有一轮整包备份在跑，等它结束再点（同时打两个包会把同一个 tar 写坏）' });
        // 以前这里直接拒绝"服务器没在跑"—— 停着的服反而不能打包是反的：关服后备份才是最干净的时刻。
        // 只有在跑的时候才需要先 save-all 落盘。
        let zipWarn = '';
        if (javaProc()) {
          try { await rcon.cmd('save-all'); await new Promise(r => setTimeout(r, 3000)); }
          catch (e) {
            zipWarn = 'save-all 没成功（' + (e.message || e) + '）：这份包里的世界可能少最后几分钟的自动保存内容。';
            audit('warn', '备份 zip 前的 save-all 失败：' + (e.message || e));
          }
        }
        if (ZIP_BUSY) return send(409, { error: '已经有一轮整包备份在跑，这次没有开始（刚才的 save-all 不算，没有写任何备份文件）' });
        // 打包是后台跑的，审计要在"确认要打包了"之后再写，别给"备份 undefined"留痕；
        // 结果落到 zipResult，下一次「备份」页轮询时带出来
        const keepN = backupKeepN();
        audit('panel', '备份 zip（tar.gz 打包，未锁定保留最新 ' + keepN + ' 份）' + (zipWarn ? ' · ' + zipWarn.slice(0, 120) : ''));
        backupZipNow().then(s => { zipResult = (zipWarn ? '注意：' + zipWarn + ' ' : '') + s; memoClear(); })
          .catch(e => { zipResult = 'BACKUP_FAILED ' + (e && e.message || String(e)); memoClear(); });
        return send(200, { out: '已开始打包（约 10-40 秒），完成后出现在下面列表，未锁定的只保留最新 ' + keepN + ' 份', warn: zipWarn });
      }
      return send(400, { error: '未知类型' });
    }

    // ---------- 进程 ----------
    if (u.pathname === '/api/server' && req.method === 'POST') {
      const b = await readBody(req);
      // 审计要等动作确认合法之后再写：以前先记后判，畸形请求也会留下一行"进程操作 undefined"，
      // 而这份台账是用来回答"到底谁动过服务器"的，不该记没发生过的事。
      const note = what => audit('panel', '进程操作 ' + b.action + '：' + what);
      if (b.action === 'stop') {
        // 不先看 javaProc：Linux 上它依赖 metrics 缓存，面板刚启动时可能还没采到，
        // 那会把"正在跑的服"误报成"没在跑"。先真发 stop，失败再判断进程在不在。
        try {
          await rcon.cmd('stop');
        } catch (e) {
          if (!javaProc()) return send(200, { msg: '服务端没在跑（RCON 连不上，进程也不在），不用停。' });
          return send(409, { error: 'RCON 没连上，stop 没有发出去：' + (e.message || e) });
        }
        note('已发送 stop'); return send(200, { msg: '已发送 stop，会先存盘再关。守护进程会识别为正常关服、不会重启。' });
      }
      if (b.action === 'save') { const out = await rcon.cmd('save-all'); note('save-all'); return send(200, { msg: out }); }
      if (b.action === 'start') {
        if (javaProc()) return send(200, { msg: '已经有 java 在跑了' });
        const r = await startServer('手动');   // 里面已经写过审计，这里别再 note 一遍
        if (!r.ok) return send(200, { error: r.why });
        return send(200, { msg: '已启动（走 ' + r.via + '），加载完大概要一两分钟' });
      }
      if (b.action === 'restart') {
        const rr = await restartServer('手动');
        if (!rr.ok) return send(409, { error: rr.why || '重启没有开始' });
        if (rr.done) rr.done.then(f => {
          if (f.ok) return;
          audit('err', '[重启] 手动重启失败：' + (f.why || ''));
          notify({ title: '服务器重启失败', body: String(f.why || '') }).catch(() => {});
        }).catch(() => {});
        note('重启服务器：' + rr.note);
        return send(200, { msg: '正在重启，约 3 分钟后恢复（' + rr.note + '）' });
      }
      return send(400, { error: '未知动作' });
    }

    // ---------- 定时任务 ----------
    if (u.pathname === '/api/jobs/export') {
      if (req.method !== 'GET') return send(405, { error: 'GET only' });
      const jobs = JOBS.map(j => ({
        name: j.name, kind: j.kind, at: j.at || '', weekday: j.weekday || 0, everyMin: j.everyMin || 0,
        runAt: j.kind === 'once' ? (+j.runAt || 0) : 0,
        cmds: Array.isArray(j.cmds) ? j.cmds.slice() : [], act: j.act || 'none', enabled: j.enabled !== false
      }));
      return send(200, { format: 'mcpanel-jobs', version: 1, exportedAt: Date.now(), jobs });
    }
    if (u.pathname === '/api/jobs/import') {
      if (req.method !== 'POST') return send(405, { error: 'POST only' });
      const b = await readBody(req);
      const list = b.jobs;
      if (!Array.isArray(list) || !list.length) return send(400, { error: '要带 jobs（任务数组），不能为空' });
      if (list.length > 100) return send(400, { error: '一次最多导入 100 个任务' });
      const p = previewJobImport(list);
      if (b.confirm !== true) return send(200, {
        dryRun: true, total: list.length, existing: JOBS.length,
        valid: p.valid.map(v => ({ index: v.index, name: v.job.name, kind: v.job.kind, enabled: v.job.enabled !== false })),
        skipped: p.skipped,
        note: p.valid.length ? '预检通过，确认后才会写入任务表。' : '没有可导入的任务。'
      });
      if (!p.valid.length) return send(200, { ok: true, imported: 0, skipped: p.skipped, jobs: JOBS, note: '没有可导入的任务，任务表未改动。' });
      if (JOBS.length + p.valid.length > 300) return send(400, { error: '导入后任务总数会超过 300 条上限，请先清理旧任务' });
      for (const v of p.valid) {
        v.job.id = 'j' + (jobSeq++);
        JOBS.push(v.job);
      }
      if (!saveJobs()) { reloadJobsFromDisk(); return send(500, { error: '导入的任务没能写进 jobs.json（文件读坏了或面板目录不可写），任务表已恢复成盘上的旧内容。' }); }
      audit('panel', '导入定时任务 ' + p.valid.length + ' 条：' + p.valid.map(v => v.job.name).slice(0, 8).join('、') + (p.valid.length > 8 ? ' 等' : '') + (p.skipped.length ? '；跳过 ' + p.skipped.length + ' 条' : ''));
      return send(200, {
        ok: true, imported: p.valid.length, skipped: p.skipped, jobs: JOBS,
        note: '已导入 ' + p.valid.length + ' 条任务' + (p.skipped.length ? '，跳过 ' + p.skipped.length + ' 条' : '') + '。'
      });
    }
    if (u.pathname === '/api/jobs') {
      if (req.method === 'GET') {
        return send(200, {
          jobs: JOBS.map(j => Object.assign({}, j)),
          note: '任务表存在 panel/jobs.json，重启面板不丢。面板关闭期间错过的点一律顺延、绝不补跑。'
        });
      }
      if (req.method !== 'POST') return send(405, { error: 'POST only' });
      const b = await readBody(req);
      // 改任务是要能复盘的操作：把发起方一起记下来。面板只有一个本机令牌，分不出"哪个人"，
      // 但 UA 至少能分清是浏览器点的还是脚本/curl 发的（今天排查"谁删了备份任务"就缺这一条）。
      const UA = String(req.headers['user-agent'] || '');
      const srcTag = !UA ? '无 UA（脚本或命令行）' : (/Edg|Chrome|Firefox|Safari/.test(UA) ? '浏览器' : UA.slice(0, 24));
      const act = String(b.action || '');
      if (!act) return send(400, { error: '要带 action（save / delete / toggle / run / restart-in / forget-once）。'
        + '不带 action 我不替你新建任务 —— 以前默认按 save 处理，结果任何一个字段名打错的请求都会在服务器里留下一个真的定时任务。' });
      // 白名单：路由尾部原本没有 act==='save' 守卫，任何拼错的 action 都会掉进"新建/保存任务"里
      if (['save', 'delete', 'toggle', 'run', 'restart-in', 'forget-once'].indexOf(act) < 0)
        return send(400, { error: '不认识的 action：' + act.slice(0, 24) + '（能用的是 save / delete / toggle / run / restart-in / forget-once）。我拒绝替你保存一个来路不明的任务。' });
      if (act === 'save') {
        // 服务端也要拦住"空任务"：不能只靠界面那两道判断，脚本/curl 绕过界面就会留下没人看得见却每天照点的任务
        const nm = String((b.job && b.job.name) || '').trim();
        if (!nm) return send(400, { error: '任务要起名（name 是空的）—— 不然日志和表格里没人知道这条是谁' });
        const cm = (b.job && b.job.cmds) || [];
        if (!cm.length && (!b.job || !b.job.act || b.job.act === 'none'))
          return send(400, { error: '这条任务既没有指令也没有额外动作，跑了等于什么都没做 —— 至少给一条指令或选一个动作' });
      }
      if (act === 'delete') {
        const i = JOBS.findIndex(j => j.id === b.id);
        if (i < 0) return send(404, { error: '找不到这个任务' });
        const [gone] = JOBS.splice(i, 1);
        if (!saveJobs()) { reloadJobsFromDisk(); return send(500, { error: '任务没能从 jobs.json 里删掉（文件读坏了或面板目录不可写），已恢复成盘上的旧任务表。' }); }
        audit('panel', '删除定时任务 ' + gone.name + '（' + (gone.kind === 'daily' ? '每天 ' + gone.at
          : gone.kind === 'weekly' ? '每周' + '一二三四五六日'[(+gone.weekday || 1) - 1] + ' ' + gone.at
          : gone.kind === 'once' ? '一次性 ' + new Date(gone.runAt || gone.nextRun || 0).toLocaleString('zh-CN', { hour12: false })
          : gone.kind) + '，指令 ' + gone.cmds.length + ' 条'
          + (gone.act !== 'none' ? ' + ' + gone.act : '') + '）· 来自 ' + srcTag);
        return send(200, { ok: true, jobs: JOBS });
      }
      if (act === 'toggle' || act === 'run') {
        const j = JOBS.find(x => x.id === b.id);
        if (!j) return send(404, { error: '找不到这个任务' });
        if (act === 'toggle') {
          // 一次性任务跑完会把 nextRun 归零；这时再点"启用"，旧代码会用 now 兜底 → 下一个 tick 立刻再跑，
          // 重启类任务就等于莫名其妙再重启一次。已结束的 once 只允许用"立刻跑"或改时间。
          if (!j.enabled && j.kind === 'once' && !(j.nextRun > Date.now())) {
            return send(400, { error: '这个一次性任务已经执行完或已过期，启用后会立刻再跑。要再执行一次请点「立刻跑」，要改时间请点「改」。' });
          }
          j.enabled = !j.enabled;
          if (j.enabled) { j.lastError = ''; j.nextRun = computeNext(j, Date.now()); }
          audit('panel', (j.enabled ? '启用' : '停用') + '定时任务 ' + j.name + ' · 来自 ' + srcTag);
          if (!saveJobs()) { reloadJobsFromDisk(); return send(500, { error: '任务的启用状态没能落盘（jobs.json 读不出来或写失败），已恢复成盘上的旧状态，别当成已经改好了。' }); }
          return send(200, { ok: true, jobs: JOBS });
        }
        if (jobsBusy) return send(409, { error: '定时任务正在执行，等这一轮结束再点（避免同一任务被调度器和按钮同时跑两次）' });
        audit('panel', '立刻执行定时任务 ' + j.name);
        jobsBusy = true;
        try { await runJob(j); } finally { jobsBusy = false; }
        if (!saveJobs()) return send(200, { ok: true, ran: j, jobs: JOBS, warn: '任务跑了，但执行记录没能落盘（jobs.json 读不出来或写失败）' });
        return send(200, { ok: true, jobs: JOBS, ran: j });
      }
      if (act === 'restart-in') {
        // 重启倒计时：提前 10/5/1 分钟各广播一次，最后一条真的重启。
        // 用一次性任务实现，所以面板崩了也不会留下"半个倒计时"在跑。
        const min = Math.round(+b.min);
        if (!(min >= 1 && min <= 720)) return send(400, { error: '分钟数要在 1 到 720 之间' });
        const now = Date.now(), made = [];
        const add = (offMin, cmds, a, name) => {
          const at = now + Math.max(0, min - offMin) * 60000;
          const j = { id: 'j' + (jobSeq++), name, kind: 'once', at: '', everyMin: 0, runAt: at,
            cmds: cleanCmds(cmds), act: a, enabled: true, created: now, lastRun: 0, lastError: '', missed: 0, nextRun: at };
          JOBS.push(j); made.push(j);
        };
        if (min > 10) add(10, ['say 服务器将在 10 分钟后重启，请先回到基地/存好手上的东西'], 'none', '重启倒计时 10 分钟');
        if (min > 5) add(5, ['say 服务器将在 5 分钟后重启'], 'none', '重启倒计时 5 分钟');
        add(1, ['say 服务器将在 1 分钟后重启！'], 'none', '重启倒计时 1 分钟');
        add(0, ['say 服务器现在重启，马上回来', 'save-all'], 'restart', min + ' 分钟后重启服务器');
        if (!saveJobs()) { reloadJobsFromDisk(); return send(500, { error: '重启倒计时没能写进 jobs.json（文件读坏了或面板目录不可写），这次一个任务都没建。' }); }
        audit('panel', '安排重启倒计时：' + min + ' 分钟后（共 ' + made.length + ' 个一次性任务）');
        return send(200, { ok: true, jobs: JOBS, at: new Date(now + min * 60000).toLocaleString('zh-CN', { hour12: false }) });
      }
      if (act === 'forget-once') {
        // 过期的一次性任务默认可以扫掉，但"自动解封"这一类不行：任务停用而人还封着时把它删掉，
        // 封禁页就再也看不见这条 —— 用户以为到点会自己解，其实既没解也没了痕迹。留着它，直到人真的被解开。
        const bpF = path.join(SERVER_DIR, 'banned-players.json');
        const bp = json(bpF, []);
        // 名单读不出来时不能把"查不到"当成"没被封"：那会删掉自动解封任务，人却永远封着。
        if (jsonIsBad(bpF)) return send(409, { error: 'banned-players.json 读不出来，判断不了自动解封任务该不该保留。先修文件（或在服务端重新执行一次 banlist）再清理。' });
        const isBanned = nm => bp.some(x => String(x.name).toLowerCase() === String(nm).toLowerCase());
        const kept = [];
        JOBS = JOBS.filter(j => {
          if (!(j.kind === 'once' && !j.enabled)) return true;
          const tg = String(j.tag || '');
          if (/^tempban:/.test(tg) && isBanned(tg.slice(8))) { kept.push(j.name + '（' + tg.slice(8) + ' 还在封着）'); return true; }
          return false;
        });
        if (!saveJobs()) { reloadJobsFromDisk(); return send(500, { error: '过期任务的清理没能写进 jobs.json（文件读坏了或面板目录不可写），任务表已恢复成盘上的旧内容。' }); }
        if (kept.length) audit('panel', '清理过期一次性任务：保留 ' + kept.length + ' 条自动解封（人还在封禁名单里）：' + kept.join('、'));
        return send(200, { ok: true, jobs: JOBS, kept });
      }
      // 新建 / 覆盖修改
      let j;
      const ex = JOBS.find(x => x.id === b.id);
      const src = Object.assign({ kind: 'daily', at: '04:30', cmds: [], act: 'none', enabled: true }, ex || {}, b.job || {});
      if (ex) {
        const keepId = ex.id, created = ex.created;
        j = newJob(src); j.id = keepId; j.created = created;
        if (ex.lastRun) { j.lastRun = ex.lastRun; j.lastError = ex.lastError; }
        Object.assign(ex, j);
        j = ex;
        audit('panel', '修改定时任务 ' + j.name);
      } else {
        j = newJob(src); JOBS.push(j);
        audit('panel', '新建定时任务 ' + j.name + '（' + (j.kind === 'daily' ? '每天 ' + j.at
          : j.kind === 'weekly' ? '每周' + '一二三四五六日'[j.weekday - 1] + ' ' + j.at
          : j.kind === 'interval' ? '每 ' + j.everyMin + ' 分钟'
          : '一次性 ' + new Date(j.runAt).toLocaleString('zh-CN', { hour12: false })) + '，' + j.cmds.length + ' 条指令' + (j.act !== 'none' ? ' + ' + j.act : '') + '）· 来自 ' + srcTag);
      }
      if (!saveJobs()) { reloadJobsFromDisk(); return send(500, { error: '任务没能写进 jobs.json（文件读坏了或面板目录不可写），这次保存没有生效，任务表已恢复成盘上的旧内容。' }); }
      return send(200, { ok: true, jobs: JOBS, job: j });
    }

    send(404, { error: 'not found' });
  } catch (e) {
    // 完整错误（含堆栈/路径）只进审计日志，绝不回给浏览器；客户端拿到的是脱敏后的文案
    try { audit('err', '请求处理异常：' + String((e && (e.stack || e.message)) || e).replace(/\r?\n/g, ' | ').slice(0, 500)); } catch (e2) {}
    // send 自己也可能抛（响应已经发出去了），这里再套一层，绝不让异常逃出去弄死进程
    try {
      // RCON 不可用是运行状态问题，不是"面板内部错误"：回 409 让页面按普通失败提示，
      // 也避免把一句清楚的"服务端没开 RCON"埋进 500 的通用兜底里。
      if (e && e.rconDown) return send(409, { error: safeErr(e), rconDown: true });
      // 请求体超限：先把 413 发出去再关连接。以前 readBody 里先 req.destroy()，客户端拿到的是
      // ECONNRESET 而不是 413，看起来像面板崩了。Connection: close 防止剩余请求体被当下一请求解析。
      if (e.tooLarge) {
        res.once('finish', () => { try { req.destroy(); } catch (e2) {} });
        return send(413, { error: safeErr(e) }, 'application/json', { 'Connection': 'close' });
      }
      if (e.badRequest) return send(400, { error: safeErr(e) });
      send(500, { error: safeErr(e) });
    } catch (e2) { try { res.destroy(); } catch (e3) {} }
  }
});

// 兜底：任何一个处理里的漏网异常都只记一条审计，面板继续服务。
// 实测 GET /tex/% 这种畸形地址以前能直接让整个面板进程退出。
process.on('uncaughtException', e => {
  const s = String((e && (e.stack || e.message)) || e).slice(0, 500);
  try { audit('crash', '未捕获异常（面板继续运行）：' + s.replace(/\r?\n/g, ' | ')); } catch (x) {}
  console.log('[面板] 未捕获异常，已忽略：' + s.split('\n')[0]);
});
process.on('unhandledRejection', e => {
  const s = String((e && (e.stack || e.message)) || e).slice(0, 500);
  try { audit('crash', '未处理的 Promise 拒绝：' + s.replace(/\r?\n/g, ' | ')); } catch (x) {}
  console.log('[面板] 未处理拒绝，已忽略：' + s.split('\n')[0]);
});
server.on('clientError', (err, socket) => { try { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) {} });

// 环境变量给密码 = 无人值守部署（容器 / 安装包）：启动时直接落盘，不再要求走网页设置
const ENV_PW = (process.env.MC_PANEL_PASSWORD_FILE && fs.existsSync(process.env.MC_PANEL_PASSWORD_FILE))
  ? String(fs.readFileSync(process.env.MC_PANEL_PASSWORD_FILE, 'utf8')).trim() : (process.env.MC_PANEL_PASSWORD || '');
if (ENV_PW && !authInfo()) {
  const bad = pwProblem(ENV_PW);
  if (bad) console.log('[面板] 管理员密码不合规矩（' + bad + '），已忽略，改用网页首次设置');
  else { try { writeAuth(ENV_PW, 'env'); console.log('[面板] 已按环境变量创建管理员密码（' + (process.env.MC_PANEL_PASSWORD_FILE ? '来自 MC_PANEL_PASSWORD_FILE' : '来自 MC_PANEL_PASSWORD') + '）'); } catch (e) { console.log('[面板] 存管理员密码失败：' + e.message); } }
}
// 忘记密码的唯一恢复通道：要有这台机器的 shell 才能跑。网页侧故意不做"忘记密码"链接 ——
// 那等于给能连上端口的人开一个免鉴权重置口（首次设置已经限定回环，这里不能反而绕过去）。
if (process.argv.includes('--reset-password')) {
  if (!ENV_PW) {
    console.log('[面板] --reset-password 需要同时给出新密码：');
    console.log('[面板]   Windows:  set MC_PANEL_PASSWORD=新密码 && node server-panel.js --reset-password');
    console.log('[面板]   Linux/mac: MC_PANEL_PASSWORD=新密码 node server-panel.js --reset-password');
    console.log('[面板]   不想让密码进历史记录就用文件：MC_PANEL_PASSWORD_FILE=/路径/密码.txt');
    process.exit(2);
  }
  const bad = pwProblem(ENV_PW);
  if (bad) { console.log('[面板] 新密码不合规矩：' + bad); process.exit(2); }
  try { writeAuth(ENV_PW, 'reset'); } catch (e) { console.log('[面板] 写入失败：' + e.message); process.exit(1); }
  const n = SESSIONS.size; SESSIONS.clear(); loginFail.clear();
  audit('panel', '管理员密码通过 --reset-password 重置（作废 ' + n + ' 个登录会话）');
  console.log('[面板] 管理员密码已重置' + (n ? '，原有 ' + n + ' 个登录会话全部作废' : '') + '。现在可以用新密码登录了。');
  process.exit(0);
}
// --port abc / 70000：server.listen 会同步抛 ERR_SOCKET_BAD_PORT，而同步 throw 走不到
// 下面的 error 处理器，进程会带着 uncaughtException 兜底继续活着、却一个端口都没监听。
if (!Number.isInteger(PANEL_PORT) || PANEL_PORT < 1 || PANEL_PORT > 65535) {
  console.log('[面板] 端口不合法：' + String(PANEL_PORT) + '（要 1–65535 的整数）。改 --port / MC_PANEL_PORT / panel.config.json 的 port。');
  process.exit(1);
}
const AUTO_PORT = process.argv.includes('--auto-port') || process.env.MC_PANEL_AUTO_PORT === '1';
let autoPortTried = 0;
server.listen(PANEL_PORT, CFG.host, () => {
  const shown = (CFG.host === '0.0.0.0' || CFG.host === '::') ? '本机IP' : CFG.host;
  console.log(CFG.title + ' v' + VERSION + '  http://' + shown + ':' + PANEL_PORT);
  console.log('[面板] 服务端目录：' + (SERVER_DIR || '★没找到（含 level.dat / server.properties 的目录），请在 panel.config.json 里写 serverDir 或用 --server 指定'));
  console.log('[面板] 服务端类型：' + KIND.label + (KIND.mods ? '（mods 里 ' + KIND.mods + ' 个 jar）' : '') + ' · 备份目录：' + BACKUP_DIR);
  if (setupNeeded()) console.log('[面板] 首次运行：打开上面的地址设置管理员密码（面板在设好之前不提供任何数据）');
  else console.log('[面板] 已设置管理员密码：网页走登录会话；脚本可用 MC_PANEL_TOKEN 固定 API 令牌');
  if (CFG.host === '0.0.0.0' || CFG.host === '::')
    console.log('[面板] ★正在监听所有网卡。请确认前面有反向代理/防火墙，并把 panel.config.json 的 extraHosts 填成你实际访问的域名，否则跨站与 DNS 重绑定防护会失效');
  // 开机把历史快照里遗留的密钥明文清掉（旧版本没脱敏就落盘了）。幂等，只在真发现明文时动文件。
  scrubHistorySecrets();
  // 开机把敏感文件权限收紧：Windows 上 chmod 去不掉从父目录继承的“所有人可读”ACE，
  // 会让 panel.token（管理员令牌）/ server.properties（含 rcon 密码）/ panel.auth.json（密码哈希）/ panel.config.json 落到任意本地用户可读。
  // lockFile 在 Windows 走 icacls 关继承只留 owner+管理员+SYSTEM，posix 收到 0600。幂等。
  // 异步收紧权限：这些文件创建后可能已经在盘上，放在后台队列跑，不阻塞事件循环和首屏响应。
  lockFilesAsync([TOKEN_F, PROPS, AUTH_F, CONFIG_F]);
  // 开机自己打一遍：只读冒烟（3.30 起，见 bootSmoke 上方注释）+ 数据包状态 + jar 指纹。
  // 失败就挂到「安全」页和顶部告警条上，不让回归静悄悄过去。
  // MC_PANEL_NO_SELFTEST=1 只给测试/探针实例用：临时实例（跑完就删）不需要它；
  // MC_PANEL_SELFTEST_BOOT=1 是给"明知自己在练假服"的 CI 用的逃生门，它跑的是完整套（会写台账、会发指令）。
  if (process.env.MC_PANEL_NO_SELFTEST) { /* 探针实例：什么都不跑 */ }
  else if (process.env.MC_PANEL_SELFTEST_BOOT === '1') setTimeout(() => { runSelftest().catch(() => {}); }, 5000);
  else setTimeout(() => { bootSmoke().catch(() => {}); }, 5000);
  setTimeout(() => { refreshDatapacks().catch(() => {}); try { cachedIntegrity(); } catch (e) {} }, 6000);
  // 自动开浏览器是给双击 bat 的人用的，而且**只在首次运行那一次**（三态在 loadCfg 里）：
  // 配好之后每次重启都抢一个标签页，用户正在别的网页干活时就会凭空冒出面板页（真实抱怨）。
  const wantOpen = CFG.openBrowser === 'always' || (CFG.openBrowser === 'auto' && setupNeeded());
  if (wantOpen) {
    const url = 'http://' + (CFG.host === '0.0.0.0' ? '127.0.0.1' : CFG.host) + ':' + PANEL_PORT;
    const c = process.platform === 'win32' ? { cmd: 'cmd.exe', args: ['/d', '/c', 'start', '""', url] }
      : process.platform === 'darwin' ? { cmd: 'open', args: [url] } : { cmd: 'xdg-open', args: [url] };
    // 必须挂 error 监听：没有图形界面的服务器上都可能没有 xdg-open，ENOENT 是异步事件，
    // try/catch 包不住 —— 结果就是"面板在没桌面的机器上一启动就自己死了"。
    try {
      const b = cp.spawn(c.cmd, c.args, { detached: true, stdio: 'ignore', windowsHide: true });
      b.on('error', () => {}); b.unref();
    } catch (e) {}
  } else if (CFG.openBrowser === 'auto') {
    console.log('[面板] 本次没有自动开浏览器（已经配过一次了，不再抢你的标签页）。' +
      '要每次都开：panel.config.json 写 "openBrowser": true，或启动前设 MC_PANEL_OPEN_BROWSER=1');
  }
});
// 端口被占必须**当场退出**，不能留给 uncaughtException 兜底 —— 兜底处理器写着"面板继续运行"，
// 于是撞端口的第二个进程会活着卡在原地、一个请求也不接，而屏幕上什么线索都没有。
// （今天我自己重启面板时就制造了两个这种僵尸进程，audit.log 里那两条 EADDRINUSE 就是证据。）
server.on('error', e => {
  // 第一次安装最常见的死路之一：8899 被别的程序占着，面板直接退出，用户只看到一行红字。
  // 只对"还没设管理员密码"的首次安装自动改试 +1..+20；显式 --port / 环境变量不抢用户的决定，
  // 已配好的面板也不自动开第二份（否则双击两次就会悄悄跑出两个端口）。
  if (e && e.code === 'EADDRINUSE' && AUTO_PORT && autoPortTried < 20 && !argv('port') && !process.env.MC_PANEL_PORT && setupNeeded()) {
    autoPortTried++;
    const old = PANEL_PORT;
    PANEL_PORT = old + 1;
    CFG.port = PANEL_PORT;
    const ao = makeAllowSets();
    ALLOW_HOST = ao.hosts; ALLOW_NAME = ao.names;
    console.log('[面板] 端口 ' + old + ' 被占用，首次安装自动改试 ' + PANEL_PORT + ' …');
    setTimeout(() => { try { server.listen(PANEL_PORT, CFG.host); } catch (x) { console.log('[面板] 改试端口失败：' + x.message); process.exit(1); } }, 120);
    return;
  }
  const why = e && e.code === 'EADDRINUSE'
    ? '端口 ' + PANEL_PORT + ' 已经被别的程序占着（很可能是另一个面板还在跑）。'
      + '先停掉它（panel/kill-panel.ps1），或者换个端口：node server-panel.js --port 8900'
    : '监听 ' + CFG.host + ':' + PANEL_PORT + ' 失败：' + ((e && e.message) || e);
  console.log('[面板] ★起不来：' + why);
  try { audit('err', '面板起不来（端口/监听失败），已退出：' + why); } catch (x) {}
  process.exit(1);
});
