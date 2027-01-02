// 免 Node 安装包：把面板和一份 Node 运行时（或 SEA 单文件）打在一起。
// 用法：
//   node pack-nonode.js            # Windows：便携包 + 单文件 exe 包
//   node pack-nonode.js --linux    # 追加 Linux x64 便携包（需要联网下载 Node 官方包）
//   node pack-nonode.js --sea-only # 只做单文件 exe 包
//
// 为什么不是"让用户去装 Node"：这个面板的定位是"服主把压缩包解压就能用"，
// 而 Minecraft 服主里不装 Node 的是多数。运行时用 Node 官方二进制（MIT），不修改、不静态链接。
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const https = require('https');
const P = __dirname;
const VER = (fs.readFileSync(path.join(P, 'server-panel.js'), 'utf8').match(/const VERSION = '([^']+)'/) || [, '?'])[1];
const DIST = path.join(P, 'dist');
const CACHE = path.join(P, 'build-cache');
const TAR = 'C:/Windows/System32/tar.exe';
const NODE = process.execPath;
const NODE_VER = process.versions.node;
const POSTJECT = path.join(P, 'build-tools', 'node_modules', 'postject', 'dist', 'cli.js');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const NODE_LICENSE = path.join(P, 'node-LICENSE.txt');
const FILES = ['server-panel.js', 'ui.html', 'selftest.js', 'build-item-assets.js', 'zip-lite.js',
  'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js',
  'enchant-zh.json', 'client-required.json', 'metrics.ps1', 'CHANGELOG.md', 'README.md', 'README.en.md', 'LICENSE',
  'start.sh', 'panel.config.example.json', 'kill-panel.ps1'];
const DIRS = ['item-assets'];

function run(bin, args, opts) {
  const r = cp.spawnSync(bin, args, Object.assign({ encoding: 'utf8', windowsHide: true, maxBuffer: 8e6 }, opts || {}));
  if (r.status !== 0) throw new Error((bin + ' ' + args.join(' ')).trim() + ' 失败：' + String(r.stderr || r.stdout || r.error || '').slice(0, 500));
  return r;
}
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function rm(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
function copyTree(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) { ensureDir(dst); for (const f of fs.readdirSync(src)) copyTree(path.join(src, f), path.join(dst, f)); }
  else { ensureDir(path.dirname(dst)); fs.copyFileSync(src, dst); }
}
function baseCopy(dest) {
  ensureDir(dest);
  for (const f of FILES) {
    const s = path.join(P, f);
    if (!fs.existsSync(s)) throw new Error('缺文件：' + f);
    fs.copyFileSync(s, path.join(dest, f));
  }
  for (const d of DIRS) if (fs.existsSync(path.join(P, d))) copyTree(path.join(P, d), path.join(dest, d));
  // 文件名用 ASCII：zip 的 UTF-8 标记在部分老解压器上会乱码，内容再写中文。
  fs.writeFileSync(path.join(dest, 'README-NO-NODE.txt'),
    'MC 服务器管理面板 v' + VER + '\r\n'
    + '================================\r\n'
    + '这个目录里已经带好了运行环境，不用安装 Node.js。\r\n\r\n'
    + (fs.existsSync(path.join(dest, 'mc-panel.exe')) ? '双击 mc-panel.exe 即可。\r\n' : '双击 start.bat 即可。\r\n')
    + '\r\n注意：\r\n'
    + '1. 不要只把 exe 拷走 —— 它旁边的 ui.html / server-panel.js 等文件是面板本体，缺一个都起不来。\r\n'
    + '2. 第一次打开会让你设置管理员密码（只保存在本目录 panel.auth.json，明文不落盘）。\r\n'
    + '3. 默认只监听 127.0.0.1:8899，浏览器打开 http://127.0.0.1:8899 。\r\n'
    + '4. 想换端口：start.bat --port 8900（或 mc-panel.exe --port 8900）。\r\n'
    + '5. 杀毒软件/Windows SmartScreen 可能对未签名的 exe 报警：这是 Node 官方运行时注入面板代码的结果，'
    + '源码就在 server-panel.js，可自行核对。\r\n', 'utf8');
}
function writeBat(dest, mode) {
  const body = mode === 'sea'
    ? '@echo off\r\nchcp 65001 >nul\r\nrem 免 Node：mc-panel.exe 里已经带着运行时\r\nsetlocal\r\ncd /d "%~dp0"\r\n'
      + 'if not exist "mc-panel.exe" (\r\n  echo 缺 mc-panel.exe，请把压缩包解压完整再运行\r\n  pause\r\n  exit /b 1\r\n)\r\n'
      + 'if "%1"=="" (mc-panel.exe --auto-port) else (mc-panel.exe --auto-port %*)\r\npause\r\n'
    : '@echo off\r\nchcp 65001 >nul\r\nrem 免 Node：用本目录 runtime\\node.exe，不依赖系统里的 Node\r\nsetlocal\r\ncd /d "%~dp0"\r\n'
      + 'set "NODE=%~dp0runtime\\node.exe"\r\n'
      + 'if not exist "%NODE%" set "NODE=node"\r\n'
      + 'if "%NODE%"=="node" (\r\n  where node >nul 2>nul\r\n  if errorlevel 1 (echo 缺少 runtime\\node.exe，请把压缩包解压完整再运行 & pause & exit /b 1)\r\n)\r\n'
      + 'if "%1"=="" ("%NODE%" server-panel.js --auto-port) else ("%NODE%" server-panel.js --auto-port %*)\r\npause\r\n';
  fs.writeFileSync(path.join(dest, 'start.bat'), body, 'utf8');
}
function writeSh(dest) {
  fs.writeFileSync(path.join(dest, 'start.sh'),
    '#!/usr/bin/env sh\n# 免 Node：优先用本目录 runtime/node，其次才用系统 node\ncd "$(dirname "$0")" || exit 1\n'
    + 'NODE=./runtime/node\n'
    // Windows 上打出来的 tar 不保留 POSIX 可执行位（实测解出来是 666）：先补 chmod 再判断，
    // 否则 [ -x ] 为假会直接退到系统 node，包里带的 runtime/node 等于白打。
    + 'if [ -f "$NODE" ]; then chmod +x "$NODE" 2>/dev/null || true; fi\n'
    + '[ -x "$NODE" ] || NODE=node\n'
    + 'if ! command -v "$NODE" >/dev/null 2>&1; then echo "缺少 runtime/node（或系统 node），请把压缩包解压完整"; exit 1; fi\n'
    + 'if [ -n "$1" ]; then exec "$NODE" server-panel.js --auto-port "$@"; fi\nexec "$NODE" server-panel.js --auto-port\n', { mode: 0o755 });
  try { fs.chmodSync(path.join(dest, 'start.sh'), 0o755); } catch (e) {}
}
function zipDir(src, out) {
  try { fs.unlinkSync(out); } catch (e) {}
  run(TAR, ['-a', '-cf', out, '-C', src, '.']);
  return out;
}
// Windows 的 bsdtar 不保留 POSIX 执行位：start.sh / runtime/node 打出来是 666，用户解压后
// `./start.sh` 直接 Permission denied。这里解开 tar、把这两个头的 mode 改成 755、重算校验和再压回去。
// 只改这两条；别的文件保持原样。tar 头 512 字节，checksum 在 148..155，计算时先填空格。
function fixTarModes(file, wants) {
  const zlib = require('zlib');
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  for (let off = 0; off + 512 <= buf.length;) {
    const name = buf.toString('latin1', off, off + 100).replace(/\0.*$/, '');
    const size = parseInt(buf.toString('latin1', off + 124, off + 136).replace(/\0.*$/, '').trim() || '0', 8) || 0;
    if (wants.some(w => name === w || name === './' + w || name.endsWith('/' + w))) {
      buf.write('0000755\0', off + 100, 8, 'latin1');
      buf.fill(0x20, off + 148, off + 156);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += buf[off + i];
      buf.write(sum.toString(8).padStart(6, '0') + '\0 ', off + 148, 8, 'latin1');
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  fs.writeFileSync(file, zlib.gzipSync(buf, { level: 9 }));
}
function tarDir(src, out, wants) {
  try { fs.unlinkSync(out); } catch (e) {}
  run(TAR, ['-czf', out, '-C', src, '.']);
  if (wants && wants.length) fixTarModes(out, wants);
  return out;
}
function checkArchive(archive, must) {
  const list = run(TAR, ['-tf', archive]);
  const entries = String(list.stdout || '').split(/\r?\n/).filter(Boolean);
  const bad = entries.filter(e => e.includes('\\'));
  const absent = must.filter(f => !entries.some(e => e.replace(/^\.\//, '') === f));
  if (bad.length || absent.length) throw new Error(archive + ' 回环校验失败：反斜杠条目 ' + bad.length + '，缺 ' + absent.join('、'));
  return entries.length;
}
function freePort() {
  const srv = require('net').createServer();
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); }));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function smokeRun(dir, exe, label) {
  const port = await freePort();
  const serverDir = path.join(CACHE, 'smoke-server');
  ensureDir(serverDir);
  const log = path.join(CACHE, 'smoke-' + label + '.log');
  const out = fs.openSync(log, 'w');
  // node.exe 要显式给 server-panel.js；SEA 的 exe 自己就是面板，多给一个脚本名会被当成"要跑的脚本"。
  const argv = path.basename(exe).toLowerCase() === 'node.exe'
    ? ['server-panel.js', '--port', String(port), '--server', serverDir]
    : ['--port', String(port), '--server', serverDir];
  const child = cp.spawn(exe, argv,
    { cwd: dir, stdio: ['ignore', out, out], env: Object.assign({}, process.env, { MC_PANEL_NO_BROWSER: '1' }) });
  fs.closeSync(out);
  try {
    let token = '';
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      try { token = fs.readFileSync(path.join(dir, 'panel.token'), 'utf8').trim(); } catch (e) {}
      if (!token) continue;
      const got = await new Promise(resolve => {
        const r = require('http').request({ host: '127.0.0.1', port, path: '/api/status', headers: { Host: '127.0.0.1:' + port, 'x-panel-token': token } }, res => {
          let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, text: b }));
        });
        r.on('error', () => resolve({ status: 0, text: '' }));
        r.setTimeout(2000, () => { r.destroy(); resolve({ status: 0, text: '' }); });
        r.end();
      });
      if (got.status === 200 && /"version"/.test(got.text)) return { port, token, log };
    }
    throw new Error(label + ' 启动后 15 秒内拿不到 /api/status（日志：' + log + '）');
  } finally {
    try { cp.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch (e) {}
    try { child.kill(); } catch (e) {}
    // 冒烟会生成 panel.token / audit.log；它们只属于 build-cache 里的这次试跑，
    // 不能留在 dist 的成品目录里（否则用户解压出来就带着一把别人机器上的令牌）。
    for (const f of ['panel.token', 'panel.auth.json', 'audit.log', 'notify.json', 'jobs.json', 'alerts-state.json']) {
      try { fs.unlinkSync(path.join(dir, f)); } catch (e) {}
    }
  }
}
function buildWinPortable() {
  const dir = path.join(DIST, 'mc-server-panel-v' + VER + '-win-x64-portable');
  rm(dir); baseCopy(dir);
  ensureDir(path.join(dir, 'runtime'));
  fs.copyFileSync(NODE, path.join(dir, 'runtime', 'node.exe'));
  // 必须随包带完整 Node 许可证（Node 是 MIT，但要求保留版权与许可声明）。
  // Windows 的 node.exe 旁边没有 LICENSE 文件，所以面板源码树里留了一份 node-LICENSE.txt。
  if (fs.existsSync(NODE_LICENSE)) fs.copyFileSync(NODE_LICENSE, path.join(dir, 'runtime', 'LICENSE-node.txt'));
  else {
    const lic = path.join(path.dirname(NODE), 'LICENSE');
    if (fs.existsSync(lic)) fs.copyFileSync(lic, path.join(dir, 'runtime', 'LICENSE-node.txt'));
    else fs.writeFileSync(path.join(dir, 'runtime', 'LICENSE-node.txt'), 'Node.js is licensed under the MIT license. See https://nodejs.org/\n');
  }
  writeBat(dir, 'portable');
  const out = path.join(DIST, 'mc-server-panel-v' + VER + '-win-x64-portable.zip');
  zipDir(dir, out);
  const entries = checkArchive(out, ['start.bat', 'server-panel.js', 'runtime/node.exe', 'ui.html', 'README-NO-NODE.txt']);
  return { dir, out, entries, size: fs.statSync(out).size };
}
function buildWinSea() {
  if (!fs.existsSync(POSTJECT)) throw new Error('缺少 build-tools/node_modules/postject（构建期依赖，运行期不需要）：在 panel/ 下执行 npm install --prefix build-tools postject');
  const build = path.join(CACHE, 'sea-build');
  rm(build); ensureDir(build);
  fs.copyFileSync(path.join(P, 'sea-main.js'), path.join(build, 'sea-main.js'));
  fs.writeFileSync(path.join(build, 'sea-config.json'), JSON.stringify({
    main: path.join(build, 'sea-main.js'), output: path.join(build, 'sea-prep.blob'),
    disableExperimentalSEAWarning: true
  }, null, 2));
  run(NODE, ['--experimental-sea-config', path.join(build, 'sea-config.json')], { cwd: build });
  const dir = path.join(DIST, 'mc-server-panel-v' + VER + '-win-x64-sea');
  rm(dir); baseCopy(dir);
  const exe = path.join(dir, 'mc-panel.exe');
  fs.copyFileSync(NODE, exe);
  run(NODE, [POSTJECT, exe, 'NODE_SEA_BLOB', path.join(build, 'sea-prep.blob'), '--sentinel-fuse', FUSE], { cwd: build });
  writeBat(dir, 'sea');
  const out = path.join(DIST, 'mc-server-panel-v' + VER + '-win-x64-sea.zip');
  zipDir(dir, out);
  const entries = checkArchive(out, ['start.bat', 'mc-panel.exe', 'server-panel.js', 'ui.html', 'README-NO-NODE.txt']);
  return { dir, out, entries, size: fs.statSync(out).size };
}
function download(url, dest) {
  return new Promise((resolve, reject) => {
    ensureDir(path.dirname(dest));
    const f = fs.createWriteStream(dest);
    let done = false;
    const fail = e => { if (done) return; done = true; try { f.destroy(); } catch (e2) {} try { fs.unlinkSync(dest); } catch (e2) {} reject(e); };
    const get = u => {
      const req = https.get(u, { family: 4, timeout: 60000, headers: { 'User-Agent': 'mc-panel-build' } }, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
          res.resume();
          return get(new URL(res.headers.location, u).toString());
        }
        if (res.statusCode !== 200) { res.resume(); return fail(new Error('HTTP ' + res.statusCode + ' ' + u)); }
        res.pipe(f);
        f.on('finish', () => f.close(() => { if (!done) { done = true; resolve(dest); } }));
        f.on('error', fail);
      });
      req.on('timeout', () => req.destroy(new Error('下载超时（' + u + '）')));
      req.on('error', fail);
      return req;
    };
    try { get(url); } catch (e) { fail(e); }
  });
}
async function linuxNode() {
  const dir = path.join(CACHE, 'node-linux-x64');
  const bin = path.join(dir, 'bin', 'node');
  if (fs.existsSync(bin)) return { bin, ver: NODE_VER };
  const name = 'node-v' + NODE_VER + '-linux-x64';
  const tgz = path.join(CACHE, name + '.tar.gz');
  if (!fs.existsSync(tgz)) {
    console.log('  下载 Node ' + NODE_VER + ' linux-x64（约 50 MB，只下一次，缓存在 panel/build-cache）…');
    await download('https://nodejs.org/dist/v' + NODE_VER + '/' + name + '.tar.gz', tgz);
  }
  const tmp = path.join(CACHE, 'node-linux-extract');
  rm(tmp); ensureDir(tmp);
  run(TAR, ['-xzf', tgz, '-C', tmp, name + '/bin/node', name + '/LICENSE']);
  ensureDir(dir);
  fs.renameSync(path.join(tmp, name, 'bin'), path.join(dir, 'bin'));
  try { fs.copyFileSync(path.join(tmp, name, 'LICENSE'), path.join(dir, 'LICENSE')); } catch (e) {}
  rm(tmp);
  const head = Buffer.alloc(4); const fd = fs.openSync(bin, 'r'); fs.readSync(fd, head, 0, 4, 0); fs.closeSync(fd);
  if (head.toString('latin1') !== '\x7fELF') throw new Error('下载到的不是 Linux ELF 可执行文件');
  return { bin, ver: NODE_VER };
}
async function buildLinuxPortable() {
  const { bin } = await linuxNode();
  const dir = path.join(DIST, 'mc-server-panel-v' + VER + '-linux-x64-portable');
  rm(dir); baseCopy(dir);
  ensureDir(path.join(dir, 'runtime'));
  fs.copyFileSync(bin, path.join(dir, 'runtime', 'node'));
  if (fs.existsSync(NODE_LICENSE)) fs.copyFileSync(NODE_LICENSE, path.join(dir, 'runtime', 'LICENSE-node.txt'));
  else fs.copyFileSync(path.join(CACHE, 'node-linux-x64', 'LICENSE'), path.join(dir, 'runtime', 'LICENSE-node.txt'));
  writeSh(dir);
  const out = path.join(DIST, 'mc-server-panel-v' + VER + '-linux-x64-portable.tar.gz');
  tarDir(dir, out, ['start.sh', 'runtime/node']);
  const entries = checkArchive(out, ['start.sh', 'server-panel.js', 'runtime/node', 'ui.html', 'README-NO-NODE.txt']);
  return { dir, out, entries, size: fs.statSync(out).size };
}
(async () => {
  ensureDir(DIST); ensureDir(CACHE);
  const args = process.argv.slice(2);
  const doLinux = args.includes('--linux') || args.includes('--all');
  const seaOnly = args.includes('--sea-only');
  console.log('免 Node 打包 v' + VER + ' · Node ' + NODE_VER + ' · ' + NODE);
  const rows = [];
  if (!seaOnly) {
    console.log('Windows 便携包…');
    rows.push(buildWinPortable());
    console.log('  启动冒烟…');
    const smoke = await smokeRun(rows[0].dir, path.join(rows[0].dir, 'runtime', 'node.exe'), 'win-portable');
    console.log('  ok：' + smoke.port + ' 端口 /api/status 200');
  }
  console.log('Windows SEA 单文件…');
  rows.push(buildWinSea());
  console.log('  启动冒烟…');
  const seaSmoke = await smokeRun(rows[rows.length - 1].dir, path.join(rows[rows.length - 1].dir, 'mc-panel.exe'), 'win-sea');
  console.log('  ok：' + seaSmoke.port + ' 端口 /api/status 200');
  if (doLinux) {
    console.log('Linux 便携包（本机不能运行 ELF，只校验结构和 ELF 头）…');
    rows.push(await buildLinuxPortable());
  }
  for (const r of rows) console.log('  ' + path.basename(r.out) + ' · ' + r.entries + ' 条目 · ' + (r.size / 1048576).toFixed(1) + ' MB');
  console.log('完成。');
})().catch(e => { console.error('★打包失败：' + (e && e.stack || e)); process.exit(1); });
