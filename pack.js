// 打安装包：node panel/pack.js  →  dist/mc-server-panel-v<版本>.zip 和 .tar.gz
// 之所以自己写而不用 PowerShell Compress-Archive：那个会往 zip 里写反斜杠条目，产出别人解不开的坏包。
// 为什么要两个容器：裸 Linux（Debian/Alpine/WSL 实测）没 unzip、没 bsdtar，而 GNU tar 读不了 zip —— 只发 zip 就让用户第一条命令就失败。
// 打完必须逐个容器回环校验：列条目（分隔符必须是 /）、清单逐项点名、解压到临时目录、每个 .js 过语法、比对包内外版本号。
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');
const P = __dirname;
const VER = (fs.readFileSync(path.join(P, 'server-panel.js'), 'utf8').match(/const VERSION = '([^']+)'/) || [, '?'])[1];
const TAR = 'C:/Windows/System32/tar.exe';
const DIST = path.join(P, 'dist');
const OUT = path.join(DIST, 'mc-server-panel-v' + VER + '.zip');
const LICENSE = 'MIT License\n\nCopyright (c) 2026 MC Server Panel contributors\n\n' +
  'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated ' +
  'documentation files (the "Software"), to deal in the Software without restriction, including without limitation ' +
  'the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and ' +
  'to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\n' +
  'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.\n\n' +
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ' +
  'THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE ' +
  'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, ' +
  'TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n';

const BAT = '@echo off\r\nrem 启动 MC 服务器管理面板（双击即可）\r\nsetlocal\r\ncd /d "%~dp0"\r\nwhere node >nul 2>nul\r\n' +
  'if errorlevel 1 (\r\n  echo 没找到 node，请先安装 Node.js 18+\r\n  pause\r\n  exit /b 1\r\n)\r\n' +
  'if "%1"=="" (node server-panel.js) else (node server-panel.js --server "%1")\r\npause\r\n';
const SH = '#!/usr/bin/env sh\n# 启动 MC 服务器管理面板\ncd "$(dirname "$0")" || exit 1\n' +
  'command -v node >/dev/null 2>&1 || { echo "没找到 node，请先安装 Node.js 18+"; exit 1; }\n' +
  'if [ -n "$1" ]; then exec node server-panel.js --server "$1"; fi\nexec node server-panel.js\n';
function ensure(f, body, mode) {
  const p = path.join(P, f);
  if (fs.existsSync(p)) { console.log('  已存在，不动：' + f); return; }
  fs.writeFileSync(p, body, mode === undefined ? 'utf8' : { mode });
  console.log('  写出：' + f);
}
// Windows 的 tar 不保留 POSIX 可执行位：start.sh 打出来是 666，Linux 用户 `./start.sh` 直接 Permission denied。
// 解开 tar.gz、把 start.sh 的头 mode 改成 755、重算校验和再压回去。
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
console.log('打包 v' + VER);
ensure('LICENSE', LICENSE);
ensure('start.bat', BAT); ensure('start.sh', SH, 0o755);

const FILES = ['server-panel.js', 'ui.html', 'selftest.js', 'build-item-assets.js', 'zip-lite.js', 'modmarket.js', 'pq-crypto.js', 'crash-analyzer.js', 'enchant-zh.json', 'client-required.json',
  'metrics.ps1', 'pack-nonode.js', 'sea-main.js', 'node-LICENSE.txt',
  'CHANGELOG.md', 'README.md', 'README.en.md', 'LICENSE', 'start.bat', 'start.sh', 'panel.config.example.json', 'kill-panel.ps1'];
const missing = FILES.filter(f => !fs.existsSync(path.join(P, f)));
if (missing.length) { console.log('★缺文件，不打包：' + missing.join(' ')); process.exit(1); }
fs.mkdirSync(DIST, { recursive: true });
// 两种容器都要出：zip 给 Windows/macOS 双击，tar.gz 给 Linux ——
// 极简 Linux（Debian/Alpine 裸机）既没有 unzip 也没有 bsdtar，而 GNU tar **读不了 zip**
// （实测报 "This does not look like a tar archive"）。只发 zip 等于让那批人第一条命令就失败。
const OUTS = [OUT, path.join(DIST, 'mc-server-panel-v' + VER + '.tar.gz')];
let firstErr = '';
for (const o of OUTS) {
  try { fs.unlinkSync(o); } catch (e) {}
  const mk = cp.spawnSync(TAR, (o.endsWith('.gz') ? ['-czf'] : ['-a', '-cf']).concat([o.replace(/\//g, '\\'), '-C', P], FILES),
    { stdio: ['ignore', 'ignore', 'pipe'] });
  if (mk.status !== 0 || !fs.existsSync(o)) { console.log('★打包失败：' + o + ' · ' + String(mk.stderr).slice(0, 200)); process.exit(1); }
  if (o.endsWith('.gz')) { try { fixTarModes(o, ['start.sh']); } catch (e) { console.log('★修 start.sh 权限失败：' + e.message); process.exit(1); } }
  // 回环校验：条目分隔符 + 解压 + 语法 + 版本号
  const list = cp.spawnSync(TAR, ['-tf', o], { encoding: 'utf8' });
  const entries = String(list.stdout || '').split(/\r?\n/).filter(Boolean);
  const bad = entries.filter(e => e.includes('\\'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpack-'));
  const x = cp.spawnSync(TAR, ['-xf', o, '-C', tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
  if (x.status !== 0) bad.push('解压返回码 ' + x.status + '：' + String(x.stderr).slice(0, 80));
  let jsOk = 0, jsBad = [];
  for (const f of entries.filter(e => /\.js$/.test(e))) {
    const abs = path.join(tmp, f);
    if (!fs.existsSync(abs)) { jsBad.push(f + ' 解不出来'); continue; }
    const c = cp.spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    if (c.status === 0) jsOk++; else jsBad.push(f + '：' + String(c.stderr).split('\n')[0]);
  }
  const packedVer = (fs.readFileSync(path.join(tmp, 'server-panel.js'), 'utf8').match(/const VERSION = '([^']+)'/) || [, '?'])[1];
  // 清单本身漏了文件时 entries.length 也会跟着少，所以拿 FILES 逐个点名，而不是只比数量
  const absent = FILES.filter(f => !entries.includes(f));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log((o.endsWith('.gz') ? 'tar.gz' : 'zip    ') + '：条目 ' + entries.length + ' · 清单缺席 ' + absent.length
    + ' · 反斜杠条目 ' + bad.length + ' · 语法通过 ' + jsOk + ' 个 js'
    + (jsBad.length ? ' · ★失败：' + jsBad.join(' / ') : '')
    + ' · 包内版本 ' + packedVer + (packedVer === VER ? '（一致）' : '（★和源码不一致）')
    + ' · ' + (fs.statSync(o).size / 1024).toFixed(0) + ' KB');
  if (bad.length || jsBad.length || absent.length || packedVer !== VER) firstErr = firstErr || o;
}
if (firstErr) { console.log('★回环校验没过：' + firstErr); process.exit(1); }
console.log('产出：' + OUTS.join(' 和 '));
