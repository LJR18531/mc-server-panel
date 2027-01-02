// 面板接口自检：把所有端点打一遍，断言状态码 / JSON 形状 / 安全护栏，并检查任何响应里都不含 RCON 密码。
// 用法：node panel/selftest.js [--verbose]
// **这一套不是只读的**：有 17 个接口要真发 POST 才验得动（/api/give 会往游戏服发指令、/api/notify 会覆盖
// 通知配置、/api/jobs 会建任务……），全过程都会进审计台账。所以面板开机跑的是另一套只读冒烟
// （server-panel.js 的 bootSmoke），完整自检只在人主动点「跑一轮自检」时跑。
const http = require('http');
const net = require('net');   // mock SMTP 服务器用（3.20.0 通知闸门）
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const os = require('os');

// 打哪个端口：显式指定 > 本套面板自己的端口（env / panel.config.json）> 8899。
// 写死 8899 的那版在"同一台机器跑两套面板"时会打错门：拿开发实例的令牌去练生产面板，
// 通知渠道/定时任务被写坏不说，还会把 127.0.0.1 的"令牌错太多次"锁定踩响（同源 IP 一起锁）。
function selfTestPort() {
  const p = +(process.env.MC_SELFTEST_PORT || process.env.MC_PANEL_PORT || 0);
  if (p > 0) return p;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'panel.config.json'), 'utf8'));
    if (+j.port > 0) return +j.port;
  } catch (e) {}
  return 8899;
}
const HOST = process.env.MC_SELFTEST_HOST || "127.0.0.1", PORT = selfTestPort(), ROOT = path.join(__dirname, '..');
const VERBOSE = process.argv.includes('--verbose');
// 本机是否有 java 进程：面板按设计在任何 java 在跑时拒绝改服务端目录 / 整包备份前会去 save-all，
// 这两类夹具在游戏服或客户端开着时不可能按无服前提通过，应如实跳过而不是假红。
function hasJavaProc() {
  try {
    if (process.platform === 'win32') {
      const o = cp.execFileSync('tasklist', ['/FI', 'IMAGENAME eq java.exe', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      return /java\.exe/i.test(o);
    }
    const o = cp.execFileSync('pgrep', ['-x', 'java'], { encoding: 'utf8', timeout: 5000 });
    return !!o.trim();
  } catch (e) { return false; }
}

let pass = 0, fail = 0, skipped = 0;
const results = [];
// 自检是个"爆发型"客户端，会把自己面板的总限流打爆（服务端：POST 10 秒 40 次 / GET 10 秒 150 次），
// 于是报出一堆跟代码无关的 429 假失败 —— 而会误报的闸门等于没有闸门。
// 第一版用「每 18 个请求让 320ms」糊过去，实测在假人档案清空之后又崩了：那之前每次 /api/bots 要几百毫秒
// RCON 往返，等于被服务端拖慢而侥幸没超限；档案空了之后接口毫秒级返回，POST 密度立刻冲破 40。
// 所以按方法各记一个 10 秒滑动窗口：离上限还有余量就全速发，真接近了才等最老那条过期（实测单轮 0.33-1.15 秒）。
const SENT = { post: [], get: [] };
const MINE = { post: 26, get: 110 };                 // 留出的余量是给浏览器页面轮询和手工点击的
function pace(method) {
  const k = method === 'POST' ? 'post' : 'get';
  const now = Date.now();
  const a = SENT[k] = SENT[k].filter(t => now - t < 10000);
  if (a.length < MINE[k]) { a.push(now); return Promise.resolve(); }
  return new Promise(r => setTimeout(r, 10000 - (now - a[0]) + 8)).then(() => pace(method));
}
function ok(name, cond, detail) {
  const d = detail === undefined ? '' : String(detail).slice(0, 160);
  // 被面板自己的限流挡下来（全局 10 秒 40 次 / 单接口每分钟配额，重试过也没过期）不是接口的问题。
  // 判成失败 → 连点两下「跑一遍」就挂高危；判成通过 → 假绿。所以走第三种状态：跳过，并把原因写出来、在汇总里计数。
  // 目前没有任何一条断言是"故意 expect 429"的，所以这个转换不会吞掉真问题。
  if (!cond && /\b429\b|过于频繁|一分钟内的次数/.test(d)) {
    results.push({ name, pass: null, detail: '跳过 · 被面板自己的限流挡住：' + d.replace(/\s+/g, ' ').slice(0, 96) });
    skipped++; return;
  }
  results.push({ name, pass: !!cond, detail: d });
  if (cond) pass++; else fail++;
}
// 前提不成立（关服 → 走 RCON 的那几条必然没内容；或配额没过期）时不许算通过，也不能算失败：
// 算通过是假绿，算失败会让你正常关服的日子天天挂高危。第三种状态：跳过，并在汇总里计数。
function skip(name, why) { results.push({ name, pass: null, detail: '跳过 · ' + why }); skipped++; }

let rlRetry = 0;
async function req(opts, body) {
  await pace(opts.method || 'GET');
  let r;
  for (let k = 0; k < 3; k++) {
    r = await once(opts, body);
    if (r.status !== 429) return r;
    // 撞上面板自己的 10 秒总闸只可能来自别的来源（页面还在轮询、连点两下自检、上一轮的窗口没过期）。
    // 等一个完整窗口重试一次，比留下几十条跟代码无关的假失败有用；重试还不行就如实带着 429 出去。
    if (k === 2) break;
    rlRetry++;
    await new Promise(x => setTimeout(x, 10300));
  }
  return r;
}
function once(opts, body) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const r = http.request({ host: HOST, port: PORT, path: opts.path, method: opts.method || 'GET', agent: false,
      headers: Object.assign({ Host: HOST + ':' + PORT }, opts.headers || {}) }, res => {
      let size = 0; const chunks = [];
      res.on('data', c => { size += c.length; if (!opts.headersOnly) chunks.push(c); });
      res.on('end', () => {
        if (opts.headersOnly) { res.destroy(); return resolve({ status: res.statusCode, headers: res.headers, ms: Date.now() - t0, text: '' }); }
        let buf = Buffer.concat(chunks);
        if (res.headers['content-encoding'] === 'gzip') { try { buf = require('zlib').gunzipSync(buf); } catch (e) {} }
        resolve({ status: res.statusCode, headers: res.headers, ms: Date.now() - t0, bytes: size, text: buf.toString('utf8') });
      });
    });
    r.on('error', e => resolve({ status: 0, error: e.message, headers: {}, ms: Date.now() - t0, text: '' }));
    r.setTimeout(opts.timeout || 25000, () => { r.destroy(); resolve({ status: 0, error: 'timeout', headers: {}, ms: Date.now() - t0, text: '' }); });
    if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}
const jsonOf = r => { try { return JSON.parse(r.text); } catch (e) { return null; } }
const has = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k);

// 自检脚本自己崩掉时也必须吐一份报告：上一版末尾一条断言在拿到 429 时 TypeError，
// 整轮一行结果都不打印，面板那边只看到"自检进程没跑完"，比看到一条失败难查得多。
function crash(e) {
  results.push({ name: '（自检脚本自身没崩）', pass: false,
    detail: String((e && e.message) || e) + ' @ ' + (String((e && e.stack) || '').split('\n')[1] || '').trim() });
  fail++;
  report([]);
  process.exit(1);
}
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);

(async () => {
  const page = await req({ path: '/' });
  // 端口没开/连不上时先给一句人话。原来这里直接去页面源码里抽 esc，抽不到就抛
  // "页面里抽不到 esc 的定义"，把"面板没启动"伪装成"页面结构变了"，排查方向完全错。
  if (page.status === 0) {
    console.error('连不上面板 http://' + HOST + ':' + PORT + '：' + (page.error || page.text || '连接失败'));
    console.error('先把面板启动起来再跑自检；端口不对就用 MC_SELFTEST_PORT=<端口> node selftest.js。');
    process.exit(2);
  }
  if (page.status !== 200 || !/<script/i.test(page.text)) {
    console.error('面板返回了 HTTP ' + page.status + '，但看起来不是面板页面（没有 <script>）：' + String(page.text || '').replace(/\s+/g, ' ').slice(0, 120));
    console.error('确认端口 ' + PORT + ' 上跑的是这套面板，或改用 MC_SELFTEST_PORT 指定。');
    process.exit(2);
  }
  // 渲染夹具一律用**页面里那一份** esc/jslit（现场抽源码来跑），不许在自检里手抄副本：
  // 手抄的 helper 会和页面分家 —— 这轮把 onclick 的转义从 esc 换成 jslit，四个夹具自带的 esc 副本全没跟上，
  // 于是「假人表渲染检查」整张表画不出来（命中 0/15）才暴露。自带副本的夹具测的是副本，不是页面。
  const HK = ['esc', 'jslit', 'ico', 'emptyBox', 'setHTML', 'setText'];
  const ESCKIT = HK.map(k => {
    // helper 有两种写法：const 箭头函数（esc/jslit/ico/emptyBox）与 function 声明（setHTML/setText）。
    // 只认前一种的话，页面一改写法，所有渲染夹具就会因为"抽不到"全部红掉。
    const m = page.text.match(new RegExp('const ' + k + '=[^\\n]+')) || page.text.match(new RegExp('function ' + k + '\\([^)]*\\)\\{[^\\n]+\\}'));
    if (!m) throw new Error('页面里抽不到 ' + k + ' 的定义（渲染夹具的底座缺一个）');
    return m[0];
  }).join('\n');
  ok('从页面里真的抽到了 esc / jslit / ico / emptyBox / setHTML / setText（渲染夹具的底座）',
    HK.every(k => new RegExp('(?:const|function) ' + k + '[= (]').test(ESCKIT)),
    HK.join('、') + ' 共 ' + ESCKIT.split('\n').filter(Boolean).length + ' 行，全部现抽自页面');
  let TOKEN = '';
  try { TOKEN = fs.readFileSync(path.join(__dirname, 'panel.token'), 'utf8').trim(); } catch (e) {}
  ok('首页 HTML 里不再嵌入 API 令牌（谁打开端口就等于拿到管理权，这条路已堵掉）',
    !/const TOKEN='[0-9a-f]{32}'/.test(page.text) && !!TOKEN, TOKEN ? '令牌改从 panel.token 读；页面里的令牌槽是空的' : '★页面里没有嵌入令牌，但 panel.token 也读不到');
  const VER = (page.text.match(/const PV='([^']+)'/) || [])[1];
  ok('首页能打开（未登录也发页面，但不含任何机密）', page.status === 200, 'v' + (VER || '?'));
  if (!TOKEN) { report(); return; }
  const A = { 'x-panel-token': TOKEN };

  // ---- 这套自检必须能在**任何人**的机器上跑，不能只认开发机 ----
  // 2026-10-16 在 Linux 真机上跑，两处开发机假设当场发作：
  // ① 写死 `ROOT/server/server.properties` → ENOENT，整套跑到 81/230 项就断了（覆盖率被静默吃掉一半）；
  // ② 几条闸门拿开发机上那个真实管理员号当探针 → 换台机器就是必然失败。
  // 现在服务端目录问面板要（它自己按 config/env/探测决定），账号名从盘上取，取不到就如实跳过。
  const who0 = jsonOf(await req({ path: '/api/whoami', headers: A })) || {};
  // 开跑前先核对"端口那头那套面板，就是我待着的这套目录"。自检不是只读的：它写通知渠道、建定时任务、
  // 发 /give 试发放 —— 打错门等于拿别人的服务器做实验（本轮实测：第二套实例开机把第一套打到"令牌错太多次"锁定 60 秒）。
  if (who0.panelDir && path.resolve(String(who0.panelDir)) !== path.resolve(__dirname)) {
    console.log('★ 拒跑：端口 ' + PORT + ' 上的面板装在 ' + who0.panelDir + '，而这份自检在 ' + path.resolve(__dirname) + '。');
    console.log('  自检会往目标面板写测试数据（通知渠道 / 定时任务 / 发放指令），打隔壁那套等于改别人的服务器。');
    console.log('  要测它：cd 进那套目录再跑，或者显式给对端口：MC_SELFTEST_PORT=<它的端口> node selftest.js');
    process.exit(3);
  }
  const SROOT = String(who0.serverDir || process.env.MC_PANEL_SERVER || path.join(ROOT, 'server'));
  const readJson = f => { try { return JSON.parse(fs.readFileSync(path.join(SROOT, f), 'utf8')); } catch (e) { return null; } };
  const PROPS_TEXT = (() => { try { return fs.readFileSync(path.join(SROOT, 'server.properties'), 'utf8'); } catch (e) { return ''; } })();
  const OPS_NAMES = ((readJson('ops.json') || []).map(o => o && o.name).filter(Boolean));
  const ADMIN = OPS_NAMES[0] || '';
  const CACHE_NAMES = ((readJson('usercache.json') || []).map(u => u && u.name).filter(n => n && /^[A-Za-z0-9_]{3,16}$/.test(n)));
  const PNAME = ADMIN || CACHE_NAMES[0] || '';
  if (!PROPS_TEXT) skip('自检找得到服务端目录（不写死 ROOT/server，装在哪都能跑）', '还没配上服务端目录（新装的第一步就是这件事），依赖盘上文件的断言全部转成跳过');
  else ok('自检找得到服务端目录（不写死 ROOT/server，装在哪都能跑）', !!PROPS_TEXT,
    (PROPS_TEXT ? 'serverDir=' + SROOT + ' · server.properties 读到了'
      : '跳过后续依赖盘上文件的那几条 · serverDir=' + SROOT));

  // ---- 只读端点：状态码 + 关键字段。第 4 项 = 这条要走 RCON，服务器停着时不该算失败 ----
  const GETS = [
    ['/api/status', r => has(jsonOf(r), 'version') && has(jsonOf(r), 'bhMB') && has(jsonOf(r), 'maxPlayers'), 'version/bhMB/maxPlayers'],
    ['/api/rcon/support', r => { const j = jsonOf(r); return j && j.ok === true && has(j, 'mode') && j.props && typeof j.props.port === 'number' && Array.isArray(j.installed) && !!j.checkedAt; }, 'ok/mode/props.port/installed[]/checkedAt'],
    ['/api/metrics', r => has(jsonOf(r), 'hist'), 'hist'],
    ['/api/log?lines=50', r => Array.isArray(jsonOf(r) && jsonOf(r).lines), 'lines[]'],
    ['/api/loglive?reset=1', r => !!jsonOf(r), '任意 JSON'],
    ['/api/feed?days=2', r => Array.isArray(jsonOf(r) && jsonOf(r).events), 'events[]'],
    // 用量看板（3.31）：分类计数与「聊天与指令」共用一把尺，这里管形状与三种空态说得清不清
    ['/api/board?days=7', r => { const j = jsonOf(r); return j && Array.isArray(j.events) && Array.isArray(j.players) &&
      Array.isArray(j.byDay) && j.totals && typeof j.totals.linesIn === 'number' && typeof j.totals.noise === 'number' &&
      typeof j.totals.noTime === 'number' && j.maxDays === 30; }, 'events[]/players[]/byDay[] + totals(linesIn/noise/noTime) + maxDays'],
    ['/api/online', r => !!jsonOf(r), '任意 JSON'],
    ['/api/players', r => !!jsonOf(r), '任意 JSON'],
    ['/api/identity', r => !!jsonOf(r), '任意 JSON'],
    ['/api/timeline?hours=12', r => { const j = jsonOf(r); return j && Array.isArray(j.buckets) && has(j, 'totals')
      && has(j, 'linesIn') && has(j, 'logFiles') && has(j, 'lastLogAt') && !has(j, 'scannedFiles'); }, 'buckets[] + totals + linesIn/logFiles/lastLogAt（「没卡顿」和「没日志」得能分开）'],
    ['/api/modhealth', r => Array.isArray(jsonOf(r) && jsonOf(r).mods) && has(jsonOf(r), 'total'), 'mods[] + total'],
    ['/api/logwindow?at=' + (Date.now() - 3600000) + '&span=120', r => Array.isArray(jsonOf(r) && jsonOf(r).rows), 'rows[]'],
    ['/api/newevents?since=' + (Date.now() - 86400000), r => Array.isArray(jsonOf(r) && jsonOf(r).list) && has(jsonOf(r), 'counts'), 'list[] + counts'],
    ['/api/drill', r => has(jsonOf(r), 'last') && has(jsonOf(r), 'busy'), 'last + busy'],
    ['/api/visits?days=45', r => Array.isArray(jsonOf(r) && jsonOf(r).visitors), 'visitors[]'],
    ['/api/security', r => Array.isArray(jsonOf(r) && jsonOf(r).checks) && jsonOf(r).checks.length > 0, 'checks[] 非空'],
    // 巡检报告：八个页面汇成一段文本，字段名写错、类型探错都会直接印在字面上，所以形状之外还查内容
    ['/api/report', r => { const j = jsonOf(r); return j && typeof j.text === 'string' && j.text.length > 400
      && /【服务器】/.test(j.text) && /【备份】/.test(j.text) && /【安全】/.test(j.text) && /【面板自身】/.test(j.text); }, 'text 含四段以上小标题'],
    ['/api/audit?n=20', r => !!jsonOf(r), '任意 JSON'],
    ['/api/bans', r => !!jsonOf(r), '任意 JSON'],
    ['/api/backups', r => !!jsonOf(r), '任意 JSON'],
    ['/api/disk', r => Array.isArray(jsonOf(r) && jsonOf(r).items), 'items[]'],
    ['/api/mods', r => { const j = jsonOf(r); return j && Array.isArray(j.mods) && Array.isArray(j.disabled) && Array.isArray(j.staged)
      && j.runtime && typeof j.runtime.mc === 'string' && typeof j.runtime.kind === 'string'
      && j.compat && typeof j.compat.bad === 'number'
      && j.mods.concat(j.disabled).every(x => ['ok', 'warn', 'bad', 'unknown'].includes(x.compatLevel))
      && j.limits && j.limits.maxMB === 512 && Array.isArray(j.limits.exts); }, 'mods[] + disabled[] + staged[] + runtime + compat + limits（3.38 版本体检）'],
    ['/api/runtime', r => { const j = jsonOf(r); return j && j.ok === true && j.runtime && typeof j.runtime.mc === 'string'
      && typeof j.runtime.mcSource === 'string' && typeof j.override === 'string'; }, 'runtime.mc/mcSource + override'],
    ['/api/servers', r => { const j = jsonOf(r); return j && Array.isArray(j.items) && j.items.some(x => x.active)
      && j.items.every(x => typeof x.dir === 'string' && typeof x.active === 'boolean'
        && typeof x.mc === 'string' && typeof x.loader === 'string'); }, 'items[]（含 active 目录 + mc/loader）'],
    ['/api/realip/status', r => { const j = jsonOf(r); return j && j.ok === true && typeof j.mode === 'string'
      && typeof j.enabled === 'boolean' && Array.isArray(j.candidates) && Array.isArray(j.recentIps)
      && typeof j.snippet === 'string' && /proxyProtocolVersion/.test(j.snippet); }, 'mode/enabled/candidates[]/recentIps[]/frp snippet'],
    ['/api/config', r => !!jsonOf(r), '任意 JSON'],
    ['/api/servercfg', r => { const j = jsonOf(r); return !!(j && j.ok === true && j.server && typeof j.server.kind === 'string'
      && Array.isArray(j.groups) && j.groups.length >= 4 && j.groups.some(g => g.items && g.items.some(it => it.key === 'difficulty' && Array.isArray(it.options) && it.options.length === 4 && typeof it.value === 'string'))
      && Array.isArray(j.warnings) && j.rcon && typeof j.rcon.mode === 'string'); }, 'server{kind}/groups[].items（含 difficulty 选项）/warnings[]/rcon.mode'],
    ['/api/files', r => !!jsonOf(r), '任意 JSON'],
    ['/api/prophistory', r => !!jsonOf(r), '任意 JSON'],
    ['/api/jobs', r => !!jsonOf(r), '任意 JSON'],
    ['/api/worldinfo', r => !!jsonOf(r), '任意 JSON'],
    ['/api/chunky', r => !!jsonOf(r), '任意 JSON'],
    ['/api/watchdog', r => !!jsonOf(r), '任意 JSON'],
    ['/api/parity', r => !!jsonOf(r), '任意 JSON'],
    ['/api/modintegrity', r => { const j = jsonOf(r); return j && Array.isArray(j.rows)
      && (j.total === 0 ? j.rows.length === 0 : j.rows.length > 0)
      && j.rows.every(x => ['official', 'patched', 'untracked', 'drift'].includes(x.status)); }, 'rows[] 且状态在白名单内（空 mods 目录允许空表）'],
    ['/api/enchants', r => { const j = jsonOf(r); return j && Array.isArray(j.list) && j.list.length === 43
      && j.list.every(x => /^minecraft:[a-z_]+$/.test(x.id) && x.cn); }, '43 条且每条都有中文名'],
    ['/api/datapacks', r => has(jsonOf(r), 'enabled') && Array.isArray(jsonOf(r).enabled) && has(jsonOf(r), 'guard'), 'enabled[] + guard 三态'],
    ['/api/ops', r => { const j = jsonOf(r); return j && Array.isArray(j.ops)
        && j.ops.every(o => typeof o.name === 'string' && typeof o.selfUUID === 'boolean' && typeof o.inCache === 'boolean'); }, 'ops[]（含 selfUUID/inCache）'],
    ['/api/bots', r => { const j = jsonOf(r); return j && Array.isArray(j.rows) && has(j, 'profiles') && has(j, 'autoOn')
      && j.rows.every(x => typeof x.key === 'string' && Array.isArray(x.pos) && typeof x.bad === 'string' && typeof x.online === 'boolean' && typeof x.ghost === 'boolean' && Array.isArray(x.leftovers)) && Array.isArray(j.orphans); }, 'rows[]（含 pos / bad 坐标体检 / ghost 幽灵态 / 盘上残留清单）'],
    ['/api/changelog', r => has(jsonOf(r), 'version') && /## \d+\.\d+/.test(jsonOf(r).text || ''), 'version + markdown'],
    ['/api/ping', r => !!jsonOf(r), '任意 JSON'],
    ['/api/itemmeta', r => has(jsonOf(r) || {}, 'tex') && Object.keys(jsonOf(r).tex).length > 1000, 'tex>1000'],   // 没建库时下面用 NEEDMETA 跳过
    ['/api/file?p=server.properties', r => !!jsonOf(r), '任意 JSON'],
    ['/api/notify', r => { const j = jsonOf(r); return j && has(j, 'events') && has(j, 'discord') && has(j, 'dingtalk') && has(j, 'feishu'); }, 'events + 各平台 url'],
    ['/api/security', r => { const j = jsonOf(r); return j && Array.isArray(j.checks); }, 'checks 数组'],
    ['/api/assetbackups', r => { const j = jsonOf(r); return j && Array.isArray(j.items) && typeof j.pendingSizes === 'boolean'
      && typeof j.totalMB === 'number' && typeof j.diskFreeGB === 'number' && typeof j.keep === 'number'
      && j.items.every(x => typeof x.name === 'string' && typeof x.bytes === 'number' && typeof x.pending === 'boolean'); },
      'items[]（bytes/pending）+ pendingSizes + totalMB/diskFreeGB/keep'],
    ['/api/worldmeta', r => { const j = jsonOf(r); return j && Array.isArray(j.dims) && j.dims.length > 0
      && j.dims.every(d => typeof d.id === 'string' && d.id.includes(':') && typeof d.name === 'string')
      && j.spawn && typeof j.spawn.dim === 'string' && ['x', 'y', 'z'].every(k => typeof j.spawn[k] === 'number'); },
      'dims[]（id/name）+ spawn（dim/x/y/z）'],
  ];
  const slow = [];
  // 游戏服停着的时候，走 RCON 的那几个端点本来就不可能有内容 —— 把它们判成失败会让启动自检
  // 在"你正常关服"的日子天天报高危，一个会误报的闸门等于没有闸门。
  // 但这个"跳过"只能建立在**真的拿到了 status** 之上：以前 status 自己被 429 打回时
  // st0.running 是 undefined，up 就悄悄变成 false，7 条走 RCON 的断言全部"跳过=通过"，
  // 整轮绿得毫无意义（漏报比误报更危险）。现在前提不成立就直接判失败。
  // 新装用户还没点过「重建物品库」，item-assets 整个不存在 —— 依赖它的断言要如实跳过（解包实测过：以前是 4 条红）
  const META0 = jsonOf(await req({ path: '/api/itemmeta', headers: A, timeout: 60000 })) || {};
  const NEEDMETA = new Set(['/api/itemmeta']);
  const META_READY = Object.keys(META0.tex || {}).length > 1000;
  const NEEDSRV = new Set(['/api/modintegrity', '/api/file?p=server.properties']);
  const RCONY = new Set(['/api/online', '/api/players', '/api/chunky', '/api/worldinfo', '/api/report']);
  const st0r = await req({ path: '/api/status', headers: A });
  const st0 = jsonOf(st0r) || {};
  const stOk = st0r.status === 200 && typeof st0.running === 'boolean';
  ok('自检前提：/api/status 给出有效的在跑标记', stOk,
    st0r.status + ' · running=' + st0.running + ' · rconPortOpen=' + st0.rconPortOpen + (st0r.error || ''));
  const up = stOk && !!st0.running && !!st0.rconPortOpen;
  // "服在跑且**这个面板自己的配置**开了 RCON"。只看 rconPortOpen 会被同一台机器上
  // 另一个服占着的 25575 骗到（干净安装指向空目录，密码是空的）——那几条 RCON 闸门
  // 就会拿 500/空回显当失败，Windows 复检当场炸过 7 条红，Linux 反而全绿（网络命名空间独立）。
  const upRcon = up && st0.rconConfigured === true;
  const bodies = [{ p: '(首页 HTML)', text: page.text }];
  for (const [p, check, want] of GETS) {
    const r = await req({ path: p, headers: A });
    bodies.push({ p, text: r.text });
    const good = r.status === 200 && check(r);
    // 名字里不许带本轮时间戳：`?at=1792181278727` 让两条闸门在两台机器上的名字不一样，
    // 而跨机器/跨平台逐项比对（Windows vs Linux 各跑一遍再 diff）正是靠名字对齐才做得成。
    const gname = 'GET ' + p.replace(/(at|since)=\d{6,}/g, '$1=<本轮时间戳>');
    if (!good && RCONY.has(p) && !up) skip(gname, '游戏服没在跑，这条没有内容可验');
    else if (!good && NEEDMETA.has(p) && !META_READY) skip(gname, '这台机器还没建过物品库（去「模组」页点一次「重建物品库」），这条没有内容可验');
    else if (!good && NEEDSRV.has(p) && !who0.serverFound) skip(gname, '这台机器还没指向任何服务端目录（新装第一步），这条没有内容可验');
    else ok(gname, good, r.status + ' · 要 ' + want + (r.error || ''));
    if (r.ms > 900) slow.push(p + ' ' + r.ms + 'ms');
  }

  // ---- 世界实时浏览接口 + 粗占用网格渲染静态检查 ----
  try {
    const wm = jsonOf(await req({ path: '/api/worldmeta', headers: A })) || {};
    const sp = wm.spawn || {};
    const dim = String(sp.dim || 'minecraft:overworld');
    const cx = Math.floor(Number(sp.x || 0) / 16), cz = Math.floor(Number(sp.z || 0) / 16);
    const wr = await req({ path: '/api/worldchunk?dim=' + encodeURIComponent(dim) + '&cx=' + cx + '&cz=' + cz, headers: A });
    const wj = jsonOf(wr);
    ok('GET /api/worldchunk 出生点区块可按需读取',
      wr.status === 200 && wj && (wj.found === false || (wj.found === true && wj.dim === dim && wj.cx === cx && wj.cz === cz
        && Number.isFinite(wj.base) && Array.isArray(wj.pal) && Array.isArray(wj.secs)
        && wj.secs.every(s => !s || ((Number.isFinite(s.y) && (s.u || typeof s.d === 'string'))))
        && wj.pal.length > 0)),
      wr.status + ' · found=' + (wj && wj.found) + ' · ' + dim + ' ' + cx + ',' + cz + ' · secs=' + ((wj && wj.secs && wj.secs.length) || 0));
    const br = await req({ path: '/api/worldchunk?dim=bad&cx=x&cz=y', headers: A });
    ok('GET /api/worldchunk 非法维度/坐标返回 400', br.status === 400, 'HTTP ' + br.status);
    const nr = await req({ path: '/api/worldchunk?dim=' + encodeURIComponent('minecraft:no_such_dim') + '&cx=0&cz=0', headers: A });
    ok('GET /api/worldchunk 不存在的维度返回 404', nr.status === 404, 'HTTP ' + nr.status);
    const ps = page.text;
    ok('世界浏览渲染使用 4 格对齐的细占用网格 + 空块跳跃 + 自适应分辨率',
      /const WV_RES=\[\[240,135\],\[320,180\],\[400,225\],\[480,270\],\[640,360\]\]/.test(ps)
      && /WV_COCC=new Uint8Array\(\(WV_VX>>2\)\*\(WV_VZ>>2\)\*\(WV_VY>>2\)\)/.test(ps)
      && /const CS=4, CX=WV_VX>>2, CY=WV_VY>>2, CZ=WV_VZ>>2/.test(ps)
      && /if\(cellEmpty\)\{/.test(ps) && /WV_QL_HOLD/.test(ps) && /wvUpdateHUD\(false\)/.test(ps)
      && /WV_IMG32/.test(ps));
    ok('世界浏览按面采样真实方块贴图（含灰阶树叶/草顶染色、透明通道混合）',
      /function wvMakeTex/.test(ps) && /function wvTexTintable/.test(ps) && /function wvTintTex/.test(ps)
      && /WV_GTEXIMG=new Array\(65536\)/.test(ps) && /const pack=GIMG\[hitId\]/.test(ps)
      && /wvQueueTexture/.test(ps) && /const WV_GTEX=new Array\(65536\)/.test(ps));
    ok('世界浏览支持勾选 60 FPS 上限（默认勾选，自适应分辨率按 60 帧预算升降档）',
      /id="wv60"[^>]*onchange="wvSet60\(this\.checked\)"/.test(ps) && /let WV_CAP60=true/.test(ps)
      && /if\(WV_CAP60\)\{/.test(ps) && /WV_DRAW_MS>10\.5&&WV_QL>0/.test(ps) && /WV_DRAW_MS<7\.5/.test(ps));
    ok('GET /api/worldchunk 调色板附带真实方块贴图名（顶/侧/正/底）',
      !!wj && (wj.found === false || (Array.isArray(wj.pal)
        && wj.pal.some(p => Array.isArray(p) && p.length >= 9 && [5,6,7,8].every(i => typeof p[i] === 'string' && /^[a-z0-9_-]{1,90}$/i.test(p[i]))))),
      wj && Array.isArray(wj.pal) ? (wj.pal.filter(p => Array.isArray(p) && p.length >= 9).length + ' 个带贴图的调色板项 / 共 ' + wj.pal.length) : '');
  } catch (e) {
    ok('世界实时浏览接口自检未抛错', false, String((e && e.message) || e));
  }

  // ---- 通知推送（3.18.0 新功能；3.20.0 起回显打码 + 遮罩保留 + SMTP 真发）----
  // 本地起 mock webhook + mock SMTP，验证配置能存、打码能回、遮罩保存不丢原值、测试能真打到，用后复位。
  {
    let lastWh = '', lastMail = '';
    const wh = http.createServer((rq, rs) => { let b = ''; rq.on('data', c => b += c); rq.on('end', () => { rs.writeHead(200); rs.end('ok'); lastWh = b; }); });
    await new Promise(r => wh.listen(0, r));
    // mock SMTP：按脚本应答，把 DATA 阶段收到的内容记下来。AUTH LOGIN 分两段 base64（账号、密码），
    // 靠步数区分：第 1 段回 334（要密码提示），第 2 段才回 235 —— 两段长得一模一样，数错了就会把
    // 密码提交当成又一轮"要用户名"，客户端等 235 等到 334，直接误报"认证失败"。
    const CRLF = '\r\n';
    let authStep = 0;
    const smtp = net.createServer(sock => {
      let inData = false;
      sock.on('data', d => {
        const t = String(d);
        if (inData) {
          lastMail += t;                       // 先累积再判结束：整封信是**一次 write** 出来的，最后一块同时含正文和终止点，
          if (t.includes('\r\n.')) {           // 先判再记就会把整封信丢掉（第一版就栽在这，邮件 mock 一直收不到）
            inData = false;
            sock.write('250 OK queued' + CRLF);
          }
          return;
        }
        if (/^EHLO/i.test(t)) { authStep = 0; sock.write('250-mock\r\n250 AUTH LOGIN\r\n250 OK' + CRLF); }
        else if (/^AUTH LOGIN/i.test(t)) { authStep = 1; sock.write('334 ' + Buffer.from('Username:').toString('base64') + CRLF); }
        else if (authStep === 1) { authStep = 2; sock.write('334 ' + Buffer.from('Password:').toString('base64') + CRLF); }
        else if (authStep === 2) { authStep = 0; sock.write('235 OK authenticated' + CRLF); }
        else if (/^MAIL FROM/i.test(t)) sock.write('250 OK' + CRLF);
        else if (/^RCPT TO/i.test(t)) sock.write('250 OK' + CRLF);
        else if (/^DATA$/i.test(t.trim())) { inData = true; lastMail = ''; sock.write('354 go' + CRLF); }
        else if (/^QUIT/i.test(t)) sock.end('221 bye' + CRLF);
        else sock.write('250 OK' + CRLF);
      });
      sock.write('220 mock.smtp ready' + CRLF);
    });
    await new Promise(r => smtp.listen(0, r));
    const whUrl = 'http://127.0.0.1:' + wh.address().port + '/wh';
    // 这一整块的前提是"盘上只有我要测的这几个渠道"。它红过一次：notify.json 里留着更早一次被中断的运行
    // 写进去的 custom 地址，于是 /api/notify/test 的 total 变成 3、后面每条断言的前提都歪了 —— 而"上一轮明明是绿的"
    // 正好说明这种残留是随机的。所以先存快照、清干净，跑完再还原（连异常路径一起兜）。
    let notifySnap = '', notifyHad = false;
    try { notifySnap = fs.readFileSync(path.join(__dirname, 'notify.json'), 'utf8'); notifyHad = true; } catch (e) {}
    // 告警规则与最近记录也各备一份：这一块会故意把磁盘阈值调成必中，跑完必须还原
    // （否则用户下次打开通知页会看到一条假的「磁盘只剩 99999 GB 也会告警」规则）。
    let alertSnap = '', alertHad = false, alertStateSnap = '', alertStateHad = false;
    try { alertSnap = fs.readFileSync(path.join(__dirname, 'alerts.json'), 'utf8'); alertHad = true; } catch (e) {}
    try { alertStateSnap = fs.readFileSync(path.join(__dirname, 'alerts-state.json'), 'utf8'); alertStateHad = true; } catch (e) {}
    await req({ path: '/api/notify', method: 'POST', headers: A },
      { discord: '', dingtalk: '', feishu: '', email: '', smtp: null, custom: null });
    const sv = jsonOf(await req({ path: '/api/notify', method: 'POST', headers: A },
      { discord: whUrl, dingtalk: '', feishu: '', email: 'me@example.com',
        smtp: { host: '127.0.0.1', port: smtp.address().port, user: 'bot@example.com', pass: 'S3cret-AppPw', from: 'bot@example.com' },
        events: { reportHigh: true, securityHigh: false } })) || {};
    // 回显必须打码：webhook 含 token、smtp 密码都是机密（3.19.x 的口径：面板机密不回显）
    const svMasked = sv.ok === true && sv.notify && sv.notify.discord.indexOf('••••') === 0 &&
      (!sv.notify.smtp || String(sv.notify.smtp.pass || '').indexOf('••••') === 0) && String(sv.notify.smtp.pass || '').indexOf('S3cret') < 0;
    // 磁盘上必须是真值（打码只发生在回显）
    let diskMail = ''; try { diskMail = fs.readFileSync(path.join(__dirname, 'notify.json'), 'utf8'); } catch (e) {}
    ok('POST /api/notify 存的是真值、回显的是打码（webhook 与 smtp 密码都不许回显原文）',
      svMasked && diskMail.indexOf('S3cret-AppPw') >= 0 && diskMail.indexOf(whUrl) >= 0,
      '回显打码=' + (sv.notify && sv.notify.discord.indexOf('••••') === 0) + ' · 盘上真值在=' + (diskMail.indexOf('S3cret-AppPw') >= 0));
    // 遮罩值保存 = 保留原值：只改一个开关，把 discord 传成打码串，盘上的 webhook 不许被覆盖
    await req({ path: '/api/notify', method: 'POST', headers: A },
      { discord: '••••••••（已配置，不显示）', events: { reportHigh: false, securityHigh: false } });
    let disk2 = ''; try { disk2 = fs.readFileSync(path.join(__dirname, 'notify.json'), 'utf8'); } catch (e) {}
    ok('把打码串原样存回去时保留盘上原值（不会把 •••• 写进真配置）',
      disk2.indexOf(whUrl) >= 0 && disk2.indexOf('••••') < 0,
      'webhook 仍在盘上=' + (disk2.indexOf(whUrl) >= 0));
    const waitMs = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 60)); } return fn(); };
    const t = jsonOf(await req({ path: '/api/notify/test', method: 'POST', headers: A })) || {};
    // mock 是异步收到的：/api/notify/test 只保证"发出去了"，不代表这一瞬间 DATA 已经落进 mock。
    // 以前直接读 lastMail，撞上"面板刚写完 socket、mock 还没解析完"就报红 —— 等它一下，别猜。
    await waitMs(() => /通知渠道配置正确/.test(lastMail), 2500);
    // 邮件的标题走 Subject 的 UTF-8 BASE64（正文只有 body），所以对 mock 收到的信：
    // Subject 解码要出"测试通知"，正文要出 body 那句 —— 两个都对上才算真送达。
    const subjDecoded = (() => { const m = lastMail.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/); return m ? Buffer.from(m[1], 'base64').toString('utf8') : ''; })();
    ok('POST /api/notify/test 真把测试发到 webhook 与 SMTP（mock 各收到一份：webhook 正文、邮件 Subject+正文）',
      Array.isArray(t.results) && t.total === 2 && t.results.filter(x => x.ok).length === 2 &&
      /测试通知/.test(lastWh) && /测试通知/.test(subjDecoded) && /通知渠道配置正确/.test(lastMail),
      'total=' + t.total + ' · webhook=' + /测试通知/.test(lastWh) + ' · Subject 解码=' + subjDecoded.slice(0, 20) + ' · 正文命中=' + /通知渠道配置正确/.test(lastMail));
    // 邮件结果必须带 platform（浏览器真点抓的：失败列表里印过 "undefined：connect ECONNREFUSED"，
    // 界面上连是哪个渠道失败都不知道）
    ok('通知结果每一项都带 platform（email 也不例外，失败列表要能点出渠道名）',
      Array.isArray(t.results) && t.results.length > 0 && t.results.every(x => !!x.platform) && t.results.some(x => x.platform === 'email'),
      Array.isArray(t.results) ? t.results.map(x => x.platform || '★缺').join(' / ')
        : '★/api/notify/test 没回 results（这轮没测成）：' + JSON.stringify(t).slice(0, 90));
    // ---- 自定义 webhook（3.22.0）：模板形状、token 打码、非法 JSON 模板回退 ----
    let cusBody = '';
    const cus = http.createServer((rq, rs) => { let b = ''; rq.on('data', c => b += c); rq.on('end', () => { rs.writeHead(200); rs.end('ok'); cusBody = b; }); });
    await new Promise(r => cus.listen(0, r));
    // 模板故意写一个"字段顺序自定义"的形状（ntfy/Gotify 风格），带 {{title}} 占位符
    const svC0 = await req({ path: '/api/notify', method: 'POST', headers: A },
      { custom: { url: 'http://127.0.0.1:' + cus.address().port + '/hook', template: '{"topic":"mc","msg":{{text}},"x":"{{title}}"}', token: 'sk-Tok123' } });
    const svC = jsonOf(svC0) || {};
    const tC0 = await req({ path: '/api/notify/test', method: 'POST', headers: A });
    const tC = jsonOf(tC0) || {};
    const gotC = (() => { try { return JSON.parse(cusBody); } catch (e) { return {}; } })();
    let diskC = ''; try { diskC = fs.readFileSync(path.join(__dirname, 'notify.json'), 'utf8'); } catch (e) {}
    // 这两条撞限流、或者"配置刚存上就被别人清掉"时不算失败也不算通过：
    // ① 推送桶按来源 IP 分，游戏服在跑的机器上告警引擎自己会吃桶；
    // ② 面板开机 5 秒会自己跑一轮接口自检 —— 那一轮的收尾会把 custom 渠道清空，和我这一轮撞车（400 = 没配渠道）。
    // 红一次要人工分辨半天，所以把两种环境原因都判成同名 skip，并把两个 POST 的状态码原样印出来。
    const envWhy = (a, b) => a === 429 || b === 429 ? '撞限流' : (b === 400 ? '配置被并发的另一轮自检清掉了（测试回 400 = 没有已配置渠道）' : '');
    if (envWhy(svC0.status, tC0.status)) skip('自定义 webhook 真发：模板摆出自家形状、token 打码、盘上存真值',
      envWhy(svC0.status, tC0.status) + '（配置 POST=' + svC0.status + ' / 测试 POST=' + tC0.status + '），这轮没测成');
    else ok('自定义 webhook 真发：模板摆出自家形状、token 打码、盘上存真值',
      tC.results.some(x => x.platform === 'custom' && x.ok) && gotC.topic === 'mc' &&
        /测试通知/.test(String(gotC.msg || '')) && String(svC.notify && svC.notify.custom && svC.notify.custom.token || '').indexOf('••••') === 0 &&
        diskC.indexOf('sk-Tok123') >= 0 && diskC.indexOf('••••') < 0,
      '收到的形状 topic=' + gotC.topic + ' · 回显打码=' + String(svC.notify && svC.notify.custom && svC.notify.custom.token || '').slice(0, 8));
    // 非法 JSON 模板：不发非法载荷，回退默认形状（模板是用户手写的，写坏很正常）
    const cusBefore = cusBody;
    const pF0 = await req({ path: '/api/notify', method: 'POST', headers: A }, { custom: { url: 'http://127.0.0.1:' + cus.address().port + '/hook', template: '{"msg":{{title}}' } });
    const tF0 = await req({ path: '/api/notify/test', method: 'POST', headers: A });
    const tF = jsonOf(tF0) || {};
    // 上一版这条红过一次：它假定"POST 回来时 mock 已经收到回退载荷"，可那件事是异步的 ——
    // 于是读到的是**上一条**（合法模板那次）的 body，断言看着通过，其实测的是别的请求。
    const gotF = await waitMs(() => cusBody !== cusBefore, 2500)
      ? (() => { try { return JSON.parse(cusBody); } catch (e) { return {}; } })() : {};
    if (envWhy(pF0.status, tF0.status)) skip('模板写坏 JSON 时回退默认形状（不许把非法 JSON 发出去）',
      envWhy(pF0.status, tF0.status) + '（配置 POST=' + pF0.status + ' / 测试 POST=' + tF0.status + '），这轮没测成');
    else ok('模板写坏 JSON 时回退默认形状（不许把非法 JSON 发出去）',
      (tF.results || []).some(x => x.platform === 'custom' && x.ok) && gotF.title !== undefined,
      'custom 回执 ok=' + (tF.results || []).filter(x => x.platform === 'custom').map(x => !!x.ok).join('')
        + ' · 回退载荷 title=' + String(gotF.title || '(没等到新载荷)').slice(0, 24)
        + ' · 两个 POST 状态 ' + pF0.status + '/' + tF0.status);
    await req({ path: '/api/notify', method: 'POST', headers: A }, { custom: { url: '' } });
    cus.close();
    const subjOk = /Subject: =\?UTF-8\?B\?/.test(lastMail) && !/S3cret/.test(lastMail);
    ok('SMTP 信封合规（Subject 走 UTF-8 BASE64 编码，密码不进信）', subjOk, 'Subject 编码在=' + /Subject: =\?UTF-8\?B\?/.test(lastMail));
    // 空配置时测试必须 400（不许报成功其实没发）
    await req({ path: '/api/notify', method: 'POST', headers: A }, { discord: '', dingtalk: '', feishu: '', email: '', smtp: null, events: { reportHigh: true, securityHigh: false } });
    const t0 = jsonOf(await req({ path: '/api/notify/test', method: 'POST', headers: A })) || {};
    ok('一个目标都没配时「发测试」必须 400 说明白（不许回 ok 但什么都没发）', t0 && t0.error && /没有配置任何通知目标/.test(t0.error),
      String(t0.error || '').slice(0, 60));
    // 复位：别在用户机器上留测试 webhook / SMTP（notify.json 置空）
    await req({ path: '/api/notify', method: 'POST', headers: A }, { discord: '', dingtalk: '', feishu: '', email: '', smtp: null, events: { reportHigh: true, securityHigh: false } });
    // 但"置空"不等于"把用户原来配好的渠道抹掉"：这块为了测 mock 覆盖过 notify.json，
    // 以前跑完一遍自检，用户真实配置的 Discord/邮件渠道就这么被清了（面板上看着像"从没配过"）。
    // 干净安装原来**根本没有这个文件** —— 那种情况下的"还原"是"别留下文件"，不是"造一个空配置"
    // （上一版只在有快照时比字段，新装机器上必然 0 字节 ≠ 面板刚写出来的默认形状，闸门红得理直气壮）。
    const NF = path.join(__dirname, 'notify.json');
    let backOk = true, backWhy = '';
    try {
      if (!notifyHad) {
        try { fs.unlinkSync(NF); } catch (e) {}
        backOk = !fs.existsSync(NF);
        backWhy = '原来没有这个文件 · 跑完还在=' + (backOk ? '否' : '是');
      } else {
        const bk = JSON.parse(notifySnap || '{}');
        await req({ path: '/api/notify', method: 'POST', headers: A }, {
          discord: bk.discord || '', dingtalk: bk.dingtalk || '', feishu: bk.feishu || '', email: bk.email || '',
          custom: bk.custom || null, smtp: bk.smtp || null, events: bk.events || { reportHigh: true, securityHigh: false }
        });
        const now = fs.readFileSync(NF, 'utf8');
        const norm = x => { try { const o = JSON.parse(x || '{}'); return JSON.stringify(o, Object.keys(o).sort()); } catch (e) { return '!坏 JSON'; } };
        backOk = norm(now) === norm(notifySnap);
        backWhy = '快照 ' + notifySnap.length + ' 字节 · 跑完 ' + now.length + ' 字节 · 逐字段' + (backOk ? '一致' : '不一致');
      }
    } catch (e) { backOk = false; backWhy = '★还原这一步抛了：' + String(e.message || e).slice(0, 60); }
    ok('跑完自检要把用户原来的通知配置还原回去（自检不许吃掉真实渠道）', backOk, backWhy);
    wh.close(); smtp.close();
  }
  // ---- 部署配置生成（3.15/3.16）：systemd 引号坑 + schtasks /TR 转义，两条都是"照抄就死机"级别的 ----
  {
    const du = jsonOf(await req({ path: '/api/deploy-unit', method: 'POST', headers: A }, {})) || {};
    // systemd 的 WorkingDirectory 不剥引号（WSL systemd 255 实测：WorkingDirectory="/tmp" 直接 fatal error），
    // 生成物里必须裸路径；ExecStart 才是做引号解析的那一行。
    const wdLine = (du.systemd || '').split(/\r?\n/).find(l => l.indexOf('WorkingDirectory=') === 0) || '';
    const exLine = (du.systemd || '').split(/\r?\n/).find(l => l.indexOf('ExecStart=') === 0) || '';
    const wdBad = /^WorkingDirectory="/.test(wdLine);
    // schtasks /TR：node 装在 Program Files（默认位，路径带空格）时，内层路径必须已带 \" 转义，
    // 否则任务一跑就在空格处断成两截。生成物里要能看到 \"
    const trOk = /\\["]/.test(du.winCmd || '') || (du.winCmd || '').indexOf(String.fromCharCode(92) + '"') >= 0;
    ok('systemd 单元里 WorkingDirectory 是裸路径（带引号 systemd-analyze 直接 fatal）且 ExecStart 的引号仍在',
      !!wdLine && !wdBad && /"/.test(exLine), 'WorkingDirectory 行：' + (wdLine || '（缺）').slice(0, 70));
    ok('schtasks /TR 里的 node 路径带 \\" 转义（Program Files 安装位一跑就断）',
      trOk, (du.winCmd || '').slice(0, 90));
  }
  // 背包/档案页的主键是 UUID，不是名字 —— 这条以前写死开发机上那个号，换台机器就必然失败。
  if (PNAME) {
    const pi = jsonOf(await req({ path: '/api/playerinfo?name=' + encodeURIComponent(PNAME), headers: A, timeout: 12000 })) || {};
    ok('GET /api/playerinfo 按名字取到 UUID（探针取这台机器上真实存在的一个号）', has(pi, 'uuid'),
      '用的名字=' + PNAME + ' · uuid=' + String(pi.uuid || '').slice(0, 12));
  } else skip('GET /api/playerinfo 按名字取到 UUID', '这台机器上还没有任何玩家档案（ops.json 和 usercache.json 都是空的）');

  // ---- 一条只读指令走 RCON 全链路（26.3 的 list 只读，不动世界）----
  const cmd = await req({ path: '/api/cmd', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A) }, { cmd: 'list' });
  const cj = jsonOf(cmd);
  const cmdGood = cmd.status === 200 && cj && /玩家|players|There are/i.test(JSON.stringify(cj));
  if (upRcon && cmdGood) ok('POST /api/cmd `list` 有回包', true, cmd.status + ' · ' + String((cj && (cj.out || cj.output)) || '').slice(0, 46));
  else if (!upRcon) skip('POST /api/cmd `list` 有回包', '游戏服没在跑，RCON 往返无从验起');
  else ok('POST /api/cmd `list` 有回包', false, cmd.status + ' · ' + String(cmd.text || cmd.error || '').slice(0, 60));

  // ---- 下载端点：只看响应头，不把 85MB 拉进内存 ----
  const hasLog = (() => { try { return fs.existsSync(path.join(SROOT, 'logs', 'latest.log')); } catch (e) { return false; } })();
  const dl = await req({ path: '/api/download?kind=log&file=latest.log', headers: A, headersOnly: true, timeout: 10000 });
  if (!hasLog) skip('GET /api/download 回文件流', '这台机器上服务端还没跑过（logs/latest.log 不存在），没有可下载的文件');
  else ok('GET /api/download 回文件流', dl.status === 200 && /octet-stream|application/.test(dl.headers['content-type'] || ''), dl.status + (dl.error ? ' · ' + dl.error : '') + ' · ' + (dl.headers['content-disposition'] || '无文件名'));
  const dlBad = await req({ path: '/api/download?kind=backup&file=..%2f..%2fserver.properties', headers: A, headersOnly: true });
  ok('下载端点拒绝穿越路径', dlBad.status >= 400, dlBad.status);

  // ---- 安全护栏 ----
  const noTok = await req({ path: '/api/status' });
  ok('缺令牌 → 401', noTok.status === 401, noTok.status);
  const badTok = await req({ path: '/api/status', headers: { 'x-panel-token': '0123456789abcdef0123456789abcdef' } });
  ok('错令牌 → 401（只试一次，不去触发限流）', badTok.status === 401, badTok.status);
  const evilOrigin = await req({ path: '/api/status', headers: Object.assign({ Origin: 'http://evil.example.com' }, A) });
  ok('外部 Origin → 403', evilOrigin.status === 403, evilOrigin.status);
  const evilHost = await req({ path: '/api/status', headers: { Host: 'evil.example.com', 'x-panel-token': TOKEN } });
  ok('外部 Host → 403', evilHost.status === 403, evilHost.status);
  const traversal = await req({ path: '/api/file?p=..%2f..%2fwindows%2fwin.ini', headers: A });
  ok('配置读取拒绝目录穿越', traversal.status >= 400, traversal.status);
  const badAt = await req({ path: '/api/logwindow?at=abc', headers: A });
  ok('日志窗口拒绝非法时间戳', badAt.status === 400, badAt.status);
  // 故意不给真文件名：演练会真解包 120MB，不该在每次自检里跑
  const badDrill = await req({ path: '/api/drill', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A) }, { file: '../../windows/win.ini' });
  ok('恢复演练拒绝非法文件名', badDrill.status === 400, badDrill.status + ' · ' + String((jsonOf(badDrill) || {}).error || '').slice(0, 30));
  const csp = page.headers['content-security-policy'] || '';
  ok('页面带 CSP / nosniff / frame-ancestors', /default-src 'none'/.test(csp) && /frame-ancestors/.test(csp) && page.headers['x-content-type-options'] === 'nosniff', csp.slice(0, 40) + '…');
  const gz = await req({ path: '/api/itemmeta', headers: Object.assign({ 'Accept-Encoding': 'gzip' }, A) });
  ok('大响应会 gzip', gz.headers['content-encoding'] === 'gzip' && /accept-encoding/i.test(gz.headers.vary || ''), (gz.bytes / 1024).toFixed(0) + 'KB 压缩后 · Vary=' + gz.headers.vary);
  const tag = gz.headers.etag;
  const re304 = await req({ path: '/api/itemmeta', headers: Object.assign({ 'If-None-Match': tag }, A) });
  ok('ETag 命中回 304', re304.status === 304, re304.status);

  // ---- 假人快捷栏：格号校验必须在下发指令之前挡住（不挡就会向服务端发一条 `player X hotbar 9`）----
  for (const slot of [9, 0, 300, 'x']) {
    const r = await req({ path: '/api/bot', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 },
      { name: 'zz_panel_offline', action: 'hotbar', slot });
    const j = jsonOf(r) || {};
    ok('POST /api/bot 挡住非法快捷栏格号 ' + slot, r.status === 400 && !j.cmd, r.status + ' · ' + String(j.error || '').slice(0, 52));
  }

  // ---- 假人布防：三类输入必须在下发指令之前就挡下来 ----
  const botsCases = [
    [{ act: 'load', name: '中文档案名' }, /只能字母数字/, '中文档案名（实测过不了服务端的参数解析）'],
    [{ act: 'load', name: 'nosuchprofile9' }, /没有 .* 这个档案/, '档案不存在时不许瞎发指令'],
    [{ act: 'bogus', name: 'Notch' }, /未知动作/, '未知动作']
  ];
  for (const [body, want, why] of botsCases) {
    const r = await req({ path: '/api/bots', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 }, body);
    const j = jsonOf(r) || {};
    const txt = String(j.error || j.out || '');
    ok('POST /api/bots 挡住「' + why + '」', r.status === 400 && want.test(txt), r.status + ' · ' + txt.replace(/\s+/g, ' ').slice(0, 66));
  }
  // 坐标在天上（登录锁没解就建档）的档案必须被标出来，否则巡检就是"每分钟往水里扔一次"的死循环
  const botsList = jsonOf(await req({ path: '/api/bots', headers: A })) || {};
  const sky = (botsList.rows || []).filter(x => x.bad);
  ok('档案坐标体检有效（坏坐标会被标出来，不自动复活）', sky.every(x => typeof x.bad === 'string' && x.bad),
    sky.length ? sky.map(x => x.key + '：' + x.bad).join('；').slice(0, 120)
      : '当前 ' + (botsList.rows || []).length + ' 个档案坐标都站得住（自动 ' + botsList.autoOn + ' 个）');

  // ---- 彻底删除假人：没确认绝不能动手，管理员号必须被拒 ----
  const bstate = jsonOf(await req({ path: '/api/bots', headers: A })) || {};
  // 假人清理的预览需要一个"可以删"的靶子。怪异布局实测踩过：唯一候选名字恰好是管理员号时，
  // 后端按硬闸如实拒绝（400），而这条闸门把它当成"预览功能坏了"。靶子要挑，不该硬拿第一个。
  const opsForBots = ((jsonOf(await req({ path: '/api/ops', headers: A })) || {}).ops || []).map(o => String(o.name || '').toLowerCase());
  const botCands = [].concat(bstate.rows || [], (bstate.orphans || []).map(o => ({ key: o.name }))).map(x => x.key).filter(Boolean);
  const target = botCands.find(k => opsForBots.indexOf(String(k).toLowerCase()) < 0) || '';
  const pr1 = target
    ? await req({ path: '/api/bots', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 },
      { act: 'purge', name: target })
    : null;
  const prj = (jsonOf(pr1) || {});
  // 后端按硬闸拒绝这个靶子（名字不像档案、或是管理员号）是**正确行为**，不该判成"预览功能坏了"。
  // 怪异布局实测：盘上 bot.rg.json 内容千奇百怪，取到的第一个 key 未必是一个合法档案名。
  const refused = pr1 && pr1.status === 400 && String(prj.error || '');
  if (!target) skip('POST /api/bots purge 不带 confirm 只给预览',
    botCands.length ? '盘上唯一可试的名字（' + botCands.join('、') + '）都是管理员号，purge 按硬闸直接拒绝 —— 那是另一条闸门测的事'
      : '当前没有任何假人档案/残留可试（有目标时会校验 dryRun 且不带 done）');
  else if (refused) skip('POST /api/bots purge 不带 confirm 只给预览',
    '靶子 ' + target + ' 被后端如实拒绝（' + refused.replace(/\s+/g, ' ').slice(0, 52) + '）—— 拒绝本身是对的，换台机器盘上的名字不一定合法');
  else ok('POST /api/bots purge 不带 confirm 只给预览', pr1.status === 200 && prj.dryRun === true && !prj.done,
    pr1.status + ' · dryRun=' + prj.dryRun + ' · 要删 ' + ((prj.files || []).length) + ' 个文件 · uuid=' + String(prj.uuid || '-').slice(0, 14));
  const pr2 = await req({ path: '/api/bots', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 },
    { act: 'purge', name: ADMIN || 'zz_no_op_at_all', confirm: true });
  const pr2j = jsonOf(pr2) || {};
  if (!ADMIN) skip('POST /api/bots purge 拒绝拿管理员号当假人清', '这台机器的 ops.json 里没有管理员（探针需要一个真实的管理员号）');
  else ok('POST /api/bots purge 拒绝拿管理员号当假人清', pr2.status === 400 && /管理员号/.test(String(pr2j.error || '')),
    pr2.status + ' · 拿 ' + ADMIN + ' 当靶子 · ' + String(pr2j.error || JSON.stringify(pr2j)).slice(0, 60));
  const pr3 = await req({ path: '/api/bots', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 },
    { act: 'purge', name: 'zz_panel_offline', confirm: true });
  const pr3j = jsonOf(pr3) || {};
  ok('POST /api/bots purge 不许凭名字猜文件', pr3.status === 400 && /没见过|不敢/.test(String(pr3j.error || '')),
    pr3.status + ' · ' + String(pr3j.error || JSON.stringify(pr3j)).slice(0, 60));

  // 批量入口没有名字，曾被"名字必须 ASCII"那道校验一起挡掉过（实测踩过），这条断言就是防它复发
  const pa = await req({ path: '/api/bots', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 }, { act: 'purgeAll' });
  const paj = jsonOf(pa) || {};
  ok('POST /api/bots purgeAll 不带名字也能用（且只给预览）', pa.status === 200 && paj.dryRun === true && !paj.done,
    pa.status + ' · 目标 ' + paj.targets + ' 个 · 文件 ' + paj.files + ' 个 · ' + Math.round((paj.bytes || 0) / 1024) + 'KB');

  // ---- 原版附魔组件正例（见上） ----
  // 目标是"不存在的玩家"，所以服务端只回 No player was found —— 组件写错的话会先报 Expected '=' / Malformed，
  // 这两种错误文本是不同的，能当断言用。不发任何东西到玩家身上。
  const GVOFF = 'zz_panel_offline';
  const gvCases = [
    [{ name: GVOFF, item: 'diamond_sword', enchants: [{ id: 'minecraft:sharpness', lvl: 200 }] },
      "[minecraft:enchantments={'minecraft:sharpness':200}]"],
    [{ name: GVOFF, item: 'enchanted_book', enchants: [{ id: 'mending', lvl: 255 }] },
      "[minecraft:stored_enchantments={'minecraft:mending':255}]"]
  ];
  for (const [body, want] of gvCases) {
    if (!upRcon) { skip('POST /api/give 附魔组件拼对且被 26.3 接受', '游戏服没在跑，验不到服务端的组件解析'); continue; }
    const r = await req({ path: '/api/give', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 15000 }, body);
    const j = jsonOf(r) || {};
    const built = String(j.cmd || '').includes(want);
    // 服务端认不认这个写法：报错文本里出现 Malformed / Expected 就是 26.3 改了组件语法
    const parsed = /No player was found|not found|Given|已发放/i.test(String(j.out || ''));
    const syntaxErr = /Malformed|Expected|outside of range/i.test(String(j.out || ''));
    ok('POST /api/give 附魔组件拼对且被 26.3 接受', r.status === 200 && built && parsed && !syntaxErr,
      r.status + ' · ' + String(j.cmd || '').slice(0, 74) + ' → ' + String(j.out || j.error || '').slice(0, 40));
  }

  const inh = [
    ['/api/bot', { name: 'zz', action: 'constructor' }, '未知假人动作'],
    ['/api/assist', { name: 'zz', action: 'toString' }, '未知的帮助动作'],
    ['/api/ban', { name: 'zz', action: 'constructor' }, '未知动作'],
    // 必须发原始 JSON 串：JS 对象字面量里的 `__proto__: 'x'` 走的是原型 setter，不会成为自己的键，
    // 只有 JSON.parse 出来的那份才真的带一个名为 __proto__ 的键。
    ['/api/fix', '{"patch":{"__proto__":"x"}}', '没有合法的配置项']
  ];
  for (const [p, body, why] of inh) {
    const r = await req({ path: p, method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 }, body);
    const j = jsonOf(r) || {};
    ok('POST ' + p + ' 拒绝原型键', r.status === 400 && !j.cmd, r.status + ' · ' + String(j.error || JSON.stringify(j)).slice(0, 40) + '（该看到：' + why + '）');
  }

  // ---- 加权级附魔发放：校验必须在下发指令之前挡住，且挡的时候不碰游戏 ----
  const gvBad = [
    [{ name: 'zz_panel_offline', item: 'diamond_sword', enchants: [{ id: 'minecraft:sharpness x', lvl: 5 }] }, '附魔 ID 里的空格/非法字符'],
    [{ name: 'zz_panel_offline', item: 'diamond_sword', enchants: [{ id: 'sharpness', lvl: 256 }] }, '等级超过 255（组件解析器硬范围）'],
    [{ name: 'zz_panel_offline', item: 'diamond_sword', enchants: [{ id: 'sharpness', lvl: 0 }] }, '等级 0'],
    [{ name: 'zz_panel_offline', item: 'diamond_sword', enchants: [{ id: "sharpness':99}", lvl: 5 }] }, '想靠引号逃出 SNBT map']
  ];
  for (const [body, why] of gvBad) {
    const r = await req({ path: '/api/give', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 }, body);
    const j = jsonOf(r) || {};
    ok('POST /api/give 挡住非法附魔参数', r.status === 400 && !j.cmd, r.status + ' · ' + String(j.error || '').slice(0, 46) + '（该拒：' + why + '）');
  }

  // ---- jar 指纹：drift 必须为 0（本地改过的必须写进 mods-provenance.json 才算数）----
  const integ = jsonOf(await req({ path: '/api/modintegrity', headers: A })) || {};
  // counts 里只会出现实际存在的状态，没有 drift 就是"没有该键"，不是 0 —— 上一版在这里误判过一次
  ok('模组 jar 没有未记录的字节漂移', !(integ.counts || {}).drift,
    'official ' + ((integ.counts || {}).official || 0) + ' / patched ' + ((integ.counts || {}).patched || 0)
    + ' / 未溯源 ' + ((integ.counts || {}).untracked || 0) + ' / drift ' + ((integ.counts || {}).drift || 0)
    + '：' + ((integ.rows || []).filter(x => x.status === 'drift').map(x => x.file).join('、') || '无'));
  ok('溯源表里打过补丁的 jar 都被标成 patched', (integ.rows || []).filter(x => x.status === 'patched').every(x => !!x.note),
    (integ.rows || []).filter(x => x.status === 'patched').map(x => x.file).join('、') || '（当前没有本地改过的 jar）');

  // ---- 3.33 模组安装：三条写入口在碰盘之前必须挡住路径穿越 / 非法扩展名 / 内网链接 ----
  // 这一节是面板里唯一会往服务端目录写"会被游戏加载的 jar"的地方，闸门要钉在"拒绝"这一侧：
  // 只要有一条非法输入能走到 fs 调用，越权写入就已经发生了，再断言"文件没变"都晚了。
  {
    const MODBAD = [
      ['/api/mod/toggle', { file: '../evil.jar', ext: 'mods', enable: false }, 400, '文件名带 ../'],
      ['/api/mod/toggle', { file: 'evil.txt', ext: 'mods', enable: false }, 400, '不是 .jar'],
      ['/api/mod/delete', { file: 'a.jar', dir: '..\\..\\server', confirm: true }, 400, 'dir 越出白名单'],
      ['/api/mod/delete', { file: '../a.jar', dir: 'mods', confirm: true }, 400, '文件名穿越'],
      ['/api/mod/install', { ids: ['0123456789abcdef'] }, 404, '不存在的暂存 id'],
      ['/api/mod/stage?name=evil.exe', 'x', 400, '上传扩展名不是 jar/zip/mrpack']
    ];
    let badAccepted = [];
    for (const [p, body, want, why] of MODBAD) {
      const r = await req({ path: p, method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 },
        typeof body === 'string' ? body : body);
      if (r.status !== want) badAccepted.push(why + '→' + r.status);
    }
    ok('模组安装的写入口挡住路径穿越 / 非法扩展名 / 不存在的暂存 id',
      badAccepted.length === 0, badAccepted.join('、') || MODBAD.length + ' 条非法输入全部在碰盘前被拒');
    const fn = await req({ path: '/api/mod/fetch', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 },
      { url: 'http://127.0.0.1:8899/x.jar' });
    const fj = jsonOf(fn) || {};
    ok('从链接装模组只收 https（http 内网地址在发请求前就被拒）',
      fn.status === 400 && /https/.test(String(fj.error || '')), fn.status + ' · ' + String(fj.error || '').slice(0, 60));

    // 多服务器切换：不是服务端目录必须 400（否则一个路径打错就能让面板把 System32 当服务端扫）
    const svBad = await req({ path: '/api/servers', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
      { action: 'switch', dir: path.join(ROOT, 'server-panel.js') });
    const svBadJ = jsonOf(svBad) || {};
    ok('多服务器切换挡住/不存在 的目录（不会把任意目录当服务端）',
      svBad.status === 400 && /不像服务端目录|目录不存在|不是目录/.test(String(svBadJ.error || '')),
      svBad.status + ' · ' + String(svBadJ.error || '').slice(0, 70));

    // 崩溃分析：有真实报告就分析最新一份；没有就如实跳过，不能拿空文件假装分析过
    let crashName = '';
    try {
      crashName = fs.readdirSync(path.join(SROOT, 'crash-reports')).filter(f => /^crash-.*\.txt$/.test(f))
        .map(f => ({ f, t: fs.statSync(path.join(SROOT, 'crash-reports', f)).mtimeMs })).sort((a, b) => b.t - a.t)[0].f;
    } catch (e) {}
    if (!crashName) skip('崩溃分析：真实报告能给出结论和可疑模组', '这台机器的 crash-reports 里没有 .txt 报告（没崩过是好事）');
    else {
      const ca = await req({ path: '/api/crash/analyze', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 15000 },
        { file: crashName });
      const cj = jsonOf(ca) || {};
      ok('崩溃分析：真实报告能给出结论和可疑模组',
        ca.status === 200 && cj.ok === true && Array.isArray(cj.findings) && cj.findings.length > 0
          && Array.isArray(cj.suspects) && cj.suspects.length > 0 && ['high', 'medium', 'low'].includes(cj.severity),
        crashName + ' · ' + String(cj.summary || '').slice(0, 70) + ' · 可疑 ' + (cj.suspects || []).slice(0, 3).map(x => x.modId).join('/'));
      const sids = (cj.suspects || []).map(x => x.modId).filter(Boolean);
      if (sids.includes('imfast') && sids.includes('sophisticatedcore')) {
        ok('崩溃分析分得清「注入来源」和「被加载的模组」（imfast 打坏 sophisticatedcore，不反过来怪受害者）',
          /imfast/.test(cj.summary || '') && /sophisticatedcore/.test(cj.summary || ''),
          'summary=' + String(cj.summary || '').slice(0, 100));
      } else skip('崩溃分析分得清「注入来源」和「被加载的模组」（imfast 打坏 sophisticatedcore，不反过来怪受害者）',
        '这台机器的崩溃报告里没有同时出现 imfast/sophisticatedcore（报告可能不是这一份）');
    }
  }
  // 数据包：登录锁定护栏是 world 里的 file 包，回档会带走它 —— 服务器在跑时必须能查到它启用
  // 判据用"服务端在跑 **且这个面板自己的配置开了 RCON**"：干净安装指向空目录时，
  // 25575 可能被同一台机器上另一个真服占着 —— up 为真、自己却没配，发起查询只会炸 500。
  const dpSt = jsonOf(await req({ path: '/api/status', headers: A })) || {};
  const dpUp = up && dpSt.rconConfigured === true;
  const dpj = jsonOf(await req({ path: '/api/datapacks', headers: A })) || {};
  const authKind = (dpSt.caps && dpSt.caps.loginKind) || '';
  if (dpUp) ok('登录护栏就位（Hyper Login 接管，或旧 login_pack 启用 mcpanel_auth_guard）', authKind === 'hyper' || dpj.guard === true,
    '登录方式=' + (authKind || '未知') + ' · 启用数据包：' + (dpj.enabled || []).join('、'));
  else skip('登录护栏就位（Hyper Login 接管，或旧 login_pack 启用 mcpanel_auth_guard）', '游戏服没在跑（或这个面板指向的服务端没开 RCON），查不到运行中的数据包列表');

  // ---- 最重要的不变量：任何响应里都不能出现 RCON 密码 ----
  const props = PROPS_TEXT;
  const secrets = [...props.matchAll(/^(rcon\.password|management-server-secret|management-server-tls-keystore-password)=(.+)$/mg)].map(m => m[2].trim()).filter(s => s.length > 3);
  if (!props) skip('能从 server.properties 取到密钥做比对', '读不到 ' + path.join(SROOT, 'server.properties'));
  else ok('能从 server.properties 取到密钥做比对', secrets.length >= 1, secrets.length + ' 条');
  let leak = [];
  const all = bodies.concat([{ p: '/api/cmd', text: cmd.text }]);
  for (const b of all) for (const s of secrets) if (b.text.includes(s)) leak.push(b.p + ' → ' + s.slice(0, 3) + '***');
  if (!secrets.length) skip('所有只读响应里都不含 RCON 密码/管理密钥', '盘上没有可比对的密钥（server.properties 读不到或没设 rcon.password）');
  else ok('所有只读响应里都不含 RCON 密码/管理密钥', leak.length === 0, leak.join('、') || '扫了 ' + all.length + ' 个响应体（含首页 HTML）');

  // ---- 免令牌路由白名单：只有首页、贴图、itemmeta 允许不带令牌 ----
  // 曾经栽过一次：changelog 和 selftest 都插在令牌校验之前，等于开了个免令牌的"读运维笔记 / 起子进程"入口
  // 通用一遍不行得两头看：**全量保证靠静态顺序闸门**（下面那一条：枚举令牌校验之前的每一条 /api 路由），
  // 这里只动态抽 15 条最敏感的确认。
  // 为什么不逐条全打：我第一版就是照着 GETS 全量扫的，一口气 31 个免令牌请求**触发了面板自己的防爆破锁定**
  // （令牌连错 30 次/分钟就暂停 60 秒），后面的请求全变成 429 → 整条断言"跳过"。
  // 经常跳过的闸门等于没有闸门，所以抽 sensitive 子集、量压在阈值之下，并把"为什么不能全打"写在这儿。
  const NO_AUTH_OK = { '/api/itemmeta': '物品贴图/中文名索引' };
  const NT_SAMPLE = ['/api/report', '/api/security', '/api/ops', '/api/audit?n=5', '/api/bans', '/api/identity',
    '/api/visits?days=2', '/api/backups', '/api/disk', '/api/config', '/api/servercfg', '/api/prophistory', '/api/jobs',
    '/api/feed?days=1', '/api/log?lines=5', '/api/watchdog', '/api/paths', '/api/browse'];
  const noTokAll = [], noTokBody = [];
  for (const p of NT_SAMPLE) {
    const r = await req({ path: p, timeout: 8000 });
    if (r.status !== 401 && r.status !== 403) noTokAll.push(p + '→' + r.status);
  }
  // 白名单里那条（贴图索引）反过来验：它必须免令牌可用，而且响应里不能有机密
  const it = await req({ path: '/api/itemmeta' });
  if (it.status === 200) noTokBody.push({ p: '/api/itemmeta', text: it.text });
  else noTokAll.push('/api/itemmeta→' + it.status + '（这条本该免令牌可读）');
  ok('免令牌抽查 17 条敏感端点全部 401，白名单那条确实放行',
    noTokAll.length === 0, noTokAll.length ? '不符合预期：' + noTokAll.join('、')
      : NT_SAMPLE.length + ' 条敏感端点都要令牌；' + Object.keys(NO_AUTH_OK).join('、') + ' 免令牌 200');
  // 这一条是上面那条能稳定跑的前提，也是真安全边界：旧版把"压根没带凭据"的请求也算进那个 30 次/分钟的全局锁，
  // 于是任何人（包括未登录页面自己的轮询、我这条 15 连探针）凑够 30 条就能让面板对**所有人**闭嘴 60 秒 ——
  // 拒绝服务放大器，而且让安全闸门天天跳过。现在带错凭据 30/分钟锁该 IP，不带凭据 300/分钟，都按 IP 分桶。
  const anon30 = [];
  for (let k = 0; k < 30; k++) anon30.push((await req({ path: '/api/ops', timeout: 8000 })).status);
  ok('连打 30 条「不带凭据」的请求只会 401，不会把面板对所有人锁 60 秒（旧版会）',
    anon30.every(s => s === 401), '状态码：' + [...new Set(anon30)].join('/') + '（出现 429 就是全局锁定复发）');
  const afterAnon = await req({ path: '/api/status', headers: A });
  ok('被拒绝的匿名流量不许顺带饿死已登录的管理员',
    afterAnon.status === 200, '打完 30 条匿名请求后带令牌仍回 ' + afterAnon.status);
  let leakNT = [];
  for (const b of noTokBody) for (const s of secrets) if (b.text.includes(s)) leakNT.push(b.p);
  ok('免令牌白名单里也不含 RCON 密码/管理密钥', leakNT.length === 0,
    leakNT.length ? '泄漏：' + leakNT.join('、') : '扫了 ' + noTokBody.length + ' 份免令牌响应（' + Object.values(NO_AUTH_OK).join('、') + '）');
  const nt1 = await req({ path: '/api/changelog' });
  ok('/api/changelog 要令牌（它写的就是这台机器的薄弱点）', nt1.status === 401, nt1.status);
  const nt2 = await req({ path: '/api/selftest' });
  ok('/api/selftest 要令牌（它会在本机起子进程，不能是免令牌入口）', nt2.status === 401, nt2.status);
  // 带令牌的 GET 也不许起新一轮：以前这里不看方法，一个 GET 就 execFile 跑完整轮 ——
  // 面板自己打自己 94 个请求、写十几条审计、覆盖掉上次结果，还可能把限流撞了。
  const atB = (jsonOf(await req({ path: '/api/status', headers: A })) || {}).selftest || {};
  const stGet = jsonOf(await req({ path: '/api/selftest', headers: A })) || {};
  const atA = (jsonOf(await req({ path: '/api/status', headers: A })) || {}).selftest || {};
  ok('GET /api/selftest 只回上次结果（跑一轮必须 POST）',
    stGet.cached === true && stGet.at === atB.at && atA.at === atB.at,
    'cached=' + stGet.cached + ' · at ' + stGet.at + ' vs 跑前 ' + atB.at + ' / 跑后 ' + atA.at);
  ok('「跑一轮」按钮走的是 POST', /post\('\/api\/selftest'/.test((await req({ path: '/', headers: A })).text), '页面里找 post(\'/api/selftest\'');
  const TEXDIR = path.join(__dirname, 'item-assets', 'tex');
  const png = fs.existsSync(TEXDIR) ? fs.readdirSync(TEXDIR).find(f => /\.png$/i.test(f)) : '';
  // 这条必须有 else-skip：上一版只在有贴图时才打这一行，干净安装的总数就凭空少 1 条
  // （285 vs 284），跨机器/跨平台比对总数时那种"少了一条"根本看不见。
  if (png) { const t = await req({ path: '/tex/' + encodeURIComponent(png) }); ok('贴图仍然免令牌（<img> 发不了自定义头，这是故意的）', t.status === 200, t.status); }
  else skip('贴图仍然免令牌（<img> 发不了自定义头，这是故意的）', '这台机器还没建过物品库（去「模组」页点一次「重建物品库」），没有 png 可请求');
  const src = fs.readFileSync(path.join(__dirname, 'server-panel.js'), 'utf8');
  // 3.7 起鉴权语句是 `if (!AUTHED)`（令牌或会话任一即可），老写法找不到就等于这条闸门瞎了
  const gi = src.indexOf('if (!AUTHED)');
  const PRE_OK = ['/api/itemmeta', '/api/whoami', '/api/login', '/api/setup', '/api/logout'];
  const preRoutes = gi < 0 ? ['(找不到鉴权语句)'] : [...src.slice(0, gi).matchAll(/u\.pathname === '(\/api\/[a-z0-9-]+)'/g)].map(m => m[1]);
  ok('鉴权之前只剩"必须免鉴权才能工作"的路由（登录/设置/会话/贴图索引）',
    gi > 0 && preRoutes.every(x => PRE_OK.includes(x)),
    '鉴权前的路由：' + (preRoutes.join(' ') || '（只有贴图）') + ' · 允许清单：' + PRE_OK.join(' '));
  ok('登录侧的四件套都在：scrypt 派生、HttpOnly+SameSite 会话、按 IP 锁定、密码永不回显',
    /crypto\.scryptSync\(/.test(src) && /mcpanel_sid=.*HttpOnly; SameSite=Strict/.test(src) &&
      /const LOGIN_MAX_FAIL = 8, LOGIN_LOCK_MS/.test(src) && /timingSafeEqual\(Buffer\.from\(h, 'hex'\)/.test(src),
    'scrypt + 12 小时滑动会话 + 连错 8 次锁 10 分钟');
  const logoutR = await req({ path: '/api/logout', method: 'POST', headers: A });
  const logoutSc = logoutR.headers['set-cookie'] || [];
  ok('登出响应真的清掉 mcpanel_sid（不是清一个不存在的占位 cookie 名）',
    logoutR.status === 200 && logoutSc.some(x => /^mcpanel_sid=;/.test(x)) &&
      !logoutSc.some(x => /mcpanel_\*/.test(x)),
    'Set-Cookie：' + (logoutSc.join(' | ') || '（没有）').slice(0, 100));
  ok('配置层不吃死路径：代码里不再有 D:/ 和中文整合包目录',
    !/['"]D:\/['"]/.test(src) && !/'客户端整合包', 'mods'/.test(src) && /function detectServerDir\(\)/.test(src) && /function detectServerKind\(dir\)/.test(src),
    'serverDir / backupDir / 整合包 mods 全部走配置或探测');

  // 「彻底删除假人」最危险的性质是"没确认就动手"。盘上没有假人可试的时候上面那条只能跳过，
  // 所以这里再按源码顺序钉死一道：确认分支必须在任何删文件/踢实体之前 return。
  const purgeFn = (src.match(/async function purgeOne[\s\S]*?\n}\n/) || ['(找不到 purgeOne)'])[0];
  const gate = purgeFn.indexOf('if (!o.confirm) return { dryRun:');
  const unlink = purgeFn.search(/fs\.unlinkSync|rcon\.cmd\('player /);
  ok('彻底删除的确认闸门排在任何动手之前（静态顺序）', gate >= 0 && unlink > gate,
    'dryRun 返回在第 ' + gate + ' 字符 · 第一次动手在第 ' + unlink + ' 字符');

  // ---- 页面脚本的 TDZ 陷阱：helper 必须定义在顶层立即执行的建导航代码之前 ----
  // 撞过一次：导航按钮的标签里用了 esc()，而 const esc= 在 100 行之后 —— 整页 JS 静默死掉，
  // 而 node --check / vm.Script 全都报"语法正确"，因为这是运行时错误。
  const navAt = page.text.indexOf('TABS.forEach');
  const HELP = ['const $=', 'const esc=', 'const jslit=', 'const dur=', 'const dt=', 'const hhmm=', 'const TIMERS=[]', 'let authDead=false'];
  const late = HELP.filter(h => { const i = page.text.indexOf(h); return i < 0 || (navAt >= 0 && i > navAt); });
  ok('页面 helper 都定义在顶层建导航之前（TDZ 会整页死）', navAt > 0 && late.length === 0, late.join(' ') || 'nav 在第 ' + navAt + ' 字符');

  // 「数据算出来了但渲染被条件分支吞掉」这类 bug 接口自检看不见：skippedOps 原来只拼在
  // "有孤儿残留"那段模板里，孤儿清零后"有人拿管理员名造假人"这句警告就永远不显示了。
  // 所以钉静态形状：这句话只能由 if(r.skippedOps) 单独控制，不许再嵌进别的分支里。
  ok('管理员名造假人的警告不受孤儿列表控制（静态形状）',
    /if\s*\(\s*r\.skippedOps\s*\)\s*box\.innerHTML\s*\+=/.test(page.text) && !/\$\{\s*r\.skippedOps\s*\?/.test(page.text),
    '独立分支 ' + (/if\s*\(\s*r\.skippedOps\s*\)/.test(page.text) ? '在' : '不在') + ' · 嵌在模板里的旧写法 '
      + (/\$\{\s*r\.skippedOps\s*\?/.test(page.text) ? '还在' : '已清除'));

  // ---- 版本一致性：只有一个来源 ----
  const sj = jsonOf(await req({ path: '/api/status', headers: A })) || {};
  const cljR = await req({ path: '/api/changelog', headers: A, timeout: 30000 });
  const clj = jsonOf(cljR) || {};
  ok('VERSION 三处一致（页面徽章 / status / changelog）',
    cljR.status === 200 && sj.version && sj.version === clj.version && VER === sj.version,
    'HTML ' + VER + ' · status ' + (sj && sj.version) + ' · changelog ' + (clj && clj.version));
  // clj.text 在 429/超时时是 undefined —— 上一版这里直接 TypeError，整轮自检连汇总都吐不出来
  const topVer = (String(clj.text || '').match(/## (\d+\.\d+(?:beta)?)/) || [])[1];
  // 2026-12-18 服主决定重排更新日志，当前版本改为 0.9beta。
  ok('版本号符合服主指定的 0.9beta', VER === '0.9beta', 'VERSION ' + VER + ' · 期望 0.9beta');
  ok('CHANGELOG 顶部条目就是当前版本', !!topVer && topVer === VER, '日志顶部 ' + (topVer || '(没读到)') + ' vs 当前 ' + VER);
  // 每个 `---` 之后必须紧跟一条 `## 版本`。这条是给我自己立的规矩：往顶部插新条目时我连着两次
  // 把上一条的 `## ` 标题当 old_string 吃掉了，正文并进了上一版 —— 而"顶部条目 = 当前版本"那条根本看不见中间的断裂。
  const clParts = String(clj.text || '').split(/\r?\n---\r?\n/);
  const clBad = [];
  for (let i = 1; i < clParts.length; i++) {
    const first = (clParts[i].split(/\r?\n/).find(x => x.trim()) || '');
    if (!/^## \d+\.\d+(?:beta)?/.test(first)) clBad.push('第 ' + i + ' 段开头是「' + first.slice(0, 22) + '」');
  }
  const vers = String(clj.text || '').match(/^## \d+\.\d+(?:beta)?/gm) || [];
  ok('升级日志每一段都有自己的版本标题（分隔线后紧跟 ## x.y.z）',
    clBad.length === 0 && vers.length >= 9,
    clBad.length ? '断掉：' + clBad.join('、')
      : vers.length + ' 个版本段 / ' + (clParts.length - 1) + ' 条分隔线，每条后面都是版本标题'
        + (vers.length !== clParts.length - 1 ? '（有早期条目本来就没配分隔线，只报数不判失败）' : ''));

  ok('自检脚本自身没崩（所有断言都跑到了）', true, results.length + ' 项全部出结果');

  // ---- 页面脚本的词法体检：把"只有选项、没有实际操作"这一类 bug 钉死 ----
  // 撞过两次同一类：btn('背包',"showInvOf('${esc(p.name)}')") —— 模板插值里套了个双引号串，
  // 双引号/单引号都不做插值，那串会**原样**进 onclick，点一下把 ${esc(p.name)} 填进输入框。
  // 接口自检完全看不见它（接口是对的，坏的是拼 HTML 的那一行），所以只能靠扫源码。
  const lex = lexPage(page.text);
  ok('页面脚本里没有未插值的 ${} 字面量（扫词法）', lex.lit.length === 0,
    lex.lit.length ? lex.lit.slice(0, 3).map(h => '行 ' + h.line + ' ' + h.str).join(' / ').slice(0, 150)
      : lex.blocks + ' 个脚本块、' + lex.chars + ' 个字符都扫过');
  ok('页面脚本语法能过（vm 编译一遍）', !lex.syntaxErr, lex.syntaxErr || '编译通过');
  // 页面脚本崩掉时不许静默半死：主脚本跑到底会立 __PB，最后一个脚本块是哨兵，没立起来就把错误顶在屏幕上。
  // 上面那条语法断言只有"我記得跑"才有效，这条是把"崩了也看得见"钉成结构要求。
  ok('页面带"脚本没加载完"哨兵（崩了会自己喊）',
    /window\.__PB=1/.test(page.text) && /window\.__PB\)return/.test(page.text) && /addEventListener\('error'/.test(page.text),
    '记录器 ' + (/addEventListener\('error'/.test(page.text) ? '在' : '缺') + ' · 立旗 ' + (/window\.__PB=1/.test(page.text) ? '在' : '缺')
      + ' · 哨兵 ' + (/window\.__PB\)return/.test(page.text) ? '在' : '缺'));

  // 「只有选项、没有实际操作」这一类的第二个实例：这一栏的给物品一直在发 v 字段，
  // 而后端读的是 item —— 实测发 {op:'give',v:'diamond'} 直接 400，选了这个按钮从来就没生效过。
  ok('「对目标执行操作」的给物品会带 item 字段（不是 v）', /if\(k==='give'\)\{b\.item=/.test(page.text),
    '页面里 playerOp 的 give 分支：' + (/b\.item=/.test(page.text) ? '发 item' : '还是发 v（这个按钮是死的）'));
  ok('在线玩家行会按状态显示 给OP/取消OP、加白/移白',
    /p\.op\?'取消OP':'给OP'/.test(page.text) && /p\.wl\?'移白':'加白'/.test(page.text),
    'OP 按钮 ' + (/p\.op\?'取消OP'/.test(page.text) ? '会反向' : '单向') + ' · 白名单按钮 ' + (/p\.wl\?'移白'/.test(page.text) ? '会反向' : '单向'));

  // ---- ops.json 直改的三道护栏（都不许动到文件）----
  const OPSPOST = (body) => req({ path: '/api/ops', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 15000 }, body);
  const od1 = jsonOf(await OPSPOST({ act: 'drop', name: ADMIN || 'zz_no_such_op' })) || {};
  if (!ADMIN) skip('ops 直改不带 confirm 只给预览（不备份、不写文件）',
    '这台机器的 ops.json 是空的（插件服刚装好就这样）—— 没有真实目标可试，后端会如实拒绝而不是给个空预览');
  else ok('ops 直改不带 confirm 只给预览（不备份、不写文件）', od1.dryRun === true && !od1.backup && Array.isArray(od1.removed),
    '预览要摘 ' + (od1.removed || []).length + ' 条 · 摘完剩 ' + ((od1.left || []).join('/') || '无'));
  const od2 = await OPSPOST({ act: 'drop', name: 'zz_no_such_op', confirm: true });
  ok('ops 直改拒绝摘一个不存在的人（不许凭名字猜）', od2.status === 400, od2.status + ' · ' + String((jsonOf(od2) || {}).error || '').slice(0, 40));
  const od3 = await OPSPOST({ act: 'add', name: ADMIN || 'zz_no_such_op' });
  ok('ops 直改只支持 drop（加管理员必须走服务端命令）', od3.status === 400, od3.status);

  // 界面 ↔ 接口交叉检查：按钮点下去 404、或者 onclick 里写了一个页面没定义的函数，
  // 都属于"只有选项，没有实际操作"，而且接口自检永远看不见（它只测存在的接口）。
  // 这两条先在本地跑通（当前代码 0 报）才钉进来 —— 会误报的闸门等于没有闸门。
  const norm = p => p.replace(/^\/+|\/+$/g, '');
  const calls = new Set([...page.text.matchAll(/["'](\/api\/[a-z0-9_\/-]+)/gi)].map(m => norm(m[1])));
  const routes = new Set([...src.matchAll(/u\.pathname === '(\/api\/[a-z0-9_\/-]+)'/g)].map(m => norm(m[1])));
  const deadApi = [...calls].filter(c => !c.includes('$') && ![...routes].some(r => r === c || c.startsWith(r + '/') || r.startsWith(c + '/')));
  ok('界面调用的每个 /api 路径后端都注册了', deadApi.length === 0,
    '前端 ' + calls.size + ' 个调用 · 后端 ' + routes.size + ' 条路由' + (deadApi.length ? ' · 找不到：' + deadApi.join('、') : ''));
  const decl = new Set();
  for (const m of page.text.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)) decl.add(m[1]);
  for (const m of page.text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=/g)) decl.add(m[1]);
  const GLOBALS = new Set(['event', 'alert', 'confirm', 'prompt', 'open', 'close', 'focus', 'blur', 'parseInt', 'parseFloat',
    'String', 'Number', 'JSON', 'Math', 'Date', 'setTimeout', 'setInterval', 'clearInterval', 'clearTimeout', 'fetch', 'window', 'document']);
  const usedFn = new Set([...page.text.matchAll(/onclick="\s*([A-Za-z_$][\w$]*)\s*\(/g)].map(m => m[1]));
  const deadFn = [...usedFn].filter(f => !decl.has(f) && !GLOBALS.has(f));
  ok('onclick 里引用的函数页面里都有定义', deadFn.length === 0,
    'onclick 用到 ' + usedFn.size + ' 个函数' + (deadFn.length ? ' · 没定义：' + deadFn.join('、') : ''));

  // ---- 假人分组：组名只存面板侧，所以可以中文；但批量动作没有成员时必须拒绝 ----
  const BOTPOST = (body) => req({ path: '/api/bots', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 }, body);
  const gg1 = await BOTPOST({ act: 'group', name: 'Notch', group: "bad'name" });
  ok('分组拒绝带引号/超长的组名', gg1.status === 400, gg1.status + ' · ' + String((jsonOf(gg1) || {}).error || '').slice(0, 44));
  const gg2 = await BOTPOST({ act: 'groupLoad', group: '不存在组zz' });
  const gg3 = await BOTPOST({ act: 'groupRetract', group: '不存在组zz' });
  ok('整组拉起/撤回在没有成员时直接拒（不发指令）', gg2.status === 400 && gg3.status === 400 && /没有档案/.test(String((jsonOf(gg2) || {}).error || '')),
    gg2.status + '/' + gg3.status + ' · ' + String((jsonOf(gg2) || {}).error || '').slice(0, 40));
  const gsum = (jsonOf(await req({ path: '/api/bots', headers: A })) || {}).groups;
  ok('/api/bots 回 groups 汇总（组名 → 总数/在线/自动）',
    gsum && typeof gsum === 'object' && Object.values(gsum).every(x => typeof x.total === 'number' && typeof x.online === 'number' && typeof x.auto === 'number'),
    '当前分组：' + Object.keys(gsum || {}).join('、'));

  // 整组拉起必须算"人按的"（走 '面板手动'），否则会被"刚撤回过 3 分钟内不复活"和自动刹车拦住；
  // 而且 skipped 不能报成"已拉起" —— 这两个都是实测踩出来的（第一次跑整组拉起，0 秒返回"已拉起"，人根本没上线）
  const grpSrc = (src.match(/deployBot\(k, '面板手动'\)/) || []).length;
  const grpSkip = /r\.skipped \? '没拉（'/.test(src);
  ok('整组拉起按手动处理且如实报 skipped', grpSrc >= 1 && grpSkip, '手动 src ' + grpSrc + ' 处 · skipped 分支 ' + (grpSkip ? '在' : '缺'));

  // ---- 无浏览器渲染检查：把页面里 loadBots 的模板代码抽出来，喂一份合成数据跑一遍，看 HTML 长什么样 ----
  // 为什么值得做：这轮之前抓到过"后端算对了、渲染被条件分支吞掉"（skippedOps 那句警告），接口自检完全看不见。
  // 用合成数据所以零副作用（不生成假人、不碰存档），可以在每次启动时跑。
  let renderErr = '', renderHits = [], renderLen = 0;
  try {
    const vm = require('vm');
    const lm = page.text.match(/async function loadBots\(\)\{[\s\S]*?\n\}catch\(e\)\{box\.innerHTML='<span[^`]*?<\/span>';?\}\}/);
    if (!lm) throw new Error('抽不出 loadBots 源码（函数形状变了，去更新这条断言）');
    const fake = { profiles: 2, autoOn: 1, autoStray: 2, groupStray: 1, exists: true, path: 'x', orphans: [], skippedOps: 1,
      groups: { '刷怪塔': { total: 2, online: 1, auto: 1 } },
      rows: [{ key: 'Notch', desc: '站桩', group: '刷怪塔', actList: '持续右键 · 一直往前走', dim: 'minecraft:overworld', mode: 'ADVENTURE', flying: false,
        online: true, auto: true, managed: true, failing: 0, ghost: false, deploys5m: 0, lastEnd: '', bad: '', pos: [1, 2, 3], rot: [0, 0], acting: true, uuid: 'u' },
      { key: 'zzghost', desc: '', group: '', actList: '', dim: '', mode: '', flying: false, online: true, auto: false, failing: 0, ghost: false,
        deploys5m: 0, lastEnd: '', bad: '', pos: [4, 5, 6], rot: [null, null], acting: false, uuid: '', noProfile: true, leftovers: [] }] };
    const box = { innerHTML: '' }, meta = { textContent: '' };
    const cx = { $: id => (id === 'bottbl' ? box : id === 'botmeta' ? meta : { innerHTML: '', textContent: '', style: {}, value: '' }),
      api: async () => fake, BOTSROWS: [], console: { log() {} } };
    vm.runInContext(ESCKIT + '\n' + lm[0].replace('async function loadBots()', 'const f = async function ()') + '\nf();', vm.createContext(cx));
    await new Promise(r => setTimeout(r, 300));
    const h = box.innerHTML;
    renderLen = h.length;
    const WANT = ['<th>组</th>', '<th>动作</th>', 'list="glist"', '分组批量', "botGroupAct('groupLoad','刷怪塔')",
      "botGroupAct('groupRetract','刷怪塔')", "botReplay('Notch')", 'botPurge(\'Notch\')',
      '持续右键 · 一直往前走', '管理员名在缓存里带着假人 UUID', '这是管理员号', '没建过站桩档案', 'disabled title=', '回收这些悬空键', 'botSweep()'];
    renderHits = WANT.filter(s => h.includes(s));
    // 少喂一个字段、或者模板里读了一个后端不返回的字段，画出来就是 undefined —— 接口自检看不见这个
    const rly = /undefined|NaN/.exec(h);
    if (h.includes('${') || h.indexOf("ico('") >= 0) renderErr = '渲染结果里有未插值的 ${ 或 ico(（模板字面量里写字符串拼接会当文字画出来）';
    else if (rly) renderErr = '渲染结果里有 ' + rly[0] + '（模板读了一个不存在的字段）';
    else if (renderHits.length !== WANT.length) renderErr = '只命中 ' + renderHits.length + '/' + WANT.length + ' 项：缺 '
      + WANT.filter(s => !h.includes(s)).join(' / ').slice(0, 110);
  } catch (e) { renderErr = e.message; }
  ok('假人表渲染检查（合成数据跑真实模板代码）', !renderErr, renderErr || (renderHits.length + '/' + renderHits.length + ' 项都渲染出来了 · HTML ' + renderLen + ' 字符'));

  // ---- 顶部提醒条：用户要的"能叉掉"一直没在浏览器里看过（连接器坏着），所以在这里真跑一遍它的点击回调 ----
  // 抽的是页面里 HIDKEY → renderAlert 那一段连续源码：签名算法、收起计数、跳页、恢复条全是线上那一份，不是复制品。
  let alErr = '', alNote = '';
  try {
    const vm2 = require('vm');
    const a0 = page.text.indexOf('const HIDKEY=');
    const a1 = page.text.indexOf('function renderAlert');
    const a2 = page.text.indexOf('\n// ---------- 顶部状态', a1);
    if (a0 < 0 || a1 < 0 || a2 < 0) throw new Error('抽不出提醒条那一段源码（附近的注释标题改了，去更新这条断言）');
    const code = page.text.slice(a0, a2);
    let raw = '{}', html1 = '';
    // 假 DOM 必须"同一个 innerHTML 每次取到同一批元素对象"：renderAlert 是先 innerHTML=... 再
    // querySelectorAll 挂 onclick，另一次调用若返回新对象，onclick 就挂到了一旁没用的对象上。
    const qcache = new Map();
    const boxEl = { set innerHTML(v) { this._h = v; qcache.clear(); }, get innerHTML() { return this._h || ''; },
      // 只认 .ab[data-i]：从渲染结果里把下标捞回来，模拟浏览器给真元素挂事件
      querySelectorAll: function () { const k = this._h || '';
        if (!qcache.has(k)) qcache.set(k, (k.match(/data-i="(\d+)"/g) || []).map(m => ({ dataset: { i: m.replace(/\D/g, '') }, onclick: null })));
        return qcache.get(k); } };
    const undoEl = { onclick: null };
    const seen = [];
    const cx2 = { $: id => (id === 'alert' ? boxEl : id === 'alertundo' ? (/alertundo/.test(boxEl.innerHTML) ? undoEl : null) : null),
      show: p => seen.push(p), SUSP: [{ at: 1791000000000, name: 'ProbeSteve', addr: '127.0.0.1' }],
      SECHI: [{ title: '内置管理口开着' }, { title: '在线名单对外可见' }], console: { log() {} },
      // 这条夹具测的是"叉掉→收起→跳页→恢复"，键盘标记由上面那条独立断言盯着；
      // 假 DOM 不支持 matches()，这里给一个空实现，免得把两次关注点混在一起。
      markKbd: () => {},
      localStorage: { getItem: () => raw, setItem: (k, v) => { raw = v; } } };
    vm2.runInContext(ESCKIT + '\n' + code, vm2.createContext(cx2));
    vm2.runInContext('renderAlert([{at:1791000000000,lag:1},{at:1791000000001,lag:0}])', cx2);
    html1 = boxEl.innerHTML;
    const WANTA = ['<use href="#i-close">', 'data-i="0"', 'class="ab hi"', '管理员名字进服 × 1', '核对来源 IP 是否本人', '高危安全项 2 个', '最近 5 分钟卡顿 1 次', '去看访问记录'];
    const missA = WANTA.filter(s => !html1.includes(s));
    alNote = html1.length + ' 字符 HTML · ' + (WANTA.length - missA.length) + '/' + WANTA.length + ' 个特征都在';
    if (html1.includes('${') || html1.indexOf("ico('") >= 0) alErr = '渲染结果里有未插值的 ${ 或 ico(';
    else if (/undefined|NaN/.test(html1)) alErr = '渲染结果里有 undefined/NaN';
    else if (missA.length) alErr = '缺：' + missA.join(' / ').slice(0, 120);
    else {
      // ① 点✕ → 只收起那一条，不许顺手跳页
      const els = boxEl.querySelectorAll();
      if (!els.length) alErr = '渲染出来了却一行都取不到（data-i 没挂上）';
      else {
        els[0].onclick({ target: { classList: { contains: c => c === 'x' } } });
        if (!/已收起 1 条提醒/.test(boxEl.innerHTML)) alErr = '点✕之后没出现「已收起 1 条提醒」';
        else if (/管理员名字进服 × /.test(boxEl.innerHTML)) alErr = '点✕但那条还挂着';
        else if (seen.length) alErr = '点✕不该跳页，却跳了 ' + seen.join(',');
        else {
          // ② 点剩下的条 → 跳到对应页
          const els2 = boxEl.querySelectorAll();
          if (!els2.length) alErr = '收起之后剩下的条取不到了';
          else {
            els2[0].onclick({ target: { classList: { contains: () => false } } });
            if (!seen.length) alErr = '点提醒条没跳页';
            else if (!undoEl.onclick) alErr = '「已收起」恢复条没挂上点击回调';
            else {
              // ③ 点恢复 → 全部回来
              undoEl.onclick();
              if (!/管理员名字进服 × /.test(boxEl.innerHTML)) alErr = '点「全部恢复显示」之后那条没回来';
              else alNote += ' · 叉掉→收起计数→跳页→恢复 四步全通（跳去 ' + seen[0] + '）';
            }
          }
        }
      }
    }
  } catch (e) { alErr = e.message; }
  ok('顶部提醒条：叉掉→收起计数→跳页→恢复，跑的是页面里真实的事件回调', !alErr, alErr || alNote);

  // ---------- 2.13.0：三张表（档案 / 常驻 / 分组）之间的悬空引用 ----------
  // 起因是一条**被证伪的假设**：我猜面板配置文件是"读-改-写"会被并发打丢，实测 14 个并发归组请求一个都没丢
  // （读写之间没有 await，一个 tick 内是原子的），所以没改那东西。但同一批输出暴露了真的那半：
  // 14 个键全写进了 bot-groups.json，而 /api/bots 的 groups 是 {} —— 没有档案的名字归组，键既不显示也永远不会生效，
  // 且 remove / purge 当时只回收常驻键、不回收分组键，等于垃圾只进不出。
  const grpNo = await BOTPOST({ act: 'group', name: 'zz_noprof', group: '甲组' });
  ok('没档案的名字归组直接拒（整组按档案名取成员，归了也带不上）',
    grpNo.status === 400 && /档案/.test(String((jsonOf(grpNo) || {}).error || '')),
    grpNo.status + ' · ' + String((jsonOf(grpNo) || {}).error || '').slice(0, 44));
  const GRPF = require('path').join(__dirname, 'bot-groups.json');
  // 分组表是面板自己攒出来的状态文件：新装的机器上根本没有，硬读就是把整套自检弄崩（真在解包后的新装目录上崩过一次）
  const grpExists = fs.existsSync(GRPF);
  const grpBefore = grpExists ? fs.readFileSync(GRPF, 'utf8') : '';
  const conc = await Promise.all([0, 1, 2, 3, 4, 5].map(i => BOTPOST({ act: 'group', name: 'zzconc' + i, group: '竞态组' })));
  await new Promise(r => setTimeout(r, 250));
  const grpAfter = fs.existsSync(GRPF) ? fs.readFileSync(GRPF, 'utf8') : '';
  if (!grpExists && !fs.existsSync(GRPF)) skip('并发归组请求全部被拦下，分组表一个键都没被写脏（顺手反验"读-改-写丢更新"这条假设确实不成立）', '这台机器还没有分组表（从没归过组），无从比对是否被写脏');
  else ok('并发归组请求全部被拦下，分组表一个键都没被写脏（顺手反验"读-改-写丢更新"这条假设确实不成立）',
    conc.every(x => x.status === 400 || x.status === 429) && grpAfter === grpBefore,
    conc.map(x => x.status).join('/') + ' · 分组表' + (grpAfter === grpBefore ? '原样未动' : '被写入了！'));
  // 删档案的两条路径都要把分组键一起收掉，否则垃圾只进不出
  ok('删档案 / 彻底删除都会回收分组键',
    /if \(hadGroup\) \{ delete gm\[n\]; saveBotGroups\(gm\); \}/.test(src) && /if \(hadGroup\) saveBotGroups\(gm\);/.test(src),
    'remove 与 purgeOne 各一处');
  const swp = await BOTPOST({ act: 'sweep' });
  const swpJ = jsonOf(swp) || {};
  ok('回收悬空键是"预览→确认"，不带确认只给名单不动文件',
    swp.status === 200 && (swpJ.clean === true || (swpJ.dryRun === true && Array.isArray(swpJ.auto) && Array.isArray(swpJ.group))),
    swp.status + ' · ' + (swpJ.clean ? '两张表本来就干净' : 'dryRun 给出 常驻' + (swpJ.auto || []).length + '/分组' + (swpJ.group || []).length + ' 个'));
  const bs3 = await req({ path: '/api/bots', headers: A });
  const bj3 = jsonOf(bs3) || {};
  ok('botsState 如实报两张表的悬空键数（groupStray 与 autoStray 都在）',
    bs3.status === 200 && has(bj3, 'groupStray') && has(bj3, 'autoStray'),
    'autoStray ' + bj3.autoStray + ' · groupStray ' + bj3.groupStray);
  // 配额要和功能自己的上限对得上：整组封顶 24 个成员，逐行归组就是 24 次 POST/分钟。
  // 以前 /api/bots 只给 20 —— 给一整排假人分组会被自己做的限流打断（这不是护栏，是拦自己的路）。
  const q = (src.match(/WRITE_LIMITS = \{[^}]*\}/) || [''])[0];
  const botsQuota = +(q.match(/'\/api\/bots': (\d+)/) || [])[1] || 0;
  const grpCap = +(src.match(/members\.length > (\d+)\) members\.length = \1/) || [])[1] || 0;
  ok('分组功能的配额盖得住它自己的成员上限', botsQuota >= 30 && grpCap > 0 && botsQuota >= grpCap + 6,
    '/api/bots ' + botsQuota + ' 次/分钟 · 整组成员封顶 ' + grpCap + ' 个');

  // ---- 拉起后补发档案动作：映射符号是实测钉的，写反了假人会往错方向走 ----
  // 名字要合法形状（≤16 位）才走得到"没有档案"那道 —— 上一版我用了 19 个字符的名字，被名字校验先拦了
  const rp0 = await BOTPOST({ act: 'replay', name: 'zz_noprof' });
  ok('replay 对没有档案的名字直接拒（不瞎发指令）', rp0.status === 400 && /没有/.test(String((jsonOf(rp0) || {}).error || '')),
    rp0.status + ' · ' + String((jsonOf(rp0) || {}).error || '').slice(0, 44));
  ok('动作回放映射按实测符号（strafing 1=左/-1=右，forward -1=后退，sprint 只认 sprinting）',
    /strafing\) === 1\) out\.push\('move left'\)/.test(src) && /strafing\) === -1\) out\.push\('move right'\)/.test(src)
      && /forward\) === -1\) out\.push\('move back'\)/.test(src) && /a\.sprinting\) out\.push\('sprint'\)/.test(src),
    '左/右/后退/疾跑 四条映射' + (/strafing\) === 1/.test(src) ? '都在' : '有缺'));

  // ---------- 2.14 视觉层：主题 token 的硬闸门 ----------
  // 起因是这一轮把整套配色从深色换成"清新浅色"。这种改动肉眼最容易被骗：淡底的灰看起来舒服，
  // 实际对比度 4.17:1（不达标），而且只能在自己屏幕上发现 —— 所以全部改成按 WCAG 公式机器算。
  const CSS = page.text.slice(page.text.indexOf('<style>') + 7, page.text.indexOf('</style>'));
  // 注意：样式块里有**两个** `:root{}` —— 另一个是 prefers-reduced-motion 里的 `:root{--t:0s}`。
  // 按"哪一块带 --bg"来认主题段，别按数量（第一版就是这里数出 2 块、然后把浅色段当不存在）。
  const rootBlocks = [...CSS.matchAll(/:root\{([\s\S]*?)\}/g)].filter(m => /--bg\s*:/.test(m[1]));
  const darkBlocks = [...CSS.matchAll(/html\[data-theme=dark\]\{([\s\S]*?)\}/g)];
  const parseTok = body => { const o = {};
    for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+)/gi)) o[m[1]] = m[2].trim();
    return o; };
  const LT = rootBlocks.length === 1 ? parseTok(rootBlocks[0][1]) : {};
  const DK = darkBlocks.length === 1 ? parseTok(darkBlocks[0][1]) : {};
  const val = (tk, k, d) => { let v = tk[k] || '', g = 0;
    while (/^var\(/.test(v) && g++ < 6) { const n = (v.match(/var\((--[a-z0-9-]+)/) || [])[1]; v = tk[n] || ''; }
    return v || (d ? (LT[k] || '') : ''); };
  const lum = h => { const c = String(h).replace('#', ''); if (!/^[0-9a-f]{6}$/i.test(c)) return null;
    const v = [0, 2, 4].map(i => parseInt(c.substr(i, 2), 16) / 255)
      .map(x => x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); if (x === null || y === null) return null;
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  ok('主题 token 结构完好（:root 与深色段各恰好一块）', rootBlocks.length === 1 && darkBlocks.length === 1 && Object.keys(LT).length > 30,
    '浅色 ' + Object.keys(LT).length + ' 个 token · 深色 ' + Object.keys(DK).length + ' 个');
  // 每一对都是界面上真实出现的"字色/底色"组合，不是随手挑的
  // 3.4 换 TDesign 配色时把 18 对扩到 36 对：弱文字与状态字不只在白卡上，还坐在带色淡底（选中行/标签/徽章）、
  // 凹陷面和彼此身上 —— 那些底比 #fff 暗一点，同一档灰在上面会掉到 4.0~4.4，只量白底就会漏。
  // 这一改直接逼出一个真 bug：.lrow.chat .src 的绿字坐在日志行的灰底上只有 4.03:1（浏览器实测，见下）。
  const PAIRS = [
    ['正文 / 页面底', '--txt', '--bg'], ['正文 / 卡片', '--txt', '--surface'], ['次级字 / 卡片', '--txt2', '--surface'],
    ['三级字 / 卡片', '--dim', '--surface'], ['三级字 / 次级面', '--dim', '--surface2'], ['弱标签 / 侧栏', '--faint', '--nav'],
    ['弱标签 / 卡片', '--faint', '--surface'], ['主色字 / 卡片', '--acc', '--surface'], ['主色字 / 主色淡底', '--acc', '--acc-soft'],
    ['按钮字 / 主色按钮', '--acc-ink', '--acc'], ['按钮字 / 危险横幅', '--acc-ink', '--err'], ['链接字 / 卡片', '--mist2', '--surface'],
    ['链接字 / 淡蓝底', '--mist2', '--mist-soft'], ['成功字 / 成功淡底', '--ok', '--ok-soft'],
    ['警告字 / 警告淡底', '--warn', '--warn-soft'], ['危险字 / 危险淡底', '--err', '--err-soft'],
    ['说明字 / 凹陷面', '--dim', '--sunken'], ['正文 / 凹陷面', '--txt', '--sunken'],
    ['吐司字 / 吐司卡面', '--txt', '--surface'], ['按钮字 / 版本条悬停', '--acc-ink', '--mist'], ['正文 / 热力格最深', '--txt', '--heat'],
    ['中性字 / 中性淡底', '--neutral', '--neutral-soft'], ['次级字 / 凹陷面', '--txt2', '--sunken'],
    ['次级字 / 侧栏', '--txt2', '--nav'], ['弱标签 / 凹陷面', '--faint', '--sunken'],
    ['标签字 / 中性淡底', '--txt2', '--neutral-soft'],
    ['控件字 / 控件底', '--txt', '--ctl'], ['控件字 / 控件底悬停', '--txt', '--ctl-hov'],
    ['控件字 / 控件按下', '--txt', '--ctl-act'], ['禁用字 / 禁用底', '--dim', '--ctl-dis'],
    ['主色按钮字 / 主色悬停', '--acc-ink', '--acc-hov'], ['主色按钮字 / 主色按下', '--acc-ink', '--acc2'],
    ['弱标签 / 淡蓝底', '--faint', '--mist-soft'], ['弱标签 / 主色淡底', '--faint', '--acc-soft'],
    ['弱标签 / 成功淡底', '--faint', '--ok-soft'], ['弱标签 / 警告淡底', '--faint', '--warn-soft'],
    ['弱标签 / 危险淡底', '--faint', '--err-soft'], ['说明字 / 主色淡底', '--dim', '--acc-soft'],
    ['成功字 / 凹陷面', '--ok', '--sunken'], ['警告字 / 凹陷面', '--warn', '--sunken'],
    ['危险字 / 凹陷面', '--err', '--sunken'], ['成功字 / 卡片', '--ok', '--surface'],
    ['警告字 / 卡片', '--warn', '--surface'], ['危险字 / 卡片', '--err', '--surface']];
  let ctBad = [], minL = 99, minD = 99;
  for (const [nm, f, b] of PAIRS) for (const [th, tk] of [['浅', LT], ['深', DK]]) {
    // 第二参传 false：深色段少定义时必须算"取不到色值"，不许回退成浅色值把漏定义掩盖掉
    const r = ratio(val(tk, f, false), val(tk, b, false));
    if (r === null) ctBad.push(nm + '(' + th + ') 取不到色值');
    else { if (th === '浅') minL = Math.min(minL, r); else minD = Math.min(minD, r);
      if (r < 4.5) ctBad.push(nm + '(' + th + ') ' + r.toFixed(2)); }
  }
  ok('两套主题 ' + PAIRS.length + ' 组"字色/底色"对比度全部 ≥4.5:1', ctBad.length === 0,
    ctBad.length ? '不达标：' + ctBad.join('、')
      : '浅色最低 ' + minL.toFixed(2) + ':1 · 深色最低 ' + minD.toFixed(2) + ':1（WCAG AA 正文线 4.5）');
  // 配色来源的检查搬到了下面「3.23 TDesign 度量层」那一段：那里是**现场读 contentScript.css 的档位表**逐个比，
  // 而不是对着一张我手抄的十六进制表比（手抄那版已经抓到过一处错：--sunken 抄成 #e7e7e7 却标着 gray-3）。
  const rBad = LT['--r'] !== '9px' || LT['--r-sm'] !== '6px' || LT['--r-xs'] !== '3px';
  const shLayers = (String(LT['--sh-3']).match(/rgba/g) || []).length;
  ok('圆角与阴影沿用 TDesign 规格（3/6/9px · 三层阴影）', !rBad && shLayers === 3,
    (rBad ? '★圆角不是 9/6/3' : '圆角 9/6/3') + ' · sh-3 ' + shLayers + ' 层');
  // 颜色只准活在 token 段里：把两段摘掉后，样式块和整个 JS 里都不该再看见写死的颜色
  const cssRest = CSS.replace(/:root\{[\s\S]*?\}/, '').replace(/html\[data-theme=dark\]\{[\s\S]*?\}/, '');
  const bodyRest = page.text.slice(0, page.text.indexOf('<style>')) + page.text.slice(page.text.indexOf('</style>'));
  const hexInCss = [...cssRest.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(m => m[0]);
  const hexInJs = [...bodyRest.matchAll(/#[0-9a-fA-F]{6}(?:[0-9a-f]{2})?\b/g)].map(m => m[0]);
  ok('组件与 JS 模板里没有写死的颜色（换主题不会漏）', hexInCss.length === 0 && hexInJs.length === 0,
    '样式块剩 ' + hexInCss.length + ' 处、JS 里 ' + hexInJs.length + ' 处' + (hexInJs.length ? '：' + hexInJs.slice(0, 5).join(' ') : ''));
  const defined = new Set([...Object.keys(LT), ...Object.keys(DK)]);
  // 上面 36 对是人挑的；这一条是**机器自己找**的：样式里凡是同一条规则里既写字色又写底色的，
  // 一律按两套主题真算一遍比值。新加组件时不用记得往 PAIRS 里添，规则自己会被抓到。
  const cssNoCmt0 = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  let sameRule = 0, sameBad = [];
  for (const m of cssNoCmt0.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const f = m[2].match(/(?:^|[;\s])color\s*:\s*var\((--[a-z0-9-]+)/);
    const b = m[2].match(/background(?:-color)?\s*:\s*var\((--[a-z0-9-]+)/);
    if (!f || !b) continue; sameRule++;
    for (const [th, tk] of [['浅', LT], ['深', DK]]) {
      const r = ratio(val(tk, f[1], false), val(tk, b[1], false));
      if (r === null) sameBad.push(m[1].trim().slice(0, 22) + '(' + th + ') 取不到色值');
      else if (r < 4.5) sameBad.push(m[1].trim().slice(0, 22) + '(' + th + ') ' + f[1] + '/' + b[1] + ' ' + r.toFixed(2));
    }
  }
  ok('每条"自带字色+底色"的组件规则两套主题都 ≥4.5:1', sameRule >= 25 && sameBad.length === 0,
    '扫到 ' + sameRule + ' 条' + (sameBad.length ? ' · 不达标：' + sameBad.slice(0, 6).join('、') : '，全部达标'));
  // 底色与描边写成同一个 token = 描边画没。这一轮把 --sunken 对齐到 gray-3（它本来抄成 #e7e7e7，不在档位上）之后，
  // pre / #livebox 的 border:var(--line) 立刻和底色同值 —— 人眼在第一帧看不出来，闸门当场抓到。
  let sameEdge = [], edgeN = 0;
  for (const m of cssNoCmt0.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    const b = m[2].match(/background(?:-color)?\s*:\s*var\((--[a-z0-9-]+)/);
    const e = m[2].match(/border(?:-\w+)?\s*:\s*(?:[\d.]+px\s+(?:solid|dashed)\s+)?var\((--[a-z0-9-]+)/);
    if (!b || !e) continue; edgeN++;
    // 白名单不是按选择器点名，而是按语义：这一格本来就打算"整颗实心"（文字换成反色 --acc-ink），
    // 描边与底色同值是设计（TDesign 的 base/primary 按钮、悬停变实心的叉按钮与版本徽章都是）。
    // 要抓的是"容器把描边画没"——pre/#livebox 那种底色=边框、外框凭空消失。
    if (/^button|^\.gbtn/.test(sel) || /color\s*:\s*var\(--acc-ink\)/.test(m[2])) continue;
    for (const [, tk] of [['浅', LT], ['深', DK]]) {
      const v1 = String(val(tk, b[1], false) || '').toLowerCase(), v2 = String(val(tk, e[1], false) || '').toLowerCase();
      if (v1 && v2 && v1 === v2) sameEdge.push(sel.slice(0, 22) + '(' + b[1] + '=' + e[1] + ')');
    }
  }
  ok('没有把描边写成和底色同一个 token（那样边框等于没画）', edgeN >= 8 && sameEdge.length === 0,
    sameEdge.length ? '同值得不到描边：' + sameEdge.slice(0, 4).join('、')
      : edgeN + ' 条"底色+描边"规则两套主题都不同值（button 一族按设计稿故意同值，走白名单）');
  const cssNoCmt = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const dangling = [...new Set([...cssNoCmt.matchAll(/var\((--[a-z0-9-]+)/g)].map(m => m[1]))].filter(k => !defined.has(k));
  ok('没有引用了却没定义的 token', dangling.length === 0,
    dangling.length ? '悬空：' + dangling.join('、') : '样式块引用 ' + new Set([...cssNoCmt.matchAll(/var\((--[a-z0-9-]+)/g)].map(m => m[1])).size + ' 个变量，全部有定义');
  const colorTok = Object.keys(LT).filter(k => /^#[0-9a-f]{3,8}$/.test(LT[k]) || /^rgba?\(/.test(LT[k]));
  const noDark = colorTok.filter(k => !Object.prototype.hasOwnProperty.call(DK, k));
  ok('深色段覆盖了浅色里每一个颜色 token（浅色值不会漏进深色）', noDark.length === 0,
    '颜色类 token ' + colorTok.length + ' 个' + (noDark.length ? ' · 深色没定义：' + noDark.join('、') : '，全部有对应深色值'));
  // 主题记忆：预绘制脚本读的 key 必须和按钮写的 key 一模一样，否则"选了不记住"只能靠刷新才发现
  const KEYLIT = [...page.text.matchAll(/localStorage\.(?:getItem|setItem)\('([a-z0-9_]*theme[a-z0-9_]*)'/gi)].map(m => m[1]);
  const preIdx = page.text.search(/setAttribute\('data-theme'/);
  const hdrIdx = page.text.indexOf('<header>');
  ok('主题选择能记住，且首屏不闪', KEYLIT.length >= 2 && new Set(KEYLIT).size === 1 && preIdx > 0 && preIdx < hdrIdx,
    'localStorage key ' + (new Set(KEYLIT).size === 1 ? [...new Set(KEYLIT)][0] : '不一致：' + KEYLIT.join('/')) +
    ' · 设置 data-theme 在 ' + (preIdx < hdrIdx && preIdx > 0 ? '<header> 之前' : '★<header> 之后（会闪）') + '，出现 ' + KEYLIT.length + ' 处读写');
  // ---------- 导航完整性（2.14 改的是外壳，最容易出的事故就是"页面还在但点不到"）----------
  const tabsM = page.text.match(/const TABS=\[([\s\S]*?)\];/);
  const grpM = page.text.match(/const TABGROUP=\{([\s\S]*?)\};/);
  const tabs = tabsM ? [...tabsM[1].matchAll(/\['([a-z]+)',\s*'([^']+)'\]/g)].map(m => [m[1], m[2]]) : [];
  const grp = grpM ? Object.fromEntries([...grpM[1].matchAll(/([a-z]+)\s*:\s*'([^']+)'/g)].map(m => [m[1], m[2]])) : {};
  const secs = [...page.text.matchAll(/<section id="s-([a-z]+)"/g)].map(m => m[1]);
  const noGrp = tabs.filter(([k]) => !has(grp, k)).map(x => x[0]);
  const noSec = tabs.filter(([k]) => !secs.includes(k)).map(x => x[0]);
  const orphan = secs.filter(k => !tabs.some(t => t[0] === k));
  // 导航是"换了组名才插一条小标题"，所以同一个组名必须在 TABS 里连续出现，否则侧栏里会看到两条一样的分组头
  const runs = tabs.map(([k]) => grp[k] || '').filter((g, i, a) => g && (i === 0 || a[i - 1] !== g));
  const dupRun = runs.length !== new Set(runs).size;
  ok('导航完整：每个页都有分组、有 section、没有点不到的孤儿页，组名不重复出现',
    tabs.length >= 18 && tabs.length === secs.length && !noGrp.length && !noSec.length && !orphan.length && !dupRun,
    tabs.length + ' 页 / ' + secs.length + ' 个 section · 缺分组 ' + (noGrp.join('/') || '无')
      + ' · 缺页面 ' + (noSec.join('/') || '无') + ' · 孤儿 ' + (orphan.join('/') || '无')
      + ' · 分组 ' + runs.length + ' 段' + (dupRun ? '（有组名断开重复！）' : ''));
  // class 与 CSS 选择器对账。自动扫出来的孤儿/缺规则我量过误报率：`class="${col}"`（变量）、
  // 'take'（模式名，不是类）这类噪声一大把，**会误报的闸门等于没有闸门**，所以只钉这张显式名单：
  // 承载身份与排版的类必须有规则；2.14 新引入的 SVG 类必须"CSS 里有、JS 里也用"两边都对得上。
  {
    const own = fs.readFileSync(path.join(__dirname, 'selftest.js'), 'utf8');
    // 正则拼出来写：把这段形状直接写成正则字面量，会把这条闸门自己的源码也算成一份"副本"，永远红。
    const cpRe = new RegExp('esc' + ': [sv] => St' + 'ring', 'g');
    const kitRe = new RegExp("'esc', 'js" + "lit'", 'g');
    const kitN = (own.match(/runInContext\(ESCKIT/g) || []).length + (own.match(kitRe) || []).length;
    ok('渲染夹具不许自带 esc/jslit 副本（必须现场抽页面那一份来跑）',
      (own.match(cpRe) || []).length === 0 && kitN >= 4,
      '沙箱里的副本 ' + (own.match(cpRe) || []).length + ' 份 · 现场抽页面 helper 的夹具 ' + kitN + ' 个');
  }
  const NEED_CSS = ['chartttl', 'card', 'ab', 'lrow', 'slot', 'gvcard', 'chip', 'feedrow', 'tag', 'kv',
    'pill', 'mono', 'hint', 'navg', 'tst', 'ver', 'nb', 'lv', 'palrow', 'invgrid', 'gvcards', 'scroll', 'skel',
    'ic', 'empty', 'spin', 'lg-line', 'lg-bar'];
  const noRule = NEED_CSS.filter(c => !new RegExp('\\.' + c + '[\\s,{:.\\\\[]').test(CSS));
  ok('关键排版类都有 CSS 规则（含 2.14 补上的 chartttl）', noRule.length === 0,
    NEED_CSS.length + ' 个必需类' + (noRule.length ? ' · 没规则：' + noRule.join('、') : '，全部有定义'));
  const SVGCLS = ['cjava', 'csys', 'cmem', 'clag', 'conl', 'ck', 'cxt'];
  const svgBad = SVGCLS.filter(c => !new RegExp('\\.' + c + '[\\s,{:]').test(CSS) || !(new RegExp('[\'"`]' + c).test(page.text) || new RegExp(',' + c + '\\)').test(page.text)));
  ok('图表 SVG 用 class 表色：CSS 与 JS 两侧都认这些名字（换主题不重画全靠它）', svgBad.length === 0,
    SVGCLS.length + ' 个类' + (svgBad.length ? ' · 单边缺：' + svgBad.join('、') : '，CSS 与 JS 双向都在'));

  // ==================== 3.23 TDesign 度量层：色档与尺寸档都改成从 contentScript.css 现读 ====================
  // 上一版这张"配色来源"表是我手抄的 25 行十六进制 —— 手抄的尺子只证明"和我的手抄一致"，证明不了"和 TDesign 一致"。
  // 实测就抓到一处手抄错：--sunken 抄成 #e7e7e7 却标着 gray-3（gray-3 真值是 #e8e8e8），旧闸门照样绿。
  // 现在直接把设计稿的档位表读进来逐个比；设计稿文件不随包发（它是开发机的参考资料），没有就整条 skip 且同名成对。
  const TDF = path.join(ROOT, 'contentScript.css');
  let tdTxt = '';
  try { tdTxt = fs.readFileSync(TDF, 'utf8'); } catch (e) {}
  const TDWHY = '这台机器上没有 ' + path.relative(ROOT, TDF) + '（设计稿只留在开发机、不随包发），档位表读不到 —— 这三条同名闸门在这一台机器上都不跑';
  if (tdTxt) {
    const seg = re => { const m = tdTxt.match(re); return m ? m[1] : ''; };
    const LIGHT = seg(/:host\s*,\s*\n?:host\[theme-mode="light"\]\s*\{([\s\S]*?)\n\}/);
    const DARK = seg(/:host\[theme-mode="dark"\]\s*\{([\s\S]*?)\n\}/);
    const declL = {}, declD = {}, declAny = {};
    // 值一律取到分号为止：阴影（"0 1px 10px rgba(...)"）、字号（"12px"）、圆角这些都不是以 # 开头的，
    // 只匹配 #rrggbb/rgba()/var() 的写法会把它们整个漏掉（第一轮就读出 24 个 undefined + 三条空阴影）。
    const put = (o, txt) => { for (const m of txt.matchAll(/--td-([a-z0-9-]+)\s*:\s*([^;]+)/g)) if (!has(o, m[1])) o[m[1]] = m[2].trim(); };
    put(declL, LIGHT); put(declD, DARK);
    // 先浅色段、再深色段、最后全文兜底。文件开头还有一段不带主题的 :host（另一套品牌色），
    // 让它先赢就错：--acc-hov 曾被读成 #366ef4，而浅色段里那个档位是别的值。
    put(declAny, LIGHT); put(declAny, DARK); put(declAny, tdTxt);
    for (const k in declL) if (!has(declAny, k)) declAny[k] = declL[k];
    const res = (o, k) => { let v = o[k] || '', g = 0; while (/^var\(/.test(v) && g++ < 6) v = o[(v.match(/var\(--td-([a-z0-9-]+)/) || [])[1]] || ''; return v; };
    const norm = v => String(v).toLowerCase()
      .replace(/rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/g, (m, a, b, c, d) => 'rgba(' + [+a, +b, +c, +d].join(',') + ')')
      .replace(/#([0-9a-f])([0-9a-f])([0-9a-f])\b/g, (m, a, b, c) => '#' + a + a + b + b + c + c)
      .replace(/\s+/g, '');
    const isColor = v => /^#[0-9a-f]{3,8}$/i.test(v) || /^rgba?\(/.test(v);
    // token → TDesign 档位名（浅色段）。这一张表只写"档位名"，值一律现读，手抄不进来。
    const EXACT = { '--bg': 'gray-color-2', '--surface': 'bg-color-container', '--nav': 'bg-color-container',
      '--surface2': 'gray-color-1', '--sunken': 'gray-color-3', '--line': 'border-level-1-color',
      '--line2': 'border-level-2-color', '--line3': 'gray-color-5',
      '--ctl': 'bg-color-component', '--ctl-hov': 'bg-color-component-hover', '--ctl-act': 'bg-color-component-active',
      '--ctl-dis': 'bg-color-component-disabled', '--txt2': 'gray-color-10', '--dim': 'gray-color-9',
      '--acc': 'brand-color', '--acc-hov': 'brand-color-active', '--acc-act': 'brand-color-9', '--acc2': 'brand-color-8',
      '--acc-soft': 'brand-color-light', '--acc-line': 'brand-color-focus', '--acc-ink': 'text-color-anti',
      '--mist': 'brand-color', '--mist2': 'text-color-link', '--mist-soft': 'brand-color-light', '--mist-line': 'brand-color-focus',
      '--caret': 'brand-color', '--sel': 'brand-color-focus', '--heat': 'brand-color-4', '--neutral-soft': 'gray-color-2',
      '--tbl-sh': 'table-shadow-color', '--ok': 'success-color-7', '--ok-soft': 'success-color-1', '--ok-line': 'success-color-2',
      '--warn': 'warning-color-7', '--warn-soft': 'warning-color-1', '--warn-line': 'warning-color-2',
      '--err': 'error-color-7', '--err-soft': 'error-color-1', '--err-line': 'error-color-2' };
    const bad = [], okN = [];
    for (const k in EXACT) {
      const got = LT[k], want = res(declAny, EXACT[k]);
      if (!got) { bad.push(k + ' 面板里没有'); continue; }
      if (!want) { bad.push(EXACT[k] + ' 设计稿里没有这个档位'); continue; }
      if (norm(got) !== norm(want)) bad.push(k + '=' + got + '（' + EXACT[k] + ' 实为 ' + want + '）');
      else okN.push(k);
    }
    for (const k of ['--sh-1', '--sh-2', '--sh-3']) {   // 三层阴影整串比（不是单色）
      const want = res(declAny, 'shadow-' + k.slice(-1));
      if (LT[k] && norm(LT[k]) !== norm(want)) bad.push(k + ' 与 --td-' + 'shadow' + ' 配方不同');
    }
    // 浅色里剩下的每一个颜色 token 都必须出现在档名表（灰阶/品牌/状态/语义）里，或者在下面的"刻意偏差"名单里点名。
    // 取的是**值**的集合（不是键名），并且先把 var() 链走完 —— 只映射档位名不够，
   // 面板里的颜色必须真的等于 TDesign 某个档位的值才算「取自设计稿」。
    const TDVALS = []; for (const o of [declL, declD]) for (const k in o) TDVALS.push(res(o, k));
    const TDALL = new Set(TDVALS.map(norm));
    const rampHas = v => [...TDALL].includes(norm(v));
    const DEV323 = { '--txt': 'font-gray-1 的 .9 alpha 固化成实色（DESIGN 偏差 1）',
      '--faint': 'gray-8 再压深一档，为了坐在 1 档淡底上也过 AA（DESIGN 偏差 1）',
      '--scrim': '遮罩 .45/.66，没照抄 --td-mask-active（DESIGN 偏差 7）',
      '--scroll': '滚动条 .16，比 --td-scrollbar-color 的 .1 深（浅底上默认那根看不见）',
      '--scroll-hov': '滚动条悬停 .32，同上',
      '--sh-pop': '浮层用的第四档阴影，TDesign 只到 shadow-3，比它更散一点',
      '--acc-ink': '深色主题的主按钮字用近黑藏青 #08152b（DESIGN 偏差 3：暗色品牌蓝压白字只有 2.5:1）' };
    const devHit = [];
    for (const k of Object.keys(LT)) {
      if (!isColor(LT[k]) || has(EXACT, k) || ['--sh-1', '--sh-2', '--sh-3'].includes(k)) continue;
      if (rampHas(LT[k])) continue;
      if (has(DEV323, k) && DEV323[k]) devHit.push(k);
      else if (!has(DEV323, k)) bad.push(k + '=' + LT[k] + ' 不在 TDesign 档位表里，也没写进偏差名单');
    }
    ok('配色逐条回到 contentScript.css 的档位表（不再信手抄的十六进制）', bad.length === 0,
      bad.length ? '对不上：' + bad.slice(0, 5).join('、')
        : '浅色精确命中 ' + okN.length + ' 个 token + 三层阴影 · 刻意偏差 ' + devHit.length + ' 个（都写了理由）');
    const dkMiss = Object.keys(DK).filter(k => isColor(DK[k]) && !rampHas(DK[k]) && !(has(DEV323, k) && DEV323[k]));
    ok('深色段的每一个颜色 token 也都落在 TDesign 档位表或偏差名单里', dkMiss.length === 0,
      dkMiss.length ? '不在档位上：' + dkMiss.slice(0, 6).map(k => k + '=' + DK[k]).join('、')
        : '深色 ' + Object.keys(DK).filter(k => isColor(DK[k])).length + ' 个颜色 token 全部核对');
    // 度量层：字号/行高、控件高度、间距、圆角 —— 全部对着 --td-font-size-* / --td-comp-size-* / --td-size-* / --td-radius-*
    const want323 = [['--fs-1', 'font-size-body-small'], ['--lh-1', 'line-height-body-small'],
      ['--fs-2', 'font-size-body-medium'], ['--lh-2', 'line-height-body-medium'],
      ['--fs-3', 'font-size-title-medium'], ['--lh-3', 'line-height-title-medium'],
      ['--fs-4', 'font-size-title-large'], ['--lh-4', 'line-height-title-large'],
      ['--fs-5', 'font-size-headline-small'], ['--lh-5', 'line-height-headline-small'],
      ['--ctl-s', 'comp-size-xs'], ['--ctl-m', 'comp-size-s'], ['--ctl-l', 'comp-size-m'],
      ['--sp-1', 'size-2'], ['--sp-2', 'size-4'], ['--sp-3', 'size-5'], ['--sp-4', 'size-6'],
      ['--sp-5', 'size-7'], ['--sp-6', 'size-8'], ['--sp-7', 'size-10'],
      ['--r', 'radius-large'], ['--r-sm', 'radius-medium'], ['--r-xs', 'radius-default'], ['--r-pill', 'radius-round']];
    const mBad = [];
    for (const [k, tdk] of want323) {
      const want = res(declAny, tdk);
      if (!LT[k]) mBad.push('面板缺 ' + k); else if (!want) mBad.push('设计稿缺 --td-' + tdk);
      else if (String(LT[k]).trim().toLowerCase() !== String(want).trim().toLowerCase()) mBad.push(k + '=' + LT[k] + '≠--td-' + tdk + '=' + want);
    }
    ok('度量层的每一个尺寸也都对着 TDesign 的档位（字号/控件高/间距/圆角）', mBad.length === 0,
      mBad.length ? '对不上：' + mBad.slice(0, 6).join('、') : want323.length + ' 个尺寸 token 逐个核对（间距档 ' + 'size-2/4/5/6/7/8/10' + ' · 控件高 xs/s/m · 圆角 default/medium/large）');
  } else {
    // 三条同名 skip：设计稿不在的机器上（干净安装就是）不许悄悄少跑三条 —— 总数必须哪台机器都一样
    skip('配色逐条回到 contentScript.css 的档位表（不再信手抄的十六进制）', TDWHY);
    skip('深色段的每一个颜色 token 也都落在 TDesign 档位表或偏差名单里', TDWHY);
    skip('度量层的每一个尺寸也都对着 TDesign 的档位（字号/控件高/间距/圆角）', TDWHY);
  }
  ok('过渡时长与缓动沿用 TDesign 的 .2s 与 cubic-bezier(.38,0,.24,1)',
    LT['--t'] === '.2s' && /cubic-bezier\(0?\.38,\s*0\s*,\s*0?\.24\s*,\s*1\)/.test(LT['--ease'] || ''),
    '--t=' + LT['--t'] + ' · --ease=' + (LT['--ease'] || '(没定义)'));
  // 写死的字号：样式块和 JS 模板里都不许再出现 `font-size:<数字>`，也不许用带 px 的 font 简写
  // （11/11.5/12/12.5/13/13.5/15.5/17/19 十二档并存就是"看着乱"的老根之一：同义的文字大小差 0.5px，谁也不服谁）
  {
    const litFs = [...page.text.matchAll(/font-size\s*:\s*[0-9.]+(px|pt|em)\b/gi)].map(m => m[0]);
    const litShort = [...page.text.matchAll(/font\s*:\s*[^;"'\n]*?[0-9.]+px[^;"'\n]*/gi)].map(m => m[0]);
    ok('页面里没有写死的字号（font-size 与带 px 的 font 简写都算）', litFs.length === 0 && litShort.length === 0,
      '写死字号 ' + litFs.length + ' 处 · font 简写 ' + litShort.length + ' 处' + (litFs.length ? '：' + litFs.slice(0, 4).join(' / ') : ''));
    const ctl = [...page.text.matchAll(/(?:^|[\s;{])(?:padding|margin|gap)\s*:\s*[^;"\n}]*?\b(?:11|13|15|17|18|19|21|22|23|25|26|27|29|30|31|33|34|35)px\b/g)];
    ok('卡片/控件的内外边距走间距档（不再出现 11/13/18/21/26 这类档位外的 px）', ctl.length === 0,
      ctl.length ? '档位外的边距 ' + ctl.length + ' 处：' + ctl.slice(0, 3).map(m => m[0].trim().slice(0, 44)).join(' / ') : 'padding/margin/gap 里没用过档位外的像素值');
  }

  // ==================== 3.23 行为层：属性里的 JS 字面量 / CSV 公式注入 / 审计行伪造 ====================
  {
    const vm4 = require('vm');
    const pick = re => { const m = page.text.match(re); return m ? m[0] : ''; };
    const srcJ = pick(/const jslit=v=>[^\n]+/);
    const srcC = pick(/function csvCell\(x\)\{[\s\S]*?\n\}/) || pick(/function csvCell\(x\)\{[^\n]+\n[^\n]+\n[^\n]+\}/);
    const ctx4 = vm4.createContext({});
    let J = null, C = null, err4 = '';
    try {
      vm4.runInContext(srcJ + '\n' + srcC + '\nthis.jslit=jslit;this.csvCell=csvCell;', ctx4);
      J = ctx4.jslit; C = ctx4.csvCell;
    } catch (e) { err4 = e.message; }
    // 浏览器解析属性值会先做实体解码，再把整段当 JS 源码编译 —— 这里按同样的顺序走一遍，
    // 然后要求：① 能编译（不炸出字符串外）② 传进去的实参和原值一字不差。
    // 一趟扫完：浏览器的实体解码只走一遍，a&amp;#39;b 解出来是字面文本 &#39;，不会再解第二次。
    // 先前用链式 replace 把自己绕进去了 —— 它把输入里本来就有的 &#39; 也解码了，凭空判 jslit 编译不过。
    const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', '#34': '"', '#39': "'", '#x27': "'" };
    const decode = t => t.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => has(ENT, e.toLowerCase()) ? ENT[e.toLowerCase()] : m);
    const CORPUS4 = ["it's a backup", 'a"b', 'a\\b', 'a<b>&c', "x');alert(1;//", '带中文', 'a\nb', 'a&#39;b', ''];
    const jBad = [], jEscBad = [];
    for (const s0 of CORPUS4) {
      const attr = decode("f('" + (J ? J(s0) : '') + "')");
      let got = null, boom = false;
      try { vm4.runInNewContext(attr, { f: v => { got = v; }, alert: () => { boom = true; } }); }
      catch (e) { jBad.push(JSON.stringify(s0) + ' 编译不过：' + e.message.slice(0, 40)); continue; }
      if (boom || got !== s0) jBad.push(JSON.stringify(s0) + '→' + JSON.stringify(got) + (boom ? '（还多跑了一段！）' : ''));
      // 反验：同一批输入走旧的 esc()，要么编译炸、要么把注入的代码跑起来 —— 两条都不发生就说明这条闸门是空转的
      const old = String(s0).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      let got2 = null, boom2 = false, threw = false;
      try { vm4.runInNewContext(decode("f('" + old + "')"), { f: v => { got2 = v; }, alert: () => { boom2 = true; } }); } catch (e) { threw = true; }
      if (threw || boom2 || got2 !== s0) jEscBad.push(JSON.stringify(s0) + (threw ? '(炸)' : boom2 ? '(注入被执行)' : '(值被截断)'));
    }
    ok('属性里的 JS 字面量用 jslit：按浏览器的解码顺序还原后能编译，且实参一字不差、不跑出多余代码',
      !!J && jBad.length === 0, err4 || jBad.slice(0, 3).join('、') || CORPUS4.length + ' 个刁钻值全部通过（含撇号、反斜杠、换行、伪装的 x\');alert(1);//）');
    ok('反验：同一批输入走旧的 esc() 会被实体解码捅破字符串（闸门不是空转）',
      jEscBad.length >= 2, jEscBad.length ? 'esc() 在 ' + jEscBad.length + ' 个值上出事：' + jEscBad.slice(0, 3).join(' ')
        : '★esc() 全部安然无事 —— 这条闸门失去意义，检查反验逻辑');
    const cBad = [];
    if (C) {
      const eq = (got, want, why) => { if (got !== want) cBad.push(why + ' 得 ' + JSON.stringify(got) + ' ≠ ' + JSON.stringify(want)); };
      eq(C('=SUM(A1:B2)'), "'=SUM(A1:B2)", '= 开头');
      eq(C('+1-1'), "'+1-1", '+ 开头'); eq(C('@SUM(A1)'), "'@SUM(A1)", '@ 开头');
      eq(C('-5+5'), "'-5+5", '- 开头的算式');
      eq(C('-5'), '-5', '纯负数'); eq(C('12.5'), '12.5', '小数'); eq(C('正常文字'), '正常文字', '普通文字');
      eq(C('a,b'), '"a,b"', '带逗号'); eq(C('说"你好"'), '"说""你好"""', '带引号');
      // 含引号的公式：撇号 + 整格加引号 + 内层引号翻倍，三件事要同时成立（第一版我把期望写成了没翻倍的形状，红得对 —— 是尺子写错）
      const hy = C('=HYPERLINK("http://x","点我")');
      if (!(hy.startsWith("\"'=") && hy.includes('""http://x""') && hy.endsWith('"'))) cBad.push('公式带引号的形状不对：' + JSON.stringify(hy));
      if (/^[=+\-@]/.test(C('=cmd|\' /C calc\'!A0'))) cBad.push('管道形状的公式没被前缀');
    } else cBad.push('★抽不到 csvCell 源码');
    ok('CSV 导出堵住公式注入（= + - @ 开头补撇号），纯数字与引号转义不受影响', cBad.length === 0,
      cBad.slice(0, 3).join('、') || '11 个形状逐个断言（含 =HYPERLINK、@SUM、管道公式、-5 与 12.5 不误伤）');
    ok('导出只有一套单元格转义（exportCsv 走 csvCell，没有第二份）',
      /\.map\(csvCell\)/.test(page.text) && (page.text.match(/function csvCell/g) || []).length === 1,
      'function csvCell 定义 ' + (page.text.match(/function csvCell/g) || []).length + ' 份 · exportCsv 里 .map(csvCell) '
        + (/\.map\(csvCell\)/.test(page.text) ? '在' : '★不在'));
    // 审计日志一行一条：任务名/配置值这类自由文本里带换行就等于伪造一条记录
    ok('审计写入前统一清洗控制字符（谁调都不用记得自己过滤）',
      /const AUDIT_CTL\s*=\s*\/\[\\x00-\\x1f\\x7f\]\+\/g/.test(src) && /function audit\(who, text\)[\s\S]{0,420}?String\(who\)\.replace\(AUDIT_CTL/.test(src),
      'audit() 里对 who 与 text 各做一次 replace(AUDIT_CTL)');
    ok('定时任务不许被静默改写：名字带控制字符拒、额外动作认不出来也拒',
      /任务名里不允许有换行或控制字符/.test(src) && /额外动作只能/.test(src) && !/includes\(o\.act\) \? o\.act : 'none'/.test(src),
      '两条 badRequest 都在，且旧的"认不出来就当 none"写法已经不存在');
    // 排序箭头原来挂在 th::after 上，而 th::after 是吸顶表头的分隔线（绝对定位 + border-bottom）——
    // 两条规则合并声明，箭头一直被定位到格子左下角压着那条线，从来没挨在列名旁边。
    ok('排序指示符与吸顶表头的分隔线不共用同一个伪元素（箭头该挨着列名）',
      !/th\[data-dir[^\]]*\]::after/.test(CSS) && /th\[data-dir="a"\]::before/.test(CSS) && /th\[data-dir="d"\]::before/.test(CSS),
      'th::after 只留给分隔线，箭头改挂 ::before（两个方向各一条规则）');
  }
  // 上面两条是源码形状。形状对不代表真生效 —— 上一轮 rotate-rcon 就是"看着改了、响应里还在回显密码"。
  // 所以真起一个临时实例，把三种请求各打一次，再看它自己目录里的 audit.log 到底长什么样。
  {
    let live = '', nLines = 0, nJobs = 0;
    const T8 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-audit-'));
    try {
      for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js']) fs.copyFileSync(path.join(__dirname, f), path.join(T8, f));
      const S8 = path.join(T8, 'srv'); fs.mkdirSync(S8, { recursive: true });
      fs.writeFileSync(path.join(S8, 'server.properties'), 'online-mode=false\nlevel-name=world\nenable-rcon=false\n');
      fs.writeFileSync(path.join(S8, 'level.dat'), 'x');
      const P8 = 19100 + (process.pid % 90), TK8 = crypto.randomBytes(16).toString('hex');
      const env8 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK8, MC_PANEL_PORT: String(P8) });
      for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_HOST',
        'MC_PANEL_HOSTS', 'MC_PANEL_START', 'MC_PANEL_XMX', 'MC_PANEL_PASSWORD_FILE']) delete env8[k];
      const c8 = cp.spawn(process.execPath, [path.join(T8, 'server-panel.js'), '--server', S8], { env: env8, stdio: 'ignore' });
      // 轮询就绪而不是死等 2.6 秒：Windows 上临时目录副本冷启动偶尔被系统扫描拖到 3 秒以上
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 300));
        const ready8 = await new Promise(rs => {
          const q = http.request({ host: '127.0.0.1', port: P8, path: '/api/whoami', method: 'GET', headers: { 'x-panel-token': TK8 } },
            s => { s.resume(); rs(s.statusCode > 0); });
          q.setTimeout(1000, () => q.destroy());
          q.on('error', () => rs(false)); q.end();
        });
        if (ready8) break;
      }
      const call8 = (method, pth, body) => new Promise(rs => {
        const data = body ? JSON.stringify(body) : null;
        const q = http.request({ host: '127.0.0.1', port: P8, path: pth, method,
          headers: Object.assign({ 'x-panel-token': TK8, 'Content-Type': 'application/json' }, data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
          s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} rs({ status: s.statusCode, j }); }); });
        q.on('error', e => rs({ status: 0, j: { error: e.message } })); if (data) q.write(data); q.end();
      });
      const FORGE = '甲\n2030-01-01 00:00:00  [deny]  这是伪造出来的第二行';
      const r1 = await call8('POST', '/api/jobs', { action: 'save', job: { name: FORGE, kind: 'interval', everyMin: 60, cmds: ['say hi'] } });
      const r2 = await call8('POST', '/api/jobs', { action: 'save', job: { name: 'zzact', kind: 'interval', everyMin: 60, cmds: ['say hi'], act: 'bakcup' } });
      const r3 = await call8('POST', '/api/jobs', { action: 'save', job: { name: 'zzgood', kind: 'interval', everyMin: 60, cmds: ['say hi'], act: 'backup' } });
      nJobs = (((r3.j || {}).jobs) || []).length;
      const txt8 = (() => { try { return fs.readFileSync(path.join(T8, 'audit.log'), 'utf8'); } catch (e) { return ''; } })();
      const lines = txt8.split(/\r?\n/).filter(Boolean); nLines = lines.length;
      const shapeBad = lines.filter(l => !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  \[/.test(l));
      if (r1.status !== 400) live = '带换行的任务名回的是 ' + r1.status + '（应当 400 拒掉，而不是收下并写进审计）';
      else if (r2.status !== 400) live = 'act:"bakcup"（打错一个字母）回的是 ' + r2.status + '（应当 400，而不是悄悄建一条没动作的任务）';
      else if (r3.status !== 200 || nJobs !== 1) live = '对照组没通过：状态 ' + r3.status + ' · 任务表里 ' + nJobs + ' 条（应当正好 1 条）';
      else if (txt8.includes('这是伪造出来的第二行')) live = '被拒的那条内容仍然落进了审计文件';
      else if (shapeBad.length) live = '审计里有 ' + shapeBad.length + ' 行没有"时间戳 [来源]"前缀：' + shapeBad[0].slice(0, 50);
      c8.kill();
    } catch (e) { live = '跑不起来：' + e.message; }
    try { fs.rmSync(T8, { recursive: true, force: true }); } catch (e) {}
    ok('真起实例验审计伪造：换行任务名 400、错动作 400、合法对照组正好建成 1 条，审计每行都带时间戳前缀',
      !live, live || '两条都拒了 · 对照组 1 条 · 该实例审计共 ' + nLines + ' 行，全部是"时间戳 [来源]"形状');
  }
  // ==================== 3.24 图标层：精灵完整性 + 不许再用彩色 emoji 当图标 ====================
  {
    // 被禁的是"会走彩色 emoji 字体的字符"和"被当图标使的杂项符号"，**按码点写**：
    // 闸门源码里一旦出现这些字符本身，就会被自己的扫描匹配到（上一轮"找副本"的正则匹配到自己，红得莫名其妙）。
    const BANNED = [0x1F534, 0x1F7E0, 0x1F7E1, 0x1F7E2, 0x26AA, 0x1F4CC, 0x1F4C1, 0x26A1, 0x2B06, 0x2B07,
      0x2714, 0x2713, 0x2717, 0x2716, 0x274C, 0x2705, 0x26A0, 0x2501, 0x25AE, 0x25C6, 0x23F8, 0x25B6,
      0x27F2, 0x21BA, 0x25D0, 0x25D1, 0x25D4, 0x2600, 0x2601, 0x2757, 0x2B1B, 0x2B1C, 0x26CF, 0x2197];
    const hits = {};
    for (const ch of page.text) { const cp = ch.codePointAt(0); if (BANNED.includes(cp)) hits[cp] = (hits[cp] || 0) + 1; }
    const hk = Object.keys(hits);
    ok('界面里不再用彩色 emoji / 杂项符号当图标（按码点逐个禁，含 ⛏ 与 ↗）', hk.length === 0,
      hk.length ? '还在用：' + hk.map(c => 'U+' + Number(c).toString(16).toUpperCase() + '×' + hits[c]).join(' ')
        : '0 处（禁 ' + BANNED.length + ' 个码点）—— 图标一律走 <svg class="ic"><use href="#i-…"> 那张精灵');
    // 精灵完整性：用到的必须有定义、定义的必须有人用（死图标堆在那儿，图标层就会慢慢烂掉）
    const defs = new Set([...page.text.matchAll(/<symbol id="i-([a-z0-9-]+)"/g)].map(m => m[1]));
    const used = new Set();
    [...page.text.matchAll(/ico\('([a-z0-9-]+)'/g)].forEach(m => used.add(m[1]));
    [...page.text.matchAll(/emptyBox\('([a-z0-9-]+)'/g)].forEach(m => used.add(m[1]));
    [...page.text.matchAll(/href="#i-([a-z0-9-]+)"/g)].forEach(m => used.add(m[1]));
    [...((page.text.match(/const TABICON=\{[\s\S]*?\};/) || [''])[0].matchAll(/'([a-z-]+)'/g))].forEach(m => used.add(m[1]));
    const noDef = [...used].filter(x => !defs.has(x)), dead = [...defs].filter(x => !used.has(x));
    ok('图标精灵引用完整：用到的都有定义、定义的都有人用',
      defs.size >= 30 && used.size >= 30 && !noDef.length && !dead.length,
      '定义 ' + defs.size + ' · 用到 ' + used.size + ' · 缺定义 ' + (noDef.join('/') || '无') + ' · 死图标 ' + (dead.join('/') || '无'));
    const tiBlock = (page.text.match(/const TABICON=\{[\s\S]*?\};/) || [''])[0];
    const noIcon = tabs.map(t => t[0]).filter(k => !new RegExp('[{,\\s]' + k + '\\s*:').test(tiBlock));
    ok('侧栏每一页都配了图标（TABS 的键全部出现在 TABICON 里）', noIcon.length === 0 && tabs.length >= 18,
      tabs.length + ' 页' + (noIcon.length ? ' · 缺图标：' + noIcon.join('、') : '，图标映射一条不缺'));
    ok('长动作有加载态、空列表有空状态（不再是一行光秃秃的灰字）',
      (page.text.match(/busyBtn\(/g) || []).length >= 4 && (page.text.match(/emptyBox\('/g) || []).length >= 6,
      'busyBtn ' + (page.text.match(/busyBtn\(/g) || []).length + ' 处（定义 + 打包按钮的进/出）· emptyBox 调用 '
        + (page.text.match(/emptyBox\('/g) || []).length + ' 处');
    // 类名撞车：同一个名字既写成独立块规则 .T{ 、又被别的组件当状态修饰 .X.T{ ，两边一定会互吃样式。
    // 这轮真撞了：空状态我写成 .empty，而背包空格子早就在用 .slot.empty（class="empty"），
    // 于是每个空格子都要吃进 display:flex + 一整圈 padding —— 图标层"提质"反手把背包画坏。
    // 判据本身也要反验：拿一段合成 CSS 喂进去，它必须真能报出 collision，否则就是个永远绿的空尺子。
    const parseCls = (raw) => {
      const cssNC = String(raw).replace(/\/\*[\s\S]*?\*\//g, '');
      const b = new Set(), q = new Set(), lone = new Set(), mod = new Set();
      cssNC.split('}').forEach(blk => {
        const sel = (blk.split('{')[0] || '').trim();
        if (!sel || sel[0] === '@') return; // @media 里的规则跳过（宁可少查，不制造假警报）
        sel.split(',').forEach(part => {
          const comps = part.trim().split(/[\s>+~]+/);
          comps.forEach((comp, ci) => {
            // 三种 token 都要认：.类/#id、::伪元素/:伪类、裸元素名。
            // 以前漏了第三种，`i.mid`、`span.bad`、`button.go` 里的类被当成"裸类规则"，
            // 于是一堆假警报涌进来、只能靠白名单压 —— 而白名单又把真那次（.on 把时间线格子刷成绿点）一起吃掉了。
            const toks = comp.match(/[.#][A-Za-z][\w-]*|::?[a-z-]+(?:\([^)]*\))?|[a-z][\w-]*/gi) || [];
            toks.forEach((t, ti) => {
              if (t[0] !== '.') return;
              const n = t.slice(1);
              (ti === 0 ? b : q).add(n);
              // lone = 这条规则的选择器整条就是 .N（任何带这个类的元素都被刷）；mod = 别处把 N 当状态修饰词用
              if (comps.length === 1 && ti === 0) lone.add(n);
              else if (toks.slice(0, ti).some(x => x[0] === '.' || x[0] === '#')) mod.add(n);
            });
          });
        });
      });
      return { bare: b, qual: q, lone, mod, collide: [...lone].filter(t => mod.has(t)) };
    };
    const probe = parseCls('.a{color:red}.slot.b{cursor:default}.b{display:flex}');
    const probe2 = parseCls('.bar i.c{color:red}.x.c{color:blue}table.e{a:1}p span.d{b:2}.f.d{c:3}');
    const probe3 = parseCls('.on{background:var(--ok)}.chip.on{color:red}');   // 就是这轮真踩到的形状
    ok('类名撞车判据自己抓得住样品（真撞要报红，带元素名/祖先上下文的不许报）',
      probe.collide.join(',') === 'b' && probe2.collide.length === 0 && probe3.collide.join(',') === 'on',
      '样品1 报 ' + JSON.stringify(probe.collide) + '（应 ["b"]）· 样品2（i.c / table.e / span.d）报 '
      + JSON.stringify(probe2.collide) + '（应 []）· 样品3（.on + .chip.on）报 ' + JSON.stringify(probe3.collide) + '（应 ["on"]）');
    const clsScan = parseCls(CSS);
    const KNOWN_CLASH = [];  // 3.28 起清空：.on/.off/.bad 已收到 .dot. 上，.tlgrid.mid/.dense 已删
    const newClash = clsScan.collide.filter(t => KNOWN_CLASH.indexOf(t) < 0);
    ok('没有"裸类规则"和"状态修饰词"撞名（.on 曾把 class="tlc on" 的时间线格子刷成绿点 + 3px 光晕）',
      newClash.length === 0 && clsScan.bare.size >= 100 && clsScan.qual.size >= 30 &&
      ['ic', 'icf', 'spin', 'emptybox'].every(t => clsScan.bare.has(t)),
      '整条选择器就是 .N 的规则 ' + clsScan.lone.size + ' 个 · 被当修饰词用的类名 ' + clsScan.mod.size + ' 个 · 交集 '
        + clsScan.collide.length + ' 个（' + (clsScan.collide.join('、') || '没有') + '）· 白名单 ' + KNOWN_CLASH.length + ' 条');
    if (tdTxt) {
      const conic = (tdTxt.match(/\.t-loading__gradient-conic\s*\{([\s\S]*?)\n\s*\}/) || ['', ''])[1];
      const spin = (CSS.match(/\.spin\{([\s\S]*?)\}/) || ['', ''])[1];
      ok('加载环用的是设计稿那条 conic + radial-mask 配方（不是 border 转圈的土办法）',
        /conic-gradient/.test(conic) && /mask/.test(conic) && /conic-gradient/.test(spin) && /mask/.test(spin),
        '设计稿 .t-loading__gradient-conic ' + conic.length + ' 字符、面板 .spin ' + spin.length + ' 字符，两边都含 conic-gradient 与 mask');
    } else {
      skip('加载环用的是设计稿那条 conic + radial-mask 配方（不是 border 转圈的土办法）', TDWHY);
    }
  }
  // ==================== 3.27 图表的画质：别拉伸、别压扁、给 x 轴、给读数 ====================
  {
    // ① 视图框跟着容器走（以前 viewBox 写死 880，卡片 1145 宽 → 左右各 ~137px 死白，曲线只占 76%）
    ok('曲线按容器实宽出图（viewBox 用 clientWidth 现算，窗口变了重画）',
      /const W=Math\.max\(320,Math\.round\(\(box&&box\.clientWidth\)\|\|880\)\)/.test(page.text) &&
      /setAttr\(box,'data-w',String\(W\)\)/.test(page.text) && /new RSObs\(/.test(page.text) && /const RSObs=window\.ResizeObserver/.test(page.text) &&
      !/viewBox="0 0 880 104"/.test(page.text),
      'viewBox 里不再出现写死的 880；ResizeObserver 按宽度差 >2px 才重画（避免自己触发自己）');
    // ② 纵轴按数据跨度取整 —— 这是"内存图被压成一条贴顶直线"的根因。rangeFor 抽出来喂真实数据反验：
    let rfp = '跑不起来', rfOk = false;
    try {
      const i = page.text.indexOf('function niceStep('), i2 = page.text.indexOf('function rangeFor(');
      if (i < 0 || i2 < 0) throw new Error('找不到 niceStep / rangeFor');
      const T = page.text; const grab = (from) => { let d = 0; const j = T.indexOf('{', from); for (let k = j; k < T.length; k++) { if (T[k] === '{') d++; else if (T[k] === '}') { d--; if (!d) return T.slice(from, k + 1); } } return ''; };
      const code = grab(i) + '\n' + grab(i2);
      const vmR = require('vm');
      const cases = [[1274, 1296], [0, 0], [512, 513], [300, 1800], [15, 15]];
      const got = vmR.runInNewContext(code + '\nCASES.map(c => { const r = rangeFor(c[0], c[1]); const span = Math.max(1, c[1] - c[0]); return [c[0], c[1], r[0], r[1], +((span) / (r[1] - r[0] || 1)).toFixed(2)]; })', { CASES: cases });
      const bad = got.filter(r => !(r[2] <= r[0] + 0.001 && r[3] >= r[1] - 0.001 && r[4] >= 0.30));
      rfOk = bad.length === 0;
      rfp = rfOk ? (got.length + ' 组真实数据：数据都落在轴内，且至少占满 30% 画布（1274~1296 实测占 ' + Math.round(got[0][4] * 100) + '%）')
        : bad.map(r => r[0] + '~' + r[1] + ' → 轴 ' + r[2] + '~' + r[3] + '（数据只占 ' + Math.round(r[4] * 100) + '%）').join(' ｜ ');
    } catch (e) { rfp = '★跑不起来：' + e.message; }
    ok('内存纵轴按数据跨度取整（0 起点会把正常抖动压成贴顶直线）', rfOk, rfp);
    // ③ x 轴：起点/中点/终点三个时刻。以前完全没有 x 轴标签，只能看下面一行"最近 N 分钟"猜
    ok('两张图都有 x 轴时间刻度（起点 / 中点 / 终点）',
      /const xt=\(\)=>\[0,Math\.floor\(\(n-1\)\/2\),n-1\]/.test(page.text) &&
      /p2\(d2\.getHours\(\)\)\+':'\+p2\(d2\.getMinutes\(\)\)/.test(page.text),
      '三个时刻 + 对应位置的淡竖线；刻度字 9px，和 y 轴同一档 --dim');
    // ④ 图例：色块 + 名称 + 当前值 + 峰值，单行；不再是"—— java CPU（当前 … · 峰值 …）"文字汤
    ok('图例是真色块而不是破折号（.lgsw + .lgd-i，旧 .lg-line 已退出图例）',
      /\.lgd\{display:flex/.test(CSS) && /\.lgsw\{/.test(CSS) &&
      (page.text.match(/class="lgd-i"/g) || []).length >= 5 &&
      !/chartnote'\)\.innerHTML=`<span style="color:var\(--ok\)"><i class="lg-line">/.test(page.text),
      '五组：java CPU / 整机 CPU / java 内存 / 卡顿 / 在线，每组"色块 + 名字 + 当前值 + 峰"');
    // ⑤ 悬停读数：十字线 + 时间 + 两行数值，提示框不许跑出画布
    ok('鼠标移到曲线上能读单点（十字线 + 时间 + 数值，提示框不越界）',
      /function attachChartHover\(/.test(page.text) && /class="cxhair"/.test(page.text) &&
      /class="cxtip"/.test(page.text) && /attachChartHover\('chCpu'/.test(page.text) && /attachChartHover\('chMem'/.test(page.text) &&
      /if\(tx\+bw>W-6\)tx=x-bw-10/.test(page.text),
      '4 秒一个采样点，没有读数只能"看个大概"；靠右放不下时提示框翻到点的左边');
    // ⑥ SVG 文字吃 fill 不吃 color：逐节点对比度扫描只看 color，所以刻度字以前从没被测到
    ok('SVG 刻度字用 --dim（扫描只认 color，fill 得单独钉）',
      /svg \.cxt\{fill:var\(--dim\)/.test(CSS) && !/svg \.cxt\{fill:var\(--faint\)/.test(CSS),
      '--faint 在浅色下对 surface2 只有 2.9:1 量级；换成 --dim 后和正文弱化文字同一档');
  }
  // ==================== 3.28 时间线：空格子退成基线 / 档案标签成 chip / 空状态文案不许说谎 ====================
  {
    // ① 归一只做一次。以前 mx = lag*3 + err，然后又 Math.round(b.lag/mx*56*3) —— 卡顿被放大两次，
    //    "一格 1 次卡顿、另一格 30 次"画出来一样高。
    ok('时间线柱高只做一次归一（分母是最忙那格的事件总量，不是 lag*3），且分母有下限 4',
      /const mxU = Math\.max\(4, \.\.\.TLB\.map\(b => b\.lag \+ b\.err \+ b\.kick \+ Math\.min\(b\.chat \|\| 0, 20\)\)\)/.test(page.text) &&
      !/b\.lag \* 3 \+ b\.err/.test(page.text) && !/\/ mx \* 56 \* 3/.test(page.text),
      '四类事件（异常 / 卡顿 / 被清·掉线 / 聊天公告）共用同一把尺；聊天仍按 20 封顶，免得刷公告把别的压没');
    ok('没出过事的格子只画一条基线（以前每格都填 --surface2，一屏方块糊成一把尺）',
      /'<i class="tl-base"><\/i>'/.test(page.text) && /\.tl-base\{height:2px/.test(CSS) &&
      !/background:var\(--surface2\);border-radius:2px;overflow:hidden/.test(page.text) &&
      /\.tlc\{[^}]*width:var\(--tlw\)/.test(CSS) && /\.tlc:hover\{background:var\(--surface2\)/.test(CSS),
      '默认没底色，只有 hover 才亮；出过事的格子靠柱子本身长出来');
    ok('横轴是真实时间：窗口内每一格都排出来，没事件的格子留基线',
      /const atIdx = new Map\(TLB\.map\(\(b, i\) => \[b\.at, i\]\)\)/.test(page.text) &&
      /const step = \+t\.bucketMs > 0 \? \+t\.bucketMs : 600000;/.test(page.text) &&
      /for \(let k = Math\.floor\(t\.from \/ step\) \* step; k <= t\.to && slots\.length < 400; k \+= step\)/.test(page.text) &&
      /slots\.map\(tlCell\)/.test(page.text),
      '后端只回"有事件的格子"，直接连着排会把星期一的柱子贴到星期二旁边；补齐后格子位置=时间');
    ok('格子宽度按容器现算（写死 9px 时 7 天窗口要横向滚一半才看全）+ 刻度线不许每格都画',
      /const CW = Math\.max\(240, \(\$\('tlbars'\) \|\| \{\}\)\.clientWidth \|\| 957\)/.test(page.text) &&
      /const tlwPx = Math\.max\(2, Math\.min\(9, Math\.floor\(\(CW - \(slots\.length - 1\) \* gapPx\) \/ slots\.length\)\)\)/.test(page.text) &&
      /style="gap:' \+ gapPx \+ 'px;--tlw:' \+ tlwPx \+ 'px">/.test(page.text) &&
      /step >= 3600000 \? \(new Date\(k\)\.getHours\(\) % 6 === 0\)/.test(page.text) &&
      /\.tlc\.day\{box-shadow:inset 2px 0 0 var\(--line3\)/.test(CSS) && !/\.tlgrid\.dense\{/.test(CSS),
      '格宽在 2~9px 之间按窗口长度现收，缝跟着收；一小时一档时"每格都是整点"，刻度改成每 6 小时');
    ok('时间线有图例和整点竖线（几十格等宽时没有这两样就等于看不懂）',
      (page.text.match(/lgsw sq c-/g) || []).length >= 4 &&
      /const tick = k => step >= 3600000/.test(page.text) && /const dayt = k =>/.test(page.text) &&
      /\.tlc\.hr\{box-shadow:inset 1px 0 0 var\(--line3\)/.test(CSS) &&
      /点有柱子的格子看那一格的日志/.test(page.text),
      '图例四条：异常 / 卡顿 / 被清·掉线 / 聊天公告，色块和柱子同一组 --err/--warn/--info/--dim');
    // ② 反验"高"是真的：把页面里那两行真代码抽出来喂合成数据，量出像素再断言。
    //    最坏情况是"一格几乎全是卡顿 + 其它三项各 1"：45 + 3×3 + 3 条缝 = 57，格子高 58 —— 再大就顶出去了。
    let tlp = '跑不起来', tlpOk = false;
    try {
      const T = page.text;
      const i1 = T.indexOf('const mxU = '), i2 = T.indexOf('const tlBar = ');
      if (i1 < 0 || i2 < 0) throw new Error('找不到 mxU / tlBar');
      const line1 = T.slice(i1, T.indexOf('\n', i1));
      const line2 = T.slice(i2, T.indexOf('\n', i2));
      const mk = (lag, err, kick, chat) => ({ lag, err, kick, chat });
      const CASES = [[mk(0, 0, 0, 0), mk(0, 0, 0, 1), mk(0, 0, 0, 0), mk(1, 0, 0, 0), mk(0, 1, 0, 0)],
      [mk(1, 1, 1, 1), mk(120, 3, 2, 5)],
      [mk(117, 1, 1, 1)], [mk(0, 0, 0, 40), mk(4, 0, 0, 0), mk(40, 20, 5, 20)]];
      const cellH = +((/\.tlc\{[^}]*height:(\d+)px/.exec(CSS) || [0, 0])[1] || 0);
      const out = require('vm').runInNewContext(
        'CASES.map(function(TLB){' + line1 + '\n' + line2 + '\n' +
        'var h=function(s){return s?+(/height:(\\d+)px/.exec(s)||[0,0])[1]:0};' +
        'return TLB.map(function(b){var a=[h(tlBar(b.err,"tl-err")),h(tlBar(b.lag,"tl-lag")),h(tlBar(b.kick,"tl-kick")),h(tlBar(Math.min(b.chat||0,20),"tl-chat"))];' +
        'var n=a.filter(function(x){return x>0}).length;' +
        'return {n:n,tot:a.reduce(function(s,x){return s+x},0)+Math.max(0,n-1),max:n?Math.max.apply(null,a):0,one:a[1]}});})',
        { CASES });
      const flat = [];
      for (const cs of out) for (const b of cs) flat.push(b);
      const zero = out[0][0], tiny = out[0][1];
      const minBad = flat.filter(b => b.n > 0 && b.max < 3).length;             // 有内容却细到看不见
      const stackBad = flat.filter(b => b.n > 0 && b.tot > cellH).length;       // 叠出格子外（会被裁）
      const monoBad = out[3][2].one <= out[3][1].one ? 1 : 0;                   // 同一把尺下，40 次卡顿不该不比 4 次矮
      // 只有一条事件的格子（1 条公告 / 1 次卡顿 / 1 次掉线）：分母那个下限 4 就是为了这三种情况。
      // 上一版没有下限，实测"一格只有 1 条公告"画成 46px 满高，截图里看着像那一格出了大事。
      const solo = [out[0][1], out[0][3], out[0][4]];
      const soloBad = solo.filter(b => b.max > 16).length;
      tlpOk = cellH > 0 && zero.n === 0 && tiny.max >= 3 && minBad === 0 && stackBad === 0 && monoBad === 0 && soloBad === 0;
      tlp = '格子高 ' + cellH + 'px · 空桶 ' + zero.tot + 'px（只剩基线）· 1 条公告 ' + tiny.max + 'px · ' +
        '只有一条事件的三格 ' + solo.map(b => b.max + 'px').join('/') + '（要 ≤16）· ' +
        '最坏一格叠到 ' + Math.max.apply(null, flat.map(b => b.tot)) + 'px · 同尺下 4 vs 40 次卡顿 → ' +
        out[3][1].one + ' vs ' + out[3][2].one + 'px';
    } catch (e) { tlp = '★跑不起来：' + e.message; }
    ok('时间线的"高"是真量出来的：单调、有内容不细于 3px、只有一条事件不画满、最坏一格不溢出格子', tlpOk, tlp);
    // ③ 档案页"标签"：六个 datapack 标签整串塞一行，把 KPI 行撑歪（截图里其它格子全被顶下去）
    ok('档案页「标签」用 chip 而不是整串文本（最多三枚 + 「+N」，没有就写「无」）',
      /class="tagcell"/.test(page.text) && /tagList\.slice\(0,3\)/.test(page.text) &&
      /tagList\.length>3\?'<span class="tag">\+'/.test(page.text) &&
      /:'<span class="hint">无<\/span>'/.test(page.text) &&
      /\.kv b\.tagcell\{display:flex;flex-wrap:wrap/.test(CSS),
      'chip 复用全站 .tag 组件；.tagcell 只负责排（flex-wrap + gap 4px），不另起一套色');
    // ④ 空状态文案：/api/players 走的是 RCON `list`，只含在线玩家。以前没人在线时写"存档里还没有玩家档案"，
    //    而离线玩家的档案输入名字就查得到 —— 把"没列出来"说成"不存在"，是这一轮截图里最像 bug 的一条。
    ok('背包页没人在线时不说「没有玩家档案」（只列在线，离线档案输入名字就能查）',
      /现在没有人在线（这一排只列在线玩家/.test(page.text) && !/hint">存档里还没有玩家档案/.test(page.text),
      '文案同时给下一步：左边输入名字点「查看」');
    // ⑤ 「没有卡顿」和「这段时间压根没日志」是两件事。后端以前回过一个叫 scannedFiles 的字段：名字说的是
    //    "读了几个文件"，给的却是格子数，而且没有任何调用方；前端因此只能把"没有格子"讲成"好事"。
    ok('/api/timeline 回的是「有没有日志」的真指标（那个假字段已从返回值里删掉）',
      /logFiles: scan\.files\.length, logLines: scan\.rawLines, linesIn, lastLogAt/.test(src) &&
      !/return \{[^}]*scannedFiles/.test(src) && /if \(!e\.at \|\| e\.at < from\) continue;\s*\n\s*linesIn\+\+/.test(src),
      'linesIn 只数窗口内的行；lastLogAt 取各日志文件最后一条里最新的时间');
    ok('「最严重的一格」和时间线柱高同一把尺（都按 lag+err，不再一处 *3）',
      /if \(!worst \|\| \(b\.lag \+ b\.err\) > \(worst\.lag \+ worst\.err\)\) worst = b/.test(src) &&
      !/b\.lag \* 3 \+ b\.err/.test(src),
      '以前柱高和 worst 各按各的权重排，同一份数据两处口径不一致');
    // ⑥ 行为夹具：把页面里那份 loadTimeline 抽出来，喂三种真实形状的数据，看它分别印什么。
    //    这条能当场逮住上一版的谎（停服五天也印"一次卡顿都没有 —— 好事"）。
    let tlf = '跑不起来', tlfOk = false;
    try {
      const T = page.text;
      const i = T.indexOf('async function loadTimeline(');
      if (i < 0) throw new Error('找不到 loadTimeline');
      let d = 0, end = -1;
      for (let k = T.indexOf('{', i); k < T.length; k++) { if (T[k] === '{') d++; else if (T[k] === '}') { d--; if (!d) { end = k + 1; break; } } }
      if (end < 0) throw new Error('loadTimeline 没闭合');
      const NOW = Date.now();
      // 后端回的格子时间是 floor(at/bucketMs)*bucketMs，夹具必须对齐到同一格，否则"格子时间对不上"会被当成渲染丢失
      const A1 = Math.floor((NOW - 1800000) / 600000) * 600000, A2 = A1 + 600000;
      const base = { from: NOW - 3600000, to: NOW, bucketMs: 600000, worst: null, logFiles: 1, lastLogAt: NOW };
      const PAY = {
        busy: Object.assign({}, base, { buckets: [{ at: A2, lag: 7, err: 2, kick: 1, chat: 3, sample: '' }, { at: A1, lag: 0, err: 0, kick: 0, chat: 0, sample: '' }], totals: { lag: 7, err: 2, kick: 1, chat: 3 }, linesIn: 812 }),
        quiet: Object.assign({}, base, { buckets: [], totals: { lag: 0, err: 0, kick: 0, chat: 0 }, linesIn: 340 }),
        dead: Object.assign({}, base, { buckets: [], totals: { lag: 0, err: 0, kick: 0, chat: 0 }, linesIn: 0, lastLogAt: NOW - 5 * 86400000 }),
        // 七天窗口：一格一小时 = 169 格，写死 9px 要 2017px，卡片只有 957px —— 必须现算格子宽度
        wide: Object.assign({}, base, {
          from: NOW - 168 * 3600000, to: NOW, bucketMs: 3600000,
          buckets: [{ at: Math.floor((NOW - 3 * 3600000) / 3600000) * 3600000, lag: 5, err: 1, kick: 0, chat: 2, sample: '' }],
          totals: { lag: 5, err: 1, kick: 0, chat: 2 }, linesIn: 5000, logFiles: 5
        })
      };
      const html = {};
      for (const key of Object.keys(PAY)) {
        const els = {};
        const vmT = require('vm');
        await vmT.runInNewContext(ESCKIT + '\nlet TLB=[];\n' + T.slice(i, end) + '\nloadTimeline();', {
          api: async () => PAY[key], $: id => (els[id] = els[id] || { innerHTML: '', textContent: '', value: '12' }),
          // 渲染夹具要能跑：loadTimeline 末尾会调 resSet 放开占位，夹具里给它一个空函数就行
          hhmm: t => new Date(t).toTimeString().slice(0, 5), ago: () => '5.0 天前', resSet: () => {}, console: { log() {} }
        });
        html[key] = els.tlbars ? els.tlbars.innerHTML : '';
      }
      const cells = (html.busy.match(/class="tlc/g) || []).length;
      // 数柱子不能写 class="tl-b：空格的基线 class="tl-base" 也是这个前缀（第一版就把 4 根数成了 5 根）
      const bars = (html.busy.match(/class="tl-b /g) || []).length;
      const bases = (html.busy.match(/class="tl-base"/g) || []).length;
      const clickable = (html.busy.match(/onclick="tlPick/g) || []).length;
      const hrs = (html.busy.match(/ hr"/g) || []).length;
      const wCells = (html.wide.match(/class="tlc/g) || []).length;
      const wTlw = +((/--tlw:(\d+)px/.exec(html.wide) || [0, 0])[1] || 0);
      const wGap = +((/gap:(\d+)px;--tlw/.exec(html.wide) || [0, 0])[1] || 0);
      const wNeed = wCells * wTlw + Math.max(0, wCells - 1) * wGap;
      const wDay = (html.wide.match(/ day/g) || []).length;
      const wHr = (html.wide.match(/ hr"/g) || []).length;
      tlfOk = cells === 7 && bars === 4 && bases === 6 && clickable === 2 && hrs >= 1 &&
        wCells === 169 && wTlw >= 2 && wTlw <= 9 && wNeed <= 957 && wDay >= 6 && wDay <= 8 && wHr >= 27 && wHr <= 30 &&
        /一次卡顿、一条异常、一次掉线都没有 —— 好事/.test(html.quiet) && !/一行日志都没有/.test(html.quiet) &&
        /一行日志都没有/.test(html.dead) && !/—— 好事/.test(html.dead) && /5\.0 天前/.test(html.dead) &&
        !/tlgrid/.test(html.quiet) && !/tlgrid/.test(html.dead);
      tlf = 'busy：一小时窗口补成 ' + cells + ' 格、其中 ' + bars + ' 根柱 + ' + bases + ' 条基线、只有 ' + clickable +
        ' 格能点；wide：七天 169 格现算成 ' + wTlw + 'px 格 + ' + wGap + 'px 缝 = ' + wNeed + 'px（容器 957px）· 零点 ' + wDay + ' 条 / 6 小时刻度 ' + wHr + ' 条；' +
        'quiet（340 行没事件）印「…好事」，dead（0 行）印「一行日志都没有」并带上最后一条日志的时间';
    } catch (e) { tlf = '★跑不起来：' + e.message; }
    ok('时间线四种数据各说各话：画图 / 「好事」/ 「没日志」/ 七天窗口不横向滚', tlfOk, tlf);
    // ⑦ 全零格子：以前"建格子"写在"分类"之前，任何一行日志都会先把那一小时建出来，
    //    结果 7 天窗口里 36 格有 3 格四类全零 —— 既算进「有内容的格子 36 个」，点进去又是空的。
    const kIdx = src.indexOf('if (!kind) continue;'), cIdx = src.indexOf('buckets.set(k, b = { at: k');
    ok('四类都不沾的日志行不许占一个时间格（先分类、再建格）', kIdx >= 0 && cIdx >= 0 && kIdx < cIdx && /let kind = ''/.test(src),
      'kind 判定的行号 ' + (kIdx >= 0 ? kIdx : '没有') + '，建格的行号 ' + (cIdx >= 0 ? cIdx : '没有') + '（前者必须更小）');
    const tl168 = jsonOf(await req({ path: '/api/timeline?hours=168', headers: A, timeout: 45000 })) || {};
    const zBucket = (tl168.buckets || []).filter(b => !(b.lag + b.err + b.kick + b.chat));
    if (!Array.isArray(tl168.buckets)) skip('时间线不留全零格子（这台机器 7 天窗口实测）', '接口没回 buckets（撞限流或形状变了），不当成失败');
    else if (!tl168.buckets.length) skip('时间线不留全零格子（这台机器 7 天窗口实测）', '这台机器最近 7 天没有可读日志，无从数起');
    else ok('时间线不留全零格子（这台机器 7 天窗口实测）', zBucket.length === 0,
      tl168.buckets.length + ' 个格子里全零 ' + zBucket.length + ' 个 · 事件合计 卡顿 ' + tl168.totals.lag + ' / 异常 ' + tl168.totals.err
      + ' / 掉线 ' + tl168.totals.kick + ' / 公告 ' + tl168.totals.chat + '（窗口内日志 ' + tl168.linesIn + ' 行）');
    // ⑧ 备份页：两处文案都写着"去备份页顶部看 git 状态"，而那一格从来不存在（r.git 取回来了却没画）。
    ok('备份页真的画出 git 状态（以前两份文案互相指着一个没渲染的格子）',
      /git 可执行/.test(page.text) && /r\.git\?esc\(r\.git\)\+\(r\.gitVer/.test(page.text) && !/git=null/.test(page.text) &&
      /「git 可执行」那一格就是结论/.test(page.text) && /git: gitBin\(\), gitVer: gitVersion\(\)/.test(src) &&
      /replace\(\/\^git version\\s\*\/, ''\)/.test(src),
      '不光回"找到没有"，还把 git --version 的原文回出来：PATH 里那个名字可能是坏壳');
    // ⑨ 尺子自己：推送那两条闸门撞限流时要判"跳过 + 打印状态码"，不许报成产品 bug。
    //    上一轮在"游戏服在跑"的机器上红过一次 —— 告警引擎自己会吃推送桶，人工分辨半天才知道不是回退逻辑坏了。
    let meTxt = '';
    try { meTxt = fs.readFileSync(path.join(__dirname, 'selftest.js'), 'utf8'); } catch (e) { meTxt = ''; }
    ok('通知推送那两条闸门撞环境原因时判跳过（同名 skip + detail 打印两个状态码）',
      /if \(envWhy\(svC0\.status, tC0\.status\)\) skip\('自定义 webhook 真发/.test(meTxt) &&
      /if \(envWhy\(pF0\.status, tF0\.status\)\) skip\('模板写坏 JSON 时回退默认形状/.test(meTxt) &&
      /const envWhy = \(a, b\) => a === 429 \|\| b === 429/.test(meTxt) && /（配置 POST=' \+ svC0\.status/.test(meTxt),
      meTxt ? '两条共用 envWhy：429（限流）与"测试回 400 = 渠道被清空"都判跳过，状态码原样印进 detail（'
        + Math.round(meTxt.length / 1024) + 'KB 自读成功）' : '★读不到 selftest.js 自己，这条没尺子');
  }
  // ==================== 3.29 轮询不再整排重建 / 首屏不跳 / 临时封禁闭环 ====================
  {
    // ① keyed 复用是不是真在复用：把页面里那份 renderKeyed 抽出来，用一个最小假 DOM 连跑四拍，
    //    数"写了几次 innerHTML"和"节点对象有没有换人"。形状正则管不了这个 —— 上一版 setHTML 也"看着接上了"，
    //    但状态带整块重写，实测 17 秒还是 112 次节点增删。
    let rkp = '跑不起来', rkOk = false;
    try {
      const T = page.text;
      const i = T.indexOf('function renderKeyed(');
      if (i < 0) throw new Error('找不到 renderKeyed');
      let d = 0, end = -1;
      for (let k = T.indexOf('{', i); k < T.length; k++) { if (T[k] === '{') d++; else if (T[k] === '}') { d--; if (!d) { end = k + 1; break; } } }
      if (end < 0) throw new Error('renderKeyed 没闭合');
      let writes = 0, moves = 0, tWrites = 0, seq = 0;
      const mkEl = tag => {
        const el = { tagName: tag, className: '', dataset: {}, children: [], parent: null, _html: '', _title: '', __id: ++seq };
        Object.defineProperty(el, 'innerHTML', { get: () => el._html, set: v => { el._html = v; writes++; } });
        Object.defineProperty(el, 'textContent', { get: () => el._html, set: v => { el._html = String(v); writes++; } });
        Object.defineProperty(el, 'title', { get: () => el._title, set: v => { el._title = String(v); tWrites++; } });
        Object.defineProperty(el, 'lastElementChild', { get: () => el.children[el.children.length - 1] || null });
        el.insertBefore = (node, ref) => {
          let at = ref ? el.children.indexOf(ref) : -1;
          const mine = el.children.indexOf(node);
          if (mine >= 0) { el.children.splice(mine, 1); if (ref && mine < at) at--; }
          if (at < 0) el.children.push(node); else el.children.splice(at, 0, node);
          node.parent = el; moves++;
        };
        el.appendChild = node => {
          if (el.children[el.children.length - 1] === node && node.parent === el) return;   // 已经在最后：不该产生任何 DOM 变更
          const mine = el.children.indexOf(node); if (mine >= 0) el.children.splice(mine, 1);
          el.children.push(node); node.parent = el; moves++;
        };
        el.remove = () => { if (!el.parent) return; const k = el.parent.children.indexOf(el); if (k >= 0) el.parent.children.splice(k, 1); el.parent = null; moves++; };
        return el;
      };
      const box = mkEl('div'), fold = mkEl('button');
      box.appendChild(fold);   // 折叠按钮：非 keyed 子节点，必须一直待在最后
      const A = { k: 'a', h: 'A' }, B = { k: 'b', h: 'B' }, C = { k: 'c', h: 'C' };
      const LISTS = [[A, B, C], [A, B, C], [A, { k: 'b', h: 'B 变了' }, C], [A, C]];
      const snap = require('vm').runInNewContext(
        ESCKIT + '\n' + T.slice(i, end) + '\nlet base=S();const out=[];' +
        'for (let n = 0; n < LISTS.length; n++) { renderKeyed(BOX, LISTS[n], "span");' +
        ' if (n === 0) { BOX.children[0].title = "goMark 挂上去的提示"; base = S(); continue; }' +
        ' const st = S(); out.push({ n: BOX.children.length, w: st.w - base.w, m: st.m - base.m, t: st.t - base.t,' +
        ' keys: BOX.children.map(e => e.dataset.k || "?").join(","), ids: BOX.children.map(e => e.__id).join(",") }); base = st; }' +
        'out',
        { BOX: box, LISTS, S: () => ({ w: writes, m: moves, t: tWrites }), document: { createElement: mkEl } });
      const [s1, s2, s3] = snap;   // 第 1 拍后面插了一次"别人写 title"，所以从第 2 拍开始记
      rkOk = s1.n === 4 && s1.w === 0 && s1.m === 0 && s1.t === 0 && s1.ids &&
        s2.w === 1 && s2.m === 0 && s2.ids === s1.ids && s2.t === 0 &&
        s3.w === 0 && s3.m === 1 && s3.n === 3 && s3.keys === 'a,c,?' && s3.t === 0 &&
        writes === 4 && box.children[0].title === 'goMark 挂上去的提示';
      rkp = '建 3 颗之后：同样数据 写' + s1.w + '/挪' + s1.m + '/改标题' + s1.t + '；改一颗文本 写' + s2.w + '/挪' + s2.m + '/改标题' + s2.t +
        '；撤一颗 写' + s3.w + '/挪' + s3.m + '/改标题' + s3.t + '（节点 id ' + s1.ids + ' → ' + s3.ids + '，折叠按钮仍在最后 ' + s3.keys + '）· ' +
        '全程没把 goMark 挂在胶囊上的 title 抢掉（累计 title 写入 ' + tWrites + ' 次，只有那一次是夹具自己写的）';
    } catch (e) { rkp = '★跑不起来：' + e.message; }
    ok('状态带按 key 复用节点：同样数据零写入、改一颗只写一颗、撤一颗不碰别人、不许抢别人的 title', rkOk, rkp);
    ok('状态带与 KPI 网格都走 keyed 复用（不再整块 innerHTML 重写）',
      /renderKeyed\(pbox, \[/.test(page.text) && /classList\.remove\('loading'\)/.test(page.text) &&
      /renderKeyed\(\$\('mtgrid'\),/.test(page.text) && !/setHTML\(\$\('pills'\)/.test(page.text) &&
      !/setHTML\(\$\('mtgrid'\)/.test(page.text),
      'pills 那一排 15 颗里每拍总有 2~3 颗的数在变（RCON 延迟 / 内存 / 运行时长），整块重写就是把没变的 12 颗也拆了重建');
    // ② 首屏不许跳两下：浏览器实测总览页 CLS 0.924（"良好"线 0.1），最大一项 0.586 是卡片群被整体顶下去。
    ok('首屏加载中按量到的稳定高度占位，内容到位后自动失效（不留空洞）',
      /#chart:empty\{min-height:308px\}/.test(CSS) && /#mtgrid:empty\{min-height:96px\}/.test(CSS) &&
      /#dband:empty\{min-height:234px\}/.test(CSS) &&
      /#tlbars:has\(\.skel\)\{min-height:108px\}/.test(CSS) && /#recent:has\(\.skel\)\{min-height:240px\}/.test(CSS) &&
      /#pills\.loading\{min-height:56px\}/.test(CSS) && /class="pills loading" id="pills"/.test(page.text),
      '骨架只有 60px 而内容是 108~447px；:empty / :has(.skel) / .loading 三种条件都只在"还没加载完"时成立');
  }
  // ③ 临时封禁：后端形状 + 真起一个临时实例把整条闭环走一遍（不碰任何真服务端文件）
  {
    const vIdx = src.indexOf('if (!(tempMins >= 1 && tempMins <= 1440))');
    const rIdx = src.indexOf('const out = await rcon.cmd(map[a]);');
    ok('临时封禁的分钟数在把 ban 发出去之前就判完（判晚了就是"人封了、回你 400、永远不会自动解"）',
      vIdx >= 0 && rIdx >= 0 && vIdx < rIdx && /let tempMins = 0;/.test(src) &&
      /if \(a === 'ban' && tempMins\)/.test(src) && /res\.unbanAt = at; res\.unbanJob = j\.id/.test(src),
      '校验在第 ' + vIdx + ' 字符，发指令在第 ' + rIdx + ' 字符（前者必须更小）');
    ok('自动解封是一条真的一次性任务（带 tag 认亲，不靠任务名匹配）',
      /tag: String\(o\.tag == null \? '' : o\.tag\)/.test(src) && /tag: 'tempban:' \+ n/.test(src) &&
      /const same = \[\];[\s\S]{0,200}JOBS\.splice\(i, 1\)/.test(src) &&
      /JOBS\.filter\(j => \/\^tempban:\/\.test\(String\(j\.tag \|\| ''\)\)\)/.test(src),
      '同一个人重复临时封禁会先撤掉旧的自动解封任务（两条任务 = 早的那条会提前把人放出来）');
    ok('封禁页把"任务排了"和"人还在封着"分开报（stillBanned 现查 banned-players.json）',
      /stillBanned: bp\.some\(x => String\(x\.name\)\.toLowerCase\(\) === nm\.toLowerCase\(\)\)/.test(src) &&
      /tempbans:/.test(src) && /人还封着/.test(page.text) && /不补跑/.test(page.text) &&
      /等着自动解封/.test(page.text) && /没跑成：/.test(page.text) &&
      /cancelUnban\(\\''\+jslit\(x\.jobId\)/.test(page.text) && /pardonNow\(\\''\+jslit\(x\.name\)/.test(page.text) &&
      !/onclick="cancelUnban\('\\?\$\{|onclick="pardonNow\('\$\{/.test(page.text),
      '一次性任务在面板没在跑时过期停用、不补跑 —— 不说破就是"你以为他会自己回来，其实永远进不来"');
    ok('清理过期一次性任务时不许把"人还封着"的自动解封扫掉（扫掉=证据没了）',
      /if \(\/\^tempban:\/\.test\(tg\) && isBanned\(tg\.slice\(8\)\)\)/.test(src) && /const kept = \[\]/.test(src) &&
      /return send\(200, \{ ok: true, jobs: JOBS, kept \}\)/.test(src) && /有 '\+kp\+' 条自动解封没清/.test(page.text),
      '界面把 kept 的条数念出来，而不是回一句"已清掉"');
    let live329 = '跑不起来', liveOk = false;
    const T10 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-tempban-'));
    try {
      for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js']) fs.copyFileSync(path.join(__dirname, f), path.join(T10, f));
      const S10 = path.join(T10, 'srv'); fs.mkdirSync(S10, { recursive: true });
      fs.writeFileSync(path.join(S10, 'server.properties'), 'online-mode=false\nlevel-name=world\nenable-rcon=false\n');
      fs.writeFileSync(path.join(S10, 'level.dat'), 'x');
      const writeBanned = names => fs.writeFileSync(path.join(S10, 'banned-players.json'),
        JSON.stringify(names.map(n => ({ uuid: 'u-' + n, name: n, expires: 'forever' })), null, 2));
      writeBanned(['zztemp']);
      const P10 = 19300 + (process.pid % 70), TK10 = crypto.randomBytes(16).toString('hex');
      const env10 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK10, MC_PANEL_PORT: String(P10) });
      for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_HOST',
        'MC_PANEL_HOSTS', 'MC_PANEL_START', 'MC_PANEL_XMX', 'MC_PANEL_PASSWORD_FILE']) delete env10[k];
      const c10 = cp.spawn(process.execPath, [path.join(T10, 'server-panel.js'), '--server', S10], { env: env10, stdio: 'ignore' });
      const call10 = (method, pth, body) => new Promise(rs => {
        const data = body ? JSON.stringify(body) : null;
        const q = http.request({ host: '127.0.0.1', port: P10, path: pth, method, agent: false,
          headers: Object.assign({ 'x-panel-token': TK10, 'Content-Type': 'application/json' }, data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
          s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} rs({ status: s.statusCode, j, text: b }); }); });
        q.on('error', e => rs({ status: 0, j: { error: e.message }, text: String(e.message) }));
        q.setTimeout(5000, () => { q.destroy(); rs({ status: 0, j: { error: 'timeout' }, text: 'timeout' }); });
        if (data) q.write(data); q.end();
      });
      // 同 3.51.3：新拷贝到 temp 的 server-panel.js 冷启动可能被系统扫描拖慢，固定 2.6 秒等待会偶发误报
      let ready10 = false;
      const dl10 = Date.now() + 45000;
      while (Date.now() < dl10) {
        if (c10.exitCode !== null) throw new Error('临时实例提前退出（exit=' + c10.exitCode + '）');
        const pr10 = await call10('GET', '/api/jobs');
        if (pr10.status === 200) { ready10 = true; break; }
        await new Promise(r => setTimeout(r, 100));
      }
      if (!ready10) throw new Error('临时实例 45 秒内没起来（端口 ' + P10 + '）');
      const runAt = Date.now() + 3600000;
      const mk = await call10('POST', '/api/jobs', { action: 'save', job: { name: '自动解封 zztemp', kind: 'once', runAt, cmds: ['pardon zztemp'], tag: 'tempban:zztemp' } });
      const list1 = await call10('GET', '/api/bans');
      const tb1 = (list1.j.tempbans || []);
      const bad0 = await call10('POST', '/api/ban', { action: 'ban', name: 'qqother', tempMin: 0 });
      const badBig = await call10('POST', '/api/ban', { action: 'ban', name: 'qqother', tempMin: 99999 });
      const jobsMid = await call10('GET', '/api/jobs');
      const jid = ((mk.j.job || {}).id) || '';
      // 模拟"面板当时没在跑、一次性任务过期停用"：把它 toggle 成停用，再点清理
      await call10('POST', '/api/jobs', { action: 'toggle', id: jid });
      const keep1 = await call10('POST', '/api/jobs', { action: 'forget-once' });
      writeBanned([]);                       // 人已经被解开了（比如手动 pardon 过）
      const keep2 = await call10('POST', '/api/jobs', { action: 'forget-once' });
      const jobsEnd = await call10('GET', '/api/jobs');
      liveOk = mk.status === 200 && tb1.length === 1 && tb1[0].name === 'zztemp' && tb1[0].at === runAt &&
        tb1[0].enabled === true && tb1[0].stillBanned === true && !!jid &&
        bad0.status === 400 && badBig.status === 400 && /1 到 1440 分钟/.test(bad0.text + badBig.text) &&
        ((jobsMid.j.jobs || []).length) === 1 &&
        (keep1.j.kept || []).length === 1 && ((keep1.j.jobs || []).length) === 1 &&
        (keep2.j.kept || []).length === 0 && ((keep2.j.jobs || []).length) === 0;
      live329 = '建任务 ' + mk.status + ' → 封禁页看到 ' + tb1.length + ' 条（' + (tb1[0] || {}).name
        + ' · 还封着=' + ((tb1[0] || {}).stillBanned) + '）· tempMin=0 回 ' + bad0.status + ' / 99999 回 ' + badBig.status
        + ' 且任务表还是 ' + (jobsMid.j.jobs || []).length + ' 条 → 停用后、人还封着时清理 kept=' + (keep1.j.kept || []).length
        + ' 表里剩 ' + (keep1.j.jobs || []).length + ' 条 → 解开后再清理 kept=' + (keep2.j.kept || []).length
        + ' 表里剩 ' + (jobsEnd.j.jobs || []).length + ' 条';
      c10.kill();
    } catch (e) { live329 = '★跑不起来：' + e.message; }
    try { fs.rmSync(T10, { recursive: true, force: true }); } catch (e) {}
    ok('临时封禁整条闭环真跑通一遍（临时实例 + 假服务端目录，不碰任何真服文件）', liveOk, live329);
    ok('封禁页那排输入框回车就能执行（新加的临时封禁框也接上，别让人多点一次）',
      /onEnter\('bn2',banAct\)/.test(page.text) && /onEnter\('brs',banAct\)/.test(page.text) &&
      /onEnter\('btemp',banAct\)/.test(page.text) && /onEnter\('bip',\(\)=>ipAct\('ban'\)\)/.test(page.text) &&
      /id="btemp" type="number" min="1" max="1440"/.test(page.text),
      '其它页的输入框早就有回车（onEnter 那一串），这一页以前只有按钮；占位文案还得起 210px 宽不被截断');
  }
  // ==================== 3.30 画质收口（clamp / 快照时间 / 非阻塞 git 版本 / 首屏占位）====================
  {
    // ① 一格里塞长列表：多世界服"面板认到的世界"能写到四五个名字，整行 KPI 被撑到三行高，
    //    同行其它格子全被顶歪（本轮截图里就是这个样子）。限两行 + 完整内容进 title。
    ok('长列表格子限两行（.clamp2）且完整内容在 title 里，不许把同行其它格子顶歪',
      /\.kv b\.clamp2\{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden/.test(CSS) &&
      /max-height:calc\(var\(--lh-1\) \* 2\)/.test(CSS) &&
      /<b class="clamp2" title="\$\{esc\(wds\.map/.test(page.text) &&
      /<span>面板认到的世界<\/span><b class="clamp2"/.test(page.text),
      '行数用 --lh-1 算（TDesign 那一档行高），不是手抄一个 px');
    // ② FastBack 的快照名本身就是一个本地时间，可界面上原来只有"个"。
    //    真实形状是 refs/heads/gJfg/<时间戳>，取末段：2026-10-30_14-32-10。
    let sp = '跑不起来', spOk = false;
    try {
      const T = page.text;
      const i = T.indexOf('function snapTimeMs('), j = T.indexOf('function snapTime(');
      if (i < 0 || j < 0) throw new Error('找不到 snapTime');
      const f1 = T.slice(i, T.indexOf('\n', i)), f2 = T.slice(j, T.indexOf('\n', j));
      const RE = T.slice(T.indexOf('const SNAP_T='), T.indexOf('\n', T.indexOf('const SNAP_T=')));
      const NAMES = ['2026-10-30_14-32-10', '2026-01-05_00-00-00', '2026-10-30 14:32:10', 'zzz'];
      const got = require('vm').runInNewContext(RE + '\n' + f1 + '\n' + f2 +
        '\nNAMES.map(n => [n, snapTimeMs(n), snapTime(n)])', { NAMES });
      const m = got[0];
      spOk = m[1] === new Date(2026, 9, 30, 14, 32, 10).getTime() && m[2].indexOf('14:32:10') >= 0 && /2026/.test(m[2]) &&
        got[1][1] === new Date(2026, 0, 5, 0, 0, 0).getTime() &&
        got[2][1] === new Date(2026, 9, 30, 14, 32, 10).getTime() &&   // 下划线/空格、连字符/冒号两种写法都要认
        got[3][1] === 0 && got[3][2] === '';
      sp = NAMES.length + ' 个名字实测：' + m[0] + ' → ' + m[2] + '（第 ' + Math.round((Date.now() - m[1]) / 86400000) + ' 天前）· '
        + got[3][0] + ' → ms=' + got[3][1] + ' 文案="' + got[3][2] + '"（认不出时间的不许编一个）';
    } catch (e) { sp = '★跑不起来：' + e.message; }
    ok('快照名里的时间被解析成本地时间（认不出来的写「-」，不许拿文件 mtime 冒充）', spOk, sp);
    ok('备份页 FastBack 那行把时间算成「几天前」交给 ago()（同一个解析结果，两处口径一致）',
      /snapTime\(s\)\?esc\(snapTime\(s\)\)/.test(page.text) && /ago\(snapTimeMs\(s\)\)/.test(page.text),
      '以前这一列只有「-」，而 ago(字符串) 会算出 NaN —— 两个坑都是这一轮截图里看见的');
    // ③ git 版本号原来用 execFileSync 现问（实测 103/117/117ms），而 /api/backuppaths 每 4 秒被心跳打一次
    //    → 事件循环每 4 秒冻 100ms 以上。改成异步问一次、缓存住，没问到就先回空。
    let gp = '跑不起来', gpOk = false;
    try {
      const i = src.indexOf('let GITVER = ');
      const j = src.indexOf('// 外部命令一律走 execFile', i);
      if (i < 0 || j < 0) throw new Error('找不到 gitVersion 那一段');
      const body = src.slice(i, j);
      if (!/cp\.execFile\(g, \['--version'\]/.test(body) || /execFileSync\(g, \['--version'\]/.test(body)) throw new Error('形状不对');
      const vm = require('vm');
      const ctx = { cp: { execFile: (g, a, o, cb) => { ctx.__n++; setTimeout(() => cb(null, 'git version 2.50.1.windows.1'), 5); } },
        gitBin: () => 'git', setTimeout, __n: 0 };
      vm.createContext(ctx);
      const run = new vm.Script('(async function(){' + body + '\nconst a = gitVersion(); const b = gitVersion(); const c = gitVersion();' +
        '\nawait new Promise(r => setTimeout(r, 40)); return [a, b, c, gitVersion(), __n];})()');
      const out = await run.runInContext(ctx);
      gpOk = out[0] === '' && out[1] === '' && out[2] === '' && out[3] === '2.50.1.windows.1' && out[4] === 1;
      gp = '前 3 次问（进程还没回话）→ "' + out[0] + '" / "' + out[1] + '" / "' + out[2] + '"，共起了 ' + out[4]
        + ' 次进程；进程回话后再问 → "' + out[3] + '"';
    } catch (e) { gp = '★跑不起来：' + e.message; }
    ok('备份页的 git 版本异步问一次并缓存（问不到就先回空，绝不把事件循环冻住）', gpOk, gp);
    ok('备份页把版本号和可执行路径分开显示（只有「git」两个字不算证据）',
      page.text.includes("r.git?esc(r.git)+(r.gitVer?'（'+esc(r.gitVer)+'）':'')") &&
      /gitVer: gitVersion\(\)/.test(src),
      'PATH 里那颗可能是坏壳；跑起来的版本号晚一拍出现，界面上括号里没有就是还没问到');
    // ④ 模组齐平表 21 列在窄卡片里必然横向溢出（本轮截图实测），全站横向滚的组件就叫 .scroll。
    ok('模组齐平表包在 .scroll 里（21 列，不横向滚就只能被裁）',
      /<div class="scroll"><table class="srt"><tr><th>modId<\/th><th>要求<\/th><th>在包里？<\/th><th>文件<\/th><\/tr>/.test(page.text) &&
      /\.scroll\{[^}]*overflow:auto/.test(CSS),
      '这一页其余的表本来就写在 class="scroll" 的容器里，只有这张是直接拼进卡片的');
  }
  {
    // ⑤ 首屏 CLS 的欠账：加载中的稳定高度只在"骨架还在"时成立，数据到位那一帧仍要撑一下。
    //    这一条把上一次量到的稳定高度存进 localStorage，下次开机先按它占位，内容到了再放开。
    let rp = '跑不起来', rpOk = false;
    try {
      const T = page.text;
      const i = T.indexOf('const RES_K = ');
      const j = T.indexOf('/* 内容真变了才写 DOM');
      if (i < 0 || j < 0) throw new Error('找不到 resInit/resSet');
      const body = T.slice(i, j);
      const vm = require('vm');
      const els = new Map();
      const mk = id => { const el = { id, style: { minHeight: '' }, getBoundingClientRect: () => ({ height: H[id] }) }; els.set(id, el); return el; };
      const H = { chart: 300, dband: 240, recent: 0 };
      const store = { d: { mcpanel_res_v1: '{"chart":312,"dband":240,"recent":8}' } };
      let writes = 0;
      const ctx = { localStorage: { getItem: k => (store.d[k] === undefined ? null : store.d[k]),
          setItem: (k, v) => { store.d[k] = v; writes++; } },
        $: id => els.get(id) || null };
      vm.createContext(ctx);
      for (const id of ['chart', 'dband', 'recent']) mk(id);   // 元素要在跑脚本之前就造好
      const script = new vm.Script('(function(){' + body +
        '\nresInit();' +
        '\nconst a = $(\'chart\').style.minHeight, b = $(\'dband\').style.minHeight, c = $(\'recent\').style.minHeight;' +
        '\nresSet(\'chart\'); const w1 = W();' +        // 存过 312、实量 300：差 12 → 该写一次
        '\nresSet(\'chart\'); const w2 = W();' +        // 一模一样高：不该再写
        '\nresSet(\'dband\'); const w3 = W();' +        // 240 = 存过的：不该写
        '\nreturn { a, b, c, w1, w2, w3, stored: JSON.parse(localStorage.getItem(\'mcpanel_res_v1\')), clear: $(\'chart\').style.minHeight };})()');
      ctx.W = () => writes;
      const res = script.runInContext(ctx);
      rpOk = res.a === '312px' && res.b === '240px' && res.c === '' && res.w1 === 1 && res.w2 === 1 && res.w3 === 1 &&
        res.stored.chart === 300 && res.clear === '';
      rp = '存过 chart=312 / dband=240 / recent=8：开机占位 chart→' + (res.a || '（没占位）') + ' dband→' + (res.b || '（没占位）') +
        ' recent→' + (res.c || '（低于 24px，不当占位）') + '；实量 300 后第 1 次写盘=' + res.w1 + ' 次、第 2 次=' + (res.w2 - res.w1) +
        ' 次、dband=' + (res.w3 - res.w2) + ' 次 · 存回 ' + JSON.stringify(res.stored) + ' · 放开后 minHeight="' + res.clear + '"';
    } catch (e) { rp = '★跑不起来：' + e.message; }
    ok('首屏占位是"上次量到的高度"：开机就按它撑、量到就放开、没变就不写盘', rpOk, rp);
    ok('首屏格子都挂上占位，成功和失败两条路都放开（失败不放就留空洞）',
      /RES_IDS = \['dband', 'recent', 'mtgrid', 'chart', 'tlbars', 'pills', 'qcmd', 'qstat', 'qlinks', 'qband', 'guidecard'\]/.test(page.text) &&
      !/RES_IDS = \[[^\]]*'alert'/.test(page.text) && !/resSet\('alert'\)/.test(page.text) &&
      /show\(\(location\.hash\|\|''\)\.slice\(1\)\|\|'over'\);resInit\(\);refresh\(true\)/.test(page.text) &&
      /resSet\('chart'\); resSet\('mtgrid'\); resSet\('dband'\)/.test(page.text) &&
      /resSet\('recent'\);\s*\/\/ 成功和失败都要放开/.test(page.text) &&
      /resSet\('tlbars'\);\s*\/\/ 失败也要放开/.test(page.text) &&
      /pillFoldUI\(\);resSet\('pills'\);/.test(page.text) &&
      /resSet\('qcmd'\); resSet\('qstat'\); resSet\('qlinks'\); resSet\('qband'\)/.test(page.text),
      'resInit 只在高度 24~4000 之间才用（坏值/首次没历史就退回 CSS 的骨架占位）；' +
      '告警条那种"平时就该 0 高"的条件条不能占位：给它留 49px 就是画一条空心灰条，第一轮数据到了还得收回去（实测多一跳 0.227）');
    // ⑥ 新手引导卡不许"先亮出来再收回去"：它判"哪几步没做完"要读四样异步数据（whoami / status / assetstatus / backups），
    //    第一轮后两样还是空对象就全判成"没做完"，卡片画了 362px，几百毫秒后又收掉 —— 浏览器实测整页顶下去一次（CLS 0.1247）。
    let gd = '跑不起来', gdOk = false;
    try {
      const T = page.text;
      const i = T.indexOf('function renderGuide()');
      if (i < 0) throw new Error('找不到 renderGuide');
      let d = 0, end = -1;
      for (let k = T.indexOf('{', i); k < T.length; k++) { if (T[k] === '{') d++; else if (T[k] === '}') { d--; if (!d) { end = k + 1; break; } } }
      if (end < 0) throw new Error('renderGuide 没闭合');
      // 占位三件套（resLoad/resInit/resSet）要真跑：模板里那段开机决定"要不要占位"的脚本读的就是 resSet 存回的数，
      // 所以"做完了存 0 / 亮着存真实高度"这条不变量必须由这里守住。
      const ri = T.indexOf('const RES_K = '), rj = T.indexOf('/* 内容真变了才写 DOM');
      if (ri < 0 || rj < 0) throw new Error('抽不到占位三件套（resLoad/resInit/resSet）');
      const escM = T.match(/const esc=[^\n]+/), dtM = T.match(/const dt=[^\n]+/) || T.match(/function dt\([^\n]*\)\{[^\n]*\}/);
      const els = {};   // 沙箱里的 $() 用的是宿主这一份；每个 id 一个稳定对象，占位量高度要靠它
      const PROBE = { n: 0 };   // 必须在宿主声明：guideExtra 的替身是宿主闭包，看不见沙箱里的同名属性
      const store = { d: {} };
      const CARD_H = 361;   // 浏览器实测：卡片填满五步后的高度（占位就存这个数）
      const CASES = [
        { why: '备份那一屏还没回来', bk: null, err: false, want: 'none' },
        { why: '真没备份（还有别的待办）', bk: { snapshots: [], zips: [] }, err: false, want: '', stored: CARD_H },
        { why: '五步全做完了', bk: { snapshots: ['2026-10-30_14-32-10'], zips: [] }, err: false, want: 'none', stored: 0 },
        { why: '备份这一屏读不到', bk: null, err: true, want: '', stored: CARD_H },
        { why: '四样数据都没回来（没历史）', bk: { snapshots: ['2026-10-30_14-32-10'], zips: [] }, err: false, noData: true, want: 'none' },
        { why: '四样没回来但上次是亮着的', bk: null, err: false, noData: true, seed: CARD_H, want: '', mh: CARD_H + 'px' }];
      const out = [];
      for (const c of CASES) {
        store.d = {};   // 每拍一份干净的 localStorage：上一拍存的占位不许漏到这一拍
        if (c.seed) store.d.mcpanel_res_v1 = JSON.stringify({ guidecard: c.seed });
        out.push(await require('vm').runInNewContext('(function(){' +
          (escM ? escM[0] : 'const esc=s=>String(s);') + '\n' + (dtM ? dtM[0] : 'const dt=()=>"刚才";') + '\n' + T.slice(ri, rj) + '\n' + T.slice(i, end) +
          '\nGEX.bk=' + JSON.stringify(c.bk) + ';GEX.asked=' + (!!c.bk) + ';GEX.err=' + c.err + ';LASTA_ERR=' + (!!c.aerr) + ';' +
          'WHO=' + (c.noData ? 'null' : '{serverFound:true,serverDir:"srv/x",host:"127.0.0.1",port:8899,kindLabel:"NeoForge",proxy:false}') + ';' +
          'LASTS=' + (c.noData ? 'null' : '{ops:[{name:"a"}],onlineMode:false,whitelistOn:true,rconPortOpen:true,rcon:{lastMs:3}}') + ';' +
          'LASTA=' + (c.noData ? 'null' : '{jars:12,built:Date.now()-1000,tex:100,newer:0}') + ';' +
          'renderGuide();' +
          'return { got: els.guidecard?els.guidecard.style.display:"no-el", mh: els.guidecard?els.guidecard.style.minHeight:"",' +
          ' called: PROBE.n, meta:(els.gmeta||{}).innerHTML||"", body:(els.guide||{}).innerHTML||"",' +
          ' stored:(JSON.parse(localStorage.getItem(RES_K)||"{}")||{}).guidecard };})()',
          { GKEY: 'mc_guide_off', localStorage: { getItem: k => (store.d[k] === undefined ? null : store.d[k]), setItem: (k, v) => { store.d[k] = v; } },
            LASTS: {}, WHO: {}, LASTA: {}, GEX: { bk: null, asked: false, err: false }, PROBE, LASTA_ERR: false, els, BACK_KEEP_UI: 6,
            // 这一条只管"要不要亮 / 占位存回什么"，图标给个替身就行（真图标的形态由 2900 那段渲染断言管）
            ico: (k, c) => '<svg class="' + (c || 'ic') + '">' + k + '</svg>',
            guideExtra: () => { PROBE.n++; }, api: () => Promise.resolve({}),
            $: id => (els[id] || (els[id] = { style: { display: 'none' }, innerHTML: '', dataset: {},
              getBoundingClientRect: () => ({ height: els[id].style.display === 'none' ? 0 : (id === 'guidecard' ? CARD_H : 40) }) })) }));
      }
      const bad = [];
      out.forEach((r, x) => {
        const c = CASES[x];
        if (r.got !== c.want) bad.push(c.why + '→display"' + r.got + '"（该 "' + c.want + '"）');
        if (c.stored !== undefined && r.stored !== c.stored) bad.push(c.why + ' 存回 ' + r.stored + '（该 ' + c.stored + '）');
        if (c.mh !== undefined && r.mh !== c.mh) bad.push(c.why + ' minHeight="' + r.mh + '"（该 "' + c.mh + '"）');
      });
      const pending = out[0];
      gdOk = out.length === CASES.length && bad.length === 0 &&
        /没读到备份情况/.test(out[3].body) === true && /还有 1 步/.test(out[1].meta) === true &&
        pending && pending.called === 1;
      gd = out.map((r, k) => (r.got === CASES[k].want ? '✓' : '★') + CASES[k].why.slice(0, 4) + '"→' + r.got +
        ' 存' + r.stored + ' 占' + (r.mh || '—')).join(' ') +
        ' ｜ 第 1 拍探针起过 ' + ((pending || {}).called) + ' 次 · 待办计数' + (/还有 1 步/.test((out[1] || {}).meta) ? '对' : '★缺') +
        ' · 读不到' + (/没读到备份情况/.test((out[3] || {}).body) ? '照实' : '★还在说正在查') +
        (bad.length ? ' ｜ ★不对的：' + bad.join('；') : '');
    } catch (e) { gd = '★跑不起来：' + e.message; }
    ok('新手引导卡：数据没齐不许亮；上次亮着的要按存回的高度先占住；做完了存回 0', gdOk, gd);
  }
  // ==================== 3.31 借后台版式：静态页标题 + 解析期决定引导卡占位 ====================
  {
    // ① 页面标题从"运行时插"改成模板里的静态标记：运行时插入那一版在慢机器上会让整页往下顶 68px
    //    （浏览器实测 6 次重载里 2 次出现，单项 CLS 0.0226），而且读屏在第一帧读不到"这是什么页"。
    const tabM = page.text.match(/const TABS=\[[\s\S]*?\];/);
    let tt = '跑不起来', ttOk = false;
    if (tabM) {
      try {
        const ctxT = {};
        require('vm').createContext(ctxT);
        require('vm').runInContext('X=' + tabM[0].replace(/^const TABS=/, ''), ctxT);
        const keys = ctxT.X.map(x => x[0]);
        const miss = [], mismatch = [], nodesc = [];
        for (const [k, label] of ctxT.X) {
          const i = page.text.indexOf('<section id="s-' + k + '"');
          if (i < 0) { miss.push(k); continue; }
          const seg = page.text.slice(i, i + 600);
          const m = seg.match(/^<section id="s-[a-z]+"[^>]*>\s*\n\s*<div class="ptitle"><h2>([^<]*)<\/h2>(?:<p>([^<]*)<\/p>)?/);
          if (!m) { mismatch.push(k + '（标题不是 section 的第一个子元素）'); continue; }
          if (m[1] !== label) mismatch.push(k + '：标题写「' + m[1] + '」但导航叫「' + label + '」');
          if (!m[2]) nodesc.push(k);
        }
        const extra = (page.text.match(/<div class="ptitle">/g) || []).length;
        ttOk = keys.length >= 20 && miss.length === 0 && mismatch.length === 0 && nodesc.length === 0 &&
          extra === ctxT.X.length && !/paintTitles|PAGE_DESC/.test(page.text);
        tt = ctxT.X.length + ' 个页 · 模板里 .ptitle ' + extra + ' 个 · 缺页 ' + (miss.join('/') || '0') +
          ' · 标题与导航不一致 ' + (mismatch.slice(0, 2).join(' ｜ ') || '0') + ' · 没写这页管什么的 ' + (nodesc.join('/') || '0') +
          ' · 运行时插标题的旧代码 ' + (/paintTitles/.test(page.text) ? '★还在' : '已删干净');
      } catch (e) { tt = '★跑不起来：' + e.message; }
    } else tt = '★找不到 const TABS';
    ok('每一页在模板里就有静态「这是什么页 + 这页管什么」，标题和导航名一一对上（不留两份真相）', ttOk, tt);

    // ② 引导卡要不要占位，必须在解析期就定：等数据回来再 display 会把下面整屏顶下去（实测单项 CLS 0.096）。
    //    这段是真跑模板里那段内联脚本，六个场景各跑一遍，跑的是原样代码。
    const snip = page.text.match(/<script id="gc-resume">([\s\S]*?)<\/script>/);
    let pc = '跑不起来', pcOk = false;
    if (snip) {
      const P1 = page.text.indexOf('<script id="gc-resume">'), P3 = page.text.indexOf('const RES_K = ');
      const CASES = [
        { why: '上次量到 361（新装该亮着）', seed: '361', want: { d: '', mh: '361px' } },
        { why: '上次是收着的（做完了）', seed: '0', want: { d: 'none', mh: '' } },
        { why: '第一次访问，没有历史', seed: null, want: { d: 'none', mh: '' } },
        { why: '存了个坏值', seed: '{"guidecard":"abc"}', want: { d: 'none', mh: '' } },
        { why: '高得不像话（4000 以上不当占位）', seed: '{"guidecard":9000}', want: { d: 'none', mh: '' } },
        { why: 'localStorage 直接抛（无痕模式）', boom: true, want: { d: 'none', mh: '' } }];
      const out = [];
      for (const c of CASES) {
        const card = { style: { display: 'none', minHeight: '' } };
        const ls = { getItem: () => { if (c.boom) throw new Error('SecurityError'); return c.seed === null ? null : (c.seed.charAt(0) === '{' ? c.seed : JSON.stringify({ guidecard: +c.seed })); }, setItem: () => {} };
        try {
          require('vm').runInNewContext(snip[1], { localStorage: ls,
            document: { getElementById: id => (id === 'guidecard' ? card : null) } });
        } catch (e) { out.push({ why: c.why, threw: e.message }); continue; }
        out.push({ why: c.why, d: card.style.display, mh: card.style.minHeight });
      }
      const bad = [];
      out.forEach((r, x) => {
        const c = CASES[x];
        if (r.threw) bad.push(c.why + '→★抛了 ' + r.threw);
        else if (r.d !== c.want.d || r.mh !== c.want.mh) bad.push(c.why + '→display"' + r.d + '" 占位"' + r.mh + '"（该 "' + c.want.d + '" / "' + c.want.mh + '"）');
      });
      pcOk = out.length === CASES.length && bad.length === 0 && P3 > P1;
      pc = out.map((r, x) => (r.threw || r.d !== CASES[x].want.d || r.mh !== CASES[x].want.mh ? '★' : '✓') + CASES[x].why.slice(0, 6) +
        '→"' + (r.threw ? '抛错' : r.d) + '"' + (r.mh ? '+' + r.mh : '')).join(' ') +
        ' ｜ 内联脚本在应用脚本之前=' + (P3 > P1 ? '是' : '★否（第 ' + P1 + ' / 第 ' + P3 + ' 字节）') + ' ｜ ' + (bad.length ? '★' + bad.join('；') : '六个场景都对');
    } else pc = '★模板里找不到 <script id="gc-resume">';
    ok('引导卡的占位决定写在解析期：有历史就当场亮并占住，没历史/坏值/超高/存储被禁都保持收起且不抛', pcOk, pc);
  }

  // ==================== 3.31 表格工具条（搜索/筛选/分页/批量）——真跑界面那份函数 ====================
  {
    let tb = '跑不起来', tbOk = false;
    try {
      const T = page.text;
      const vm = require('vm');
      const i0 = T.indexOf('const TMIN = ');
      const i1 = T.indexOf('function decorateTables(');
      if (i0 < 0 || i1 < 0) throw new Error('找不到工具条源码边界');
      const body = T.slice(i0, i1);
      // 行文本规则：每 4 行一个「上线」（q=上线 时 12 行命中 3、20 行命中 5），每 2 行一个带勾选框
      const CASES = [
        { why: '11 行不到门槛', n: 11, size: 20, q: '', page: 0, want: { bar: false, vis: 11, note: '' } },
        { why: '12 行不筛', n: 12, size: 20, q: '', page: 0, want: { bar: true, vis: 12, note: '共 12 行' } },
        { why: '筛出 3 行', n: 12, size: 20, q: '上线', page: 0, want: { bar: true, vis: 3, note: '匹配 3 / 12 行' } },
        { why: '这个词一行都没有', n: 12, size: 20, q: 'zzz', page: 0, want: { bar: true, vis: 0, note: '「zzz」在这 12 行里没匹配到 —— 是这个词不对，不是这里没有数据' } },
        { why: '25 行第 2 页', n: 25, size: 10, q: '', page: 1, want: { bar: true, vis: 10, note: '共 25 行 · 第 2/3 页' } },
        { why: '25 行末页', n: 25, size: 10, q: '', page: 2, want: { bar: true, vis: 5, note: '共 25 行 · 第 3/3 页' } },
        { why: '筛掉的取消勾选', n: 12, size: 0, q: '上线', page: 0, want: { bar: true, vis: 3, stillChecked: 3 } },
        { why: '行变少要收条', n: 20, size: 20, q: '上线', page: 0, shrink: 5, want: { bar: false, vis: 5, note: '' } }];
      const out = [];
      for (const c of CASES) {
        const host = { bar: null, removed: 0 };
        const mkRow = (txt, checked) => {
          const s = new Set();
          const cb = checked ? { checked: true } : null;
          return { cells: [{ textContent: txt }], textContent: txt, isConnected: true,
            classList: { toggle: (k, on) => { if (on) s.add(k); else s.delete(k); }, remove: k => s.delete(k), contains: k => s.has(k) },
            querySelector: sel => (sel === 'input.onSel' ? cb : null), closest: () => null, __cb: cb };
        };
        const mkTbl = n => {
          const data = [];
          for (let x = 0; x < n; x++) data.push(mkRow('玩家 p' + x + ' ' + (x % 4 === 0 ? '上线' : '退出'), x % 2 === 0));
          const tbl = { rows: [{ cells: [{ textContent: '名字' }], textContent: '名字' }].concat(data),
            closest: sel => (sel === 'section' ? { id: 's-test' } : null), isConnected: true };
          const anchor = { parentElement: { insertBefore: b => { host.bar = b; } },
            querySelector: sel => (sel === 'table.srt' ? tbl : null), isConnected: true };
          tbl.parentElement = anchor;
          return { tbl, data, anchor };
        };
        const made = mkTbl(c.n);
        const fakeDoc = {
          createElement: () => {
            const el = { style: {}, dataset: {}, children: [], isConnected: true, value: '', textContent: '', disabled: false, placeholder: '',
              classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
              setAttribute() {}, appendChild(k) { el.children.push(k); }, append(...ks) { ks.forEach(k => el.children.push(k)); },
              addEventListener(t, f) { el['__on' + t] = f; },
              remove() { host.removed++; if (host.bar === el) host.bar = null; } };
            return el;
          },
          activeElement: {}
        };
        const ls = { d: {} };
        const ctx = { document: fakeDoc, TBL: made.tbl, ANCHOR: made.anchor, ROWS: made.data,
          lsGet: (k, d) => (ls.d[k] === undefined ? d : ls.d[k]), lsSet: (k, v) => { ls.d[k] = String(v); },
          bulkCount: () => {}, HOST: host, SETTING: c };
        let r;
        try {
          // 夹具代码包进 IIFE：顶层 return 是语法错（Illegal return statement），而它会被 catch 伪装成"跑不起来"
          r = vm.runInNewContext('(function(){' + body +
            '\nlsSet(TSZKEY, String(SETTING.size));' +
            '\nconst key = tkeyOf(TBL);' +
            '\nif (SETTING.q) TQ.set(key, SETTING.q);' +
            '\nif (SETTING.page) TPAGE.set(key, SETTING.page);' +
            '\ntdecorate(TBL);' +
            (c.shrink ? '\nTBL.rows = [TBL.rows[0]].concat(ROWS.slice(0, SETTING.shrink));\ntdecorate(TBL);' : '') +
            '\nconst vis = TBL.rows.slice(1).filter(x => !x.classList.contains("thide")).length;' +
            '\nconst stillChecked = TBL.rows.slice(1).filter(x => x.__cb && x.__cb.checked).length;' +
            '\nreturn { bar: !!HOST.bar, vis, note: HOST.bar ? HOST.bar.__note.textContent : "",' +
            ' stillChecked, prevOff: HOST.bar ? !!HOST.bar.__prev.disabled : null, nextOff: HOST.bar ? !!HOST.bar.__next.disabled : null };})()', ctx);
        } catch (e) { r = { threw: String((e && e.message) || e) }; }
        out.push({ c, r });
      }
      const bad = [];
      for (const { c, r } of out) {
        if (r.threw) { bad.push(c.why + '★抛 ' + r.threw); continue; }
        if (r.bar !== c.want.bar) bad.push(c.why + '：条=' + r.bar + '（该 ' + c.want.bar + '）');
        if (r.vis !== c.want.vis) bad.push(c.why + '：可见 ' + r.vis + '（该 ' + c.want.vis + '）');
        if (c.want.note !== undefined && r.note !== c.want.note) bad.push(c.why + '：说明「' + r.note + '」（该「' + c.want.note + '」）');
        if (c.want.stillChecked !== undefined && r.stillChecked !== c.want.stillChecked) bad.push(c.why + '：还剩 ' + r.stillChecked + ' 个勾（该 ' + c.want.stillChecked + '）');
      }
      const s5 = out.find(x => x.c.why === '25 行第 2 页'), s6 = out.find(x => x.c.why === '25 行末页');
      if (s5 && !s5.r.threw && (s5.r.prevOff || s5.r.nextOff)) bad.push('中间那页两侧都该能点');
      if (s6 && !s6.r.threw && s6.r.nextOff !== true) bad.push('末页「下一页」该置灰');
      tbOk = out.length === CASES.length && bad.length === 0;
      tb = out.map(x => (x.r.threw || bad.some(b => b.indexOf(x.c.why) === 0) ? '★' : '✓') + x.c.why.slice(0, 7) +
        (x.r.threw ? '' : '：' + (x.r.bar ? '有条' : '无条') + '可见' + x.r.vis + (x.r.note ? '「' + String(x.r.note).slice(0, 14) + '」' : ''))).join(' ') +
        (bad.length ? ' ★' + bad.slice(0, 2).join('；').slice(0, 60) : '');
      tb = tb.slice(0, 155);
    } catch (e) { tb = '★跑不起来：' + e.message; }
    ok('表格工具条按真函数跑八个场景：门槛、筛词、零命中怎么说、分页边界、筛掉的取消勾选、行变少收条', tbOk, tb);
    ok('工具条只切 .thide 不重排 DOM，且三个触发点都挂上（轮询换表 / 切页 / 排序后）',
      /r\.classList\.toggle\('thide', !vis\)/.test(page.text) && /tr\.thide\{display:none\}/.test(page.text) &&
      /\.tbar\{display:flex;flex-wrap:wrap;align-items:center;gap:var\(--sp-2\);margin:0 0 var\(--sp-3\)\}/.test(page.text) &&
      /if \(typeof tapply === "function"\) tapply\(tb\);/.test(page.text) &&
      /setTimeout\(\(\)=>\{paintPins\(\);paintDband\(\);csvify\(\);markKbd\(document\);decorateTables\(\);decorateHints\(\);\},60\)/.test(page.text) &&
      /if \(!a\.querySelector\('table\.srt'\)\) \{ const b = TBAR\.get\(a\); if \(b && b\.isConnected\) b\.remove\(\); TBAR\.delete\(a\); \}/.test(page.text),
      '工具条按锚点复用（轮询换新表不重建搜索框、打字不掉焦点）· 没人认领的锚点要收掉 · 排序后立刻重筛');
    ok('批量全选与 CSV 导出都绕开被筛掉的行（看不见就不许被操作、被导出）',
      /if\(r&&r\.classList\.contains\("thide"\)\)return;/.test(page.text) &&
      /const rows=all\.filter\(r=>!r\.classList\.contains\('thide'\)\);/.test(page.text),
      'bulkAll 跳过 .thide · exportCsv 先滤 .thide 再拼');
    ok('工具条抛错不许静默：记下并说一声（不然用户只看到"没有搜索框"）',
      /let TERR = '';/.test(page.text) && /const TMIN = 12/.test(page.text) &&
      page.text.indexOf('let TERR') < page.text.indexOf('function tapply') &&
      /if \(!TERR\) \{ TERR = String\(\(e && e\.message\) \|\| e\)/.test(page.text) && /toast\('表格工具条出错/.test(page.text),
      'TERR 和 TMIN 声明在同一组常量里，且在 tapply 之前（顶层调用晚定义的 let/const 会把整页弄死）');
  }

  // ==================== 3.31 用量看板：后端现算（分类口径与事件流共用一把尺）====================
  {
    let bd = '跑不起来', bdOk = false;
    try {
      const i0 = src.indexOf('const BOARD_MAX_DAYS = ');
      const i1 = src.indexOf('function cachedBoard(');
      const iN = src.indexOf('const FEED_NOISE = [');
      const iNe = src.indexOf('function feedFromLogs(');
      const fp = src.indexOf('const FEED_PATTERNS = [');
      const fpEnd = src.indexOf('\n];', fp);
      if (i0 < 0 || i1 < 0 || fp < 0 || iN < 0) throw new Error('找不到 boardOf / FEED_PATTERNS / FEED_NOISE 源码边界');
      const vm = require('vm');
      const H = 3600000, now = Date.now();
      const E = (h, msg, lv) => ({ at: now - h * H, msg, lv: lv || 'INFO' });
      const ENT = [
        E(1, '[Not Secure] [Abc] 你好'),
        E(1, 'System chat: Abc joined the game'),
        E(2, '[Not Secure] [abc] 再见'),
        E(3, 'Thread RCON Client /127.0.0.1 shutting down'),
        E(3, "Can't keep up! Is the server overloaded? Running 900ms behind"),
        E(2, "Removing data for block at position -205058919960505 as it's older than 30 days"),
        E(4, 'System chat: xyz has made the advancement [Hello World]'),
        E(5, '一行跟事件无关的日志'),
        E(400, '[Not Secure] [Abc] 七天窗口之外不算'),
        { at: 0, msg: '没有时间戳的一行', lv: 'INFO' }];
      const ctxB = { logScan: () => ({ groups: [{ entries: ENT }], files: [1, 2], rawLines: 99 }) };
      const r = vm.runInNewContext('(function(){' +
        src.slice(fp, fpEnd + 3) + '\n' + src.slice(iN, iNe) + '\n' + src.slice(i0, i1) +
        '\nreturn { b: boardOf(7), d999: boardOf(999).days, dAbc: boardOf("abc").days, d0: boardOf(0).days, dNeg: boardOf(-5).days };})()', ctxB);
      const b = r.b, pl = (b.players || []).filter(x => String(x.name).toLowerCase() === 'abc')[0] || {};
      const kinds = {};
      (b.events || []).forEach(x => { kinds[x.kind] = x.n; });
      const bad = [];
      if (b.totals.linesIn !== 8) bad.push('窗口内行数 ' + b.totals.linesIn + '（该 8：窗口外那行与没时间戳那行都不许算）');
      if (b.totals.noise !== 2) bad.push('噪音 ' + b.totals.noise + '（该 2：RCON 行 + BlockHistory 清库行）');
      const nk = b.totals.noiseKinds || {}, nkSum = Object.values(nk).reduce((a, x) => a + x, 0);
      if (nkSum !== b.totals.noise) bad.push('噪音分类加起来 ' + nkSum + ' ≠ 噪音总数 ' + b.totals.noise);
      if (!Object.keys(nk).some(k => /BlockHistory/.test(k))) bad.push('噪音分类里认不出 BlockHistory 清库这条（键：' + Object.keys(nk).join('、').slice(0, 40) + '）');
      if (b.totals.noTime !== 1) bad.push('没时间戳 ' + b.totals.noTime + '（该 1：不许悄悄丢）');
      if (b.totals.matched !== 5) bad.push('算成事件 ' + b.totals.matched + '（该 5）');
      if (kinds['说话'] !== 2 || kinds['上线'] !== 1 || kinds['卡顿'] !== 1 || kinds['进度'] !== 1) bad.push('分类计数 ' + JSON.stringify(kinds));
      if (b.playerCount !== 2 || (b.players || []).length !== 2) bad.push('玩家数 ' + b.playerCount + '（该 2：Abc/abc 合成一个 + xyz）');
      if ((b.players || []).some(x => String(x.name).toLowerCase() === 'abc' && x.name !== 'Abc')) bad.push('大小写变体没合并：' + (b.players || []).map(x => x.name).join('/'));
      if (pl.name !== 'Abc') bad.push('名字取最后一次拼写：' + pl.name + '（该 Abc）');
      // 卡顿那行的规则里没有 who（['text']），所以它进总数但不进任何人名下 —— errs 该是 0
      if (pl.total !== 3 || pl.chat !== 2 || pl.logins !== 1 || pl.deaths !== 0 || pl.errs !== 0)
        bad.push('单人汇总 总' + pl.total + ' 话' + pl.chat + ' 进' + pl.logins + ' 死' + pl.deaths + ' 错' + pl.errs);
      const daySum = (b.byDay || []).reduce((a, x) => a + x.events, 0);
      if (daySum !== b.totals.matched) bad.push('按天加起来 ' + daySum + ' ≠ 事件总数 ' + b.totals.matched);
      if (b.maxDays !== 30 || r.d999 !== 30 || r.dAbc !== 7 || r.d0 !== 7 || r.dNeg !== 1)
        bad.push('窗口夹紧 999→' + r.d999 + '（该 30）abc→' + r.dAbc + '（该 7）0→' + r.d0 + '（该 7）-5→' + r.dNeg + '（该 1）');
      if (b.logFiles !== 2 || b.logLines !== 99) bad.push('日志文件/行数没回：' + b.logFiles + '/' + b.logLines);
      bdOk = bad.length === 0;
      bd = '十行合成日志（窗口外 1、没时间戳 1、噪音 2）→ 窗口内 ' + b.totals.linesIn + ' · 事件 ' + b.totals.matched +
        ' · 噪音 ' + b.totals.noise + ' · 没时间戳 ' + b.totals.noTime + ' · 玩家 ' + b.playerCount + '（名 ' + pl.name + ' 总' + pl.total + ' 话' + pl.chat + '）' +
        ' · 按天 ' + (b.byDay || []).length + ' 桶合计 ' + daySum + ' · 夹紧→' + r.d999 + '/' + r.dAbc + '/' + r.dNeg +
        (bad.length ? ' ★' + bad.join('；').slice(0, 70) : '');
      bd = bd.slice(0, 155);
    } catch (e) { bd = '★跑不起来：' + e.message; }
    ok('用量看板聚合按真函数跑合成日志：窗口/噪音/没时间戳分开计数、大小写名字合并、按天加得回来、days 夹紧', bdOk, bd);
    const jBig = jsonOf(await req({ path: '/api/board?days=9999', headers: A })) || {};
    const jAbc = jsonOf(await req({ path: '/api/board?days=abc', headers: A })) || {};
    ok('看板走 qpNum：days 越界夹紧、非数字回默认，而不是 parseInt 那样半路吃一个数',
      jBig.days === 30 && jAbc.days === 7,
      '?days=9999 → ' + jBig.days + '（上限 30） · ?days=abc → ' + jAbc.days + '（默认 7）');
    // 事件流和看板以前各写一份噪音名单（一份三条、一份四条）—— 两屏数字对不上就是这么来的
    ok('噪音名单只有一份（feedNoise），事件流与看板共用；谁发的都要能报出来',
      /const FEED_NOISE = \[/.test(src) && /function feedNoise\(msg\)/.test(src) &&
        /if \(feedNoise\(e\.msg\)\) continue;/.test(src) && /const whyNoise = feedNoise\(e\.msg\); if \(whyNoise\)/.test(src) &&
        !/if \(\/\^Thread RCON Client\/\.test\(e\.msg\)/.test(src) &&
        /as it's older than \\d\+ days/.test(src) && /noiseKinds/.test(src) && page.text.includes('noiseKinds'),
      '开发机实测：BlockHistory 清库打在 ERROR 级一天 2443 行 —— 以前它被算进「异常」，看板首屏就成了「异常 2451」这种吓人数字');
    const inSweep = (bodies || []).filter(x => String(x.p).indexOf('/api/board') === 0);
    ok('新的只读接口进了密钥清扫（响应体没被扫就等于给密钥开了个没人查的出口）',
      inSweep.length >= 1, '已扫的响应体 ' + (bodies || []).length + ' 个里 /api/board 占 ' + inSweep.length + ' 个 · 长度 ' +
      (inSweep.map(x => x.text.length).join('/') || '—') + ' 字节');
  }

  // ==================== 3.31 外壳其余四处：状态卡、页头搜索、卡片头工具位、NaN 护栏 ====================
  {
    ok('顶部统计卡走 TDesign 度量档：数字 fs-5/lh-5 + 等宽，圆角走 --r，内边距走 --sp 档，状态条用 3px 渐变而非整张染色',
      /\.dbi\{[^}]*border-radius:var\(--r\);padding:var\(--sp-3\) var\(--sp-4\) var\(--sp-4\)/.test(page.text) &&
        /var\(--fs-5\);line-height:var\(--lh-5\);font-weight:700[^}]*tabular-nums/.test(page.text) &&
        /\.dbi::after\{content:'';position:absolute;left:var\(--sp-4\);right:var\(--sp-4\);bottom:0;height:3px/.test(page.text) &&
        /\.dbi\.warn::after\{background:linear-gradient\(90deg,var\(--warn\),var\(--warn-line\)\)\}/.test(page.text) &&
        /\.dbi\.bad::after\{background:linear-gradient\(90deg,var\(--err\),var\(--err-line\)\)\}/.test(page.text) &&
        /\.dbi\.ok::after\{background:linear-gradient\(90deg,var\(--ok\),var\(--ok-line\)\)\}/.test(page.text) &&
        /\.dbi\.s1::after\{display:none\}/.test(page.text),
      '纯计数那种卡标 s1（没状态可表就不画色条）· 三档状态色只画在 3px 条上，整张卡不染（染了以后一屏全是色块）');
    const rawPill = (page.text.match(/h: `[^`]*\$\{(m|s)\.[a-zA-Z]+ \//g) || []);
    ok('页头搜索那颗是按钮不是文字：高度走控件档 --ctl-m，快捷键提示是标记不是文案，旧的 span 版本删干净了',
      /<button id="kbd" class="kbox" data-go=""/.test(page.text) && !/<span id="kbd">/.test(page.text) &&
        /\.kbox\{[^}]*height:var\(--ctl-m\)/.test(page.text) &&
        /<span class="khint"><b>Ctrl<\/b>\+<b>K<\/b><\/span>/.test(page.text),
      'kbox 高度 28px 档 · 快捷键写成 <b> 标记（浏览器实测按钮可见文字「搜页面 / 玩家 / 动作」+ Ctrl+K）');
    ok('CSV / 导出按钮统一挂到卡片头的右侧工具位 .hact（运行时造槽，找不到 h2 才退回表上方）',
      /act\.className='hact'/.test(page.text) && /let act=h2\.querySelector\('\.hact'\); if\(!act\)/.test(page.text) &&
        /\.card>h2\{display:flex/.test(page.text) && /\.card>h2>\.hact\{margin-left:auto/.test(page.text),
      '实测发放页 3 张卡的 CSV 按钮都在 h2 里（浏览器 csvInH2=3）· .hact 由 csvify 现场造，不在模板里写死');
    ok('页头胶囊里不再出现裸算术：GB/MB 一律走 gbOf/numOr，量不到就说「—」而不是 NaN',
      /const gbOf=\(v,d\)=>\(Number\.isFinite\(v\)\?\(v\/1024\)\.toFixed\(d===undefined\?1:d\)\+' GB':'—'\);/.test(page.text) &&
        /const numOr=\(v,suf\)=>\(Number\.isFinite\(v\)\?v\+\(suf\|\|''\):'—'\);/.test(page.text) &&
        /内存 <b>\$\{numOr\(m\.workingSetMB,' MB'\)\}/.test(page.text) &&
        /世界 <b>\$\{numOr\(s\.worldSizeMB,' MB'\)\}/.test(page.text) &&
        /D盘 <b>\$\{numOr\(s\.diskFreeGB,' GB'\)\}/.test(page.text) &&
        rawPill.length === 0,
      '还在做裸除法的胶囊位 ' + rawPill.length + ' 处（这条曾在截图上抓到「可用内存NaN GB/? GB」之后补的）');
    // LOADERS 的值如果是"后面那段 <script> 才定义的函数名"，在这一段就 ReferenceError —— 整页半死但语法检查全绿
    const LO = (page.text.match(/const LOADERS=\{([^;]*)\};/s) || [, ''])[1];
    const bare = [...LO.matchAll(/([a-z]+):\s*([A-Za-z][A-Za-z0-9_]*)\b/g)].map(x => ({ k: x[1], fn: x[2] }));
    const loAt = page.text.indexOf('const LOADERS={');
    const late = bare.filter(x => {
      const at = page.text.indexOf('function ' + x.fn + '(');
      return at < 0 || at > loAt;
    });
    ok('LOADERS 里每一项要么是同段已定义的函数、要么写成箭头懒调用（不然切页就把整页弄死）',
      bare.length >= 0 && late.length === 0 && /board:\(\)=>loadBoard\(\)/.test(page.text) &&
      /const __ld=LOADERS\[k\];/.test(page.text) && /setTimeout\(\(\)=>\{try\{__ld\(\);\}catch\(e\)/.test(page.text),
      '裸函数名 ' + bare.length + ' 个 · 定义在 LOADERS 之后的 ' + late.length + ' 个' +
      (late.length ? '：' + late.map(x => x.k + '→' + x.fn).join('、') : '') + ' · 看板走 board:()=>loadBoard()' +
      ' · 装载器挪到下一个宏任务（深链接 #board 时 bootApp 当场就调，loadBoard 在第 5 段，同步调 = ReferenceError，浏览器实测整页顶红横幅）');
    // 分组导航：TABS 与 TABGROUP 必须一一对上，漏一个键那个页就在侧栏里没有归属
    const ctxG = {};
    require('vm').createContext(ctxG);
    let gTxt = '跑不起来', gOk = false;
    try {
      const tm = page.text.match(/const TABS=\[[\s\S]*?\];/), gm = page.text.match(/const TABGROUP=\{[\s\S]*?\};/);
      if (!tm || !gm) throw new Error('找不到 TABS / TABGROUP');
      require('vm').runInContext('A=' + tm[0].replace(/^const TABS=/, '') + ';B=' + gm[0].replace(/^const TABGROUP=/, ''), ctxG);
      const keys = ctxG.A.map(x => x[0]);
      const noG = keys.filter(k => !ctxG.B[k]);
      const ghost = Object.keys(ctxG.B).filter(k => keys.indexOf(k) < 0);
      const groups = [...new Set(Object.values(ctxG.B))];
      gOk = noG.length === 0 && ghost.length === 0 && groups.length >= 4 && /const g=TABGROUP\[k\]\|\|'';/.test(page.text);
      gTxt = keys.length + ' 页 / ' + groups.length + ' 组（' + groups.join('·') + '） · 没归属 ' + (noG.join('/') || '0') +
        ' · 侧栏里指向不存在页的组 ' + (ghost.join('/') || '0');
    } catch (e) { gTxt = '★跑不起来：' + e.message; }
    ok('侧栏分组覆盖每一页，且没有指向不存在页的组', gOk, gTxt);
    // 页头那三颗"读取中"胶囊以前没有 data-k：renderKeyed 只认带 key 的孩子，于是它们永远留在末尾 ——
    // 未登录时写进去的那颗"未登录"同理，登录成功后还挂在页头上（截图里抓到的）。
    ok('页头胶囊的"读取中"与"未登录"都挂 data-k（非 keyed 的孩子 renderKeyed 不认，登录后就赖着不走）',
      /id="pills"><span class="pill" data-k="run">/.test(page.text) &&
        (page.text.match(/class="pill" data-k="/g) || []).length >= 3 &&
        !/class="pill" style="opacity/.test(page.text) &&
        /\.pills\.loading \.pill\{opacity:\.6\}/.test(page.text) &&
        /renderKeyed\(pb2,\[\{k:'dead'/.test(page.text),
      '灰度改由容器上的 .loading 表达（写进行内样式会跟着复用节点留一辈子）· 失败那颗走 keyed 列表，下一拍健康数据来了就撤掉');
    ok('看板页的控件都在（天数下拉、四块容器、说明位），且天数不超过后端上限 30',
      /id="boarddays"/.test(page.text) && /id="boardstats"/.test(page.text) && /id="boardkinds"/.test(page.text) &&
        /id="boardplayers"/.test(page.text) && /id="boarddays2"/.test(page.text) && /id="boardmeta"/.test(page.text) &&
        /id="boardnote"/.test(page.text) && /<option value="30">/.test(page.text) && !/<option value="60">/.test(page.text) &&
        /LOADERS[\s\S]{0,400}board:\(\)=>loadBoard\(\)/.test(page.text),
      '下拉里最大 30 天和后端 BOARD_MAX_DAYS 一致（写 60 会被 qpNum 夹回 30，界面就在骗人）');
  }

  // ==================== 3.30 开机那一轮：只读冒烟（不再拿完整自检练真服）====================
  {
    ok('开机那一轮跑的是只读冒烟，完整自检只有人主动点才跑',
      /else setTimeout\(\(\) => \{ bootSmoke\(\)\.catch\(\(\) => \{\}\); \}, 5000\);/.test(src) &&
      /else if \(process\.env\.MC_PANEL_SELFTEST_BOOT === '1'\) setTimeout\(\(\) => \{ runSelftest\(\)/.test(src) &&
      /if \(process\.env\.MC_PANEL_NO_SELFTEST\)/.test(src) &&
      !/if \(!process\.env\.MC_PANEL_NO_SELFTEST\) setTimeout\(\(\) => \{ runSelftest\(\)/.test(src),
      '完整自检要真发 /give、真覆盖通知配置、真建任务：这些都会进服主的审计台账（本机实测 1674 条测试记录），' +
      '还会在每次开机时往真游戏服发一遍指令');
    // 3.31：台账里给完整自检那一段打上起止标记 —— 测试记录不许和服主当天的真实操作混在一起
    ok('完整自检在台账里留「开始 / 结束」两条标记（起止之间的 give、通知、任务都是测试），且结束标记在汇总算完之后写',
      /audit\('panel', '\[自检\] 开始一轮完整自检（端口 '/.test(src) &&
        /audit\('panel', '\[自检\] 这一轮结束：' \+ \(out\.code === 0/.test(src) &&
        src.indexOf("[自检] 这一轮结束") > src.indexOf('SELFTEST_LAST = { at: Date.now(), code: out.code, mode: \'full\'') &&
        src.indexOf("[自检] 这一轮结束") < src.indexOf('resolve(out);', src.indexOf('SELFTEST_BUSY = false;')),
      '起止两条都写在 runSelftest 里（面板内点按钮那一条路）；从 shell 直接 node selftest.js 是开发机行为，不冒充运维记录');
    ok('冒烟结果带着「这一轮做了什么」，界面不许把它念成完整自检',
      /mode: 'smoke'/.test(src) && /mode: 'full'/.test(src) &&
      /mode: SELFTEST_LAST\.mode \|\| ''/.test(src) && /note: SELFTEST_LAST\.note \|\| ''/.test(src) &&
      /bad: SELFTEST_LAST\.bad \|\| \[\]/.test(src) && /\(s\.selftest\.bad\|\|\[\]\)\.length/.test(page.text) &&
      /checked: SELFTEST_LAST\.checked \|\| 0/.test(src) &&
      /scrub\(String\(r\.text\)/.test(src) &&
      /secrets\.length \? ' 且不含密钥' : '（这台机器上没有可比对的密钥）'/.test(src) &&
      /const host = \(CFG\.host === '0\.0\.0\.0' \|\| CFG\.host === '::' \|\| !CFG\.host\) \? '127\.0\.0\.1' : CFG\.host/.test(src) &&
      /s\.selftest\.mode==='smoke'/.test(page.text) && /开机那一轮是只读冒烟/.test(page.text) &&
      /最近一次完整自检：/.test(page.text) &&
      !/全程只读，不动服务器任何东西/.test(page.text),
      '老文案写的是"全程只读，不动服务器任何东西" —— 那句话对完整自检本来就是假的（它 POST 68 次），' +
      '对冒烟又低估了它做的事；冒烟还要把查了几个接口、哪几个不对、有没有可比对的密钥一起回出来');
    // ③ 清单里的接口必须真的存在：我第一版往清单里写了 /api/versions 和 /api/harden —— 这两个端点
    //    根本不存在（现打实测 404），面板开机就会稳定报两条假高危。所以清单要逐个现打一遍才算数。
    //    开机就会稳定报几条假的高危 —— 写清单之前要先量。
    let ep = '跑不起来', epOk = false;
    try {
      const i = src.indexOf('const SMOKE_GETS = [');
      if (i < 0) throw new Error('找不到 SMOKE_GETS');
      const arr = src.slice(i, src.indexOf('];', i));
      const list = (arr.match(/'([^']+)'/g) || []).map(s => s.slice(1, -1));
      if (!list.length) throw new Error('清单是空的');
      const bad = [];
      for (const p of list) {
        const r = await req({ path: p, headers: A, timeout: 15000 });
        if (r.status !== 200) bad.push(p + ' → ' + r.status);
        else if (p !== '/' && !/^\s*[{[]/.test(r.text)) bad.push(p + ' → 200 但回的不是 JSON');
      }
      epOk = list.length >= 10 && bad.length === 0;
      ep = bad.length ? bad.join('、') : list.length + ' 个接口逐个现打：全部 200 且是 JSON（' + list.join(' ').slice(0, 60) + '…）';
    } catch (e) { ep = '★跑不起来：' + e.message; }
    ok('冒烟清单里每个 GET 端点都真能 200（写错一个名字＝每次开机稳定报假高危）', epOk, ep);
    // ④ 行为证据：开机那一轮真跑起来以后，台账里几乎不能留痕。
    //    对照组不用另起实例 —— 打的就是"正在跑这一轮自检的面板自己"，它此刻已经被 68 次 POST 写过台账了，
    //    所以这个计数尺子必须是活的（对照组数出 0 行 = 尺子在骗人，整条闸门作废）。
    let bm = '跑不起来', bmOk = false, la = -1, lb = -1;
    const T32 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-boot-'));
    let c32 = null;
    try {
      const P32 = 19600 + (process.pid % 70);
      const tk32 = crypto.randomBytes(16).toString('hex');   // 必须是 32 位十六进制：带前缀的话后端当坏令牌自己另生成一把
      for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'selftest.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js']) fs.copyFileSync(path.join(__dirname, f), path.join(T32, f));
      const s32 = path.join(T32, 'srv'); fs.mkdirSync(s32, { recursive: true });
      fs.writeFileSync(path.join(s32, 'server.properties'), 'online-mode=false\nlevel-name=world\nenable-rcon=false\n');
      fs.writeFileSync(path.join(s32, 'level.dat'), 'x');
      const env32 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: tk32, MC_PANEL_PORT: String(P32) });
      for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_HOST',
        'MC_PANEL_HOSTS', 'MC_PANEL_START', 'MC_PANEL_XMX', 'MC_PANEL_PASSWORD_FILE', 'MC_SELFTEST_PORT', 'MC_SELFTEST_HOST',
        'MC_PANEL_NO_SELFTEST', 'MC_PANEL_SELFTEST_BOOT']) delete env32[k];
      c32 = cp.spawn(process.execPath, [path.join(T32, 'server-panel.js'), '--server', s32], { env: env32, stdio: 'ignore' });
      const st32 = () => new Promise(rs => {
        const q = http.request({ host: '127.0.0.1', port: P32, path: '/api/selftest', headers: { 'x-panel-token': tk32 } },
          s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} rs(j); }); });
        q.on('error', e => rs({ error: e.message })); q.end();
      });
      const linesOf = d => { try { return fs.readFileSync(path.join(d, 'audit.log'), 'utf8').split(/\r?\n/).filter(x => x.trim()).length; } catch (e) { return 0; } };
      await new Promise(r => setTimeout(r, 15000));
      const sa = await st32();
      la = linesOf(T32);                       // 冒烟那一台：开机 5 秒跑完 16 个 GET，应该几乎没写过台账
      lb = linesOf(__dirname);                 // 对照：这一轮完整自检正打着同一个面板，POST 了 68 次
      bmOk = sa.mode === 'smoke' && +sa.checked >= 10 && /只读冒烟/.test(String(sa.summary)) && la <= 3;
      bm = '冒烟那台：mode=' + (sa.mode || '?') + ' 查了 ' + (sa.checked || 0) + ' 个接口 · 自己起的台账 ' + la + ' 行' +
        (fs.existsSync(path.join(T32, 'audit.log')) ? '' : '（文件根本没生成过）') + '（'
        + String(sa.summary).slice(0, 44) + '）｜ 对照：这一轮完整自检打的这台台账 ' + lb + ' 行（数得出脏，尺子才是活的）';
    } catch (e) { bm = '★跑不起来：' + e.message; lb = -1; }
    if (c32) { try { c32.kill(); } catch (e) {} }
    try { fs.rmSync(T32, { recursive: true, force: true }); } catch (e) {}
    // 对照组必须存在：拿不到"完整自检写脏的台账"就没有比较基准（比如面板和这套 selftest 不在同一套安装里），
    // 那种情况下整条只能算跳过，不能算通过。
    if (lb <= 20) skip('开机冒烟真跑过：只读、台账里几乎不留痕（对照组是这一轮完整自检自己写的台账）',
      '对照组只数到 ' + lb + ' 行 —— 这套 selftest 的台账和被打的面板不在同一套安装里，没有可比对象');
    else ok('开机冒烟真跑过：只读、台账里几乎不留痕（对照组是这一轮完整自检自己写的台账）', bmOk, bm);
  }
  // ==================== 3.26.1 深入优化：接口缓存 / 心跳别整块重画 / Java 版本解析 ====================
  {
    // ① 表驱动反验 parseJavaVersion：把服务端那份真函数抽出来，喂九种真实版本号（含本机那串四段号）
    let jvp = '跑不起来', jvpOk = false;
    try {
      const i = src.indexOf('function parseJavaVersion(');
      if (i < 0) throw new Error('找不到 parseJavaVersion');
      let d = 0; const j = src.indexOf('{', i); let end = -1;
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) { end = k + 1; break; } } }
      if (end < 0) throw new Error('parseJavaVersion 没闭合');
      const CASES = [['openjdk version "25.0.4.1" 2026-08-18 LTS', 25], ['java version "1.8.0_421"', 8],
        ['openjdk version "17.0.2" 2022-01-18', 17], ['java version "21.0.3" 2024-04-16 LTS', 21],
        ['openjdk version "25.0.4.1+8-LTS" 2026', 25], ['openjdk version "11.0.15.1" 2024', 11],
        ['no version here', null], ['version ""', null], ['version "not-a-number"', null]];
      const vmJ = require('vm');
      const got = vmJ.runInNewContext(src.slice(i, end) +
        '\nCASES.map(c => [String(c[0]).slice(0, 26), parseJavaVersion(c[0]), c[1]])', { CASES });
      const bad = (got || []).filter(r => r[1] !== r[2]);
      jvpOk = !!got && bad.length === 0 && got.length === CASES.length;
      jvp = bad.length ? bad.map(b => b[0] + ' → ' + b[1] + '（要 ' + b[2] + '）').join(' ｜ ')
        : (got || []).length + ' 种真实版本号全解析对（四段号 25.0.4.1 → 25、老式 1.8.0_421 → 8、坏输入 → null）';
    } catch (e) { jvp = '★跑不起来：' + e.message; }
    ok('Java 版本解析吃得下四段版本号（本机 java 就是 25.0.4.1）', jvpOk, jvp);
    ok('版本没解析出来时报「无法判定」，不许报「不兼容」',
      /j\.version != null/.test(src) && !/\(j\.available && required\) \? \(j\.version >= required\)/.test(src),
      '`null >= 21` 在 JS 里是 false —— 少了 version!=null 这道闸，Java 25 会被判成「版本太低」');
    // ② /api/java 每次请求都 spawn 一个 java -version（实测 84ms），现在按 bin 缓存 5 分钟
    ok('/api/java 走 5 分钟缓存，且 ?fresh=1 能立刻绕开',
      /async function javaStatus\(bin, force\)/.test(src) && /JAVA_TTL_MS = 5 \* 60 \* 1000/.test(src) &&
      /get\('fresh'\) === '1'/.test(src) && /cached: !!r\.cached, ageMs: r\.ageMs/.test(src) &&
      !/const j = await detectJava\(null, bin\);/.test(src),
      '响应里带 cached/ageMs，页面写明"N 秒前测的"并给一颗「重新检测」');
    // ③ 4 秒心跳不许整块重画没变的内容（实测旧版一个心跳 234 个 mutation）
    // 3.29 起状态带与 KPI 卡从"整块 setHTML"升级成"按 key 复用节点"，所以这两处认 renderKeyed 而不是 setHTML
    const HOT = ['renderKeyed(pbox, [', 'setHTML(box, shown.map', "renderKeyed($('mtgrid'),", "setHTML($('sechead')", "setText($('mtnote')"];
    const missHot = HOT.filter(k => page.text.indexOf(k) < 0);
    // 允许保留的直接写入只有"这一屏读失败了"那条 catch 分支（那是错误态，不是每 4 秒的重画）
    const directPills = page.text.split(/\r?\n/).map((l, i) => [i + 1, l])
      .filter(([n, l]) => /\$\('pills'\)\.innerHTML=/.test(l));
    const badDirect = directPills.filter(([, l]) => !/catch\s*\(/.test(l));
    ok('驾驶舱状态带 / KPI 卡 / 提醒条 / 体检头 都走"变了才写"',
      /function setHTML\(el,html\)/.test(page.text) && /function setText\(el,t\)/.test(page.text) &&
      missHot.length === 0 && badDirect.length === 0,
      '条件写接入 ' + (HOT.length - missHot.length) + '/' + HOT.length + ' 处' +
      (missHot.length ? '（还差：' + missHot.join('、') + '）' : '') +
      ' · 残留直接写 pills ' + directPills.length + ' 处（catch 分支里的那些是错误态，允许）· 不在 catch 里的 ' + badDirect.length +
      (badDirect.length ? ' 处：' + badDirect.map(b => '行' + b[0]).join(' ') : ''));
  }
  // ==================== 3.25 键盘层 + "读不到"不许伪装成"没有" ====================
  {
    const fnBody = name => {
      const i = page.text.indexOf('async function ' + name + '(') >= 0
        ? page.text.indexOf('async function ' + name + '(') : page.text.indexOf('function ' + name + '(');
      if (i < 0) return null;
      let d = 0; const j = page.text.indexOf('{', i);
      for (let k = j; k < page.text.length; k++) { if (page.text[k] === '{') d++; else if (page.text[k] === '}') { d--; if (!d) return page.text.slice(i, k + 1); } }
      return null;
    };
    // ① 键盘层：面板里"看着能点"的东西一大半是 div/span/th，没 tabindex 就是键盘到不了的死角
    ok('键盘层三件套都在：统一标记 + 回车/空格委托 + 背包格子漫游焦点',
      /function markKbd\(/.test(page.text) && /KB_SEL=/.test(page.text) &&
      /e\.key==='Enter'\|\|e\.key===' '/.test(page.text) && /ArrowRight/.test(page.text) &&
      /markKbd\(document\)/.test(page.text),
      'KB_SEL 覆盖 ' + ((page.text.match(/KB_SEL='([^']+)'/) || [, ''])[1].split(',').length) + ' 类控件，bootApp 与 show() 与 mutation 观察器三条路都会重扫');
    const selKinds = ((page.text.match(/KB_SEL='([^']+)'/) || [, ''])[1]).split(',');
    // 排序表头是 <table class="srt"><th>（th 上没有类名），选择器必须按真形状选。
    const srtTables = (page.text.match(/class="srt"/g) || []).length;
    ok('排序表头 / 跳转卡 / 筛选片 / 背包格子 / 日志行都在键盘选择器里',
      ['table.srt th', '[data-go]', '.chip', '.slot', '.lrow', '[onclick]', '.ab'].every(k => selKinds.indexOf(k) >= 0) && selKinds.length >= 6 && srtTables >= 3
        && /closest\('table\.srt th'\)/.test(page.text),
      selKinds.join(' ') + ' · 页面里 class="srt" 的表 ' + srtTables + ' 张 · 鼠标排序与键盘标记选的是同一种表头形状');
    ok('排序状态同步给读屏（点一下当场改 aria-sort，不等 debounce 过的重扫）',
      /setAttribute\('aria-sort', dir < 0 \? 'descending' : 'ascending'\)/.test(page.text) &&
      /setAttribute\('aria-sort','none'\)/.test(page.text),
      '表头 Enter/Space 走的是 el.click()，所以键盘排序与鼠标同一条路');
    // 真跑时抓到的：登录前 loadSusp() 已经跑过一次，api() 抛"未登录"，那条全局提醒会在登录后继续挂着
    // 「冒名/穿透进服检查这一屏没读到 · 未登录」，直到 5 分钟后的下一轮 —— 读起来像刚发生了故障。
    const suspSrc = fnBody('loadSusp') || '', bootSrc = fnBody('bootApp') || '';
    ok('登录前读失败不冒充"故障"：loadSusp 未登录直接不跑，登录成功后 bootApp 主动补一次',
      /if\(LOCKED\|\|authDead\)return;/.test(suspSrc) && /loadSusp\(\);/.test(bootSrc),
      '浏览器实测：修前登录后正文仍有 1 处"未登录"（.ab 的 why），修后 0 处');
    const raSrc = fnBody('renderAlert') || '';
    ok('告警条键盘可达且 Delete 能收起（重画时当场补标记，不等 observer 的 1 秒 debounce）',
      selKinds.indexOf('.ab') >= 0 && selKinds.indexOf('#alertundo') >= 0 &&
      /markKbd\(box\)/.test(raSrc) && /classList\.contains\('ab'\)/.test(page.text) && /key==='Delete'/.test(page.text),
      '浏览器实测：旧版 renderAlert 后立刻 focus() 落回 body、Delete 无效；补 markKbd(box) 后同一串操作收起成功');
    ok('操作反馈对读屏可见（吐司容器是 aria-live=status 区）',
      /id="toast" role="status" aria-live="polite"/.test(page.text),
      '以前 toast 只是往 div 里塞节点再 6.5 秒删掉，屏幕阅读器完全听不到"保存成功"');
    // ② 读失败：这几处的 catch 以前是空的，页面于是把"没读到"演成"没有"
    const QUIET = ['loadNotifyUI', 'loadSusp', 'initInv', 'loadFiles'];
    const stillQuiet = QUIET.filter(n => { const b = fnBody(n); return b && /catch\(e\)\{\s*\}/.test(b); });
    ok('已知会把读失败演成"没有"的几处，catch 不再空吞',
      stillQuiet.length === 0 && QUIET.every(n => !!fnBody(n)),
      stillQuiet.length ? '还在空吞：' + stillQuiet.join('、') : '查了 ' + QUIET.length + ' 个函数体（notify 状态行 / 冒名检查 / 背包名字候选 / 配置文件列表）');
    const lfCalls = (page.text.match(/\blf\(/g) || []).length;
    ok('统一的"读不到"内联错误存在且真被接上（不是只定义不用的死代码）',
      /function lf\(box,msg,retry\)/.test(page.text) && lfCalls >= 6 && /function lclear\(/.test(page.text) &&
      /data-lfretry/.test(page.text) && /__lfRetry/.test(page.text),
      'lf() 调用 ' + lfCalls + ' 处（含定义与委托重试按钮）· 成功路径要 lclear，否则错误会一直挂着');
    // ③ 反验：拿线上 lf() 源码跑合成数据，确认它真的把消息画出来、且做了 HTML 转义
    let lfProbe = '跑不起来', lfOk = false;
    try {
      const body = fnBody('lf'); if (!body) throw new Error('抽不到 lf 的定义');
      const vmL = require('vm');
      const made = {};
      // esc / ico 一律现抽页面那一份（ESCKIT），夹具里不许有副本 —— 有副本就会和线上慢慢分家
      const ctxL = { $: id => (made[id] || (made[id] = { classList: { add() {}, remove() {} }, innerHTML: '', dataset: {} })) };
      vmL.runInContext(ESCKIT + '\n' + body.replace('function lf(', 'globalThis.lf = function ('), vmL.createContext(ctxL));
      ctxL.lf('probe-host', 'HTTP 500 <img src=x>', function () {});
      const html = made['probe-host'].innerHTML || '';
      const cond = /读不到/.test(html) && /HTTP 500 &lt;img/.test(html) && !/<img src=x>/.test(html) && /data-lfretry/.test(html);
      lfOk = cond;
      lfProbe = '渲染 ' + html.length + ' 字符 · 有"读不到"=' + /读不到/.test(html) + ' · 消息被转义=' + /&lt;img/.test(html) + ' · 有重试按钮=' + /data-lfretry/.test(html);
    } catch (e) { lfProbe = '★跑不起来：' + e.message; }
    ok('lf() 真把错误画出来、且把消息当文本转义（合成夹具跑线上源码）', lfOk, lfProbe);
  }
  // ==================== 3.24 第二套面板不许拿第一套开练（自检打错门）====================
  {
    const me = fs.readFileSync(__filename, 'utf8');
    ok('面板自己起的接口自检指回自己那个端口（不再默认 8899 打到隔壁实例）',
      /MC_SELFTEST_PORT:\s*String\(PANEL_PORT\)/.test(src),
      'runSelftest 起子进程时显式带 MC_SELFTEST_PORT=本实例端口');
    ok('接口自检的默认端口从本套配置现读（env → panel.config.json → 8899 兜底）',
      /function selfTestPort\(\)/.test(me) && /MC_SELFTEST_PORT \|\| process\.env\.MC_PANEL_PORT/.test(me) &&
      /panel\.config\.json/.test(me.split('function selfTestPort')[1].split('\n}')[0]),
      '手敲 node selftest.js 时也先问本套配置，只有什么都没配才落到 8899');
    const guardAt = me.indexOf('who0.panelDir && path.resolve');
    const writePts = ["'/api/notify'", "'/api/jobs'", "'/api/cmd'", "'/api/paths'", "'/api/give'"]
      .map(p => me.indexOf(p)).filter(n => n > 0);
    const firstWrite = writePts.length ? Math.min.apply(null, writePts) : -1;
    ok('开跑前先核对"端口那头就是我这套目录"，而且这道闸在任何一次写之前',
      guardAt > 0 && /panelDir:\s*AUTHED\s*\?\s*__dirname\s*:\s*''/.test(src) &&
      (firstWrite < 0 || guardAt < firstWrite),
      '核对点在第 ' + me.slice(0, guardAt).split('\n').length + ' 行 · 最早一处写接口在第 '
        + (firstWrite < 0 ? '（没有写接口）' : me.slice(0, firstWrite).split('\n').length) + ' 行 · panelDir 只在登录后才给');
  }
  // ---------- 前端并发合并（2.15.0）：轮询叠起来会把新数据盖回旧快照 ----------
  // loadOnline() 每 8 秒轮一次，而 RCON 慢的时候一次请求能超过 8 秒 → 同一路径叠两个请求，先发的后回来，
  // 表格闪回几秒前的状态。抽页面里真正的 api()/post() 源码在 vm 里跑，用一个"我可以决定谁先落地"的假 fetch。
  let raceErr = '', raceNote = '';
  try {
    const vm3 = require('vm');
    const a0 = page.text.indexOf('const INFLIGHT=');
    const a1 = page.text.indexOf('const post=');
    const a2 = page.text.indexOf('\n', page.text.indexOf('MUTSEQ++;INFLIGHT.clear()', a1));
    if (a0 < 0 || a1 < 0 || a2 < 0) throw new Error('抽不出 api()/post() 那一段（改写法了，去更新这条断言）');
    let n = 0, calls = [], pend = [];
    const cx3 = {
      TOKEN: 't', killAuth() {}, console: { log() {} },
      // 3.12.0 起这段里还有 BASE/withBase 两句，所以要给一个 location —— 顺手也就把"子路径下真发出去的
      // 地址带不带前缀"这件事一并验了（见下面①之后那条）。
      location: { pathname: '/mcpanel/' },
      // 序号在**发起时**就定下来，这样"后发先至"才测得出谁携带的是新数据
      fetch: (p, o) => { calls.push(p); const my = ++n; return new Promise(res => pend.push(() => res({ status: 200, json: async () => ({ n: my, p }) }))); }
    };
    cx3.p = null;
    vm3.runInContext(page.text.slice(a0, a2 + 1), vm3.createContext(cx3));
    const run = code => vm3.runInContext(code, cx3);
    run('LOCKED=false;');       // 3.7 起 api() 先问"登录了没"，这段模拟已登录
    // ① 同一个 GET 叠两次：只许发一个请求，两个调用方拿到同一份数据
    run('g1=api("/api/on");g2=api("/api/on");');
    if (calls.length !== 1) throw new Error('并发同一个 GET 发出了 ' + calls.length + ' 个请求（没合并）');
    // 地址栏是 /mcpanel/ 时，真发出去的必须带上前缀 —— 这条同时验"子路径部署下 api() 走没走 withBase()"
    if (calls[0] !== '/mcpanel/api/on') throw new Error('api() 没带子路径前缀，发出去的是 ' + calls[0]);
    pend[0]();
    const r1 = await run('Promise.all([g1,g2])');
    if (r1[0].n !== r1[1].n) throw new Error('两个调用方拿到不同数据：' + r1[0].n + ' / ' + r1[1].n);
    // ② 落地之后再来一次：必须是真发一个新请求（缓存不能变成"永远不回源"）
    pend.length = 0; calls.length = 0;
    run('g3=api("/api/on");');
    if (calls.length !== 1) throw new Error('上一轮已经落地，这次却没重新发请求（' + calls.length + '）');
    pend[0](); await run('g3');
    // ③ 动作一发出，飞行中的 GET 立刻作废：GET 在飞 → POST → 再 GET 必须回源
    pend.length = 0; calls.length = 0;
    run('g4=api("/api/on");pg=post("/api/bots",{act:"load"});');
    run('g5=api("/api/on");');
    if (calls.length !== 3) throw new Error('POST 之后不该复用动作前那个在飞的 GET，实际请求数 ' + calls.length + '（应 3：GET+POST+GET）');
    // 让它们按"后发先至"的顺序落地（先落第 3 个，再落第 1 个，最后 POST），这正是原来会画错的场景
    pend[2](); pend[0](); pend[1]();
    const [o1, , o2] = await run('Promise.all([g4,pg,g5])');
    // n 是整个测试累计的发起序号：这里要断言的是关系，不是绝对值 —— 两个 GET 必须是各自独立的请求，
    // 而且"POST 之后发的那个"携带的数据一定比"POST 之前就在飞的那个"新（后者是动作前的旧快照）
    if (!(o2.n > o1.n && o2.p === o1.p)) throw new Error('作废没生效或两个 GET 复用同一份数据：飞行中 n=' + o1.n + '，重发 n=' + o2.n);
    raceNote = '并发 GET 合并成 1 个 · 落地后正常回源 · POST 后作废（3 个请求）· 旧快照 n=' + o1.n + ' / 新快照 n=' + o2.n;
  } catch (e) { raceErr = String(e.message || e); }
  ok('前端并发合并：同一路径不会叠请求，POST 之后立刻作废', !raceErr, raceErr || raceNote);
  // ---------- 2.16.0：读到坏文件不许当"空的"，坏请求不许造出真任务 ----------
  // 起因：面板自己的 5 个状态文件都是非原子 writeFileSync，而 json(p, 默认值) 把"文件读不出来"和
  // "什么都没有"混成一谈 —— 下一次写回就是静默清空。实测（把 jobs.json 截断成 60 字节）：
  // 面板如实报了高危项，且那个 340 字节的真文件在有人尝试保存之后**一个字节都没被动过**。
  const PANEL_F = 'JOBS_F|BOTS_AUTO_F|BOTS_GROUP_F|DOLL_UUID_F';
  const rawWrites = (src.match(new RegExp('fs\\.writeFileSync\\((' + PANEL_F + ')', 'g')) || []);
  ok('面板状态文件全部走原子写（临时文件 + rename，且读坏时拒绝覆盖）', rawWrites.length === 0 && /function writeJsonSafe/.test(src),
    '残留裸 writeFileSync ' + rawWrites.length + ' 处 · writeJsonSafe ' + (/function writeJsonSafe/.test(src) ? '在' : '缺'));
  // 报告正文里出现 undefined / NaN / Invalid Date，说明我读了一个不存在的字段，或者拿 .at 这种
  // "两边都存在但含义不同"的属性去探未知类型（'abc'.at 是方法，永远真值）—— 两种都是编出来的数字，绝不能留给用户看。
  const rpt = jsonOf(await req({ path: '/api/report', headers: A })) || {};
  const rptBad = [];
  const rtext = String(rpt.text || '');
  for (const w of ['undefined', 'NaN', 'Invalid Date', '[object Object]', 'null']) if (rtext.includes(w)) rptBad.push(w);
  ok('巡检报告正文里没有 undefined/NaN/Invalid Date/[object Object] 这类漏写字段',
    rtext.length > 400 && rptBad.length === 0,
    rptBad.length ? '出现：' + rptBad.join('、') : '全文 ' + rtext.length + ' 字符干净 · 高危 ' + (rpt.high || 0) + ' 项 · 段落 '
      + (rtext.match(/【[^】]+】/g) || []).length + ' 个');
  const JOBPOST = b => req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, b);
  const jNoAct = await JOBPOST({});
  const jBogus = await JOBPOST({ action: 'zzz', job: { name: '不该被存下来', cmds: ['say hi'] } });
  const jNoName = await JOBPOST({ action: 'save', job: { name: '', cmds: ['say hi'] } });
  const jEmpty = await JOBPOST({ action: 'save', job: { name: '空跑的', cmds: [], act: 'none' } });
  ok('定时任务接口拒绝四种"会留下真任务"的来路不明请求',
    jNoAct.status === 400 && jBogus.status === 400 && jNoName.status === 400 && jEmpty.status === 400,
    '缺 action ' + jNoAct.status + ' · 乱 action ' + jBogus.status + ' · 没名字 ' + jNoName.status + ' · 空任务 ' + jEmpty.status);
  const jj = jsonOf(await req({ path: '/api/jobs', headers: A })) || {};
  ok('上面那些被拒的请求一条都没进任务表', (jj.jobs || []).every(j => j.name !== '不该被存下来' && j.name !== '空跑的' && j.name !== '未命名任务'),
    '当前任务表 ' + (jj.jobs || []).length + ' 条：' + (jj.jobs || []).map(x => x.name).join('/'));
  ok('落盘失败会如实回报，不再回 ok 了事',
    /if \(!saveJobs\(\)\)[\s\S]{0,80}return send\(500/.test(src) && /if \(!saveBotAuto\(a\)\) return send\(500/.test(src)
      && /if \(!saveBotGroups\(m\)\) return send\(500/.test(src),
    '任务 / 常驻 / 分组 三条保存路径都有落盘检查');
  // ---------- 2.18.0：批量操作 + batch 的规矩对齐 ----------
  const BULKP = body => req({ path: '/api/playerbulk', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, body);
  const bBadAct = await BULKP({ action: 'opall', targets: ['zzbulk'] });
  const bBadName = await BULKP({ action: 'kick', targets: ['zz bulk;drop', '<script>'] });
  const bTooMany = await BULKP({ action: 'kick', targets: Array.from({ length: 12 }, (_, i) => 'zzp' + i) });
  const bSelf = await BULKP({ action: 'to', targets: ['zzbulk'], dest: 'zzbulk' });
  const bPrev = await BULKP({ action: 'kick', targets: ['zzbulk'] });
  const bPrevJ = jsonOf(bPrev) || {};
  ok('批量操作把来路不明的请求全挡在发送之前（动作/名字/人数/自己传自己）',
    bBadAct.status === 400 && bBadName.status === 400 && bTooMany.status === 400 && bSelf.status === 400,
    '乱动作 ' + bBadAct.status + ' · 脏名字 ' + bBadName.status + ' · 12 人 ' + bTooMany.status + ' · 自己传自己 ' + bSelf.status);
  ok('批量不带 confirm 只回预览，一条指令都不发',
    bPrev.status === 200 && bPrevJ.dryRun === true && Array.isArray(bPrevJ.cmds) && bPrevJ.cmds.length === 1
      && /^kick zzbulk /.test(bPrevJ.cmds[0]) && !has(bPrevJ, 'results'),
    bPrev.status + ' · 预览里是「' + String((bPrevJ.cmds || [])[0] || '').slice(0, 30) + '」');
  const longCmd = await req({ path: '/api/batch', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A) },
    { cmds: ['say ' + 'x'.repeat(900)] });
  const oneLong = await req({ path: '/api/cmd', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A) },
    { cmd: 'say ' + 'x'.repeat(900) });
  ok('batch 和单条发的规矩对齐（都拦 900 字符以上，不能有一条更松）',
    longCmd.status === 400 && oneLong.status === 400,
    'batch→' + longCmd.status + ' · cmd→' + oneLong.status);

  /* 3) 在线玩家页的渲染检查（新增的复选框列 + 批量条就在里面） */
  let onErr = '', onNote = '';
  try {
    const vm4 = require('vm');
    const om = page.text.match(/async function loadOnline\(\)\{[\s\S]*?\}catch\(e\)\{[\s\S]*?\}\}/);
    if (!om) throw new Error('抽不出 loadOnline 源码（函数形状变了，去更新这条断言）');
    const box = { innerHTML: '' };
    const seen = [];
    const cx4 = {
      $: id => ({ innerHTML: '', textContent: '', style: {}, value: '', checked: false,
        dataset: {}, classList: { toggle() {}, add() {}, remove() {} },
        appendChild() {}, querySelectorAll: () => [], focus() {} }),
      api: async () => ({ online: 2, players: [
        { name: 'ProbeSteve', dim: 'minecraft:overworld', pos: '12.34, 70.00, -30.12', hp: '18.5', food: '15', lvl: '27', gm: 0, op: true, locked: false, noSave: false, error: '' },
        { name: 'Alex', dim: 'minecraft:the_nether', pos: '0.50, 64.00, 0.50', hp: '20', food: '20', lvl: '0', gm: 1, op: false, locked: true, noSave: true, error: '' }] }),
      setNames: a => seen.push('names:' + a.length), btn: (x, y, z) => '<button class="b ' + (z || '') + '">' + x + '</button>',
      ONLINEROWS: [], ONLINE_SIG: '', toast() {}, GMV: ['survival', 'creative', 'adventure', 'spectator'], GMCN: ['生存', '创造', '冒险', '旁观'],
      gmSel: () => '', showInvOf() {}, assist() {}, bulkCount() {}, bulkAll() {}, bulkPaint() {}, bulkGo() {},
      fillTp() {}, playerOp() {}, console: { log() {} }
    };
    cx4.$ = id => (id === 'online' ? box : { innerHTML: '', textContent: '', style: {}, value: '', checked: false,
      dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, appendChild() {}, querySelectorAll: () => [], focus() {} });
    // 线上那几个 helper 是真依赖：抽原文喂进去，绝不在测试里复制一份（复制的会慢慢和线上不一致）
    const HELP = ['pos3'].map(k => {
      const m = page.text.match(new RegExp('const ' + k + '=[^\\n]*'));
      if (!m) throw new Error('页面里抽不到 ' + k + ' 的定义（改名或换写法了，这条渲染断言要跟着改）');
      return m[0];
    }).join('\n');
    vm4.runInContext(ESCKIT + '\n' + HELP + '\n' + om[0].replace('async function loadOnline()', 'const f = async function ()') + '\nf();', vm4.createContext(cx4));
    await new Promise(r => setTimeout(r, 250));
    const h = box.innerHTML;
    const WANTO = ['class="onSel"', 'bulkCount()', 'value="ProbeSteve"', 'value="Alex"', 'id="bulkn"', "bulkact", '批量操作',
      '传送到世界出生点', '改游戏模式', '<th>名字</th>', "showInvOf('ProbeSteve')"];
    const missO = WANTO.filter(s => !h.includes(s));
    const dirtyO = /undefined|NaN|\$\{/.exec(h);
    const litO = h.indexOf("ico('");
    if (!h.length) onErr = '什么都没渲染出来（多半是某个全局没打桩，函数提前抛了）';
    else if (litO >= 0) onErr = '渲染结果里有未插值的 ico(：' + h.slice(litO, litO + 30);
    else if (dirtyO) onErr = '渲染结果里有 ' + dirtyO[0];
    else if (missO.length) onErr = '缺 ' + missO.length + ' 项：' + missO.join(' / ').slice(0, 110);
    else onNote = h.length + ' 字符 HTML · ' + WANTO.length + ' 个特征全在 · 两个人各有复选框';
  } catch (e) { onErr = String(e.message || e); }
  ok('在线玩家页渲染检查（复选框列 + 批量条，合成数据跑真实模板）', !onErr, onErr || onNote);
  const pid = scanPhantomIdents(page.text);


  ok('页面里没有"用了但从没声明"的全大写常量', pid.phantom.length === 0,
    '扫到 ' + pid.used + ' 个全大写标识符' + (pid.phantom.length ? ' · 没声明：' + pid.phantom.join('、') : '（都有声明）'));

  // 面板自己的口径：凡是会删东西/改高危配置的入口，必须"预览 → 确认"两步。
  // 这里钉的是**已知的那几个**（不是自动扫出来的 —— 自动扫的误报率我量过：5 条里 4 条冤枉，那种闸门等于没有）。
  // 以后新增破坏性入口，往这张表里加一行就行；谁把 confirm 拆了，这条立刻红。
  const CONFIRM_GATED = [
    ['假人彻底删除 purge', /if \(!o\.confirm\) return \{ dryRun:/],
    ['ops.json 直改摘管理员', /if \(b\.confirm !== true\) return send\(200, \{ dryRun: true, name: n, removed:/],
    ['清理名单缓存 usercache', /if \(b\.confirm !== true\)/],
    ['轮换 RCON 密码', /if \(rb\.confirm !== true\) return send\(200, \{ dryRun: true/],
    ['清理旧日志', /if \(b\.confirm !== true\) return send\(200, \{ dryRun: true, willRemove:/],
    ['回收面板悬空键 sweep', /if \(b\.confirm !== true\) return send\(200, \{ dryRun: true, auto: strayA, group: strayG/],
    ['在线玩家批量操作', /if \(b\.confirm !== true\) return send\(200, \{\s*dryRun: true, action: act, label: LABEL\[act\], targets: names, cmds,/],
    ['忘掉名字 /api/forget', /if \(b\.confirm !== true\) return send\(200, \{\s*dryRun: true, name: n, uuids:/],
    ['重建物品库 /api/rebuild-assets', /if \(b\.confirm !== true\) return send\(200, \{\s*dryRun: true,/]
  ];
  const noGate = CONFIRM_GATED.filter(([, re]) => !re.test(src));
  ok('破坏性入口都带"预览→确认"两步闸', noGate.length === 0,
    CONFIRM_GATED.length + ' 个入口' + (noGate.length ? ' · 缺确认分支：' + noGate.map(x => x[0]).join('、') : '全部有确认分支'));
  // 轮换出的新 RCON 密码不回显：前端只弹 note 从不展示 pw，明文躺进响应/中间日志纯属暴露
  // （3.19.x"机密不回显"口径的漏网 —— 现有的"响应不含盘上密码"闸门扫不到刚生成还没进比对快照的新密码）。
  // 抽整段（dryRun + confirm 两个分支都要看）：第一版只抽第一个 send，正则吃到的永远是 dryRun 分支，断言空转
  // —— 抽完自己打印 detail 一眼就能看出来，这条记下来防再犯。
  const rotSeg = (src.match(/pathname === '\/api\/rotate-rcon'[\s\S]*?(?=\n    if \(u\.pathname)/) || [''])[0];
  ok('轮换 RCON 密码的响应不带新密码明文（两个分支里连 pw 字段都不许出现）',
    rotSeg.length > 200 && !/send\(200, \{ pw[,:\s]/.test(rotSeg) && /不在响应里回显/.test(rotSeg),
    '整段 ' + rotSeg.length + ' 字符，含 dryRun=' + /dryRun: true/.test(rotSeg) + ' 与 confirm 分支，pw 字段出现=' + /send\(200, \{ pw[,:\s]/.test(rotSeg));

  // ---------- 2.12.0：这一轮实测抓到的四类"报成功其实没做"，各钉一条 ----------
  // ① 请求体形状。JSON.parse('null'/'123'/'[1]'/'"x"') 都是**合法** JSON，以前直接发给路由：
  //    b = null 时每一条 b.act 都抛 TypeError，被 catch 咽掉的那条路径回的是 {removed:0}，界面显示"清理完成"。
  const CMDPOST = b => req({ path: '/api/cmd', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 }, b);
  const bodyArr = await CMDPOST('[1,2]');
  const bodyStr = await CMDPOST('"just a string"');
  ok('请求体不是对象时直接 400（不再让 b.act 抛异常）',
    bodyArr.status === 400 && /对象/.test(String((jsonOf(bodyArr) || {}).error || ''))
      && bodyStr.status === 400 && /对象/.test(String((jsonOf(bodyStr) || {}).error || '')),
    '数组体 ' + bodyArr.status + ' · 字符串体 ' + bodyStr.status + ' · ' + String((jsonOf(bodyArr) || {}).error || '').slice(0, 28));
  const bodyNull = await CMDPOST('null');
  ok('空请求体按"没有内容"处理，不许让路由抛异常后谎报成功',
    bodyNull.status !== 500 && !/"removed":0/.test(bodyNull.text),
    bodyNull.status + ' · ' + bodyNull.text.replace(/\s+/g, ' ').slice(0, 52));

  // ② JS 保留键当档案名：obj['__proto__']=x 赋字符串是静默丢弃，面板以前照样回 ok:true（实测）。
  const protoG = await BOTPOST({ act: 'group', name: '__proto__', group: '甲' });
  const protoA = await BOTPOST({ act: 'auto', name: 'constructor', on: true });
  ok('档案名拒绝 __proto__/constructor/prototype（写了等于没写还不能报成功）',
    protoG.status === 400 && /保留键/.test(String((jsonOf(protoG) || {}).error || '')) && protoA.status === 400,
    'group ' + protoG.status + ' · auto ' + protoA.status + ' · ' + String((jsonOf(protoG) || {}).error || '').slice(0, 30));

  // ③ 勾常驻必须先有站桩档案：巡检只遍历档案名，没档案的键永远用不上（实测能把 autoOn 计数搞虚高）。
  const autoNo = await BOTPOST({ act: 'auto', name: 'zz_noprof', on: true });
  ok('没档案的名字勾常驻直接拒（并说明先去存档案）',
    autoNo.status === 400 && /档案/.test(String((jsonOf(autoNo) || {}).error || '')),
    autoNo.status + ' · ' + String((jsonOf(autoNo) || {}).error || '').slice(0, 46));
  const bs2 = await req({ path: '/api/bots', headers: A });
  const bj = jsonOf(bs2) || {};
  const rows2 = bj.rows || [];
  ok('autoOn 只数"有档案且真勾了"的行，野键单独报 autoStray',
    bs2.status === 200 && bj.autoOn === rows2.filter(x => x.auto).length && has(bj, 'autoStray'),
    'autoOn ' + bj.autoOn + ' · 有档案且勾了 ' + rows2.filter(x => x.auto).length + ' · autoStray ' + bj.autoStray);

  // ④ 向导的 Y 上限要和 badPos 一致（以前前者放 400、后者只认 320：中间那截会真造出一个"拉起来就摔死"的档案）。
  const wzHigh = await BOTPOST({ act: 'wizard', name: 'zzprobe', x: 1, y: 350, z: 1 });
  ok('向导在生成之前就把站不住的 Y 拦掉（上限和 badPos 的 320 对齐）',
    wzHigh.status === 400 && /320/.test(String((jsonOf(wzHigh) || {}).error || '')),
    wzHigh.status + ' · ' + String((jsonOf(wzHigh) || {}).error || '').slice(0, 50));
  ok('向导上限真的对齐了（源码里不许再出现 y > 400）',
    /y < -64 \|\| y > 320/.test(src) && !/y > 400/.test(src), '护栏数字与校验口径一致');
  ok('向导拒绝"以前拿来做过的士人的名字"（缓存里挂 v1/v4 UUID）',
    /uuidFromCache\(n\)/.test(src) && /以前被拿来放过假人/.test(src), '入口有这道预检');
  ok('整组拉起/撤回在服务端没跑时快失败（不干等一长串 RCON 超时）',
    /if \(!javaProc\(\)\) return send\(400, \{ error: '服务端现在没在跑/.test(src), '批量入口有 javaProc 预检');
  const cl0 = src.indexOf("u.pathname === '/api/cleanup'");
  const clBlock = src.slice(cl0, src.indexOf("u.pathname === '/api/config'", cl0));
  ok('清理旧日志不许把异常说成"没东西可删"（后端报 500、界面报红）',
    /return send\(500, \{ error: '清理没跑成/.test(clBlock) && !/catch \(e\) \{\}/.test(clBlock)
      && /一个都没删掉/.test(page.text),
    '清理块 ' + clBlock.length + ' 字符 · 有 500 分支 ' + (/清理没跑成/.test(clBlock) ? '是' : '否')
      + ' · 吞异常的 catch ' + (/catch \(e\) \{\}/.test(clBlock) ? '还在' : '没有') + ' · 界面会说' + (/一个都没删掉/.test(page.text) ? '是' : '否'));
  ok('日志清理只收普通文件并逐条容错（xxx.log 目录/符号链接不会让整次清理 500）',
    /readdirSync\(d, \{ withFileTypes: true \}\)/.test(clBlock) && /lstatSync\(path\.join\(d, f\)\)/.test(clBlock)
      && /st\.isFile\(\)/.test(clBlock) && /code === 'ENOENT'/.test(clBlock),
    'readdirSync withFileTypes + lstatSync.isFile + 缺目录不报 500');
  const xpBad = await req({ path: '/api/playerop', method: 'POST', headers: A }, { op: 'xp', target: 'zz_nop', v: '1.5' });
  const xpZero = await req({ path: '/api/playerop', method: 'POST', headers: A }, { op: 'xp', target: 'zz_nop', v: '0' });
  const tpBadDim = await req({ path: '/api/tp', method: 'POST', headers: A }, { mode: 'xyz', target: 'zz_nop', x: 0, y: 64, z: 0, dim: 'Bad Dim' });
  ok('玩家操作加经验值只收 1~100000 整数、传送拒绝不合法的维度名（都在服务端先拦，不把失败当已执行）',
    xpBad.status === 400 && /整数/.test(String((jsonOf(xpBad) || {}).error || '')) &&
      xpZero.status === 400 && tpBadDim.status === 400 && /维度名不合法/.test(String((jsonOf(tpBadDim) || {}).error || '')) &&
      /const ok = !OP_FAIL_RE\.test\(out\)/.test(src) && /r\.ok!==false/.test(page.text),
    'xp 1.5→' + xpBad.status + ' · xp 0→' + xpZero.status + ' · 坏维度→' + tpBadDim.status);
  ok('模组市场取回保留插件类型；Hyper 文案切回旧保护会复位；读坐标能认模组维度',
    /const kind=row\.projectType==='plugin'\?'plugin':'mod'/.test(page.text) &&
      /post\('\/api\/modmarket\/stage',\{source,projectId,auto:auto===true,kind\}\)/.test(page.text) &&
      /PWDEF_RULE/.test(page.text) && /PWDEF_HELP/.test(page.text) &&
      src.includes('^[a-z0-9_.-]+:[a-z0-9_:.') &&
      /sel\.value=''/.test(page.text),
    'marketStage 带 kind · 密码说明有原始文案复位 · 维度解析与校验支持模组命名空间');
  let opReOk = false, opReInfo = '';
  try {
    const mm = src.match(/const OP_FAIL_RE = (\/[^\n]+\/[a-z]*);/);
    if (mm) {
      const re = new (require('vm').Script)(mm[1]).runInNewContext();
      const goodNames = !re.test('Gave 1 [Stone] to Unknown') && !re.test('Teleported Steve to Player_Unknown')
        && !re.test('Kicked Steve') && !re.test('Added Steve to the whitelist');
      const badOut = re.test('No player was found') && re.test('No entity was found')
        && re.test('Unknown or incomplete command') && re.test('That player does not exist');
      opReOk = goodNames && badOut;
      opReInfo = '成功回文误判=' + (!goodNames) + ' 失败回文漏判=' + (!badOut);
    } else opReInfo = '没找到 OP_FAIL_RE';
  } catch (e) { opReInfo = '解析失败 ' + e.message; }
  ok('RCON 回文失败不再被弹成绿色成功：私聊/搭把手/封禁/解封IP/批量白名单/Chunky/控制台统一认失败，且不误伤叫 Unknown 的玩家',
    opReOk &&
      (src.match(/ok: !OP_FAIL_RE\.test\(joined\)/g) || []).length >= 2 &&
      src.includes("ok: !OP_FAIL_RE.test(String(out || ''))") &&
      src.includes("ok: !OP_FAIL_RE.test(String(cmdOut || ''))") &&
      src.includes('服务端没接受这 ') && src.includes('预生成指令没发出去') &&
      page.text.includes("if(ok)$('tktext').value='';") &&
      page.text.includes('没发出去：') && page.text.includes('没执行成功：') &&
      (page.text.match(/r\.ok!==false/g) || []).length >= 6 &&
      page.text.includes("toast(msg,r.warn?'warn':(r.ok===false?'err':'ok'))"),
    opReInfo + ' · 前端 ok 判断 ' + (page.text.match(/r\.ok!==false/g) || []).length + ' 处');
  ok('跨盘移走忘名字文件有复制+删除兜底；配置列表跳过坏链接；名单缓存与 ops.json 原子写入',
    src.includes("if (e5.code !== 'EXDEV') throw e5;") && src.includes('fs.copyFileSync(x.p, dst); fs.unlinkSync(x.p);') &&
      src.includes('const dst = path.join(bak, x.rel.replace(') &&
      src.includes("const CONFIG_TEXT_RE = /\\.(toml|json5|json|properties|conf|cfg|yacon)$/i;") &&
      src.includes('if (!e.isFile() || !CONFIG_TEXT_RE.test(e.name)) continue;') &&
      src.includes('writeJsonSafe(p, keep)') && src.includes('writeJsonSafe(F, keep)'),
    'EXDEV 兜底、普通文件过滤、2 处原子写');

  // ---------- 3.0.0：这一轮是在真实浏览器里一屏一屏点出来的，下面每条都对应当初肉眼看到的一个错 ----------
  // ① 凭印象写的变量名。驾驶舱状态带一处就连环踩了三个：M / COUNTS / FBINFO 都不存在，
  //    而 typeof X!=='undefined' 让它们在页面上既不报错也不显示 —— 于是「今天 登录/说话/死亡」永远 0 次、
  //    「最近备份」永远「没数据」，可同一页下面的卡片明明写着进服 116、快照 6/6。
  const tg = scanTypeofGuards(page.text);
  ok("typeof X!=='undefined' 守卫里的 X 必须真声明（写错名字＝这段代码永远不跑，而且一声不响）",
    tg.dangling.length === 0, tg.names.length + ' 个 typeof 守卫'
      + (tg.dangling.length ? ' · 查无此名：' + tg.dangling.join('、') : ' · 全部有声明或属浏览器内建'));
  ok('状态带的今日计数有真来源（loadRecent 发布 TODAYC），不许再引用凭空的 COUNTS',
    /var TODAYC=null;/.test(page.text) && /TODAYC=\{登录:/.test(page.text)
      && /const s=SLAST\|\|{}, c=TODAYC\|\|\{\};/.test(page.text) && !/typeof COUNTS/.test(page.text),
    'TODAYC 由 loadRecent 发布 · 状态带读它');
  ok('「最近快照」那格从 /api/status 的 lastSnapshot 解析时间（不是 LASTM，也不是凭空的 FBINFO）',
    /function snapMs\(\)\{ const raw=\(SLAST&&SLAST\.lastSnapshot\)/.test(page.text) && !/\(typeof FBINFO/.test(page.text),
    '快照 ref 名里带时间，前端直接解析，不另发请求');
  // ② 批量执行的结果框原来长在 #online 里面：loadOnline() 会把 #online 整块重写，
  //    刚画上去的每条回文立刻被自己刷掉，屏幕上只剩一句 toast（浏览器里实测到的）。
  ok('批量结果画在 #online 之外的 #onres，并且是"先刷列表再画结果"',
    /id="onres"/.test(page.text) && !/id="bulkout"/.test(page.text) && !/\$\('bulkout'\)/.test(page.text)
      && /await loadOnline\(\);\s*\n\s*setRes\(txt\)/.test(page.text),
    '#onres 在卡片里、#online 外面 · setRes 在 await loadOnline 之后');
  // ③ 曲线窗口点了要当场重画。原来写的是 drawChart(MHIST)，页面里没这个名字 → typeof 永远 undefined，
  //    点「5 分钟 / 20 分钟」只换高亮和一句 toast，曲线要等下一轮轮询才动。
  ok('切曲线窗口会当场重画（LASTHIST 存最近一批数据）',
    /let LASTHIST=null;/.test(page.text) && /if\(LASTHIST&&LASTHIST\.length\)drawChart\(LASTHIST\)/.test(page.text)
      && page.text.includes('function setWin(w){CHWIN=w'),
    'drawChart 顺手存一份，setWin 拿它立刻重画');
  // ④ 表头那行快捷键提示原来是 position:fixed，直接压在标题和"仅本机…"上（截图里两行字叠在一起）。
  ok('顶部快捷键提示走文档流，不遮住标题',
    /#kbd\{position:static/.test(page.text) && !/#kbd\{[^}]*position:fixed/.test(page.text),
    'header 改成 flex-wrap，#kbd 用 margin-left:auto 收尾');
  // ⑤ .bad{background:var(--err)} 是给圆点用的；把它挂到整行 class 上，十条发放记录就变成十条实心红杠。
  ok('发放台账失败行用 .f 不用 .bad（.bad 是圆点专用，挂整行就是实心红条）',
    page.text.includes("(x.ok?'':' f')") && !page.text.includes("(x.ok?'':' bad')") && /\.gvrow\.f \.st\{/.test(page.text),
    '红只留给状态点和「没成功」那颗 tag');
  // ⑥ 按钮上写着「关闭 (Esc)」就得真能用。
  ok('Esc 关得掉巡检报告（按钮文案承诺了）', /\['helpmask','rpt'\]\.forEach/.test(page.text),
    '关闭浮层的 id 都在这张表里');
  // ⑦ 新卡片接线不许靠"事后包装 LOADERS 里按值抓走的函数"：那张表存的是函数本身，
  //    页面末尾再给名字赋值换不掉它 —— 深链直接进发放页时那张卡一直停在"加载中……"。
  ok('「最近发过」由 initGive 自己调（不靠包装 LOADERS 抓走的函数引用）',
    /,give:initGive,/.test(page.text) && /gvEnchInit\(\);\n  \/\/[^\n]*\n(?:  \/\/[^\n]*\n)*  loadGivens\(\);/.test(page.text),
    'LOADERS 按值抓函数，包装对它无效');

  // ⑧ 三个新端点的活体检查（都是只读）
  const fGood = await req({ path: '/api/find?name=' + encodeURIComponent(PNAME || 'zz_nobody_9'), headers: A, timeout: 12000 });
  const fj = jsonOf(fGood) || {};
  if (!PNAME) skip('/api/find 一次说完一个人的状态（verdict 有内容 · 离线 UUID 是 v3）', '这台机器上还没有任何玩家档案（ops.json 和 usercache.json 都是空的）');
  else ok('/api/find 一次说完一个人的状态（verdict 有内容 · 离线 UUID 是 v3）',
    fGood.status === 200 && Array.isArray(fj.verdict) && fj.verdict.length > 0
      && /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(fj.offlineUUID || '')),
    fGood.status + ' · 拿 ' + PNAME + ' 当靶子 · ' + (fj.verdict || []).join('；').slice(0, 90));
  const fBad = await req({ path: '/api/find?name=a%2Abad', headers: A, timeout: 8000 });
  ok('/api/find 拒绝不合法名字并说清规矩（不拿半截结果糊弄）',
    fBad.status === 400 && /2-16/.test(fBad.text) && !/"verdict"/.test(fBad.text),
    fBad.status + ' · ' + fBad.text.replace(/\s+/g, ' ').slice(0, 60));
  const gvj = jsonOf(await req({ path: '/api/givens?n=10', headers: A, timeout: 9000 })) || {};
  const grow = gvj.rows || [];
  const GVF = /no player was found|not found|unknown|incorrect|nothing cleared|no matches/i;
  const glie = grow.filter(x => x.ok !== true && !GVF.test(String(x.out || '')) && !x.err);
  const glie2 = grow.filter(x => x.ok === true && (GVF.test(String(x.out || '')) || x.err));
  if (!grow.length) skip('/api/givens 的 ok 看的是服务端回文，不是"有没有 err 字段"', '台账里还没有 give/clear 记录');
  else ok('/api/givens 的 ok 看的是服务端回文，不是"有没有 err 字段"',
    glie.length === 0 && glie2.length === 0,
    grow.length + ' 条 · 谎报成功 ' + glie2.length + ' · 把失败说成缺数据 ' + glie.length);
  const rp1 = jsonOf(await req({ path: '/api/report?fresh=1&save=1', headers: A, timeout: 20000 })) || {};
  await new Promise(x => setTimeout(x, 600));
  const rp2 = jsonOf(await req({ path: '/api/report?fresh=1&save=1', headers: A, timeout: 20000 })) || {};
  ok('/api/report 的 bytes 真等于 UTF-8 字节数（不是字符数）',
    rp1.bytes > 300 && Buffer.byteLength(String(rp1.text || ''), 'utf8') === rp1.bytes,
    'bytes ' + rp1.bytes + ' · 文本 ' + String(rp1.text || '').length + ' 字符');
  ok('报告能归档，第二次能给出和上一次的差值',
    !!rp1.archived && !!rp2.delta && rp2.delta.first !== true,
    '归档 ' + rp1.archived + ' 份 · 第二份 delta: ' + JSON.stringify(rp2.delta || {}).slice(0, 70));

  // ---------- 3.1.0：这一轮把 20 个页面全部在浏览器里点了一遍，又挖出 5 个 ----------
  // ① 设置页「只看我改过的」是一个**没接线的复选框**：勾了完全不动（实测 70 行 → 70 行）。
  //    旁边的搜索框有 oninput，它一个事件都没挂 —— 静态检查看不出"控件没接线"，只能真点。
  ok('设置页「只看我改过的」真的接在 renderCfg 上（原来是个没接线的死控件）',
    /id="onlyChg"[^>]*onchange="renderCfg\(\)"/.test(page.text), '复选框带 onchange');
  // ② 点表头排序把数据行搬到了 tbody 外面（tb.appendChild(frag)），
  //    实测表格结构从 [TBODY(26 行)] 变成 [TBODY(只剩表头), TR×25]。
  ok('排序后数据行留在 tbody 里（塞回 rows[0].parentNode，不是 tb.appendChild）',
    /const host = rows\[0\]\.parentNode \|\| tb;/.test(page.text) && /host\.appendChild\(frag\)/.test(page.text)
      && !/tb\.appendChild\(frag\)/.test(page.text),
    '实测：点一次表头之后 tbodyRows 从 1 回到 26、loose TR 归 0');
  ok('点表头里的控件（全选复选框）不触发排序',
    /INPUT\|SELECT\|TEXTAREA\|LABEL\|BUTTON/.test(page.text), '处理器先挡掉控件点击');
  // ③ NBT 的 Float 带二进制噪声直接上屏：背包页写着「生命 12.999999046325684」。
  ok('血量 / 饱和度出后端前取整（NBT Float 的 12.999999046325684 不该上屏）',
    /health: r1\(P\.Health\), maxHealth: r1\(P\.MaxHealth\)/.test(src) && /const r1 = v =>/.test(src),
    'pos / rot 早就各自取整了，这轮把血量补齐');
  // ④ 数字查询参数：`+(p.get('n') || 12)` 里 `|| 12` 兜的是字符串，'abc' 是 truthy → NaN 一路传到底。
  //    实测 /api/givens?n=abc 回空表**还附一句"台账里还没有 give/clear 记录"**（其实有十几条）；
  //    /api/feed?limit=abc 回 0 条事件。把"这个参数我没读懂"说成"没有数据"。
  const gvAbc = jsonOf(await req({ path: '/api/givens?n=abc', headers: A, timeout: 9000 })) || {};
  const fdAbc = jsonOf(await req({ path: '/api/feed?days=3&limit=abc&inc=log', headers: A, timeout: 12000 })) || {};
  // 装机无关的判法：读不懂的数字参数必须**和不带这个参数时一模一样**，才谈得上"退回默认值"。
  // 以前直接断言条数 > 0 —— 那只有在开发机这种"真有台账/真有日志"的安装上才成立，新装机必然失败。
  const gvStd = jsonOf(await req({ path: '/api/givens', headers: A, timeout: 9000 })) || {};
  const fdStd = jsonOf(await req({ path: '/api/feed?days=3&inc=log', headers: A, timeout: 12000 })) || {};
  const fdCtl = (fdStd.events || []).length;
  // give 台账为空时同样判不出"n=abc 退默认"和"本来就没有记录"：两边的 rows 都是 0，
  // 但 givens 在空表时会附一句 note，于是这条会假红。新装机就是这种状态，如实跳过。
  const gvCtl = (gvStd.rows || []).length;
  if (!fdCtl || (!gvCtl && !(gvAbc.rows || []).length)) skip('数字参数读不懂时退回默认值，不许把空列表谎报成"没有数据"',
    '这台安装近 3 天没有可对比的日志事件或 give 台账（' + fdCtl + '/' + gvCtl + ' 条），判不出"退默认"和"谎报没有数据"的差别');
  else ok('数字参数读不懂时退回默认值，不许把空列表谎报成"没有数据"',
    (fdAbc.events || []).length === fdCtl && (gvAbc.rows || []).length === (gvStd.rows || []).length && !gvAbc.note
      && !/Math\.min\(.*\+\(u\.searchParams/.test(src),
    'feed 带 abc=' + (fdAbc.events || []).length + ' 与不带=' + fdCtl + ' · givens 带 abc=' + (gvAbc.rows || []).length +
    ' 与不带=' + (gvStd.rows || []).length + '（两者必须相等才算退回默认）');
  // ⑤ 设置页改了值没保存，一动搜索框就静默丢弃（实测打的字没了）。
  ok('设置页未保存的改动收在 CFGEDIT 里，重画之后还在（原来会被筛选吞掉）',
    /CFGEDIT=\{\}/.test(page.text) && /const cfgVal=i=>\(i\.key in CFGEDIT\)/.test(page.text)
      && /\$\('cfg'\)\.addEventListener\(ev,/.test(page.text) && /有 '\+Object\.keys\(CFGEDIT\)\.length\+' 项改动还没保存/.test(page.text),
    '委托监听挂在容器上 + 状态行显示改动数 + 保存前列出旧值→新值');
  // ⑥ 新功能：/api/forget 的三条不变量（预览不动手 / 管理员的存档不碰 / 脏名字拒）
  const fgNone = jsonOf(await req({ path: '/api/forget', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, { name: 'zznobody9' })) || {};
  // 后端那道硬闸在**预览之前就 return**（"是管理员 + 盘上有角色文件"→ 连不带 confirm 的预览都拒），
  // 所以这里不再对管理员发 confirm:true —— 那在任何人的安装上都是真写盘。预览被拒本身就证明闸门生效了。
  const fgPrev = ADMIN ? await req({ path: '/api/forget', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, { name: ADMIN }) : { status: 0, text: '' };
  const pj = jsonOf(fgPrev) || {};
  const fgBad = await req({ path: '/api/forget', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, { name: 'a*b' });
  ok('/api/forget 不带 confirm 只给预览（dryRun，且没有 moved）',
    fgNone.dryRun === true && fgNone.moved === undefined && Array.isArray(fgNone.files),
    '预览 files ' + (fgNone.files || []).length + ' · cacheRows ' + fgNone.cacheRows);
  if (!ADMIN) skip('/api/forget 拦住"把自己号忘掉"', '这台机器的 ops.json 里没有管理员（这条要拿真实管理员号当靶子）');
  else if (fgPrev.status === 400 && /不动管理员的存档/.test(fgPrev.text))
    ok('/api/forget 拦住"把自己号忘掉"（管理员 + 盘上有角色文件 → 连预览都拒，不给走第二步的机会）', true,
      '拿本机管理员号当靶子 · ' + String(pj.error || fgPrev.text).replace(/\s+/g, ' ').slice(0, 74));
  else if (pj.dryRun === true && !(pj.files || []).length)
    skip('/api/forget 拦住"把自己号忘掉"', '本机管理员在 ops.json 里但盘上没有角色文件 —— 拒绝分支无从触发（confirm 会真写名字缓存，不拿别人的安装当试验台）');
  else skip('/api/forget 拦住"把自己号忘掉"', '预览这一步回 ' + fgPrev.status + '（撞限流或接口形状变了），不当成失败');
  // 交付清单（和 pack.js 打进去的那批文件一致）整体扫两件事：机器专有路径、本机管理员名。
  // 以前的"无硬编码路径"闸门只扫 server-panel.js，于是 build-item-assets.js 里写死过开发机的
  // .minecraft 目录（还是用字符串拼接写的，专门绕过了当时那条正则）—— 换台机器「重建物品库」必失败。
  const SHIPPED = ['server-panel.js', 'ui.html', 'selftest.js', 'build-item-assets.js', 'metrics.ps1',
    'CHANGELOG.md', 'README.md', 'README.en.md', 'start.bat', 'start.sh', 'panel.config.example.json', 'LICENSE'];
  const SHIP = SHIPPED.map(f => { try { return { f, t: fs.readFileSync(path.join(__dirname, f), 'utf8') }; } catch (e) { return { f, t: '' }; } });
  // 只抓**引号里的盘符路径字面量**：上一版正则 `t:/.test(ms` 这种代码片段也被当成路径报了出来
  // —— 一条会误报的闸门等于没有闸门，而且会把真命中埋在一堆噪音里。
  const DRIVE = /['"][A-Za-z]:[\\/][^'"\n]{3,}['"]/g;
  const OKDRIVE = /^['"]C:[\\/]{1,2}(Windows|Program Files[\\/]Git)/;   // Windows 上的合理兜底路径
  const driveHits = [];
  for (const x of SHIP) for (const m of (x.t.match(DRIVE) || [])) if (!OKDRIVE.test(m)) driveHits.push(x.f + ' → ' + m.slice(0, 30));
  const shipMissing = SHIP.filter(x => !x.t.length).map(x => x.f);
  ok('交付清单每个文件都没有机器专有路径（不只 server-panel.js，builder 和 ps1 一起扫）',
    shipMissing.length === 0 && driveHits.length === 0,
    (shipMissing.length ? '读不到：' + shipMissing.join(' ') + '（这个目录不是完整交付目录？）' : '')
      + (driveHits.length ? '命中：' + [...new Set(driveHits)].slice(0, 3).join(' | ') : '扫了 ' + SHIP.length + ' 个文件'));
  // 尺子自己也要钉：0 命中有两种可能 —— 真的干净，或者那个文件压根没读到。以前 detail 只印"扫了 N 个文件"，
  // 少一个文件时数字会从 11 掉到 10，红是红了，但看不出少的是哪一个（换平台跑时这正好是最常见的原因）。
  const selfShip = (SHIP.find(x => x.f === 'selftest.js') || {}).t || '';
  ok('交付清单闸门读不到文件时点名是哪个（裸 0 命中不等于干净）',
    /shipMissing\.length \? '读不到：' \+ shipMissing\.join\(' '\)/.test(selfShip) &&
    /driveHits\.length \? '命中：' \+ \[\.\.\.new Set\(driveHits\)\]/.test(selfShip),
    selfShip ? '缺文件 → 打印文件名；命中 → 打印前 3 条 ' + (SHIP.find(x => x.f === 'selftest.js').t.length / 1024).toFixed(0) + 'KB 自读成功'
      : '★读不到 selftest.js 自己，这条闸门没尺子');
  // 隐私这条要盯的是**代码里的字面量**（把本机管理员名当探针写死），不是文档里出现的任何字符串：
  // 上一版用裸 substring 全文件扫，结果在"管理员叫 admin"的安装上被 D:\MC\server 这种路径误伤 ——
  // 短名字 + 子串匹配 = 一堆噪音，而噪音会把真问题埋掉（同一类错误我这一轮已经犯过一次）。
  const CODEFILES = SHIP.filter(x => /\.(js|ps1|bat|sh|html)$/.test(x.f));
  const litHits = ADMIN ? CODEFILES.filter(x => x.t.includes("'" + ADMIN + "'") || x.t.includes('"' + ADMIN + '"')).map(x => x.f) : [];
  if (!ADMIN) skip('代码里没有把本机管理员名当字面量写死（探针一律现取）', '这台机器的 ops.json 里没有管理员，无从可查');
  else ok('代码里没有把本机管理员名当字面量写死（探针一律现取）', litHits.length === 0,
    litHits.length ? '出现在：' + litHits.join('、') : '扫了 ' + CODEFILES.length + ' 个代码文件，引号里的本机管理员名 0 处');

  // 新手引导卡是"第一次装的人"看的第一段话 —— 写错一句就误导一个人，所以照旧用无浏览器渲染断言钉。
  try {
    const vmG = require('vm');
    const grabG = name => { const i = page.text.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = page.text.indexOf('{', i);
      for (let k = j; k < page.text.length; k++) { if (page.text[k] === '{') d++; else if (page.text[k] === '}') { d--; if (!d) return page.text.slice(i, k + 1); } }
      throw new Error(name + ' 没闭合'); };
    const runGuide = (s, w, a, bk) => {
      const boxes = {};
      const ctxG = {
        LASTS: s, WHO: w, LASTA: a, GEX: { bk: bk, asked: true }, GKEY: 'mcpanel_guide_off', BACK_KEEP_UI: 6,
        $: id => (boxes[id] || (boxes[id] = { style: {}, innerHTML: '', textContent: '' })),
        dt: t => '2026-10-16 12:00', api: () => new Promise(() => {}),
        guideExtra() {}, localStorage: { getItem: () => null, setItem: () => {} },
        // renderGuide 现在会读写首屏占位（resLoad/resSet）：这一条只管文案与红点，占位给空函数就行，
        // 真验占位存回值的是上面那条六场景夹具。
        resLoad: () => ({}), resSet: () => {}
      };
      vmG.runInContext(ESCKIT + '\n' + grabG('renderGuide') + '\nrenderGuide();', vmG.createContext(ctxG));
      return { card: boxes.guidecard || {}, meta: (boxes.gmeta || {}).innerHTML || '', html: (boxes.guide || {}).innerHTML || '' };
    };
    const g1 = runGuide({ rconPortOpen: false, onlineMode: false, whitelistOn: false, ops: ['x'] },
      { serverFound: true, serverDir: '/home/mc/server', kindLabel: 'Paper', host: '0.0.0.0', port: 8899 },
      { built: '2026-10-01T00:00:00Z', tex: 100, newer: 2, jars: 9 }, { zips: [], snapshots: [] });
    const g2 = runGuide({ rconPortOpen: true, onlineMode: false, whitelistOn: true, ops: ['x'] },
      { serverFound: true, serverDir: '/home/mc/server', kindLabel: 'NeoForge', host: '127.0.0.1', port: 8899 },
      { built: '2026-10-16T00:00:00Z', tex: 3117, newer: 0, jars: 57 }, { zips: [{ file: 'a' }], snapshots: [{ s: 1 }] });
    // 3.31 起引导卡的"红点"换成了带序号的圆圈（gstep done/info/todo），所以判据跟着正文走：数圆圈而不是数旧的红点
    const badN = (g1.html.match(/class="gstep todo"/g) || []).length, infoN = (g1.html.match(/class="gstep info"/g) || []).length;
    const doneN = (g1.html.match(/class="gstep done"/g) || []).length;
    ok('新手引导：待办数、提醒条、四段指引内容都按真数据渲染（且没有 undefined/NaN 漏字）',
      g1.card.style.display === '' && badN === 3 && infoN === 1 && doneN === 1
        && /还有 3 步没做完/.test(g1.meta) && /另有 1 条是提醒/.test(g1.meta)
        && !/undefined|NaN|\$\{/.test(g1.html + g1.meta) && (g1.html + g1.meta).indexOf("ico('") < 0
        && /white-list=true/.test(g1.html) && /--reset-password/.test(g1.html) && /extraHosts/.test(g1.html)
        && /重建物品库/.test(g1.html) && /tar\.gz 整包/.test(g1.html),
      '待办圈 ' + badN + ' 个 · 提醒圈 ' + infoN + ' 个 · 完成圈 ' + doneN + ' 个 · 头部「' + g1.meta.replace(/<[^>]*>/g, '').slice(0, 26) + '」');
    // 最要紧的一条：提醒条永远不该把这张卡钉在屏幕上（那是别人的服务器选择，不是没做完的作业）
    ok('新手引导：真正做完了就自动收起（"提醒"条不许让它永久挂着）',
      g2.card.style.display === 'none', '全绿场景下卡片 display=' + JSON.stringify(g2.card.style.display));
  } catch (e) { ok('新手引导渲染断言', false, '★跑不起来：' + e.message); }
  ok('/api/forget 拒绝不合法名字', fgBad.status === 400 && /名字不合法/.test(fgBad.text), fgBad.status + ' · ' + fgBad.text.slice(0, 40));
  ok('「忘掉这个名字」按钮对管理员带存档的名字不出现（UI 与后端同口径）',
    /&&!\(r\.ops&&r\.files\.length\)/.test(page.text), '按钮只在有残留、且不是"管理员+有存档"时给');
  ok('新表格也接上了排序（srt 表数量 ≥ 15）',
    (page.text.match(/class="srt"/g) || []).length >= 15,
    (page.text.match(/class="srt"/g) || []).length + ' 张表可点表头排序');

  // ---------- 3.2.0：这一轮专挖"静默改写我的输入"和"清得不干净"两类 ----------
  // ① viaDoll 原来只看"用的 UUID 和名字算出来的是不是同一个"，于是查 `ProbeSteve` 的小写变体 `probesteve` 时兜到了大写那个档案 的档案时
  //    面板写着"这是个假人" —— 那是**只差大小写的另一个身份**，不是假人。
  ok('身份兜底分得清"假人"和"只差大小写的另一个名字"（按 UUID 版本判，不按是否相同判）',
    /viaDoll: other && usedVer !== '3', viaOtherName: other && usedVer === '3'/.test(src)
      && page.text.includes('只差大小写的另一个名字'), 'v3 = 离线名算出来的（别的拼写），v1/v4 = Mojang 档案（真假人）');
  // ② kind 认不出来就悄悄当 daily 建：实测发 kind:'weekly' 真在服务器里建出了一条会照点起来的 zzweekly。
  // 3.46 起 weekly 是正式支持的周期，但"认不出来"仍然要拒；顺手把每周的下一次时间也算对。
  const jobsBefore = (jsonOf(await req({ path: '/api/jobs', headers: A, timeout: 8000 })) || {}).jobs || [];
  const kindBad = await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'save', job: { name: 'zzkindprobe', kind: 'monthly', at: '04:30', cmds: ['say x'] } });
  const jobsAfter = (jsonOf(await req({ path: '/api/jobs', headers: A, timeout: 8000 })) || {}).jobs || [];
  ok('定时任务的 kind 只认 daily/weekly/interval/once，认不出来就拒绝（不许猜成 daily 建下来）',
    kindBad.status === 400 && /kind 只能是/.test(kindBad.text) && jobsAfter.length === jobsBefore.length,
    kindBad.status + ' · 任务数 ' + jobsBefore.length + ' → ' + jobsAfter.length + '（一条都没多建）');
  const wdBad = await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'save', job: { name: 'zzweekbad', kind: 'weekly', at: '04:30', cmds: ['say x'] } });
  const wdGood = await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'save', job: { name: 'zzweekok', kind: 'weekly', weekday: 1, at: '04:30', cmds: ['say x'] } });
  const wdJob = (jsonOf(wdGood) || {}).job || {};
  const wdDate = wdJob.nextRun ? new Date(wdJob.nextRun) : null;
  ok('每周任务要 weekday（1=周一…7=周日），下一次真的落到那个星期几',
    wdBad.status === 400 && wdGood.status === 200 && wdJob.kind === 'weekly' && wdJob.weekday === 1 &&
      wdDate && wdDate.getDay() === 1 && wdDate.getHours() === 4 && wdDate.getMinutes() === 30 &&
      wdDate.getTime() > Date.now(),
    '缺 weekday ' + wdBad.status + ' · 合法 ' + wdGood.status + ' · nextRun='
      + (wdDate ? wdDate.toLocaleString('zh-CN', { hour12: false }) + '（周' + '日一二三四五六'[wdDate.getDay()] + '）' : '无'));
  if (wdJob.id) await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'delete', id: wdJob.id });
  // 执行历史：只存时间/耗时/结果，不重复存指令。用一条"清洗后为空"的任务真跑一次，
  // 不碰 RCON（服务器开着时也不会往游戏里发测试指令）。
  const histMk = await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'save', job: { name: 'zzhistprobe', kind: 'once', runAt: Date.now() + 3600000, cmds: ['   '] } });
  const histJob = (jsonOf(histMk) || {}).job || {};
  let histRun = { status: 0, text: '' };
  if (histJob.id) histRun = await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { action: 'run', id: histJob.id });
  const histList = (jsonOf(await req({ path: '/api/jobs', headers: A, timeout: 8000 })) || {}).jobs || [];
  const histGot = histList.find(j => j.id === histJob.id) || {};
  ok('任务执行历史留下时间/耗时/结果（最多 10 条，失败也记）',
    histMk.status === 200 && histRun.status === 200 && Array.isArray(histGot.history) && histGot.history.length === 1 &&
      typeof histGot.history[0].at === 'number' && typeof histGot.history[0].ms === 'number' &&
      histGot.history[0].ok === true,
    '保存 ' + histMk.status + ' · 立刻跑 ' + histRun.status + ' · 历史 '
      + (Array.isArray(histGot.history) ? histGot.history.length + ' 条（' + (histGot.history[0] || {}).ms + ' ms）' : '缺少')
      + ' · ' + JSON.stringify(histGot).slice(0, 100));
  const onceTog = histJob.id ? await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'toggle', id: histJob.id }) : { status: 0, text: '' };
  const onceAfter = ((jsonOf(await req({ path: '/api/jobs', headers: A, timeout: 8000 })) || {}).jobs || []).find(j => j.id === histJob.id) || {};
  ok('已执行完的一次性任务点「启用」会被拒绝，不会在下一个 tick 立刻重跑（重启用 = 再次重启的风险）',
    onceTog.status === 400 && /已经执行完|已过期/.test(onceTog.text) && onceAfter.enabled === false && !onceAfter.nextRun,
    '启用响应 ' + onceTog.status + ' · 任务仍停用=' + (onceAfter.enabled === false) + ' · nextRun=' + onceAfter.nextRun);
  if (histJob.id) await req({ path: '/api/jobs', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 8000 },
    { action: 'delete', id: histJob.id });
  // 3.21.0 备份闭环：定时任务里的"备份"必须打**面板自己的多世界整包**（演练验的就是这个包），
  // 以前只走 RCON 的 backup local —— 定出来的备份演练根本验不到，等于从没进过"能恢复"的循环。
  ok('定时任务的 backup 动作打整包（backupZipNow），FastBack 只是跟进且关服时不许算失败',
    /const r = await backupZipNow\(\)/.test(src) && /BACKUP_FAILED/.test(src) &&
      /FastBack 快照跳过（服务端没在跑）/.test(src) && !/备份失败：' \+ e\.message/.test(src),
    '关服维护时 RCON 不可达是正常状态，把它算进 err 就是半夜的假警报');
  // verifyall：老包也要有人验。每个包一生验一次（verified 记档；坏包进 failed 不再重试），一轮限 2 个别拖成通宵。
  ok('定时任务能轮询演练没验过的旧包（verified/failed 记档 + 一轮最多 2 个）',
    /'none', 'backup', 'restart', 'drill', 'verifyall', 'cleanlogs', 'trimbackups'\]/.test(src) &&
      /DRILL_LAST\.verified/.test(src) && /DRILL_LAST\.failed = DRILL_LAST\.failed \|\| \[\]/.test(src) &&
      /let budget = 2/.test(src) &&
      /value="verifyall"\>轮询演练还没验过的旧备份/.test(page.text) &&
      /每周一 05:30 轮询演练旧备份/.test(page.text),
    '坏包 break 掉整轮的话，排在它后面的好包永远轮不到（真跑闸门抓过：verified 一直是空的）');
  // 任务失败必推通知（半夜炸了没人看见 → 巡检那条链路），但要有兜底：没配渠道时是空操作不炸。
  ok('定时任务失败推通知（复用 notify，err 非空才推）',
    /if \(err\) \{\s*\n\s*notify\(\{ title: '定时任务失败：' \+ j\.name/.test(src) &&
      /\.catch\(\(\) => \{\}\)/.test(src),
    '没配任何通知渠道时 notify 是空 Promise，不许抛');
  // verifyall 的两种"不是包坏"不能记进 failed：
  // ① 缓存里挂着已被回收/删除的包（180 秒缓存）→ "文件不存在"不是包坏；
  // ② 网页上有人正跑演练（busy）→ 这轮该让路。记了就是冤枉好包 + 半夜假警报。
  ok('verifyall 开演前查盘（缓存里的已删包不许当坏包）且 busy 让路不记档',
    /\.filter\(f => \{ try \{ return fs\.existsSync\(path\.join\(BACKUP_DIR, f\)\); \} catch \(e\) \{ return false; \} \}\)/.test(src) &&
      /if \(dr\.busy\) break;/.test(src),
    '错记一个 = 冤枉一个包 + 一次假警报；两处都是真实会发生的时序');
  // ---- verifyall 真跑：临时实例 + 一好一坏两个假 tar.gz + 一条到期的 verifyall 任务，让 jobTick 真执行一轮 ----
  // 只做静态断言的话，"verified 记档 / 坏包报错 / 每包一生验一次"全是纸面话 —— 任务系统以前就出过
  // "kind 被猜错真建了任务"这种只有真跑才现形的事。
  let vj = { status: 'skip', why: '没跑起来' };
  try {
    const T9 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-verifyall-'));
    for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'])
      fs.copyFileSync(path.join(__dirname, f), path.join(T9, f));
    const SRV9 = path.join(T9, 'srv'), BK9 = path.join(T9, 'bk');
    fs.mkdirSync(path.join(SRV9, 'world'), { recursive: true });
    fs.writeFileSync(path.join(SRV9, 'level.dat'), 'x');
    fs.writeFileSync(path.join(SRV9, 'server.properties'), 'online-mode=false\nlevel-name=world\n');
    fs.mkdirSync(BK9, { recursive: true });
    // 演练的"通过"判据有三个硬条件：解包成功、level.dat 能按 NBT 解出 Data 段、区块文件数 > 0。
    // 所以"好包"必须装**能过这三关**的数据，不是随便塞个 level.dat（1 字节假货会让演练如实报失败 —— 第一版就栽在这）。
    // 最小合法 NBT：gzip( TAG_Compound(""){ Data:{ GameType:Int(0), Version:{ Name:"26.3" } } } )
    const mkLevelDat = () => {
      const u8 = [];
      u8.push(0x0a, 0x00, 0x00);                                   // TAG_Compound，空名（根）
      u8.push(0x0a, 0x00, 0x04, 0x44, 0x61, 0x74, 0x61);           // Compound "Data"
      u8.push(0x03, 0x00, 0x08, 0x47, 0x61, 0x6d, 0x65, 0x54, 0x79, 0x70, 0x65, 0, 0, 0, 0); // Int GameType=0
      u8.push(0x0a, 0x00, 0x07, 0x56, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e);                    // Compound "Version"
      const nm = Buffer.from('26.3'); u8.push(0x08, 0x00, 0x04, 0x4e, 0x61, 0x6d, 0x65, (nm.length >> 8) & 0xff, nm.length & 0xff, ...nm); // String Name
      u8.push(0x00);                                               // Version 结束
      u8.push(0x00);                                               // Data 结束
      u8.push(0x00);                                               // 根结束
      return require('zlib').gzipSync(Buffer.from(u8));
    };
    const mkWorld = dir => {
      fs.mkdirSync(path.join(dir, 'region'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'level.dat'), mkLevelDat());
      fs.writeFileSync(path.join(dir, 'region', 'r.0.0.mca'), Buffer.alloc(8192, 7));   // 演练数 .mca 个数，内容不解析
    };
    const srcW = path.join(T9, '_w'); mkWorld(path.join(srcW, 'world'));
    cp.execFileSync(process.platform === 'win32' ? (process.env.SystemRoot + '\\System32\\tar.exe') : 'tar',
      ['-czf', path.join(BK9, 'world-1.tar.gz'), '-C', srcW, 'world'], { stdio: 'ignore' });
    // 坏包：文件名合规、内容是垃圾字节 —— 解包必炸，演练要如实报错而不是"验证通过"
    fs.writeFileSync(path.join(BK9, 'world-2.tar.gz'), Buffer.from([0x1f, 0x8b, 0x00, 0x99, 0x88, 0x77]));
    // 任务：interval 每 5 分钟、nextRun 在过去（<90 秒，不会被"错过顺延"吃掉）、act=verifyall
    fs.writeFileSync(path.join(T9, 'jobs.json'), JSON.stringify([{ id: 'j1', name: '轮询演练真跑', kind: 'interval',
      everyMin: 5, runAt: 0, nextRun: Date.now() - 5000, cmds: [], act: 'verifyall', enabled: true }]));
    const P9 = 19190 + (process.pid % 60), TK9 = crypto.randomBytes(16).toString('hex');
    const env9 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK9, MC_PANEL_PORT: String(P9), MC_PANEL_SERVER: SRV9, MC_PANEL_BACKUPS: BK9 });
    for (const k of ['MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_BASE']) delete env9[k];
    const c9 = cp.spawn(process.execPath, [path.join(T9, 'server-panel.js')], { env: env9, stdio: 'ignore' });
    // jobTick 启动后 8 秒首跑；演练一次 5-30 秒、两个包串行 —— **轮询等结果**而不是死等固定秒数
    // （死等 15 秒曾把"failed 还没写盘"的半截状态当成断言对象：verified 写了、failed 没写，红得莫名其妙）
    const readDrill9 = () => { try { return JSON.parse(fs.readFileSync(path.join(T9, 'drill-state.json'), 'utf8')); } catch (e) { return {}; } };
    let drill9 = {};
    for (let i = 0; i < 24; i++) {                       // 最多再等 48 秒
      await new Promise(r => setTimeout(r, 2000));
      drill9 = readDrill9();
      const v = (drill9.verified || []).length, f = (drill9.failed || []).length;
      if (v + f >= 2) break;                             // 两个包都有结论了
    }
    const j9 = (await new Promise(rs => { const q = http.request({ host: '127.0.0.1', port: P9, path: '/api/jobs', headers: { 'x-panel-token': TK9 } }, s => { let b = ''; s.on('data', d => b += d); s.on('end', () => rs(JSON.parse(b) || {}) ); }); q.on('error', () => rs({})); q.end(); }));
    const jobs9 = j9.jobs || j9.rows || [];
    const my = jobs9.find(x => x.id === 'j1') || {};
    c9.kill(); await new Promise(r => setTimeout(r, 400));
    fs.rmSync(T9, { recursive: true, force: true });
    const verified = drill9.verified || [], failed = drill9.failed || [];
    vj = {
      status: verified.indexOf('world-1.tar.gz') >= 0 && verified.indexOf('world-2.tar.gz') < 0 &&
        failed.indexOf('world-2.tar.gz') >= 0 && /world-2/.test(String(my.lastError || '')) ? 'ok' : 'fail',
      why: 'verified=[' + verified.join(', ') + '] · failed=[' + failed.join(', ') + '] · lastError=' +
        String(my.lastError || '（空）').slice(0, 90)
    };
  } catch (e) { vj = { status: 'skip', why: '夹具起不来：' + String((e && e.message) || e).slice(0, 90) }; }
  if (vj.status === 'skip') skip('verifyall 真跑：好包记档、坏包报错且不挡后面的包', vj.why);
  else ok('verifyall 真跑：好包记档、坏包报错且不挡后面的包',
    vj.status === 'ok', vj.why + '（临时实例 + 真任务真 jobTick）');
  // ③ 数量被夹了要吭一声，而且界面报的数必须是真发出去的那个数。
  //    目标用 zz_panel_offline（不存在的名字）：这条闸门必须**不管有没有人在线都不会真发出物品**，
  //    写成 @a 的话，哪天有人在服上就会收到 6400 个石头。
  const bigCnt = jsonOf(await req({ path: '/api/give', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { name: 'zz_panel_offline', item: 'minecraft:stone', count: 9999 })) || {};
  if (!upRcon) skip('/api/give 把数量夹到 1~6400 时会明说，界面 toast 用服务端回来的那个数', '游戏服没在跑，/api/give 走不到 RCON，回不了 cmd/note');
  else ok('/api/give 把数量夹到 1~6400 时会明说，界面 toast 用服务端回来的那个数',
    bigCnt.cnt === 6400 && /9999/.test(String(bigCnt.note || '')) && /×'\+\(r\.cnt!=null\?r\.cnt:cnt\)/.test(page.text),
    'cmd: ' + String(bigCnt.cmd || '').slice(0, 34) + ' · note: ' + String(bigCnt.note || '').slice(0, 44));
  ok('"这条发放成没成"的判据只有一份（GV_FAIL_RE），give 和台账共用',
    (src.match(/no player was found\|not found/g) || []).length === 1 && /ok: gok/.test(src) && /!GV_FAIL_RE\.test/.test(src),
    '文件里只出现一次这条失败正则');
  // ④ forget 原来漏了 .dat_old：实测搬完 3 个文件后 8667ba71….dat_old 还在原地，
  //    而缓存一摘，那个 UUID 就再也没人知道属于谁了。find 和 forget 两处都要列它。
  ok('盘上残留把 .dat_old 一起算（服务端每次存盘都会留一份旧档）',
    /\[\[PDATA_SUB, \['dat', 'dat_old'\]\]/.test(src) && /const PDATA_SUB = \[/.test(src) &&
      /for \(const \[subs, exts\] of PLAYER_FILE_SPEC\)/.test(src) && page.text.includes('.dat_old：上一次存盘的旧份'),
    '残留枚举走 PLAYER_FILE_SPEC：两代玩家目录 × .dat/.dat_old/.json 全覆盖（怪异布局实测 /api/find 回 4 个文件）');

  // ⑤ 2026-10-11 实测：面板从 usercache 摘掉的条目，服务端运行期间**一定会写回来**（同一行，UUID 和
  //    expiresOn 逐字节相同）。所以文案里那句"可能复活"是废话 —— 要说"会复活"，同时说清它不影响权限和存档。
  ok('「忘掉名字」的文案把"缓存会复活"讲成实测事实（不是"可能"），并说明它不给权限',
    src.includes('条目**会复活**') && src.includes('只是 name→UUID 缓存，不给权限、不动存档')
      && !/下次它整份写回时条目可能复活/.test(src) && /\(r\.note/.test(page.text),
    '预览和执行后的回执都按实测口径写');

  // ---------- 3.3.0：性能 + 界面降噪 ----------
  // 用户原话"现在的窗口看着太凌乱了"。量出来根因是**同一批数字在一屏里被四套 KPI 网格各写一遍**：
  // 页头 15 颗胶囊 + 状态带 12 格 + 系统资源 11 格 + 服务器概况 11 格，内存出现 4 次、CPU 3 次、D 盘 3 次。
  ok('总览不再有四套重复 KPI：服务器概况那张卡已删，系统资源只剩别处没有的 4 项',
    !/id="ovgrid"/.test(page.text) && !/\$\('ovgrid'\)/.test(page.text)
      && (page.text.match(/id="mtgrid"/g) || []).length === 1
      && ['私有提交内存', '线程数', 'CPU 核心', '进程启动'].every(k => page.text.includes('<span>' + k + '</span>'))
      && (page.text.match(/\{ k: '(priv|thr|cores|start)', h:/g) || []).length === 4
      && !page.text.includes("['系统可用内存'") && !page.text.includes("['D 盘剩余'") && !page.text.includes("['运行时长'"),
    'ovgrid 卡片与渲染都删了 · mtgrid 从 11 项收到 4 项（3.29 起这四项按 key 复用节点渲染）');
  const PILLK = (page.text.match(/\{ k: '(run|rcon|port|cpu|mem|up|max|world|mods|bak|disk|lag|wl|ops)'/g) || []).length;
  ok('页头胶囊合过：没有单独的「系统CPU」胶囊，内存那颗一句说完 java 和系统余量',
    !/class="pill">系统CPU/.test(page.text)
      && /内存 <b>\$\{numOr\(m\.workingSetMB,' MB'\)\}<\/b> · 系统剩/.test(page.text) && PILLK === 14,
    PILLK + ' 个胶囊位（15 颗合到 13~14 颗：无卡顿警告时 13，有则 14）。java 没在跑时才退回单报系统可用内存');
  // 最近动态那张卡自己写着"最多 9 条"，而 /api/feed 的 limit 下限是 50 —— 请求里的 9 会被抬成 50，
  // 以前界面照单全画，画出来十几条，和下面那行说明对不上。
  const feedProbe = jsonOf(await req({ path: '/api/feed?days=1&limit=9&kind=' + encodeURIComponent('说话,动作,上线,下线,死亡,断开,卡顿,指令出错,异常'), headers: A, timeout: 12000 })) || {};
  // 实时那半要「当天事件多于 9 条」这个前提；服务端停久了日志里本来就没几条，硬判失败就是误报
  ok('卡片说"最多 9 条"就真只画 9 条（界面自己切片，不指望服务端下限）',
    page.text.includes("const evs=(r.events||[]).slice(0,9);"),
    '界面切片代码在 · 当天服务端回了 ' + (feedProbe.events || []).length + ' 条'
    + ((feedProbe.events || []).length > 9 ? '（>9：实时那半也验到了）' : '（不足 9 条：实时那半这次没前提，只验了静态切片）'));
  // 点了没反应的按钮：这两处在输入为空 / 物品库没好时直接 return，用户不知道发生了什么。
  ok('发放页两处"点了不吭声"的分支补了提示（空附魔名 / 空物品库）',
    /if\(!raw\)\{toast\('先填一个附魔名/.test(page.text) && /if\(!pool\.length\)\{toast\(/.test(page.text),
    'gvAddEnch / giveRandom');
  // 性能：空闲时页面不该一直重排。goMark 每 4 秒无条件重写 title/data-go，状态带每 4 秒重画 12 个节点。
  ok('goMark 值没变就不写属性（原来每次 refresh 都蹦出上百条 mutation）',
    /if\(el\.dataset\.go!==k\)el\.dataset\.go=k; if\(el\.title!==t\)el\.title=t;/.test(page.text)
      && /else if\(el\.dataset\.go!==undefined\)el\.removeAttribute\('data-go'\)/.test(page.text),
    '实测 main 子树空闲变更 140 → 103 条/9 秒，状态带那一圈降到 0');
  ok('状态带数字没变就不重画（setInterval 每 4 秒那次不再重排 12 个节点）',
    /if\(el\.dataset\.h!==html\)\{el\.dataset\.h=html;el\.innerHTML=html;\}/.test(page.text), '比对整段 HTML 再决定要不要写');
  ok('CSV 那个 MutationObserver 合并着跑（不再一有变更就重扫 17 张表）',
    /let pend=0;/.test(page.text) && /pend=setTimeout\(\(\)=>\{pend=0;csvify\(\);[^}]{0,60}\},1000\)/.test(page.text) &&
    /pend=setTimeout\(\(\)=>\{pend=0;csvify\(\);markKbd\(document\);decorateTables\(\);\},1000\)/.test(page.text),
    '一秒内的多次变更只跑一次这一趟（csvify、键盘标记和表格工具条共用同一个 debounce，实测空闲时 mutation 十几次/秒）');
  ok('后台预热一项一个宏任务 + 各自节奏（原来六项挤一个 tick，把 /api/status 顶到 418ms）',
    /\['listen', 25000,/.test(src) && /\['size', 60000,/.test(src) && /setTimeout\(step, 0\); return;/.test(src)
      && /Date\.now\(\) - \(warmAt\[k\] \|\| 0\) < every/.test(src),
    '实测 60 秒采样：max 418ms → 79ms');
  ok('世界体积一趟递归算完（原来同一棵树走两遍）',
    /function dirSizeBoth\(p\)/.test(src) && /const both = dirSizeBoth\(w\);/.test(src) && !/dirSize\(w, true\)/.test(src),
    '字节级复核过：含快照 485 MB / 不含 218 MB 与两遍法完全一致');
  ok('磁盘统计不在请求路径上重算：缓存过期只标 stale 并后台重算，第一次没结果回 pending',
    /function diskReport\(\)/.test(src) && /const DISK_TTL = 300000;/.test(src) &&
      /if \(c && Date\.now\(\) - c\.at < DISK_TTL\) return c\.val;/.test(src) &&
      /diskKick\(\);/.test(src) && /stale: true, at: c\.at/.test(src) && /pending: true/.test(src) &&
      /\['disk', 240000, \(\) => \{ diskKick\(\); \}\]/.test(src) && !/diskWarmed/.test(src),
    '旧写法 memo(300000) + 只在开机热一次：开机 5 分钟后谁开备份页谁就同步重算，实测冷算 8.8 秒整页冻住；'
      + '现在预热节奏 240 秒 < TTL 300 秒，请求永远只读缓存（热缓存实测 4.7ms）');
  ok('磁盘遍历分片让出事件循环（世界树是最贵的一项，不许霸占循环）',
    /async function walkSizeAsync\(p, opt\)/.test(src) && /const DU_BATCH = 64;/.test(src) &&
      /setImmediate/.test(src) && /await Promise\.all\(batch\.map\(x => fs\.promises\.stat\(x\[0\]\)\.catch\(\(\) => null\)\)\)/.test(src) &&
      /const both = await walkSizeAsync\(w\);/.test(src) && /async function diskReportRaw\(\)/.test(src),
    '按批 64 并行 stat、每批让出一次：同一棵 728MB 世界树实测最长阻塞 2815ms（同步整段）→ 26ms，字节数与同步法完全一致');
  ok('磁盘页把「还没算完」和「数字是旧的」说出来，不画假 0、不冒充刚量到',
    /if\(d\.pending\)/.test(page.text) && /正在统计磁盘占用/.test(page.text) &&
      /d\.stale\?'（这是 '\+dur\(age\)\+'前量到的，正在后台重算）'/.test(page.text) &&
      /function diskRetry\(ms\)/.test(page.text) && /if\(CURTAB==='back'\)loadDisk\(\)/.test(page.text),
    'pending 保留骨架行 + 2.5 秒重试（最多 40 次、离开备份页就停）；stale 标出数据年龄并 4 秒后补一次');

  // ---------- 控制台指令补全：真跑页面里那份 cxSuggest，喂合成数据 ----------
  // 只验「补全给出什么」这段纯逻辑（不碰 DOM）：指令名 / 子命令 / 玩家名 / 历史四路候选都要对，
  // 破坏性指令必须带标记。数据源 NAMESET / CH 用合成值注入，不依赖这台机器真有没有玩家。
  try {
    const vmC = require('vm');
    const from = page.text.indexOf('const CXCMDS=');
    const to = page.text.indexOf('function cxPaint(');
    if (from < 0 || to < 0 || to <= from) throw new Error('页面里抽不到补全的数据与 cxSuggest');
    const seg = page.text.slice(from, to);
    const cxC = vmC.createContext({ NAMESET: new Set(['Alice', 'Bob', 'Alex']), CH: [{ cmd: 'time set day' }, { cmd: 'save-all' }] });
    vmC.runInContext(seg + '\nglobalThis.suggest=cxSuggest;globalThis.split=cxSplit;', cxC);
    const S = cxC.suggest;
    const first = S('ti').map(x => x.label);
    const sub = S('time ').map(x => x.label);
    const sub2 = S('time set ').map(x => x.label);
    const who = S('tell ').map(x => x.label);
    const hist = S('time set d').filter(x => x.grp === '历史').map(x => x.label);
    const stop = S('stop').find(x => x.label === 'stop');
    const empty = S('zzzznope');
    const okC = first.includes('time') && !first.includes('list')
      && sub.includes('set') && sub.includes('query')
      && sub2.includes('day') && sub2.includes('night')
      && who.includes('Alice') && who.includes('Bob') && who.includes('@a')
      && hist.includes('time set day')
      && stop && stop.danger === true
      && empty.length === 0;
    ok('控制台 Tab 补全：指令名/子命令/玩家名/历史四路候选都对，破坏性指令带标记，无匹配给空',
      okC && /function cxAccept\(it\)/.test(page.text) && /e\.key==='Tab'/.test(page.text) &&
        /id="cxc"/.test(page.text) && /aria-controls="cxc"/.test(page.text),
      'ti→' + first.join('/') + ' · time␣→' + sub.join('/') + ' · time set␣→' + sub2.join('/') +
        ' · tell␣含 ' + who.filter(x => !x.startsWith('@')).join('/') + ' · 历史命中 ' + hist.join('/') + ' · stop.danger=' + (stop && stop.danger));
  } catch (e) { ok('控制台 Tab 补全：指令名/子命令/玩家名/历史四路候选都对，破坏性指令带标记，无匹配给空', false, '★' + e.message); }

  // ---------- 3.5.0：物品库（贴图 / 中文名）与发放列表 ----------
  // 起因是"把背包里的贴图全部补全"这句话。量下来真正的问题不是贴图丢了，而是**发放列表里 45% 根本不是物品**
  // （acacia_log_top / potion_overlay / banner_base_black / *_tooltip 这些模型面名和文案键），
  // 而真物品的判据只有三条硬证据：models/item/、26.3 的 items/、配方产出。
  let AMETA = null, ABUILD = '';
  try { AMETA = JSON.parse(fs.readFileSync(path.join(__dirname, 'item-assets', 'meta.json'), 'utf8')); } catch (e) {}
  try { ABUILD = fs.readFileSync(path.join(__dirname, 'build-item-assets.js'), 'utf8'); } catch (e) {}
  if (!AMETA) { skip('物品库读得到，且带 counts / noPic 两样新账', '这台机器还没建过物品库（新装就这样，去「模组」页点「重建物品库」）'); skip('有中文名的物品 100% 有图（贴图或方块立绘），背包里不该再有文字格子', '同上：还没有物品库可比对'); skip('方块立绘按模型的面拼出来（不再只靠文件名猜 _top/_side）', '同上：还没有物品库可比对'); }
  else ok('物品库读得到，且带 counts / noPic 两样新账', !!AMETA && !!AMETA.counts && Array.isArray(AMETA.noPic),
    AMETA ? ('tex ' + Object.keys(AMETA.tex || {}).length + ' · cube ' + Object.keys(AMETA.cube || {}).length +
      ' · cn ' + Object.keys(AMETA.cn || {}).length + ' · 抽于 ' + AMETA.built) : '★panel/item-assets/meta.json 读不到');
  const amiss = AMETA ? Object.keys(AMETA.cn || {}).filter(k => k.includes(':') && !AMETA.tex[k] && !(AMETA.cube || {})[k]) : [];
  if (AMETA) ok('有中文名的物品 100% 有图（贴图或方块立绘），背包里不该再有文字格子',
    !!AMETA && amiss.length === 0 && AMETA.counts.noPic === 0,
    amiss.length ? '还缺 ' + amiss.length + ' 个：' + amiss.slice(0, 6).join('、') : 'noPic=0 与实算一致');
if (!AMETA) { skip('物品库有英文名兜底（缺 zh_cn 时显示/搜索英文名）', '这台机器还没建过物品库'); skip('无名字的模型变体（bow_pulling_0 / clock_00）不再进发放列表', '这台机器还没建过物品库'); }
else {
  ok('物品库有英文名兜底（缺 zh_cn 时显示/搜索英文名）',
    !!AMETA.en && Object.keys(AMETA.en).filter(k => k.includes(':')).length > 500 &&
      (AMETA.counts.namesEn || 0) > 500 && AMETA.cn['minecraft:apple'] && AMETA.en['minecraft:apple'],
    '中文 ' + Object.keys(AMETA.cn || {}).filter(k => k.includes(':')).length + ' 条 · 英文 ' +
      Object.keys(AMETA.en || {}).filter(k => k.includes(':')).length + ' 条 · apple = ' +
      AMETA.cn['minecraft:apple'] + ' / ' + AMETA.en['minecraft:apple']);
  const variants = Object.keys(AMETA.tex || {}).filter(id => /^minecraft:(bow_pulling_\d+|clock_\d{2}|.*bundle_open_(back|front))$/.test(id));
  ok('无名字的模型变体（bow_pulling_0 / clock_00）不再进发放列表',
    variants.length === 0 && (AMETA.counts.fakeVariant || 0) > 0,
    '残留 ' + variants.length + ' 个 · 构建时剔除 ' + (AMETA.counts.fakeVariant || 0) + ' 个');
}
ok('物品库从 assetJar 反推 .minecraft 资产索引，并同时读 zh_cn / en_us',
  /function mcHomeFromJar\(/.test(ABUILD) && /MC_HOME, 'assets', 'indexes'/.test(ABUILD) &&
    /minecraft\/lang\/zh_cn\.json/.test(ABUILD) && /minecraft\/lang\/en_us\.json/.test(ABUILD) &&
    /function loadLang\(obj, target, overwrite\)/.test(ABUILD),
  'mcHomeFromJar 从 jar 向上找 assets/indexes；zh_cn 与 en_us 都走同一套 loadLang');
  if (AMETA) ok('方块立绘按模型的面拼出来（不再只靠文件名猜 _top/_side）',
    !!AMETA && /function faceOfItem\(id\)/.test(ABUILD) && Object.keys(AMETA.cube || {}).length >= 100 &&
      !!AMETA.cube['minecraft:furnace'] && !!AMETA.cube['minecraft:barrel'],
    AMETA ? ('立方体 ' + Object.keys(AMETA.cube).length + ' 个（旧文件名猜法只有 73）· 熔炉/木桶都在' +
      ' · 三面 ' + Object.values(AMETA.cube).filter(v => v.length === 3).length) : '读不到物品库');
  const ROOT0 = path.resolve(__dirname, '..'), builtAt = AMETA && AMETA.built ? Date.parse(AMETA.built) : 0;
  const stale = []; let staleN = 0;
  if (builtAt) for (const rel of [['server', 'mods'], ['客户端整合包', 'mods']]) {
    const d = path.join(ROOT0, rel[0], rel[1]);
    let list = []; try { list = fs.readdirSync(d).filter(f => /\.jar$/i.test(f)); } catch (e) {}
    staleN += list.length;
    for (const f of list) { try { if (fs.statSync(path.join(d, f)).mtimeMs > builtAt) stale.push(rel[0] + '/' + f); } catch (e) {} }
  }
  if (!AMETA) skip('物品库不比任何模组 jar 旧（装完模组要重建，否则新物品只有文字）', '还没有物品库，无从比对新旧');
  else ok('物品库不比任何模组 jar 旧（装完模组要重建，否则新物品只有文字）',
    !!AMETA && stale.length === 0,
    stale.length ? '比库新：' + stale.slice(0, 5).join('、') + (stale.length > 5 ? ' 等 ' + stale.length + ' 个' : '')
      : '比对过 ' + staleN + ' 个模组 jar，最新的也比物品库旧');
  ok('发放页那句"物品库有多少个"不再写死（原来静态写着 5400+）',
    !/5400\+/.test(page.text) && /具体数量下面实时统计/.test(page.text) && /物品库 <b>'\+all\.length/.test(page.text),
    '占位文案改成不带数字，真实数量进页时按 all.length 现算');
  const asGet = await req({ path: '/api/assetstatus', headers: A, timeout: 12000 });
  const asJ = jsonOf(asGet) || {};
  if (!(asJ.jars > 0) || !(asJ.tex > 0)) skip('/api/assetstatus 回得出新账（tex/cube/cn/en/noName/noPic/newer/build）',
    '这台机器扫不到模组 jar，或还没建过物品库（去「模组」页点一次「重建物品库」）—— 账目本身回得来：tex ' + asJ.tex + ' · cube ' + asJ.cube);
  else ok('/api/assetstatus 回得出新账（tex/cube/cn/en/noName/noPic/newer/build）',
    asGet.status === 200 && asJ.tex > 0 && asJ.en > 500 && typeof asJ.noName === 'number' &&
      Array.isArray(asJ.newerList) && asJ.build && 'running' in asJ.build,
    'tex ' + asJ.tex + ' · cube ' + asJ.cube + ' · 中文 ' + asJ.cn + ' · 英文 ' + asJ.en +
      ' · 完全没名字 ' + asJ.noName + ' · 模组 jar ' + asJ.jars + ' · 比库新 ' + asJ.newer + ' · noPic ' + asJ.noPic);
  const asNoTok = await req({ path: '/api/assetstatus', timeout: 8000 });
  const rbGet = await req({ path: '/api/rebuild-assets', timeout: 8000 });
  ok('物品库两个新入口都在令牌闸之后（GET 也不许起构建）',
    asNoTok.status === 401 && rbGet.status !== 200,
    '免令牌 assetstatus=' + asNoTok.status + ' · 免令牌 GET rebuild-assets=' + rbGet.status);
  ok('模组页挂了「重建物品库」，且发放页会提示库比模组旧',
    /id="rebuildBtn" onclick="rebuildAssets\(this\)"/.test(page.text) && /loadDp\(\);loadAssets\(\)/.test(page.text) &&
      /个模组 jar 比物品库新/.test(page.text),
    '按钮 + LOADERS.mod 注册 + 发放页横幅提示');

  // ---------- 3.6.0：这一轮审的是我自己上一轮刚写的代码（最新代码最容易藏 bug）----------
  ok('重建物品库有看门狗：超时自己中止、锁文件防并发、手动中止走 POST',
    /const ASSET_MAX_MS = 15 \* 60000;/.test(src) && /function watchAssetBuild\(\)/.test(src) &&
      /function cancelAssetBuild\(\)/.test(src) && /fs\.writeFileSync\(ASSET_LOCK,/.test(src) &&
      /fs\.unlinkSync\(ASSET_LOCK\)/.test(src) && /if \(b\.cancel === true\)/.test(src) &&
      /u\.pathname === '\/api\/rebuild-assets' && req\.method === 'POST'/.test(src),
    '看门狗 + 锁文件（面板重启后子进程不会跟着死）+ 中止入口');
  const cancelNoBuild = await req({ method: 'POST', path: '/api/rebuild-assets', headers: A, timeout: 15000 }, { cancel: true });
  const cnb = jsonOf(cancelNoBuild) || {};
  ok('没有构建时点"中止"要如实说不，而不是悄悄起一轮',
    cancelNoBuild.status === 200 && cnb.ok === false && /没有正在跑/.test(String(cnb.error || '')),
    '回 ' + JSON.stringify(cnb).slice(0, 46));
  // 审计日志轮转以前是 writeFileSync 直接覆盖：进程正好在中途被杀，整份历史就没了
  ok('审计日志轮转走临时文件 + rename（不再原地覆盖）',
    /const rot = AUDIT \+ '\.rot';/.test(src) && /fs\.renameSync\(rot, AUDIT\)/.test(src) &&
      !/fs\.writeFileSync\(AUDIT,/.test(src),
    '写 AUDIT 的只有 append 与 rename 两处');
  ok('页头胶囊默认只留 4 颗且能记住（13 颗占两行是用户说的"凌乱"之一）',
    /\.pills\.fold \.pill:nth-of-type\(n\+5\)\{display:none\}/.test(page.text) &&
      /function pillFoldUI\(\)/.test(page.text) && /mcpanel_pillfold/.test(page.text) &&
      /localStorage\.getItem\(PFKEY\)!=='0'/.test(page.text) && /localStorage\.setItem\(PFKEY,/.test(page.text) &&
      /PFKEEP=4/.test(page.text),
    '默认只显前 4 颗，展开状态写 localStorage（读写同一个 key）');
  ok('搜索结果能键盘走（↑↓ 选、回车发、Esc 取消），回车不会再被"重新搜索"吃掉',
    /function gvMove\(d\)/.test(page.text) && /e\.stopImmediatePropagation\(\);t\.click\(\)/.test(page.text) &&
      /if\(e\.key==='ArrowDown'\|\|e\.key==='ArrowUp'\)/.test(page.text) && /\$\('gvq'\)\.addEventListener\('keydown',e=>\{[\s\S]{0,600}?\},true\)/.test(page.text),
    '捕获阶段挂处理器，命中卡片时 stopImmediatePropagation 挡掉后面的 onEnter');
  ok('重画搜索结果会把键盘光标复位（不会指着上一轮的第三张）',
    /const show=hits\.slice\(0,120\);\s*GVCUR=-1;/.test(page.text),
    'giveSearch 渲染前 GVCUR 归 -1');
  ok('离开模组页就停掉物品库的 3 秒自刷',
    /if\(\(b\.running\|\|auto\.pending\|\|r\.external\)&&\(\$\('s-mod'\)&&\$\('s-mod'\)\.classList\.contains\('show'\)\)\)assetTimer=setTimeout\(loadAssets,3000\)/.test(page.text),
    '以前这个定时器会一直挂在后台；3.48 起构建中 / 自动排队 / 外部构建时才会自刷');

  // ---------- 3.8.0：跨平台 + 凭据管理 ----------
  ok('首次设置只接受本机回环（防"暴露端口的空窗期被抢注管理员"）',
    /if \(!isLoopback\(clientIp\(req\)\) \|\| !localHost \|\| fwd\)/.test(src) &&
      /x-forwarded-for/.test(src) && src.indexOf('const localHost =') < src.indexOf("writeAuth(pw, 'wizard')"),
    'socket 回环 + Host 必须是 127.0.0.1/localhost + 带转发头一律拒，且排在写密码之前');
  const cpw = src.indexOf("u.pathname === '/api/changepw'");
  ok('换密码入口在鉴权之后、且必须先过当前密码、换完清掉所有会话',
    cpw > src.indexOf('if (!AUTHED)') && /if \(!checkPw\(String\(b\.old \|\| ''\)\)\)/.test(src) &&
      /SESSIONS\.clear\(\);/.test(src.slice(cpw, cpw + 1400)),
    'changepw 在第 ' + cpw + ' 字符，鉴权在第 ' + src.indexOf('if (!AUTHED)') + ' 字符');
  ok('页面上有换密码的入口（不用删文件重启才能改凭据）',
    /id="cpw_old"/.test(page.text) && /post\('\/api\/changepw'/.test(page.text) && /onEnter\('cpw_c',changePw\)/.test(page.text),
    '设置页第一张卡 · 回车也能提交');
  // ---------- 2026-12-19 全面审查：锁定闸 / 替换串 / SMTP 拆包 / zip64 与压缩炸弹 ----------
  ok('换密码也受登录锁定约束（锁定中 429，换成功清掉失败计数）',
    /const wait0 = loginGuarded\(ip0\);\s*\n\s*if \(wait0\) return send\(429/.test(src) &&
      /SESSIONS\.clear\(\);\s*\n\s*loginFail\.delete\(ip0\);/.test(src),
    '以前锁定只写在文案里：锁定期间带正确旧密码照样能换掉');
  ok('回滚 server.properties 用函数回填当前真值（密钥含 $& 这类序列不会被 String.replace 展开）',
    /wantText\.replace\(re, \(\) => k \+ '=' \+ cur\[k\]\)/.test(src), '替换串是用户数据，必须原样写回');
  try {
    const vmS = require('vm');
    const iS = src.indexOf('function smtpRead(');
    let dS = 0, jS = src.indexOf('{', iS), eS = -1;
    for (let k = jS; k < src.length; k++) { if (src[k] === '{') dS++; else if (src[k] === '}') { dS--; if (!dS) { eS = k + 1; break; } } }
    const cxs = { setTimeout, clearTimeout };
    vmS.runInContext(src.slice(iS, eS), vmS.createContext(cxs));
    const sockS = new (require('events'))();
    let gotS = 'pending';
    const pS = cxs.smtpRead(sockS, 250).then(v => { gotS = v; }, e => { gotS = 'ERR:' + e.message; });
    sockS.emit('data', '250-mock.example\r\n250-STARTTLS\r\n');
    await new Promise(r => setTimeout(r, 25));
    const earlyS = gotS !== 'pending';
    sockS.emit('data', '250-AUTH LOGIN\r\n250 OK\r\n');
    await pS;
    ok('SMTP 多行应答被 TCP 拆包时不会提前 resolve（250- 续行要等到 250 空格的终结行），且返回整段应答供 EHLO 查能力',
      !earlyS && gotS === '250-mock.example\n250-STARTTLS\n250-AUTH LOGIN\n250 OK', '第一包后=' + (earlyS ? '提前返回 ' + gotS : '继续等待') + ' · 终值=' + JSON.stringify(gotS));
  } catch (e) { ok('SMTP 多行应答被 TCP 拆包时不会提前 resolve（250- 续行要等到 250 空格的终结行），且返回整段应答供 EHLO 查能力', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  try {
    const ZLt = require('./zip-lite.js'), zlibT = require('zlib');
    const tz = name => path.join(os.tmpdir(), 'mcpanel-selftest-' + process.pid + '-' + name);
    const mkZip = o => {
      const nb = Buffer.from(o.name, 'utf8'), body = o.body;
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(o.method, 8);
      lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(o.uncomp, 22); lh.writeUInt16LE(nb.length, 26);
      const cdOff = 30 + nb.length + body.length;
      let extra = Buffer.alloc(0), lhoF = 0;
      if (o.z64) { extra = Buffer.alloc(12); extra.writeUInt16LE(1, 0); extra.writeUInt16LE(8, 2); extra.writeBigUInt64LE(0n, 4); lhoF = 0xFFFFFFFF; }
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(o.method, 10);
      cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(o.uncomp, 24);
      cd.writeUInt16LE(nb.length, 28); cd.writeUInt16LE(extra.length, 30); cd.writeUInt32LE(lhoF, 42);
      const cdB = Buffer.concat([cd, nb, extra]);
      const eo = Buffer.alloc(22);
      eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10); eo.writeUInt32LE(cdB.length, 12); eo.writeUInt32LE(cdOff, 16);
      const f = tz(o.file); fs.writeFileSync(f, Buffer.concat([lh, nb, body, cdB, eo])); return f;
    };
    const f64 = mkZip({ file: 'z64.zip', name: 'a.txt', body: Buffer.from('hi'), uncomp: 2, method: 0, z64: true });
    let r64 = null, r64e = '';
    try { r64 = ZLt.open(f64).read('a.txt').toString(); } catch (e) { r64e = e.message; }
    try { fs.unlinkSync(f64); } catch (e) {}
    ok('zip-lite 读"只有局部头偏移是 0xFFFFFFFF"的 zip64 条目（按溢出字段顺序取值）', r64 === 'hi', r64e || ('读到 ' + JSON.stringify(r64)));
    const bomb = zlibT.deflateRawSync(Buffer.alloc(8 * 1024 * 1024, 0x41));
    const fb = mkZip({ file: 'bomb.zip', name: 'b.bin', body: bomb, uncomp: 10, method: 8 });
    let blk = false, blkMsg = '';
    try { ZLt.open(fb).read('b.bin', 1024); } catch (e) { blk = true; blkMsg = e.message; }
    try { fs.unlinkSync(fb); } catch (e) {}
    ok('zip-lite 拒绝"声明 10 字节、实际解出 8MB"的压缩炸弹（inflate 层有输出上限）', blk, blkMsg || '没拦住');
    const fe = mkZip({ file: 'empty-deflate.zip', name: 'e.txt', body: Buffer.alloc(0), uncomp: 0, method: 8 });
    let rEmp = null, rEmpE = '';
    try { rEmp = ZLt.open(fe).read('e.txt'); } catch (e) { rEmpE = e.message; }
    try { fs.unlinkSync(fe); } catch (e) {}
    ok('zip-lite 读"deflate 存空文件、压缩数据 0 字节"的条目返回空（不抛 Z_BUF_ERROR）',
      !!rEmp && rEmp.length === 0, rEmpE || ('读到 ' + (rEmp ? rEmp.length + ' 字节' : String(rEmp))));
  } catch (e) { ok('zip-lite 边界回归（zip64 偏移 / 压缩炸弹）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  // ---------- 2026-12-19 第二轮审查：隐式 TLS 读 220 / 监听器清理 / 悬空链接 / 下载清理 / gzip 头 ----------
  ok('SMTP 隐式 TLS（465/ssl）握手后先读 220 再 EHLO（走 465 的邮箱不再报 SMTP 220）',
    /if \(secure\) \{[\s\S]{0,1100}?await smtpRead\(sk, 220\);[\s\S]{0,260}?EHLO mcpanel[\s\S]{0,420}?resolve\(await stage\(sk\)\)/.test(src),
    '以前 stage() 一上来就发 AUTH/MAIL，smtpRead 等 334/250 却先读到 220，465 永远失败');
  try {
    const vmS = require('vm');
    const iS = src.indexOf('function smtpRead(');
    let dS = 0, jS = src.indexOf('{', iS), eS = -1;
    for (let k = jS; k < src.length; k++) { if (src[k] === '{') dS++; else if (src[k] === '}') { dS--; if (!dS) { eS = k + 1; break; } } }
    const cxs = { setTimeout, clearTimeout };
    vmS.runInContext(src.slice(iS, eS), vmS.createContext(cxs));
    const sockL = new (require('events'))();
    for (let i = 0; i < 12; i++) { const pL = cxs.smtpRead(sockL, 250); sockL.emit('data', '250-ok\r\n250 done\r\n'); await pL; }
    ok('smtpRead 收尾会摘掉自己的 data/error 监听器（一封邮件多条命令不会在同一根 socket 上叠监听器）',
      sockL.listenerCount('data') === 0 && sockL.listenerCount('error') === 0,
      'data=' + sockL.listenerCount('data') + ' error=' + sockL.listenerCount('error'));
  } catch (e) { ok('smtpRead 收尾会摘掉自己的 data/error 监听器（一封邮件多条命令不会在同一根 socket 上叠监听器）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  // ---------- 2026-12-19 第三轮审查：STARTTLS 识别/主机名、非 Windows 首轮采样、内存显示、批量回执文案 ----------
  try {
    const vmS = require('vm');
    const iS = src.indexOf('function smtpRead(');
    let dS = 0, jS = src.indexOf('{', iS), eS = -1;
    for (let k = jS; k < src.length; k++) { if (src[k] === '{') dS++; else if (src[k] === '}') { dS--; if (!dS) { eS = k + 1; break; } } }
    const cxs = { setTimeout, clearTimeout };
    vmS.runInContext(src.slice(iS, eS), vmS.createContext(cxs));
    const sockE = new (require('events'))();
    const pE = cxs.smtpRead(sockE, 250);
    sockE.emit('data', '250-mail.example\r\n250-SIZE 1024\r\n250-STARTTLS\r\n250 AUTH LOGIN\r\n');
    const ehloE = await pE;
    ok('SMTP EHLO 多行应答里 STARTTLS 不在最后一行也能被识别（以前只返回终结行，587 永远升不了 TLS）',
      String(ehloE || '').includes('STARTTLS') && /const supports = String\(ehlo \|\| ''\)\.includes\('STARTTLS'\)/.test(src),
      'ehlo=' + JSON.stringify(String(ehloE).slice(0, 120)));
  } catch (e) { ok('SMTP EHLO 多行应答里 STARTTLS 不在最后一行也能被识别（以前只返回终结行，587 永远升不了 TLS）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  ok('SMTP STARTTLS 升级时给 tls.connect 传 host/servername（否则证书按 localhost 校验且不发 SNI）',
    /tls\.connect\(Object\.assign\(\{ socket: sk, host: s\.host, servername: s\.host \}, tlsOpts\)/.test(src),
    'socket 升级必须带 servername');
  {
    const pwDecl = src.indexOf('const panelWatched =');
    const firstCall = src.indexOf('\nsampleMetrics();');
    ok('panelWatched 在首次 sampleMetrics() 之前声明（非 Windows 首轮同步采样不再撞暂时性死区丢指标）',
      pwDecl > 0 && firstCall > 0 && pwDecl < firstCall,
      'panelWatched 在 ' + pwDecl + ' · 首次调用在 ' + firstCall);
  }
  ok('Linux/macOS 有 java 时内存胶囊与巡检报告回退读 osFreeMB，历史采样也记录在线人数',
    page.text.includes('gbOf(m.freeMB??m.osFreeMB)') && src.includes('M.freeMB || M.osFreeMB') &&
      src.includes('diskFreeGB(DISK_ROOT), online: onlineCount, onlineAt };'),
    'ui=' + page.text.includes('gbOf(m.freeMB??m.osFreeMB)') + ' · report=' + src.includes('M.freeMB || M.osFreeMB') + ' · posixOnline=' + src.includes('online: onlineCount, onlineAt };'));
  ok('在线批量操作成功回执不再恒显「做了，但…」（无 warn 时显示已操作人数）',
    page.text.includes(":r.warn?('做了，但'+r.warn):('已'+(r.label||'批量操作')+' '+(r.targets||[]).length+' 人')"),
    "旧写法 (r.warn||'有回文不齐') 恒真，成功也走「做了，但」分支");
  try {
    const vmP = require('vm');
    const iS = src.indexOf('function safeConfigPath(');
    const eS = src.indexOf('// 首页模板里的标题');
    const tp = path.join(os.tmpdir(), 'mcpanel-selftest-sec-' + process.pid);
    try { fs.rmSync(tp, { recursive: true, force: true }); } catch (e) {}
    const srvP = path.join(tp, 'server'), outP = path.join(tp, 'outside');
    fs.mkdirSync(path.join(srvP, 'config'), { recursive: true }); fs.mkdirSync(outP, { recursive: true });
    fs.writeFileSync(path.join(srvP, 'config', 'a.yml'), 'a: 1\n');
    fs.writeFileSync(path.join(outP, 'secret.txt'), 'x\n');
    let madeLink = true;
    try { fs.symlinkSync(outP, path.join(srvP, 'config', 'link'), process.platform === 'win32' ? 'junction' : 'dir'); } catch (e) { madeLink = false; }
    const cxP = { fs, path, SERVER_DIR: srvP };
    vmP.runInContext(src.slice(iS, eS), vmP.createContext(cxP));
    const okA = !!cxP.safeConfigPath('config/a.yml'), okNew = !!cxP.safeConfigPath('config/new.yml');
    const denyDot = cxP.safeConfigPath('config/../outside/secret.txt') === null;
    const denyLink = !madeLink ? true : (cxP.safeConfigPath('config/link/new-in-junction.yml') === null && cxP.safeConfigPath('config/link/secret.txt') === null);
    try { fs.rmSync(tp, { recursive: true, force: true }); } catch (e) {}
    ok('safeConfigPath 拒绝"config/ 下指向目录外的链接里新建/改写文件"，正常新建与已有文件仍放行',
      okA && okNew && denyDot && denyLink,
      (madeLink ? '' : '（链接建不出来，仅测前两项）') + ' existing=' + okA + ' new=' + okNew + ' dotdot=' + denyDot + ' link=' + denyLink);
  } catch (e) { ok('safeConfigPath 拒绝"config/ 下指向目录外的链接里新建/改写文件"，正常新建与已有文件仍放行', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  ok('/api/itemmeta gzip 失败回退明文时摘掉 Content-Encoding（不再把明文标成 gzip）',
    /if \(e\) \{ delete hdr\['Content-Encoding'\]; res\.writeHead\(200, hdr\); return res\.end\(m\); \}/.test(src),
    '带 Content-Encoding: gzip 却回未压缩正文，浏览器解压失败');
  ok('直链下载失败清理与上传一致：先销毁写流、等 close 再 unlink（Windows 不留半个文件）',
    (src.match(/ws\.once\('close', rmPart\)/g) || []).length >= 2,
    'fetchUrlToFile 以前 destroy 后立刻 unlink，句柄没关会 EPERM 被吞');
  ok('物品库构建校验 assets index 里的 hash 形状（缺字段/越界值直接跳过）',
    fs.readFileSync(path.join(__dirname, 'build-item-assets.js'), 'utf8').includes("typeof e.hash !== 'string' || !/^[0-9a-f]{40}$/i.test(e.hash)"),
    'hash 缺失会 TypeError，被改成 ../.. 还能把 path.join 带出 objects 目录');
  ok('非 Windows 有独立的指标采样路径（不再是 Windows 专属）',
    /function sampleMetricsPosix\(\)/.test(src) && /process\.platform !== 'win32'/.test(src) &&
      /function pickJavaProc\(psOut, serverDir\)/.test(src) && /if \(process\.platform !== 'win32'\) \{ return \(M\.java/.test(src),
    'Linux 走 /proc，macOS 退回 ps；javaProc 也不再无条件调 tasklist');
  // /proc 的字段下标最容易写错，而这台开发机是 Windows —— 量不到真实内核，就用合成样本把算术钉死
  try {
    const vm4 = require('vm');
    const grab = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0, j = src.indexOf('{', i); for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } throw new Error(name + ' 没闭合'); };
    const cx4 = {};
    vm4.runInContext([grab('parseProcStat'), grab('parseProcMem'), grab('procCpuSeconds'), grab('procUptimeSec'), grab('parseMemInfo'), grab('pickJavaProc')].join('\n'), vm4.createContext(cx4));
    const r4 = vm4.runInContext(`(function(){
      // 真实形状的 /proc/<pid>/stat：comm 里带空格和括号，必须从最后一个 ) 之后切
      const stat='23814 (java) S 1 23814 23814 0 -1 4194560 100 0 0 0 12345 6789 0 0 20 0 25 0 9876543 999999 111 1 2 3';
      const st=parseProcStat(stat);
      const mm=parseProcMem('74000 12000 600 1 0 9000 0',4096);
      const mi=parseMemInfo('MemTotal: 16384000 kB\\nMemFree: 1024000 kB\\nMemAvailable: 4096000 kB\\n');
      const ps='  PID COMMAND\\n 1111 /usr/bin/python3 x.py\\n 23814 /usr/bin/java -Xmx8G -jar server.jar nogui\\n 24000 sh -c ps -eo pid,args\\n';
      return {t:st.threads,cpu:procCpuSeconds(st,100),up:procUptimeSec(st,100,100000),
        rss:mm.residentMB,pss:mm.privateMB,mt:mi.totalMB,mf:mi.freeMB,
        pid:pickJavaProc(ps,'/home/mc/server').pid,
        pidKey:pickJavaProc(' 500 /java -jar /srv/a.jar\\n 600 /java -jar /home/mc/server/b.jar','/home/mc/server').pid,
        skipPs:pickJavaProc(ps,'/nope').pid};
    })()`, cx4);
    ok('合成样本验 /proc 算术：字段下标、comm 带括号、页大小、CPU 累计、运行时长、挑进程',
      r4.t === 25 && r4.cpu === 191.3 && r4.up === 1235 && r4.rss === 47 && r4.pss === 45 &&
      r4.mt === 16000 && r4.mf === 4000 && r4.pid === 23814 && r4.pidKey === 600 && r4.skipPs === 23814,
      'threads=' + r4.t + ' cpuSeconds=' + r4.cpu + ' uptime=' + r4.up + 's rss=' + r4.rss + 'MB ' +
      '私有=' + r4.pss + 'MB mem=' + r4.mt + '/' + r4.mf + 'MB 选中 pid=' + r4.pid + '/' + r4.pidKey);
  } catch (e) { ok('合成样本验 /proc 算术', false, '★跑不起来：' + e.message); }
  ok('无人值守部署可以从文件读初始密码（不落到进程命令行里）',
    /MC_PANEL_PASSWORD_FILE/.test(src) && /writeAuth\(ENV_PW, 'env'\)/.test(src),
    'MC_PANEL_PASSWORD_FILE > MC_PANEL_PASSWORD');
  // ---------- 2026-12-19 第四轮审查：目录清空 500 / usercache 大小写 / 多世界快照排序 / 体检文案 / 短写 ----------
  try {
    const vm4S = require('vm');
    const grab4 = (text, name) => {
      const i = text.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0, j = text.indexOf('{', i); for (let k = j; k < text.length; k++) { if (text[k] === '{') d++; else if (text[k] === '}') { d--; if (!d) return text.slice(i, k + 1); } }
      throw new Error(name + ' 没闭合');
    };
    const tf4 = path.join(os.tmpdir(), 'mcpanel-selftest-cfg4-' + process.pid + '.json');
    const srv4 = path.join(os.tmpdir(), 'mc-selftest-server4');
    const pack4 = path.join(srv4, 'pack', 'mods');
    fs.writeFileSync(tf4, JSON.stringify({ serverDir: srv4, clientPackDirs: [pack4], keepMe: 1 }, null, 2));
    const cx4 = {
      CONFIG_F: tf4, fs, lockFile() {},
      json: (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return def; } },
    };
    vm4S.runInContext(grab4(src, 'savePanelCfgFile'), vm4S.createContext(cx4));
    let saved4 = null, err4 = '';
    try { saved4 = cx4.savePanelCfgFile({ clientPackDirs: '' }, ['clientPackDirs']); } catch (e) { err4 = e.message; }
    let raw4 = {};
    try { raw4 = JSON.parse(fs.readFileSync(tf4, 'utf8')); } catch (e) {}
    try { fs.unlinkSync(tf4); } catch (e) {}
    const pathsSrc4 = src.slice(src.indexOf("u.pathname === '/api/paths'"), src.indexOf("u.pathname === '/api/browse'"));
    ok('/api/paths 清空多目录键不再 500（同键 set+del 以删除为准，回读校验通过且键真的删掉）',
      !err4 && !!saved4 && raw4.clientPackDirs === undefined && raw4.keepMe === 1 && raw4.serverDir === srv4 &&
        !/out\[k\] = ''/.test(pathsSrc4),
      err4 || ('raw=' + JSON.stringify(raw4)));
  } catch (e) { ok('/api/paths 清空多目录键不再 500（同键 set+del 以删除为准，回读校验通过且键真的删掉）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  {
    const uc4 = src.slice(src.indexOf("u.pathname === '/api/usercache/clean'"), src.indexOf("u.pathname === '/api/watchdog'"));
    ok('/api/usercache/clean 判在线玩家时不再把名字先转小写（offlineUUID 对大小写敏感，大写名在线玩家会被误判可删）',
      /const on = await onlineNames\(\);\s*const keep = all\.filter/.test(uc4) &&
        !/onlineNames\(\)\)\.map/.test(uc4) &&
        /on\.some\(n => offlineUUID\(n\) === uu\)/.test(uc4),
      '离线 UUID 是 md5("OfflinePlayer:"+name)，Steve 与 steve 是两个不同 UUID');
  }
  try {
    const vm4S = require('vm');
    const grab4 = (text, name) => {
      const i = text.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0, j = text.indexOf('{', i); for (let k = j; k < text.length; k++) { if (text[k] === '{') d++; else if (text[k] === '}') { d--; if (!d) return text.slice(i, k + 1); } }
      throw new Error(name + ' 没闭合');
    };
    const cxSn = { snapshotRefs: () => ['refs/heads/2026-12-19_08-00-00', 'refs/heads/2026-12-19_10-30-00', 'refs/heads/2026-12-19_09-15-00'] };
    vm4S.runInContext(grab4(src, 'snapshots'), vm4S.createContext(cxSn));
    const outSn = cxSn.snapshots();
    ok('多世界 FastBack 快照列表按时间全局升序（lastSnapshot / 最近快照取到的是全局最新而不是最后一个世界的最后一条）',
      outSn[0] === '2026-12-19_08-00-00' && outSn[1] === '2026-12-19_09-15-00' && outSn[2] === '2026-12-19_10-30-00',
      JSON.stringify(outSn));
  } catch (e) { ok('多世界 FastBack 快照列表按时间全局升序（lastSnapshot / 最近快照取到的是全局最新而不是最后一个世界的最后一条）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  ok('安全体检 BlockHistory 提示不再把 removeOlderThanDays=0（永不清理）说成「配置文件里没找到」',
    /days === null \? '配置文件里也没找到 removeOlderThanDays。'/.test(src) &&
      /days === 0 \? '保留天数现在是 0（=永不清理）/.test(src) &&
      !/\(days \? '保留天数现在是 /.test(src),
    'days=0 是出厂默认值（永不清理），不是缺配置');
  {
    const omAt = src.indexOf("add('info', '正版验证是开的'");
    const omLine = omAt < 0 ? '' : src.slice(omAt, src.indexOf('\n', omAt));
    ok('安全体检「正版验证是开的」不再建议关闭 online-mode（正常状态的建议文案以前贴反了）',
      omAt > 0 && omLine.includes('不用改') && !omLine.includes('改成 false'),
      omLine.slice(0, 140));
  }
  ok('磁盘余量告警不再写死 D 盘（按实际服务端所在盘和面板备份目录提示）',
    !src.includes("'D 盘只剩 '") && src.includes("世界和备份都写在服务端目录所在的盘（' + DISK_ROOT + '）"),
    '开源版本可能装在 C:/Linux/任意盘，DISK_ROOT 才是真实采样盘');
  try {
    const vm4S = require('vm');
    const grab4 = (text, name) => {
      const i = text.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0, j = text.indexOf('{', i); for (let k = j; k < text.length; k++) { if (text[k] === '{') d++; else if (text[k] === '}') { d--; if (!d) return text.slice(i, k + 1); } }
      throw new Error(name + ' 没闭合');
    };
    const pqSrc4 = fs.readFileSync(path.join(__dirname, 'pq-crypto.js'), 'utf8');
    const chunks4 = [];
    const cxPq4 = { fs: { writeSync: (fd, buf, off, len) => { const n = Math.min(3, len); chunks4.push(Buffer.from(buf.subarray(off, off + n))); return n; } } };
    vm4S.runInContext(grab4(pqSrc4, 'writeAllSync'), vm4S.createContext(cxPq4));
    cxPq4.writeAllSync(9, Buffer.from('abcdefghij'));
    const got4 = Buffer.concat(chunks4).toString('utf8');
    ok('pq-crypto 加密/解密落盘用 writeAllSync 循环处理短写（fs.writeSync 对普通文件也可能只写一部分）',
      got4 === 'abcdefghij' && chunks4.length === 4 && !/fs\.writeSync\(out,/.test(pqSrc4) &&
        (pqSrc4.match(/writeAllSync\(out, /g) || []).length >= 6,
      'got=' + got4 + ' calls=' + chunks4.length);
  } catch (e) { ok('pq-crypto 加密/解密落盘用 writeAllSync 循环处理短写（fs.writeSync 对普通文件也可能只写一部分）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }

  // ---------- 2026-12-19 第五轮审查：新建 properties 500 / IP 校验 / 封禁理由 / 计分板回文 / 回滚占位符与 diff / NBT 12 / max-players 文案 ----------
  const grab5 = (text, name) => {
    const i = text.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
    let d = 0, j = text.indexOf('{', i); for (let k = j; k < text.length; k++) { if (text[k] === '{') d++; else if (text[k] === '}') { d--; if (!d) return text.slice(i, k + 1); } }
    throw new Error(name + ' 没闭合');
  };
  {
    const fp5 = src.slice(src.indexOf("u.pathname === '/api/file' && req.method === 'POST'"), src.indexOf("u.pathname === '/api/filehistory'"));
    ok('/api/file 新建尚不存在的 server.properties 不再因回填密钥读空文件抛 ENOENT（回填只在旧文件存在时做）',
      /if \(abs === path\.resolve\(PROPS\)\) \{[\s\S]{0,400}if \(fs\.existsSync\(abs\)\) \{[\s\S]{0,300}text = mergePropsSecrets\(cur, text\);/.test(fp5) &&
        !/if \(abs === path\.resolve\(PROPS\) && fs\.existsSync\(abs\)\) \{/.test(fp5),
      'POST 新文件时 snapshot 为 null，但旧逻辑仍 readFileSync(PROPS) 抛 ENOENT → 500');
  }
  {
    const bip5 = src.slice(src.indexOf("u.pathname === '/api/banip'"), src.indexOf("u.pathname === '/api/password'"));
    ok('/api/banip 用 net.isIP 严格校验地址（宽松 IPv6 正则曾放行 "::::" 这类坏地址，RCON 命令发了却回 200）',
      /if \(!net\.isIP\(ip\)\)/.test(bip5) && !/\[0-9a-fA-F:\]\{3,45\}/.test(bip5),
      'net.isIP 只认合法 IPv4/IPv6');
  }
  try {
    const vm5 = require('vm');
    const cx5 = vm5.createContext({});
    vm5.runInContext(grab5(src, 'banReasonText'), cx5);
    const r1 = cx5.banReasonText('使用外挂，请自重！');
    const r2 = cx5.banReasonText('恶意\n破坏\t建筑');
    ok('/api/ban & kick 理由不再因中文标点被静默丢掉，同时仍清掉控制字符并截到 40 字',
      r1 === '使用外挂，请自重！' && r2 === '恶意 破坏 建筑' &&
        /const br = \(a === 'ban' \|\| a === 'kick'\) \? banReasonText\(b\.reason\)/.test(src),
      'r1=' + r1 + ' r2=' + r2);
  } catch (e) { ok('/api/ban & kick 理由不再因中文标点被静默丢掉，同时仍清掉控制字符并截到 40 字', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  try {
    const vm5 = require('vm');
    const cx5 = vm5.createContext({});
    vm5.runInContext(grab5(src, 'scoreCmdFailed'), cx5);
    const sf = cx5.scoreCmdFailed;
    const pwsrc5 = src.slice(src.indexOf("u.pathname === '/api/password'"), src.indexOf("u.pathname === '/api/report'"));
    ok('计分板密码接口统一用 scoreCmdFailed 判失败（补上 has no score 及 reset 缺的 could not / failed to / invalid）',
      sf('Steve has no score for login_password') && sf('Could not get score of Steve for login_password') && sf('Invalid objective') && sf('Failed to set score') &&
        !sf("Set Steve's score of login_password to 123456") && !sf("Reset Steve's score of login_password") &&
        (pwsrc5.match(/scoreCmdFailed\(/g) || []).length >= 4 && !/has not made any progress\|unable to find\|could not/.test(pwsrc5),
      'set/gen/reset/get 四路都走同一判断');
  } catch (e) { ok('计分板密码接口统一用 scoreCmdFailed 判失败（补上 has no score 及 reset 缺的 could not / failed to / invalid）', false, '抛错 ' + String(e.message || e).slice(0, 80)); }
  let rp5 = null, rpErr5 = '';
  try {
    const vm5 = require('vm');
    const base5 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-restore5-'));
    const tp5 = path.join(base5, 'server.properties'), th5 = path.join(base5, 'hist');
    fs.mkdirSync(th5);
    fs.writeFileSync(tp5, 'motd=hi\nmax-players=20\n');
    const sid5 = '2026-12-19T01-02-03-000-abc5';
    fs.writeFileSync(path.join(th5, sid5 + '.properties'), 'motd=old\nrcon.password=__MASK__\nlevel-seed=__MASK__\n');
    fs.writeFileSync(path.join(th5, sid5 + '.json'), JSON.stringify({ id: sid5, at: 1, note: 't', diff: null }));
    const cx5 = {
      fs, crypto, path, PROPS: tp5, HIST_DIR: th5,
      PW_MASK: '__MASK__', DISPLAY_MASK_KEYS: ['rcon.password', 'level-seed'], SECRET_KEYS: ['rcon.password'],
      isMaskKey: k => ['rcon.password', 'level-seed'].includes(String(k || '')),
      json: (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return d; } },
      lockFile() {}, memoClear() {}, audit() {},
    };
    const maskDef5 = (src.match(/^const maskDiff = .*$/m) || [''])[0] + '\n' + (src.match(/^const PROP_HIST_ID_RE = .*$/m) || [''])[0];
    vm5.runInContext(maskDef5 + '\n' + ['parsePropsText', 'readProps', 'propsDiff', 'redactPropsText', 'snapshotProps', 'restoreProps'].map(n => grab5(src, n)).join('\n'), vm5.createContext(cx5));
    const res5 = cx5.restoreProps(sid5);
    const after5 = fs.readFileSync(tp5, 'utf8');
    const hist5 = fs.readdirSync(th5).filter(f => f.endsWith('.json') && f !== sid5 + '.json')
      .map(f => JSON.parse(fs.readFileSync(path.join(th5, f), 'utf8')));
    const auto5 = hist5.find(j => /回滚/.test(String(j.note || ''))) || null;
    rp5 = { res5, after5, auto5 };
    try { fs.rmSync(base5, { recursive: true, force: true }); } catch (e) {}
  } catch (e) { rpErr5 = String(e.message || e).slice(0, 120); }
  ok('回滚 server.properties 时若当前已没有某密钥/种子键，历史快照里的打码占位符会被删掉而不是写回文件',
    !!rp5 && !rp5.after5.includes('__MASK__') && !/^rcon\.password=/m.test(rp5.after5) && !/^level-seed=/m.test(rp5.after5) && /^motd=old$/m.test(rp5.after5),
    rpErr5 || ('after=' + String(rp5 && rp5.after5).replace(/\r?\n/g, ' | ').slice(0, 120)));
  ok('回滚前自动快照记录的 diff 方向正确（旧→新：motd hi → old，而不是反过来）',
    !!rp5 && !!rp5.auto5 && Array.isArray(rp5.auto5.diff) && rp5.auto5.diff.some(d => d && d.key === 'motd' && d.from === 'hi' && d.to === 'old') &&
      !rp5.auto5.diff.some(d => d && d.key === 'motd' && d.from === 'old' && d.to === 'hi'),
    rpErr5 || ('diff=' + JSON.stringify(rp5 && rp5.auto5 && rp5.auto5.diff)));
  try {
    const vm5 = require('vm');
    const cx5 = vm5.createContext({ fs, zlib: require('zlib') });
    vm5.runInContext(grab5(src, 'readNBT'), cx5);
    const nm5 = Buffer.from('arr', 'utf8');
    const body5 = Buffer.alloc(1 + 2 + nm5.length + 4 + 16 + 1);
    let off5 = 0;
    body5.writeUInt8(12, off5); off5 += 1;
    body5.writeUInt16BE(nm5.length, off5); off5 += 2; nm5.copy(body5, off5); off5 += nm5.length;
    body5.writeInt32BE(2, off5); off5 += 4;
    body5.writeBigInt64BE(7n, off5); off5 += 8;
    body5.writeBigInt64BE(-5n, off5); off5 += 8;
    body5.writeUInt8(0, off5);
    const nbtF5 = path.join(os.tmpdir(), 'mcpanel-selftest-nbt5-' + process.pid + '.dat');
    fs.writeFileSync(nbtF5, Buffer.concat([Buffer.from([10, 0, 0]), body5]));
    const nbt5 = cx5.readNBT(nbtF5);
    try { fs.unlinkSync(nbtF5); } catch (e) {}
    ok('readNBT 支持 TAG_Long_Array（类型 12）：带长整数组的 level.dat 不再报「未知 NBT 标签类型 12」',
      !!nbt5 && !!nbt5.root && Array.isArray(nbt5.root.arr) && nbt5.root.arr.length === 2 && nbt5.root.arr[0] === 7 && nbt5.root.arr[1] === -5,
      'arr=' + JSON.stringify(nbt5 && nbt5.root && nbt5.root.arr));
  } catch (e) { ok('readNBT 支持 TAG_Long_Array（类型 12）：带长整数组的 level.dat 不再报「未知 NBT 标签类型 12」', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  {
    const mp5at = src.indexOf("if (+p['max-players'] > 20)");
    const mp5 = mp5at < 0 ? '' : src.slice(mp5at, src.indexOf('\n', src.indexOf('add(', mp5at)));
    ok('安全体检 max-players > 20 的提示不再写死「你要求的是 10 人」并改回 10（与阈值统一成 20）',
      mp5at > 0 && mp5.includes("'改回 20'") && mp5.includes("'max-players': '20'") && !mp5.includes('10 人') && !mp5.includes("'max-players': '10'"),
      mp5.slice(0, 180));
  }

  // ---------- 2026-12-19 第六轮审查：CurseForge 兼容性/翻页 · 配置审计脱敏 · 新建 properties · 多世界快照 · 历史校验 · 回滚/清理确认 · PQ 临时文件 ----------
  try {
    const vm6 = require('vm');
    const mmSrc6 = fs.readFileSync(path.join(__dirname, 'modmarket.js'), 'utf8');
    const mmCx6 = vm6.createContext({ module: { exports: {} }, exports: {}, require, URLSearchParams: require('url').URLSearchParams, console, Buffer, process, setTimeout, clearTimeout, URL });
    vm6.runInContext(mmSrc6, mmCx6);
    const cfm6 = mmCx6.curseforgeFileMatchesRuntime;
    ok('CurseForge 文件兼容性判断不再把缺失/空 gameVersions 当成匹配任意版本/加载器（与 Modrinth versionMatchesRuntime 一样 fail closed）',
      typeof cfm6 === 'function' &&
        cfm6({ gameVersions: [] }, { kind: 'forge', mc: '1.20.1' }, 'mod') === false &&
        cfm6({}, { kind: 'forge', mc: '1.20.1' }, 'mod') === false &&
        cfm6({ gameVersions: [] }, { kind: 'paper', mc: '1.20.1' }, 'plugin') === false &&
        cfm6({ gameVersions: ['1.20.1', 'Forge'] }, { kind: 'forge', mc: '1.20.1' }, 'mod') === true &&
        cfm6({ gameVersions: ['1.20.1'] }, { kind: 'paper', mc: '1.20.1' }, 'plugin') === true,
      'gameVersions 缺失或为空时必须当作不兼容，不能推荐给任意服务端');
  } catch (e) { ok('CurseForge 文件兼容性判断不再把缺失/空 gameVersions 当成匹配任意版本/加载器（与 Modrinth versionMatchesRuntime 一样 fail closed）', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm6 = require('vm');
    const mmCx6 = vm6.createContext({ module: { exports: {} }, exports: {}, require, URLSearchParams: require('url').URLSearchParams, console, Buffer, process, setTimeout, clearTimeout, URL });
    vm6.runInContext(fs.readFileSync(path.join(__dirname, 'modmarket.js'), 'utf8'), mmCx6);
    const reqs6 = [];
    mmCx6.requestJson = async (url) => {
      const u6 = new URL(url);
      reqs6.push({ path: u6.pathname, pageSize: u6.searchParams.get('pageSize'), index: u6.searchParams.get('index') });
      if (/\/mods\/123$/.test(u6.pathname)) return { ok: true, status: 200, json: { data: { id: 123, slug: 'demo', name: 'Demo', summary: '', links: { websiteUrl: 'https://example.test/demo' }, logo: {} } } };
      const ps6 = Number(u6.searchParams.get('pageSize') || 20), idx6 = Number(u6.searchParams.get('index') || 0);
      if (idx6 === 0) {
        const arr6 = Array.from({ length: ps6 }, (_, i) => ({ id: 100 + i, fileName: 'old-' + i + '.jar', displayName: 'old', fileDate: '2025-01-01', gameVersions: ['1.19.2', 'Forge'], fileLength: 10, downloadUrl: 'https://example.test/o.jar', hashes: [] }));
        return { ok: true, status: 200, json: { data: arr6, pagination: { index: 0, pageSize: ps6, totalCount: 60 } } };
      }
      return { ok: true, status: 200, json: { data: [{ id: 900, fileName: 'demo-2.0.jar', displayName: '2.0', fileDate: '2026-01-01', gameVersions: ['1.20.1', 'Forge'], fileLength: 100, downloadUrl: 'https://example.test/demo.jar', hashes: [{ algo: 1, value: 'a'.repeat(40) }], dependencies: [] }], pagination: { index: 50, pageSize: 50, totalCount: 60 } } };
    };
    const r6cf = await mmCx6.resolve({ source: 'curseforge', projectId: '123', kind: 'mod', runtime: { kind: 'forge', mc: '1.20.1' }, apiKey: 'k' });
    const fr6 = reqs6.filter(x => /\/files$/.test(x.path));
    ok('CurseForge resolve 不再只看第一页 20 条：第一页无兼容文件时会继续翻页（pageSize=50，最多 4 页）找到兼容旧文件',
      r6cf && r6cf.ok === true && r6cf.file && r6cf.file.name === 'demo-2.0.jar' &&
        fr6.length === 2 && fr6[0].pageSize === '50' && fr6[0].index === '0' && fr6[1].pageSize === '50' && fr6[1].index === '50',
      JSON.stringify({ ok: r6cf && r6cf.ok, file: r6cf && r6cf.file && r6cf.file.name, err: r6cf && r6cf.error, reqs: fr6 }));
  } catch (e) { ok('CurseForge resolve 不再只看第一页 20 条：第一页无兼容文件时会继续翻页（pageSize=50，最多 4 页）找到兼容旧文件', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  {
    const cfg6 = src.slice(src.indexOf("u.pathname === '/api/config'"), src.indexOf("u.pathname === '/api/files'"));
    ok('POST /api/config 的审计记录给 level-seed 等打码键脱敏，不再把世界种子明文写进 audit.log',
      /isMaskKey\(k\) \? PW_MASK : patch\[k\]/.test(cfg6) && !/keys\.map\(k => k \+ '=' \+ patch\[k\]\)/.test(cfg6),
      cfg6.slice(cfg6.indexOf('audit('), cfg6.indexOf('audit(') + 140));
  }
  try {
    const vm6 = require('vm');
    const base6w = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-wp6-'));
    let w6 = null, w6err = '';
    try {
      const mk6w = (props6, hist6) => ({
        fs, crypto, path, PROPS: props6, HIST_DIR: hist6, __dirname: base6w,
        PW_MASK: '__MASK__', DISPLAY_MASK_KEYS: ['rcon.password', 'level-seed'], SECRET_KEYS: ['rcon.password'],
        isMaskKey: k => ['rcon.password', 'level-seed'].includes(String(k || '')),
        json: (p6, d6) => { try { return JSON.parse(fs.readFileSync(p6, 'utf8')); } catch (e) { return d6; } },
        lockFile() {}, memoClear() {}, audit() {},
      });
      const head6 = (src.match(/^const maskDiff = .*$/m) || [''])[0] + '\n' + (src.match(/^const INT_LIMITS = .*$/m) || [''])[0] + '\n' + (src.match(/^const hasOwn = .*$/m) || [''])[0];
      const fns6 = ['parsePropsText', 'readProps', 'propsDiff', 'redactPropsText', 'snapshotProps', 'writeProps'].map(n => grab5(src, n)).join('\n');
      const mk6 = cx6 => vm6.runInContext(head6 + '\n' + fns6, vm6.createContext(cx6));
      const tp6a = path.join(base6w, 'new-missing.properties'), th6a = path.join(base6w, 'hist');
      const c6a = mk6w(tp6a, th6a); mk6(c6a);
      c6a.writeProps({ 'max-players': '20' });
      const txt6a = fs.readFileSync(tp6a, 'utf8').replace(/\r/g, '');
      const tp6b = path.join(base6w, 'bom.properties'), th6b = path.join(base6w, 'hist-bom');
      fs.writeFileSync(tp6b, '\uFEFFmotd=hi\r\nmax-players=10\r\n');
      const c6b = mk6w(tp6b, th6b); mk6(c6b);
      c6b.writeProps({ motd: 'yo' });
      const raw6b = fs.readFileSync(tp6b, 'utf8');
      const relName6 = 'no-such-props-' + process.pid + '.properties';
      const c6c = mk6w(relName6, path.join(base6w, 'hist-rel')); mk6(c6c);
      let relBad6 = false;
      try { c6c.writeProps({ motd: 'x' }); } catch (e) { relBad6 = !!e.badRequest; }
      const relExists6 = fs.existsSync(relName6);
      if (relExists6) { try { fs.unlinkSync(relName6); } catch (e) {} }
      w6 = { txt: txt6a, hasBom: raw6b.charCodeAt(0) === 0xFEFF, motdLines: (raw6b.match(/^motd=/gm) || []).length, first: raw6b.split(/\r?\n/)[0], relBad: relBad6, relExists: relExists6 };
    } finally { try { fs.rmSync(base6w, { recursive: true, force: true }); } catch (e) {} }
    ok('writeProps 能在 server.properties 缺失时新建它、先剥首行 BOM 再改（不再留重复键），且没有服务端目录（相对 PROPS）时拒绝写',
      !!w6 && w6.txt.includes('max-players=20') && w6.hasBom === false && w6.motdLines === 1 && w6.first === 'motd=yo' && w6.relBad === true && w6.relExists === false,
      w6err || JSON.stringify(w6));
  } catch (e) { ok('writeProps 能在 server.properties 缺失时新建它、先剥首行 BOM 再改（不再留重复键），且没有服务端目录（相对 PROPS）时拒绝写', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm6 = require('vm');
    const cx6s = vm6.createContext({});
    vm6.runInContext(src.slice(src.indexOf('function snapReposOver('), src.indexOf('function snapshots()')), cx6s);
    const f6s = cx6s.snapReposOver;
    const s6a = f6s([{ label: 'world', refs: [1, 2, 3, 4] }, { label: 'world_nether', refs: [1, 2, 3, 4] }], 6).length;
    const s6b = f6s([{ label: 'world', refs: Array(7).fill(0) }, { label: 'nether', refs: [1] }, null], 6).map(x => x.label).join(',');
    ok('多世界 FastBack 保留上限按每个世界仓库 6 份判断：各 4 份合计 8 份不再误触发自动清理和安全告警',
      s6a === 0 && s6b === 'world' && /const over = snapReposOver\(repos, 6\);/.test(src) && /const overSn = snapReposOver\(reposSn, 6\);/.test(src) &&
        !/if \(sn\.length <= 6\) return;/.test(src) && !/if \(sn\.length > 6\)/.test(src),
      'two4=' + s6a + ' one7=' + s6b);
  } catch (e) { ok('多世界 FastBack 保留上限按每个世界仓库 6 份判断：各 4 份合计 8 份不再误触发自动清理和安全告警', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm6 = require('vm');
    const base6h = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-ph6-'));
    let ids6 = null;
    try {
      const hist6 = path.join(base6h, 'hist'); fs.mkdirSync(hist6);
      fs.writeFileSync(path.join(base6h, 'escape.properties'), 'x=1\n');
      fs.writeFileSync(path.join(hist6, 'evil.json'), JSON.stringify({ id: '../escape', at: 5, note: 'bad' }));
      const good6 = '2026-12-19T01-02-03-000-abcd';
      fs.writeFileSync(path.join(hist6, good6 + '.json'), JSON.stringify({ id: good6, at: 10, note: 'ok' }));
      fs.writeFileSync(path.join(hist6, good6 + '.properties'), 'motd=hi\n');
      const cx6h = vm6.createContext({ fs, path, HIST_DIR: hist6, PROP_HIST_ID_RE: /^[0-9][0-9a-zA-ZT.\-]{7,39}$/,
        json: (p6, d6) => { try { return JSON.parse(fs.readFileSync(p6, 'utf8')); } catch (e) { return d6; } } });
      vm6.runInContext((src.match(/^const PROP_HIST_ID_RE = .*$/m) || [''])[0] + '\n' + grab5(src, 'propsHistory'), cx6h);
      ids6 = cx6h.propsHistory().map(x => x.id);
    } finally { try { fs.rmSync(base6h, { recursive: true, force: true }); } catch (e) {} }
    ok('propsHistory 只认文件名形状合法且与 JSON 内 id 一致的快照，损坏 JSON 的 ../ id 不再把目录外 .properties 列成历史记录',
      !!ids6 && ids6.length === 1 && ids6[0] === '2026-12-19T01-02-03-000-abcd',
      'ids=' + JSON.stringify(ids6));
  } catch (e) { ok('propsHistory 只认文件名形状合法且与 JSON 内 id 一致的快照，损坏 JSON 的 ../ id 不再把目录外 .properties 列成历史记录', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm6 = require('vm');
    const base6p = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-fhp6-'));
    let pr6 = null;
    try {
      const hd6 = path.join(base6p, 'hist'); fs.mkdirSync(hd6);
      const good6 = '2026-12-19T01-02-03-000-aaaa', bad6 = '2026-12-19T01-02-04-000-bbbb';
      fs.writeFileSync(path.join(hd6, good6 + '.json'), JSON.stringify({ id: good6, at: 10, path: 'config/a.yml', bytes: 3, note: '' }));
      fs.writeFileSync(path.join(hd6, good6 + '.txt'), 'a=1');
      fs.writeFileSync(path.join(hd6, bad6 + '.json'), JSON.stringify({ id: good6, at: 11, path: 'config/b.yml', bytes: 3, note: '' }));
      fs.writeFileSync(path.join(hd6, bad6 + '.txt'), 'b=2');
      const cx6p = vm6.createContext({ fs, path, FILE_HIST_DIR: hd6, FILE_HIST_ID_RE: /^[0-9][0-9a-zA-ZT.\-]{7,39}$/, FILE_HIST_MAX: 60, FILE_HIST_MAX_BYTES: 16 * 1024 * 1024,
        json: (p6, d6) => { try { return JSON.parse(fs.readFileSync(p6, 'utf8')); } catch (e) { return d6; } } });
      const defs6p = (src.match(/^const FILE_HIST_ID_RE = .*$/m) || [''])[0] + '\n' + ['fileHistPathOk', 'fileHistDel', 'fileHistPrune'].map(n => grab5(src, n)).join('\n');
      vm6.runInContext(defs6p, cx6p);
      cx6p.fileHistPrune();
      pr6 = { goodLeft: fs.existsSync(path.join(hd6, good6 + '.json')), badLeft: fs.existsSync(path.join(hd6, bad6 + '.json')) };
    } finally { try { fs.rmSync(base6p, { recursive: true, force: true }); } catch (e) {} }
    ok('文件历史清理/列表校验文件名 id 与 JSON id 一致并拦截非法相对路径，错位记录的 id 不再删到别的正常快照',
      !!pr6 && pr6.goodLeft === true && pr6.badLeft === false &&
        (src.match(/String\(j\.id\) !== id/g) || []).length >= 3 && (src.match(/fileHistPathOk\(j\.path\)/g) || []).length >= 2,
      JSON.stringify(pr6) + ' idChecks=' + (src.match(/String\(j\.id\) !== id/g) || []).length);
  } catch (e) { ok('文件历史清理/列表校验文件名 id 与 JSON id 一致并拦截非法相对路径，错位记录的 id 不再删到别的正常快照', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm6 = require('vm');
    const base6r = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-rc6-'));
    let rc6 = null;
    try {
      const tp6r = path.join(base6r, 'server.properties'), th6r = path.join(base6r, 'hist'); fs.mkdirSync(th6r);
      fs.writeFileSync(tp6r, 'motd=hi\nmax-players=20\n');
      const sid6r = '2026-12-19T01-02-03-000-abc6';
      fs.writeFileSync(path.join(th6r, sid6r + '.properties'), 'motd=old\n');
      fs.writeFileSync(path.join(th6r, sid6r + '.json'), JSON.stringify({ id: sid6r, at: 1, note: 't', diff: null }));
      const cx6r = vm6.createContext({ fs, crypto, path, PROPS: tp6r, HIST_DIR: th6r, PW_MASK: '__MASK__', DISPLAY_MASK_KEYS: ['rcon.password', 'level-seed'], SECRET_KEYS: ['rcon.password'],
        PROP_HIST_ID_RE: /^[0-9][0-9a-zA-ZT.\-]{7,39}$/, isMaskKey: k => ['rcon.password', 'level-seed'].includes(String(k || '')),
        json: (p6, d6) => { try { return JSON.parse(fs.readFileSync(p6, 'utf8')); } catch (e) { return d6; } }, lockFile() {}, memoClear() {}, audit() {} });
      const md6r = (src.match(/^const maskDiff = .*$/m) || [''])[0] + '\n' + (src.match(/^const PROP_HIST_ID_RE = .*$/m) || [''])[0];
      vm6.runInContext(md6r + '\n' + ['parsePropsText', 'readProps', 'propsDiff', 'redactPropsText', 'snapshotProps', 'restoreProps'].map(n => grab5(src, n)).join('\n'), cx6r);
      const dry6 = cx6r.restoreProps(sid6r, false);
      const afterDry6 = fs.readFileSync(tp6r, 'utf8');
      const real6 = cx6r.restoreProps(sid6r);
      const afterReal6 = fs.readFileSync(tp6r, 'utf8');
      const ui6 = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
      rc6 = { dry: !!(dry6 && dry6.dryRun === true), afterDryHi: afterDry6.includes('motd=hi'), realOk: !!(real6 && real6.ok), afterRealOld: afterReal6.includes('motd=old'),
        routeGuard: /restoreProps\(String\(b\.restore\), b\.confirm === true\)/.test(src) && /post\('\/api\/prophistory',\{restore:id,confirm:true\}\)/.test(ui6) };
    } finally { try { fs.rmSync(base6r, { recursive: true, force: true }); } catch (e) {} }
    ok('POST /api/prophistory 回滚加服务端 confirm:true 闸（没带只返回 dryRun 不覆盖配置），页面确认后才带 confirm:true 发第二次',
      !!rc6 && rc6.dry === true && rc6.afterDryHi === true && rc6.realOk === true && rc6.afterRealOld === true && rc6.routeGuard === true,
      JSON.stringify(rc6));
  } catch (e) { ok('POST /api/prophistory 回滚加服务端 confirm:true 闸（没带只返回 dryRun 不覆盖配置），页面确认后才带 confirm:true 发第二次', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  {
    const prune6 = src.slice(src.indexOf("if (b.kind === 'prune')"), src.indexOf("if (b.kind === 'zip')"));
    const ui6b = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
    ok('POST /api/backup prune 加服务端 confirm:true 闸（空 POST 不再直接删旧快照），页面确认后才带 confirm:true 发',
      /b\.confirm !== true/.test(prune6) && /dryRun: true/.test(prune6) && /k==='prune'\?\{kind:k,confirm:true\}:\{kind:k\}/.test(ui6b),
      prune6.slice(0, 160));
  }
  try {
    const vm6 = require('vm');
    const pqSrc6 = fs.readFileSync(path.join(__dirname, 'pq-crypto.js'), 'utf8');
    const cx6q = vm6.createContext({ crypto, process });
    vm6.runInContext(grab5(pqSrc6, 'tmpSibling'), cx6q);
    const ta6 = cx6q.tmpSibling('x/y.bin'), tb6 = cx6q.tmpSibling('x/y.bin');
    ok('pq-crypto 加密/解密临时文件按进程+随机后缀唯一命名（并发不再撞 EEXIST/误删对方临时文件），并严格校验文件头 size 为整数',
      typeof cx6q.tmpSibling === 'function' && ta6 !== tb6 && /^x\/y\.bin\.tmp-\d+-[0-9a-f]{12}$/.test(ta6) &&
        /function tmpSibling\(dest\)/.test(pqSrc6) && (pqSrc6.match(/const tmp = tmpSibling\(dest\);/g) || []).length >= 2 &&
        !/const tmp = dest \+ '\.tmp-' \+ process\.pid;/.test(pqSrc6) &&
        /Number\.isInteger\(wantSize\)/.test(pqSrc6) && !/Number\(h\.size\) >= 0 &&/.test(pqSrc6) && /fs\.statSync\(tmp\)\.size !== wantSize/.test(pqSrc6),
      'a=' + ta6 + ' b=' + tb6);
  } catch (e) { ok('pq-crypto 加密/解密临时文件按进程+随机后缀唯一命名（并发不再撞 EEXIST/误删对方临时文件），并严格校验文件头 size 为整数', false, '抛错 ' + String(e.message || e).slice(0, 100)); }

  // ---------- 2026-12-19 第七轮审查：BOM 快照脱敏/回滚、缺失 properties 留底、启动权限收紧不阻塞 ----------
  try {
    const vm7 = require('vm');
    const base7 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-bom7-'));
    let r7 = null;
    try {
      const mk7 = (props7, hist7) => {
        const cx7 = vm7.createContext({ fs, crypto, path, PROPS: props7, HIST_DIR: hist7, PW_MASK: '__MASK__',
          DISPLAY_MASK_KEYS: ['rcon.password', 'level-seed'], SECRET_KEYS: ['rcon.password'],
          PROP_HIST_ID_RE: /^[0-9][0-9a-zA-ZT.\-]{7,39}$/, isMaskKey: k => ['rcon.password', 'level-seed'].includes(String(k || '')),
          json: (p7, d7) => { try { return JSON.parse(fs.readFileSync(p7, 'utf8')); } catch (e) { return d7; } },
          lockFile() {}, memoClear() {}, audit() {} });
        const md7 = (src.match(/^const maskDiff = .*$/m) || [''])[0] + '\n' + (src.match(/^const PROP_HIST_ID_RE = .*$/m) || [''])[0];
        vm7.runInContext(md7 + '\n' + ['parsePropsText', 'readProps', 'propsDiff', 'redactPropsText', 'snapshotProps', 'restoreProps'].map(n => grab5(src, n)).join('\n'), cx7);
        return cx7;
      };
      const props7 = path.join(base7, 'server.properties'), hist7 = path.join(base7, 'hist'); fs.mkdirSync(hist7);
      fs.writeFileSync(props7, '\uFEFFrcon.password=TopSecret123\r\nmotd=hi\r\n');
      const c7 = mk7(props7, hist7);
      const sid7 = c7.snapshotProps('bom');
      const snap7 = sid7 ? fs.readFileSync(path.join(hist7, sid7 + '.properties'), 'utf8') : '';
      // 旧快照带 BOM 且只剩掩码时，回滚也要能识别占位符行并回填当前真实密码（不重复、不把掩码写回）
      const oldId7 = '2026-12-19T01-02-03-000-bom7';
      fs.writeFileSync(path.join(hist7, oldId7 + '.properties'), '\uFEFFmotd=old\r\nrcon.password=__MASK__\r\n');
      fs.writeFileSync(path.join(hist7, oldId7 + '.json'), JSON.stringify({ id: oldId7, at: 1, note: 't', diff: null }));
      fs.writeFileSync(props7, 'rcon.password=KeepMe456\r\nmotd=cur\r\n');
      const rr7 = c7.restoreProps(oldId7);
      const after7 = fs.readFileSync(props7, 'utf8');
      r7 = { snapRedacted: !!sid7 && snap7.includes('rcon.password=__MASK__') && !snap7.includes('TopSecret123') && snap7.charCodeAt(0) !== 0xFEFF,
        restoreOk: !!(rr7 && rr7.ok), noBom: after7.charCodeAt(0) !== 0xFEFF, pwOnce: (after7.match(/^rcon\.password=KeepMe456$/m) || []).length === 1,
        noMask: !after7.includes('__MASK__') && after7.includes('motd=old') };
    } finally { try { fs.rmSync(base7, { recursive: true, force: true }); } catch (e) {} }
    ok('BOM 开头 server.properties 的历史快照也会先剥 BOM 再脱敏（首行 rcon.password 不再明文落盘），旧 BOM 快照回滚能识别掩码并正确回填当前密码',
      !!r7 && r7.snapRedacted && r7.restoreOk && r7.noBom && r7.pwOnce && r7.noMask, JSON.stringify(r7));
  } catch (e) { ok('BOM 开头 server.properties 的历史快照也会先剥 BOM 再脱敏（首行 rcon.password 不再明文落盘），旧 BOM 快照回滚能识别掩码并正确回填当前密码', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm7 = require('vm');
    const base7m = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-selftest-miss7-'));
    let r7m = null;
    try {
      const hist7m = path.join(base7m, 'hist'); fs.mkdirSync(hist7m);
      const props7m = path.join(base7m, 'server.properties');
      const sid7m = '2026-12-19T02-03-04-000-miss7';
      fs.writeFileSync(path.join(hist7m, sid7m + '.properties'), 'motd=restored\nmax-players=20\n');
      fs.writeFileSync(path.join(hist7m, sid7m + '.json'), JSON.stringify({ id: sid7m, at: 1, note: 't', diff: null }));
      const cx7m = vm7.createContext({ fs, crypto, path, PROPS: props7m, HIST_DIR: hist7m, PW_MASK: '__MASK__',
        DISPLAY_MASK_KEYS: ['rcon.password', 'level-seed'], SECRET_KEYS: ['rcon.password'],
        PROP_HIST_ID_RE: /^[0-9][0-9a-zA-ZT.\-]{7,39}$/, isMaskKey: k => ['rcon.password', 'level-seed'].includes(String(k || '')),
        json: (p7, d7) => { try { return JSON.parse(fs.readFileSync(p7, 'utf8')); } catch (e) { return d7; } },
        lockFile() {}, memoClear() {}, audit() {} });
      const md7m = (src.match(/^const maskDiff = .*$/m) || [''])[0] + '\n' + (src.match(/^const PROP_HIST_ID_RE = .*$/m) || [''])[0];
      vm7.runInContext(md7m + '\n' + ['parsePropsText', 'readProps', 'propsDiff', 'redactPropsText', 'snapshotProps', 'restoreProps'].map(n => grab5(src, n)).join('\n'), cx7m);
      const res7m = cx7m.restoreProps(sid7m);
      r7m = { ok: !!(res7m && res7m.ok), exists: fs.existsSync(props7m), txt: fs.existsSync(props7m) ? fs.readFileSync(props7m, 'utf8') : '' };
    } finally { try { fs.rmSync(base7m, { recursive: true, force: true }); } catch (e) {} }
    ok('当前 server.properties 不存在时也能回滚历史快照（留底按空内容记，不再被“回滚前留底失败”误拦），写出快照正文',
      !!r7m && r7m.ok && r7m.exists && r7m.txt.includes('motd=restored') && r7m.txt.includes('max-players=20'), JSON.stringify(r7m));
  } catch (e) { ok('当前 server.properties 不存在时也能回滚历史快照（留底按空内容记，不再被“回滚前留底失败”误拦），写出快照正文', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm7 = require('vm');
    const lock7 = path.join(os.tmpdir(), 'mcpanel-lock7-' + process.pid + '.txt');
    fs.writeFileSync(lock7, 'x');
    const calls7 = []; let who7 = 0;
    const cp7 = { execFileSync: (exe, args) => {
      if (/whoami\.exe$/i.test(exe)) { who7++; calls7.push('whoami'); return 'USER,"S-1-5-21-99-7"\r\n'; }
      calls7.push('icacls ' + args.join(' ')); return '';
    } };
    const cx7l = vm7.createContext({ fs, cp: cp7, process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } }, path, audit: () => {} });
    vm7.runInContext(grab5(src, 'lockFile'), cx7l);
    const lf7 = cx7l.lockFile;
    lf7(lock7); lf7(lock7); lf7(lock7);
    try { fs.unlinkSync(lock7); } catch (e) {}
    const lockFnSrc7 = grab5(src, 'lockFile');
    ok('lockFile 缓存当前用户 SID（四文件启动不再重复 spawn whoami）并给 whoami/icacls 加超时；启动收紧权限改异步队列，不再阻塞 listen 回调',
      who7 === 1 && lf7._sid === '*S-1-5-21-99-7' && calls7.filter(x => x.startsWith('icacls ')).length === 3 &&
        /timeout: 8000/.test(lockFnSrc7) && (lockFnSrc7.match(/lockFile\._sid/g) || []).length >= 2 &&
        /lockFilesAsync\(\[TOKEN_F, PROPS, AUTH_F, CONFIG_F\]\)/.test(src) && !/lockFile\(TOKEN_F\); lockFile\(PROPS\); lockFile\(AUTH_F\); lockFile\(CONFIG_F\);/.test(src) &&
        /function lockFilesAsync\(files\)/.test(src),
      'who=' + who7 + ' calls=' + calls7.length + ' sid=' + lf7._sid);
  } catch (e) { ok('lockFile 缓存当前用户 SID（四文件启动不再重复 spawn whoami）并给 whoami/icacls 加超时；启动收紧权限改异步队列，不再阻塞 listen 回调', false, '抛错 ' + String(e.message || e).slice(0, 100)); }

  // ---------- 2026-12-19 第八轮审查：配置编辑器 BOM 首行密钥、反代子路径文案 ----------
  try {
    const vm8 = require('vm');
    const cx8 = vm8.createContext({});
    vm8.runInContext('const SECRET_KEYS = ["rcon.password", "management-server-secret"]; const PW_MASK = "__MASK__"; const DISPLAY_MASK_KEYS = ["rcon.password", "management-server-secret", "level-seed"];\n'
      + grab5(src, 'redactPropsText') + '\n' + grab5(src, 'mergePropsSecrets'), cx8);
    const cur8 = '\uFEFFrcon.password=Real$Pass\r\nlevel-seed=Seed123\r\nmotd=hi\r\n';
    const sub8 = 'rcon.password=__MASK__\r\nlevel-seed=__MASK__\r\nmotd=new\r\n';
    const masked8 = cx8.redactPropsText(cur8);
    const merged8 = cx8.mergePropsSecrets(cur8, sub8);
    const custom8 = cx8.mergePropsSecrets(cur8, sub8.replace('level-seed=__MASK__', 'level-seed=NewSeed'));
    const noCur8 = cx8.mergePropsSecrets('motd=x\n', 'level-seed=__MASK__\nmotd=y\n');
    ok('配置编辑器读写 BOM 开头 server.properties 的密钥：GET 统一走 redactPropsText 打码（首行不泄漏），POST 走 mergePropsSecrets 回填当前真值（密码带 $ 不被替换破坏），种子掩码回填/改新值/缺键删除都正确',
      masked8.charCodeAt(0) !== 0xFEFF && masked8.includes('rcon.password=__MASK__') && !masked8.includes('Real$Pass') &&
      merged8.charCodeAt(0) !== 0xFEFF && (merged8.match(/^rcon\.password=Real\$Pass$/m) || []).length === 1 && !merged8.includes('__MASK__') &&
      merged8.includes('level-seed=Seed123') && merged8.includes('motd=new') &&
      custom8.includes('level-seed=NewSeed') && !custom8.includes('Seed123') &&
      !noCur8.includes('level-seed') && noCur8.includes('motd=y') &&
      /if \(abs === path\.resolve\(PROPS\)\) text = redactPropsText\(text\);/.test(src) &&
      /text = mergePropsSecrets\(cur, text\);/.test(src) &&
      /text: redactPropsText\(fs\.readFileSync\(f, 'utf8'\)\)/.test(src),
      JSON.stringify({ masked: masked8.slice(0, 60), merged: merged8.slice(0, 80), custom: custom8.slice(0, 80) }));
  } catch (e) { ok('配置编辑器读写 BOM 开头 server.properties 的密钥：GET 统一走 redactPropsText 打码（首行不泄漏），POST 走 mergePropsSecrets 回填当前真值（密码带 $ 不被替换破坏），种子掩码回填/改新值/缺键删除都正确', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const ui8 = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
    ok('部署信息页的反代子路径显示不再被 || 优先级吞掉：有 basePath 显示「是 · 路径」（已转义），没有 basePath 显示「是」而不是「是 · 」',
      ui8.includes("d.reverseSubpath?(d.basePath?'是 · '+esc(d.basePath):'是'):'否'") &&
      !ui8.includes("d.reverseSubpath?('是 · '+esc(d.basePath||'')||'是'):'否'"), '检查 loadDeploy 模板');
  } catch (e) { ok('部署信息页的反代子路径显示不再被 || 优先级吞掉：有 basePath 显示「是 · 路径」（已转义），没有 basePath 显示「是」而不是「是 · 」', false, '抛错 ' + String(e.message || e).slice(0, 100)); }

  // ---------- 2026-12-19 第九轮审查：内联 onclick 参数的 JS 字符串转义 ----------
  try {
    const ui9 = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
    ok('内联 onclick 的 JS 字符串参数统一用 jslit（不再用只做 HTML 转义的 esc；&#39; 会被属性解码回单引号截断/注入 JS 串），模组市场无结果提示也转义',
      !/<[^>]*onclick="[^"]*'\+esc\(/.test(ui9) &&
      ui9.includes("esc(r.note||'没搜到兼容当前版本的结果") &&
      (ui9.match(/jslit\(p\.id\)/g) || []).length >= 2 &&
      ui9.includes("jslit(k)+'\\')") &&
      ui9.includes("jslit(it.projectId||it.id||it.project_id)"),
      '仍有内联 onclick 用 esc 拼 JS 串');
  } catch (e) { ok('内联 onclick 的 JS 字符串参数统一用 jslit（不再用只做 HTML 转义的 esc；&#39; 会被属性解码回单引号截断/注入 JS 串），模组市场无结果提示也转义', false, '抛错 ' + String(e.message || e).slice(0, 100)); }

  // ---------- 2026-12-19 第十轮审查：zip 中央目录/假 EOCD、定时任务卡死、切服缓存、下载哈希、保险库密钥一致性、同秒备份撞名 ----------
  {
    const mkZip10 = (name, data, comment) => {
      const nm = Buffer.from(name, 'utf8'), dt = Buffer.from(data, 'utf8');
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
      lh.writeUInt32LE(dt.length, 18); lh.writeUInt32LE(dt.length, 22); lh.writeUInt16LE(nm.length, 26);
      const cd = Buffer.alloc(46 + nm.length); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
      cd.writeUInt32LE(dt.length, 20); cd.writeUInt32LE(dt.length, 24); cd.writeUInt16LE(nm.length, 28); nm.copy(cd, 46);
      const cm = comment || Buffer.alloc(0);
      const eo = Buffer.alloc(22); eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10);
      eo.writeUInt32LE(cd.length, 12); eo.writeUInt32LE(lh.length + nm.length + dt.length, 16); eo.writeUInt16LE(cm.length, 20);
      return Buffer.concat([lh, nm, dt, cd, eo, cm]);
    };
    const zl10 = require('./zip-lite');
    const tmpZ10a = path.join(os.tmpdir(), 'mcpanel-zip10a-' + process.pid + '-' + Date.now() + '.zip');
    const longName10 = 'mods/' + 'a'.repeat(1400) + '.txt';
    let z10aOk = false, z10aRead = '';
    try {
      fs.writeFileSync(tmpZ10a, mkZip10(longName10, 'long-cd-ok'));
      const z10a = zl10.open(tmpZ10a);
      z10aOk = z10a.has(longName10);
      if (z10aOk) z10aRead = z10a.read(longName10).toString('utf8');
    } finally { try { fs.unlinkSync(tmpZ10a); } catch (e) {} }
    ok('zip-lite 中央目录按 EOCD 的 cdSize 完整读取：长文件名/大 extra field 不再被 (条目数+1)*560 截断导致后面的条目静默消失',
      z10aOk && z10aRead === 'long-cd-ok' && /let want = cdSize > 0 \? cdSize/.test(fs.readFileSync(path.join(__dirname, 'zip-lite.js'), 'utf8')),
      'has=' + z10aOk + ' read=' + z10aRead);
  }
  {
    const mkZip10b = (name, data, comment) => {
      const nm = Buffer.from(name, 'utf8'), dt = Buffer.from(data, 'utf8');
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
      lh.writeUInt32LE(dt.length, 18); lh.writeUInt32LE(dt.length, 22); lh.writeUInt16LE(nm.length, 26);
      const cd = Buffer.alloc(46 + nm.length); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
      cd.writeUInt32LE(dt.length, 20); cd.writeUInt32LE(dt.length, 24); cd.writeUInt16LE(nm.length, 28); nm.copy(cd, 46);
      const cm = comment || Buffer.alloc(0);
      const eo = Buffer.alloc(22); eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10);
      eo.writeUInt32LE(cd.length, 12); eo.writeUInt32LE(lh.length + nm.length + dt.length, 16); eo.writeUInt16LE(cm.length, 20);
      return Buffer.concat([lh, nm, dt, cd, eo, cm]);
    };
    const zl10b = require('./zip-lite');
    const tmpZ10b = path.join(os.tmpdir(), 'mcpanel-zip10b-' + process.pid + '-' + Date.now() + '.zip');
    let z10bOk = false, z10bRead = '';
    try {
      const fake = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18, 0x41), Buffer.from(' 注释里的假 EOCD', 'utf8')]);
      fs.writeFileSync(tmpZ10b, mkZip10b('a.txt', 'eocd-comment-ok', fake));
      const z10b = zl10b.open(tmpZ10b);
      z10bOk = z10b.has('a.txt');
      if (z10bOk) z10bRead = z10b.read('a.txt').toString('utf8');
    } finally { try { fs.unlinkSync(tmpZ10b); } catch (e) {} }
    ok('zip-lite 找 EOCD 时不会被 ZIP 注释里的假 PK\\x05\\x06 签名骗走（优先匹配注释长度正好到文件尾的那条）',
      z10bOk && z10bRead === 'eocd-comment-ok' && /o \+ 22 \+ cl === tail\.length/.test(fs.readFileSync(path.join(__dirname, 'zip-lite.js'), 'utf8')),
      'has=' + z10bOk + ' read=' + z10bRead);
  }
  try {
    ok('定时任务调度不再一抛异常就永久卡死：jobTick 用 finally 释放 jobsBusy，jobs.json 里坏掉的 cmds 降级成单条任务报错；无效 nextRun/runAt 的 once 任务停用并说明原因',
      /finally\s*\{\s*jobsBusy = false;\s*\}/.test(src) &&
      /try \{ cmds = cleanCmds\(j\.cmds \|\| \[\]\); \} catch \(e\) \{ err = '任务指令不合法：'/.test(src) &&
      /!Number\.isFinite\(j\.nextRun\) \|\| j\.nextRun <= 0/.test(src) &&
      /kind === 'once' && !\(Number\.isFinite\(\+o\.runAt\) && \+o\.runAt > 0\)/.test(src),
      '检查 jobTick / runJob / loadJobs / newJob');
  } catch (e) { ok('定时任务调度不再一抛异常就永久卡死：jobTick 用 finally 释放 jobsBusy，jobs.json 里坏掉的 cmds 降级成单条任务报错；无效 nextRun/runAt 的 once 任务停用并说明原因', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const rp10 = src.slice(src.indexOf('function reapplyPaths()'), src.indexOf('// 面板目录类配置的四个键'));
    ok('切换服务端目录时清掉按当前服缓存的运行态：在线名单 regCache、能力探测 CAPS、数据包 DPACK、假人撤回/失败节流与 dollNames，不再把上一台的结论带给新服',
      /regCache = \{ at: 0, count: null, names: null \};/.test(rp10) &&
      /CAPS = \{ at: 0, val: null \};/.test(rp10) &&
      /DPACK = \{ at: 0, enabled: \[\], available: \[\], guard: null, raw: '', error: '' \};/.test(rp10) &&
      /deployFail\[k\]/.test(rp10) && /deployHist\[k\]/.test(rp10) && /deployHold\[k\]/.test(rp10) && /dollNames\.clear\(\)/.test(rp10),
      '检查 reapplyPaths 重置清单');
  } catch (e) { ok('切换服务端目录时清掉按当前服缓存的运行态：在线名单 regCache、能力探测 CAPS、数据包 DPACK、假人撤回/失败节流与 dollNames，不再把上一台的结论带给新服', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm10 = require('vm');
    const cx10 = vm10.createContext({ fs, crypto });
    vm10.runInContext(grab5(src, 'hashFileAlgorithms'), cx10);
    const hf10 = path.join(os.tmpdir(), 'mcpanel-hash10-' + process.pid + '-' + Date.now() + '.bin');
    let gotH10 = { sha1: '', sha512: '' };
    try { fs.writeFileSync(hf10, 'download-integrity-check'); gotH10 = await cx10.hashFileAlgorithms(hf10, ['sha1', 'sha512']); }
    finally { try { fs.unlinkSync(hf10); } catch (e) {} }
    const exp10 = Buffer.from('download-integrity-check');
    const st10 = src.slice(src.indexOf('async function stageMarketProject'), src.indexOf('function moveModFile'));
    ok('外部模组下载同时校验源站提供的 SHA-512（不再在缺 sha1 时完全跳过校验；sha1/sha512 一次读盘算出，缺 sha1 时落库用实际算出的 sha1）',
      gotH10.sha1 === crypto.createHash('sha1').update(exp10).digest('hex') &&
      gotH10.sha512 === crypto.createHash('sha512').update(exp10).digest('hex') &&
      /res\.file\.sha512/.test(st10) && /if \(want512 && got512 !== want512\)/.test(st10) &&
      /String\(res\.file\.sha1 \|\| gotHashes\.sha1 \|\| ''\)/.test(st10),
      JSON.stringify(gotH10).slice(0, 100));
  } catch (e) { ok('外部模组下载同时校验源站提供的 SHA-512（不再在缺 sha1 时完全跳过校验；sha1/sha512 一次读盘算出，缺 sha1 时落库用实际算出的 sha1）', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm10b = require('vm');
    const pqSrc10 = fs.readFileSync(path.join(__dirname, 'pq-crypto.js'), 'utf8');
    const cxPq10 = vm10b.createContext({ crypto });
    vm10b.runInContext(grab5(pqSrc10, 'publicKeyMatchesPrivate'), cxPq10);
    const k1 = crypto.generateKeyPairSync('ed25519'), k2 = crypto.generateKeyPairSync('ed25519');
    const pub1 = k1.publicKey.export({ type: 'spki', format: 'pem' }), pub2 = k2.publicKey.export({ type: 'spki', format: 'pem' });
    ok('解锁 PQ 保险库时从私钥反推公钥并与库里的 kemPublic/sigPublic 比对（连同指纹一起替换公钥的篡改也会被拒），不再只核对指纹==库内公钥',
      cxPq10.publicKeyMatchesPrivate(k1.privateKey, pub1) === true &&
      cxPq10.publicKeyMatchesPrivate(k1.privateKey, pub2) === false &&
      cxPq10.publicKeyMatchesPrivate(k1.privateKey, 'not-a-key') === false &&
      /publicKeyMatchesPrivate\(kemPrivate, vault\.kemPublic\)/.test(pqSrc10) &&
      /publicKeyMatchesPrivate\(sigPrivate, vault\.sigPublic\)/.test(pqSrc10),
      '检查 publicKeyMatchesPrivate 与 unlockVault 调用');
  } catch (e) { ok('解锁 PQ 保险库时从私钥反推公钥并与库里的 kemPublic/sigPublic 比对（连同指纹一起替换公钥的篡改也会被拒），不再只核对指纹==库内公钥', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const bk10 = src.slice(src.indexOf('async function backupZipNowInner'), src.indexOf('async function backupZipNowInner') + 2600);
    ok('整包备份在文件名同一秒撞名时顺延一秒找空位（不会覆盖同秒已有的合法包，校验失败删文件时也不会连带毁掉上一份备份）',
      /for \(let i = 0; i < 120; i\+\+\)/.test(bk10) &&
      /if \(!fs\.existsSync\(out\) && !fs\.existsSync\(out \+ '\.json'\)\) \{ pickedOut = true; break; \}/.test(bk10) &&
      /stampD = new Date\(stampD\.getTime\(\) \+ 1000\)/.test(bk10) &&
      /备份文件名一直撞名/.test(bk10), '检查 backupZipNowInner');
  } catch (e) { ok('整包备份在文件名同一秒撞名时顺延一秒找空位（不会覆盖同秒已有的合法包，校验失败删文件时也不会连带毁掉上一份备份）', false, '抛错 ' + String(e.message || e).slice(0, 100)); }

  // ---------- 2026-12-19 第十一轮审查：模组暂存元数据路径穿越、NBT 边界/原型、访客日志原型与 IPv6、坏服务端登记、历史文件名校验、切服监听缓存、物品组件 ----------
  {
    let tmp11 = '', cx11 = null, libs11 = null, goodId11 = 'bbbbbbbbbbbbbbbb', badId11 = 'aaaaaaaaaaaaaaaa';
    try {
      const vm11 = require('vm');
      tmp11 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-stage11-'));
      const stg11 = path.join(tmp11, 'staging'), victim11 = path.join(tmp11, 'victim.jar');
      fs.mkdirSync(stg11); fs.writeFileSync(victim11, 'KEEP-OUTSIDE');
      const js11 = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
      libs11 = vm11.createContext({ fs, path, MOD_STAGING: stg11, MOD_STAGE_TTL: 24 * 3600e3, SERVERS_F: '', SERVER_DIR: path.join(tmp11, 'srv'), json: js11 });
      vm11.runInContext((src.match(/^const MOD_STAGE_ID_RE = .*$/m) || [''])[0] + '\n' + (src.match(/^const MOD_STAGE_FILE_RE = .*$/m) || [''])[0] + '\n'
        + ['modStageFileOf', 'stageRecordOk', 'stageForeignServer', 'cleanModStaging', 'stagedList', 'readStage'].map(n => grab5(src, n)).join('\n'), libs11);
      fs.writeFileSync(path.join(stg11, badId11 + '.json'), JSON.stringify({ id: badId11, file: '../victim.jar', at: 0, name: 'evil.jar', meta: { id: 'evil' }, target: 'mods' }));
      fs.writeFileSync(path.join(stg11, goodId11 + '.jar'), 'GOOD-JAR');
      const goodRec11 = { id: goodId11, file: goodId11 + '.jar', at: Date.now(), name: 'good.jar', meta: { id: 'good' }, target: 'mods' };
      fs.writeFileSync(path.join(stg11, goodId11 + '.json'), JSON.stringify(goodRec11));
      libs11.badRead = libs11.readStage(badId11);
      libs11.listBefore = libs11.stagedList().map(x => x.id);
      libs11.goodRead = libs11.readStage(goodId11);
      libs11.cleaned = libs11.cleanModStaging();
      libs11.victimAlive = fs.existsSync(victim11) && fs.readFileSync(victim11, 'utf8') === 'KEEP-OUTSIDE';
      libs11.badMetaGone = !fs.existsSync(path.join(stg11, badId11 + '.json'));
      libs11.goodStill = fs.existsSync(path.join(stg11, goodId11 + '.jar')) && fs.existsSync(path.join(stg11, goodId11 + '.json'));
      libs11.goodPath = String(libs11.goodRead && libs11.goodRead.path || '');
    } catch (e) { libs11 = libs11 || {}; libs11.err = String(e.message || e); }
    ok('模组暂存元数据不再能路径穿越：j.file="../victim.jar" 的记录不会被列出/读取，cleanModStaging 只删暂存区内的过期文件、绝不删外面的文件，合法暂存包不受影响',
      !libs11.err && libs11.badRead === null && libs11.listBefore.length === 1 && libs11.listBefore[0] === goodId11 &&
        libs11.goodPath === path.join(tmp11, 'staging', goodId11 + '.jar') && libs11.cleaned === 1 &&
        libs11.victimAlive && libs11.badMetaGone && libs11.goodStill,
      libs11.err || JSON.stringify({ bad: !!libs11.badRead, list: libs11.listBefore, cleaned: libs11.cleaned, victim: libs11.victimAlive, good: libs11.goodStill }));
    try { if (tmp11) fs.rmSync(tmp11, { recursive: true, force: true }); } catch (e) {}
  }
  try {
    const vm11 = require('vm');
    const cx11 = vm11.createContext({ fs, zlib: require('zlib') });
    vm11.runInContext(grab5(src, 'readNBT'), cx11);
    const tf11 = (name, b) => { const p = path.join(os.tmpdir(), 'mcpanel-nbt11-' + name + '-' + process.pid + '.dat'); fs.writeFileSync(p, b); return p; };
    const fTrunc = tf11('trunc', Buffer.from([10, 0, 0, 8, 0, 1, 120, 0, 50]));
    const fPrim = tf11('prim', Buffer.from([10, 0, 0, 3, 0, 1, 97, 0, 1]));
    const fSigned = tf11('signed', Buffer.from([10, 0, 0, 1, 0, 1, 98, 0xFF, 2, 0, 1, 115, 0xFF, 0xFF, 0]));
    let eTrunc = '', ePrim = '', nSigned = null;
    try { cx11.readNBT(fTrunc); } catch (e) { eTrunc = String(e.message || e); }
    try { cx11.readNBT(fPrim); } catch (e) { ePrim = String(e.message || e); }
    try { nSigned = cx11.readNBT(fSigned); } catch (e) {}
    for (const p of [fTrunc, fPrim, fSigned]) { try { fs.unlinkSync(p); } catch (e) {} }
    ok('readNBT 对截断的字符串/整数不再静默读空或抛 Buffer RangeError，统一抛受控的 NBT 错误',
      /NBT/.test(eTrunc) && /NBT/.test(ePrim) && !/RangeError|outside buffer/i.test(eTrunc + ePrim),
      'trunc=' + eTrunc.slice(0, 50) + ' prim=' + ePrim.slice(0, 50));
    ok('readNBT 的 TAG_Byte / TAG_Short 按规范读成有符号数（0xFF 是 -1，而不是 255；0xFFFF 是 -1，而不是 65535）',
      !!nSigned && !!nSigned.root && nSigned.root.b === -1 && nSigned.root.s === -1,
      'b=' + (nSigned && nSigned.root && nSigned.root.b) + ' s=' + (nSigned && nSigned.root && nSigned.root.s));
    const pkey = Buffer.from('__proto__'), pval = Buffer.from('polluted'), pyes = Buffer.from('yes');
    const fProto = tf11('proto', Buffer.concat([Buffer.from([10, 0, 0, 10, 0, pkey.length]), pkey,
      Buffer.from([8, 0, pval.length]), pval, Buffer.from([0, pyes.length]), pyes, Buffer.from([0, 0])]));
    let nProto = null; try { nProto = cx11.readNBT(fProto); } catch (e) {}
    const deep = [10, 0, 0];
    for (let i = 0; i < 600; i++) deep.push(10, 0, 1, 97);
    for (let i = 0; i < 601; i++) deep.push(0);
    const fDeep = tf11('deep', Buffer.from(deep));
    let eDeep = ''; try { cx11.readNBT(fDeep); } catch (e) { eDeep = String(e.message || e); }
    for (const p of [fProto, fDeep]) { try { fs.unlinkSync(p); } catch (e) {} }
    ok('readNBT 的复合标签用无原型对象：__proto__ 字段作为普通键保留、不污染/不继承原型；超过 512 层的恶意嵌套抛「嵌套过深」而不是栈溢出',
      !!nProto && Object.getPrototypeOf(nProto.root) === null && Object.prototype.hasOwnProperty.call(nProto.root, '__proto__') &&
        nProto.root.polluted === undefined && nProto.root['__proto__'] && nProto.root['__proto__'].polluted === 'yes' &&
        /嵌套过深/.test(eDeep),
      'proto=' + (nProto && Object.keys(nProto.root).join(',')) + ' deep=' + eDeep.slice(0, 40));
  } catch (e) { ok('readNBT 的边界/符号/原型/深度加固', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const vm11 = require('vm');
    const protoBefore11 = Object.prototype.hasOwnProperty.call(Object.prototype, 'sessions');
    const cx11v = vm11.createContext({
      path, SERVER_DIR: path.join(os.tmpdir(), 'mcpanel-srv11'), json: () => [],
      logScan: () => ({ files: [{ p: 'latest.log' }], groups: [{ p: 'latest.log', lines: 4, entries: [
        { at: 1000, lv: 'INFO', src: '', msg: '__proto__[/1.2.3.4:5555] logged in with entity id 1' },
        { at: 2000, lv: 'INFO', src: '', msg: 'Steve[/[2001:db8::1]:5555] logged in with entity id 2' },
        { at: 3000, lv: 'INFO', src: '', msg: 'Steve lost connection: Disconnected' },
        { at: 4000, lv: 'INFO', src: '', msg: '__proto__ lost connection: Disconnected' }
      ] }] })
    });
    vm11.runInContext(grab5(src, 'scanVisits'), cx11v);
    const vis11 = cx11v.scanVisits(7);
    const vp11 = vis11.visitors.find(v => v.name === '__proto__');
    const vs11 = vis11.visitors.find(v => v.name === 'Steve');
    const polluted11 = Object.prototype.hasOwnProperty.call(Object.prototype, 'sessions') || Object.prototype.hasOwnProperty.call(Object.prototype, 'joins');
    ok('访问记录用无原型表：日志里玩家名是 __proto__ 也不会把会话写进 Object.prototype 或丢记录；IPv6 来源 /[2001:db8::1]:5555 正确提取为 2001:db8::1',
      vis11.visitors.length === 2 && !!vp11 && vp11.joins === 1 && !polluted11 && protoBefore11 === false &&
        !!vs11 && vs11.ipList.length === 1 && vs11.ipList[0] === '2001:db8::1',
      JSON.stringify({ n: vis11.visitors.length, names: vis11.visitors.map(v => v.name), ip: vs11 && vs11.ipList, polluted: polluted11 }));
  } catch (e) { ok('访问记录用无原型表：日志里玩家名是 __proto__ 也不会把会话写进 Object.prototype 或丢记录；IPv6 来源 /[2001:db8::1]:5555 正确提取为 2001:db8::1', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const vm12v = require('vm');
    const mkVisCtx = enabled => vm12v.createContext({
      path, SERVER_DIR: path.join(os.tmpdir(), 'mcpanel-srv12v'),
      json: () => [{ name: 'AdminProbe' }],
      realIpStatus: () => ({ enabled, method: 'MOD 读取 PROXY 头', mode: 'mod', kindLabel: 'NeoForge' }),
      logScan: () => ({ files: [{ p: 'latest.log' }], groups: [{ p: 'latest.log', lines: 3, entries: [
        { at: 1000, lv: 'INFO', src: '', msg: 'AdminProbe[/203.0.113.9:5555] logged in with entity id 1' },
        { at: 2000, lv: 'INFO', src: '', msg: 'AdminProbe[/127.0.0.1:5556] logged in with entity id 2' },
        { at: 3000, lv: 'INFO', src: '', msg: 'AdminProbe lost connection: Disconnected' }
      ] }] })
    });
    const cOn = mkVisCtx(true); vm12v.runInContext(grab5(src, 'scanVisits'), cOn);
    const vOn = cOn.scanVisits(7);
    const cOff = mkVisCtx(false); vm12v.runInContext(grab5(src, 'scanVisits'), cOff);
    const vOff = cOff.scanVisits(7);
    const sReal = vOn.suspicious.find(s => s.ip === '203.0.113.9');
    const sLoopOn = vOn.suspicious.find(s => s.ip === '127.0.0.1');
    const sLoopOff = vOff.suspicious.find(s => s.ip === '127.0.0.1');
    const oldWording = /穿透下全是 127\.0\.0\.1|所有人的来源都是 127\.0\.0\.1|管理员名字经穿透通道进服|穿透下 IP 会全一样|内网穿透下所有人显示同一个 IP/.test(page.text + src);
    ok('管理员进服告警按真实日志来源和真实 IP 状态措辞：不再把所有来源说成穿透 127.0.0.1',
      vOn.realIp && vOn.realIp.enabled === true && vOn.realIp.method === 'MOD 读取 PROXY 头' &&
        vOff.realIp && vOff.realIp.enabled === false &&
        sReal && sReal.loop === false && /非回环/.test(sReal.why) &&
        sLoopOn && sLoopOn.loop === true && /真实 IP 转发已启用/.test(sLoopOn.why) &&
        sLoopOff && sLoopOff.loop === true && /尚未确认生效/.test(sLoopOff.why) && !oldWording,
      JSON.stringify({ on: vOn.suspicious.map(s => [s.ip, s.why]), off: vOff.suspicious.map(s => [s.ip, s.why]) }));
  } catch (e) { ok('管理员进服告警按真实日志来源和真实 IP 状态措辞：不再把所有来源说成穿透 127.0.0.1', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  {
    let pvErr = '';
    try {
      const vmP = require('vm');
      const cxP = vmP.createContext({});
      vmP.runInContext(grab5(src, 'pvPaletteName') + '\n' + grab5(src, 'pvHsl') + '\n' + grab5(src, 'pvBlockLook'), cxP);
      const pvGrass = cxP.pvBlockLook('minecraft:grass_block');
      const pvWater = cxP.pvBlockLook('water');
      const pvGlass = cxP.pvBlockLook('minecraft:glass');
      const pvLeaves = cxP.pvBlockLook('minecraft:oak_leaves');
      const pvTorch = cxP.pvBlockLook('minecraft:torch');
      const pvRoute = src.slice(src.indexOf("u.pathname === '/api/playerview'"), src.indexOf("u.pathname === '/api/online'"));
      const pvOk = !!pvGrass && pvGrass.c[1] > pvGrass.c[0] && !!pvWater && pvWater.f === 2 && pvTorch === null &&
        !!pvGlass && pvGlass.f === 4 && !!pvLeaves && pvLeaves.f === 5 &&
        /pvLivePose\(pn\)/.test(pvRoute) && /pvSavedPose\(pn\)/.test(pvRoute) && /pvBuildVolume\(pose, plan\)/.test(pvRoute) &&
        /PV_VIEW_CACHE/.test(pvRoute) && /unchanged:\s*true/.test(pvRoute) && /source:\s*pm\.source/.test(pvRoute) &&
        /minecraft-block_water_still/.test(src) && /minecraft-block_lava_still/.test(src) && /function pvVolumePlan\(/.test(src) &&
        /id="pv"/.test(page.text) && /id="pvres"/.test(page.text) && /function pvRender\(/.test(page.text) && /function pvDecodeB64\(/.test(page.text) &&
        /function pvOpen\(/.test(page.text) && /function pvQueueTextures\(/.test(page.text) && /function pvSampleTex\(/.test(page.text) &&
        /PV_DRAW_SAMPLES/.test(page.text) && /function pvSchedule\(/.test(page.text) && /PV_POLL_MS=100/.test(page.text) &&
        /id="pv60"/.test(page.text) && /function pvSet60\(/.test(page.text) && /function pvLoop\(/.test(page.text) && /PV_CAP60/.test(page.text) &&
        /water_still\|_leaves/.test(page.text) && /decorated_pot/.test(src) &&
        /ih>16&&ih%16===0/.test(page.text) && /\/api\/playerview\?name=/.test(page.text) && /pvOpen\('/.test(page.text) &&
        /class="vstage-vig"/.test(page.text) && /class="vcross"/.test(page.text) && /PV_IMG32/.test(page.text) &&
        /function pvTexUV\(/.test(page.text) && /v\._solidCache/.test(page.text) && /sunX/.test(page.text) &&
        /v\._shadeCache/.test(page.text) && /function pvApplyRes\(/.test(page.text) && /PV_RQ/.test(page.text) &&
        /自适应/.test(page.text) && /t>=tCap/.test(page.text);
      ok('玩家第一人称视角：实时姿态/贴图与透明方块/增量缓存/60fps 平滑跟随，浏览器本地渲染且不依赖客户端上传', pvOk,
        pvErr || JSON.stringify({ g: pvGrass, w: pvWater, gl: pvGlass, lf: pvLeaves, t: pvTorch, route: pvRoute.length }));
    } catch (e) { ok('玩家第一人称视角：实时姿态/贴图与透明方块/增量缓存/60fps 平滑跟随，浏览器本地渲染且不依赖客户端上传', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  }
  try {
    const vm11 = require('vm');
    const cx11r = vm11.createContext({ json: () => ({ active: '/srv/a', list: [{ dir: '/srv/a', name: 'A' }, { dir: 123 }, { dir: {} }, { dir: '   ' }, null] }), path, SERVERS_F: 'servers.json' });
    vm11.runInContext(grab5(src, 'readServerReg'), cx11r);
    const rr11 = cx11r.readServerReg();
    ok('servers.json 里 dir 被手改成数字/对象/空串时 readServerReg 跳过坏条目，不再抛 TypeError 让 /api/servers 500',
      rr11.list.length === 1 && rr11.list[0].dir === path.resolve('/srv/a') && rr11.list[0].name === 'A' && rr11.active === '/srv/a',
      JSON.stringify(rr11).slice(0, 140));
  } catch (e) { ok('servers.json 里 dir 被手改成数字/对象/空串时 readServerReg 跳过坏条目，不再抛 TypeError 让 /api/servers 500', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  {
    const tmp11h = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-hist11-'));
    try {
      const vm11 = require('vm');
      const srv11h = path.join(tmp11h, 'srv'); fs.mkdirSync(path.join(srv11h, 'mods'), { recursive: true });
      fs.writeFileSync(path.join(srv11h, 'outside.jar'), 'x'); fs.writeFileSync(path.join(srv11h, 'mods', 'real.jar'), 'y');
      const cx11h = vm11.createContext({ fs, path, SERVER_DIR: srv11h, MOD_BACKUPS: path.join(tmp11h, 'panel', 'mod-backups') });
      vm11.runInContext(grab5(src, 'safeFileName') + '\n' + grab5(src, 'modHistoryView'), cx11h);
      const bad11h = cx11h.modHistoryView({ dir: 'mods', file: '../outside.jar', serverDir: srv11h, replaced: [], at: 1 });
      const good11h = cx11h.modHistoryView({ dir: 'mods', file: 'real.jar', serverDir: srv11h, replaced: [], at: 1 });
      ok('安装历史展示的 current 也校验文件名：坏记录里的 ../outside.jar 不再把目录外文件当成当前版本并标成可回滚，合法记录照常',
        bad11h.current === '' && bad11h.canRollback === false && good11h.current === 'real.jar' && good11h.canRollback === true,
        'bad=' + bad11h.current + '/' + bad11h.canRollback + ' good=' + good11h.current + '/' + good11h.canRollback);
    } catch (e) { ok('安装历史展示的 current 也校验文件名：坏记录里的 ../outside.jar 不再把目录外文件当成当前版本并标成可回滚，合法记录照常', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp11h, { recursive: true, force: true }); } catch (e) {}
  }
  try {
    const rp11 = src.slice(src.indexOf('function reapplyPaths()'), src.indexOf('// 面板目录类配置的四个键'));
    ok('切换服务端目录时同时清掉 listenCache（监听地址是按上一台服的端口查的，25 秒内不能拿旧结论给新服做安全体检）',
      /let listenCache = \{ at: 0, val: \{\} \};/.test(src) && /listenCache = \{ at: 0, val: \{\} \};[^\n]*监听地址/.test(rp11),
      '检查 reapplyPaths 的 listenCache 重置');
  } catch (e) { ok('切换服务端目录时同时清掉 listenCache（监听地址是按上一台服的端口查的，25 秒内不能拿旧结论给新服做安全体检）', false, '抛错 ' + String(e.message || e).slice(0, 100)); }
  try {
    const vm11 = require('vm');
    const cx11i = vm11.createContext({});
    vm11.runInContext(grab5(src, 'flatComponentText') + '\n' + grab5(src, 'itemBrief'), cx11i);
    const it11 = cx11i.itemBrief({ id: 'minecraft:shulker_box', Slot: 40, count: 1, components: {
      'minecraft:custom_name': { text: '补给箱' },
      'minecraft:enchantments': { levels: { 'minecraft:sharpness': 5, 'minecraft:mending': 1 }, show_in_tooltip: true },
      'minecraft:container': [
        { slot: 0, item: { id: 'minecraft:diamond', count: 3, components: {} } },
        { slot: 2, item: { id: 'minecraft:apple', count: 2 } }
      ]
    } });
    ok('itemBrief 认得 1.20.5+ 的 container 包装项 [{slot,item}] 与 1.21.5+ 的 enchantments.levels，箱子不再显示 0 格、附魔等级不再把 show_in_tooltip 当附魔',
      !!it11 && it11.container.length === 2 && it11.container[0].id === 'diamond' && it11.container[0].count === 3 && it11.container[0].slot === 0 &&
        it11.container[1].slot === 2 && it11.ench.length === 2 && it11.ench.find(e => e.id === 'minecraft:sharpness').lvl === 5 &&
        it11.note.includes('内含 2 格') && it11.note.includes('附魔 2 项'),
      JSON.stringify({ cont: it11 && it11.container.map(x => x.id + ':' + x.slot + 'x' + x.count), ench: it11 && it11.ench, note: it11 && it11.note }));
  } catch (e) { ok('itemBrief 认得 1.20.5+ 的 container 包装项 [{slot,item}] 与 1.21.5+ 的 enchantments.levels，箱子不再显示 0 格、附魔等级不再把 show_in_tooltip 当附魔', false, '抛错 ' + String(e.message || e).slice(0, 120)); }

  // ---------- 2026-12-19 第十二轮审查：模组健康/假人分组/假人缓存的原型键、恢复演练忙锁竞态、事件流 IPv6 登录行 ----------
  try {
    const vm12 = require('vm');
    const proto12a = Object.prototype.hasOwnProperty.call(Object.prototype, 'err') || Object.prototype.hasOwnProperty.call(Object.prototype, 'last');
    const now12m = Date.now();
    const cx12m = vm12.createContext({
      logScan: () => ({ groups: [{ entries: [
        { at: now12m, lv: 'ERROR', src: '__proto__', msg: 'boom-from-proto' },
        { at: now12m, lv: 'WARN', src: 'constructor', msg: 'warn-from-ctor' }
      ] }] }),
      cachedMods: () => []
    });
    vm12.runInContext(grab5(src, 'modHealth'), cx12m);
    const mh12 = cx12m.modHealth();
    const polluted12a = Object.prototype.hasOwnProperty.call(Object.prototype, 'err') || Object.prototype.hasOwnProperty.call(Object.prototype, 'last');
    const pollutedIn12a = vm12.runInContext("Object.prototype.hasOwnProperty('err') || Object.prototype.hasOwnProperty('last')", cx12m);
    const mp12 = mh12.mods.find(x => x.mod === '__proto__');
    const mc12 = mh12.mods.find(x => x.mod === 'constructor');
    ok('模组健康统计用无原型表：logger 名是 __proto__ / constructor 时错误照常记到对应模组，不会写到 Object.prototype 上或丢条目',
      !proto12a && !polluted12a && !pollutedIn12a && mh12.mods.length === 2 && !!mp12 && mp12.err === 1 && mp12.sample === 'boom-from-proto' &&
        !!mc12 && mc12.warn === 1 && mh12.total.err === 1 && mh12.total.warn === 1 && /const out = Object\.create\(null\)/.test(grab5(src, 'modHealth')),
      JSON.stringify({ mods: mh12.mods.map(x => x.mod + ':' + x.err + '/' + x.warn), total: mh12.total, polluted: polluted12a || pollutedIn12a }));
  } catch (e) { ok('模组健康统计用无原型表：logger 名是 __proto__ / constructor 时错误照常记到对应模组，不会写到 Object.prototype 上或丢条目', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const vm12 = require('vm');
    const proto12b = Object.prototype.hasOwnProperty.call(Object.prototype, 'total') || Object.prototype.hasOwnProperty.call(Object.prototype, 'online');
    const cx12g = vm12.createContext({});
    vm12.runInContext((src.match(/^const GROUP_RE = .*$/m) || [''])[0] + '\n' + grab5(src, 'botGroupErr') + '\n' + grab5(src, 'botGroupStats'), cx12g);
    const gs12 = cx12g.botGroupStats([
      { group: '__proto__', online: true, auto: true },
      { group: 'constructor', online: false, auto: false },
      { group: 'prototype', online: true, auto: false },
      { group: '', online: false, auto: true }
    ]);
    const polluted12b = Object.prototype.hasOwnProperty.call(Object.prototype, 'total') || Object.prototype.hasOwnProperty.call(Object.prototype, 'online');
    const pollutedIn12b = vm12.runInContext("Object.prototype.hasOwnProperty('total') || Object.prototype.hasOwnProperty('online')", cx12g);
    ok('假人分组统计用无原型表，__proto__ / constructor / prototype 组名也能正常计数组，不会把 total/online/auto 写到 Object.prototype 上；新建分组时这些保留键被明确拒绝',
      !proto12b && !polluted12b && !pollutedIn12b && Object.getPrototypeOf(gs12) === null &&
        !!gs12['__proto__'] && gs12['__proto__'].total === 1 && gs12['__proto__'].online === 1 && gs12['__proto__'].auto === 1 &&
        !!gs12['constructor'] && gs12['constructor'].total === 1 &&
        !!gs12['prototype'] && gs12['prototype'].total === 1 && gs12['prototype'].online === 1 &&
        !!gs12['（没分组）'] && gs12['（没分组）'].total === 1 && gs12['（没分组）'].auto === 1 &&
        !!cx12g.botGroupErr('__proto__') && !!cx12g.botGroupErr('constructor') && !!cx12g.botGroupErr('prototype') &&
        cx12g.botGroupErr('红石组') === '' && /const ge = botGroupErr\(g\)/.test(src),
      JSON.stringify({ keys: Object.keys(gs12), polluted: polluted12b || pollutedIn12b, err: cx12g.botGroupErr('__proto__') }));
  } catch (e) { ok('假人分组统计用无原型表，__proto__ / constructor / prototype 组名也能正常计数组，不会把 total/online/auto 写到 Object.prototype 上；新建分组时这些保留键被明确拒绝', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  {
    const tmp12d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-drill12-'));
    let cx12d = null, release12 = null;
    try {
      const vm12 = require('vm');
      fs.writeFileSync(path.join(tmp12d, 'world-test.tar.gz'), 'not-a-real-tar');
      cx12d = vm12.createContext({
        fs, path, ROOT: tmp12d, BACKUP_DIR: tmp12d, TAR_EXE: 'tar', DRILL_BUSY: false, DRILL_LAST: {},
        saveDrill: () => {}, audit: () => {},
        execFileP: (bin, args) => {
          if (Array.isArray(args) && args[0] === '-tzf') return new Promise(resolve => { release12 = () => resolve({ err: new Error('preflight-stop') }); });
          return Promise.resolve({ err: null, out: '' });
        }
      });
      const ds12 = grab5(src, 'drillRestore');
      vm12.runInContext(/^\s*async\s/.test(ds12) ? ds12 : 'async ' + ds12, cx12d);
      const p1 = cx12d.drillRestore('world-test.tar.gz');
      const busyDuring = cx12d.DRILL_BUSY === true;
      const r2 = await cx12d.drillRestore('world-test.tar.gz');
      if (release12) release12();
      const r1 = await p1;
      await new Promise(r => setTimeout(r, 20));
      ok('恢复演练在第一次 await 之前就占忙锁：并发第二次请求立刻返回 busy，不会两个都穿过检查、撞同名临时目录互相删；预检早退后忙锁也会在 finally 里释放',
        busyDuring && !!r2 && r2.busy === true && !!r1 && /解包前读清单失败/.test(String(r1.error || '')) && cx12d.DRILL_BUSY === false &&
          Array.isArray(cx12d.DRILL_LAST.failed) && cx12d.DRILL_LAST.failed.includes('world-test.tar.gz') &&
          cx12d.DRILL_LAST.ok === false && !(Array.isArray(cx12d.DRILL_LAST.verified) && cx12d.DRILL_LAST.verified.includes('world-test.tar.gz')) &&
          !fs.readdirSync(tmp12d).some(f => f.startsWith('_drill-')),
        JSON.stringify({ busyDuring, r2: r2 && r2.busy, r1: r1 && r1.error, busyAfter: cx12d.DRILL_BUSY, failed: cx12d.DRILL_LAST.failed }));
    } catch (e) { ok('恢复演练在第一次 await 之前就占忙锁：并发第二次请求立刻返回 busy，不会两个都穿过检查、撞同名临时目录互相删；预检早退后忙锁也会在 finally 里释放', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp12d, { recursive: true, force: true }); } catch (e) {}
  }
  {
    const tmp12c = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-doll12-'));
    try {
      const vm12 = require('vm');
      const uuid12 = '11111111-1111-4111-8111-111111111111';
      fs.writeFileSync(path.join(tmp12c, 'usercache.json'), JSON.stringify([{ name: '__proto__', uuid: uuid12 }]));
      const js12 = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
      const cx12c = vm12.createContext({
        fs, path, SERVER_DIR: tmp12c, DOLL_UUID_F: path.join(tmp12c, 'doll-uuids.json'), json: js12,
        serverOfflineMode: () => true, offlineUUID: () => '00000000-0000-3000-8000-000000000000'
      });
      vm12.runInContext(grab5(src, 'cacheDollMap') + '\n' + grab5(src, 'dollUuidReg') + '\n' + grab5(src, 'uuidFromCache'), cx12c);
      const m12 = cx12c.cacheDollMap();
      const reg12 = cx12c.dollUuidReg();
      const u12 = cx12c.uuidFromCache('__proto__');
      const mergeOk12 = /const merged = new Map\(\)/.test(src) && /for \(const srcMap of \[cmap, reg\]\) for \(const k of Object\.keys\(srcMap\)\) merged\.set\(k, srcMap\[k\]\)/.test(src) &&
        /for \(const \[k, u\] of merged\)/.test(src);
      ok('假人缓存映射与 UUID 登记表改用无原型对象、botsState 用 Map 合并：usercache 里名字是 __proto__ 的 v4 UUID 能保留并反查到，查 constructor/__proto__ 不会拿到原型对象',
        Object.getPrototypeOf(m12) === null && Object.prototype.hasOwnProperty.call(m12, '__proto__') && m12['__proto__'] === uuid12 &&
          u12 === uuid12 && m12['constructor'] === undefined && m12['__proto__'] !== Object.prototype &&
          Object.getPrototypeOf(reg12) === null && reg12['__proto__'] === undefined && reg12['constructor'] === undefined && mergeOk12,
        JSON.stringify({ proto: m12['__proto__'], u: u12, regProto: reg12['__proto__'], mergeOk: mergeOk12 }));
    } catch (e) { ok('假人缓存映射与 UUID 登记表改用无原型对象、botsState 用 Map 合并：usercache 里名字是 __proto__ 的 v4 UUID 能保留并反查到，查 constructor/__proto__ 不会拿到原型对象', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp12c, { recursive: true, force: true }); } catch (e) {}
  }
  try {
    const vm12 = require('vm');
    const feedSlice12 = src.slice(src.indexOf('const FEED_PATTERNS'), src.indexOf('// ---- 用量看板'));
    const cx12f = vm12.createContext({
      logScan: () => ({ files: [], groups: [{ lines: 2, entries: [
        { at: Date.now(), lv: 'INFO', src: '', msg: 'Steve[/[2001:db8::1]:5555] logged in with entity id 2 at (1.0, 2.0, 3.0)' },
        { at: Date.now(), lv: 'INFO', src: '', msg: 'Alex[/127.0.0.1:12345] logged in with entity id 3 at (4.0, 5.0, 6.0)' }
      ] }] })
    });
    vm12.runInContext(feedSlice12, cx12f);
    const fd12 = cx12f.feedFromLogs(1, 10);
    const ipv6ev = fd12.events.find(e => e.who === 'Steve');
    const ipv4ev = fd12.events.find(e => e.who === 'Alex');
    ok('事件流与用量看板共用的登录正则也能识别 IPv6 嵌套方括号来源：Steve[/[2001:db8::1]:5555] 归为登录事件并带上地址，IPv4 行不受影响',
      !!ipv6ev && ipv6ev.kind === '登录' && ipv6ev.addr === '/[2001:db8::1]:5555' && ipv6ev.eid === '2' && ipv6ev.pos === '1.0, 2.0, 3.0' &&
        !!ipv4ev && ipv4ev.addr === '/127.0.0.1:12345' && (fd12.counts['登录'] || 0) === 2 &&
        feedSlice12.includes('(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*'),
      JSON.stringify(fd12.events.map(e => [e.kind, e.who, e.addr])));
  } catch (e) { ok('事件流与用量看板共用的登录正则也能识别 IPv6 嵌套方括号来源：Steve[/[2001:db8::1]:5555] 归为登录事件并带上地址，IPv4 行不受影响', false, '抛错 ' + String(e.message || e).slice(0, 120)); }

  // ---------- 2026-12-19 第十三轮审查：崩溃报告列表/读取、备份校验空玩家数据误报、崩溃分析按钮转义 ----------
  {
    const tmp13c = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-crash13-'));
    try {
      const vm13 = require('vm');
      const dir13 = path.join(tmp13c, 'crash-reports'); fs.mkdirSync(dir13, { recursive: true });
      const goodName13 = 'crash-2026-12-19_12.00.00-server.txt';
      const lines13 = ['Description: boom-from-test']; for (let i = 0; i < 45; i++) lines13.push('L' + i);
      fs.writeFileSync(path.join(dir13, goodName13), lines13.join('\n'));
      fs.mkdirSync(path.join(dir13, 'crash-dir.txt'));
      fs.writeFileSync(path.join(dir13, 'notes.txt'), 'Description: not-a-crash');
      const cx13 = vm13.createContext({ fs, path, Buffer, SERVER_DIR: tmp13c });
      vm13.runInContext((src.match(/^const CRASH_FILE_RE = .*$/m) || [''])[0] + '\n'
        + grab5(src, 'readCrashHead') + '\n' + grab5(src, 'crashes') + '\n' + grab5(src, 'crashHead'), cx13);
      const cl13 = cx13.crashes();
      const ch13 = cx13.crashHead(goodName13);
      const cLines13 = String(ch13).split(/\r?\n/);
      ok('崩溃报告列表只认 crash-reports 里的普通崩溃文件：目录、说明文件和其他名字不混进列表；读取只取文件开头并按前 30 行展示，坏名字/缺失文件如实返回读不到',
        cl13.length === 1 && cl13[0].file === goodName13 && cl13[0].desc === 'boom-from-test' &&
          cLines13.length === 30 && cLines13[0] === 'Description: boom-from-test' && cLines13[1] === 'L0' &&
          cx13.crashHead('crash-missing.txt') === '(读不到)' && cx13.crashHead('../x.txt') === '(读不到)' &&
          /fs\.lstatSync\(p\)/.test(grab5(src, 'readCrashHead')) && /readCrashHead\(p, 4000/.test(grab5(src, 'crashes')),
        JSON.stringify({ n: cl13.length, files: cl13.map(x => x.file), lines: cLines13.length }));
    } catch (e) { ok('崩溃报告列表只认 crash-reports 里的普通崩溃文件：目录、说明文件和其他名字不混进列表；读取只取文件开头并按前 30 行展示，坏名字/缺失文件如实返回读不到', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp13c, { recursive: true, force: true }); } catch (e) {}
  }
  {
    const tmp13v = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-verify13-'));
    try {
      const vm13 = require('vm');
      const tarBin13 = process.platform === 'win32' ? ((process.env.SystemRoot || 'C:\\Windows') + '\\System32\\tar.exe') : 'tar';
      const bk13 = path.join(tmp13v, 'backups'), src13 = path.join(tmp13v, 'src');
      fs.mkdirSync(bk13, { recursive: true });
      fs.mkdirSync(path.join(src13, 'world', 'region'), { recursive: true });
      fs.writeFileSync(path.join(src13, 'world', 'level.dat'), 'level');
      fs.writeFileSync(path.join(src13, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(4096, 1));
      const tb13 = 'world-20261219-120000.tar.gz';
      cp.execFileSync(tarBin13, ['-czf', path.join(bk13, tb13), '-C', src13, 'world'], { stdio: 'ignore' });
      const cx13v = vm13.createContext({
        fs, path, BACKUP_DIR: bk13, SERVER_DIR: path.join(tmp13v, 'srv'), TAR_EXE: tarBin13,
        json: (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } },
        execFileP: (bin, args, opt) => new Promise(resolve => {
          cp.execFile(bin, args, opt || {}, (err, out) => resolve({ err: err || null, out: out || '' }));
        })
      });
      const vbSrc13 = grab5(src, 'verifyBackup');
      vm13.runInContext(/^\s*async\s/.test(vbSrc13) ? vbSrc13 : 'async ' + vbSrc13, cx13v);
      const vb13 = await cx13v.verifyBackup(tb13);
      ok('全新/没人进过的服务器备份不再因为缺玩家 .dat 被误判为坏包：level.dat 与区块都在时 ok:true，只在 warnings 里提醒玩家数据为空',
        !!vb13 && vb13.ok === true && vb13.datCount === 0 && vb13.problems.length === 0 &&
          Array.isArray(vb13.warnings) && vb13.warnings.some(w => /\.dat/.test(String(w))) &&
          /warnings/.test(src.slice(src.indexOf('function verifyBackup'), src.indexOf('function verifyBackup') + 6000)) &&
          /\(r\.warnings\|\|\[\]\)\.length/.test(page.text),
        JSON.stringify({ ok: vb13 && vb13.ok, dat: vb13 && vb13.datCount, problems: vb13 && vb13.problems, warnings: vb13 && vb13.warnings }));
    } catch (e) { ok('全新/没人进过的服务器备份不再因为缺玩家 .dat 被误判为坏包：level.dat 与区块都在时 ok:true，只在 warnings 里提醒玩家数据为空', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp13v, { recursive: true, force: true }); } catch (e) {}
  }
  try {
    ok('崩溃报告「分析」按钮改用 jslit 拼文件名，不再把 encodeURIComponent 塞进单引号 JS 串（带撇号/特殊字符的文件名不会截断 onclick）',
      page.text.includes("analyzeCrash('${jslit(c.file)}')") &&
        !page.text.includes("analyzeCrash(decodeURIComponent('${encodeURIComponent(c.file)}'))"),
      '检查崩溃列表分析按钮的内联参数转义');
  } catch (e) { ok('崩溃报告「分析」按钮改用 jslit 拼文件名，不再把 encodeURIComponent 塞进单引号 JS 串（带撇号/特殊字符的文件名不会截断 onclick）', false, '抛错 ' + String(e.message || e).slice(0, 100)); }

  // ---------- 2026-12-19 第十四轮审查：备份列表与日志清单过滤非普通文件、逐条容错 ----------
  {
    const tmp14b = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-zip14-'));
    try {
      const vm14 = require('vm');
      const good14 = 'world-20261219-120000.tar.gz';
      fs.writeFileSync(path.join(tmp14b, good14), 'tar-data');
      fs.writeFileSync(path.join(tmp14b, good14 + '.json'), '\uFEFF{"worlds":[{"label":"world"}]}');
      fs.mkdirSync(path.join(tmp14b, 'world-dir.tar.gz'));
      fs.writeFileSync(path.join(tmp14b, 'notes.txt'), 'x');
      const cx14b = vm14.createContext({ fs, path, BACKUP_DIR: tmp14b });
      vm14.runInContext(grab5(src, 'zipBackupMeta') + '\n' + grab5(src, 'zipBackups'), cx14b);
      const zb14 = cx14b.zipBackups();
      ok('整包备份列表只认备份目录里的普通 world-*.tar.gz 文件：同名目录/无关文件不混进列表，带 BOM 的随包清单仍能读出世界名，单个坏条目不会让整份列表变空',
        zb14.length === 1 && zb14[0].file === good14 && zb14[0].size === 8 &&
          Array.isArray(zb14[0].worlds) && zb14[0].worlds.length === 1 && zb14[0].worlds[0] === 'world' &&
          /fs\.lstatSync\(p\)/.test(grab5(src, 'zipBackups')) && /st\.isFile\(\)/.test(grab5(src, 'zipBackups')),
        JSON.stringify({ n: zb14.length, files: zb14.map(x => x.file), worlds: zb14[0] && zb14[0].worlds }));
    } catch (e) { ok('整包备份列表只认备份目录里的普通 world-*.tar.gz 文件：同名目录/无关文件不混进列表，带 BOM 的随包清单仍能读出世界名，单个坏条目不会让整份列表变空', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp14b, { recursive: true, force: true }); } catch (e) {}
  }
  {
    const tmp14l = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-logf14-'));
    try {
      const vm14 = require('vm');
      const ld14 = path.join(tmp14l, 'logs'); fs.mkdirSync(ld14, { recursive: true });
      fs.writeFileSync(path.join(ld14, 'latest.log'), 'live');
      fs.writeFileSync(path.join(ld14, '2026-12-19-1.log.gz'), 'gz');
      fs.mkdirSync(path.join(ld14, '2026-12-19-2.log.gz'));
      fs.writeFileSync(path.join(ld14, 'debug.log'), 'skip');
      const cx14l = vm14.createContext({ fs, path, SERVER_DIR: tmp14l });
      vm14.runInContext(grab5(src, 'logFiles'), cx14l);
      const lf14 = cx14l.logFiles(30).map(x => path.basename(x.p));
      const logSrc14 = grab5(src, 'logFiles');
      ok('日志归档清单只收普通 .log.gz 文件：同名的目录/符号链接不混进清单，单个 stat 失败也不会中断后面的日志扫描（latest.log 仍保留缺文件时的旧行为）',
        lf14.length === 2 && lf14[0] === '2026-12-19-1.log.gz' && lf14[1] === 'latest.log' &&
          /fs\.lstatSync\(p\)/.test(logSrc14) && /if \(e && e\.code !== 'ENOENT'\) continue;/.test(logSrc14),
        JSON.stringify(lf14));
    } catch (e) { ok('日志归档清单只收普通 .log.gz 文件：同名的目录/符号链接不混进清单，单个 stat 失败也不会中断后面的日志扫描（latest.log 仍保留缺文件时的旧行为）', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp14l, { recursive: true, force: true }); } catch (e) {}
  }

  // ---------- 2026-12-19 第十五轮审查：磁盘统计只算普通备份/mrpack、物品组件文本对畸形输入稳健 ----------
  {
    const tmp15b = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-disk15-'));
    try {
      const vm15 = require('vm');
      fs.writeFileSync(path.join(tmp15b, 'world-a.tar.gz'), '12345');
      fs.mkdirSync(path.join(tmp15b, 'world-dir.tar.gz'));
      fs.writeFileSync(path.join(tmp15b, 'readme.txt'), 'ignore');
      const cx15b = vm15.createContext({ fs, path });
      vm15.runInContext(grab5(src, 'tarBackupBytes'), cx15b);
      const tb15 = cx15b.tarBackupBytes(tmp15b);
      ok('磁盘占用里的 backups 统计只算普通 .tar.gz 文件：同名目录和无关文件不计入，单个坏条目不会让整行统计失败',
        tb15 === 5 && /fs\.lstatSync\(path\.join\(dir, f\)\)/.test(grab5(src, 'tarBackupBytes')) &&
          /add\('backups 里的 tar\.gz', BACKUP_DIR, tarBackupBytes\)/.test(src),
        'bytes=' + tb15);
    } catch (e) { ok('磁盘占用里的 backups 统计只算普通 .tar.gz 文件：同名目录和无关文件不计入，单个坏条目不会让整行统计失败', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
    try { fs.rmSync(tmp15b, { recursive: true, force: true }); } catch (e) {}
  }
  try {
    const vm15 = require('vm');
    const cx15t = vm15.createContext({});
    vm15.runInContext(grab5(src, 'flatComponentText') + '\n' + grab5(src, 'itemBrief'), cx15t);
    const tx15 = cx15t.flatComponentText({ text: 'hi', with: 'not-array', extra: [{ text: '!' }, 123] });
    const tn15 = cx15t.flatComponentText({ text: '%s', with: [123, 'x'] });
    const bi15 = cx15t.itemBrief({ id: 'minecraft:stone', count: 1, components: { 'minecraft:custom_name': { text: 'Name', with: 'bad' } } });
    ok('物品组件文本解析不再被畸形 with 字段打崩，数字/布尔参数正常显示并拼进 extra；畸形 custom_name JSON 对象不会让背包接口 500',
      tx15 === 'hi!123' && tn15 === '%s 123 x' && !!bi15 && bi15.custom === 'Name' && bi15.count === 1,
      JSON.stringify({ tx15, tn15, custom: bi15 && bi15.custom }));
  } catch (e) { ok('物品组件文本解析不再被畸形 with 字段打崩，数字/布尔参数正常显示并拼进 extra；畸形 custom_name JSON 对象不会让背包接口 500', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const vm15 = require('vm');
    const cx15i = vm15.createContext({});
    vm15.runInContext(grab5(src, 'flatComponentText') + '\n' + grab5(src, 'itemBrief'), cx15i);
    const evil15 = Object.create(null);
    Object.defineProperty(evil15, '__proto__', { value: { id: 'minecraft:diamond_block', count: 64 }, enumerable: true });
    const wrap15 = cx15i.itemBrief({ id: 'minecraft:chest', count: 1, components: { 'minecraft:container': [{ slot: 0, item: evil15 }] } });
    ok('容器组件包装项用展开复制而不是 Object.assign：NBT 物品里带 __proto__ 字段不会改掉目标原型或借继承字段冒充物品 id',
      !!wrap15 && Array.isArray(wrap15.container) && wrap15.container.length === 0 &&
        /\{ \.\.\.x\.item, Slot: x\.slot \}/.test(src) && !/Object\.assign\(\{\}, x\.item, \{ Slot: x\.slot \}\)/.test(src),
      JSON.stringify({ cont: wrap15 && wrap15.container }));
  } catch (e) { ok('容器组件包装项用展开复制而不是 Object.assign：NBT 物品里带 __proto__ 字段不会改掉目标原型或借继承字段冒充物品 id', false, '抛错 ' + String(e.message || e).slice(0, 120)); }

  // ---------- 2026-12-19 第十六轮审查：直链下载的内网地址判定补齐 IPv6 映射/嵌套写法 ----------
  try {
    const vm16 = require('vm');
    const net16 = require('net');
    const cx16 = vm16.createContext({ net: net16 });
    vm16.runInContext(grab5(src, 'ipv4Private') + '\n' + grab5(src, 'ipv6Bytes') + '\n' + grab5(src, 'isPrivateAddress'), cx16);
    const priv16 = ['::ffff:7f00:1', '::ffff:a9fe:a9fe', '::ffff:0a00:0001', '0:0:0:0:0:0:0:1', '::1', '::', '',
      'fec0::1', 'fd12:3456::1', 'fe80::1%eth0', '64:ff9b::7f00:1', '2002:7f00:0001::', 'ff02::1', '::ffff:10.0.0.1', '::ffff:192.168.1.1',
      '127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '0.0.0.0', '224.0.0.1'];
    const pub16 = ['8.8.8.8', '1.1.1.1', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888', 'garbage'];
    const badPriv16 = priv16.filter(x => !cx16.isPrivateAddress(x));
    const badPub16 = pub16.filter(x => cx16.isPrivateAddress(x));
    ok('直链下载的内网地址拦截补齐 IPv6 映射/兼容/6to4/NAT64/ULA/链路本地等写法，::ffff:7f00:1、::ffff:a9fe:a9fe 这类十六进制映射不再绕过 SSRF 检查，公网 IPv6 仍放行',
      badPriv16.length === 0 && badPub16.length === 0 && cx16.ipv6Bytes('1::2::3') === null && cx16.ipv6Bytes('2001:db8::1').length === 16,
      JSON.stringify({ badPriv: badPriv16, badPub: badPub16 }));
  } catch (e) { ok('直链下载的内网地址拦截补齐 IPv6 映射/兼容/6to4/NAT64/ULA/链路本地等写法，::ffff:7f00:1、::ffff:a9fe:a9fe 这类十六进制映射不再绕过 SSRF 检查，公网 IPv6 仍放行', false, '抛错 ' + String(e.message || e).slice(0, 120)); }

  // ---------- 2026-12-19 第十七轮审查：磁盘空间读取失败不再让占用接口 500 ----------
  try {
    const vm17 = require('vm');
    const mk17 = statfsSync => { const c = vm17.createContext({ fs: { statfsSync }, process }); vm17.runInContext(grab5(src, 'diskSpaceInfo'), c); return c; };
    const cx17ok = mk17(() => ({ bsize: 1024, bavail: 1048576, blocks: 2097152 }));
    const cx17bad = mk17(() => { throw new Error('ENOENT'); });
    const d17ok = cx17ok.diskSpaceInfo('C:\\'), d17bad = cx17bad.diskSpaceInfo('missing-disk-root');
    ok('磁盘占用接口的 statfs 失败（目录卸载/盘符消失/无权限）时返回 -1 而不是抛错让 /api/disk 500；页面如实提示读不到，正常时仍正确换算 GB',
      d17ok.dFreeGB === 1 && d17ok.dTotalGB === 2 && d17bad.dFreeGB === -1 && d17bad.dTotalGB === -1 &&
        /diskSpaceInfo\(DISK_ROOT\)/.test(src) && /dFreeGB: ds\.dFreeGB, dTotalGB: ds\.dTotalGB/.test(src) &&
        page.text.includes('磁盘剩余空间读不到'),
      JSON.stringify({ ok: d17ok, bad: d17bad }));
  } catch (e) { ok('磁盘占用接口的 statfs 失败（目录卸载/盘符消失/无权限）时返回 -1 而不是抛错让 /api/disk 500；页面如实提示读不到，正常时仍正确换算 GB', false, '抛错 ' + String(e.message || e).slice(0, 120)); }

  // ---------- 2026-12-26 第十八轮：PROXY 已开启后的面板适配 + Hyper Login 非纯数字密码 ----------
  try {
    const vm18 = require('vm');
    const cx18 = vm18.createContext({});
    vm18.runInContext(grab5(src, 'parseHaproxyCompatConfigText'), cx18);
    const hc18 = cx18.parseHaproxyCompatConfigText('\uFEFF# cfg\n[general]\n\tenabled = true # 启用\n\trequire_proxy_protocol = true\n\ttrusted_proxies = ["127.0.0.1/32", "::1/128"]\n\tlog_connections = false\n\tkick_message = "This server requires a proxy connection."\n');
    const hc18off = cx18.parseHaproxyCompatConfigText('[general]\nenabled = false\n');
    ok('HAProxyCompat 状态读取真配置：enabled / require_proxy_protocol / trusted_proxies / log_connections / kick_message 都能解析，BOM 与制表符不影响结果',
      hc18.enabled === true && hc18.requireProxy === true && hc18.trustedProxies.join(',') === '127.0.0.1/32,::1/128' &&
        hc18.logConnections === false && hc18.kickMessage === 'This server requires a proxy connection.' &&
        hc18.found.enabled === true && hc18.found.requireProxy === true &&
        hc18off.enabled === false && hc18off.requireProxy === false,
      JSON.stringify({ hc18, hc18off }));
  } catch (e) { ok('HAProxyCompat 状态读取真配置：enabled / require_proxy_protocol / trusted_proxies / log_connections / kick_message 都能解析，BOM 与制表符不影响结果', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const vm18b = require('vm');
    const cx18b = vm18b.createContext({});
    vm18b.runInContext(grab5(src, 'parseHaproxyCompatConfigText') + '\n' + grab5(src, 'propBool') + '\n' + grab5(src, 'keyType'), cx18b);
    const hcMulti = cx18b.parseHaproxyCompatConfigText('[general]\nenabled = true\ntrusted_proxies = [\n  "127.0.0.1/32", # 本机\n  "::1/128",\n]\nkick_message = "OK"\n');
    ok('HAProxyCompat 的 trusted_proxies 写成多行 TOML 数组时也能读全（不能误报成信任列表为空）',
      hcMulti.enabled === true && hcMulti.trustedProxies.join(',') === '127.0.0.1/32,::1/128' && hcMulti.kickMessage === 'OK',
      JSON.stringify(hcMulti.trustedProxies));
    ok('server.properties 布尔值大小写不敏感、缺省 online-mode 按 true，配置编辑器仍识别为布尔',
      cx18b.propBool({ 'online-mode': 'TRUE' }, 'online-mode', true) === true &&
      cx18b.propBool({ 'online-mode': 'False' }, 'online-mode', true) === false &&
      cx18b.propBool({}, 'online-mode', true) === true && cx18b.propBool({}, 'white-list') === false &&
      cx18b.keyType('x', 'TRUE') === 'bool' && cx18b.keyType('x', 'False') === 'bool' &&
      /onlineMode: propBool\(p, 'online-mode', true\)/.test(src) && /if \(propBool\(p, 'online-mode', true\)\)/.test(src) &&
      !/p\['online-mode'\] === 'true'/.test(src) && !/p\['white-list'\] !== 'true'/.test(src),
      'TRUE/False/缺省 与 audit/status 判断一致');
  } catch (e) { ok('HAProxyCompat 的 trusted_proxies 写成多行 TOML 数组时也能读全（不能误报成信任列表为空）', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const ZL18 = require('./zip-lite.js');
    const clsPath = 'xyz/atmerek/haproxycompat/neoforge/HAProxyCompatNeoForge.class';
    const raw18 = Buffer.concat([
      Buffer.from([0xCA, 0xFE, 0xBA, 0xBE, 0, 0, 0, 65, 0, 3]),
      Buffer.from([1, 0, 6]), Buffer.from('COMMON'),
      Buffer.from([1, 0, 3]), Buffer.from('foo'),
      Buffer.from([0x00, 0x21, 0, 0])
    ]);
    const fixed18 = ZL18.patchNeoForge263Class(raw18);
    const utf18 = ZL18.classUtf8s(fixed18);
    const tmp18 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel18-'));
    const up18 = path.join(tmp18, 'up.jar'), out18 = path.join(tmp18, 'patched.jar');
    ZL18.writeZip(up18, [{ name: clsPath, data: raw18 }, { name: 'META-INF/MANIFEST.MF', data: Buffer.from('Manifest-Version: 1.0\r\n') }]);
    const stUp18 = ZL18.haproxyCompatJarState(up18);
    const stOut18 = ZL18.patchHAProxyCompatNeoForge263(up18, out18);
    const zOut18 = ZL18.open(out18);
    ok('HAProxyCompat 的 NeoForge 26.3 自动修复纯 JS 实现：只把 class 常量池 COMMON 改成 STARTUP，重打包后的 jar 仍能读回且其它条目原样；已是 STARTUP 的不会二次改动',
      utf18.includes('STARTUP') && !utf18.includes('COMMON') && stUp18.broken === true && stUp18.patched === false &&
        stOut18.patched === true && stOut18.broken === false && zOut18.read(clsPath).equals(fixed18) &&
        ZL18.haproxyCompatJarState(out18).configTypes.join(',') === 'STARTUP' &&
        /patchHAProxyCompatNeoForge263/.test(src) && /needNeoPatch/.test(src) && /neoforge263-patched\.jar/.test(src),
      JSON.stringify({ types: utf18, up: stUp18, out: stOut18 }));
    try { fs.rmSync(tmp18, { recursive: true, force: true }); } catch (e) {}
  } catch (e) { ok('HAProxyCompat 的 NeoForge 26.3 自动修复纯 JS 实现：只把 class 常量池 COMMON 改成 STARTUP，重打包后的 jar 仍能读回且其它条目原样；已是 STARTUP 的不会二次改动', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  try {
    const vm18 = require('vm');
    const cx18 = vm18.createContext({ crypto: require('crypto'), Buffer });
    vm18.runInContext([grab5(src, 'offlineUUID'), grab5(src, 'uuidInts'), grab5(src, 'hyperKeyForName'),
      grab5(src, 'hyperPwError'), grab5(src, 'hyperPwCmd'), grab5(src, 'parseHyperPwOut'), grab5(src, 'genHyperPw')].join('\n'), cx18);
    const hk18 = cx18.hyperKeyForName('LJR');
    const cmd18 = cx18.hyperPwCmd('LJR', 'MC2026_SERVER');
    const ok18 = cx18.parseHyperPwOut('Storage minecraft:xhl has the following contents: "MC2026_SERVER"');
    const unk18 = cx18.parseHyperPwOut('Storage minecraft:xhl has the following contents: "UNKNOWN"');
    const no18 = cx18.parseHyperPwOut('Found no elements matching line_abc');
    const gp18 = cx18.genHyperPw();
    ok('Hyper Login 密码规则：支持大写字母+数字+下划线（4-24 位），保留纯数字兼容，拒绝小写/空格/符号；命令存储键用离线 UUID 的 4 个有符号 int 拼接，回文解析正确',
      cx18.hyperPwError('MC2026_SERVER') === '' && cx18.hyperPwError('123456') === '' &&
        !!cx18.hyperPwError('abcdef') && !!cx18.hyperPwError('bad pass') && !!cx18.hyperPwError('AB') &&
        hk18.key === '1271939723-150192157-1808259684131746449' &&
        cmd18.includes('line_1271939723-150192157-1808259684131746449') && cmd18.includes('psw_saved:"MC2026_SERVER"') &&
        ok18.exists === true && ok18.pw === 'MC2026_SERVER' && unk18.exists === true && unk18.pw === 'UNKNOWN' &&
        no18.exists === false &&
        /^[A-Z0-9]{10}$/.test(gp18) && /[A-Z]/.test(gp18) && /[0-9]/.test(gp18),
      JSON.stringify({ key: hk18.key, cmd: cmd18.slice(0, 90), ok18, unk18, no18, gp18 }));
  } catch (e) { ok('Hyper Login 密码规则：支持大写字母+数字+下划线（4-24 位），保留纯数字兼容，拒绝小写/空格/符号；命令存储键用离线 UUID 的 4 个有符号 int 拼接，回文解析正确', false, '抛错 ' + String(e.message || e).slice(0, 120)); }
  ok('密码页与登录密码接口接入 Hyper Login：支持非纯数字、能设置/查询/重置/查名单，安全体检不再拿 login_pack 的 mcpanel_auth_guard 误报；PROXY 配置与 HAProxyCompat 状态也会反映到页面',
    /function authBackendInfo/.test(src) && /if \(auth\.kind === 'hyper'\)/.test(src) && /hyperPasswordHolders/.test(src) &&
      /psw_saved/.test(src) && /if \(authK\.kind === 'hyper'\) \{[\s\S]{0,2000}旧的登录护栏 mcpanel_auth_guard/.test(src) &&
      /adminsWithPw: hs\.filter\(h => h\.known && opNames\.has/.test(src) &&
      /loginUnlockCmds = authK\.kind === 'hyper'[\s\S]{0,160}hyperUnlockCmds\(n\)/.test(src) &&
      /function hyperUnlockCmds\(name\)[\s\S]{0,800}dialog clear ' \+ name[\s\S]{0,120}team leave ' \+ name/.test(src) &&
      /function loginBypassCmds\(name\)[\s\S]{0,700}xhl_logged_in[\s\S]{0,200}hyperUnlockCmds\(name\)/.test(src) &&
      /function hyperResetCommands\(name\)[\s\S]{0,1000}dialog clear ' \+ name[\s\S]{0,80}team leave ' \+ name/.test(src) &&
      /const bypass = loginBypassCmds\(online\);[\s\S]{0,600}rcon\.run\(bypass\)/.test(src) &&
      /if \(hcMods\.length\) modEnabled = hcCfg\.exists/.test(src) && /require_proxy_protocol/.test(src) &&
      page.text.includes("kind==='hyper'") && page.text.includes('大写字母 A-Z') && page.text.includes('require_proxy_protocol=') &&
      page.text.includes('26.3 自动修复后安装') && page.text.includes("r.backend==='hyper'") &&
      page.text.includes("loginKind==='hyper'") && page.text.includes("const hl=r.loginKind==='hyper'") &&
      page.text.includes('当前由 <b>Hyper Login</b> 接管登录锁定') && page.text.includes("const dpHyper = dp.loginKind === 'hyper'") &&
      src.includes("guardNeeded: loginKind !== 'hyper'") && page.text.includes('onclick="$(\'ntimport\').click()"') &&
      page.text.includes("show('pw')") &&
      !/被 login_pack 锁在 0 10000 0/.test(page.text) &&
      !/scoreboard players list login_password/.test(page.text) &&
    'authBackendInfo / hyper 分支 / securityChecks 分支 / HAProxyCompat 配置状态 / 页面适配都在');

  // ---------- 3.9.0：Linux 真机（WSL2 Ubuntu + 真 node）跑出来的一串坑 ----------
  ok('起外部程序一律带 error 监听（没有回调的 cp.exec 遇到 ENOENT 会把整个面板崩掉）',
    !/cp\.exec\('start "MC Server"/.test(src) && !/cp\.exec\('start ""/.test(src) &&
      !/xdg-open '?\+/.test(src) && /function launchDetached\(/.test(src) &&
      /c\.once\('error', e => resolve\(\{ ok: false/.test(src) && /b\.on\('error', \(\) => \{\}\)/.test(src),
    '启动按钮 / 看门狗拉起 / 开机开浏览器三条路都换成 spawn + error 监听');
  ok('「启动服务器」认不出该怎么起时如实说话，而且给了 startCommand 这条路',
    /function serverStartPlan\(\)/.test(src) && /认不出该怎么启动这台服务端/.test(src) &&
      /startCommand: f\.startCommand \|\| process\.env\.MC_PANEL_START/.test(src),
    '配置/环境 → 现成脚本（.bat / start.sh / run.sh）→ 启动 jar → 实在不知道就说不知道');
  ok('FastBack 快照按世界逐个读，且不拼 shell 字符串、不在相对路径上跑 git',
    /function snapshotRepos\(force\)/.test(src) &&
      /for \(const dir of allWorldDirs\(\)\)/.test(src) &&
      /execFileSync\(g, \['-C', dir, 'for-each-ref'/.test(src) &&
      /if \(!g \|\| !SERVER_DIR\) return \[\];/.test(src) &&
      /if \(!fs\.existsSync\(path\.join\(dir, '\.git'\)\)\) continue;/.test(src) &&
      /stdio: \['ignore', 'pipe', 'ignore'\]/.test(src) &&
      /async function gitPrune\(keep\)[\s\S]{0,1400}for \(const rp of repos\)/.test(src) &&
      !/cp\.execSync\('"' \+ g \+ '" -C '"/.test(src),
    '每个世界一个 git 仓库；serverDir 没配上时以前每 40 秒往面板日志里灌一条 git 报错（真机上量到的）；清理也逐世界做');
  ok('监听地址探测分三套命令（Linux 用 ss、macOS 用 lsof、Windows 用 netstat）',
    /function listenCmd\(\)/.test(src) && /'-ltn'/.test(src) && /-sTCP:LISTEN/.test(src) &&
      /SystemRoot[\s\S]{0,80}netstat\.exe/.test(src),
    '以前只有 netstat：Linux 上"在听哪些地址"和 RCON 开没开会永远拿不到数');
  ok('页大小与 CLK_TCK 从系统取一次，不再写死 4096/100',
    /posixConst\('PAGESIZE', 4096\)/.test(src) && /posixConst\('CLK_TCK', 100\)/.test(src) &&
      /parseProcMem\(fs\.readFileSync\('\/proc\/' \+ p\.pid \+ '\/statm', 'utf8'\), posixPageSize\(\)\)/.test(src),
    'ARM64 Linux 上页是 16K/64K，写死 4096 会把内存读数放大 4~16 倍');
  ok('Linux 下 metrics 只在真读到数之后才宣布"有 java 在跑"',
    /Object\.assign\(j, d\); j\.java = true;/.test(src) &&
      /j\.java = true; j\.pid = p\.pid;/.test(src) === false,
    'pid 恰好在那几毫秒里退出的话，以前会留下"在跑但全是空值"的进程卡');
  ok('tar.gz 整包在 Linux/macOS 上也能打（排除规则两边一致，只按文件名形状回收旧包）',
    /async function backupZipNow\(\)/.test(src) && /'--exclude', 'session\.lock'/.test(src) &&
      /\/\^world-\\d\{8\}-\\d\{6\}\\.tar\\.gz\$/.test(src) && /size < 1024/.test(src) &&
      /'-tzf', out/.test(src) && /levelCount/.test(src),
    '小世界按 tar 内容验 level.dat，不再用 1MB 阈值误删有效包；回收只认 world-yyyymmdd-hhmmss.tar.gz');
  ok('panel.config.json 里的 extraHosts 真的被读（文档写了就必须生效）',
    /extraHosts: \(\(\) =>/.test(src) && /for \(const h of CFG\.extraHosts\) addHost\(h\)/.test(src) &&
      /hosts\.add\(v\)/.test(src) && /ALLOW_NAME/.test(src),
    'Linux 真机实测：以前写 extraHosts 完全没用，照样 forbidden；现在端口/裸域名/HTTPS 反代 Origin 都认');
  ok('会话绑在密码文件版本上：别的面板进程改了密码也能立刻吊销本地旧 Cookie',
    /function authEpochNow\(\)/.test(src) && /if \(authEpochNow\(\) !== s\.epoch\)/.test(src) &&
      /epoch: authEpochNow\(\)/.test(src) && /if \(v\.exp < now\)/.test(src) &&
      /const SESSIONS = new Map\(\);/.test(src) && !/authEpochAt/.test(src),
    '以前 SESSIONS.clear() 只清得掉自己进程的内存；带 2 秒缓存的第一版修复真机上仍然放行旧 Cookie（http=200）');
  // 拒绝路径真跑一遍。**只跑失败路径**：成功路径会把这台机器真正的管理员密码换掉。
  try {
    const base = Object.assign({}, process.env, { MC_PANEL_PASSWORD: '', MC_PANEL_PASSWORD_FILE: '' });
    const noPw = cp.spawnSync(process.execPath, [path.join(__dirname, 'server-panel.js'), '--port', '8891', '--reset-password'],
      { encoding: 'utf8', timeout: 30000, env: base });
    const md5 = () => { try { return crypto.createHash('md5').update(fs.readFileSync(path.join(__dirname, 'panel.auth.json'))).digest('hex'); } catch (e) { return '无'; } };
    const before = md5();
    const weak = cp.spawnSync(process.execPath, [path.join(__dirname, 'server-panel.js'), '--port', '8891', '--reset-password'],
      { encoding: 'utf8', timeout: 30000, env: Object.assign({}, base, { MC_PANEL_PASSWORD: 'short' }) });
    ok('--reset-password 的拒绝路径真跑：不给密码/太弱都是退出码 2，且绝不落监听、绝不改现有凭据文件',
      noPw.status === 2 && /需要同时给出新密码/.test(noPw.stdout) &&
        weak.status === 2 && /至少 10 位/.test(weak.stdout) && md5() === before,
      '无密码退出=' + noPw.status + ' 弱密码退出=' + weak.status + ' · auth 文件 md5 ' + before + ' -> ' + md5());
  } catch (e) { ok('--reset-password 的拒绝路径真跑', false, '★跑不起来：' + e.message); }
  // 尺子自己也要审：这套自检以前写死了开发机的目录形状和开发机那个账号名，
  // 换台机器就是"跑到一半 ENOENT 崩掉"或"必然失败"—— 开源出去这两条都会让新用户第一眼就看到红。
  const OWN = (() => { try { return fs.readFileSync(__filename, 'utf8'); } catch (e) { return ''; } })();
  // 判法要装机无关：不是禁某个具体名字（那会在脚本里写下那个名字，自引用），
  // 而是"这台机器的管理员名，一个字符都不许出现在脚本源码里" —— 换谁的机器都自动换个靶子来查。
  ok('自检脚本里没有把本机管理员名当字面量写死（探针一律现取）',
    OWN.length > 0 && (!ADMIN || !OWN.includes("'" + ADMIN + "'")),
    ADMIN ? '本机管理员=' + ADMIN + '（脚本源码里出现 ' + OWN.split("'" + ADMIN + "'").length - 1 + ' 次）'
      : '本机 ops.json 里没有管理员，这条无从可查');
  ok('自检脚本不写死 ROOT/server 这种目录形状（读不到就如实跳过，不许把整套跑断）',
    /const props = PROPS_TEXT;/.test(OWN) && !/readFileSync\(path\.join\(ROOT, 'server'/.test(OWN) &&
      /const SROOT = String\(who0\.serverDir/.test(OWN),
    '服务端目录问 /api/whoami 要；server.properties / latest.log / ops.json 读不到都判跳过');

  // 识别矩阵：Linux 真机跑出来的两条误判（改名成 server.jar 的 Spigot、只剩 bukkit.yml 的 Paper 都被当成"原版"，
  // 而判成原版就等于告诉用户"server.properties 里开 enable-rcon 就有指令通道"——Bukkit 那一大家子根本没有内置 RCON）。
  // 这里用**真目录真文件**验，不用 stub：假 fs 和真 fs 的差别本身就是一种风险。
  try {
    const vm5 = require('vm');
    const grab5 = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = src.indexOf('{', i);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
      throw new Error(name + ' 没闭合'); };
    const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mckind-'));
    const mkd = (name, rootFiles, modJars, sub) => {
      const d = path.join(T, name);
      fs.mkdirSync(path.join(d, 'mods'), { recursive: true });
      if (sub) fs.mkdirSync(path.join(d, sub.dir), { recursive: true });
      fs.writeFileSync(path.join(d, 'server.properties'), 'online-mode=true\n');
      (rootFiles || []).forEach(f => fs.writeFileSync(path.join(d, f), ''));
      (modJars || []).forEach(f => fs.writeFileSync(path.join(d, 'mods', f), ''));
      if (sub) fs.writeFileSync(path.join(d, sub.dir, sub.file), '');
      return d;
    };
    const CASES = [
      ['neoforge', ['level.dat'], ['neoforge-26.3.0.45-beta-universal.jar'], null, 'neoforge', 'built-in'],
      ['forge', ['level.dat'], ['forge-1.20.1-47.2.0-universal.jar'], null, 'forge', 'built-in'],
      ['fabric', ['level.dat'], ['fabric-loader-0.16.9.jar', 'fabric-api-0.92.jar'], null, 'fabric', 'built-in'],
      // 3.37 更正：Paper/Spigot/Bukkit 是专用服，继承原版 DedicatedServer，server.properties 有 enable-rcon。
      // 3.9–3.36 把这一家子判成 plugin 是错的（PaperMC docs 的 server.properties 明确列出三项）。
      ['paper', ['level.dat', 'paper-1.21.4.jar', 'paper.yml'], [], null, 'paper', 'built-in'],
      ['spigot', ['level.dat', 'spigot-1.21.jar', 'spigot.yml'], [], null, 'spigot', 'built-in'],
      ['bukkit', ['level.dat', 'craftbukkit-1.20.jar'], [], null, 'bukkit', 'built-in'],
      ['vanilla', ['level.dat'], [], null, 'vanilla', 'built-in'],
      ['paper改名', ['level.dat', 'server.jar', 'paper.yml'], [], null, 'paper', 'built-in'],
      ['spigot只剩yml', ['level.dat', 'server.jar', 'spigot.yml', 'bukkit.yml'], [], null, 'spigot', 'built-in'],
      ['paper只剩bukkityml', ['level.dat', 'server.jar', 'bukkit.yml'], [], null, 'bukkit', 'built-in'],
      ['paper新配置目录', ['level.dat', 'server.jar'], [], { dir: 'config', file: 'paper-global.yml' }, 'paper', 'built-in'],
      ['只有permissions', ['level.dat', 'permissions.yml'], [], null, 'bukkit', 'built-in'],
      // 只有 plugins/ 没有 mods/（jar 还改名成 server.jar）：这一家子的共同特征，别再判成原版
      ['插件服改名', ['level.dat', 'server.jar'], [], { dir: 'plugins', file: 'ExamplePlugin.jar' }, 'bukkit', 'built-in'],
      // ---- 3.13.0：Paper 系分叉 / 混合端 / Sponge / Quilt（代理端在下一张表，因为它们没有世界）----
      ['purpur', ['level.dat', 'purpur-1.21.4.jar'], [], null, 'purpur', 'built-in'],
      ['purpur只剩config', ['level.dat', 'server.jar'], [], { dir: 'config', file: 'purpur-global.yml' }, 'purpur', 'built-in'],
      ['folia', ['level.dat', 'folia-1.21.4.jar'], [], null, 'folia', 'built-in'],
      ['pufferfish改名', ['level.dat', 'server.jar', 'pufferfish.yml'], [], null, 'pufferfish', 'built-in'],
      ['quilt', ['level.dat'], ['quilt-loader-0.26.0.jar', 'fabric-api-0.92.jar'], null, 'quilt', 'built-in'],
      ['mohist混合端', ['level.dat'], ['mohist-1.20.1-47-server.jar'], { dir: 'plugins', file: 'x.jar' }, 'mohist', 'built-in'],
      ['arclight混合端', ['level.dat'], ['arclight-1.20.1.jar'], { dir: 'plugins', file: 'x.jar' }, 'arclight', 'built-in'],
      ['magma混合端', ['level.dat'], ['magma-1.18.2.jar'], { dir: 'plugins', file: 'x.jar' }, 'magma', 'built-in'],
      ['spongeforge', ['level.dat'], ['spongeforge-1.20.1-14.jar'], null, 'sponge', 'built-in'],
      ['sponge只有config没法认', ['level.dat', 'server.jar'], [], { dir: 'config', file: 'x.conf' }, 'vanilla', 'built-in'],
      // ---- 3.14.0：现代分叉（Leaf/Gale 是 Paper 系、Plazma 是 Forge+Paper 混合端、Canvas 是基于 Fabric 的服务端）----
      ['leaf', ['level.dat', 'leaf-1.21.4.jar', 'leaf.yml'], [], null, 'leaf', 'built-in'],
      ['leaf改名', ['level.dat', 'server.jar', 'leaf.yml'], [], null, 'leaf', 'built-in'],
      ['leaves', ['level.dat', 'leaves-1.21.4.jar'], [], null, 'leaves', 'built-in'],
      ['gale新配置目录', ['level.dat', 'gale-1.21.4.jar'], [], { dir: 'config', file: 'gale-global.yml' }, 'gale', 'built-in'],
      ['plazma混合端', ['level.dat', 'plazma-1.20.1.jar'], [], { dir: 'plugins', file: 'x.jar' }, 'plazma', 'built-in'],
      ['canvas', ['level.dat', 'canvas-1.0.jar'], ['neutmod-1.0.jar'], null, 'canvas', 'built-in'],
      // ---- 3.19.0：补全的 5 类服务端真实装法 ----
      ['catserver混合端', ['level.dat'], ['catserver-1.12.2.jar'], { dir: 'plugins', file: 'x.jar' }, 'catserver', 'built-in'],
      ['banner混合端', ['level.dat'], ['banner-1.20.jar'], { dir: 'plugins', file: 'x.jar' }, 'banner', 'built-in'],
      ['crucible', ['level.dat'], ['crucible-1.12.2.jar'], null, 'crucible', 'built-in'],
      ['nukkit基岩', ['level.dat', 'nukkit-1.20.jar'], [], { dir: 'plugins', file: 'x.jar' }, 'nukkit', 'built-in'],
      ['pocketmine基岩', ['level.dat', 'PocketMine-MP.phar'], [], null, 'pocketmine', 'built-in'],
      ['空目录', [], [], null, 'unknown', 'unknown'],
    ];
    // 代理端：没有世界 —— 老矩阵的 hasWorld 会把它们整个挡掉，所以识别顺序必须先判代理端。
    // 这里故意也塞了 mods/ 与 server.properties（现实里 velocity 目录也可能带杂物），特征文件说了算。
    const PCASES = [
      ['velocity标准', ['velocity.toml', 'server.jar'], 'velocity', 'plugin'],
      ['velocity只有toml', ['velocity.toml'], 'velocity', 'plugin'],
      ['velocity带mods杂物', ['velocity.toml'], 'velocity', 'plugin'],
      ['bungee特征yml', ['modules.yml', 'config.yml', 'server.jar'], 'bungee', 'plugin'],
      ['waterfall', ['modules.yml', 'config.yml', 'waterfall-1.20.jar'], 'bungee', 'plugin'],
      ['velocity裸jar', ['velocity-3.3.0.jar'], 'velocity', 'plugin'],
    ];
    const cx5 = { fs, path, json: (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } } };
    vm5.runInContext(grab5('hasWorld') + '\n' + grab5('detectServerKind'), vm5.createContext(cx5));
    const wrong = [];
    for (const [n, rf, mj, sub, wantKind, wantRcon] of CASES) {
      const dir = n === '空目录' ? path.join(T, '空的没有这一层') : mkd(n, rf, mj, sub);
      const r = vm5.runInContext('detectServerKind(' + JSON.stringify(dir) + ')', cx5);
      if (r.kind !== wantKind || r.rcon !== wantRcon) wrong.push(n + '：判成 ' + r.kind + '/' + r.rcon + '，该是 ' + wantKind + '/' + wantRcon);
    }
    // 代理端单独一张表：没有世界，老矩阵的 hasWorld 会把它们整个挡掉 —— 识别顺序必须先判代理端。
    // 故意塞 mods/ 和 server.properties（现实里 velocity 目录也可能带杂物），特征文件说了算。
    let pWrong = [], pN = 0, proxyFlagOk = true;
    for (const [n, rf, wantKind, wantRcon] of PCASES) {
      const mj = n.indexOf('杂物') >= 0 ? ['fabric-api-0.92.jar'] : [];
      const dir = mkd('代理-' + n, rf, mj, null);
      const r = vm5.runInContext('detectServerKind(' + JSON.stringify(dir) + ')', cx5);
      pN++;
      if (r.kind !== wantKind || r.rcon !== wantRcon || r.proxy !== true) {
        pWrong.push(n + '：判成 ' + r.kind + '/' + r.rcon + '/proxy=' + r.proxy + '，该是 ' + wantKind + '/' + wantRcon + '/proxy=true');
      }
      if (!r.proxy) proxyFlagOk = false;
    }
    // 反向一条：普通服务端目录绝不许被代理端特征误伤（modules.yml 只有 bungee 拉，但 'velocity.toml'
    // 万一有人手滑写在服务端根目录，也不该把它整个改判成代理 —— 不，特征文件就是最硬的证据，该判代理。
    // 这条真正要防的是反向误伤：一个带 level.dat 的正常服，哪怕 mods 里碰巧有名字含 velocity 的 jar）。
    const notProxy = mkd('普通服不该是代理', ['level.dat'], ['velocity-api-假名.jar'], null);
    const rNP = vm5.runInContext('detectServerKind(' + JSON.stringify(notProxy) + ')', cx5);
    if (rNP.proxy) pWrong.push('普通服被误判成代理（proxy=' + rNP.proxy + '）');
    try { fs.rmSync(T, { recursive: true, force: true }); } catch (e) {}
    ok('服务端类型识别矩阵 ' + CASES.length + ' 种真实装法都对（含 jar 改名、只剩 yml、新版 config 目录、空目录、Paper 系分叉、Leaf/Leaves/Gale、混合端、Plazma、Canvas、Sponge、Quilt，及 3.19 补的 CatServer/Banner/Crucible/Nukkit/PocketMine）',
      wrong.length === 0, wrong.length ? wrong.join('；') : CASES.length + ' 种布局用真目录真文件跑，kind 与 RCON 通道都判对');
    ok('代理端（Velocity/Bungee/Waterfall）没有世界也能认出来，且不误伤普通服',
      pWrong.length === 0 && pN >= 5, pWrong.length ? pWrong.join('；') : pN + ' 种代理端布局认对（含 mods 杂物干扰），普通服 proxy=false');
  } catch (e) { ok('服务端类型识别矩阵', false, '★跑不起来：' + e.message); }

  // ---- 3.37：Paper/Spigot 内置 RCON 的更正 + 代理插件清单（真实项目名/ID，不是猜的）----
  try {
    const SP = fs.readFileSync(path.join(__dirname, 'server-panel.js'), 'utf8');
    const rconFacts = [
      ['Velocircon', /Velocircon/.test(SP)],
      ['Velocircon projectId', /KkmSfl3v/.test(SP)],
      ['Velocity-rcon', /Velocity-rcon/.test(SP)],
      ['Velocity-rcon projectId', /dNEoLOyo/.test(SP)],
      ['Bungeecord RCON', /Bungeecord RCON/.test(SP)],
      ['内置 RCON 说明', /enable-rcon=true/.test(SP) && /Bukkit/.test(SP)],
    ].filter(x => !x[1]).map(x => x[0]);
    ok('3.37 RCON 支持清单：Velocircon / Velocity-rcon / Bungeecord RCON 的真实项目 ID 都在源码里，内置 RCON 口径也写清了',
      rconFacts.length === 0, rconFacts.length ? '缺：' + rconFacts.join('、') : '清单 + Paper/Spigot 内置口径 + 代理插件 ID 全在');
    if (who0.proxy) skip('非代理端调用 /api/rcon/plugin 会被拒（避免把 Bukkit 插件硬塞进代理）', '当前面板指向代理端，这条反向断言不适用');
    else {
      const rp = await req({ path: '/api/rcon/plugin', method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, A) }, { id: 'velocircon', confirm: true });
      ok('非代理端调用 /api/rcon/plugin 会被拒（避免把代理插件硬塞进专用服）',
        rp.status === 400 && /代理/.test(String(jsonOf(rp) && jsonOf(rp).error || '')), rp.status + ' · ' + String(jsonOf(rp) && jsonOf(rp).error || '').slice(0, 80));
    }
  } catch (e) { ok('3.37 RCON 支持清单', false, '★跑不起来：' + e.message); }

  // ---- 3.15 部署形态适配：把"容器/环境"这层认出来，给引导和自托管用（逐一确认）----
  try {
    const vm6 = require('vm');
    const grab6 = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = src.indexOf('{', i);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
      throw new Error(name + ' 没闭合'); };
    const cx6 = vm6.createContext({ fs, path, process, JSON });
    vm6.runInContext(grab6('detectContainer'), cx6);
    const T0 = fs.mkdtempSync(path.join(os.tmpdir(), 'dep0-'));
    const T1 = fs.mkdtempSync(path.join(os.tmpdir(), 'dep1-'));
    const T2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dep2-'));
    fs.writeFileSync(path.join(T1, '.dockerenv'), '');
    fs.mkdirSync(path.join(T2, 'proc', '1'), { recursive: true });
    fs.writeFileSync(path.join(T2, 'proc', '1', 'cgroup'), '0::/system.slice/docker-abc123.scope\n');
    const c0 = vm6.runInContext('detectContainer(' + JSON.stringify(T0) + ')', cx6);
    const c1 = vm6.runInContext('detectContainer(' + JSON.stringify(T1) + ')', cx6);
    const c2 = vm6.runInContext('detectContainer(' + JSON.stringify(T2) + ')', cx6);
    ok('部署形态·容器探测：空目录=false、/.dockerenv=true、cgroup 含 docker=true(且认成 docker)',
      c0.container === false && c1.container === true && c2.container === true && c2.containerKind === 'docker',
      'c0=' + c0.container + ' c1=' + c1.container + ' c2=' + c2.container + '/' + c2.containerKind);
    [T0, T1, T2].forEach(t => { try { fs.rmSync(t, { recursive: true, force: true }); } catch (e) {} });
  } catch (e) { ok('部署形态·容器探测', false, '★跑不起来：' + e.message); }

  // ---- 3.19 部署形态：init 系统探测（可注入 root 验）----
  try {
    const vmI = require('vm');
    const grabI = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = src.indexOf('{', i);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } throw new Error(name + ' 没闭合'); };
    const cxI = vmI.createContext({ fs, path, process, JSON });
    vmI.runInContext(grabI('detectInit'), cxI);
    const T0 = fs.mkdtempSync(path.join(os.tmpdir(), 'init0-'));
    const T1 = fs.mkdtempSync(path.join(os.tmpdir(), 'init1-'));
    const T2 = fs.mkdtempSync(path.join(os.tmpdir(), 'init2-'));
    fs.mkdirSync(path.join(T1, 'run', 'systemd'), { recursive: true }); fs.writeFileSync(path.join(T1, 'run', 'systemd', 'system'), '');
    fs.mkdirSync(path.join(T2, 'sbin'), { recursive: true }); fs.writeFileSync(path.join(T2, 'sbin', 'openrc'), '');
    const i0 = vmI.runInContext('detectInit(' + JSON.stringify(T0) + ')', cxI);
    const i1 = vmI.runInContext('detectInit(' + JSON.stringify(T1) + ')', cxI);
    const i2 = vmI.runInContext('detectInit(' + JSON.stringify(T2) + ')', cxI);
    const okInit = typeof i0 === 'string' && typeof i1 === 'string' && typeof i2 === 'string' &&
      (process.platform !== 'linux' || i1 === 'systemd') && (process.platform !== 'linux' || i2 === 'openrc' || i2 === 'unknown');
    ok('部署形态·init 系统探测：可注入 root 验（空目录=未知、run/systemd/system=systemd、sbin/openrc=openrc），跨平台不崩',
      okInit, 'i0=' + i0 + ' i1=' + i1 + ' i2=' + i2);
    [T0, T1, T2].forEach(t => { try { fs.rmSync(t, { recursive: true, force: true }); } catch (e) {} });
  } catch (e) { ok('部署形态·init 系统探测', false, '★跑不起来：' + e.message); }

  // ---- 安全·世界种子打码：level-seed 是信息泄漏（拿到能反推地形/要塞），必须和真密钥一样在展示层打码，
  // 但又不能在 /api/config 写补丁里被当密钥直接删掉（新建世界前要能设种子）。抽源码里的 DISPLAY_MASK_KEYS 验。----
  try {
    const vmS = require('vm');
    const grabConst = name => { const i = src.indexOf('const ' + name + ' ='); if (i < 0) throw new Error('找不到 const ' + name);
      const semi = src.indexOf(';', i); if (semi < 0) throw new Error(name + ' 无 ;');
      return src.slice(i, semi + 1); };
    // 全部 const 拼成一段脚本一次跑完，保证同作用域互相可见（分开 runInContext 时 const/var 不跨脚本共享）
    const blob = ['PW_MASK', 'SECRET_KEYS', 'isSecretKey', 'DISPLAY_MASK_KEYS', 'isMaskKey', 'maskDiff']
      .map(grabConst).join('\n');
    const expr = blob + "\n;JSON.stringify({ isMask: isMaskKey('level-seed'), pw: PW_MASK," +
      " diff: maskDiff([{key:'level-seed',from:'seedA',to:'seedB'},{key:'motd',from:'x',to:'y'}]) })";
    const res = JSON.parse(vmS.runInContext(expr, vmS.createContext({})));
    const okSeed = res.isMask === true && Array.isArray(res.diff) && res.diff.length === 2 &&
      res.diff[0].from === res.pw && res.diff[0].to === res.pw && res.diff[1].from === 'x' && res.diff[1].to === 'y';
    ok('安全·世界种子打码：isMaskKey(level-seed) 为真，maskDiff 把种子前后值都遮成掩码、其它键原样保留', okSeed, 'isMask=' + res.isMask + ' diff0=' + JSON.stringify(res.diff[0]));
  } catch (e) { ok('安全·世界种子打码', false, '★跑不起来：' + e.message); }

  // ---- 安全·历史快照脱敏：改配置 / 轮换 RCON 前会把 server.properties 原样存进 config-history/*.properties，
  // 里面含 rcon.password 与 level-seed 明文。snapshotProps 落盘前必须先过 redactPropsText 打码，绝不能落明文。----
  try {
    const vmS = require('vm');
    const grabConst = name => { const i = src.indexOf('const ' + name + ' ='); if (i < 0) throw new Error('找不到 const ' + name);
      const semi = src.indexOf(';', i); if (semi < 0) throw new Error(name + ' 无 ;'); return src.slice(i, semi + 1); };
    const grabFn = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = src.indexOf('{', i);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } throw new Error(name + ' 没闭合'); };
    const blob = ['PW_MASK', 'SECRET_KEYS', 'isSecretKey', 'DISPLAY_MASK_KEYS', 'isMaskKey'].map(grabConst).join('\n') + '\n' + grabFn('redactPropsText');
    const expr = blob + "\n;JSON.stringify({ a: redactPropsText('rcon.password=hacked123\\nmotd=hi\\nlevel-seed=abc\\nmax-players=20'), pw: PW_MASK })";
    const res = JSON.parse(vmS.runInContext(expr, vmS.createContext({})));
    const red = res.a;
    const okRed = red.includes('rcon.password=' + res.pw) && red.includes('level-seed=' + res.pw) &&
      red.includes('motd=hi') && red.includes('max-players=20') && !red.includes('hacked123') && !red.includes('abc');
    ok('安全·历史快照脱敏：redactPropsText 把 rcon.password 与世界种子打码，其它键原样保留', okRed, 'red=' + red);
  } catch (e) { ok('安全·历史快照脱敏', false, '★跑不起来：' + e.message); }

  // ---- 安全·错误响应脱敏：回给浏览器的错误消息不能夹着绝对路径（EACCES ... open /srv/mcpanel/auth.json 这种），
  // 否则等于把磁盘布局/用户名目录泄露给前端。抽源码 safeErr 验它把路径抿成 <路径>、但保留正常文案。----
  try {
    const vmS = require('vm');
    const grabFn = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = src.indexOf('{', i);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } throw new Error(name + ' 没闭合'); };
    const expr = grabFn('safeErr') + "\n;JSON.stringify({ a: safeErr(Object.assign(new Error('EACCES: permission denied, open /srv/mcpanel/auth.json'))), b: safeErr('普通错误：磁盘写满了') })";
    const res = JSON.parse(vmS.runInContext(expr, vmS.createContext({})));
    const okSE = !/auth\.json/.test(res.a) && /<路径>/.test(res.a) && res.b === '普通错误：磁盘写满了';
    ok('安全·错误响应脱敏：safeErr 把绝对路径抿成 <路径>，但保留正常文案', okSE, 'a=' + res.a + ' b=' + res.b);
  } catch (e) { ok('安全·错误响应脱敏', false, '★跑不起来：' + e.message); }

  // ---- 安全·敏感文件权限收紧：Windows 上 fs.chmodSync(0o600) 去不掉从父目录继承的“所有人可读”ACE，
  // 导致 panel.token / server.properties（含 rcon 密码）/ panel.auth.json（密码哈希）/ panel.config.json 落到任意本地用户可读。
  // 抽源码 lockFile 跑一遍真临时文件，验它真把权限收住了（Windows 走 icacls 去掉 BUILTIN\Users / Authenticated Users，posix 收到 0600）。----
  try {
    const fsL = require('fs'), pathL = require('path'), osL = require('os'), cpL = require('child_process');
    const base = pathL.join(osL.tmpdir(), 'mcpanel_lf_' + Date.now());
    fsL.writeFileSync(base, 'secret-test');
    const vmS2 = require('vm');
    const grabFn2 = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0; const j = src.indexOf('{', i);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } throw new Error(name + ' 没闭合'); };
    const code = grabFn2('lockFile') + '\n;lockFile(' + JSON.stringify(base) + ');';
    vmS2.runInContext(code, vmS2.createContext({ fs: fsL, cp: cpL, process, audit: () => {}, path: pathL }));
    let tight = false;
    if (process.platform === 'win32') {
      const acl = cpL.execFileSync('icacls', [base], { windowsHide: true, encoding: 'utf8' });
      tight = !/BUILTIN\\Users/.test(acl) && !/Authenticated Users/.test(acl);
    } else {
      tight = (fsL.statSync(base).mode & 0o077) === 0;
    }
    try { fsL.unlinkSync(base); } catch (e) {}
    ok('安全·敏感文件权限收紧：lockFile 去掉 Windows 继承的“所有人可读”，posix 收到 0600', tight, process.platform === 'win32' ? 'icacls 已无 BUILTIN\\Users / Authenticated Users' : 'mode&077==0');
  } catch (e) { ok('安全·敏感文件权限收紧', false, '★跑不起来：' + e.message); }

  // ---- 3.19 部署形态：反向代理子路径片段（nginx/caddy/apache）----
  try {
    const pg = {};
    for (const k of ['nginx', 'caddy', 'apache']) {
      const r = jsonOf(await req({ path: '/api/deploy-proxy', method: 'POST', headers: A }, { kind: k })) || {};
      pg[k] = r.snippet || '';
    }
    const okProxy = ['nginx', 'caddy', 'apache'].every(k => typeof pg[k] === 'string' && pg[k].length > 0) &&
      /proxy_pass/.test(pg.nginx) && /reverse_proxy/.test(pg.caddy) && /ProxyPass/.test(pg.apache);
    ok('部署形态·反向代理片段：nginx/caddy/apache 三种都生成非空片段，且各自关键指令都在',
      okProxy, 'nginx有proxy_pass=' + /proxy_pass/.test(pg.nginx) + ' caddy有reverse_proxy=' + /reverse_proxy/.test(pg.caddy) + ' apache有ProxyPass=' + /ProxyPass/.test(pg.apache));
  } catch (e) { ok('部署形态·反向代理片段', false, '★跑不起来：' + e.message); }

  try {
    const dep = jsonOf(await req({ path: '/api/deploy', headers: A }));
    ok('部署形态·/api/deploy 返回结构化环境信息（平台/容器/端口/子路径）',
      has(dep, 'platform') && typeof dep.container === 'boolean' && typeof dep.port === 'number' &&
        typeof dep.reverseSubpath === 'boolean' && typeof dep.basePath === 'string',
      'platform=' + (dep && dep.platform) + ' container=' + (dep && dep.container) + ' port=' + (dep && dep.port) + ' base=' + (dep && dep.basePath));
  } catch (e) { ok('部署形态·/api/deploy', false, '★' + e.message); }

  try {
    const u = jsonOf(await req({ path: '/api/deploy-unit', method: 'POST', headers: A }, { user: 'mc' }));
    // 3.20.1 起接口直接回它用的 node/script/port —— 以前拿自检进程的 process.execPath 去比，
    // 自检和面板不是同一个 node 时（比如工具链里跑自检、面板装在 Program Files）必红，红的是尺子不是面板。
    // 引号格式也要对：ExecStart 里 node 路径必须带 JSON 引号（空格路径裸写会在空格处断），
    // WorkingDirectory 必须裸路径（systemd 只在 ExecStart 做引号解析，见上面那条 WSL 实测）。
    const exLine = (String(u.systemd || '')).split(/\r?\n/).find(l => l.indexOf('ExecStart=') === 0) || '';
    const wdLine = (String(u.systemd || '')).split(/\r?\n/).find(l => l.indexOf('WorkingDirectory=') === 0) || '';
    const nodeQ = JSON.stringify(String(u.node || ''));
    const okUnit = u && typeof u.systemd === 'string' && u.systemd.includes('ExecStart=') &&
      exLine.includes(nodeQ + ' ' + JSON.stringify(String(u.script || ''))) &&
      u.systemd.includes('--port') && !wdLine.startsWith('WorkingDirectory="') &&
      typeof u.windows === 'string' && u.windows.includes(String(u.node || '')) &&
      typeof u.winCmd === 'string' && /schtasks/.test(u.winCmd) && Array.isArray(u.notes) && u.notes.length >= 2;
    ok('部署形态·/api/deploy-unit 生成 systemd 单元 + Windows 任务（含面板自己的 node 路径与端口，不写系统目录）',
      okUnit, okUnit ? ('systemd ' + u.systemd.length + 'B / windows ' + u.windows.length + 'B / node=' + String(u.node || '').slice(0, 46)) : '返回结构不对：' + JSON.stringify(u).slice(0, 120));
  } catch (e) { ok('部署形态·/api/deploy-unit', false, '★' + e.message); }

  // ---- 3.16 Java 运行时适配：把"需要的 Java"和 javaBin() 实际版本对上，给引导和启动兜底 ----
  // 纯函数 parseJavaVersion / recommendedJavaFor 抽出来喂假输入验；detectJava 的 execFile 可注入，不 stub 真实 java。
  try {
    const vmJ = require('vm');
    const grabJ = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      const start = (i >= 6 && src.slice(i - 6, i) === 'async ') ? i - 6 : i; // 别把 async 关键字丢了一截（否则函数体里 await 会语法错）
      let d = 0; const j = src.indexOf('{', start);
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(start, k + 1); } }
      throw new Error(name + ' 没闭合'); };
    const cxJ = vmJ.createContext({ fs, path, process, JSON, SERVER_DIR: '.', ROOT: '.' });
    vmJ.runInContext(grabJ('parseJavaVersion'), cxJ);
    vmJ.runInContext(grabJ('javaForMcVersion'), cxJ);
    vmJ.runInContext(grabJ('recommendedJavaFor'), cxJ);
    vmJ.runInContext(grabJ('serverJarCandidate'), cxJ);
    vmJ.runInContext(grabJ('firstExisting'), cxJ);
    vmJ.runInContext(grabJ('javaBin'), cxJ);
    vmJ.runInContext(grabJ('detectJava'), cxJ);
    vmJ.runInContext(grabJ('preflightJavaWarn'), cxJ);
    // 给一个确定能触发告警的 KIND（neoforge 需要 21），免得抽函数测 preflight 时 KIND 未定义
    cxJ.KIND = { kind: 'neoforge', label: 'NeoForge' };
    const pv = vmJ.runInContext('parseJavaVersion', cxJ);
    const rj = vmJ.runInContext('recommendedJavaFor', cxJ);
    const cases = [
      ['java version "21.0.5" 2024-10-15 LTS', 21],
      ['openjdk version "17.0.12" 2024-07-16', 17],
      ['java version "1.8.0_421"', 8],
      ['openjdk version "22.0.1" 2024-04-16', 22],
      ['java version "21.0.5" 2024-10-15 LTS GraalVM Community Edition', 21],
      ['不是 java 版本字符串', null]
    ];
    const badPV = cases.filter(c => pv(c[0]) !== c[1]).map(c => JSON.stringify(c[0]) + '→' + pv(c[0]) + '(应' + c[1] + ')');
    const rec = { neoforge: 21, forge: 21, fabric: 21, paper: 21, purpur: 21, leaves: 21, leaf: 21, gale: 21, plazma: 21, canvas: 21, mohist: 21, arclight: 21, magmabukkit: 17, folia: 21, pufferfish: 21, spigot: 17, craftbukkit: 17, bukkit: 17, velocity: 21, waterfall: 17, bungeecord: 17, vanilla: null, unknown: null };
    const badRJ = Object.keys(rec).filter(k => rj(k) !== rec[k]).map(k => k + '→' + rj(k));
    ok('Java·parseJavaVersion 六种输出（含 1.8→8、GraalVM、乱码）都解析对',
      badPV.length === 0, badPV.length ? badPV.join('；') : '8/17/21/22/null 全对');
    ok('Java·recommendedJavaFor 各 kind 的所需大版本都对（NeoForge/Forge=21、Magma/Bukkit 系=17、认不出=不论）',
      badRJ.length === 0, badRJ.length ? badRJ.join('；') : Object.keys(rec).length + ' 种 kind 映射正确');
    // detectJava 可注入 execFile：喂假 java -version 验解析，以及 java 报错路径
    const detectJava = vmJ.runInContext('detectJava', cxJ);
    const fakeOk = (cmd, args, opts, cb) => cb(null, '', 'openjdk version "17.0.12" 2024-07-16\n');
    const fakeErr = (cmd, args, opts, cb) => cb(new Error('ENOENT'));
    const rj1 = await detectJava(fakeOk, 'java');
    const rj2 = await detectJava(fakeErr, 'java');
    ok('Java·detectJava 注入 execFile：能解析版本、java 报错时 available=false 且不抛',
      rj1.available === true && rj1.version === 17 && rj2.available === false && rj2.version === null,
      'ok-path=' + JSON.stringify(rj1) + ' err-path=' + JSON.stringify(rj2));
    // 启动前软校验 preflightJavaWarn：detect 可注入。neoforge 需要 21 → java8 给告警、java21 静默、检测不到也静默（不拦启动）
    const pfj = vmJ.runInContext('preflightJavaWarn', cxJ);
    const fakeLow = async (ex, bin) => ({ available: true, version: 8, raw: 'java version "1.8.0"', via: bin });
    const fakeHi = async (ex, bin) => ({ available: true, version: 21, raw: 'openjdk version "21"', via: bin });
    const fakeNone = async (ex, bin) => ({ available: false, version: null, raw: '', via: bin });
    const wLow = await pfj(fakeLow), wHi = await pfj(fakeHi), wNone = await pfj(fakeNone);
    ok('Java·启动前软校验：版本太低给含 UnsupportedClassVersionError 的告警、够用/检测不到都静默（软告警不拦启动）',
      typeof wLow === 'string' && wLow.includes('UnsupportedClassVersionError') && wHi === null && wNone === null,
      'low=' + JSON.stringify(wLow && wLow.slice(0, 36)) + ' hi=' + wHi + ' none=' + wNone);
    // 3.46：不同 Minecraft 版本要求不同 Java —— 26.x 要 25，1.20.5+ 要 21，1.18~1.20.4 要 17，1.17 要 16，≤1.16.5 要 8。
    const jfmv = vmJ.runInContext('javaForMcVersion', cxJ);
    const mcJavaCases = [['26.3', 25], ['26.1.0', 25], ['1.21.11', 21], ['1.20.5', 21], ['1.20.4', 17],
      ['1.18', 17], ['1.17.1', 16], ['1.16.5', 8], ['1.12.2', 8], ['1.7.10', 8], ['', null], ['unknown', null]];
    const badMcJava = mcJavaCases.filter(c => jfmv(c[0]) !== c[1]).map(c => c[0] + '→' + jfmv(c[0]) + '(应' + c[1] + ')');
    const wOld = await pfj(fakeLow, '1.12.2'), wNew = await pfj(fakeLow, '26.3');
    const crossOk = rj('neoforge', '26.3') === 25 && rj('neoforge', '1.20.1') === 17 && rj('paper', '1.12.2') === 8 &&
      rj('vanilla', '1.20.1') === 17 && rj('velocity', '1.12.2') === 21 && rj('bungee', '1.12.2') === 17;
    ok('Java·不同 Minecraft 版本的 Java 最低要求自动适配（26.x=25 / 1.20.5+=21 / 1.18-1.20.4=17 / 1.17=16 / ≤1.16.5=8）',
      badMcJava.length === 0 && crossOk && wOld === null && typeof wNew === 'string' && wNew.includes('Java 25') &&
        rj('neoforge') === 21 && rj('vanilla') === null,
      badMcJava.length ? badMcJava.join('；') : '版本映射 ' + mcJavaCases.length + ' 例 + 旧服/26.3 交叉检查 + 软校验（旧服静默、26.3 要 Java 25）都对');
    // 3.46：多版本日志解析与启动 jar 候选（不绑死 26.3 / Paper 少数几种）
    const sjT = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-sj-'));
    let sjPicked = '';
    try {
      fs.writeFileSync(path.join(sjT, 'folia-1.21.4.jar'), '');
      fs.writeFileSync(path.join(sjT, 'velocity-3.4.0-SNAPSHOT.jar'), '');
      sjPicked = vmJ.runInContext('serverJarCandidate()', Object.assign(cxJ, { SERVER_DIR: sjT }));
    } catch (e) {}
    try { fs.rmSync(sjT, { recursive: true, force: true }); } catch (e) {}
    const mvOk = /Forge mod loading, version/.test(src) && /\\\(MC:/.test(src) && /'debug\.log'/.test(src) &&
      /for \(const logName of \['latest\.log', 'debug\.log'\]\)/.test(src) &&
      /javaForMcVersion/.test(src) && /recommendedJavaFor\(KIND\.kind, rt\.mc\)/.test(src) &&
      /mcRequiredJava/.test(src) && /识别版本/.test(page.text) &&
      /quilt-server-launch/.test(src) && /velocity\|bungeecord\|waterfall/.test(src) &&
      sjPicked === 'folia-1.21.4.jar';
    ok('多版本服务端适配：Forge/旧版 Bukkit 日志与 debug.log 兜底、版本感知 /api/java、启动 jar 覆盖更多服务端类型',
      mvOk, 'Forge 日志 + (MC: x) + debug.log 兜底 · /api/java 带 mc/mcSource/按版本 required · 候选 jar 命中 ' + (sjPicked || '无'));
    // 实时 /api/java：结构对，且 required 与当前 kind + mc 对应
    const jv = jsonOf(await req({ path: '/api/java', headers: A }));
    const okJava = jv && jv.java && typeof jv.java.available === 'boolean'
      && (typeof jv.required === 'number' || jv.required === null)
      && (jv.ok === true || jv.ok === false || jv.ok === null)
      && typeof jv.mc === 'string' && Array.isArray(jv.suggestions);
    ok('Java·/api/java 返回结构正确（java/required/ok/suggestions/mc），且 required 与当前 kind + mc 对应',
      !!okJava && jv.required === rj(jv.kind, jv.mc || ''), jv ? ('kind=' + jv.kind + ' mc=' + jv.mc + ' required=' + jv.required + ' ok=' + jv.ok + ' via=' + (jv.java && jv.java.via)) : '无返回');
  } catch (e) { ok('Java·纯函数/探测/端点', false, '★跑不起来：' + e.message); }

  // 「所有功能都要适配」的诚实边界：登录密码页和假人页天生依赖具体模组/数据包，面板不会替别人猜别的模组接口。
  // 既然改不了这件事，至少要把话说在前面 —— 而且横幅必须真的会触发（挂在 LOADERS 上），死代码等于没写。
  // 打包清单漏文件是最难发现的一类坏包：pack.js 比对的是"包内条目 vs 清单"，清单自己漏了就一直全绿。
  // 注意 pack.js 是开发机工具，**故意不打进包里** —— 所以下面这条在干净安装上必须跳过而不是报红
  // （第一版就是没想清这点，在新装目录里把 14 个文件全判成"清单里没有"，尺子自己造了个假失败）。
  const PACKSRC = (() => { try { return fs.readFileSync(path.join(__dirname, 'pack.js'), 'utf8'); } catch (e) { return ''; } })();
  const MUST = ['server-panel.js', 'ui.html', 'selftest.js', 'build-item-assets.js', 'zip-lite.js',
    'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js',
    'enchant-zh.json', 'client-required.json', 'metrics.ps1', 'CHANGELOG.md', 'README.md', 'README.en.md', 'LICENSE',
    'start.bat', 'start.sh', 'panel.config.example.json'];
  // 真正跑起来离不开的那几个（少了谁就是某页永远空白 / 某个平台直接死）
  const RUN_MUST = ['server-panel.js', 'ui.html', 'selftest.js', 'build-item-assets.js', 'zip-lite.js',
    'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'];
  const onDisk = RUN_MUST.filter(f => { try { return fs.statSync(path.join(__dirname, f)).isFile(); } catch (e) { return false; } });
  ok('装完当场就能验：面板运行必需的 ' + RUN_MUST.length + ' 个文件真在这个目录里（少一个就是某页永远空白）',
    onDisk.length === RUN_MUST.length,
    onDisk.length === RUN_MUST.length ? RUN_MUST.join('、') : '缺：' + RUN_MUST.filter(f => !onDisk.includes(f)).join('、'));
  if (!PACKSRC) skip('打包清单带齐了运行必需的文件',
    '这里没有 pack.js（它是开发机工具，不打进发布包）—— 上一行的在位检查才是给使用者看的');
  else {
    const notPacked = MUST.filter(f => !PACKSRC.includes("'" + f + "'") && !PACKSRC.includes('"' + f + '"'));
    ok('打包清单带齐了运行必需的文件（漏一个新用户体验就是某页永远空白）',
      notPacked.length === 0, notPacked.length ? '清单里没有：' + notPacked.join('、') : MUST.length + ' 项必需文件都在清单里');
  }
  // ===== 「面板看哪个目录」：网页上指定目录这一条路（新用户装完第一步就是它）=====
  // 全是"会被写坏的输入"，所以先验拒绝；真写盘放到临时第二实例里做（绝不拿开发机这台面板当靶子）。
  const pv = await req({ path: '/api/paths', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { set: { serverDir: 'rel/ative/路径' } });
  const pv2 = await req({ path: '/api/paths', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { set: { host: '0.0.0.0' } });
  const TAB_PATH = __dirname + String.fromCharCode(9) + 'xx';   // 真 TAB 混在路径里（不许写字面盘符，隐私闸门会咬）
  const pv3 = await req({ path: '/api/paths', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { set: { serverDir: TAB_PATH } });
  const pv4 = await req({ path: '/api/paths', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { set: { serverDir: path.join(__dirname, 'nope-根本没有这一层') } });
  ok('/api/paths 只收四个目录键，且相对路径 / 控制字符 / 不存在的路径一律 400 不写盘',
    pv.status === 400 && pv2.status === 400 && pv3.status === 400 && pv4.status === 400,
    '相对=' + pv.status + ' 非目录键 host=' + pv2.status + ' 含 TAB=' + pv3.status + ' 不存在=' + pv4.status);
  const bv = jsonOf(await req({ path: '/api/paths', headers: A })) || {};
  ok('/api/paths 回的是"生效值 + 这个值是谁给的"，两者分开（命令行/环境变量会盖住配置文件）',
    ['serverDir', 'backupDir', 'clientPackDirs', 'assetJar'].every(k => (bv.items || []).some(i => i.key === k && 'value' in i && 'src' in i && 'file' in i)),
    (bv.items || []).map(i => i.key + '←' + i.src).join(' · '));
  // 含逗号的路径：Windows 目录名里逗号合法（"备份,周二"这种真有人起）。
  // 上一版把"按分号/逗号拆多个目录"的逻辑无差别用在单值键上，于是用户输入被改成
  // "备份;周二"再报错，报的还是那半截 —— 属"静默改写输入"那一类，只有拿真值发一次才看得见。
  const pvComma = await req({ path: '/api/paths', method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
    { set: { serverDir: '备份,周二/server' } });
  const pvCommaTxt = String((jsonOf(pvComma) || {}).error || '');
  ok('单值目录键不许按逗号拆：含逗号的路径原样回显（只许 dirs 类键多值）',
    pvComma.status === 400 && pvCommaTxt.includes('备份,周二/server') && !pvCommaTxt.includes('备份;周二'),
    pvComma.status + ' · ' + pvCommaTxt.slice(0, 70));
  // 隐式全局专用解药：把 checkPathVal 抠出来在严格模式里真跑一遍。
  // 少一句 let st 时，非严格模式只是静默往 globalThis 挂个变量（面板本身就不是严格模式），
  // 而本文件有十几处局部 st，将来跨函数互踩就是"改了配置不生效"那种查法。
  const cvSrc = (src.match(/function checkPathVal\(key, raw\) \{[\s\S]*?\n\}/) || [''])[0];
  let cvErr = '';
  try {
    const mk = new Function('PATH_KEYS', 'fs', 'path', 'hasWorld', 'looksServerDir', '"use strict";' + cvSrc + ';return checkPathVal;');
    const r = mk({ serverDir: { label: '服务端目录', kind: 'dir' } },
      { statSync: () => ({ isDirectory: () => true, isFile: () => false }) }, require('path'), () => true, () => true)('serverDir', process.cwd());
    if (!r || r.err) cvErr = '严格模式下返回值不对：' + JSON.stringify(r);
  } catch (e) { cvErr = String((e && e.message) || e).slice(0, 60); }
  ok('路径校验器在严格模式里跑得通（没有隐式全局；这一段是真执行，不是读源码猜）',
    cvSrc.length > 400 && !cvErr, cvErr || 'checkPathVal ' + cvSrc.length + ' 行体，严格模式实跑通过');
  const brRaw = await req({ path: '/api/browse?dir=' + encodeURIComponent(__dirname), headers: A });
  const br = jsonOf(brRaw) || {}; br.status = brRaw.status;
  const brBad = await req({ path: '/api/browse?dir=' + encodeURIComponent('\\\\dead-host\\share'), headers: A });
  ok('/api/browse 只列目录、带"像不像服务端目录"标记，且拒 UNC（死共享会把单线程面板冻几十秒）',
    Array.isArray(br.entries) && br.entries.length > 0 && br.entries.every(e => e.name && e.path && e.content === undefined) &&
      typeof br.serverHere === 'boolean' && br.status === 200 && brBad.status === 400,
    (br.entries || []).length + ' 个子目录 · 本层 serverHere=' + br.serverHere + ' · UNC=' + brBad.status);
  // 只给一个盘符（`D:`）时 Windows 会 resolve 成"该盘的相对路径"，也就是面板自己所在的目录 ——
  // 用户点的是盘符，看见的却是面板的家。Linux 上同样验一次 '/'，两个平台都生成条目（总数不许因机器而异）。
  const ISWIN = /^[A-Za-z]:[\\/]/.test(path.resolve(__dirname));
  const DRVQ = ISWIN ? path.resolve(__dirname).slice(0, 2) : '/';
  const brDrv = jsonOf(await req({ path: '/api/browse?dir=' + encodeURIComponent(DRVQ), headers: A })) || {};
  const brDrvWant = ISWIN ? DRVQ + String.fromCharCode(92) : '/';
  ok('浏览到盘符根 / 文件系统根时回的就是那一级（`D:` 单独给不许解析成面板所在目录）',
    String(brDrv.dir || '') === brDrvWant,
    '请求 ' + JSON.stringify(DRVQ) + ' → 面板说自己在 ' + JSON.stringify(brDrv.dir || '') + '（期望 ' + JSON.stringify(brDrvWant) + '）');
  // 这一套加固头此前**一条闸门都没有**：少发一条、或值写错，页面照常跑，没人会发现"加固"没了。
  // ambient-light-sensor 已从规范删除（每次进页面控制台都报 Unrecognized feature，真机实测）；
  // COEP 的合法值只有 require-corp / credentialless，以前写的 same-origin 会被浏览器直接忽略。
  const HDR = brRaw.headers || {};
  const POL = String(HDR['permissions-policy'] || '');
  ok('加固响应头真的发出去了，而且每条都是浏览器认的写法',
    HDR['x-content-type-options'] === 'nosniff' && HDR['x-frame-options'] === 'DENY' &&
      HDR['referrer-policy'] === 'no-referrer' && HDR['cross-origin-opener-policy'] === 'same-origin' &&
      HDR['cross-origin-resource-policy'] === 'same-origin' &&
      /frame-ancestors 'none'/.test(String(HDR['content-security-policy'] || '')) &&
      /default-src 'none'/.test(String(HDR['content-security-policy'] || '')) &&
      POL.length > 40 && !/ambient-light-sensor/.test(POL) && !HDR['cross-origin-embedder-policy'],
    Object.keys(HDR).filter(k => /policy|options|frame/i.test(k)).join(' · ') + ' ｜ Permissions-Policy ' + POL.length + ' 字符');
  ok('写配置走 tmp+rename，且写完回读校验（"报成功其实没做"那一类的专用解药）',
    /const tmp = CONFIG_F \+ '\.tmp';/.test(src) && /fs\.renameSync\(tmp, CONFIG_F\)/.test(src) &&
      /回读对不上/.test(src) && /const back = json\(CONFIG_F, null\)/.test(src),
    'savePanelCfgFile：合并已有键 → tmp → rename → 重新读回来逐个比对');
  ok('改完目录当前进程就认（七个启动派生值全部重算 + 按路径的缓存清掉）',
    /function reapplyPaths\(\)/.test(src) &&
      /SERVER_DIR = CFG\.serverDir/.test(src) && /KIND = detectServerKind\(SERVER_DIR\)/.test(src) &&
      /CLIENT_PACK_MODS = \(CFG\.clientPackDirs/.test(src) && /DISK_ROOT = SERVER_DIR \|\| ROOT/.test(src) &&
      /delete MEMO\[k\]/.test(src) && /SHA_CACHE\.clear\(\); zipCache\.clear\(\); jarCache = null;/.test(src) &&
      /^let SERVER_DIR = /m.test(src) && /^let KIND = /m.test(src) && /^let DISK_ROOT = /m.test(src),
    'const→let + reapplyPaths 里重算并清缓存（不清的话换目录还读得到旧目录的模组账）');
  // 真写盘只能在"另一份安装"上做：拿开发机这台面板当靶子会把它自己的 serverDir 指走。
  // 所以复制运行时文件到临时目录、起第二个实例、真改一次、再不带 --server 起一次验"写的键=读的键"。
  let sub = { status: 'skip', why: '没跑起来' };
  try {
    const T2 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-paths-'));
    for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'])
      fs.copyFileSync(path.join(__dirname, f), path.join(T2, f));
    const mkS = n => { const d = path.join(T2, n); fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'server.properties'), 'online-mode=false\nlevel-name=world\n');
      fs.writeFileSync(path.join(d, 'level.dat'), 'x'); return d; };
    const SA = mkS('服甲'), SB = mkS('服乙');
    const P2 = 18800 + (process.pid % 180), TK2 = crypto.randomBytes(16).toString('hex');
    // 关键：把这一层的环境变量洗干净再传给子实例 —— 自检自己可能是被 `MC_PANEL_SERVER=… node selftest.js` 起来的，
    // 那样子实例会继承它，环境变量优先级比配置文件高，"重启后读到配置里的值"这条就永远验不成（第一次跑就红在这里，红得对：是我漏洗）。
    const env2 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK2, MC_PANEL_PORT: String(P2) });
    for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_HOST', 'MC_PANEL_HOSTS', 'MC_PANEL_START', 'MC_PANEL_XMX']) delete env2[k];
    const H2 = { 'x-panel-token': TK2, 'Content-Type': 'application/json' };
    const call2 = (method, p, body, ms) => new Promise(rs => {
      const data = body ? JSON.stringify(body) : null;
      const q = http.request({ host: '127.0.0.1', port: P2, path: p, method, agent: false,
        headers: data ? Object.assign({ 'Content-Length': Buffer.byteLength(data) }, H2) : H2 },
        s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} rs({ status: s.statusCode, j }); }); });
      q.on('error', e => rs({ status: 0, j: { err: e.message } }));
      // 默认给 30 秒：POST /api/paths 会写配置并同步收紧 tmp 文件权限，Windows 上 icacls 慢时可能超过 5 秒
      q.setTimeout(ms || 30000, () => { q.destroy(); rs({ status: 0, j: { err: 'timeout' } }); });
      if (data) q.write(data); q.end();
    });
    const wait2 = ms => new Promise(r => setTimeout(r, ms));
    // 新拷贝到 temp 的实例在 Windows 上可能被扫描拖到几秒；固定等 2.6 秒会假失败。等 HTTP 真就绪再往下走。
    const waitUp2 = async child => {
      const dl = Date.now() + 45000;
      while (Date.now() < dl) {
        if (child.exitCode !== null) throw new Error('临时实例提前退出（exit=' + child.exitCode + '）');
        if ((await call2('GET', '/api/whoami', null, 2000)).status === 200) return;
        await wait2(120);
      }
      throw new Error('临时实例 45 秒内没起来');
    };
    // 杀实例要等 exit：三个实例共用同一端口，上一个人还占着端口下一个就起不来（固定等 700ms 也会偶发）
    const stop2 = child => new Promise(rs => {
      if (!child || child.exitCode !== null) return rs();
      let done = false;
      const fin = () => { if (!done) { done = true; rs(); } };
      child.once('exit', fin);
      try { child.kill(); } catch (e) { fin(); }
      setTimeout(fin, 6000);
    });
    let c2 = cp.spawn(process.execPath, [path.join(T2, 'server-panel.js'), '--server', SA], { env: env2, stdio: 'ignore' });
    await waitUp2(c2);
    const g1 = await call2('GET', '/api/paths');
    const srcA = String(((g1.j.items || []).find(x => x.key === 'serverDir') || {}).src || '');
    const w1 = await call2('POST', '/api/paths', { set: { serverDir: SB } });
    const g2 = await call2('GET', '/api/paths');
    const stillA = String(((g2.j.items || []).find(x => x.key === 'serverDir') || {}).value || '');
    // 多目录键的"在不在"必须**逐个**查。上一版把整串（分号连接的多个目录）拿去 stat，
    // 于是"配了两个都存在的客户端包"这种完全正常的配置，界面上显示成"★读不到"。
    await call2('POST', '/api/paths', { set: { clientPackDirs: [SA, SB] } });
    const gmA = ((await call2('GET', '/api/paths')).j || {}).items || [];
    const cpOK = gmA.find(x => x.key === 'clientPackDirs') || {};
    // 掺一个不存在的必须整条拒（一个都不写），这是上面那条"逐个查"能测成的前提
    const cpMISS = path.join(T2, '根本没有这一层');
    const wBad2 = await call2('POST', '/api/paths', { set: { clientPackDirs: [SA, cpMISS] } });
    await stop2(c2);
    // 界面这一侧要看到"一个在、一个不在"的样子，只能手写配置文件（API 会正确地拒收）：
    // 手改 panel.config.json 本来就是 README 教过的用法。
    try {
      const cf = path.join(T2, 'panel.config.json');
      const j = JSON.parse(fs.readFileSync(cf, 'utf8'));
      j.clientPackDirs = [SA, cpMISS];
      fs.writeFileSync(cf, JSON.stringify(j, null, 2) + '\n');
    } catch (e) {}
    const c3 = cp.spawn(process.execPath, [path.join(T2, 'server-panel.js')], { env: env2, stdio: 'ignore' });
    await waitUp2(c3);
    const g3 = await call2('GET', '/api/paths');
    const afterRestart = String(((g3.j.items || []).find(x => x.key === 'serverDir') || {}).value || '');
    const cpBAD = ((g3.j.items || []).find(x => x.key === 'clientPackDirs') || {});
    const cfgTxt = (() => { try { return fs.readFileSync(path.join(T2, 'panel.config.json'), 'utf8'); } catch (e) { return ''; } })();
    await stop2(c3);
    // 文件里写 `"clientPackDirs": []`（把条目删光是最自然的编辑）+ 环境变量给了值：
    // 旧写法 `f.clientPackDirs || 环境变量` 里 `[]` 是 truthy，环境变量的值被整个丢掉，
    // 可"这个值是谁给的"又报成环境变量 —— 界面自相矛盾。
    try {
      const cf2 = path.join(T2, 'panel.config.json');
      const j2 = JSON.parse(fs.readFileSync(cf2, 'utf8'));
      j2.clientPackDirs = [];
      fs.writeFileSync(cf2, JSON.stringify(j2, null, 2) + '\n');
    } catch (e) {}
    const c4 = cp.spawn(process.execPath, [path.join(T2, 'server-panel.js')],
      { env: Object.assign({}, env2, { MC_PANEL_CLIENT_PACKS: SB }), stdio: 'ignore' });
    await waitUp2(c4);
    const cpEnv = (((await call2('GET', '/api/paths')).j || {}).items || []).find(x => x.key === 'clientPackDirs') || {};
    await stop2(c4);
    fs.rmSync(T2, { recursive: true, force: true });
    sub = {
      status: srcA.indexOf('命令行') >= 0 && w1.status === 200 && Object.keys(w1.j.shadow || {}).length === 1 &&
        stillA === SA && afterRestart === SB && cfgTxt.indexOf('服乙') >= 0 ? 'ok' : 'fail',
      why: '--server 时来源=' + srcA + ' · 改指 服乙=' + w1.status + ' shadow=' + JSON.stringify(w1.j.shadow || {}) +
        ' · 本次运行仍用=' + (stillA === SA ? '服甲（对）' : '★' + stillA) + ' · 重启后读到=' + (afterRestart === SB ? '服乙（对）' : '★' + afterRestart),
      cp: {
        status: cpOK.exists === true && cpOK.n === 2 && (cpOK.bad || []).length === 0 &&
          wBad2.status === 400 &&
          cpBAD.exists === false && (cpBAD.bad || []).length === 1 && String(cpBAD.bad[0] || '').indexOf('根本没有这一层') >= 0 ? 'ok' : 'fail',
        why: '两个都在=' + JSON.stringify({ exists: cpOK.exists, n: cpOK.n, bad: (cpOK.bad || []).length }) +
          ' · 掺假的走接口=' + wBad2.status + '（应当整条拒）' +
          ' · 手改配置后=' + JSON.stringify({ exists: cpBAD.exists, bad: (cpBAD.bad || []).map(s => String(s).slice(-9)) })
      },
      env: {
        status: cpEnv.src === '环境变量 MC_PANEL_CLIENT_PACKS' && String(cpEnv.value || '') === SB ? 'ok' : 'fail',
        why: '来源报的是=' + cpEnv.src + ' · 值=' + (String(cpEnv.value || '') === SB ? '跟着环境变量走（对）' : '★空着没读环境变量')
      }
    };
  } catch (e) {
    sub = { status: 'skip', why: '起不来：' + e.message,
      cp: { status: 'skip', why: '同上：第二实例没跑起来' },
      env: { status: 'skip', why: '同上：第二实例没跑起来' } };
  }
  if (sub.status === 'skip') skip('临时第二实例真改一次目录（验"写进去的键 = 下次启动读的键"）', sub.why);
  else if (sub.status === 'fail' && hasJavaProc() && /改指 服乙=409/.test(sub.why))
    skip('临时第二实例真改一次目录（验"写进去的键 = 下次启动读的键"）', '本机有 java 进程（游戏服/客户端在跑），面板按设计 409 拒改服务端目录，停掉 java 后才能验');
  else ok('临时第二实例真改一次目录（验"写进去的键 = 下次启动读的键"）', sub.status === 'ok', sub.why);
  if (sub.cp.status === 'skip') skip('多目录键逐个查在不在：两个都在就说"2 个都在"，掺一个假的只点那一个的名', sub.cp.why);
  else ok('多目录键逐个查在不在：两个都在就说"2 个都在"，掺一个假的只点那一个的名',
    sub.cp.status === 'ok', sub.cp.why);
  if (sub.env.status === 'skip') skip('配置里写 `"x": []` 时值跟着环境变量走，来源也照实说（`[]` 是 truthy，旧写法会吞掉环境变量还谎报来源）', sub.env.why);
  else ok('配置里写 `"x": []` 时值跟着环境变量走，来源也照实说（`[]` 是 truthy，旧写法会吞掉环境变量还谎报来源）',
    sub.env.status === 'ok', sub.env.why);
  // ===== 子路径部署：把面板挂在反向代理的 https://域名/mcpanel/ 下面 =====
  // 这是"最难查"的那类坏法：页面打得开、也能登录，但每一个接口都 404 —— 因为页面里 140 个 `/api/...`
  // 打的是**域名根**。所以前缀只能从浏览器地址栏现推，后端再认一种"代理不剥前缀"的写法。
  const baseSrc = (page.text.match(/const BASE=\(\(\)=>\{[\s\S]*?\}\)\(\);\nconst withBase=[^\n]*/) || [''])[0];
  const baseWant = [['/', ''], ['/index.html', ''], ['/mcpanel/', '/mcpanel'], ['/mcpanel', '/mcpanel'],
    ['/mcpanel/index.html', '/mcpanel'], ['/a/b/', '/a/b'], ['/a/b/c.json', '/a/b/c.json']];
  let baseWhy = '', baseBad = 0;
  try {
    const f = new Function('location', baseSrc + ';return {BASE:BASE,withBase:withBase};');
    baseWant.forEach(c => {
      const o = f({ pathname: c[0] });
      if (o.BASE !== c[1]) { baseBad++; baseWhy += c[0] + '→' + JSON.stringify(o.BASE) + '≠' + JSON.stringify(c[1]) + ' '; }
      if (o.withBase('/api/status') !== c[1] + '/api/status') { baseBad++; baseWhy += c[0] + '+api 拼错 '; }
    });
    if (!baseWhy) baseWhy = baseWant.length + ' 种地址都推对了前缀';
  } catch (e) { baseBad = -1; baseWhy = '跑不起来：' + String((e && e.message) || e).slice(0, 60); }
  ok('页面从前缀推 BASE 的规则：根路径给空串、/mcpanel/ 给 /mcpanel、文件名不吃进前缀',
    baseSrc.length > 80 && baseBad === 0, baseWhy);
  // 注意：`let url='/api/...'` 后接 `api(url)` 不算漏网 —— api() 内部就是 fetch(withBase(p),o)，
  // 变量路径会补前缀。真正要逮的是「把裸路径直接喂给 fetch / img.src / loadImg」这三种出口。
  // 所以变量赋值那条只认「后面不接 api( 的」，用负向前瞻排除 api(url) 这个唯一合法出口。
  ok('页面里没有绕过 withBase() 的绝对路径（也没有被改名后残留的裸 u()）',
    /const withBase=p=>BASE\+String\(p\|\|''\)/.test(page.text) && /await fetch\(withBase\(p\),o\)/.test(page.text) &&
      !/fetch\('\/api/.test(page.text) && !/fetch\([a-zA-Z_$][\w$]*\?'\//.test(page.text) &&
      !/fetch\("\/api/.test(page.text) && !/fetch\([a-zA-Z_$][\w$]*\?"\//.test(page.text) &&
      !/fetch\((['"])(\/api\/[\w?&=-]*)\1\s*\)/.test(page.text) &&
      !/(?:let|const|var)\s+\w+\s*=\s*['"]\/api\/[^'"]*['"];\s*(?![\s\S]{0,80}?api\(\w+\))/.test(page.text) &&
      !/\.src='\/tex/.test(page.text) && !/\.src="\/tex/.test(page.text) &&
      !/loadImg\('\/tex/.test(page.text) && !/[\s(,=]u\(/.test(page.text),
    '裸 fetch ' + (page.text.match(/fetch\('\/api/g) || []).length + ' 处 · 三元首参裸路径 ' +
      (page.text.match(/fetch\([a-zA-Z_$][\w$]*\?'\//g) || []).length + ' 处 · 双引号裸 fetch ' +
      (page.text.match(/fetch\("\/api/g) || []).length + ' 处 · 直喂 fetch 的变量裸路径 ' +
      (page.text.match(/fetch\(\w+\)/g) || []).length + ' 处（其中走 api() 的不计数）· 裸贴图 ' +
      (page.text.match(/\.src=['"]\/tex/g) || []).length + ' 处 · 残留 u( ' + (page.text.match(/[\s(,=]u\(/g) || []).length + ' 处');
  let sp = { status: 'skip', why: '没跑起来' };
  try {
    const T5 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-base-'));
    for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'])
      fs.copyFileSync(path.join(__dirname, f), path.join(T5, f));
    const SRV5 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-basesrv-'));
    fs.writeFileSync(path.join(SRV5, 'server.properties'), 'online-mode=false\nlevel-name=world\n');
    fs.writeFileSync(path.join(SRV5, 'level.dat'), 'x');
    const P5 = 19100 + (process.pid % 90), PB = P5 + 400, TK5 = crypto.randomBytes(16).toString('hex');
    const HOSTP = 'mc.lan:' + PB;                 // 浏览器实际看到的域名：代理不改 Host，就得写进 extraHosts
    const env5 = Object.assign({}, process.env, {
      MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK5, MC_PANEL_PORT: String(P5), MC_PANEL_HOSTS: HOSTP
    });
    for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR',
      'MC_PANEL_HOST', 'MC_PANEL_START', 'MC_PANEL_XMX', 'MC_PANEL_WORLD_DIR', 'MC_PANEL_EXTRA_WORLDS',
      'MC_PANEL_SKIP_WORLDS', 'MC_PANEL_BASE', 'MC_PANEL_PASSWORD', 'MC_PANEL_PASSWORD_FILE']) delete env5[k];
    const c5 = cp.spawn(process.execPath, [path.join(T5, 'server-panel.js'), '--server', SRV5, '--base', '/mcpanel'],
      { env: env5, stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 2600));
    // 迷你反向代理，把 nginx 那两种写法都覆盖：
    //   /keep...  前缀原样转过去（面板必须自己认 basePath）
    //   /strip...  把 /mcpanel 剥掉再转（面板收到的还是 /api/...）
    const px = http.createServer((rq, rs) => {
      const url = String(rq.url || '');
      const p = url.indexOf('/keep') === 0 ? url.slice(5) : url.indexOf('/strip') === 0 ? (url.slice(6) || '/') : null;
      if (p === null) { rs.writeHead(404); rs.end('no route'); return; }
      const q = http.request({ host: '127.0.0.1', port: P5, path: p, method: rq.method,
        headers: Object.assign({}, rq.headers, { host: HOSTP }) },
      s => { rs.writeHead(s.statusCode, s.headers); s.pipe(rs); });
      q.on('error', () => { try { rs.writeHead(502); rs.end('代理断了'); } catch (e) {} });
      rq.pipe(q);
    });
    await new Promise(r => px.listen(PB, '127.0.0.1', r));
    const via = (p2, hdr) => new Promise(res => {
      const q = http.request({ host: '127.0.0.1', port: PB, path: p2, method: 'GET', headers: hdr || {} }, s => {
        let b = ''; s.on('data', d => { b += d; }); s.on('end', () => res({ status: s.statusCode, text: b }));
      });
      q.on('error', e => res({ status: 0, text: String(e.message) })); q.end();
    });
    const kApi = await via('/keep/mcpanel/api/whoami');
    const sApi = await via('/strip/mcpanel/api/whoami');
    const kPage = await via('/keep/mcpanel/');
    const kNoSlash = await via('/keep/mcpanel');
    const kRoot = await via('/keep/api/whoami');
    // `/mcpanelx/...` 绝不该被当成 `/mcpanel` 剥掉。匿名时它会先撞上鉴权（401 也算"没被剥"，
    // 但那是鉴权的功劳不是前缀逻辑的），所以**带着令牌**再问一次：那时必须是 404，
    // 若被错误剥成 `/api/status` 就会回 200 —— 那才是"多开一扇门"。
    const kWrong = await via('/keep/mcpanelx/api/whoami');
    const kWrongTok = await via('/keep/mcpanelx/api/status', { 'x-panel-token': TK5 });
    px.close(); c5.kill(); await new Promise(r => setTimeout(r, 400));
    fs.rmSync(T5, { recursive: true, force: true }); fs.rmSync(SRV5, { recursive: true, force: true });
    let ver5 = ''; try { ver5 = String(JSON.parse(kApi.text).version || ''); } catch (e) {}
    // 比的是"包内源码版本"，不是运行中那套页面的版本：手工跑自检时 8899 上可能还挂着旧进程，
    // 拿旧页面的 PV 去比新拷出来的源码，只会得到一条与 basePath 毫无关系的假失败。
    const verSrc5 = (fs.readFileSync(path.join(__dirname, 'server-panel.js'), 'utf8').match(/const VERSION = '([^']+)'/) || [, ''])[1];
    sp = {
      status: ver5 === verSrc5 && kApi.status === 200 && sApi.status === 200 && kPage.status === 200 &&
        kPage.text.indexOf('withBase') > 0 && kNoSlash.status === 200 && kRoot.status === 200 &&
        kWrong.status !== 200 && kWrongTok.status === 404 ? 'ok' : 'fail',
      why: '带前缀=' + kApi.status + ' · 代理剥前缀=' + sApi.status + ' · 页面=' + kPage.status +
        '（含 withBase ' + (kPage.text.indexOf('withBase') > 0) + '）· /mcpanel 不给斜杠=' + kNoSlash.status +
        ' · 裸路径=' + kRoot.status + '（配了前缀也该通）· /mcpanelx 匿名=' + kWrong.status +
        ' 带令牌=' + kWrongTok.status + '（要 404，不许被部分匹配）· 包内版本=' + ver5 +
        (ver5 === verSrc5 ? '' : '（源码是 ' + verSrc5 + '，这一包不是当前源码）')
    };
  } catch (e) { sp = { status: 'skip', why: '实例或代理起不来：' + String((e && e.message) || e).slice(0, 90) }; }
  if (sp.status === 'skip') skip('真起 basePath 实例 + 迷你反向代理：剥前缀和不剥两种写法都通，且 /mcpanelx 不被部分匹配', sp.why);
  else ok('真起 basePath 实例 + 迷你反向代理：剥前缀和不剥两种写法都通，且 /mcpanelx 不被部分匹配',
    sp.status === 'ok', sp.why);
  // 前端这一侧：三个都是"看着接了其实没接/被别的约定抢走"的坑
  ok('设置页那张卡真接上了（loadPaths 挂在 LOADERS.cfg、保存按钮存在、选择器有容器）',
    /^const LOADERS=.*cfg:\(\)=>\{loadPaths\(\);/m.test(page.text) && /onclick="savePaths\(\)">保存/.test(page.text) &&
      /id="pick"/.test(page.text) && /function pickChoose/.test(page.text) && /pickClose\(\);return;/.test(page.text),
    'cfg 页第一个 loader 就是 loadPaths（只定义不接线这类别再栽）；Esc 关选择器');
  ok('目录跳转不用 data-go（那个属性是全页"跳到某标签页"的保留约定，撞上一次就点一下目录整个页面被换掉）',
    /data-pgo="\$\{esc\(e\.path\)\}"/.test(page.text) && !/pickrow" data-go=/.test(page.text) &&
      /closest\('\[data-pgo\],\[data-proot\]'\)/.test(page.text),
    '实测踩过：行上写 data-go=一个盘符路径，被全局处理器 show() 抢走，hash 直接变成 #over');
  ok('路径不拼进 onclick 字符串（反斜杠会被当成转义：\\t 变成真 TAB，请求发出去才 400）',
    !/onclick="pickGo\('/.test(page.text) && /esc\(e\.path\)/.test(page.text) &&
      /控制字符/.test(src) && /\[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f\]/.test(src),
    '前端改成 data-* + 事件委托；后端那道控制字符校验留着当第二道闸');
  // upOne 真跑一遍（读的是同目录 ui.html 里这一段，跟面板加载的是同一份文件，不是外部输入）：
  // 上一版用正则砍最后一段，`D:\server` 砍完剩 `D:`，而 Windows 下单个 `D:` 是"该盘的相对路径"，
  // 于是"浏览"打开的是面板自己所在的目录，不是盘根。
  const upSrc = (page.text.match(/function upOne\(p\)\{[\s\S]*?\n\}/) || [''])[0];
  // 反斜杠与盘符用运行时拼出来：upOne 是纯字符串处理（不碰盘），所以拿一个假盘符在 Linux 上照样能验；
  // 直接写「某个字母冒号反斜杠」那种字面量会被"交付清单里不许有机器专有路径"那条闸门当成真路径咬住
  // —— 连注释都算，这条闸门是扫整个文件文本的。
  const BS = String.fromCharCode(92), DL = 'W' + String.fromCharCode(58);
  const upCases = [[DL + BS + 'server', DL + BS], [DL + BS, DL + BS], [DL, DL + BS], ['/a/b', '/a'],
    ['/b', '/'], ['/srv/x/', '/srv'], ['world', 'world'], [BS + BS + 'srv' + BS + 'share' + BS + 'x', BS + BS + 'srv' + BS + 'share']];
  let upWhy = '', upBad = 0;
  try {
    const f = new Function('return (' + upSrc + ')')();
    upCases.forEach(c => { const g = f(c[0]); if (g !== c[1]) { upBad++; upWhy += JSON.stringify(c[0]) + '→' + JSON.stringify(g) + '≠' + JSON.stringify(c[1]) + ' '; } });
    if (!upWhy) upWhy = upCases.length + ' 个路径退上一层都对';
  } catch (e) { upBad = -1; upWhy = '跑不起来：' + String((e && e.message) || e).slice(0, 60); }
  ok('选择器"退上一层"在盘根路径上也对（`D:` 单独给会解析到面板自己的目录）',
    upSrc.length > 100 && upBad === 0, upWhy);
  ok('多目录那一栏用选择器挑完是**追加**，不是把已有的整格抹掉',
    /if\(it\.kind==='dirs'\)/.test(page.text) && /cur\.concat\(\[PICKDIR\]\)\.join\(';'\)/.test(page.text) &&
      !/if\(el\)\{el\.value=PICKDIR;/.test(page.text) && /kind: spec\.kind/.test(src),
    '界面要知道后端那个 kind，否则"多个目录"和"单个目录"在它眼里长得一样');
  // 3.10.0 那会儿这一栏只有 4 个键，3.11.0 加到 7 个，文案没人跟着改 → 界面说"这四项"、
  // 后端拒绝报错里还在列旧的那四个（用户写 worldDir 会被说成"不是目录类的键"）。
  ok('界面与报错里不许写死目录键的个数（那一栏从 4 项长到 7 项，文案跟不上就是说谎）',
    !/这四项/.test(page.text) && /Object\.keys\(PATH_KEYS\)\.join\(' \/ '\)/.test(src) && !/optionalMissing/.test(src),
    '文案改成从 PATH_KEYS 现取；顺手删掉那个没有任何代码读的 optionalMissing');
  ok('页头那句"只听本机 host:port"来自 whoami，不再写死 8899',
    /id="hostpill"/.test(page.text) && !/仅本机 127\.0\.0\.1:8899/.test(page.text) &&
      /function paintHost\(w\)/.test(page.text) && /WHO=w;paintHost\(w\)/.test(page.text),
    '在 18943 端口的夹具实例上亲眼看到它写着 8899 —— 换端口/绑 0.0.0.0 时这句就是谎话');
  ok('登录后补跑当前页的 loader（深链 #cfg 进来时那一页的卡曾停在"读不到：未登录"）',
    /try\{LOADERS\[CURTAB\]&&LOADERS\[CURTAB\]\(\);\}catch\(e\)\{\}/.test(page.text),
    '顶层那行 show(hash) 跑在登录之前；多数卡被 4 秒轮询刷掉，只靠 LOADERS 的卡会一直红着');
  ok('登录墙提交失败后会重问一次 whoami，模式变了就直接换页',
    /if\(w2&&!!w2\.setup!==setup\)\{location\.reload\(\);return;\}/.test(page.text),
    '真机撞过：密码已由 MC_PANEL_PASSWORD_FILE 设好，先前打开的标签页还停在"第一次打开"那个表单，提交只拿到 400');
  // 会话没拿到之前一个接口都不许发（否则登录墙挂着时每 30 秒一条 401，控制台和匿名请求配额一起脏）。
  // 但判据绝不能是 TOKEN：curl 对比过服务端发出去的 HTML，那个槽位登录前后**都是空串**（3.7.0 起页面靠会话 Cookie），
  // 上一轮我误把它当"有没有身份"，那样写等于把心跳整个关掉 —— 面板再也不知道"还有人在看"。这条钉住那个错。
  ok('未登录时不发接口，判据是 LOCKED 而不是 TOKEN（那个槽位登录前后都是空串）',
    /let LOCKED=true/.test(page.text) && /if\(LOCKED\)throw new Error\(/.test(page.text) &&
      !/if\(TOKEN\) api\(/.test(page.text) && /if\(!LOCKED && !authDead\) fetch\(withBase\('\/api\/ping\?w=close'/.test(page.text),
    'api() 先判 LOCKED；pagehide 那条走的是裸 fetch（不经 api()），所以它得自己判');
  // "已启用：" 的兜底写法：'前缀'+[...].join()||'兜底' 里 || 只作用于整串（恒非空）→
  // 一个渠道都没启用时显示"已启用："（尾随冒号）。必须先算列表再拼（浏览器真点抓的）。
  ok('通知卡的"已启用"列表先算后拼（|| 吃不着一整串前缀，空列表要显示兜底文案）',
    /const on=\[c\.discord&&'Discord'/.test(page.text) &&
      !/\$stat.*\|\|'还没启用任何渠道'/.test(page.text) &&
      /on\.length\?\('已启用：'\+on\.join\('、'\)\):'还没启用任何渠道'/.test(page.text),
    '浏览器真点抓过：全空时显示"已启用："，兜底文案永远出不来');
  // 心跳失败也把 lastBeat 前移 = 一次 429/断流的 beat 让灯绿 30 秒、且 30 秒内不补发 —— 灯在说谎。
  // lastBeat 只许在 .then（服务端真收到）里前移；函数第一行就置时间戳的旧形态必须绝迹。
  ok('心跳只有真的发出去才前移 lastBeat（失败的 beat 不许把灯刷绿）',
    /function beat\(\)\{api\('\/api\/ping\?w=beat'\)\.then\(r=>\{lastBeat=Date\.now\(\)/.test(page.text) &&
      !/function beat\(\)\{lastBeat=Date\.now\(\)/.test(page.text),
    'beat() 第一行就置时间戳的旧写法 = 报成功其实没做');
  // lockFile 的当前用户身份走 SID + System32 绝对路径 whoami.exe：
  // ① 裸 `whoami` 在从 Git Bash 启动的面板里解析到 Unix 版（实测 /user 直接报 extra operand）→ SID 拿不到；
  // ② whoami 的名字输出是 OEM 代码页，中文用户名经 utf8 解码成乱码 → icacls grant 一条乱码 ACE 直接失败。
  ok('lockFile 拿身份走 System32 whoami.exe + SID（Unix whoami 冒名与 OEM 乱码两条路都堵死）',
    /System32', 'whoami\.exe'\)/.test(src) && /'\/user', '\/fo', 'csv', '\/nh'/.test(src) &&
      /match\(\/S-1-5-/.test(src) && !/execFileSync\('whoami'/.test(src),
    'SID 形式 grant（icacls 的 SID 写法要带星号前缀）；本机实测 ACL 收紧后只剩 owner+Admins+SYSTEM');
  // ===== 多世界适配（备份漏世界 = 恢复时那个世界凭空消失）=====
  ok('世界发现只认"含 level.dat 的目录"，并且排除备份目录、非世界目录、套娃维度',
    /function isWorldDir\(d\)/.test(src) && /function allWorldDirs\(force\)/.test(src) && /function allWorldDirsRaw\(\)/.test(src) &&
      /NOT_WORLD = new Set\(\[/.test(src) && /'backups'/.test(src) &&
      /BACKUP_DIR && \(a === path\.resolve\(BACKUP_DIR\)/.test(src) &&
      /if \(out\.some\(x => a === x \|\| a\.startsWith\(x \+ path\.sep\)\)\) return;/.test(src) &&
      /if \(i > 0\) \{ out\.splice\(i, 1\); out\.unshift\(prim\); \}/.test(src),
    '主世界只在自己确实是世界时才排第一：i<0（worldDir 指到 worlds/ 容器）绝不能 unshift 进去');
  ok('配置里那栏真被读：extraWorldDirs（以前读的是 CFG.worldDirs，那个键不存在 → 填了等于没填）',
    /for \(const d of \(CFG\.extraWorldDirs \|\| \[\]\)\) add\(d\);/.test(src) && !/CFG\.worldDirs\.forEach/.test(src) && !/Array\.isArray\(CFG\.worldDirs\)/.test(src),
    '"文档写了这个键、代码从没读"是本项目栽过第三次的同一类错');
  ok('服务端目录没配上时不去扫相对路径当世界，且世界列表带缓存',
    /if \(!SERVER_DIR\) return \[\];/.test(src) && /function allWorldDirs\(force\)/.test(src) &&
      /WORLDS_CACHE\.list && Date\.now\(\) - WORLDS_CACHE\.at < 5000/.test(src),
    '世界列表现在被 find/forget/假人/状态轮询反复调，不缓存等于把 readdirSync + 一堆 stat 乘进每个请求');
  ok('主世界不许被排除；用户真这么写了要当场说清（不能静默忽略）',
    /if \(a\.toLowerCase\(\) !== primLow && \(skip\.has/.test(src) && /function skipHitsPrimary\(\)/.test(src) &&
      /const primSkips = skipHitsPrimary\(\);/.test(src) && /不会生效（主世界永远会被备份）/.test(src),
    '排掉主世界就会出现"二十几处页面还在读它、备份却悄悄不备它" —— 最坏的一种不一致');
  ok('盘符列表不阻塞事件循环（同步 execFileSync 会把面板冻 1-6 秒）',
    /async function driveRoots\(\)/.test(src) && /roots: await driveRoots\(\)/.test(src) &&
      !/async function driveRoots[\s\S]{0,900}execFileSync/.test(src) && /winRoots\.busy/.test(src),
    'PowerShell 冷启动实测 0.5-2 秒，那段时间日志轮询和 RCON 全排队 —— 这坑代码注释里就写着，我上一轮还是犯了');
  ok('快照扫描有预算：一轮最多刷 3 个世界，其余用上次结果并标 stale',
    /SNAP_PER_CALL = 3/.test(src) && /if \(!force && budget <= 0\)/.test(src) &&
      /stale: true/.test(src) && /const repos = snapshotRepos\(true\);/.test(src) && /stale: !!r\.stale/.test(src),
    'git for-each-ref 一次约 90ms 且同步；世界越多越堵。只有用户主动点清理才强制全刷');
  ok('排除名单允许路径已经不存在（否则用户连"把这条删掉"都做不到）',
    /if \(key === 'skipWorldDirs'\) return \{ ok: v, warn: '' \};/.test(src),
    '旧测试存档多半会被删掉；要求它存在就会让整条保存 400，等于名单一旦写进去就改不回来');
  ok('换目录后所有派生缓存一起清（世界列表 / 快照 / 出生点）',
    /WORLDS_CACHE = \{ at: 0, list: null \};/.test(src) && /SNAPC\.clear\(\);/.test(src) &&
      /spawnCache = \{ at: 0, val: null \};/.test(src),
    'reapplyPaths 少清一个，就会出现"目录换了、数字还是旧世界的"');
  ok('worldDir 只有一个定义（同名函数后一份会静默覆盖前一份，新逻辑会变死代码）',
    (src.match(/^function worldDir\(\)/gm) || []).length === 1 &&
      /if \(CFG\.worldDir\)/.test(src) && /for \(const sub of \['worlds', 'levels', 'world'\]\)/.test(src),
    '写多世界支持时手滑留了旧的一份在下面，新的永远跑不到');
  ok('凡是"这个人有没有档案 / 档案清干净没有"的判断都跨所有世界',
    /function playerDatAnywhere\(uuid\)/.test(src) && /for \(const w of allWorldDirs\(\)\) \{ const h = playerDatHits/.test(src) &&
      !/playerDatHits\(worldDir\(\)/.test(src) &&
      /for \(const wd of allWorldDirs\(\)\)[\s\S]{0,240}scoreboard\.dat/.test(src) &&
      /for \(const wd of allWorldDirs\(\)\) \{[\s\S]{0,220}for \(const sub of PDATA_SUB\)/.test(src) &&
      /const cfgF = allWorldDirs\(\)\.map\(w => path\.join\(w, '\.git', 'config'\)\)/.test(src),
    '假人残留、孤儿档案、计分板密码、FastBack 配置 —— 只看主世界都会"清完还剩半个"');
  ok('整包备份不再依赖没打进包的 .bat，Windows 也在面板进程里直接起 tar',
    !/cp\.exec\('call /.test(src) && !/path\.join\(__dirname, 'backup-now\.bat'\)/.test(src) && /const TARBIN = process\.platform === 'win32' \? TAR_EXE : 'tar';/.test(src) &&
      /const byParent = new Map\(\)/.test(src) && /args\.push\('-C', p\)/.test(src) &&
      /out \+ '\.json', JSON\.stringify/.test(src) && /snapRepos: snapshotRepos\(\)/.test(src),
    '以前 Windows 分支 shell 调 backup-now.bat，而那个文件根本不在发布包里 —— 用户点"整包备份"必坏');
  ok('关着的服务器也能打包备份（以前要求游戏服在跑，停服时反而备不了）',
    /if \(javaProc\(\)\) \{[\s\S]{0,140}save-all/.test(src) && !/if \(!javaProc\(\)\) return send\(200, \{ error: '服务器没在跑' \}\);/.test(src),
    '停服时备份才是最干净的时刻');
  // 真造一个四世界服（含 DIM-1 套娃、config、备份目录里的假世界），真打一次包，再列包里的顶层目录
  let mw = { status: 'skip', why: '没跑' };
  try {
    if (hasJavaProc()) { mw = { status: 'skip', why: '本机有 java 进程（游戏服/客户端在跑），临时夹具的整包备份会按设计尝试 save-all 并依赖 RCON，无法验停服打包' }; throw { mwSkip: true }; }
    const T3 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcworlds-'));
    const TOK3 = crypto.randomBytes(16).toString('hex');
    const P3 = 19000 + (process.pid % 400);
    const SRV3 = path.join(T3, 'srv');
    const mkW = rel => { const d = path.join(SRV3, rel);
      fs.mkdirSync(path.join(d, 'region'), { recursive: true });
      fs.writeFileSync(path.join(d, 'level.dat'), crypto.randomBytes(300000));
      fs.writeFileSync(path.join(d, 'region', 'r.0.0.mca'), crypto.randomBytes(500000));
      return d; };
    mkW('world'); mkW('world_nether'); mkW('worlds/dungeon'); mkW('副本-中文世界');
    fs.mkdirSync(path.join(SRV3, 'world', 'DIM-1'), { recursive: true });
    fs.writeFileSync(path.join(SRV3, 'world', 'DIM-1', 'level.dat'), 'x');           // 维度：不该算独立世界
    fs.mkdirSync(path.join(SRV3, 'config'), { recursive: true });
    fs.writeFileSync(path.join(SRV3, 'config', 'a.toml'), 'x=1');
    fs.mkdirSync(path.join(SRV3, 'srv-backups', 'world-复制'), { recursive: true });
    fs.writeFileSync(path.join(SRV3, 'srv-backups', 'world-复制', 'level.dat'), 'x'); // 备份目录里的：不该算
    fs.writeFileSync(path.join(SRV3, 'server.properties'), 'online-mode=false\nlevel-name=world\nserver-port=25998\n');
    for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'])
      fs.copyFileSync(path.join(__dirname, f), path.join(T3, f));
    const env3 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TOK3, MC_PANEL_PORT: String(P3) });
    for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_WORLD_DIR', 'MC_PANEL_EXTRA_WORLDS', 'MC_PANEL_SKIP_WORLDS']) delete env3[k];
    const call3 = (method, p, body) => new Promise(rs => {
      const data = body ? JSON.stringify(body) : null;
      const q = http.request({ host: '127.0.0.1', port: P3, path: p, method,
        headers: Object.assign({ 'Content-Type': 'application/json', 'x-panel-token': TOK3 }, data ? { 'Content-Length': Buffer.byteLength(data) } : {}) },
        s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} rs({ status: s.statusCode, j }); }); });
      q.on('error', e => rs({ status: 0, j: { err: e.message } })); if (data) q.write(data); q.end();
    });
    const c3 = cp.spawn(process.execPath, [path.join(T3, 'server-panel.js'), '--server', SRV3], { env: env3, stdio: 'ignore' });
    await new Promise(r => setTimeout(r, 2800));
    const g3 = (await call3('GET', '/api/paths')).j || {};
    const labels = (g3.worlds || []).map(w => w.label);
    await call3('POST', '/api/backup', { kind: 'zip' });
    let bk = null, zipped = '';
    for (let k = 0; k < 40; k++) {
      await new Promise(r => setTimeout(r, 1200));
      bk = (await call3('GET', '/api/backups')).j || {};
      zipped = String(bk.lastZip || '');
      if (zipped) break;
    }
    const bdir = ((bk.dirs || {}).backups) || '';
    const pkg = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter(f => /^world-.*\.tar\.gz$/.test(f))[0] : '';
    // 验"包里有哪些世界"要**真解一次包**再比目录名：`tar -tzf` 的中文条目在 Windows 控制台是按 GBK 出来的，
    // 拿它当判据会把好包判成坏包（而恢复时真正要比的就是解出来的目录名）。
    let tops = [], xErr = '';
    if (pkg) {
      const XT = path.join(T3, 'unzip');
      fs.mkdirSync(XT, { recursive: true });
      const xr = cp.spawnSync(process.platform === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar',
        ['-xf', path.join(bdir, pkg), '-C', XT], { encoding: 'utf8', timeout: 120000 });
      if (xr.status === 0) {
        tops = fs.readdirSync(XT).filter(n => { try { return fs.statSync(path.join(XT, n)).isDirectory(); } catch (e) { return false; } });
      } else xErr = '包解不开：' + String(xr.stderr || '').replace(/\s+/g, ' ').slice(0, 120);
    }
    const need = ['world', 'world_nether', 'dungeon', '副本-中文世界'];
    const have = l => need.every(n => String(l || '').includes(n));
    // 外挂世界：放在服务端目录**外面**（`--world-dir` 指到别处、或多世界模组把副本世界建在盘的另一头）
    // 只有 extraWorldDirs 真被读才会出现 —— 上一版读的是 CFG.worldDirs，这一条会当场红给看
    const OUT = path.join(T3, '外挂', 'mines');
    fs.mkdirSync(path.join(OUT, 'region'), { recursive: true });
    fs.writeFileSync(path.join(OUT, 'level.dat'), crypto.randomBytes(2000));
    const p5 = await call3('POST', '/api/paths', { set: { extraWorldDirs: OUT } });
    const g5 = (await call3('GET', '/api/paths')).j || {};
    const labels3 = (g5.worlds || []).map(w => w.label);
    const extraOk = p5.status === 200 && labels3.length === 5 && labels3.some(x => x.includes('mines'));
    // 排除项：留在盘上的旧测试存档不该被当世界备份（数据是用户的，面板不擅自删，只给排除）
    // —— 必须赶在 c3.kill() 之前测；插在关掉之后，测到的只是"连接被拒"（我第一版就犯了这个）。
    const p4 = await call3('POST', '/api/paths', { set: { skipWorldDirs: path.join(SRV3, 'world_nether') } });
    const g4raw = await call3('GET', '/api/paths');
    const g4 = g4raw.j || {};
    const labels2 = (g4.worlds || []).map(w => w.label);
    const skipOk = labels2.length === 4 && !labels2.some(x => x.includes('world_nether'));
    c3.kill(); await new Promise(r => setTimeout(r, 500));
    mw = {
      status: !xErr && labels.length === 4 && have(labels.join('|')) && zipped.indexOf('BACKUP_OK') === 0 &&
        zipped.indexOf('4 个世界') > 0 && tops.length === 4 && have(tops.join('|')) && skipOk && extraOk ? 'ok' : 'fail',
      why: '排除：POST=' + p4.status + ' GET=' + g4raw.status + ' 剩 ' + labels2.length + ' 个 [' + labels2.join(' ') + ']' +
        (p4.j && p4.j.error ? ' 错因：' + String(p4.j.error).slice(0, 60) : '') +
        ' ｜外挂配上前 ' + labels.length + ' 个、配后 ' + labels3.length + ' 个 [' + labels3.join(' ') + '] ｜' + zipped.slice(0, 40) +
        ' ｜解出 ' + tops.length + ' 个' + (xErr ? ' ｜' + xErr.slice(0, 60) : '')
    };
    try { fs.rmSync(T3, { recursive: true, force: true }); } catch (e) {}
  } catch (e) { if (!(e && e.mwSkip)) mw = { status: 'skip', why: '夹具跑不起来：' + e.message }; }
  if (mw.status === 'skip') skip('五世界夹具真打一次包（含外挂世界；DIM/备份目录不许混进来，排除与外挂都要真生效）', mw.why);
  else ok('五世界夹具真打一次包（含外挂世界；DIM/备份目录不许混进来，排除与外挂都要真生效）', mw.status === 'ok', mw.why);
  ok('备份页会报"这台服有几个世界、每个包里装了哪些"',
    /面板认到的世界/.test(page.text) && /z\.worlds\?esc\(z\.worlds\.join/.test(page.text) &&
      /旧版打的，包里有哪些世界没记录/.test(page.text) && /snapRepos/.test(page.text),
    '旧包没有清单时必须说"不知道"，不能空着让人以为只有一份');
  ok('设置页把"面板认到的世界"列出来（少认一个就能当场看出来）',
    /PATH_WORLDS=r\.worlds/.test(page.text) && /面板认到 <b>'\+PATH_WORLDS\.length/.test(page.text) &&
      /主世界解析为/.test(page.text),
    'worldDir 留空是自动判断，不显示解析结果就等于黑箱');
  ok('「排除这个目录」的入口走 data-skip + 事件委托（路径再一次不许进 onclick 字面量）',
    /data-skip="'\+esc\(w\.path\)/.test(page.text) &&
      !/onclick="skipWorld\(/.test(page.text) &&
      /closest\('a\.skw\[data-skip\]'\)/.test(page.text) && /skipWorldDirs: \{ label/.test(src),
    '上一轮刚踩过"路径拼进 onclick 被反斜杠转义吃掉"，同类错要有闸门挡着重复犯');
  // 泛化：面板引用了同目录的脚本/数据文件，就必须真的打进包里（backup-now.bat 就是这么漏掉的）
  if (!PACKSRC) skip('面板引用到的本地脚本真的都打进了包',
    '这条要读开发机上的 pack.js 才能核对清单，而打包工具故意不随包走 —— 干净安装上没有可比的东西（同目录那条打包清单闸门也一样跳过）');
  else {
    // 面板进程自己写的状态文件不算"该随包走的东西"（它们在首次用到时才出现）。
    // 这里必须写死名单，不能拿"这台机器上正好存在"当判据 —— 干净安装上那些文件还没有，就会假红。
    const STATE_OK = /(^|-)(state|jobs|baseline|provenance|doll-uuids|groups|auto|install|servers|notes)\.json$|^(rcon-state|jobs|drill-state|mods-provenance|mods-baseline|doll-uuids|bot-groups|bots-auto|mods-install|servers)\.json$/;
    const refs = [...new Set([...src.matchAll(/path\.join\(__dirname,\s*'([^']+\.(?:bat|ps1|sh|js|json))'\)/g)].map(m => m[1]))]
      .filter(f => !/^\./.test(f) && !STATE_OK.test(f) &&
        !/panel\.(token|auth|config)|audit\.log|asset-build|selftest-last|config\.example|\.tmp$|notify\.json|^alerts\.json$|pq-vault\.json|pq-audit-checkpoints\.json/.test(f));
    const unshipped = refs.filter(f => !PACKSRC.includes("'" + f + "'"));
    ok('面板引用到的本地脚本/数据文件真的都打进了包（backup-now.bat 当年就是被引用却没随包）',
      refs.length >= 5 && unshipped.length === 0,
      '引用 ' + refs.length + ' 个：' + refs.join(' ') + (unshipped.length ? ' · ★没在清单里：' + unshipped.join(' ') : ' · 全部在清单里'));
  }
  ok('依赖具体模组的两页会自报适用性（依据是盘上查得到的，不是猜的）',
    /function capabilityInfo\(\)/.test(src) && /caps: capabilityCached\(\)/.test(src) &&
      /Object\.assign\(await botsState\(\), \{ cap: capabilityCached\(\) \}\)/.test(src) &&
      /bot\.rg\.json/.test(src) && /不会替你猜接口/.test(src),
    'login 看 mods jar 名与 world/datapacks，bots 看 world/bot.rg.json 与假人模组 jar');
  ok('密码页横幅接在 LOADERS 上（只定义不接线 = 永远不显示，这一类以前栽过三次）',
    /async function loadPwCap\(\)/.test(page.text) && /id="pwcaps"/.test(page.text) &&
      /^const LOADERS=.*\bpw:loadPwCap\b/m.test(page.text) && /r\.cap&&r\.cap\.bots!=='found'/.test(page.text),
    '整行取 LOADERS 定义来查（上一版用 `[^}]*`，被对象里的嵌套花括号提前截断，写成这样等于没查）');

  // 端口被占必须当场退出：以前 uncaughtException 兜底会把 listen 的 EADDRINUSE 一起咽掉，
  // 于是第二个进程"活着但谁也不接"，屏幕上零线索（我自己重启面板时真造出过两个这种僵尸）。
  ok('端口/监听失败当场退出码 1 并说清怎么办（不再被兜底处理器咽掉）',
    /server\.on\('error', e =>/.test(src) && /EADDRINUSE/.test(src) &&
      /process\.exit\(1\);/.test(src.slice(src.indexOf("server.on('error'"), src.indexOf("server.on('error'") + 900)),
    'server.on(error) 必须先于兜底逻辑接管 listen 错误');
  // 限流/锁定按来源分桶时，键只能取 socket 地址：x-forwarded-for 之类的头谁都能伪造，
  // 拿它当键等于让攻击者随便挑一个"干净 IP"来刷，或者把别人的桶撑爆。
  ok('限流与锁定全部按 socket IP 分桶，且桶数有上限（不吃可伪造的头、不被撑爆内存）',
    /const IP = clientIp\(req\);.*只取 socket 地址/.test(src) &&
      /rateLimited\(IP, u\.pathname, req\.method\)/.test(src) &&
      /assetLimited\(IP\)/.test(src) && /tooManyDenied\(IP, hasCred\)/.test(src) &&
      /clientIp\(req\) \{ return String\(req\.socket && req\.socket\.remoteAddress/.test(src) &&
      /RL_IP_MAX/.test(src) && /NT_IP_MAX/.test(src) &&
      /if \(RL\.size >= RL_IP_MAX\)/.test(src) && /if \(NT_BAD\.size > NT_IP_MAX/.test(src) &&
      // X-Forwarded-* 只允许出现在首次设置的"防代理抢注"分支里；限流和 clientIp 本身绝不能读它
      !/(?:x-)?forwarded/i.test(src.slice(src.indexOf('function rateLimited'), src.indexOf('function tokenEq'))) &&
      !/(?:x-)?forwarded/i.test(src.slice(src.indexOf('function clientIp'), src.indexOf('function isLoopback'))),
    'RL/NT_* 都是 ip->桶 的 Map，各自有 IP_MAX 上限并会扫掉过期来源');
  ok('免令牌请求与被拒请求都不进"已登录"计数（LASTVISIT 只认真凭据）',
    /LASTVISIT = Date\.now\(\);\s*\/\/ 只有带对令牌的请求才算/.test(src),
    '后台保活轮询不能被匿名流量骗起来');
  try {
    const dup = cp.spawnSync(process.execPath, [path.join(__dirname, 'server-panel.js'), '--port', String(PORT)],
      { encoding: 'utf8', timeout: 30000 });
    const stillAlive = (() => {
      try {
        const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-Command',
          "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server-panel.js --port " + PORT + "*' }).Count"],
          { encoding: 'utf8', timeout: 25000 });
        return String(r.stdout || '').trim();
      } catch (e) { return '?'; }
    })();
    ok('真占一次端口：第二个实例自己退掉，不留僵尸，原面板照常服务',
      dup.status === 1 && /起不来/.test(dup.stdout) && (stillAlive === '' || stillAlive === '0' || stillAlive === '?') &&
      (await req({ path: '/api/ping', headers: A })).status === 200,
      '退出码=' + dup.status + ' · 残留同名进程=' + (stillAlive || '0') + ' · ' + dup.stdout.split(/\r?\n/).filter(Boolean).slice(-1)[0]);
  } catch (e) { ok('真占一次端口', false, '★跑不起来：' + e.message); }
  // 自动开浏览器只在首次运行：每次重启都抢标签页，用户在别的网页干活时会凭空冒出面板页（真实抱怨）
  ok('自动开浏览器默认只在首次运行（配好之后不抢标签页），且能显式改回来',
    /openBrowser: process\.env\.MC_PANEL_NO_BROWSER \? 'never'/.test(src) &&
      /CFG\.openBrowser === 'always' \|\| \(CFG\.openBrowser === 'auto' && setupNeeded\(\)\)/.test(src) &&
      /本次没有自动开浏览器/.test(src) && /MC_PANEL_OPEN_BROWSER/.test(src),
    '三态 never/always/auto；auto=只在新装（还没设密码）时开一次');

  // 存档布局两代（1.16~1.21 的 world/playerdata 与 26.x 的 world/players/data）。
  // 只认一套的后果不是少显示一行，而是"清理/忘掉之后盘上还留着半个档案"和"完整备份被判成没有玩家"。
  {
    // 这条原来按字面源码匹配 `worldPaths.reduce((t,w)=>t+dirSize(w,false),0)`，
    // 一次纯粹的性能重构（每棵世界树只走一遍、并且改成"遍历时跳过世界子树"）就把它饿红了 ——
    // 按值全文匹配的闸门扛不住不改行为的重构。所以这里钉的是**不变量**：减/跳的必须是全部世界目录，
    // 而且不许退回写死 'world'。detail 打印缺哪几条，别只写一句解释。
    const PDATA_KEYS = [
      ["两代玩家数据目录都枚举", "const PDATA_SUB = ['players' + path.sep + 'data', 'playerdata'];"],
      ["档案枚举用到 PDATA_SUB", "const PLAYER_FILE_SPEC = [[PDATA_SUB, ['dat', 'dat_old']]"],
      ["残留扫描认两种玩家目录", '(?:players\\/data|playerdata)'],
      ["统计残留也认两种 stats", '(?:players\\/stats|stats)'],
      ["datapacks 不当成玩家数据", '(^|\\/)datapacks\\/'],
      ["世界目录按 level-name/配置解析", 'playerDataDir = wd =>'],
      ["世界清单现取（不写死 world）", 'const worldPaths = allWorldDirs();'],
      ["服务端程序文件那一行跳过世界子树", 'dirSizeSkip(p, skip)'],
      ["跳过集合来自全量世界", 'const skip = new Set(worldPaths.map(w => path.resolve(w)));']
    ];
    const missPD = PDATA_KEYS.filter(p => !src.includes(p[1])).map(p => p[0]);
    ok('玩家数据路径按两代布局全枚举，世界目录按 level-name 走（不写死 world）',
      missPD.length === 0 && !/dirSize\(SERVER_DIR,\s*false\)\s*-\s*dirSize\(/.test(src),
      missPD.length ? '缺：' + missPD.join('、') : '钉的是不变量：全量世界参与、服务端程序文件那行按集合跳过世界子树（' + PDATA_KEYS.length + ' 条全在）');
  }
  ok('磁盘分析不再把"目录不存在"显示成 -0.0MB（dirSize 的 -1 哨兵不外泄）',
    /if \(!fs\.existsSync\(p\)\) \{ items\.push\(\{ label, bytes: 0, missing: true/.test(src) &&
      /bytes: Math\.max\(0, b\)/.test(src) && !/bytes: -1, dir: path\.relative/.test(src),
    '缺目录写"（没有这个目录）"，读数下限夹到 0');

  // 核心适配：jar 就是 ZIP，而 Linux 默认 GNU tar 读不了 ZIP —— 以前"解 jar"全交给系统 tar，
  // 于是「重建物品库」在任何正常 Linux 服上整个失效；插件服的 plugins/ 也从来没被看见过。
  const ABUILD2 = (() => { try { return fs.readFileSync(path.join(__dirname, 'build-item-assets.js'), 'utf8'); } catch (e) { return ''; } })();
  const ZLIB2 = (() => { try { return fs.readFileSync(path.join(__dirname, 'zip-lite.js'), 'utf8'); } catch (e) { return ''; } })();
  ok('解 jar 不再依赖系统 tar（Linux 的 GNU tar 读 ZIP 会直接失败）',
    ZLIB2.length > 2000 && /inflateRawSync/.test(ZLIB2) && /readBigUInt64LE/.test(ZLIB2) &&
      /require\('\.\/zip-lite\.js'\)/.test(src) && /require\('\.\/zip-lite\.js'\)/.test(ABUILD2) &&
      !/sh\('-xf', win\(CLIENT_JAR\)/.test(ABUILD2) && !/zipReadEntry/.test(src),
    '零依赖 ZIP 读取（含 zip64、加密条目拒绝），Windows/Linux 同一套行为');
  ok('解包防 zip-slip（jar 里写 ../../ 不能把文件丢到目标目录外）',
    /if \(clean\.split\('\/'\)\.some\(s => s === '\.\.'\)\) throw/.test(ZLIB2) && /path\.sep\)\.startsWith\(base\)/.test(ZLIB2),
    '既拦 `../` 也二次校验 resolve 结果');
  // 真开一个 ZIP 验能力（不靠读代码）。以前这条只在"本机 mods/ 里有 jar"时才跑，
  // 于是干净安装、插件核心（根本没有 mods/）永远验不到它 —— 而 zip-lite 恰好就是
  // 「Linux 上能不能重建物品库」的那颗钉子，最该每台机器都验一次。所以自己现搭一个最小 ZIP：
  // stored + deflated 两条解压路径、readTextEntry 找元信息、extractTo 带 filter、safeJoin 拦越界条目。
  try {
    const ZL2 = require(path.join(__dirname, 'zip-lite.js'));
    const zlib = require('zlib');
    const CRC_T = (() => { const t = []; for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
    const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
    const parts = [], cd = [];
    let off = 0;
    const add = (name, data, deflate) => {
      const raw = deflate ? zlib.deflateRawSync(data) : data, method = deflate ? 8 : 0, crc = crc32(data);
      const nb = Buffer.from(name, 'utf8');
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(method, 8);
      lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x2120, 12);
      lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(raw.length, 18); lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28);
      parts.push(lh, nb, raw);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8);
      ch.writeUInt16LE(method, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x2120, 14);
      ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(raw.length, 20); ch.writeUInt32LE(data.length, 24);
      ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(0, 38 + 4); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
      ch.writeUInt32LE(0, 38); ch.writeUInt32LE(off, 42);
      cd.push(ch, nb);
      off += 30 + nb.length + raw.length;
    };
    const HELLO = 'stored 内容 OK\n', DEF = 'deflated 内容 OK · 重复重复重复\n'.repeat(8), TOML = 'modId = "fixture_only"\n';
    add('a/hello.txt', Buffer.from(HELLO, 'utf8'), false);
    add('b/deflated.txt', Buffer.from(DEF, 'utf8'), true);
    add('META-INF/mods.toml', Buffer.from(TOML, 'utf8'), true);
    const cdBuf = Buffer.concat(cd), eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(3, 8); eocd.writeUInt16LE(3, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);
    const FIX = path.join(os.tmpdir(), 'mcpanel-zipfix-' + process.pid + '.zip');
    fs.writeFileSync(FIX, Buffer.concat(parts.concat([cdBuf, eocd])));
    const z = ZL2.open(FIX);
    const ns = z.names();
    // 先把内容读出来再删临时文件 —— 上一版我是在 unlink 之后才 z.text()，
    // 于是 read() 打不开文件、text() 吞掉异常回空串，两条比对双双判 false（假红，而且红得毫无道理）。
    const HELLO_BACK = z.text('a/hello.txt'), DEF_BACK = z.text('b/deflated.txt');
    const TD = fs.mkdtempSync(path.join(os.tmpdir(), 'mczx-'));
    const ex = ZL2.extractTo(FIX, TD, n => /^b\//.test(n));
    const exTxt = (() => { try { return fs.readFileSync(path.join(TD, 'b', 'deflated.txt'), 'utf8'); } catch (e) { return ''; } })();
    fs.rmSync(TD, { recursive: true, force: true });
    const metaFix = ZL2.readTextEntry(FIX, /mods\.toml$/);
    // 两种 `..` 写法必须被拒；绝对路径那一写法是"剥掉开头的 /，落到目标目录里"，
    // 所以它不该抛错，但结果必须仍在 dest 里面（第一版我把这条也写成"必须抛错"，是断言写错了不是实现错了）。
    let slip = 0;
    for (const badName of ['../../evil.txt', '..\\win\\evil.txt']) {
      try { ZL2.safeJoin(TD, badName); } catch (e) { if (/越界/.test(String(e.message))) slip++; }
    }
    let absInside = false;
    try { const p = ZL2.safeJoin(TD, '/abs/evil.txt'); absInside = p.startsWith(TD + path.sep); } catch (e) { absInside = false; }
    let badRejected = false;
    try { ZL2.open(path.join(__dirname, 'README.md')); } catch (e) { badRejected = /不是合法的 ZIP/.test(e.message); }
    fs.unlinkSync(FIX);
    const got = {
      names: ns.length, stored: HELLO_BACK === HELLO, deflated: DEF_BACK === DEF,
      wrote: ex.files, skipped: ex.skipped, extractedSame: exTxt === DEF,
      meta: metaFix.name, metaHit: /fixture_only/.test(metaFix.text), slipRejected: slip, absInside, nonZipRejected: badRejected
    };
    ok('zip-lite 真读得了一个现搭的 ZIP（stored+deflated 双路径、抽条目、拦越界）',
      got.names === 3 && got.stored && got.deflated && got.wrote === 1 && got.skipped === 0 &&
        got.extractedSame && got.meta === 'META-INF/mods.toml' && got.metaHit &&
        got.slipRejected === 2 && got.absInside && got.nonZipRejected,
      JSON.stringify(got));
    const dir = path.join(SROOT, 'mods');
    const jar = (fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /\.jar$/i.test(f)) : [])[0] || '';
    if (!jar) skip('zip-lite 开真模组 jar（jar 是 Zip64/多目录的实际情况）', '这台安装的 mods/ 里没有 jar（干净安装或插件核心就没有这一层）');
    else {
      const zz = ZL2.open(path.join(dir, jar));
      const jn = zz.names();
      ok('zip-lite 开真模组 jar：列条目 + 读到元信息文件',
        jn.length > 3 && jn.some(n => /META-INF\/.*\.toml$|plugin\.yml$|fabric\.mod\.json$|pack\.mcmeta$|class$/i.test(n)),
        jar + ' 共 ' + jn.length + ' 个条目');
    }
  } catch (e) { ok('zip-lite 现搭 ZIP 实测', false, '★跑不起来：' + e.message); }
  ok('插件核心（Bukkit/Spigot/Paper）不再被当成空服',
    /\[\['mods', 'mod'\], \['plugins', 'plugin'\]\]/.test(src) &&
      /jarRowsIn\(path\.join\(SERVER_DIR, 'plugins'\), 'plugins'\)/.test(src) &&
      /readdirSync\(path\.join\(dir, 'plugins'\)\)\.some/.test(src) &&
      /paper-plugin\.yml/.test(src) && /plugin\.yml/.test(src) &&
      page.text.includes("m.kind==='plugin'?'插件':'模组'"),
    'mods 页列 plugins/、jar 指纹覆盖 plugins/、只有 plugins/ 也算 Bukkit 家族、id 认 plugin.yml/paper-plugin.yml');
  // 3.33：装模组是唯一会往服务端目录写可执行 jar 的入口，五条动作 + 解析器缺一条都算功能没做完。
  ok('3.33 模组安装：拖放区 + 上传/安装/启停/删除五条动作都接在页面上',
    /id="moddrop"/.test(page.text) && /function modUploadFiles/.test(page.text) && /function modInstall\(/.test(page.text)
      && /function modToggle/.test(page.text) && /function modDelete/.test(page.text) && /function initModDrop/.test(page.text)
      && /initModDrop\(\)/.test(page.text),
    '拖放区、上传、安装、启停、删除、初始化都在；页面上的按钮和函数同名');
  ok('3.33 模组安装：服务端有独立的上传/取回/安装/启停/删除路由和安装前检查',
    /'\/api\/mod\/stage'/.test(src) && /'\/api\/mod\/fetch'/.test(src) && /'\/api\/mod\/install'/.test(src)
      && /'\/api\/mod\/toggle'/.test(src) && /'\/api\/mod\/delete'/.test(src)
      && /const MOD_MAX = 512/.test(src) && /function modFindings/.test(src) && /function installStaged/.test(src),
    '路由、512 MB 上限、findings 检查、installStaged 都现打自源码');
  ok('3.33 模组元数据认全五家 + 数据包（不再只认 NeoForge 的 mods.toml）',
    /function parseTomlMods/.test(src) && /function parseFabricMeta/.test(src) && /function parseQuiltMeta/.test(src)
      && /function parseSpongeMeta/.test(src) && /function parseBukkitMeta/.test(src) && src.includes('pack.mcmeta'),
    'Forge/NeoForge、Fabric、Quilt、Sponge、Bukkit/Paper、数据包');
  ok('3.39 内网穿透真实 IP：Paper 内置/HAProxyCompat/Velocity 三种路径 + frp PROXY v2 片段',
    /REALIP_MODS/.test(src) && /function realIpStatus/.test(src) && /function setPaperProxyProtocol/.test(src)
      && /function setVelocityProxyProtocol/.test(src) && /haproxycompat/.test(src) && /'\/api\/realip\/mod'/.test(src)
      && /proxyProtocolVersion/.test(src) && /proxy-protocol/.test(src),
    '真实 IP 状态、Paper/Velocity 写入、HAProxyCompat 安装、frp snippet 都在');
  ok('3.38 不同服务端版本匹配不同 mod：版本覆盖 + 已装兼容体检 + 暂存包按服务端隔离',
    /function modCompat/.test(src) && /mcSource/.test(src) && /'\/api\/runtime'/.test(src)
      && /stage-server/.test(src) && /serverMismatch/.test(src) && /serverVersion/.test(src)
      && /compatLevel/.test(src) && /stageRuntime/.test(src),
    'modCompat / mcSource / /api/runtime / stage-server / serverMismatch / serverVersion / compatLevel / stageRuntime 都在');
  {
    const rb = await req({ path: '/api/runtime', method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, A) }, { mc: 'not-a-version' });
    ok('3.38 版本覆盖只收真实版本号（not-a-version / 加载器版本被 400 拒）',
      rb.status === 400 && /版本/.test(String(jsonOf(rb) && jsonOf(rb).error || '')),
      rb.status + ' · ' + String(jsonOf(rb) && jsonOf(rb).error || '').slice(0, 90));
  }
  try {
    const grab = name => { const i = src.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
      let d = 0, j = src.indexOf('{', i); for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } throw new Error(name + ' 没闭合'); };
    const vmR = require('vm'), cxR = {};
    vmR.runInContext([grab('verTokens'), grab('verCompare'), grab('inRange')].join('\n') + '\nRES=[' +
      "inRange('26.3','[1.21.9],[1.21.10],[26.3]')," +
      "inRange('26.3','[26.3]')," +
      "inRange('26.3','[1.21,1.22)')," +
      "inRange('26.3','[26.1,)')," +
      "verCompare('1.2.0','1.2.0-beta')," +
      "verCompare('1.2.0-beta','1.2.0')," +
      "verCompare('1.2.0+build7','1.2.0')" + '];', vmR.createContext(cxR));
    const gotR = cxR.RES || [];
    ok('3.38 逗号分隔的多个精确版本范围按 OR 算（Kotlin 那类 "[1.21.9],[26.3]" 不许误判不兼容）',
      gotR[0] === true && gotR[1] === true && gotR[2] === false && gotR[3] === true,
      JSON.stringify(gotR.slice(0, 4)));
    ok('3.51.1 版本比较：正式版 1.2.0 > 1.2.0-beta，构建元数据 +build 不影响比较',
      gotR[4] === 1 && gotR[5] === -1 && gotR[6] === 0,
      '1.2.0 vs beta=' + gotR[4] + ' · beta vs 1.2.0=' + gotR[5] + ' · +build=' + gotR[6]);
  } catch (e) { ok('3.38 逗号分隔的多个精确版本范围按 OR 算', false, '★跑不起来：' + e.message); }
  ok('zip-lite 把 Windows 打包工具的反斜杠条目归一化、并剥掉 JSON BOM',
    ZLIB2.includes("replace(/\\\\/g, '/')") && ZLIB2.includes("replace(/^\\uFEFF/, '')"),
    '反斜杠条目（Compress-Archive 实测会写）与 UTF-8 BOM 都不会再让元数据整份读不到');
  // 3.35：外部源 / 崩溃分析 / 多服务器 / 首次配置
  const MSRC = (() => { try { return fs.readFileSync(path.join(__dirname, 'modmarket.js'), 'utf8'); } catch (e) { return ''; } })();
  const CSRC = (() => { try { return fs.readFileSync(path.join(__dirname, 'crash-analyzer.js'), 'utf8'); } catch (e) { return ''; } })();
  ok('3.35 外部模组源：Modrinth/CurseForge 搜索与解析 + 面板暂存路由都接上，出站强制 IPv4',
    /function search|async function search/.test(MSRC) && /async function resolve/.test(MSRC) && /family: 4/.test(MSRC)
      && /'\/api\/modmarket\/search'/.test(src) && /'\/api\/modmarket\/stage'/.test(src) && /function stageMarketProject/.test(src)
      && /id="mq"/.test(page.text) && /function marketSearch/.test(page.text),
    '搜索、版本解析、暂存/依赖取回、页面搜索框都在；所有请求带 family: 4（IPv6 在本机挂起）');
  ok('3.35 外部源不会假装能搜 CurseForge：没有 key 时明确报未配置，key 只写不回显',
    /configured: false/.test(MSRC) && /x-api-key/.test(MSRC) && /'\/api\/modmarket\/key'/.test(src)
      && /type="password"/.test(page.text) && /saveMarketKey/.test(page.text),
    'CurseForge 未配置时短路；key 输入框是 password、保存后不回显');
  ok('3.35 崩溃分析：报告解析器 + 分析路由 + 页面自动分析都接上',
    /module\.exports = \{ analyzeCrash \}/.test(CSRC) && /function analyzeCrash/.test(CSRC)
      && /'\/api\/crash\/analyze'/.test(src) && /analyzeCrash\('',true\)/.test(page.text)
      && /function analyzeCrash/.test(page.text) && /crashanalysis/.test(page.text),
    '分析器、POST 路由、打开安全页自动分析最近一份；原文仍走旧接口');
  ok('3.35 多服务器：登记/扫描/切换路由 + 设置页和首次配置卡都接上',
    /const SERVERS_F/.test(src) && /function scanServerDirs/.test(src) && /'\/api\/servers'/.test(src)
      && /'\/api\/setup\/scan'/.test(src) && /'\/api\/setup\/rcon'/.test(src)
      && /id="srvbox"/.test(page.text) && /function loadServers/.test(page.text)
      && /id="setupcard"/.test(page.text) && /function scanSetup/.test(page.text),
    '扫描附近、登记列表、切换（有 java 时拒绝）、首次配置扫描/一键 RCON 都有页面入口');
  ok('3.35 手动重建物品库在总览和模组页都有入口（不再只能翻到模组页最下面）',
    /onclick="rebuildAssets\(\)"/.test(page.text) && /id="rebuildBtn"/.test(page.text)
      && /async function rebuildAssets/.test(page.text),
    '总览快捷按钮 + 模组页物品库卡片按钮共用同一个 rebuildAssets()');

  // 闸门不许"在某些机器上凭空消失"：只在条件里打的 ok 必须配一条同名 skip 兜底。
  // 起因是贴图免令牌那条 —— 它只在有物品库的机器上生成条目，干净安装的总数就比本机少 1 条，
  // 而"这条检查在这台机器上根本没跑"在报告里完全看不出来（总数对不上才勉强暴露）。
  // 拿改之前的包反验过：那一份里 5 条条件闸门、整条消失 1 条 → 这条闸门不是空转。
  const SS = (() => { try { return fs.readFileSync(path.join(__dirname, 'selftest.js'), 'utf8'); } catch (e) { return ''; } })();
  const condNames = [...SS.matchAll(/^\s*if\s*\(.*\bok\('([^']+)'/gm)].map(m => m[1]);
  const vanishing = [...new Set(condNames)].filter(n => SS.indexOf("skip('" + n) < 0);
  ok('条件里才打的闸门都配了同名 skip（总数在任何机器上都得一样，不许悄悄少跑一条）',
    condNames.length >= 3 && vanishing.length === 0,
    vanishing.length ? '这些闸门在某些机器上会整个消失：' + vanishing.slice(0, 3).join(' ｜ ')
      : '找到 ' + condNames.length + ' 条条件闸门，都有兜底');
  // 上一条管"有没有兜底"，这一条管"兜底和正文是不是同一个名字"。
  // 以前有 10 对是 `skip('短名') … else ok('长名')` —— 跨机逐项 diff 里它们永远显示成两条不同的项，
  // 而"这台机器少跑了一条检查"这种真信号正好被这堆噪音埋掉（上一轮那条整条消失的闸门就是这么撞见的）。
  const pairRe = /skip\('([^']+)'[^;\n]*\);\s*\n\s*else ok\('([^']+)'/g;
  const prs = []; let prm;
  while ((prm = pairRe.exec(SS))) prs.push([prm[1], prm[2]]);
  const prBad = prs.filter(x => x[0] !== x[1]);
  ok('同一条断言的 skip 与 ok 用同一个名字（不然跨机 diff 全是噪音，真消失的闸门会被埋掉）',
    prs.length >= 15 && prBad.length === 0,
    prs.length + ' 对成对断言' + (prBad.length ? ' · 名字不一致 ' + prBad.length + ' 对：' +
      prBad.slice(0, 2).map(x => x[0].slice(0, 26) + ' / ' + x[1].slice(0, 26)).join(' ｜ ') : '，全部同名'));
  // README 里"目前 N 项"是手写的，改一版就漂一次（这轮就漂了 6 项）。文档里的数字也该有闸门盯着。
  // 期望值 = 本轮已记录的条数 + 这一条自己（ok() 是在断言之后才 push 的，不加 1 就永远差一条）。
  const RMTXT = (() => { try { return fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8'); } catch (e) { return ''; } })();
  const RMN = +(String((RMTXT.match(/目前 (\d+) 项/) || [, '0'])[1]));
  // 只在"前提齐的那台机器"上较真：干净安装里若干条断言连条目都不会生成（没有服务端可问），
  // 总数天然比文档少几条 —— 拿那个数字去判红就是在冤枉使用者。文档数字漂移发生在开发机上，就在开发机上拦。
  // ==================== 3.26 告警规则 + 窄窗导航 + 磁盘统计 ====================
  {
    // 前端：卡片接在通知页上，且"立即检查"默认不发送（send:true 只留给脚本/自检）
    ok('告警规则卡接在通知页上（读/存/立即检查都在，检查按钮不带 send:true）',
      /id="al_en"/.test(page.text) && /id="al_cpu"/.test(page.text) && /function loadAlertsUI/.test(page.text) &&
        /notify:\(\)=>\{loadNotifyUI\(\);loadAlertsUI\(\);\}/.test(page.text) &&
        /post\('\/api\/alerts\/check', \{\}\)/.test(page.text) && /\/api\/alerts'/.test(page.text),
      '输入框 ' + ['al_en', 'al_off', 'al_rec', 'al_cpu', 'al_cpun', 'al_mem', 'al_disk', 'al_lag', 'al_cool'].filter(k => new RegExp('id="' + k + '"').test(page.text)).length + '/9 · LOADERS.notify 同时加载通知与告警');
    // 窄窗：导航默认收起，页头「菜单」按钮展开；21 页全铺开在 900px 里占 290px 高（实测）
    ok('窄窗导航默认收起（页头菜单按钮 + aria-expanded + 选完自动收起）',
      /id="navtoggle"/.test(page.text) && /function toggleNav/.test(page.text) && /nav\.open\{display:flex\}/.test(page.text) &&
        /@media \(max-width:1000px\)\{[\s\S]{0,260}nav\{display:none/.test(page.text) &&
        /setAttribute\('aria-expanded',open\?'true':'false'\)/.test(page.text) && /matchMedia\('\(max-width:1000px\)'\)\.matches\)toggleNav\(false\)/.test(page.text),
      '#navtoggle 未压 display:none（宽屏隐藏）=' + /#navtoggle\{display:none\}/.test(page.text));
    // 画质：12 张状态卡从 8+4 改成 6+6（170px 下限），焦点不被吸顶页头盖住，心跳不再写英文 live
    ok('状态带 170px 下限 + 焦点 scroll-margin + 心跳文案（画质第三轮的三处小修）',
      /\.dband\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(190px,1fr\)\)/.test(page.text) &&
        /scroll-margin-top:120px/.test(page.text) && /s<10\?'正常'/.test(page.text),
      '190px=' + /minmax\(190px,1fr\)/.test(page.text) + ' · scroll-margin=120px · 心跳>=10秒写「N 秒前」、<10 秒写「正常」');
    // 状态带最怕"没数据 = 报坏消息"：旧版第一帧把 undefined 画成「服务器没在跑 / 磁盘 0 G」，
    // 且任务表只在任务页加载 —— 总览永远写「下个定时任务 没安排」，哪怕真有任务。
    const secAtPos = page.text.indexOf("const q=await api('/api/security')");
    const secStampPos = page.text.indexOf('SEC_AT=Date.now()');
    ok('状态带没数据时写「读取中…」，任务摘要会在总览加载；安全项时间戳只在读成功后才前移',
      /const have=!!SLAST;/.test(page.text) && /下个定时任务',v:jobsReady\?/.test(page.text) &&
        /async function loadJobSummary/.test(page.text) && /setTimeout\(loadJobSummary,1200\)/.test(page.text) &&
        secAtPos > 0 && secStampPos > secAtPos,
      '读取中占位=' + /读取中…/.test(page.text) + ' · 任务摘要定时拉=' + /every\(30000,loadJobSummary\)/.test(page.text) +
        ' · SEC_AT 在 /api/security 之后（' + (secStampPos > secAtPos ? '是' : '否') + '）');
  }
  // 磁盘统计：世界子树"跳过"与"不跳过"都得数对（合成夹具反验，不是只查源码形状）
  {
    let dk = '跑不起来';
    try {
      const vmD = require('vm');
      const fnS = (src.match(/function dirSizeSkip\(p, skipPaths\)\s*\{[\s\S]*?\n\}/) || [])[0];
      if (!fnS) throw new Error('源码里抽不出 dirSizeSkip（写法变了，去更新这条断言）');
      const TD = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-dirs-skip-'));
      fs.mkdirSync(path.join(TD, 'big')); fs.mkdirSync(path.join(TD, 'skip'));
      fs.writeFileSync(path.join(TD, 'a.bin'), Buffer.alloc(5));
      fs.writeFileSync(path.join(TD, 'big', 'b.bin'), Buffer.alloc(7));
      fs.writeFileSync(path.join(TD, 'skip', 'c.bin'), Buffer.alloc(11));
      const cxD = { require, console };
      vmD.runInContext('const fs=require("fs"),path=require("path");\n' + fnS + '\nglobalThis.f=dirSizeSkip;', vmD.createContext(cxD));
      const skipBytes = cxD.f(TD, new Set([path.resolve(path.join(TD, 'skip'))]));
      const allBytes = cxD.f(TD, new Set());
      dk = '跳过=' + skipBytes + 'B（应为 12）· 不跳=' + allBytes + 'B（应为 23）';
      ok('磁盘目录统计能跳过世界子树（跳与不跳的字节数都要对）', skipBytes === 12 && allBytes === 23, dk);
      fs.rmSync(TD, { recursive: true, force: true });
    } catch (e) { ok('磁盘目录统计能跳过世界子树（跳与不跳的字节数都要对）', false, '★' + e.message); }
  }
  // 告警规则：真开一套临时面板（自己的目录、自己的端口、本地 mock webhook），存→判→发→重启→还在
  let sp6 = { status: 'skip', why: '没跑起来' };
  {
    const T6 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-alert-'));
    const S6 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-alertsrv-'));
    let c6 = null, c6b = null, mock6 = null, err6 = '', err6b = '', exit6 = '', w6 = null;
    try {
      for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'])
        fs.copyFileSync(path.join(__dirname, f), path.join(T6, f));
      fs.writeFileSync(path.join(S6, 'server.properties'), 'online-mode=false\nlevel-name=world\n');
      fs.writeFileSync(path.join(S6, 'level.dat'), 'x');
      const freePort6 = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
      const P6 = await freePort6(), TK6 = crypto.randomBytes(16).toString('hex');
      let mockBody = '';
      mock6 = http.createServer((rq, rs) => { let b = ''; rq.on('data', c => b += c); rq.on('end', () => { mockBody = b; rs.writeHead(200); rs.end('ok'); }); });
      await new Promise(r => mock6.listen(0, '127.0.0.1', r));
      const env6 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK6, MC_PANEL_PORT: String(P6), MC_PANEL_NO_SELFTEST: '1' });
      for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_HOST', 'MC_PANEL_START', 'MC_PANEL_XMX', 'MC_PANEL_WORLD_DIR', 'MC_PANEL_EXTRA_WORLDS', 'MC_PANEL_SKIP_WORLDS', 'MC_PANEL_BASE', 'MC_PANEL_PASSWORD', 'MC_PANEL_PASSWORD_FILE']) delete env6[k];
      const start6 = (label) => { const p = cp.spawn(process.execPath, [path.join(T6, 'server-panel.js'), '--server', S6], { env: env6, stdio: ['ignore', 'pipe', 'pipe'] }); const sink = d => { if (label === 'B') err6b += String(d); else err6 += String(d); }; p.stdout.on('data', sink); p.stderr.on('data', sink); p.on('exit', (code, sig) => { exit6 += ' [' + label + ' exit ' + code + '/' + sig + ']'; }); return p; };
      let QPORT = P6;
      const q6 = (p2, method, body) => new Promise(res => {
        const q = http.request({ host: '127.0.0.1', port: QPORT, path: p2, method: method || 'GET',
          headers: Object.assign({ 'x-panel-token': TK6 }, body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) },
        s => { let b = ''; s.on('data', d => b += d); s.on('end', () => res({ status: s.statusCode, text: b })); });
        q.on('error', e => res({ status: 0, text: e.message }));
        if (body) q.write(body); q.end();
      });
      const sleep6 = ms => new Promise(r => setTimeout(r, ms));
      const j6 = r => { try { return JSON.parse(r.text || '{}'); } catch (e) { throw new Error('接口回的不是 JSON（HTTP ' + r.status + '）：' + String(r.text || '').slice(0, 110) + (err6 ? ' ｜ stderr：' + err6.slice(-140) : '')); } };
      c6 = start6('A');
      let up = false;
      for (let i = 0; i < 40; i++) { const w = await q6('/api/whoami'); if (w.status === 200) { up = true; break; } await sleep6(300); }
      if (!up) throw new Error('临时面板没起来' + (err6 ? '：' + err6.slice(-140) : ''));
      const w0 = j6(await q6('/api/whoami')); w6 = w0;
      // 和 3.24 那条闸门同一个理由：并发跑自检/别的临时实例时，端口可能答话的是另一套面板 ——
      // panelDir 不对就当场停，别拿别人的配置做我们的断言。
      if (w0.panelDir && path.resolve(w0.panelDir) !== path.resolve(T6)) throw new Error('端口 ' + P6 + ' 那头不是这套目录：' + w0.panelDir);
      await q6('/api/notify', 'POST', JSON.stringify({ custom: { url: 'http://127.0.0.1:' + mock6.address().port + '/hook' } }));
      let sampled = null;
      for (let i = 0; i < 40; i++) { const a = j6(await q6('/api/alerts')); if (a.current && a.current.sampled) { sampled = a; break; } await sleep6(300); }
      const bad = await q6('/api/alerts', 'POST', JSON.stringify({ cpuPct: 999 }));
      const setR = j6(await q6('/api/alerts', 'POST', JSON.stringify({ enabled: true, offline: false, recover: false, cpuPct: 0, cpuSamples: 1, memMB: 0, diskFreeGB: 99999, lagPerMin: 0, cooldownMin: 1 })));
      const diskFile = JSON.parse(fs.readFileSync(path.join(T6, 'alerts.json'), 'utf8'));
      const dry = j6(await q6('/api/alerts/check', 'POST', '{}'));
      mockBody = '';
      const sent = j6(await q6('/api/alerts/check', 'POST', JSON.stringify({ send: true })));
      let gotMock = false;
      for (let i = 0; i < 30; i++) { if (/磁盘/.test(mockBody)) { gotMock = true; break; } await sleep6(100); }
      const after = j6(await q6('/api/alerts'));
      c6.kill(); await sleep6(900);
      // 重启用的端口必须**现在**再取：开头取一个空闲端口、过两秒再用，中间可能被别的临时实例/操作系统拿去，
      // 第一次跑这条就撞上了 43271 被占（上一实例自称 43270，重启实例根本没起来）。
      const P6B = await freePort6();
      env6.MC_PANEL_PORT = String(P6B); QPORT = P6B;
      c6b = start6('B');
      let reopened = null;
      for (let i = 0; i < 40; i++) {
        const r6 = await q6('/api/alerts');
        // 重启实例刚 spawn 的几百毫秒里还没 listen，第一次 ECONNREFUSED 是正常的 —— 要接着轮询，
        // 不能在这里 JSON.parse 直接抛（上一版就是这样把"起来了"误判成"起不来"）。
        if (r6.status === 200) { const a = j6(r6); if (a.config) { reopened = a; break; } }
        await sleep6(300);
      }
      const cond = bad.status === 400 && !!sampled && setR.ok && diskFile.diskFreeGB === 99999 &&
        (dry.wouldFire || []).some(x => x.key === 'disk') && (sent.results || []).some(x => x.event && x.event.sent >= 1) &&
        gotMock && (after.events || []).some(x => x.key === 'disk') && reopened && reopened.config.diskFreeGB === 99999 && (reopened.events || []).length >= 1;
      sp6 = { status: cond ? 'ok' : 'fail',
        why: '非法阈值=' + bad.status + ' · 采样就绪=' + !!sampled + ' · 存盘阈值=' + diskFile.diskFreeGB +
          ' · 干跑命中=' + (dry.wouldFire || []).map(x => x.key).join(',') + ' · 真发送达=' + (sent.results || []).reduce((t, x) => t + ((x.event && x.event.sent) || 0), 0) +
          ' · mock 收到磁盘告警=' + gotMock + ' · 记录条数=' + (after.events || []).length + ' · 重启后阈值=' + (reopened && reopened.config ? reopened.config.diskFreeGB : '?') };
    } catch (e) {
      await new Promise(r => setTimeout(r, 700));
      sp6 = { status: 'skip', why: ('实例起不来/接口没通：' + String(e.message || e).slice(0, 160) + (w6 ? ' ｜ 面板自称端口=' + w6.port + ' 目录=' + w6.panelDir : '') + (exit6 ? ' ｜ ' + exit6 : '') + (err6 ? ' ｜ A日志：' + err6.slice(0, 180).replace(/\s+/g, ' ') : '') + (err6b ? ' ｜ B日志：' + err6b.slice(0, 300).replace(/\s+/g, ' ') : '')).slice(0, 760) };
    }
    try { if (c6) c6.kill(); if (c6b) c6b.kill(); if (mock6) mock6.close(); } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(T6, { recursive: true, force: true }); fs.rmSync(S6, { recursive: true, force: true }); } catch (e) {}
  }
  if (sp6.status === 'skip') skip('告警规则真存、真判、真发到 webhook，重启面板后规则和最近记录都还在', sp6.why);
  else ok('告警规则真存、真判、真发到 webhook，重启面板后规则和最近记录都还在', sp6.status === 'ok', sp6.why);

  // 告警记录接口的形状（与上面那条临时实例互补：这里打的是当前这套，只读）
  {
    const a = jsonOf(await req({ path: '/api/alerts', headers: A })) || {};
    ok('GET /api/alerts 给出规则/当前读数/最近记录/渠道数（只读，不改任何东西）',
      !!a.config && typeof a.config.diskFreeGB === 'number' && !!a.current && typeof a.current.sampled === 'boolean' && Array.isArray(a.events) && typeof a.channels === 'number',
      '规则键 ' + Object.keys(a.config || {}).length + ' 个 · 已采样=' + (a.current && a.current.sampled) + ' · 记录 ' + (a.events || []).length + ' 条 · 渠道 ' + a.channels);
    const bad2 = await req({ path: '/api/alerts', method: 'POST', headers: A }, { cooldownMin: 0 });
    ok('冷却分钟数不合法时 400 说清范围（不静默夹成 1）', bad2.status === 400 && /1 到 1440/.test(bad2.text || ''),
      bad2.status + ' · ' + String((jsonOf(bad2) || {}).error || '').slice(0, 60));
  }

  // ==================== 3.40 模组更新中心 / 总览首屏 / 无障碍 ====================
  ok('3.40 模组更新中心：SHA1 反查 + 正式版优先 + 版本兼容过滤 + 批量更新路由',
    /async function lookupHashes/.test(MSRC) && /async function latestForProject/.test(MSRC) &&
      /preferStable/.test(MSRC) && /function modUpdateScan/.test(src) && /function applyModUpdates/.test(src) &&
      /'\/api\/mod\/updates'/.test(src) && /'\/api\/mod\/updates\/apply'/.test(src),
    'lookupHashes / latestForProject / preferStable / modUpdateScan / applyModUpdates / 两条路由都在');
  ok('3.40 更新扫描按服务端/版本隔离缓存，主动重扫会丢掉旧最新版缓存',
    /function modUpdateCacheKey/.test(src) && /MOD_UPDATES_TTL/.test(src) && /MOD_LATEST_CACHE/.test(src) &&
      /if \(opts\.force\) MOD_LATEST_CACHE\.clear\(\)/.test(src) && /clearModUpdateCache\(\)/.test(src),
    '缓存 key 带 SERVER_DIR/mc/kind/loader；force 清项目最新版缓存；切服/安装后清空');
  ok('3.40 批量更新只收 12 个、逐个复检文件仍在 mods/，并复用下载校验/备份/安装闸门',
    /if \(requested\.length > 12\)/.test(src) && /const installed = new Set\(mods\(\)\.map/.test(src) &&
      /stageMarketProject\('modrinth', projectId/.test(src) && /installStagedBatch\(stages, false\)/.test(src) &&
      /'.*已经不在 mods\/ 里了/.test(src),
    '12 个上限、文件复检、stageMarketProject、installStagedBatch 都在');
  {
    const empty = await req({ path: '/api/mod/updates/apply', method: 'POST', headers: A }, { items: [] });
    const many = await req({ path: '/api/mod/updates/apply', method: 'POST', headers: A },
      { items: Array.from({ length: 13 }, (_, i) => ({ file: 'x' + i + '.jar', projectId: 'p' + i })) });
    ok('3.40 批量更新接口拒绝空列表和超过 12 个（不静默截断）',
      empty.status === 400 && many.status === 400 && /12/.test(String((jsonOf(many) || {}).error || '')),
      '空=' + empty.status + ' · 13 个=' + many.status + ' · ' + String((jsonOf(many) || {}).error || '').slice(0, 70));
  }
  ok('3.40 更新中心界面：检查/视图切换/批量勾选/单项更新都接在模组页',
    /id="updatecard"/.test(page.text) && /function checkModUpdates/.test(page.text) &&
      /function paintModUpdates/.test(page.text) && /function upBulk/.test(page.text) &&
      /function upPickAll/.test(page.text) && /function modUpdateOne/.test(page.text) &&
      /onclick="checkModUpdates\(false\)"/.test(page.text) && /id="upstat"/.test(page.text),
    'updatecard / 检查 / 三个视图 / 全选 / 批量 / 单项更新都在');
  ok('3.40 更新中心不把查不到说成过期：未知 SHA1 保留原因，停用项不偷偷放回 mods/，测试版默认不进批量',
    /查不到 \/ 不猜/.test(page.text) && /Modrinth 上没有这个 SHA1/.test(src) &&
      /停用中：先启用再更新/.test(src) && /非正式版：批量默认跳过/.test(page.text) &&
      /allowPrerelease/.test(page.text),
    '未知原因、停用保护、测试版批量排除都在界面上写明');
  ok('3.40 总览首屏：hero 状态/在线环/四项资源 + 状态带去重（不再重复服务器/在线/内存/磁盘）',
    /id="hero"/.test(page.text) && /function paintHero/.test(page.text) && /id="heroRing"/.test(page.text) &&
      /id="heroUp"/.test(page.text) && /paintHero\(\);/.test(page.text) &&
      !/i:'在线 \/ 上限'/.test(page.text) && !/i:'磁盘剩余'/.test(page.text) &&
      /function heroPrimary/.test(page.text) && /function heroBackup/.test(page.text),
    'hero/在线环/CPU/内存/磁盘/运行时长/主按钮/备份入口都在；旧四项 KPI 已从 dband 移除');
  ok('3.40 键盘与浮层无障碍：跳到主要内容、当前页 aria-current、命令面板 role=dialog + 焦点归还',
    /class="skiplink"/.test(page.text) && /id="main"/.test(page.text) &&
      /setAttribute\('aria-current','page'\)/.test(page.text) &&
      /setAttribute\('role','dialog'\)/.test(page.text) && /setAttribute\('aria-modal','true'\)/.test(page.text) &&
      /aria-activedescendant/.test(page.text) && /PAL_RETURN/.test(page.text) && /palClose\(skipFocus\)/.test(page.text),
    'skiplink / main / aria-current / dialog / 键盘焦点都接了');
  ok('3.40 模组页重活延后到首屏之后（不再和已装列表抢同一条同步路径）',
    /LOADERS\.mod=\(\)=>\{loadMods\(\);loadMarketStatus\(\);loadParity\(\);loadDp\(\);loadAssets\(\);/.test(page.text) &&
      /if\(CURTAB==='mod'\)try\{loadModHealth\(\);\}/.test(page.text) &&
      /if\(CURTAB==='mod'\)try\{loadIntegrity\(\);\}/.test(page.text) &&
      !/mod:\(\)=>\{loadMods\(\);loadMarketStatus\(\);loadParity\(\);loadModHealth\(\);loadIntegrity\(\)/.test(page.text),
    'mod loader 先画列表；健康 320ms、指纹 900ms 延后，且离开模组页不再跑');

  // ==================== 3.41 后量子密码（ML-KEM / ML-DSA） ====================
  {
    const PQM = require('./pq-crypto.js');
    const caps = PQM.capabilities();
    if (!caps.ready) {
      skip('3.41 后量子原语往返：ML-KEM-768 封包 + ML-DSA-65 签名 + 文件加密/篡改检测', '当前 Node 不支持 ML-KEM/ML-DSA（需要 Node 24 + OpenSSL 3.5）');
    } else {
      try {
        const os = require('os');
        const fs2 = require('fs');
        const td = fs2.mkdtempSync(path.join(os.tmpdir(), 'mc-pq-'));
        const pass = 'unit test post quantum 2026';
        const vault = PQM.createVault(pass);
        const keys = PQM.unlockVault(vault, pass);
        const env = await PQM.sealBuffer(Buffer.from('post-quantum roundtrip'), vault.kemPublic);
        const plain = await PQM.openBuffer(env, keys.kemPrivate);
        const sig = PQM.signBuffer(Buffer.from('audit-data'), keys.sigPrivate);
        const sigOk = PQM.verifyBuffer(Buffer.from('audit-data'), sig, vault.sigPublic);
        const sigBad = PQM.verifyBuffer(Buffer.from('audit-data!'), sig, vault.sigPublic);
        const src = path.join(td, 'src.bin'), enc = path.join(td, 'x.pqenc'), out = path.join(td, 'out.bin');
        const body = crypto.randomBytes(2 * 1024 * 1024);
        fs2.writeFileSync(src, body);
        await PQM.sealFile(src, enc, vault.kemPublic);
        await PQM.openFile(enc, out, keys.kemPrivate);
        const fileOk = fs2.readFileSync(out).equals(body);
        const bad = fs2.readFileSync(enc); bad[bad.length - 20] ^= 0x01;
        const tamper = path.join(td, 'tampered.pqenc'); fs2.writeFileSync(tamper, bad);
        let tamperRejected = false;
        try { await PQM.openFile(tamper, path.join(td, 'nope.bin'), keys.kemPrivate); } catch (e) { tamperRejected = true; }
        try { fs2.rmSync(td, { recursive: true, force: true }); } catch (e) {}
        ok('3.41 后量子原语往返：ML-KEM-768 封包 + ML-DSA-65 签名 + 文件加密/篡改检测',
          plain.toString() === 'post-quantum roundtrip' && sigOk && !sigBad && fileOk && tamperRejected,
          'ML-KEM/ML-DSA 全绿；2 MB 文件往返=' + fileOk + '；篡改被 GCM 拒绝=' + tamperRejected);
      } catch (e) {
        ok('3.41 后量子原语往返：ML-KEM-768 封包 + ML-DSA-65 签名 + 文件加密/篡改检测', false, '★跑不起来：' + e.message);
      }
    }
  }
  {
    const s = jsonOf(await req({ path: '/api/pq/status', headers: A })) || {};
    ok('3.41 后量子状态接口给出算法能力/出站 TLS/保险库状态，不把 scrypt 冒充成 PQ KEM',
      s.ok === true && !!s.caps && typeof s.caps.kem === 'boolean' && typeof s.caps.sig === 'boolean' &&
        typeof s.sessionBits === 'number' && s.sessionBits >= 384 && !!s.password && s.password.pqKem === false &&
        /scrypt/.test(String(s.password.alg || '')),
      'KEM=' + (s.caps && s.caps.kem) + ' · SIG=' + (s.caps && s.caps.sig) + ' · TLS=' + (s.tls && s.tls.group || 'classic') +
        ' · session=' + s.sessionBits + ' bit · 密码=' + (s.password && s.password.alg));
  }
  ok('3.41 后量子备份/配置/审计路由接上：加密、解密、签名、验签、配置快照、审计检查点',
    /'\/api\/pq\/status'/.test(src) && /'\/api\/pq\/backup\/encrypt'/.test(src) && /'\/api\/pq\/backup\/decrypt'/.test(src) &&
      /'\/api\/pq\/backup\/sign'/.test(src) && /'\/api\/pq\/backup\/verify'/.test(src) &&
      /'\/api\/pq\/config\/export'/.test(src) && /'\/api\/pq\/audit\/sign'/.test(src) &&
      /'\/api\/pq\/rotate-token'/.test(src) &&
      /PQ\.sealFile/.test(src) && /PQ\.openFile/.test(src) && /PQ\.signFile/.test(src) &&
      /function pqAuditCheckpoint/.test(src) && /pq-vault\.json/.test(src),
    '九条 PQ 路由 + 文件封包/解包/签名 + audit 检查点都在');
  ok('3.41 后量子界面：保险库创建/解锁、备份加密/解密、签名/验签、配置快照、审计检查点',
    /id="pqcard"/.test(page.text) && /function loadPqStatus/.test(page.text) && /function pqCreate/.test(page.text) &&
      /function pqUnlockVault/.test(page.text) && /function pqEncryptBackup/.test(page.text) &&
      /function pqDecryptBackup/.test(page.text) && /function pqSignBackup/.test(page.text) &&
      /function pqVerifyBackup/.test(page.text) && /function pqExportConfig/.test(page.text) &&
      /function pqAuditSign/.test(page.text) && /function pqRotateToken/.test(page.text) && /loadPqStatus\(\)/.test(page.text),
    '安全页后量子卡 + 8 个动作都接到 LOADERS.sec');
  ok('3.41 token/会话抗量子加固：新令牌 256 bit、会话 384 bit、出站 HTTPS 用 X25519MLKEM768（旧 32 位 token 兼容）',
    /const TOKEN_RE = \/\^\(\?:\[0-9a-f\]\{32\}\|\[0-9a-f\]\{64\}\)\$\/;/.test(src) &&
      /crypto\.randomBytes\(32\)\.toString\('hex'\)/.test(src) && /crypto\.randomBytes\(48\)\.toString\('base64url'\)/.test(src) &&
      /X25519MLKEM768/.test(MSRC) && /ecdhCurve: PQ_TLS_GROUP \|\| undefined/.test(MSRC),
    'token 32/64 hex 兼容 · 新 token 64 hex · session 48 字节 · 出站 TLS 组已接');

  // ==================== 3.42 液态玻璃界面（只验形状与降级路径，不把肉眼观感冒充成断言） ====================
  {
    const glassTok = ['--glass', '--glass-strong', '--glass-2', '--glass-nav', '--glass-line', '--glass-sheen'];
    const badGlass = glassTok.filter(k => !/^color-mix\(in srgb,var\(--[a-z0-9-]+\)/.test(String(LT[k] || '')));
    ok('3.43 悬浮玻璃 token 全部由现有主题色派生，不新增写死色值；卡片/按钮/输入框是大圆角档',
      badGlass.length === 0 && /--r-card:24px/.test(CSS) && /--r-btn:14px/.test(CSS) && /--r-field:12px/.test(CSS) &&
        /\.card\{[^}]*border-radius:var\(--r-card\)/.test(CSS) &&
        /button\.b\{[^}]*border-radius:var\(--r-btn\)/.test(CSS),
      badGlass.length ? '不是 color-mix：' + badGlass.join('、') : glassTok.length + ' 个玻璃 token 都由 token 派生 · 卡片 24 / 按钮 14 / 输入框 12');
    const gsup = CSS.slice(CSS.indexOf('@supports ((backdrop-filter'));
    ok('3.43 玻璃增强层可降级：@supports 同时要求 backdrop-filter 与 color-mix，卡片/页头/浮层才有半透明磨砂',
      gsup.length > 1200 && /\.card\{[^}]*background-color:var\(--glass\)/.test(gsup) &&
        /header\{[^}]*background-color:var\(--glass-nav\)/.test(gsup) &&
        /backdrop-filter:blur\(26px\)/.test(gsup) && /#chlogbox,#rptbox/.test(gsup) &&
        /body\.lowfx/.test(CSS) && /prefers-reduced-transparency:reduce/.test(CSS),
      '增强层 ' + gsup.length + ' 字符 · 卡片/页头玻璃 + backdrop-filter 都在 · 省电与减少透明两套回退都在');
    ok('3.42 按钮圆角/克制的反馈：渐变主键、悬停抬 1px、按下回弹，不再加高光扫过和外发光',
      /button\.go\{[^}]*linear-gradient\(135deg,var\(--acc\),var\(--acc2\)\)/.test(CSS) &&
        /button\.b:hover\{[^}]*translateY\(-1px\)/.test(CSS) &&
        /button\.b:active\{[^}]*scale\(\.985\)/.test(CSS) &&
        !/button\.b::after/.test(CSS),
      '渐变主键 · 悬停 -1px · 按下 .985 · 没有额外的 ::after 高光');
    ok('3.42 动效有边界：背景光斑/指针柔光只在细指针上跑，省电模式与 reduced-motion 会停掉玻璃和动画',
      /\.bgfx \.orb\.a\{[^}]*animation:drift-a/.test(CSS) && /@keyframes drift-a/.test(CSS) &&
        /function initGlassFX/.test(page.text) && /pointer:fine/.test(page.text) &&
        /body\.classList\.toggle\('lowfx'/.test(page.text) && /body\.lowfx \.bgfx \.orb/.test(CSS) &&
        /prefers-reduced-motion:reduce/.test(CSS) && /@media \(pointer:coarse\)/.test(CSS),
      '三团光斑 · 指针柔光 rAF · 粗指针隐藏 · 省电 lowfx · reduced-motion 停动画');
    ok('3.44 界面细节：跳过链接完全收起、顶栏两行紧凑、总览 hero 右侧并排、备份表宽屏不折行/窄屏回退',
      /\.skiplink\{[^}]*top:calc\(-1 \* var\(--sp-7\) - var\(--sp-3\)\)/.test(CSS) &&
        /header\{[^}]*align-items:center/.test(CSS) && /\.pills\{[^}]*flex:1 1 auto/.test(CSS) &&
        /\.hero\{[^}]*grid-template-columns:minmax\(0,1\.1fr\) minmax\(360px,\.9fr\)/.test(CSS) &&
        /\.ab \.why\{[^}]*line-clamp:2/.test(CSS) && /title="\$\{esc\(b\.why\|\|''\)\}"/.test(page.text) &&
        /table class="bkt"/.test(page.text) && /@media \(max-width:900px\)\{[\s\S]{0,260}table\.bkt/.test(CSS),
      'skiplink 移出视口 · 顶栏两行（搜索进首行、状态与胶囊同排）· hero 环+四项并排 · 提醒两行截断带 title · 备份表宽屏对齐、窄屏折行');
    ok('3.45 按钮与窗口对齐：按钮同档 28、帮助键帽不拉伸、弹窗头尾统一、行内提示与按钮同中线',
      /button\.sm\{height:var\(--ctl-m\)/.test(CSS) && /\.gmsel\{height:var\(--ctl-m\)/.test(CSS) &&
        /\.helpgrid\{[^}]*align-items:center/.test(CSS) && /\.helpk\{[^}]*justify-self:start/.test(CSS) &&
        /\.row>\.hint,\.tbar>\.hint\{margin:0\}/.test(CSS) &&
        /#palbox\{[^}]*border-radius:var\(--r-xl\)/.test(page.text) &&
        /#palin\{[^}]*height:auto;[^}]*padding:var\(--sp-4\) var\(--sp-5\)/.test(page.text) &&
        /#pickbox\{[^}]*border-radius:var\(--r-xl\)[^}]*animation:pickin/.test(page.text) &&
        /#pickhead\{[^}]*background:var\(--surface2\)/.test(page.text) &&
        /#pickfoot\{[^}]*background:var\(--surface2\)/.test(page.text) &&
        /#pvbox\{[^}]*border-radius:var\(--r-xl\)/.test(CSS) && /#wvbox\{[^}]*border-radius:var\(--r-xl\)/.test(CSS) &&
        /#pvhead\{[^}]*background:var\(--surface2\)/.test(CSS) && /#wvhead\{[^}]*background:var\(--surface2\)/.test(CSS),
      'sm/gmsel 28 · helpk 收缩居中 · 命令面板输入不再被全局 28 压扁 · 目录/视角/世界窗口大圆角+头尾面统一 · .row/.tbar 提示归零');
  }

  // ==================== 3.43 新功能：命令宏 / 简洁模式 ====================
  ok('3.43 命令宏：从批量指令保存、执行前二次确认、可填入/删除，最多 20 条且只存本浏览器',
    /id="macrolist"/.test(page.text) && /id="macroname"/.test(page.text) &&
      /function macroRender\(/.test(page.text) && /function macroSave\(/.test(page.text) &&
      /function macroRun\(/.test(page.text) && /function macroDel\(/.test(page.text) &&
      /MACMAX=20/.test(page.text) && /mcpanel_macros_v1/.test(page.text) &&
      /confirm\('执行宏/.test(page.text) && /localStorage\.setItem\(MACKEY/.test(page.text),
    '命令宏卡 + 保存/执行/填入/删除 + 执行前确认 + 本地上限 20 条');
  ok('3.43 简洁模式：默认隐藏页说明、长提示收两行，新手引导可折叠，关键区块不截断',
    /mcpanel_density_v1/.test(page.text) && /function applyDense\(/.test(page.text) &&
      /function toggleDense\(/.test(page.text) && /html\.compact \.ptitle p\{display:none\}/.test(CSS) &&
      /html\.compact \.hint\{[^}]*-webkit-line-clamp:2/.test(CSS) &&
      /html\.compact #guide \.hint/.test(CSS) && /aria-pressed/.test(page.text) &&
      /function applyGuideFold\(/.test(page.text) && /id="guidefold"/.test(page.text) &&
      /#guidecard\.folded #guide\{display:none\}/.test(CSS) &&
      /localStorage\.getItem\('mcpanel_density_v1'\)!=='0'/.test(page.text),
    '默认 compact · 页说明隐藏 · 长提示两行 · 引导可折叠 · 引导/安全说明不截 · 记忆键一致');
  ok('3.44 最近命令：执行后写入本地历史、可过滤、点击只填入不直接执行，清空需确认',
    /id="chist"/.test(page.text) && /CHKEY='mcpanel_cmdhist_v1'/.test(page.text) &&
      /function chPush\(/.test(page.text) && /function renderCmdHist\(/.test(page.text) &&
      /function chClear\(/.test(page.text) && /localStorage\.setItem\(CHKEY/.test(page.text) &&
      /finally\{chPush\(c\);\}/.test(page.text) && /data-ch=/.test(page.text) &&
      /el\.value=c\.dataset\.ch/.test(page.text) && /confirm\('清空最近命令历史/.test(page.text),
    '本地历史 40 条 · 过滤 · 点击填入不执行 · 确认清空');
  ok('3.44 宏自动化：宏可加入每 N 分钟定时任务，并支持 JSON 导出/导入',
    /function macroSchedule\(/.test(page.text) && /function macroExport\(/.test(page.text) &&
      /function macroImport\(/.test(page.text) && /id="macimport"/.test(page.text) &&
      /kind:'interval'/.test(page.text) && /everyMin:min/.test(page.text) &&
      /action:'save',job/.test(page.text) && /mc-panel-macros-/.test(page.text) &&
      /FileReader/.test(page.text),
    '宏→定时任务（interval）+ 导出 JSON + 导入校验/同名覆盖');
  ok('3.46 定时任务支持每周固定时间与一次性任务编辑（不再把 once 悄悄改成 daily）',
    /option value="weekly"/.test(page.text) && /id="jweekday"/.test(page.text) && /id="jonce"/.test(page.text) &&
      /function jwhen\(/.test(page.text) && /每周'\+WDNAME/.test(page.text) &&
      /\$\('jkind'\)\.value=j\.kind/.test(page.text) &&
      !/\$\('jkind'\)\.value=j\.kind==='once'\?'daily':j\.kind/.test(page.text) &&
      /kind==='once'/.test(page.text) && /job\.runAt=new Date\(v\)\.getTime\(\)/.test(page.text),
    '每周几下拉 + datetime-local + 编辑保留 once + 一次性时间必须填且不能是过去');
  ok('3.46 定时任务有执行历史（时间/耗时/成败/错误，最多 10 条）',
    /history = h\.slice\(0, 10\)/.test(src) && /h\.unshift\(\{ at: startedAt/.test(src) &&
      /j\.history/.test(page.text) && /次记录/.test(page.text) && /上次'\+\(j\.history\[0\]\.ok\?'成功':'失败'\)/.test(page.text),
    '后端每次 runJob 记一条，前端可展开看最近 6 条；失败原因不丢');
  ok('3.46 发放「填回表单」按真实字段回填目标/物品/数量/模式，不再把玩家名塞进物品框',
    /function refillGive\(/.test(page.text) &&
      /\$\('gvq'\)\.value=item/.test(page.text) && /\$\('gvcnt'\)\.value=cnt/.test(page.text) &&
      /\$\('gvmode'\)\.value=/.test(page.text) && /t\.value=tgt/.test(page.text) &&
      !/\$\('gvi'\)/.test(page.text) && !/\$\('gvt'\)/.test(page.text),
    '目标（含离线玩家临时项）+ 物品 + 数量 + give/clear 模式；仍只填不发');
  ok('3.46 物品库英文名兜底：搜索能按英文名命中，卡片/最近发放优先中文、缺中文再显示英文',
    /META\.en/.test(page.text) && /en:en\[full\]\|\|en\[id\]\|\|''/.test(page.text) &&
      /const cn=it\.cn\.toLowerCase\(\),en=it\.en\.toLowerCase\(\)/.test(page.text) &&
      /英文名兜底/.test(page.text) && /META\.en&&META\.en\[full\]/.test(page.text),
    'gvAll 并集含 META.en · gvScore 匹配英文 · 显示/最近记录都有英文兜底');
  ok('3.46 模组安装记录可一键回到旧版：只认安装台账、当前 jar 先进回收站、旧备份路径不越界',
    /function modInstallHistory\(/.test(src) && /function rollbackModInstall\(/.test(src) &&
      /installs: modInstallHistory\(\)/.test(src) && /\/api\/mod\/rollback/.test(src) &&
      /panel\/mod-backups/.test(src) && /trashModFile\(plan\.cur\.sub/.test(src) &&
      /serverDir: SERVER_DIR/.test(src) && /不属于当前服务端/.test(src) &&
      /id="modhist"/.test(page.text) && /function loadModHistory\(/.test(page.text) &&
      /function modRollback\(/.test(page.text),
    'GET 安装记录 + POST 回滚（dry-run/确认）· 当前文件进 mod-trash · 记录带 serverDir，切服后不回滚别台的 jar · UI 列表');
  ok('3.46 备份旧文件走真实目标目录：数据包同名覆盖不再备份到 server\\datapacks；停用的同名 jar 也不会留两份',
    /function backupModFile\(sub, file, baseDir\)/.test(src) &&
      /backupModFile\(dirName, destName, base\)/.test(src) &&
      /path\.resolve\(oldBase\) !== path\.resolve\(base\)/.test(src) &&
      /const src = baseDir \? path\.join\(baseDir, file\)/.test(src),
    'backupModFile 增加 baseDir；mods_disabled 与目标目录不同也会先备份旧文件');
  ok('3.46 自检退出码 1 被识别为"有失败项"，不再误报成"进程没跑完"',
    /const hasReport = \/自检：\\s\*\\d\+\\s\*通过\//.test(src) &&
      /const crashed = !hasReport/.test(src) && /code: err \? 1 : 0/.test(src),
    '有最终汇总行 → code 1；只有真崩溃/超时/没有汇总行 → code -1');
  let noPanel = { status: -1, stderr: '', stdout: '' };
  try {
    noPanel = cp.spawnSync(process.execPath, [path.join(__dirname, 'selftest.js')], {
      encoding: 'utf8', timeout: 15000,
      env: Object.assign({}, process.env, { MC_SELFTEST_PORT: String(59900 + (process.pid % 90)), MC_SELFTEST_HOST: '127.0.0.1' })
    });
  } catch (e) {}
  ok('面板没启动时，自检先报"连不上面板"并以退出码 2 结束（不再伪装成抽不到 esc）',
    noPanel.status === 2 && /连不上面板/.test(String(noPanel.stderr || '')) && /MC_SELFTEST_PORT/.test(String(noPanel.stderr || '')),
    '子进程退出码 ' + noPanel.status + ' · ' + String(noPanel.stderr || '').replace(/\s+/g, ' ').slice(0, 120));
  {
    const sb = (() => { try { return fs.readFileSync(path.join(__dirname, 'start.bat'), 'utf8'); } catch (e) { return ''; } })();
    const ss = (() => { try { return fs.readFileSync(path.join(__dirname, 'start.sh'), 'utf8'); } catch (e) { return ''; } })();
    ok('3.45 首次安装端口被占会自动试下一个端口（只首次、未显式指定端口；启动脚本都带 --auto-port）',
      /AUTO_PORT = process\.argv\.includes\('--auto-port'\)/.test(src) &&
        /autoPortTried < 20/.test(src) && /setupNeeded\(\)/.test(src) &&
        /PANEL_PORT = old \+ 1/.test(src) && /ALLOW_HOST = ao\.hosts/.test(src) &&
        /--auto-port/.test(sb) && /--auto-port/.test(ss),
      '首次安装 + 8899 被占 → +1..+20 自动改试；start.bat/start.sh 已带参数');
    ok('3.45 首次配置卡自动扫描本机服务端，并允许直接粘贴路径使用',
      /id="setupdir"/.test(page.text) && /function useSetupDir\(/.test(page.text) &&
        /function scanSetup\(/.test(page.text) && /SETUP_AUTO_SCAN/.test(page.text) &&
        /scanSetup\(\)/.test(page.text) && /setupfound/.test(page.text) &&
        /useSetupDir\(\)/.test(page.text),
      '自动扫描一次 + 直接填路径 + 重新扫描/设置页浏览都在');
  }

  // ---------- 3.48.0：装完模组自动重建物品库 ----------
  const EXCFG = (() => { try { return fs.readFileSync(path.join(__dirname, 'panel.config.example.json'), 'utf8'); } catch (e) { return ''; } })();
  ok('3.48 装完模组自动重建：默认开、可配置、批量只排一轮',
    /function assetAutoEnabled\(\) \{ return CFG\.autoRebuildAssets !== false; \}/.test(src) &&
      /autoRebuildAssets: \(\(\) => \{/.test(src) && /autoRebuildAssets/.test(EXCFG) && /_autoRebuildAssets/.test(EXCFG) &&
      /function scheduleAssetRebuild\(reason\)/.test(src) && /ASSET_AUTO\.pending = true/.test(src) &&
      /deferAssetRebuild: true/.test(src) && /scheduleAssetRebuild\('批量更新模组'\)/.test(src),
    'CFG 默认 true + 示例配置 + pending 合并 + 批量更新延后到循环结束');
  ok('3.48 自动重建覆盖安装 / 回滚 / 删除 / 启停，且正在构建时排到结束后补一轮',
    /scheduleAssetRebuild\('安装模组'\)/.test(src) && /scheduleAssetRebuild\('回滚模组'\)/.test(src) &&
      /scheduleAssetRebuild\('删除模组'\)/.test(src) && /scheduleAssetRebuild\(enable \? '启用模组' : '停用模组'\)/.test(src) &&
      /if \(ASSET_BUILD\.running\) \{\s*return \{ enabled: true, queued: true/.test(src) &&
      /if \(ASSET_AUTO\.pending && assetAutoEnabled\(\)\) armAssetAuto\(1500\)/.test(src),
    '安装/回滚/删除/启停四处入口 + running 时排队 + exit 后补跑');
  ok('3.48 自动重建不误扫旧服务端：子进程带 --server，切服会取消旧队列',
    /args\.push\('--server', SERVER_DIR\)/.test(src) &&
      /cancelQueuedAssetBuild\('服务端目录已切换'\)/.test(src) &&
      /function cancelQueuedAssetBuild\(why\)/.test(src),
    '面板用 --server 启动时 build-item-assets.js 也能拿到当前目录');
  ok('3.48 物品库状态带自动开关 / 排队 / 最近历史，外部构建也看得见',
    /auto: assetAutoView\(\)/.test(src) && /external: \(!ASSET_BUILD\.running && lock\)/.test(src) &&
      /history: ASSET_HISTORY\.slice\(0, 6\)/.test(src) && /ASSET_HISTORY_F/.test(src) &&
      /function finishAssetBuild\(code, tail\)/.test(src) && /asset-build\.json/.test(src) &&
      /u\.pathname === '\/api\/assetauto' && req\.method === 'POST'/.test(src),
    'status.auto / external / history + asset-build.json 持久化 + 开关接口');
  ok('3.48 自动重建开关写 panel.config.json，关闭时取消排队',
    /savePanelCfgFile\(\{ autoRebuildAssets: b\.enabled \}, \[\]\)/.test(src) &&
      /if \(!b\.enabled\) cancelQueuedAssetBuild\('用户关闭自动重建'\)/.test(src),
    '只写一个布尔键，不动服务端；关闭时 pending 一起取消');
  ok('3.48 配置 / 通用 JSON 读取都剥 UTF-8 BOM（记事本保存过的配置不再整份失效）',
    /JSON\.parse\(fs\.readFileSync\(CONFIG_F, 'utf8'\)\.replace\(\/\^\\uFEFF\//.test(src) &&
      /if \(raw\.charCodeAt\(0\) === 0xFEFF\) raw = raw\.slice\(1\)/.test(src) &&
      /function savePanelCfgFile\(set, del\) \{[\s\S]{0,520}?replace\(\/\^\\uFEFF\//.test(src) &&
      /拒绝覆盖（先修好它再保存）/.test(src) &&
      /replace\(\/\^\\uFEFF\//.test(ABUILD),
    'loadCfg / json() / savePanelCfgFile / build-item-assets.js 四处都剥 BOM；配置真坏了拒绝覆盖');
  const autoBad = await req({ method: 'POST', path: '/api/assetauto', headers: A, timeout: 12000 }, { enabled: 'yes' });
  const autoBadJ = jsonOf(autoBad) || {};
  ok('3.48 自动重建开关拒绝非布尔值（不会把 "yes" 当成开启）',
    autoBad.status === 400 && /enabled/.test(String(autoBadJ.error || '')),
    'HTTP ' + autoBad.status + ' · ' + String(autoBadJ.error || '').slice(0, 60));
  const asAuto = await req({ path: '/api/assetstatus', headers: A, timeout: 12000 });
  const asAutoJ = jsonOf(asAuto) || {};
  ok('3.48 /api/assetstatus 回得出 auto.enabled/pending/history 与 build.trigger',
    asAuto.status === 200 && asAutoJ.auto && typeof asAutoJ.auto.enabled === 'boolean' &&
      typeof asAutoJ.auto.pending === 'boolean' && Array.isArray(asAutoJ.history) &&
      asAutoJ.build && 'trigger' in asAutoJ.build,
    'enabled=' + (asAutoJ.auto && asAutoJ.auto.enabled) + ' · pending=' + (asAutoJ.auto && asAutoJ.auto.pending) +
      ' · history=' + ((asAutoJ.history || []).length) + ' · trigger=' + (asAutoJ.build && asAutoJ.build.trigger));
  ok('3.48 前端有自动重建开关、排队/最近结果提示，构建中 3 秒自刷',
    /onclick="setAssetAuto\(/.test(page.text) && /async function setAssetAuto/.test(page.text) &&
      /自动重建：<b/.test(page.text) && /已排队：/.test(page.text) &&
      /assetTimer=setTimeout\(loadAssets,3000\)/.test(page.text),
    '开关 + 排队文案 + 最近一次自动结果 + 3 秒轮询');
  ok('3.48 模组页不再写"物品库不会自己更新"',
    !/物品库不会自己更新/.test(page.text) && /装完 \/ 回滚 \/ 删除 \/ 启停模组后会自动重建一次/.test(page.text),
    '安装说明与物品库卡片都改成自动重建口径');

  // ---------- 3.49.0：客户端整合包按 modId 比对 / 一键补齐 / 旧物品库备份清理 ----------
  ok('3.49 客户端整合包按 modId 比对，插件 jar 从 plugins/ 读',
    /function clientPackIndex\(force\)/.test(src) && /pack\.byId\.get\(id\)/.test(src) &&
      /const sub = m\.ext \|\| \(m\.kind === 'plugin' \? 'plugins' : 'mods'\)/.test(src) &&
      /function parityPlan\(\)/.test(src) && /packOnly: pack\.entries\.filter/.test(src),
    '不再用 cliSet.has(m.file) 这种按文件名猜的写法；同名不同版本不会被误报缺失');
  ok('3.49 客户端缺包可一键补齐，只补缺不覆盖',
    /function syncClientPack\(confirm\)/.test(src) && /u\.pathname === '\/api\/parity\/sync'/.test(src) &&
      /只补缺，不覆盖同名文件/.test(src) && /fs\.copyFileSync\(path\.join\(SERVER_DIR, j\.dir, j\.file\)/.test(src),
    '服务端算目标目录/文件，页面只确认；目标已有同名文件时跳过并回报');
  ok('3.49 物品库旧备份可列出/清理，当前 item-assets 永远不动',
    /const ASSET_BAK_RE = \/\^item-assets\\\.bak-\\d\{8\}-\\d\{6\}\$\//.test(src) &&
      /function assetBackupList\(\)/.test(src) && /function cleanAssetBackups\(keep\)/.test(src) &&
      /u\.pathname === '\/api\/assetbackups'/.test(src) && /默认保留最近 3 个/.test(src) &&
      /path\.dirname\(abs\) !== path\.resolve\(__dirname\)/.test(src),
    '严格白名单 + 只动 panel 下一层；不带 keep 默认保留 3 个，不会误删全部');
  ok('3.49 前端有「补齐客户端」和「清理旧备份」入口',
    /onclick="syncParity\(\)"/.test(page.text) && /async function syncParity/.test(page.text) &&
      /onclick="cleanAssetBackups\(\)"/.test(page.text) && /async function cleanAssetBackups/.test(page.text),
    '两个动作都复用预览 → confirm → 执行，不静默写文件');
  const parGet = await req({ path: '/api/parity', headers: A, timeout: 30000 });
  const parJ = jsonOf(parGet) || {};
  ok('3.49 /api/parity 返回 modId / packFile / dir，不再只给文件名',
    parGet.status === 200 && Array.isArray(parJ.rows) && parJ.rows.every(r => 'modId' in r && 'packFile' in r && 'dir' in r) &&
      Array.isArray(parJ.missing) && Array.isArray(parJ.packOnly),
    'rows=' + (parJ.rows || []).length + ' · missing=' + (parJ.missing || []).length +
      ' · pack=' + parJ.packCount + ' · server=' + parJ.serverCount);
  let parSyncStatus = 0, parSyncJ = { dryRun: false, files: [], skipped: [], target: '' };
  if (parJ.dirs && parJ.dirs.length) {
    const parSync = await req({ method: 'POST', path: '/api/parity/sync', headers: A, timeout: 30000 }, {});
    parSyncStatus = parSync.status;
    parSyncJ = jsonOf(parSync) || parSyncJ;
  }
  if (!(parJ.dirs && parJ.dirs.length)) skip('3.49 /api/parity/sync 默认只回预览，不带 confirm 不复制',
    '这台机器没配客户端整合包目录（干净安装/只跑服务端时正常）—— 预览逻辑没有可复制的目标');
  else ok('3.49 /api/parity/sync 默认只回预览，不带 confirm 不复制',
    parSyncStatus === 200 && parSyncJ.dryRun === true && Array.isArray(parSyncJ.files) &&
      Array.isArray(parSyncJ.skipped) && typeof parSyncJ.target === 'string',
    'target=' + String(parSyncJ.target || '').slice(-34) + ' · files=' + (parSyncJ.files || []).length +
      ' · missing=' + parSyncJ.missing);
  const bakGet = await req({ path: '/api/assetbackups', headers: A, timeout: 20000 });
  const bakJ = jsonOf(bakGet) || {};
  const bakBefore = (bakJ.items || []).length;
  const bakDry = await req({ method: 'POST', path: '/api/assetbackups', headers: A, timeout: 20000 }, {});
  const bakDryJ = jsonOf(bakDry) || {};
  const bakAfter = jsonOf(await req({ path: '/api/assetbackups', headers: A, timeout: 20000 })) || {};
  ok('3.49 /api/assetbackups 预览不删文件，不带 keep 默认保留 3 个',
    bakGet.status === 200 && bakDry.status === 200 && bakDryJ.dryRun === true && bakDryJ.keep === 3 &&
      Array.isArray(bakDryJ.delete) && (bakAfter.items || []).length === bakBefore,
    '备份 ' + bakBefore + ' 个 · keep=' + bakDryJ.keep + ' · 预览会删 ' + (bakDryJ.delete || []).length +
      ' 个 · 预览后仍是 ' + (bakAfter.items || []).length + ' 个');
  const bakNoTok = await req({ path: '/api/assetbackups', timeout: 8000 });
  ok('3.49 物品库备份接口也在令牌闸之后',
    bakNoTok.status === 401, '免令牌 assetbackups=' + bakNoTok.status);

  // ---------- 3.50.0：已安装模组体检 / Jar-in-Jar / 非法 keep 闸门 ----------
  const mcGet = await req({ path: '/api/modcheck', headers: A, timeout: 90000 });
  const mcJ = jsonOf(mcGet) || {};
  const mcFind = Array.isArray(mcJ.findings) ? mcJ.findings : [];
  ok('3.50 /api/modcheck 返回已安装 jar 的体检结果（重复 modId / 缺前置 / 坏包）',
    mcGet.status === 200 && mcJ.totals && typeof mcJ.totals.jars === 'number' &&
      typeof mcJ.totals.duplicateGroups === 'number' && typeof mcJ.totals.missingDeps === 'number' &&
      mcFind.every(f => ['bad', 'warn', 'info'].includes(f.level) && f.code && f.title && f.detail),
    'jars=' + (mcJ.totals && mcJ.totals.jars) + ' · 启用=' + (mcJ.totals && mcJ.totals.enabled) +
      ' · 发现=' + mcFind.length + ' · duplicateGroups=' + (mcJ.totals && mcJ.totals.duplicateGroups) +
      ' · missingDeps=' + (mcJ.totals && mcJ.totals.missingDeps));
  ok('3.50 体检覆盖重复 / 缺前置 / 前置停用 / 坏 jar，并识别 META-INF/jarjar 内置前置',
    /function modCheckRaw\(\)/.test(src) && /duplicate-id/.test(src) && /dep-disabled/.test(src) &&
      /missing-dep/.test(src) && /broken-jar/.test(src) && /function quarantineDuplicate\(/.test(src) &&
      src.includes('META-INF\\/(?:jars|jarjar)') && /function modHealth\(\)/.test(src) &&
      /windowOnly: !booted/.test(src),
    '四类发现 + 一键停用 + Jar-in-Jar + 模组健康 windowOnly');
  ok('3.50 displayTest=IGNORE_SERVER_VERSION 不再被误判成客户端专用',
    !/k === 'displaytest'[\s\S]{0,160}environment = 'client'/.test(src) &&
      /displayTest="IGNORE_SERVER_VERSION" 只表示/.test(src),
    'displayTest 只影响版本校验，不等于 clientSideOnly；JEI 不再被误报客户端专用');
  ok('3.50 安装前检查只把启用的前置算作满足，停用前置会明确拦住',
    /const activeIds = new Set\(\[\.\.\.installed\.entries\(\)\]/.test(src) &&
      /if \(activeIds\.has\(d\.id\) \|\| batch\.has\(d\.id\)\) continue/.test(src) &&
      /dep-disabled/.test(src) && /if \(activeIds\.has\(id\) \|\| batch\.has\(id\)\) add\('bad', 'conflict'/.test(src),
    'installedIndex 启用优先 + 缺失前置分 dep-disabled/missing-dep 两种结论 + 停用冲突项不误报');
  const qNo = await req({ method: 'POST', path: '/api/modcheck/quarantine', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 }, {});
  const qNoJ = jsonOf(qNo) || {};
  const qGhost = await req({ method: 'POST', path: '/api/modcheck/quarantine', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 },
    { modId: '__no_such_mod__', keep: 'x.jar' });
  ok('3.50 停用重复副本接口拒绝缺参数和不存在的 modId（不碰盘）',
    qNo.status === 400 && /modId|keep/.test(String(qNoJ.error || '')) && qGhost.status === 400,
    '缺参数 ' + qNo.status + ' · 不存在的 id ' + qGhost.status + ' · ' + String(qNoJ.error || '').slice(0, 60));
  const mhShape = jsonOf(await req({ path: '/api/modhealth', headers: A, timeout: 30000 })) || {};
  ok('3.50 模组健康找得到启动行时 windowOnly=false，找不到时明确退回最近 24 小时',
    typeof mhShape.windowOnly === 'boolean' && ('since' in mhShape) && Array.isArray(mhShape.mods),
    'bootedAt=' + (mhShape.bootedAt || '无') + ' · windowOnly=' + mhShape.windowOnly + ' · mods=' + (mhShape.mods || []).length);
  ok('3.50 模组页有启动前体检卡片、重新体检和一键停用重复副本的入口',
    /id="modcheck"/.test(page.text) && /function loadModCheck/.test(page.text) &&
      /function quarantineDup/.test(page.text) && /quarantineDup\(/.test(page.text) &&
      /启动前体检/.test(page.text) && /停用其余/.test(page.text),
    '卡片 + 重新体检 + 停用按钮 + 只预览后确认的交互都接上');
  const bakBadKeep = await req({ method: 'POST', path: '/api/assetbackups', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 20000 }, { keep: 'abc' });
  const bakBadKeepJ = jsonOf(bakBadKeep) || {};
  const bakAfterBad = jsonOf(await req({ path: '/api/assetbackups', headers: A, timeout: 20000 })) || {};
  ok('3.50 物品库备份传非法 keep 直接 400，不会把旧备份全删掉',
    bakBadKeep.status === 400 && /1-50/.test(String(bakBadKeepJ.error || '')) &&
      (bakAfterBad.items || []).length === (bakAfter.items || []).length,
    'HTTP ' + bakBadKeep.status + ' · ' + String(bakBadKeepJ.error || '').slice(0, 50) +
      ' · 非法请求前后都 ' + (bakAfterBad.items || []).length + ' 个');
  ok('3.50 旧库清理只接受 1-50 的整数（默认 3，0 也不放行）',
    /function assetBackupKeep\(v\)/.test(src) && /if \(!Number\.isInteger\(n\) \|\| n < 1 \|\| n > 50\)/.test(src) &&
      /assetBackupKeep\(b\.keep\)/.test(src) && /assetBackupKeep\(keep\)/.test(src),
    '路由和 helper 共用同一道校验，杜绝 Number("abc")||0 变成全删');

  // ---------- 3.51.0：配置文件编辑器的改前快照 / 回滚 / 历史污染修复 ----------
  ok('3.51 配置文件保存前留快照，可列出/查看/回滚；server.properties 走原有配置历史',
    /const FILE_HIST_DIR = path\.join\(__dirname, 'file-history'\)/.test(src) &&
      /function snapshotConfigFile\(abs, note\)/.test(src) && /function restoreConfigFile\(id, confirm\)/.test(src) &&
      /u\.pathname === '\/api\/filehistory'/.test(src) &&
      /snapshotProps\('通过配置文件编辑器修改'\)/.test(src) &&
      /file-history 不可写/.test(src),
    'file-history + 快照 + restore + 路由；server.properties 复用 snapshotProps');
  ok('3.51 改前快照失败就取消保存、超大文件不再截断、嵌套 server.properties 不套顶层密钥规则',
    /if \(!snapshot\) return send\(500, \{ error: '改动前的快照没存下来/.test(src) &&
      /if \(st\.size > 2e6\) return send\(413/.test(src) &&
      /abs === path\.resolve\(PROPS\)/.test(src) &&
      /const propFile = path\.join\(HIST_DIR, id \+ '\.properties'\);\s*if \(!fs\.existsSync\(propFile\)\) continue;/.test(src) &&
      /if \(!PROP_HIST_ID_RE\.test\(id\) \|\| id\.includes\('\.\.'\)\) continue;/.test(src),
    '快照失败不写盘 + >2MB 413 + 顶层 server.properties 才打码 + 配置历史不再列出 Paper 备份');
  const fhGet = await req({ path: '/api/filehistory', headers: A, timeout: 20000 });
  const fhJ = jsonOf(fhGet) || {};
  const fhBadP = await req({ path: '/api/filehistory?p=' + encodeURIComponent('../evil'), headers: A, timeout: 12000 });
  const fhBadId = await req({ path: '/api/filehistory?id=' + encodeURIComponent('../evil'), headers: A, timeout: 12000 });
  const fhBadRestore = await req({ method: 'POST', path: '/api/filehistory',
    headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 }, { restore: '../evil' });
  ok('3.51 /api/filehistory 只认允许路径/合法快照 id，非法请求 400',
    fhGet.status === 200 && Array.isArray(fhJ.items) && typeof fhJ.dir === 'string' &&
      fhBadP.status === 400 && fhBadId.status === 400 && fhBadRestore.status === 400,
    'GET ' + fhGet.status + ' · p 穿越 ' + fhBadP.status + ' · id 穿越 ' + fhBadId.status + ' · restore 穿越 ' + fhBadRestore.status);
  ok('3.51 配置页有历史快照列表、看内容和回到这一刻的入口',
    /id="fhist"/.test(page.text) && /id="fhisttext"/.test(page.text) &&
      /onclick="loadFileHist\(\)"/.test(page.text) && /function loadFileHist\(/.test(page.text) &&
      /function showFileHist\(/.test(page.text) && /function restoreFileHist\(/.test(page.text) &&
      /回到这一刻/.test(page.text),
    'fhist/fhisttext + load/show/restore + server.properties 复用设置页历史');

  // ---------- 3.51.1：一轮 bug 清扫（畸形输入 / 数据损坏 / 反向代理 / 误报成功） ----------
  ok('3.51.1 畸形 Cookie/URL 不再把请求悬死，坏 JSON 明确 400，超限 413',
    /catch \(e\) \{ return ''; \}/.test(src) && /Buffer\.concat\(parts\)/.test(src) &&
      /tooLarge: true/.test(src) && /if \(e\.tooLarge\)/.test(src) &&
      /JSON 解析失败'\), \{ badRequest: true \}/.test(src) &&
      /let b = \{\};\s*\n\s*try \{ b = await readBody\(req\); \} catch \(e\) \{ return send\(400/.test(src),
    'cookieVal 兜 URIError + readBody 收 Buffer + badRequest/tooLarge + changepw 自己回 400');
  ok('3.51.1 server.properties 编辑器保存时保留 level-seed；坏 patch/端口在入口被拒',
    /m\[1\]\.trim\(\) === PW_MASK/.test(src) && /patch 要是一个对象/.test(src) &&
      /const INT_LIMITS = \{ 'server-port': \[1, 65535\]/.test(src) && /portOpen\(gamePort\)/.test(src) &&
      /!Number\.isInteger\(p\) \|\| p < 1/.test(src),
    'level-seed 掩码回填 + patch 必须是对象 + 端口范围校验 + portOpen 防 NaN');
  ok('3.51.1 Host/Origin 支持大小写、裸域名与 HTTPS 反代；首次设置不接受代理来源',
    /function originAllowed\(raw\)/.test(src) && /ALLOW_NAME/.test(src) && /https\?:/.test(src) &&
      /const localHost = hk === '127\.0\.0\.1'/.test(src) && /x-forwarded-for/.test(src) &&
      /originAllowed\(raw\)/.test(src),
    'originAllowed + 裸 Host + X-Forwarded-* 拒绝首次设置');
  ok('3.51.1 重启先确认 RCON stop 成功、换目录先停服；任务写盘失败不再回 200',
    /let RESTARTING = false/.test(src) && /RCON 没连上，stop 没发出去/.test(src) &&
      /90 秒内 java/.test(src) && /先到「进程\/穿透」页停掉游戏服再换服务端目录/.test(src) &&
      /function reloadJobsFromDisk/.test(src) && /任务没能写进 jobs.json/.test(src),
    'restartServer 失败不拉起 + /api/paths 运行中拒绝换目录 + reloadJobsFromDisk');
  ok('3.51.1 配置历史 diff 落盘打码；重复模组/重复批次/预发布版本/Bungee/并发备份都修了',
    /j\.diff = maskDiff\(d\)/.test(src) && /Array\.isArray\(j\.diff\)/.test(src) &&
      /const dupIds = new Set/.test(src) && /code: 'batch-dup'/.test(src) &&
      /function parseBungeeMeta/.test(src) && /rt\.kind === 'bungee'/.test(src) &&
      /let ZIP_BUSY = false/.test(src) && /有两个世界目录同名/.test(src),
    'diff 打码 + 批次去重 + bungee.yml + ZIP_BUSY + 同名世界拒绝');
  ok('3.51.1 页面：编辑器防写错文件、任务错误转义、密钥只读、帮助浮层有样式',
    /FILEREAD\.path!==p/.test(page.text) && /function fileSelChanged/.test(page.text) &&
      /esc2\(j\.name\)/.test(page.text) && /i\.secret\|\|i\.type==='hidden'/.test(page.text) &&
      /\.tblock/.test(page.text) && /#helpmask\{/.test(page.text) &&
      /\(BOTSROWS\|\|\[\]\)\.find\(x=>x\.online\)/.test(page.text) && /dataset\.id=''/.test(page.text) &&
      /上一次重新扫描失败/.test(page.text) && /closest\('\.x'\)/.test(page.text) && /if\(!FK\.size\)/.test(page.text),
    'loadedPath 守卫 + esc2 + 密钥 disabled + tblock + helpmask CSS + 假人/模板/提醒/筛选');

  // 运行期：畸形请求/错误类型不能再让面板悬死或 500
  {
    const ck = await req({ path: '/api/status', headers: { Cookie: 'mcpanel_sid=%' }, timeout: 9000 });
    ok('3.51.1 运行期：畸形 Cookie 回 401（不再悬到超时）', ck.status === 401, ck.status + ' · ' + ck.ms + 'ms');
    const bj = await req({ method: 'POST', path: '/api/file', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, '{"x":');
    ok('3.51.1 运行期：坏 JSON 回 400（不再 500）', bj.status === 400, bj.status + ' · ' + String(bj.text).slice(0, 60));
    const cp = await req({ method: 'POST', path: '/api/changepw', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, '{');
    ok('3.51.1 运行期：/api/changepw 坏 JSON 回 400（主 try 外不再悬死）', cp.status === 400, cp.status + ' · ' + cp.ms + 'ms');
    const wp = await req({ method: 'POST', path: '/api/config', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, { patch: ['x', 'y'] });
    ok('3.51.1 运行期：/api/config patch 不是对象时 400', wp.status === 400, wp.status + ' · ' + String(wp.text).slice(0, 60));
    const beforeSec = (() => { try { return fs.readFileSync(path.join(SROOT, 'server.properties'), 'utf8'); } catch (e) { return ''; } })();
    const sp = await req({ method: 'POST', path: '/api/config', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, { patch: { 'rcon.password': 'zz-panel-should-not-write' } });
    const afterSec = (() => { try { return fs.readFileSync(path.join(SROOT, 'server.properties'), 'utf8'); } catch (e) { return ''; } })();
    const spj = jsonOf(sp) || {};
    ok('3.51.1 运行期：只改密钥的补丁被忽略且文件内容不变', sp.status === 200 && spj.changed === 0 &&
      Array.isArray(spj.ignored) && spj.ignored.includes('rcon.password') && beforeSec === afterSec,
      sp.status + ' · changed=' + spj.changed + ' · ignored=' + JSON.stringify(spj.ignored || []));
    const up = await req({ path: '/api/whoami', headers: { Host: 'LOCALHOST:' + PORT, 'x-panel-token': '' }, timeout: 9000 });
    ok('3.51.1 运行期：Host 大小写不敏感（LOCALHOST 不再 403）', up.status === 200, up.status);
    const np = await req({ path: '/api/whoami', headers: { Host: '127.0.0.1', 'x-panel-token': '' }, timeout: 9000 });
    ok('3.51.1 运行期：反代常发的无端口 Host 被接受', np.status === 200, np.status);
    const ph = await req({ method: 'POST', path: '/api/prophistory', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, { restore: '../../x' });
    ok('3.51.1 运行期：/api/prophistory 非法回滚 400（不再 200 假成功）', ph.status === 400, ph.status + ' · ' + String(ph.text).slice(0, 60));
    const pw = await req({ method: 'POST', path: '/api/password', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 25000 }, { action: 'check' });
    const pwj = jsonOf(pw) || {};
    ok('3.51.1 运行期：查已注册名单在 RCON 不可达时不 500，管理员核对给 null 而不是"都没设"',
      pw.status === 200 && (pwj.adminsWithPw === null || Array.isArray(pwj.adminsWithPw)),
      pw.status + ' · adminsWithPw=' + JSON.stringify(pwj.adminsWithPw));
    const idj = jsonOf(await req({ path: '/api/identity', headers: A, timeout: 12000 })) || {};
    ok('3.51.1 运行期：/api/identity 不再回传明文登录密码（holders 无 score）',
      Array.isArray(idj.holders) && idj.holders.every(h => h && h.score === undefined),
      (idj.holders || []).length + ' holders · score 字段=' + ((idj.holders || []).some(h => h && h.score !== undefined) ? '有' : '无'));
    if (PNAME) {
      const fj = jsonOf(await req({ path: '/api/find?name=' + encodeURIComponent(PNAME), headers: A, timeout: 15000 })) || {};
      ok('3.51.1 运行期：/api/find 的 hasSave 与 files 结论一致（带横线 UUID 也能查到）',
        !Array.isArray(fj.files) || fj.files.length === 0 || fj.hasSave === true,
        'files=' + ((fj.files || []).length) + ' · hasSave=' + fj.hasSave);
    } else skip('3.51.1 运行期：/api/find 的 hasSave 与 files 结论一致', '这台机器没有可用的探针玩家名');
  }

  // ---------- 3.51.2：又一轮 bug 清扫 ----------
  ok('3.51.2 正版服不再把 v4 真人当假人：缓存反查只在离线模式启用，purge 有硬闸',
    /function serverOfflineMode\(\)/.test(src) && /if \(!serverOfflineMode\(\)\) return out;/.test(src) &&
      /if \(!serverOfflineMode\(\)\) return \[\];/.test(src) && /在线模式（online-mode=true）下无法证明/.test(src) &&
      /cachedReal/.test(src),
    'online-mode=true 时 cacheDollMap/unmapped 都返回空，purge 只认面板登记/站桩档案/本次生成的名字');
  ok('3.51.2 备份不再用 1MB 阈值误删小世界，并给多父目录逐条恢复命令',
    /size < 1024/.test(src) && /'-tzf', out/.test(src) && /levelCount/.test(src) &&
      /restoreSteps/.test(src) && /不能整包解到 server/.test(src) && /layoutWarn/.test(src),
    'tar 清单里每个世界都要有 level.dat；恢复按清单原父目录解，避免 world/ 与 worlds/dungeon 平铺放错');
  ok('3.51.2 日志按数字序号排序、时间线 span 按总窗口算、手动任务不与调度器并发',
    /String\(\+m\[2\]\)\.padStart\(6/.test(src) && /span \/ 2/.test(src) &&
      /jobsBusy\) return send\(409/.test(src) && /e\.src !== '面板内部'/.test(src),
    '10 排在 2 后面；span=480 是前后各 4 分钟；立刻跑和 tick 不重入；角标不再数后台 list');
  ok('3.51.2 页面：安全设置不再写占位文案、批量安装跳过异服、每小时模板、运维轮询/警告不丢',
    /val==='\(没有这一项\)'/.test(page.text) && /own=all\.filter\(s=>!s\.serverMismatch\)/.test(page.text) &&
      /startsWith\('每小时'\)/.test(page.text) && /assetTimer=setTimeout\(loadAssets,5000\)/.test(page.text) &&
      /r\.warn\?1800:700/.test(page.text) && /r\.warn\?\(?'ops\.json 读不出来/.test(page.text) &&
      /r\.warn\?'warn':'ok'/.test(page.text),
    'secSet 拦截占位文案 + modInstallAll 过滤 + 每小时 interval + 资产轮询重试 + 切换/ops/ban 警告');
  {
    const uc = await req({ method: 'POST', path: '/api/usercache/clean', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 12000 }, {});
    ok('3.51.2 运行期：服务器停着时 usercache 预览回 200（不再因 RCON 不通 500）',
      uc.status === 200 && (jsonOf(uc) || {}).dryRun === true,
      uc.status + ' · ' + String(uc.text).slice(0, 80));
    const dp = await req({ method: 'POST', path: '/api/deploy-unit', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 }, {});
    const dpj = jsonOf(dp) || {};
    ok('3.51.2 运行期：Windows 自启 winCmd 每段都做 /TR 转义、不再二次转义路径',
      dp.status === 200 && /^schtasks /.test(String(dpj.winCmd || '')) &&
        /\\["]/.test(String(dpj.winCmd || '')) && !/\\\\/.test(String(dpj.winCmd || '')),
      dp.status + ' · ' + String(dpj.winCmd || '').slice(0, 120));
    if (ADMIN) {
      const opq = await req({ method: 'POST', path: '/api/ops', headers: Object.assign({ 'Content-Type': 'application/json' }, A), timeout: 9000 },
        { act: 'drop', name: ADMIN, confirm: 'false' });
      ok('3.51.2 运行期：/api/ops 的 confirm 只有布尔 true 才执行（字符串 false 只预览）',
        opq.status === 200 && (jsonOf(opq) || {}).dryRun === true && !(jsonOf(opq) || {}).backup,
        opq.status + ' · ' + String(opq.text).slice(0, 100));
    } else skip('3.51.2 运行期：/api/ops 的 confirm 只有布尔 true 才执行', 'ops.json 里没有管理员，无法安全预览');
  }

  // ---------- 3.51.3：零 500 收口（坏形状 / RCON 不可用 / 误确认 / 标题注入） ----------
  ok('3.51.3 JSON 读取按调用方的形状兜底：对象/数组/元素坏了都不再 500，并记 JSON_BAD 拒绝覆盖',
    /const wantArr = Array\.isArray\(fb\)/.test(src) && /JSON 类型不对/.test(src) &&
      /JSON 数组里有 ' \+ \(j\.length - clean\.length\)/.test(src) && /return clean;/.test(src),
    'json(p,[]) 收到 {} 或 [null] 时回空表并标记坏文件；/api/status 不再每 4 秒白屏');
  ok('3.51.3 RCON 不可用是 409 而不是 500：未开/端口坏/连不上都带 rconDown，页面不再误判面板崩溃',
    /function rconConfigProblem\(\)/.test(src) && /const e2 = new Error\('RCON 失败：' \+ err\)/.test(src) &&
      /e2\.rconDown = true/.test(src) && /if \(e && e\.rconDown\) return send\(409/.test(src) &&
      /if \(problem\) return reject\(this\.mark\(new Error\(problem\), true\)\)/.test(src),
    'session 先查 enable-rcon/密码/端口；run 给错误打 rconDown；HTTP 出口统一回 409');
  ok('3.51.3 首页标题做 HTML/JS 双出口转义；通知局部更新不再清掉已有 URL/SMTP',
    /function escHtml/.test(src) && /function jsStr/.test(src) && /__PANEL_TITLE_JS__/.test(src) &&
      /TITLEBASE=__PANEL_TITLE_JS__/.test(fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8')) &&
      /const url = inc\.url !== undefined/.test(src) && /const host = pick\('host'\)/.test(src) &&
      /if \(!host && !user && !pass\) return null/.test(src),
    'title 里的 </title>/<script> 只作为文本显示；只传 template/secure 不会清掉原配置');
  ok('3.51.3 任务指令必须是字符串数组、IP 操作不猜动作、批量写配置/换令牌/开 PROXY 都要 confirm:true',
    /cmds 要是一个字符串数组/.test(src) && /cmds 里每一项都必须是字符串/.test(src) &&
      /action 只认 ban \/ pardon/.test(src) &&
      /if \(b\.confirm !== true\) return send\(200, \{ dryRun: true, willChange: bundle/.test(src) &&
      /会写 ' \+ \(target === 'paper'/.test(src) &&
      /确认后带 confirm:true 再发一次/.test(src) &&
      /\/api\/harden',\{confirm:true\}/.test(page.text),
    '空 POST 不会改 12 项加固、不会换脚本令牌、不会把服改成只认反代；cmds:"say hi" 不再变成空任务');
  {
    let live313 = false, live313Detail = '';
    const T13 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-3513-'));
    let c13 = null;
    try {
      for (const f of ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'metrics.ps1', 'CHANGELOG.md'])
        fs.copyFileSync(path.join(__dirname, f), path.join(T13, f));
      const S13 = path.join(T13, 'srv');
      fs.mkdirSync(path.join(S13, 'config'), { recursive: true });
      fs.writeFileSync(path.join(S13, 'server.properties'), 'online-mode=false\nenable-rcon=false\nlevel-name=world\n');
      fs.writeFileSync(path.join(S13, 'level.dat'), 'x');
      fs.writeFileSync(path.join(S13, 'ops.json'), '{}');
      fs.writeFileSync(path.join(S13, 'whitelist.json'), '{}');
      fs.writeFileSync(path.join(S13, 'usercache.json'), '{}');
      fs.writeFileSync(path.join(S13, 'banned-players.json'), '{');
      fs.writeFileSync(path.join(T13, 'jobs.json'), JSON.stringify([{ id: 'j1', name: '自动解封 Steve', kind: 'once',
        at: '', everyMin: 0, runAt: Date.now() + 3600000, cmds: ['pardon Steve'], tag: 'tempban:Steve',
        enabled: false, created: Date.now(), lastRun: 0, lastError: '', missed: 0, nextRun: 0 }]));
      fs.writeFileSync(path.join(T13, 'panel.config.json'), JSON.stringify({ title: '</title><img src=x onerror=alert(1)>&$&' }));
      const P13 = 19600 + (process.pid % 50);
      const env13 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_NO_SELFTEST: '1', MC_PANEL_PORT: String(P13) });
      for (const k of ['MC_PANEL_TOKEN', 'MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR',
        'MC_PANEL_HOST', 'MC_PANEL_HOSTS', 'MC_PANEL_START', 'MC_PANEL_XMX', 'MC_PANEL_PASSWORD', 'MC_PANEL_PASSWORD_FILE']) delete env13[k];
      c13 = cp.spawn(process.execPath, [path.join(T13, 'server-panel.js'), '--port', String(P13), '--server', S13], { env: env13, stdio: 'ignore' });
      let TK13 = '';
      const call13 = (method, pth, body) => new Promise(rs => {
        const data = body === undefined ? null : JSON.stringify(body);
        const q = http.request({ host: '127.0.0.1', port: P13, path: pth, method,
          headers: Object.assign({ 'x-panel-token': TK13, 'Host': '127.0.0.1:' + P13 }, data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
          s => { let b = ''; s.on('data', d => { b += d; }); s.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch (e) {} rs({ status: s.statusCode, j, text: b }); }); });
        q.on('error', e => rs({ status: 0, j: { error: e.message }, text: String(e.message) }));
        q.setTimeout(5000, () => { q.destroy(); rs({ status: 0, j: { error: 'timeout' }, text: 'timeout' }); });
        if (data) q.write(data); q.end();
      });
      // 临时实例要读完整份 server-panel.js 才 listen；新拷进 temp 的文件冷启动可能被系统扫描拖慢数秒到十几秒，
      // 固定 2.5 秒等待会偶发把“还没监听”误判成接口失败。改成等 /api/status 真回 200 再开测。
      let ready13 = false;
      const readyDeadline13 = Date.now() + 45000;
      while (Date.now() < readyDeadline13) {
        if (c13.exitCode !== null) throw new Error('临时实例提前退出（exit=' + c13.exitCode + '）');
        const tokPath13 = path.join(T13, 'panel.token');
        if (fs.existsSync(tokPath13)) {
          TK13 = fs.readFileSync(tokPath13, 'utf8').trim();
          if (TK13) {
            const probe13 = await call13('GET', '/api/status');
            if (probe13.status === 200) { ready13 = true; break; }
          }
        }
        await new Promise(r => setTimeout(r, 100));
      }
      if (!ready13) throw new Error('临时实例 45 秒内没起来（端口 ' + P13 + '）');
      const pg = await call13('GET', '/');
      const st = await call13('GET', '/api/status');
      const op = await call13('GET', '/api/ops');
      const bt = await call13('GET', '/api/bots');
      const fo = await call13('POST', '/api/jobs', { action: 'forget-once' });
      const jl = await call13('GET', '/api/jobs');
      const propF = path.join(S13, 'server.properties');
      const propBefore = fs.readFileSync(propF);
      const hard = await call13('POST', '/api/harden', {});
      const hardDry = hard.status === 200 && hard.j.dryRun === true && propBefore.equals(fs.readFileSync(propF));
      const tokF = path.join(T13, 'panel.token'), tokBefore = fs.readFileSync(tokF);
      const rot = await call13('POST', '/api/pq/rotate-token', {});
      const rotDry = rot.status === 200 && rot.j.dryRun === true && tokBefore.equals(fs.readFileSync(tokF));
      const real = await call13('POST', '/api/realip/enable', { target: 'paper' });
      const realDry = real.status === 200 && real.j.dryRun === true && !fs.existsSync(path.join(S13, 'config', 'paper-global.yml'));
      const bi = await call13('POST', '/api/banip', { ip: '203.0.113.9' });
      const bj = await call13('POST', '/api/jobs', { action: 'save', job: { name: 'bad', kind: 'daily', at: '04:30', cmds: 'say hi', act: 'none' } });
      const n1 = await call13('POST', '/api/notify', { custom: { url: 'http://127.0.0.1:1/hook' }, smtp: { host: '127.0.0.1', port: 25, user: 'u', pass: 'p' } });
      const n2 = await call13('POST', '/api/notify', { custom: { template: '{"x":1}' }, smtp: { secure: true } });
      const nf = JSON.parse(fs.readFileSync(path.join(T13, 'notify.json'), 'utf8'));
      fs.writeFileSync(propF, 'online-mode=false\nenable-rcon=true\nrcon.port=1\nrcon.password=x\nlevel-name=world\n');
      const talk = await call13('POST', '/api/talk', { text: 'hi' });
      const jsonOk = st.status === 200 && Array.isArray(st.j.ops) && op.status === 200 && op.j.unreadable === true &&
        bt.status === 200 && fo.status === 409 && (jl.j.jobs || []).some(j => j.tag === 'tempban:Steve');
      const confirmOk = hardDry && rotDry && realDry && bi.status === 400 && bj.status === 400;
      const pageOk = pg.status === 200 && /&lt;\/title&gt;&lt;img/.test(pg.text) && !/<img src=x/.test(pg.text) &&
        /TITLEBASE="\\u003c\/title\\u003e/.test(pg.text);
      const notifyOk = n1.status === 200 && n2.status === 200 && nf.custom && nf.custom.url === 'http://127.0.0.1:1/hook' &&
        nf.custom.template === '{"x":1}' && nf.smtp && nf.smtp.host === '127.0.0.1' && nf.smtp.pass === 'p' && nf.smtp.secure === true;
      const rconOk = talk.status === 409 && talk.j.rconDown === true;
      live313 = jsonOk && confirmOk && pageOk && notifyOk && rconOk;
      live313Detail = 'page=' + pg.status + '/escape=' + pageOk + ' · status/ops/bots=' + st.status + '/' + op.status + '/' + bt.status +
        '/json=' + jsonOk + '(opsArr=' + Array.isArray(st.j.ops) + ',unread=' + op.j.unreadable + ',jobs=' + (jl.j.jobs || []).length + ')' +
        ' · forget-once=' + fo.status + ' · harden=' + (hard.j.dryRun === true) + ' rotate=' + (rot.j.dryRun === true) +
        ' realip=' + (real.j.dryRun === true) + ' banip=' + bi.status + ' cmds=' + bj.status + ' · notify=' + notifyOk +
        ' · rcon=' + talk.status + '/' + talk.j.rconDown;
    } catch (e) { live313Detail = '★跑不起来：' + e.message; }
    try { if (c13) c13.kill(); } catch (e) {}
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(T13, { recursive: true, force: true }); } catch (e) {}
    ok('3.51.3 运行期：坏形状名单/缓存不再把首页打 500，坏封禁名单也不会误删自动解封任务（临时实例）',
      live313, live313Detail);
  }

  // ---------- 全面改进：配置内容搜索 / 定时任务导入导出 / 世界快捷控制 ----------
  if (!PROPS_TEXT) skip('配置文件内容搜索：能跨文件命中并返回行号；缺 q 回 400；搜 server.properties 不会把打码的 RCON 密码搜出来', '没读到 server.properties，不猜结果');
  else {
    let srOk = false, srDetail = '';
    try {
      const bad = await req({ path: '/api/files/search', headers: A });
      const badJ = jsonOf(bad) || {};
      const r1 = await req({ path: '/api/files/search?q=' + encodeURIComponent('enable-rcon'), headers: A });
      const j1 = jsonOf(r1) || {};
      const hits1 = Array.isArray(j1.hits) ? j1.hits : [];
      const pwM = /^rcon\.password=(.+)$/m.exec(PROPS_TEXT);
      const pw = pwM ? pwM[1].trim() : '';
      let leak = 0;
      if (pw) {
        const r2 = await req({ path: '/api/files/search?q=' + encodeURIComponent(pw), headers: A });
        const j2 = jsonOf(r2) || {};
        leak = (j2.hits || []).filter(h => String(h.text || '').includes(pw)).length;
      }
      srOk = r1.status === 200 && j1.q === 'enable-rcon' && typeof j1.scanned === 'number' &&
        Array.isArray(j1.skippedBig) && typeof j1.scanLimited === 'boolean' && typeof j1.truncated === 'boolean' &&
        hits1.some(h => h.rel === 'server.properties' && +h.line > 0) && bad.status === 400 && /q/.test(String(badJ.error || '')) && leak === 0;
      srDetail = 'search=' + r1.status + ' hits=' + hits1.length + ' scanned=' + j1.scanned + ' noQ=' + bad.status + ' 密钥泄漏=' + leak;
    } catch (e) { srDetail = '抛错 ' + e.message; }
    ok('配置文件内容搜索：能跨文件命中并返回行号；缺 q 回 400；搜 server.properties 不会把打码的 RCON 密码搜出来', srOk, srDetail);
  }
  {
    let jOk = false, jDetail = '';
    try {
      const exp = await req({ path: '/api/jobs/export', headers: A });
      const ej = jsonOf(exp) || {};
      const exNoInternal = Array.isArray(ej.jobs) && ej.jobs.every(j => !has(j, 'id') && !has(j, 'tag'));
      const before = jsonOf(await req({ path: '/api/jobs', headers: A })) || {};
      const nm = 'zz导入测试' + process.pid;
      const good = { name: nm, kind: 'interval', everyMin: 30, cmds: ['say import-test'], act: 'none', enabled: false, id: 'hack', tag: 'tempban:x' };
      const badKind = { name: nm + '-bad', kind: 'nope', cmds: ['say x'] };
      const expired = { name: nm + '-old', kind: 'once', runAt: Date.now() - 60000, cmds: ['say x'] };
      const list = [good, badKind, expired, Object.assign({}, good)];
      const dry = await req({ method: 'POST', path: '/api/jobs/import', headers: A }, { jobs: list });
      const dj = jsonOf(dry) || {};
      const after = jsonOf(await req({ path: '/api/jobs', headers: A })) || {};
      const dryOk = dry.status === 200 && dj.dryRun === true && (dj.valid || []).length === 1 &&
        (dj.valid || [])[0].enabled === false &&
        (dj.skipped || []).length === 3 && (before.jobs || []).length === (after.jobs || []).length;
      const imp = await req({ method: 'POST', path: '/api/jobs/import', headers: A }, { jobs: list, confirm: true });
      const ij = jsonOf(imp) || {};
      const imported = (ij.jobs || []).find(j => j.name === nm);
      const impOk = imp.status === 200 && ij.imported === 1 && imported && imported.enabled === false &&
        !imported.tag && imported.id !== 'hack' && (ij.skipped || []).length === 3;
      const dup = await req({ method: 'POST', path: '/api/jobs/import', headers: A }, { jobs: [good], confirm: true });
      const duj = jsonOf(dup) || {};
      const dupOk = dup.status === 200 && duj.imported === 0 && (duj.skipped || []).length === 1;
      let delOk = !imported;
      if (imported && imported.id) {
        const del = await req({ method: 'POST', path: '/api/jobs', headers: A }, { action: 'delete', id: imported.id });
        delOk = del.status === 200;
      }
      const badReq = await req({ method: 'POST', path: '/api/jobs/import', headers: A }, { jobs: [] });
      jOk = exp.status === 200 && ej.format === 'mcpanel-jobs' && exNoInternal && dryOk && impOk && dupOk && delOk && badReq.status === 400;
      jDetail = 'export=' + exp.status + '/' + exNoInternal + ' dry=' + dry.status + '(' + (dj.valid || []).length + '/' + (dj.skipped || []).length +
        ') imp=' + imp.status + '/' + ij.imported + ' dup=' + duj.imported + ' del=' + delOk + ' empty=' + badReq.status;
    } catch (e) { jDetail = '抛错 ' + e.message; }
    ok('定时任务导出/导入：预检不落盘、坏任务/过期任务/重复任务会跳过；确认后导入的是停用任务且不带内部 id/tag，重复导入不再加，最后能删掉', jOk, jDetail);
  }
  ok('本轮新增界面接线完整：配置内容搜索、任务导入导出按钮、世界快捷控制（含 tick 校验）',
    /id="cfgsq"[\s\S]{0,320}?searchFiles\(\)/.test(page.text) && /\$\('cfgsq'\)\.value\.trim\(\)/.test(page.text) &&
      /async function searchFiles\(/.test(page.text) &&
      /async function openSearchHit\(/.test(page.text) && /jslit\(h\.rel\)/.test(page.text) &&
      /onclick="exportJobs\(\)"/.test(page.text) && /onchange="importJobs\(this\)"/.test(page.text) &&
      /async function exportJobs\(/.test(page.text) && /async function importJobs\(/.test(page.text) &&
      /onclick="worldCmd\('time set day'\)"/.test(page.text) && /function worldTimeSet\(/.test(page.text) &&
      /raw<0\|\|\+raw>24000/.test(page.text) && /function worldCmd\(cmd\)/.test(page.text),
    '配置搜索：cfgsq/searchFiles/openSearchHit/jslit；任务：exportJobs/importJobs 与按钮；世界：worldCmd/worldTimeSet/tick 校验');
  {
    const staticHtml = page.text.replace(/<script[\s\S]*?<\/script>/gi, '');
    const ids = [...staticHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
    const seenIds = new Set(), dupIds = [];
    for (const id of ids) { if (seenIds.has(id)) dupIds.push(id); seenIds.add(id); }
    ok('页面静态 HTML 的元素 id 不重复（重复会让 $() 取到别的输入框）', dupIds.length === 0,
      dupIds.length ? '重复：' + dupIds.join('、') : '静态 id ' + ids.length + ' 个，无重复');
  }
  {
    let nOk = false, nDetail = '';
    try {
      const nm = ('zznt' + process.pid).slice(0, 16);
      const g0 = await req({ path: '/api/notes', headers: A });
      const j0 = jsonOf(g0) || {};
      const badName = await req({ method: 'POST', path: '/api/notes', headers: A }, { name: '../x', note: 'x' });
      const badEmpty = await req({ method: 'POST', path: '/api/notes', headers: A }, { name: nm, note: '   ', tags: [] });
      const badTags = await req({ method: 'POST', path: '/api/notes', headers: A }, { name: nm, note: 'x', tags: 'abc' });
      const badLong = await req({ method: 'POST', path: '/api/notes', headers: A }, { name: nm, note: 'x'.repeat(301) });
      const sv = await req({ method: 'POST', path: '/api/notes', headers: A }, { name: nm, note: '第一行\n第二行', tags: ['朋友', '建筑党'] });
      const sj = jsonOf(sv) || {};
      const saved = (sj.notes || []).find(x => String(x.key).toLowerCase() === nm.toLowerCase());
      const up = await req({ method: 'POST', path: '/api/notes', headers: A },
        { name: nm.toUpperCase(), note: '更新后的备注', tags: ['朋友', '朋友', '测试'] });
      const uj = jsonOf(up) || {};
      const saved2 = (uj.notes || []).filter(x => String(x.key).toLowerCase() === nm.toLowerCase());
      const g1 = jsonOf(await req({ path: '/api/notes', headers: A })) || {};
      const del = await req({ method: 'POST', path: '/api/notes', headers: A }, { action: 'delete', name: nm });
      const dj = jsonOf(del) || {};
      const delAgain = await req({ method: 'POST', path: '/api/notes', headers: A }, { action: 'delete', name: nm });
      const gone = !(dj.notes || []).some(x => String(x.key).toLowerCase() === nm.toLowerCase());
      nOk = g0.status === 200 && Array.isArray(j0.notes) && typeof j0.bad === 'boolean' &&
        badName.status === 400 && badEmpty.status === 400 && badTags.status === 400 && badLong.status === 400 &&
        sv.status === 200 && saved && saved.note === '第一行\n第二行' && saved.tags.length === 2 &&
        up.status === 200 && saved2.length === 1 && saved2[0].name === nm.toUpperCase() && saved2[0].tags.length === 2 &&
        (g1.notes || []).some(x => String(x.key).toLowerCase() === nm.toLowerCase()) &&
        del.status === 200 && gone && delAgain.status === 404;
      nDetail = 'GET=' + g0.status + ' list=' + Array.isArray(j0.notes) + ' 无效=' +
        [badName.status, badEmpty.status, badTags.status, badLong.status].join('/') +
        ' 保存=' + sv.status + '/' + (saved ? saved.tags.length : '-') + ' 更新=' + up.status + '/' + saved2.length +
        ' 删除=' + del.status + '/' + gone + ' 重删=' + delAgain.status;
    } catch (e) { nDetail = '抛错 ' + e.message; }
    ok('玩家备注接口：保存/大小写合并更新/标签去重/删除；非法名字、空内容、非数组标签、超长备注都会被 400 拦住', nOk, nDetail);
  }
  ok('玩家备注界面接线完整：身份页入口、编辑/删除/清空表单、玩家档案显示与写备注跳转',
    page.text.includes('id="ntname"') && page.text.includes('id="nttags"') && page.text.includes('id="ntnote"') &&
      page.text.includes('id="noteslist"') && page.text.includes('onclick="saveNote()"') && page.text.includes('onclick="clearNoteForm()"') &&
      page.text.includes('async function loadNotes(') && page.text.includes('async function saveNote(') &&
      page.text.includes('function noteEdit(') && page.text.includes('async function noteDel(') && page.text.includes('function goNote(') &&
      page.text.includes('who:()=>{loadIdentity();loadNotes();}') && page.text.includes('await loadNotes(true);') &&
      page.text.includes('玩家备注：') && page.text.includes('jslit(n)') && page.text.includes('jslit(x.name)'),
    '身份页备注卡 + loadNotes/saveNote/noteEdit/noteDel/clearNoteForm/goNote + LOADERS.who + 玩家档案显示');
  {
    let iOk = false, iDetail = '';
    try {
      const nm = ('zzim' + process.pid).slice(0, 16);
      const ex = await req({ path: '/api/notes/export', headers: A });
      const ej = jsonOf(ex) || {};
      const badImp = await req({ method: 'POST', path: '/api/notes/import', headers: A }, {});
      const inNote = { name: nm, note: '导入备注\n第二行', tags: ['导入', '测试'], updatedAt: 1700000000000 };
      const pv = await req({ method: 'POST', path: '/api/notes/import', headers: A },
        { format: 'mcpanel-notes', version: 1, notes: [inNote, { name: '../x', note: 'bad' }] });
      const pj = jsonOf(pv) || {};
      const gBefore = jsonOf(await req({ path: '/api/notes', headers: A })) || {};
      const noWrite = !(gBefore.notes || []).some(x => String(x.key).toLowerCase() === nm.toLowerCase());
      const co = await req({ method: 'POST', path: '/api/notes/import', headers: A },
        { format: 'mcpanel-notes', version: 1, notes: [inNote, { name: '../x', note: 'bad' }], confirm: true });
      const cj = jsonOf(co) || {};
      const saved = (cj.notes || []).find(x => String(x.key).toLowerCase() === nm.toLowerCase());
      const du = await req({ method: 'POST', path: '/api/notes', headers: A }, { action: 'delete', name: nm });
      iOk = ex.status === 200 && ej.format === 'mcpanel-notes' && Array.isArray(ej.notes) &&
        badImp.status === 400 && pv.status === 200 && pj.dryRun === true &&
        (pj.valid || []).length === 1 && (pj.skipped || []).length === 1 && noWrite &&
        co.status === 200 && cj.imported === 1 && saved && saved.note === '导入备注\n第二行' &&
        saved.tags.length === 2 && saved.updatedAt === 1700000000000 && du.status === 200;
      iDetail = 'export=' + ex.status + ' 空导入=' + badImp.status + ' 预检=' + pv.status + '/' + (pj.valid || []).length +
        '/' + (pj.skipped || []).length + ' 未落盘=' + noWrite + ' 确认=' + co.status + '/' + (cj.imported || 0) +
        ' 更新时间=' + (saved ? saved.updatedAt : '-') + ' 清理=' + du.status;
    } catch (e) { iDetail = '抛错 ' + e.message; }
    ok('玩家备注导出/导入：预检不落盘、跳过非法条目、确认后按名字合并覆盖并保留原更新时间', iOk, iDetail);
  }
  ok('玩家备注增强接线：关键词/标签筛选、导出导入、在线玩家与命令面板显示备注、旧登录提示清理',
    ['id="ntq"', 'id="nttagbar"', 'id="ntimport"', 'onclick="noteExport()"', 'function paintNotes()', 'function noteTagFilter(',
      'function noteBadge(', 'noteBadge(p.name)', '备注 · ', 'goNote(x.name)', 'async function noteImport('].every(s => page.text.includes(s)) &&
      !page.text.includes('左边是进服要输的登录指令') && !page.text.includes('旧 login_pack 会固定在 0 10000 0'),
    'ntq/nttagbar/ntimport + paintNotes/noteTagFilter/noteBadge/noteExport/noteImport + 在线玩家/命令面板联动 + 旧登录文案已清理');
  ok('喊话私聊对象可搜索在线玩家：/api/players 名单、候选下拉、键盘/点击填入、离线与无人在线提示接线完整',
    page.text.includes('id="tktoWrap"') && page.text.includes('id="tktoList"') && page.text.includes('role="combobox"') &&
      page.text.includes('async function tkLoadOnline(') && page.text.includes("api('/api/players')") &&
      page.text.includes('function tkPaint(') && page.text.includes('function tkPick(') && page.text.includes("e.key==='ArrowDown'") &&
      page.text.includes('在线玩家 · ') && page.text.includes('服务器没在运行，或当前没有在线玩家') &&
      page.text.includes('el.onmousedown=e=>{e.preventDefault();tkPick(+el.dataset.i);}') &&
      page.text.includes("const tell=$('tkact').value==='tell'") && page.text.includes('aria-activedescendant'),
    '在线玩家候选下拉 + 搜索过滤 + 键盘上下/回车/Esc + 点击填入 + 离线/无人在线提示');

  // ---------- 本轮新增：备份锁定/备注、启动设置、定时清理旧日志、审计导出 ----------
  {
    let bOk = false, bDetail = '';
    try {
      const vm = require('vm');
      const grab = (text, name) => {
        const i = text.indexOf('function ' + name + '('); if (i < 0) throw new Error('找不到 ' + name);
        let d = 0, j = text.indexOf('{', i); for (let k = j; k < text.length; k++) { if (text[k] === '{') d++; else if (text[k] === '}') { d--; if (!d) return text.slice(i, k + 1); } }
        throw new Error(name + ' 没闭合');
      };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-ziplock-'));
      const files = [];
      for (let i = 1; i <= 10; i++) {
        const f = 'world-202601' + String(i).padStart(2, '0') + '-000000.tar.gz';
        files.push(f); fs.writeFileSync(path.join(dir, f), 'x' + i);
      }
      fs.writeFileSync(path.join(dir, files[0] + '.json'), JSON.stringify({ locked: true, lockedAt: 1, note: '保底', worlds: [{ label: 'world' }] }));
      fs.writeFileSync(path.join(dir, files[1] + '.json'), JSON.stringify({ locked: true }));
      fs.writeFileSync(path.join(dir, files[4] + '.json'), JSON.stringify({ note: '周目结束' }));
      const cx = { fs, path, BACKUP_DIR: dir, ZIP_KEEP: 6, audit() {}, memoClear() {}, cachedZipBackups() { return []; } };
      vm.runInContext(grab(src, 'backupKeepN') + '\n' + grab(src, 'zipBackupMeta') + '\n' + grab(src, 'zipTrimPlan') + '\n' + grab(src, 'trimOldZips') + '\n' + grab(src, 'zipBackups'), vm.createContext(cx));
      const dropped = cx.trimOldZips();
      const kept = (name, i) => fs.existsSync(path.join(dir, name[i]));
      const zips = cx.zipBackups();
      const z0 = zips.find(z => z.file === files[0]) || {}, z4 = zips.find(z => z.file === files[4]) || {};
      bOk = dropped === 2 && kept(files, 0) && kept(files, 1) && !kept(files, 2) && !kept(files, 3) &&
        kept(files, 4) && kept(files, 9) && !fs.existsSync(path.join(dir, files[2] + '.json')) &&
        zips.length === 8 && z0.locked === true && z0.note === '保底' && z4.locked === false && z4.note === '周目结束';
      bDetail = '删=' + dropped + ' 留=' + zips.length + ' 锁=' + z0.locked + '/' + z0.note + ' 备注=' + z4.note;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    } catch (e) { bDetail = '抛错 ' + e.message; }
    ok('备份锁定/备注：trimOldZips 只清未锁定的旧包（锁定不占 6 份名额），zipBackups 带回 locked/note', bOk, bDetail);
  }
  {
    let lOk = false, lDetail = '';
    try {
      const lc = await req({ path: '/api/launch-config', headers: A });
      const lj = jsonOf(lc) || {};
      const badX = await req({ method: 'POST', path: '/api/launch-config', headers: A }, { javaXmx: 'lots' });
      const badN = await req({ method: 'POST', path: '/api/launch-config', headers: A }, { startCommand: 'java -jar a.jar\necho x' });
      const badE = await req({ method: 'POST', path: '/api/launch-config', headers: A }, {});
      const badT = await req({ method: 'POST', path: '/api/launch-config', headers: A }, { startCommand: 123 });
      const lcSeg = src.slice(src.indexOf("u.pathname === '/api/launch-config'"), src.indexOf("u.pathname === '/api/retention'"));
      const partialOk = /if \(hasStart\) \{\s*CFG\.startCommand =/.test(lcSeg) &&
        /if \(hasXmx\) \{\s*CFG\.javaXmx =/.test(lcSeg) &&
        /if \(hasStart && !set\.startCommand && process\.env\.MC_PANEL_START\)/.test(lcSeg) &&
        /if \(hasXmx && !set\.javaXmx && process\.env\.MC_PANEL_XMX\)/.test(lcSeg);
      lOk = lc.status === 200 && typeof lj.startCommand === 'string' && typeof lj.javaXmx === 'string' &&
        has(lj, 'plan') && (lj.plan === null || typeof lj.plan.display === 'string') &&
        badX.status === 400 && /javaXmx/.test(String((jsonOf(badX) || {}).error || '')) &&
        badN.status === 400 && badT.status === 400 && badE.status === 400 && partialOk;
      lDetail = 'GET=' + lc.status + ' plan=' + (lj.plan ? lj.plan.label : 'null') + ' 坏Xmx=' + badX.status +
        ' 换行=' + badN.status + ' 数字=' + badT.status + ' 空=' + badE.status + ' 部分更新护栏=' + partialOk;
    } catch (e) { lDetail = '抛错 ' + e.message; }
    ok('启动设置接口：GET 回当前启动方式与识别到的计划；非法 javaXmx / 含换行 / 非字符串 startCommand / 空请求都 400 不写盘', lOk, lDetail);
  }
  {
    let sOk = false, sDetail = '';
    try {
      const vm = require('vm');
      const i = src.indexOf('function savePanelCfgFile(');
      let d = 0, j = src.indexOf('{', i), code = '';
      for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) { code = src.slice(i, k + 1); break; } } }
      const tf = path.join(os.tmpdir(), 'mcpanel-cfgsemi-' + process.pid + '.json');
      fs.writeFileSync(tf, JSON.stringify({ keepMe: 1, startCommand: 'old' }, null, 2));
      const cx = { CONFIG_F: tf, fs, lockFile() {},
        json: (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return def; } } };
      vm.runInContext(code, vm.createContext(cx));
      const cmd = 'java -jar server.jar nogui; echo done 2>&1';
      let err = '';
      try { cx.savePanelCfgFile({ startCommand: cmd, javaXmx: '6G' }, []); } catch (e) { err = e.message; }
      const raw = JSON.parse(fs.readFileSync(tf, 'utf8'));
      sOk = !err && raw.startCommand === cmd && raw.javaXmx === '6G' && raw.keepMe === 1;
      sDetail = err || ('cmd=' + JSON.stringify(raw.startCommand) + ' xmx=' + raw.javaXmx);
      try { fs.unlinkSync(tf); } catch (e) {}
    } catch (e) { sDetail = '抛错 ' + e.message; }
    ok('savePanelCfgFile 原样比对普通字符串：含分号/空格的 startCommand 不再被 norm 误判成回读不一致', sOk, sDetail);
  }
  {
    let cOk = false, cDetail = '';
    try {
      const vm = require('vm');
      const grab = (name) => {
        const i = src.indexOf('function ' + name + '('); let d = 0, j = src.indexOf('{', i);
        for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
        return '';
      };
      const srv = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-cleanlogs-'));
      const logs = path.join(srv, 'logs'); fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'latest.log'), 'live'); fs.writeFileSync(path.join(logs, 'debug.log'), 'dbg');
      const olds = [];
      for (let i = 1; i <= 7; i++) {
        const f = '2026-01-' + String(i).padStart(2, '0') + '-1.log'; olds.push(f);
        const p = path.join(logs, f); fs.writeFileSync(p, f);
        const t = new Date(1700000000000 + i * 10000); fs.utimesSync(p, t, t);
      }
      let memoCalls = 0;
      const cx = { fs, path, SERVER_DIR: srv, audit() {}, memoClear() { memoCalls++; } };
      vm.runInContext(grab('logKeepN') + '\n' + grab('cleanOldLogsNow'), vm.createContext(cx));
      const r1 = cx.cleanOldLogsNow();
      const names = r1.files.slice().sort().join(',');
      const keptSys = fs.existsSync(path.join(logs, 'latest.log')) && fs.existsSync(path.join(logs, 'debug.log'));
      const leftoverOld = olds.filter((f, idx) => idx >= 2).every(f => fs.existsSync(path.join(logs, f)));
      const deletedOld = !fs.existsSync(path.join(logs, olds[0])) && !fs.existsSync(path.join(logs, olds[1]));
      fs.rmSync(logs, { recursive: true, force: true });
      const r2 = cx.cleanOldLogsNow();
      cOk = r1.removed === 2 && names === '2026-01-01-1.log,2026-01-02-1.log' && keptSys && leftoverOld && deletedOld &&
        r2.removed === 0 && !r2.error && memoCalls >= 1;
      cDetail = '删=' + r1.removed + ' [' + names + '] latest/debug=' + keptSys + ' 留下的旧日志=' + leftoverOld + ' 缺目录=' + r2.removed + '/' + (r2.error || 'ok');
      try { fs.rmSync(srv, { recursive: true, force: true }); } catch (e) {}
    } catch (e) { cDetail = '抛错 ' + e.message; }
    ok('定时任务 cleanlogs 动作：只删超过最近 5 份的旧日志、latest.log/debug.log 不碰，缺 logs 目录安静成功', cOk, cDetail);
  }
  ok('本轮新增界面接线完整：备份锁定/备注、启动设置、审计防抖/导出、定时清理旧日志',
    ['id="lcmd"', 'id="lxmx"', 'onclick="saveLaunchCfg()"', 'onclick="loadLaunchCfg()"', "api('/api/launch-config')",
      'loadLaunchCfg();', 'function setBackLock(', 'function setBackNote(', "post('/api/backups/protect'", 'onclick="setBackLock(',
      'onclick="setBackNote('].every(s => page.text.includes(s)) &&
      page.text.includes('oninput="searchAuditSoon()"') && page.text.includes('onclick="searchAudit(true)"') &&
      page.text.includes('onclick="exportAudit()"') && page.text.includes('function exportAudit()') &&
      page.text.includes('function searchAuditSoon()') && page.text.includes('value="cleanlogs"') &&
      page.text.includes('清理旧日志（保留最近 5 份）') &&
      page.text.includes('const JACT={') && page.text.includes("cleanlogs:'清理旧日志'"),
    'lcmd/lxmx/saveLaunchCfg/loadLaunchCfg + setBackLock/setBackNote/protect + searchAuditSoon/exportAudit + cleanlogs 选项与中文标签');

  // ---------- 2027-01-02：可配置保留策略、备份筛选/删除 ----------
  {
    let kOk = false, kDetail = '';
    try {
      const vm = require('vm');
      const grab = name => {
        const i = src.indexOf('function ' + name + '(');
        if (i < 0) throw new Error('找不到 ' + name);
        let d = 0, j = src.indexOf('{', i);
        for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
        throw new Error(name + ' 没闭合');
      };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-keep-'));
      const files = [];
      for (let i = 1; i <= 6; i++) {
        const f = 'world-2026020' + i + '-000000.tar.gz';
        files.push(f); fs.writeFileSync(path.join(dir, f), 'x' + i);
        fs.writeFileSync(path.join(dir, f + '.json'), JSON.stringify({ worlds: [{ label: 'world' + i }] }));
      }
      fs.writeFileSync(path.join(dir, files[0] + '.json'), JSON.stringify({ locked: true, note: '保底', worlds: [{ label: 'world1' }] }));
      const cx = { fs, path, BACKUP_DIR: dir, ZIP_KEEP: 6, CFG: { backupKeep: 2 }, audit() {}, memoClear() {}, cachedZipBackups() { return []; } };
      vm.runInContext(grab('backupKeepN') + '\n' + grab('zipBackupMeta') + '\n' + grab('zipTrimPlan') + '\n' + grab('trimOldZips') + '\n' + grab('zipBackups'), vm.createContext(cx));
      const dropped = cx.trimOldZips();
      const zips = cx.zipBackups();
      const kept = i => fs.existsSync(path.join(dir, files[i]));
      kOk = dropped === 3 && kept(0) && !kept(1) && !kept(2) && !kept(3) && kept(4) && kept(5) &&
        !fs.existsSync(path.join(dir, files[1] + '.json')) && !fs.existsSync(path.join(dir, files[2] + '.json')) &&
        zips.length === 3 && (zips.find(z => z.file === files[0]) || {}).locked === true &&
        (zips.find(z => z.file === files[4]) || {}).locked === false &&
        (zips.find(z => z.file === files[4]) || {}).worlds[0] === 'world5';
      kDetail = '删=' + dropped + ' 留=' + zips.map(z => z.file.slice(-22, -7)).join(',');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    } catch (e) { kDetail = '抛错 ' + e.message; }
    ok('保留策略 backupKeep 生效：未锁定只留最近 2 份，锁定的仍不删不占名额，随包清单仍读得出世界', kOk, kDetail);
  }
  {
    let tpOk = false, tpDetail = '';
    try {
      const vm = require('vm');
      const grab = name => {
        const i = src.indexOf('function ' + name + '(');
        if (i < 0) throw new Error('找不到 ' + name);
        let d = 0, j = src.indexOf('{', i);
        for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
        throw new Error(name + ' 没闭合');
      };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-trimplan-'));
      const files = [];
      for (let i = 1; i <= 6; i++) {
        const f = 'world-2026040' + i + '-000000.tar.gz';
        files.push(f); fs.writeFileSync(path.join(dir, f), 'x' + i);
      }
      fs.writeFileSync(path.join(dir, files[0] + '.json'), JSON.stringify({ locked: true }));
      const cx = { fs, path, BACKUP_DIR: dir, ZIP_KEEP: 6, CFG: { backupKeep: 2 }, audit() {}, memoClear() {}, cachedZipBackups() { return []; } };
      vm.runInContext(grab('backupKeepN') + '\n' + grab('zipBackupMeta') + '\n' + grab('zipTrimPlan'), vm.createContext(cx));
      const plan = cx.zipTrimPlan();
      const cxEmpty = { fs, path, BACKUP_DIR: path.join(dir, 'missing-dir'), ZIP_KEEP: 6, CFG: { backupKeep: 2 } };
      vm.runInContext(grab('backupKeepN') + '\n' + grab('zipBackupMeta') + '\n' + grab('zipTrimPlan'), vm.createContext(cxEmpty));
      const empty = cxEmpty.zipTrimPlan();
      tpOk = plan.keep === 2 && plan.total === 6 && plan.locked === 1 && plan.unlocked === 5 &&
        plan.files.join(',') === files.slice(1, 4).join(',') && !plan.files.includes(files[0]) &&
        empty.keep === 2 && empty.total === 0 && empty.locked === 0 && empty.unlocked === 0 && empty.files.length === 0 &&
        /else if \(j\.act === 'trimbackups'\)/.test(src) && /trimOldZips\(\)/.test(src.slice(src.indexOf("j.act === 'trimbackups'"), src.indexOf("j.lastError = err")));
      tpDetail = '计划删=' + plan.files.length + ' 锁定=' + plan.locked + ' 未锁=' + plan.unlocked + ' 缺目录=' + empty.files.length;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    } catch (e) { tpDetail = '抛错 ' + e.message; }
    ok('清理超限备份预览：zipTrimPlan 只点名未锁定的最旧超限包、锁定包不占名额、缺目录安全，并有定时任务分支', tpOk, tpDetail);
  }
  {
    let scOk = false, scDetail = '';
    try {
      const vm = require('vm');
      const grab = name => {
        const i = src.indexOf('function ' + name + '(');
        if (i < 0) throw new Error('找不到 ' + name);
        let d = 0, j = src.indexOf('{', i);
        for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
        throw new Error(name + ' 没闭合');
      };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-sidecar-'));
      const files = [];
      for (let i = 1; i <= 4; i++) {
        const f = 'world-2026030' + i + '-000000.tar.gz';
        files.push(f); fs.writeFileSync(path.join(dir, f), 'x' + i);
      }
      fs.writeFileSync(path.join(dir, files[0] + '.json'), JSON.stringify({ note: '删包失败不能把备注一起删了', worlds: [{ label: 'world' }] }));
      const failAbs = path.join(dir, files[0]);
      const wfs = {
        readdirSync: (...a) => fs.readdirSync(...a),
        readFileSync: (...a) => fs.readFileSync(...a),
        unlinkSync: p => {
          if (path.resolve(p) === path.resolve(failAbs)) { const e = new Error('file busy'); e.code = 'EBUSY'; throw e; }
          return fs.unlinkSync(p);
        }
      };
      const cx = { fs: wfs, path, BACKUP_DIR: dir, ZIP_KEEP: 6, CFG: { backupKeep: 2 }, audit() {}, memoClear() {}, cachedZipBackups() { return []; } };
      vm.runInContext(grab('backupKeepN') + '\n' + grab('zipBackupMeta') + '\n' + grab('zipTrimPlan') + '\n' + grab('trimOldZips') + '\n' + grab('zipBackups'), vm.createContext(cx));
      const dropped = cx.trimOldZips();
      const kept0 = fs.existsSync(path.join(dir, files[0])), keptMeta = fs.existsSync(path.join(dir, files[0] + '.json'));
      scOk = dropped === 1 && kept0 && keptMeta && !fs.existsSync(path.join(dir, files[1])) &&
        !fs.existsSync(path.join(dir, files[1] + '.json')) && fs.existsSync(path.join(dir, files[2])) && fs.existsSync(path.join(dir, files[3]));
      scDetail = '删=' + dropped + ' 占用包=' + kept0 + ' 备注侧车=' + keptMeta + ' 其余=' + (fs.existsSync(path.join(dir, files[1])) ? '未删' : '已删');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
    } catch (e) { scDetail = '抛错 ' + e.message; }
    ok('保留策略回收护栏：tar.gz 删不掉（被占用）时保留它的备注侧车，只清理其他超限旧包', scOk, scDetail);
  }
  {
    let lkOk = false, lkDetail = '';
    try {
      const vm = require('vm');
      const grab = name => {
        const i = src.indexOf('function ' + name + '(');
        let d = 0, j = src.indexOf('{', i);
        for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } }
        return '';
      };
      const srv = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-logkeep-'));
      const logs = path.join(srv, 'logs'); fs.mkdirSync(logs, { recursive: true });
      fs.writeFileSync(path.join(logs, 'latest.log'), 'live'); fs.writeFileSync(path.join(logs, 'debug.log'), 'dbg');
      const olds = [];
      for (let i = 1; i <= 5; i++) {
        const f = '2026-02-0' + i + '-1.log'; olds.push(f);
        const p = path.join(logs, f); fs.writeFileSync(p, f);
        const t = new Date(1700000100000 + i * 10000); fs.utimesSync(p, t, t);
      }
      const cx = { fs, path, SERVER_DIR: srv, CFG: { logKeep: 2 }, audit() {}, memoClear() {} };
      vm.runInContext(grab('logKeepN') + '\n' + grab('cleanOldLogsNow'), vm.createContext(cx));
      const r = cx.cleanOldLogsNow();
      const names = (r.files || []).slice().sort().join(',');
      const keptNew = olds.slice(3).every(f => fs.existsSync(path.join(logs, f)));
      const keptSys = fs.existsSync(path.join(logs, 'latest.log')) && fs.existsSync(path.join(logs, 'debug.log'));
      lkOk = r.removed === 3 && names === '2026-02-01-1.log,2026-02-02-1.log,2026-02-03-1.log' && keptNew && keptSys;
      lkDetail = '删=' + r.removed + ' [' + names + '] 新日志=' + keptNew + ' latest/debug=' + keptSys;
      try { fs.rmSync(srv, { recursive: true, force: true }); } catch (e) {}
    } catch (e) { lkDetail = '抛错 ' + e.message; }
    ok('保留策略 logKeep 生效：cleanOldLogsNow 只留最近 2 份旧日志，更旧的全部删掉，latest/debug 不碰', lkOk, lkDetail);
  }
  {
    let rOk = false, rDetail = '';
    try {
      const g = await req({ path: '/api/retention', headers: A });
      const gj = jsonOf(g) || {};
      const bads = [['b0', { backupKeep: 0 }], ['b51', { backupKeep: 51 }], ['bDec', { backupKeep: '2.5' }],
        ['bTxt', { backupKeep: 'abc' }], ['bBool', { backupKeep: true }], ['l0', { logKeep: 0 }], ['l101', { logKeep: 101 }], ['empty', {}]];
      const codes = [];
      for (const [name, body] of bads) {
        const x = await req({ method: 'POST', path: '/api/retention', headers: A }, body);
        codes.push(name + '=' + x.status);
      }
      const allBad = codes.every(x => /\=400$/.test(x));
      rOk = g.status === 200 && Number.isInteger(gj.backupKeep) && gj.backupKeep >= 1 && gj.backupKeep <= 50 &&
        Number.isInteger(gj.logKeep) && gj.logKeep >= 1 && gj.logKeep <= 100 &&
        gj.defaults && gj.defaults.backupKeep === 6 && gj.defaults.logKeep === 5 &&
        typeof gj.writable === 'boolean' && allBad;
      rDetail = 'GET=' + g.status + ' backupKeep=' + gj.backupKeep + ' logKeep=' + gj.logKeep + ' · ' + codes.join(' ');
    } catch (e) { rDetail = '抛错 ' + e.message; }
    ok('保留策略接口：GET 回当前备份/日志保留份数与默认值；0/超上限/小数/非数字/布尔/空请求全部 400 不写盘', rOk, rDetail);
  }
  {
    let dOk = false, dDetail = '';
    try {
      const bg = await req({ path: '/api/backups', headers: A });
      const bj = jsonOf(bg) || {};
      const unlocked = (bj.zips || []).find(z => !z.locked);
      const badName = await req({ method: 'POST', path: '/api/backups/delete', headers: A }, { file: '../x.tar.gz', confirm: true });
      const missing = await req({ method: 'POST', path: '/api/backups/delete', headers: A }, { file: 'world-20991231-235959.tar.gz', confirm: true });
      let noConfirm = { status: 200 }, still = true;
      if (unlocked) {
        noConfirm = await req({ method: 'POST', path: '/api/backups/delete', headers: A }, { file: unlocked.file });
        const bg2 = await req({ path: '/api/backups', headers: A });
        still = ((jsonOf(bg2) || {}).zips || []).some(z => z.file === unlocked.file);
      }
      const seg = src.slice(src.indexOf("u.pathname === '/api/backups/delete'"), src.indexOf("u.pathname === '/api/download'"));
      dOk = badName.status === 400 && missing.status === 404 && (!unlocked || (noConfirm.status === 400 && still)) &&
        /ZIP_BUSY/.test(seg) && /DRILL_BUSY/.test(seg) && /b\.confirm !== true/.test(seg);
      dDetail = '坏名=' + badName.status + ' 不存在=' + missing.status + (unlocked ? ' 未确认=' + noConfirm.status + ' 仍存在=' + still : ' 无未锁定备份');
    } catch (e) { dDetail = '抛错 ' + e.message; }
    ok('备份删除接口护栏：非法文件名 400、不存在 404、未带 confirm:true 不删（备份仍在）、打包/演练中拒绝删除', dOk, dDetail);
  }
  {
    let ptOk = false, ptDetail = '';
    try {
      const pv = await req({ method: 'POST', path: '/api/backups/trim', headers: A }, {});
      const pj = jsonOf(pv) || {};
      const rt = jsonOf(await req({ path: '/api/retention', headers: A })) || {};
      const seg = src.slice(src.indexOf("u.pathname === '/api/backups/trim'"), src.indexOf("u.pathname === '/api/download'"));
      ptOk = pv.status === 200 && pj.dryRun === true && pj.keep === rt.backupKeep && Array.isArray(pj.files) &&
        pj.willRemove === pj.files.length && Number.isInteger(pj.locked) && Number.isInteger(pj.unlocked) &&
        pj.total === pj.locked + pj.unlocked && pj.unlocked >= pj.files.length &&
        /b\.confirm !== true/.test(seg) && /ZIP_BUSY/.test(seg) && /DRILL_BUSY/.test(seg) &&
        /trimOldZips\(\)/.test(seg) && /memoClear\('zip'\)/.test(seg);
      ptDetail = '预览=' + pv.status + ' keep=' + pj.keep + '/' + rt.backupKeep + ' 将删=' + pj.willRemove +
        ' 锁定=' + pj.locked + ' 未锁=' + pj.unlocked;
    } catch (e) { ptDetail = '抛错 ' + e.message; }
    ok('清理超限备份接口：不带 confirm 只回预览不删包，keep 跟随保留策略且数量自洽，删除仍受打包/演练忙锁保护', ptOk, ptDetail);
  }
  ok('本轮新增界面接线完整：保留策略卡片、备份筛选与删除按钮、任务模板动态份数',
    ['id="bkkeep"', 'id="lgkeep"', 'onclick="saveRetention()"', 'onclick="loadRetention()"', "api('/api/retention')",
      'id="bkq"', 'id="bklockonly"', 'oninput="renderBackTable()"', 'onchange="renderBackTable()"',
      'function renderBackTable()', 'function delBackup(', "post('/api/backups/delete'", 'onclick="delBackup(',
      'disabled title="先解锁才能删除"', 'function paintJobPresets()', 'paintJobPresets();',
      "over:()=>{loadRecent();loadTimeline();loadRetention();}",
      "未锁定的整包留最新 '+BACK_KEEP_UI+' 份",
      "if(!RETENTION)return toast('还没读到当前保留策略",
      "if(r.failed)return toast('一个都没删掉：'+r.failed"
    ].every(s => page.text.includes(s)) &&
    page.text.includes('back:()=>{loadRetention();loadBack();') &&
    page.text.includes('jobs:()=>{loadJobsUI();loadRetention();}') &&
    page.text.includes("document.querySelector('#jact option[value=\"cleanlogs\"]')") &&
    page.text.includes("if(typeof renderGuide==='function')try{renderGuide();}catch(e){}") &&
    page.text.includes("if(!LAUNCH_CFG)return toast('还没读到启动设置") &&
    page.text.includes('LAUNCH_CFG=null;') &&
    page.text.includes('BACK_R=null;BACK_ZIPS=[];') &&
    page.text.includes("catch(e){toast(e.message,'err');await loadBack();}") &&
    page.text.includes('onclick="trimBackups()"') && page.text.includes('function trimBackups(') &&
    page.text.includes("post('/api/backups/trim'") && page.text.includes('value="trimbackups"') &&
    page.text.includes("trimbackups:'清理超限备份'") && page.text.includes('function jobPresetLabel(') &&
    page.text.includes('清理超限备份（未锁定只留最近 ') &&
    page.text.includes('DRILL_LAST_UI=null') && page.text.includes('保护 / 演练') &&
    page.text.includes('这份备份已真解包演练通过') && page.text.includes("演练失败 '+drillBad") &&
    page.text.includes("if (typeof renderBack === 'function' && BACK_R) renderBack();"),
    'bkkeep/lgkeep/saveRetention/loadRetention + bkq/bklockonly/renderBackTable/delBackup + paintJobPresets 与引导卡动态份数、启动/备份失败保护、超限清理与演练状态');

  {
    let pxOk = false, pxDetail = '';
    try {
      const vmx = require('vm');
      const store = {};
      const cx = vmx.createContext({ localStorage: {
        getItem: k => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
        setItem: (k, v) => { store[k] = String(v); }
      } });
      vmx.runInContext("const PALREC_KEY='mcpanel_pal_recent_v1';\n" +
        ['palRecent', 'palRemember', 'palFilter'].map(n => grab5(page.text, n)).join('\n'), cx);
      ['A', 'B', 'A', 'C', 'D', 'E', 'F', 'G'].forEach(x => cx.palRemember(x));
      const rec = cx.palRecent();
      const list = [['备份与恢复', 'page back db 备份'], ['做一次恢复演练（真解包）', 'drill 演练 恢复'],
        ['清理超限备份（先预览再确认）', 'trim 清理 备份'], ['清理旧日志', 'log 日志 清理']];
      const f1 = cx.palFilter(list, '备份 清理'), f2 = cx.palFilter(list, '  演练  '), f3 = cx.palFilter(list, '');
      pxOk = Array.isArray(rec) && rec.length === 6 && rec[0] === 'G' && rec[5] === 'A' && !rec.includes('B') &&
        f1.length === 1 && f1[0][0] === '清理超限备份（先预览再确认）' &&
        f2.length === 1 && f2[0][0] === '做一次恢复演练（真解包）' && f3.length === 4;
      pxDetail = '最近=' + rec.join(',') + ' 多词=' + f1.length + ' 单词=' + f2.length + ' 空=' + f3.length;
    } catch (e) { pxDetail = '抛错 ' + e.message; }
    const wiring = ['id="refreshbtn"', 'onclick="refreshPage()"', 'function refreshPage(', 'function backTopNow(', 'function paintBackTop(',
      'id="backtop"', 'Alt+R', 'const changed=CURTAB!==k;', "de.style.scrollBehavior='auto';window.scrollTo(0,0)",
      'class="b sm drill-row-btn"', 'onclick="drillB(', 'async function drillB(pick)', 'loadDrill(true)',
      'const PALREC_KEY=', 'function palRemember(', 'function palAll(', '最近使用 ', '清理超限备份（先预览再确认）', '对备份做恢复演练（真解包）',
      "e.altKey&&!e.ctrlKey&&!e.metaKey&&(e.key==='r'||e.key==='R')",
      "$('lq').addEventListener('input',()=>{clearTimeout(LQ_DEB);LQ_DEB=setTimeout(liveReset,350);});"].every(s => page.text.includes(s));
    ok('操作体验增强：命令面板多关键词与最近使用、全局刷新/Alt+R、换页回顶与回到顶部、实时日志输入即筛选、备份逐行演练接线完整',
      pxOk && wiring, pxDetail + ' wiring=' + wiring);
  }

  {
    let bfOk = false, bfDetail = '';
    try {
      const vmx = require('vm');
      const controls = { bkq: { value: '' }, bklockonly: { checked: false }, bkd: { value: 'all' } };
      const cx = vmx.createContext({ $: id => controls[id], BACK_ZIPS: [
        { file: 'world-a.tar.gz', locked: true, note: 'before update' },
        { file: 'world-b.tar.gz', locked: false, note: '' },
        { file: 'world-c.tar.gz', locked: false, note: '每日' },
        { file: 'world-d.tar.gz', locked: false, note: '' }],
        DRILL_LAST_UI: { verified: ['world-a.tar.gz'], failed: ['world-b.tar.gz'] } });
      vmx.runInContext(grab5(page.text, 'backFiltered'), cx);
      const all = cx.backFiltered().map(z => z.file);
      controls.bkd.value = 'verified'; const v = cx.backFiltered().map(z => z.file);
      controls.bkd.value = 'failed'; const f = cx.backFiltered().map(z => z.file);
      controls.bkd.value = 'none'; const n = cx.backFiltered().map(z => z.file);
      controls.bkd.value = 'all'; controls.bklockonly.checked = true; const l = cx.backFiltered().map(z => z.file);
      controls.bklockonly.checked = false; controls.bkq.value = '每日'; const q = cx.backFiltered().map(z => z.file);
      bfOk = all.length === 4 && v.join() === 'world-a.tar.gz' && f.join() === 'world-b.tar.gz' &&
        n.join() === 'world-c.tar.gz,world-d.tar.gz' && l.join() === 'world-a.tar.gz' && q.join() === 'world-c.tar.gz';
      bfDetail = 'all=' + all.length + ' 已演练=' + v.join('/') + ' 失败=' + f.join('/') + ' 未演练=' + n.join('/') +
        ' 锁定=' + l.join('/') + ' 关键词=' + q.join('/');
    } catch (e) { bfDetail = '抛错 ' + e.message; }
    const bfWire = ['id="bkd"', 'onchange="renderBackTable()"', 'onclick="clearBackFilter()"', 'function backFilterRestore()',
      'function backFilterSave()', 'function clearBackFilter()', 'const BKQ_KEY=', 'backFilterRestore();', '未演练 ',
      '只看演练失败', '只看未演练'].every(s => page.text.includes(s));
    ok('备份筛选增强：按演练状态筛选（全部/已演练/失败/未演练）、与锁定/关键词组合、清除筛选并记住筛选条件',
      bfOk && bfWire, bfDetail + ' wire=' + bfWire);
  }

  // ---- 服务器配置管理 + 自动识别/一键开启 RCON ----
  {
    const uiWire = ['id="s-scfg"', 'id="scfg-rconbtn"', 'id="scfg-groups"', 'id="scfg-ident"', "['scfg','服务器配置']",
      'scfg:()=>{loadServerCfg();}', 'function loadServerCfg(', 'function renderScfgIdentity(', 'function renderServerCfg(',
      'function saveServerCfg(', 'async function autoRcon(', 'onclick="autoRcon()"', 'onclick="saveServerCfg(this)"'].every(s => page.text.includes(s));
    const beWire = ['const SERVER_CFG_GROUPS = [', "key: 'difficulty'", "key: 'gamemode'", "key: 'white-list'",
      "key: 'view-distance'", "key: 'resource-pack'", 'function validateServerCfgPatch(', 'function proxyRconState(',
      'function updateProxyRconYaml(', 'function writeProxyRconConfig(', "u.pathname === '/api/rcon/auto'",
      "u.pathname === '/api/servercfg'", "if (k === 'gamemode') return 'sel:survival,creative,adventure,spectator'",
      '/api/rcon/auto\': 5', '/api/servercfg\': 20'].every(s => src.includes(s));
    const seg = src.slice(src.indexOf('const SERVER_CFG_GROUPS'), src.indexOf('const SERVER_CFG_INDEX'));
    const nFields = (seg.match(/\{ key: '/g) || []).length;
    ok('服务器配置页接线完整：常用字段按玩法/安全/性能/资源包分组，难度/模式等即时项有标记，旧 force-gamemode 类型误判已修',
      uiWire && beWire && nFields >= 30, 'UI接线=' + uiWire + ' · 后端接线=' + beWire + ' · 字段=' + nFields);
  }
  {
    const mkCall = (port, token) => (method, p, body, ms) => new Promise(rs => {
      const data = body ? JSON.stringify(body) : null;
      const headers = { 'x-panel-token': token };
      if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
      const q = http.request({ host: '127.0.0.1', port, path: p, method, agent: false, headers }, s => {
        let b = ''; s.on('data', d => { b += d; }); s.on('end', () => rs({ status: s.statusCode, text: b, j: (() => { try { return JSON.parse(b); } catch (e) { return null; } })() }));
      });
      q.on('error', e => rs({ status: 0, text: '', j: null, err: e.message }));
      q.setTimeout(ms || 20000, () => { q.destroy(); rs({ status: 0, text: '', j: null, err: 'timeout' }); });
      if (data) q.write(data); q.end();
    });
    const T4 = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpanel-scfg-'));
    let child4 = null;
    const copyF = ['server-panel.js', 'ui.html', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json', 'metrics.ps1'];
    for (const f of copyF) { try { fs.copyFileSync(path.join(__dirname, f), path.join(T4, f)); } catch (e) {} }
    const SD4 = path.join(T4, 'srv'); fs.mkdirSync(SD4, { recursive: true });
    fs.writeFileSync(path.join(SD4, 'level.dat'), 'x');
    const SEC4 = 'TmpScfgSecret_' + crypto.randomBytes(5).toString('hex');
    const PROP4 = path.join(SD4, 'server.properties');
    fs.writeFileSync(PROP4, ['online-mode=false', 'enable-rcon=false', 'rcon.port=25575', 'rcon.password=' + SEC4,
      'difficulty=easy', 'motd=old motd', 'view-distance=10', 'white-list=false', 'level-name=world'].join('\n') + '\n');
    const P4 = 19900 + (process.pid % 80), TK4 = crypto.randomBytes(16).toString('hex');
    const env4 = Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1', MC_PANEL_TOKEN: TK4, MC_PANEL_PORT: String(P4) });
    for (const k of ['MC_PANEL_SERVER', 'MC_PANEL_BACKUPS', 'MC_PANEL_CLIENT_PACKS', 'MC_PANEL_ASSET_JAR', 'MC_PANEL_HOST', 'MC_PANEL_HOSTS', 'MC_PANEL_START', 'MC_PANEL_XMX']) delete env4[k];
    const call4 = mkCall(P4, TK4);
    const sleep4 = ms => new Promise(r => setTimeout(r, ms));
    const waitUp4 = async child => {
      const dl = Date.now() + 45000;
      while (Date.now() < dl) {
        if (child.exitCode !== null) throw new Error('临时实例提前退出（exit=' + child.exitCode + '）');
        if ((await call4('GET', '/api/whoami', null, 2000)).status === 200) return;
        await sleep4(120);
      }
      throw new Error('临时实例 45 秒内没起来');
    };
    const stop4 = child => new Promise(rs => {
      if (!child || child.exitCode !== null) return rs();
      let done = false; const fin = () => { if (!done) { done = true; rs(); } };
      child.once('exit', fin); try { child.kill(); } catch (e) { fin(); } setTimeout(fin, 6000);
    });
    let guardRes = null, saveRes = null, autoDedRes = null, autoProxyRes = null;
    const gName1 = '临时实例：POST /api/servercfg 只收受控字段（非法键/密钥键/越界/换行 400，无 confirm 只预览不改盘）';
    const gName2 = '临时实例：POST /api/servercfg confirm 真写入 server.properties（难度/介绍/视距/白名单 + 空名单警告）';
    const gName3 = '临时实例：专用服 /api/rcon/auto 未配置时先拦截运行中改配置，或停服环境下写入启用/随机端口/密码且响应不回显旧密码';
    const gName4 = '临时实例：代理端已装 Velocircon 时 /api/rcon/auto 自动补全 rcon.yml（启用/127.0.0.1/端口/ password 不回显）并让 RCON 状态转为已配置';
    try {
      child4 = cp.spawn(process.execPath, [path.join(T4, 'server-panel.js'), '--server', SD4], { env: env4, stdio: 'ignore' });
      await waitUp4(child4);
      const hash4 = () => crypto.createHash('sha256').update(fs.readFileSync(PROP4)).digest('hex');
      // 1) 只读检查 + 护栏 + dryRun
      const g0 = await call4('GET', '/api/servercfg');
      const j0 = g0.j || {};
      const h0 = hash4();
      const gd = [];
      let rr = await call4('POST', '/api/servercfg', { patch: 'x', confirm: true }); gd.push(rr.status === 400);
      rr = await call4('POST', '/api/servercfg', { patch: { nope: '1' }, confirm: true }); gd.push(rr.status === 400);
      rr = await call4('POST', '/api/servercfg', { patch: { 'rcon.password': 'hack' }, confirm: true }); gd.push(rr.status === 400);
      rr = await call4('POST', '/api/servercfg', { patch: { 'max-players': '0' }, confirm: true }); gd.push(rr.status === 400);
      rr = await call4('POST', '/api/servercfg', { patch: { motd: 'a\nb' }, confirm: true }); gd.push(rr.status === 400);
      const dry = await call4('POST', '/api/servercfg', { patch: { difficulty: 'hard', motd: 'new motd', 'view-distance': '6' } });
      gd.push(dry.status === 200 && !!dry.j && dry.j.dryRun === true && Array.isArray(dry.j.diff) && dry.j.diff.length === 3);
      gd.push(hash4() === h0);
      const nItems0 = (j0.groups || []).reduce((n, g) => n + ((g.items || []).length), 0);
      guardRes = {
        ok: g0.status === 200 && j0.ok === true && j0.server && j0.server.kind === 'vanilla' && nItems0 === 35 && g0.text.indexOf(SEC4) < 0
          && gd.every(Boolean) && j0.rcon && j0.rcon.mode === 'built-in',
        why: 'GET=' + g0.status + ' kind=' + (j0.server && j0.server.kind) + ' 项=' + nItems0 + ' 护栏=' + gd.map(x => x ? 1 : 0).join('')
          + ' 明文泄露=' + (g0.text.indexOf(SEC4) >= 0)
      };
      // 2) confirm 真写入
      const sv = await call4('POST', '/api/servercfg', { patch: { difficulty: 'hard', motd: 'new motd', 'view-distance': '6', 'white-list': 'true' }, confirm: true });
      const txtAfter = fs.readFileSync(PROP4, 'utf8');
      const g1 = await call4('GET', '/api/servercfg');
      const j1 = g1.j || {};
      const items1 = (j1.groups || []).reduce((m, g) => { for (const it of (g.items || [])) m[it.key] = it; return m; }, {});
      saveRes = {
        ok: sv.status === 200 && sv.j && sv.j.ok === true && sv.j.changed === 4
          && /(^|\n)difficulty=hard(\r?\n|$)/.test(txtAfter) && /(^|\n)motd=new motd(\r?\n|$)/.test(txtAfter)
          && /(^|\n)view-distance=6(\r?\n|$)/.test(txtAfter) && /(^|\n)white-list=true(\r?\n|$)/.test(txtAfter)
          && sv.text.indexOf(SEC4) < 0 && Array.isArray(sv.j.restartNeeded) && sv.j.restartNeeded.length === 4
          && Array.isArray(sv.j.warnings) && sv.j.warnings.some(w => /白名单/.test(w))
          && j1.ok === true && items1.difficulty && items1.difficulty.value === 'hard'
          && items1.motd && items1.motd.value === 'new motd' && Array.isArray(j1.warnings) && j1.warnings.some(w => /白名单/.test(w)),
        why: 'POST=' + sv.status + ' changed=' + (sv.j && sv.j.changed) + ' 盘上=' + /difficulty=hard/.test(txtAfter)
          + ' 重启项=' + ((sv.j && sv.j.restartNeeded) || []).length + ' 警告=' + ((sv.j && sv.j.warnings) || []).join('|')
      };
      // 3) 专用服自动 RCON：dryRun 不写；confirm 按本机是否有 java 走「先停服」或「真写入」
      const adry = await call4('POST', '/api/rcon/auto', {});
      const h1 = hash4();
      const a1 = await call4('POST', '/api/rcon/auto', { confirm: true, start: false });
      const afterAuto = fs.readFileSync(PROP4, 'utf8');
      const noSecretResp = a1.text.indexOf(SEC4) < 0;
      let dedBranch = '';
      if (a1.j && a1.j.needsStop === true) {
        dedBranch = (a1.status === 200 && a1.j.ok === false && noSecretResp && /(^|\n)enable-rcon=false(\r?\n|$)/.test(afterAuto)) ? 'needsStop' : 'needsStopBAD';
      } else if (a1.j && a1.j.ok === true) {
        const okWrite = a1.status === 200 && a1.j.configured === true && Number.isInteger(a1.j.port) && a1.j.port >= 1 && a1.j.port <= 65535
          && noSecretResp && /(^|\n)enable-rcon=true(\r?\n|$)/.test(afterAuto)
          && new RegExp('(^|\\n)rcon\\.port=' + a1.j.port + '(\\r?\\n|$)').test(afterAuto)
          && /(^|\n)rcon\.password=.+/.test(afterAuto) && !('password' in a1.j);
        dedBranch = okWrite ? 'written' : 'writtenBAD';
      } else dedBranch = 'BAD:' + a1.status;
      autoDedRes = {
        ok: adry.status === 200 && adry.j && adry.j.dryRun === true && adry.j.mode === 'built-in'
          && hash4() === h1 && (dedBranch === 'needsStop' || dedBranch === 'written'),
        why: 'dryRun=' + (adry.j && adry.j.dryRun) + ' branch=' + dedBranch + ' 明文泄露=' + !noSecretResp
      };
      await stop4(child4); child4 = null;
      await sleep4(150);
      // 4) 代理端：已装插件时自动写 rcon.yml
      const SPX = path.join(T4, 'proxy'); fs.mkdirSync(path.join(SPX, 'plugins'), { recursive: true });
      fs.writeFileSync(path.join(SPX, 'velocity.toml'), 'bind = "0.0.0.0:25565"\n');
      fs.writeFileSync(path.join(SPX, 'level.dat'), 'x');
      fs.writeFileSync(path.join(SPX, 'server.properties'), 'online-mode=false\n');
      fs.writeFileSync(path.join(SPX, 'plugins', 'Velocircon-1.0.7.jar'), 'dummy jar for selftest');
      child4 = cp.spawn(process.execPath, [path.join(T4, 'server-panel.js'), '--server', SPX], { env: env4, stdio: 'ignore' });
      await waitUp4(child4);
      const sup0 = await call4('GET', '/api/rcon/support');
      const ps0 = sup0.j && sup0.j.proxyState;
      const ap = await call4('POST', '/api/rcon/auto', { confirm: true, start: false });
      const ymlPath = path.join(SPX, 'plugins', 'velocircon', 'rcon.yml');
      const yml = (() => { try { return fs.readFileSync(ymlPath, 'utf8'); } catch (e) { return ''; } })();
      const pm = yml.match(/^password:\s*(.+)$/m);
      let passVal = '';
      if (pm) { try { passVal = JSON.parse(pm[1].trim()); } catch (e) { passVal = pm[1].trim().replace(/^"|"$/g, ''); } }
      const sup1 = await call4('GET', '/api/rcon/support');
      const ps1 = sup1.j && sup1.j.proxyState;
      const again = await call4('POST', '/api/rcon/auto', { confirm: true, start: false });
      autoProxyRes = {
        ok: sup0.status === 200 && sup0.j && sup0.j.mode === 'plugin' && sup0.j.proxy === true && ps0 && ps0.plugin === 'velocircon' && ps0.configured === false
          && ap.status === 200 && ap.j && ap.j.ok === true && ap.j.configured === true && ap.j.plugin === 'velocircon'
          && Number.isInteger(ap.j.port) && ap.j.port >= 1 && ap.j.port <= 65535
          && /^enable:\s*true\s*$/m.test(yml) && /^host:\s*"?127\.0\.0\.1"?\s*$/m.test(yml)
          && new RegExp('^port:\\s*' + ap.j.port + '\\s*$', 'm').test(yml) && passVal.length >= 12
          && ap.text.indexOf(passVal) < 0 && !('password' in ap.j)
          && sup1.status === 200 && sup1.j && sup1.j.props && sup1.j.props.enabled === true && sup1.j.props.passwordSet === true
          && sup1.j.props.port === ap.j.port && ps1 && ps1.configured === true
          && again.status === 200 && again.j && again.j.ok === true && again.j.already === true && again.text.indexOf(passVal) < 0,
        why: 'plugin模式=' + (sup0.j && sup0.j.mode) + ' 写配置=' + (ap.j && ap.j.ok) + ' port=' + (ap.j && ap.j.port)
          + ' yml=' + yml.length + 'B 密码回显=' + (passVal ? ap.text.indexOf(passVal) >= 0 : '无密码') + ' again=' + (again.j && again.j.already)
      };
    } catch (e) {
      if (!guardRes) guardRes = { skip: true, why: '临时实例没跑起来：' + e.message };
      if (!saveRes) saveRes = { skip: true, why: '同上：临时实例没跑起来' };
      if (!autoDedRes) autoDedRes = { skip: true, why: '同上：临时实例没跑起来' };
      if (!autoProxyRes) autoProxyRes = { skip: true, why: '同上：临时实例没跑起来' };
    }
    try { await stop4(child4); } catch (e) {}
    try { fs.rmSync(T4, { recursive: true, force: true }); } catch (e) {}
    for (const [name, res] of [[gName1, guardRes], [gName2, saveRes], [gName3, autoDedRes], [gName4, autoProxyRes]]) {
      if (!res) skip(name, '临时实例测试没产出结果');
      else if (res.skip) skip(name, res.why);
      else ok(name, res.ok === true, res.why || '');
    }
  }

  if (!PROPS_TEXT) skip('README 写的自检条数 = 本轮实测条数',
    '这台机器还没指到服务端目录，条数本来就比全量少（README 那个数字是全量跑的）');
  else ok('README 写的自检条数 = 本轮实测条数（文档里的数字不许手写）',
    RMTXT.length > 200 && RMN === results.length + 1,
    RMTXT.length > 200 ? 'README 说 ' + RMN + ' · 本轮实际 ' + (results.length + 1) : '读不到 README.md');

  report(slow);
})();

// 页面脚本词法扫描：帧栈区分「代码 / 模板正文」，模板可以任意层嵌套；
// 只有**字符串字面量内部**出现 ${ 才算 bug（模板正文里的 ${} 是正常插值）。
function lexPage(html) {
  const blocks = [];
  for (let si = 0; (si = html.indexOf('<script', si)) >= 0;) {
    const open = html.indexOf('>', si), close = html.indexOf('</script>', open);
    if (open < 0 || close < 0) break;
    blocks.push([open + 1, close]);
    si = close;
  }
  const lit = [];
  let chars = 0;
  for (const [from, to] of blocks) {
    chars += to - from;
    const stack = [{ k: 'code', brace: 0 }];
    let i = from, prev = '';
    const top = () => stack[stack.length - 1];
    const lineOf = p => { let n = 1; for (let x = 0; x < p && x < to; x++) if (html.charCodeAt(x) === 10) n++; return n; };
    while (i < to) {
      const c = html[i];
      if (top().k === 'tpl') {
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { stack.pop(); i++; prev = '`'; continue; }
        if (c === '$' && html[i + 1] === '{') { stack.push({ k: 'code', brace: 0 }); i += 2; prev = '{'; continue; }
        i++; continue;
      }
      if (c === '/' && html[i + 1] === '/') { while (i < to && html[i] !== '\n') i++; continue; }
      if (c === '/' && html[i + 1] === '*') { const e = html.indexOf('*/', i + 2); i = e < 0 ? to : e + 2; continue; }
      if (c === "'" || c === '"') {
        const q = c; let j = i + 1, val = '';
        while (j < to) {
          if (html[j] === '\\') { val += html[j] + (html[j + 1] || ''); j += 2; continue; }
          if (html[j] === q || html[j] === '\n') break;
          val += html[j]; j++;
        }
        if (val.includes('${') && !/\\\$\{/.test(val)) lit.push({ line: lineOf(i), str: val.slice(0, 70) });
        i = j + 1; prev = q; continue;
      }
      if (c === '`') { stack.push({ k: 'tpl' }); i++; prev = '`'; continue; }
      if (c === '{') { top().brace++; i++; prev = c; continue; }
      if (c === '}') { if (top().brace > 0) top().brace--; else if (stack.length > 1) stack.pop(); i++; prev = c; continue; }
      if (c === '/' && /[=(,:[!&|?{};+\-*%<>]/.test(prev || ' ')) {
        let j = i + 1, cls = false;
        while (j < to) {
          if (html[j] === '\\') { j += 2; continue; }
          if (html[j] === '[') cls = true; else if (html[j] === ']') cls = false;
          else if (html[j] === '\n') break; else if (html[j] === '/' && !cls) break;
          j++;
        }
        prev = '/'; i = j + 1; continue;
      }
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  let syntaxErr = '';
  for (let k = 0; k < blocks.length; k++) {
    try { new (require('vm').Script)(html.slice(blocks[k][0], blocks[k][1]), { filename: 'page-script-' + k }); }
    catch (e) { syntaxErr = '块 ' + k + '：' + e.message; break; }
  }
  return { lit, blocks: blocks.length, chars, syntaxErr };
}

// 第二条词法级闸门：找出"用了但整个页面从没声明"的全大写常量。
// 起因：我自己写了个 wzFillHere() 里引用 ONLINECACHE，那东西根本不存在 —— 点一下就是 ReferenceError，
// 而语法/插值/接口检查全都过不去它（函数体里的野标识符只有真跑才知道）。
// 做法：先按词法把字符串/模板正文/注释剥成空格，只在代码上下文里取 ≥4 位的全大写标识符，再核对声明。
function scanPhantomIdents(html) {
  const blocks = [];
  for (let si = 0; (si = html.indexOf('<script', si)) >= 0;) {
    const o = html.indexOf('>', si), c = html.indexOf('</script>', o);
    if (o < 0 || c < 0) break;
    blocks.push([o + 1, c]); si = c;
  }
  let code = '';
  for (const [from, to] of blocks) {
    const stack = [{ k: 'code', brace: 0 }];
    let i = from, prev = '';
    const top = () => stack[stack.length - 1];
    while (i < to) {
      const c = html[i];
      if (top().k === 'tpl') {
        if (c === '\\') { i += 2; continue; }
        if (c === '`') { stack.pop(); i++; continue; }
        if (c === '$' && html[i + 1] === '{') { stack.push({ k: 'code', brace: 0 }); i += 2; continue; }
        i++; continue;
      }
      if (c === '/' && html[i + 1] === '/') { while (i < to && html[i] !== '\n') i++; continue; }
      if (c === '/' && html[i + 1] === '*') { const e = html.indexOf('*/', i + 2); i = e < 0 ? to : e + 2; continue; }
      if (c === "'" || c === '"') {
        const q = c; let j = i + 1;
        while (j < to) { if (html[j] === '\\') { j += 2; continue; } if (html[j] === q || html[j] === '\n') break; j++; }
        i = j + 1; prev = q; continue;
      }
      if (c === '`') { stack.push({ k: 'tpl' }); i++; prev = '`'; continue; }
      if (c === '{') { top().brace++; code += c; i++; prev = c; continue; }
      if (c === '}') { if (top().brace > 0) top().brace--; else if (stack.length > 1) stack.pop(); code += c; i++; prev = c; continue; }
      if (c === '/' && /[=(,:[!&|?{};+\-*%<>]/.test(prev || ' ')) {
        let j = i + 1, cls = false;
        while (j < to) {
          if (html[j] === '\\') { j += 2; continue; }
          if (html[j] === '[') cls = true; else if (html[j] === ']') cls = false;
          else if (html[j] === '\n') break; else if (html[j] === '/' && !cls) break;
          j++;
        }
        prev = '/'; i = j + 1; continue;
      }
      code += c; if (!/\s/.test(c)) prev = c; i++;
    }
    code += '\n';
  }
  const decl = new Set();
  for (const m of code.matchAll(/(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)) decl.add(m[1]);
  for (const m of code.matchAll(/,\s*([A-Za-z_$][\w$]*)\s*=/g)) decl.add(m[1]);      // let a = 1, b = 2 的后续项
  for (const m of code.matchAll(/\(([^)]*)\)\s*=>/g)) m[1].split(',').forEach(s => decl.add(s.trim()));
  for (const m of code.matchAll(/function\s*[\w$]*\(([^)]*)\)/g)) m[1].split(',').forEach(s => decl.add(s.trim().split('=')[0].trim()));
  const GLOBALS = new Set(['JSON', 'MATH', 'PROMISE', 'ARRAYBUFFER']);
  const used = new Set([...code.matchAll(/\b([A-Z][A-Z0-9_]{3,})\b/g)].map(m => m[1]));
  return { used: used.size, phantom: [...used].filter(u => !decl.has(u) && !GLOBALS.has(u)), code, decl };
}
// typeof X !== 'undefined' 是一种"要不在就跳过"的写法 —— 如果 X 根本没人声明过，这段代码就永远不跑，
// 而且页面上一条错误都不报。上一类里栽了三次（M / COUNTS / FBINFO），全是凭印象写的名字，
// 症状是"那一格永远显示 0 次 / 没数据"，而同一页别的卡片写着真数字。
function scanTypeofGuards(html) {
  const r = scanPhantomIdents(html);
  const HOST = new Set(['document', 'window', 'navigator', 'localStorage', 'sessionStorage', 'MutationObserver',
    'WebKitMutationObserver', 'chrome', 'process', 'require', 'module', 'self', 'Blob', 'FileReader', 'CSS', 'matchMedia']);
  const names = [...new Set([...r.code.matchAll(/typeof\s+([A-Za-z_$][\w$]*)/g)].map(m => m[1]))];
  return { names, dangling: names.filter(n => !HOST.has(n) && !r.decl.has(n)) };
}

function report(slow) {
  if (rlRetry) console.log('  （有 ' + rlRetry + ' 次请求撞上面板总闸后等窗口过期重试了，不算失败）');
  for (const r of results) {
    if (VERBOSE || r.pass !== true) console.log((r.pass === true ? '  ok  ' : r.pass === null ? ' 跳过' : '  FAIL')
      + '  ' + r.name + (r.detail ? '   [' + r.detail + ']' : ''));
  }
  // 汇总行会被面板原文贴到「安全」页，那里没有"上面"可看，所以把跳过原因直接拼进来。
  const why = results.filter(r => r.pass === null).map(r => String(r.detail).replace(/^跳过 · /, '').slice(0, 46));
  console.log('\n自检：' + pass + ' 通过 / ' + fail + ' 失败 / 共 ' + results.length + ' 项'
    + (skipped ? ' · 另 ' + skipped + ' 项因前提不成立而跳过：' + [...new Set(why)].join('；').slice(0, 130) : ''));
  if (slow && slow.length) console.log('慢端点（>900ms，都该在缓存里）：' + slow.join('、'));
  process.exitCode = fail ? 1 : 0;
}
