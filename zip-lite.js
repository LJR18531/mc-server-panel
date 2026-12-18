// 零依赖 ZIP 读取：够用来列 jar / zip 的条目、读任意一个条目、解包到目录。
// 为什么要自己写：jar 就是 ZIP，而"解 jar"这件事以前全交给系统 tar —— Windows 那个 tar.exe 是 bsdtar（能读 ZIP），
// Linux 默认是 GNU tar（**读 ZIP 直接报 "does not look like a tar archive"**），
// 于是「重建物品库」这类功能在一台正常的 Linux 服务器上整个消失。
// 不引第三方包是因为这个面板的立身之本就是"装了 Node 就能跑，不用 npm install"。
// 全部走 fd 按需读：只读尾部（找中央目录）+ 中央目录本身 + 要用的那几个条目，
// 不会为了看一眼 plugin.yml 把 60MB 的 jar 整个拉进内存。
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const u16 = (b, o) => b.readUInt16LE(o);
const u32 = (b, o) => b.readUInt32LE(o);
const SIG_EOCD = 0x06054b50, SIG_CD = 0x02014b50, SIG_LH = 0x04034b50, SIG_Z64_EOCD = 0x06064b50, SIG_Z64_LOC = 0x07064b50;

function readAt(fd, off, len) {
  const b = Buffer.allocUnsafe(Math.max(0, len));
  const n = fs.readSync(fd, b, 0, b.length, off);
  return n === b.length ? b : b.subarray(0, Math.max(0, n));
}

// ZIP 注释最长 65535 字节，所以从尾部最多回看 64KB+22 一定找得到 EOCD
function findEocd(fd, size) {
  const back = Math.min(size, 66000);
  const tail = readAt(fd, size - back, back);
  for (let o = tail.length - 22; o >= 0; o--) if (tail.length >= o + 4 && u32(tail, o) === SIG_EOCD) return size - back + o;
  return -1;
}

function zip64Val(extra, want) {
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = u16(extra, p), len = u16(extra, p + 2);
    if (id === 0x0001) {
      const q = p + 4, vals = [];
      for (let i = 0; i < 3 && q + i * 8 + 8 <= p + 4 + len; i++) vals.push(Number(extra.readBigUInt64LE(q + i * 8)));
      if (vals.length > want) return vals[want];
    }
    p += 4 + len;
  }
  return null;
}

function open(file) {
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  let entries = null;
  try {
    const e = findEocd(fd, st.size);
    if (e < 0) throw new Error(path.basename(file) + ' 不是合法的 ZIP/jar（找不到中央目录结尾）');
    const eo = readAt(fd, e, 22);
    let count = u16(eo, 10), cdOff = u32(eo, 16);
    if (cdOff === 0xFFFFFFFF || count === 0xFFFF) {          // 超过 4GB / 6.5 万条目的整合包
      const loc = e - 20;
      const lb = loc >= 0 ? readAt(fd, loc, 20) : Buffer.alloc(0);
      if (lb.length === 20 && u32(lb, 0) === SIG_Z64_LOC) {
        const zo = Number(lb.readBigUInt64LE(8));
        const z = readAt(fd, zo, 56);
        if (z.length >= 56 && u32(z, 0) === SIG_Z64_EOCD) { count = Number(z.readBigUInt64LE(32)); cdOff = Number(z.readBigUInt64LE(48)); }
      }
    }
    // 一个 512MB 的"jar"可以声称有几亿个条目，中央目录会按条目数申请内存 —— 这是现成的内存炸弹。
    // 正常模组/整合包几千个条目就顶天了，超过 20 万直接拒绝，不按对方说的数去分配。
    if (count > 200000) throw new Error(path.basename(file) + ' 的条目数异常（' + count + '），拒绝读取');
    const cdBuf = readAt(fd, cdOff, Math.min(st.size - cdOff, (count + 1) * 560));
    entries = new Map();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cdBuf.length || u32(cdBuf, p) !== SIG_CD) break;
      const flags = u16(cdBuf, p + 6), method = u16(cdBuf, p + 10);
      let comp = u32(cdBuf, p + 20), uncomp = u32(cdBuf, p + 24);
      const nl = u16(cdBuf, p + 28), el = u16(cdBuf, p + 30), cl = u16(cdBuf, p + 32);
      let lho = u32(cdBuf, p + 42);
      // 有 Windows 打包工具会把条目分隔符写成反斜杠（PowerShell 的 Compress-Archive 实测如此）：
      // ZIP 规范只认 `/`，但现实里这种包不少，不归一化的话 mods.toml / fabric.mod.json 永远找不到。
      const name = cdBuf.toString('utf8', p + 46, p + 46 + nl).replace(/\\/g, '/');
      if (el && (uncomp === 0xFFFFFFFF || comp === 0xFFFFFFFF || lho === 0xFFFFFFFF)) {
        const ex = cdBuf.subarray(p + 46 + nl, p + 46 + nl + el);
        const v0 = zip64Val(ex, 0), v1 = zip64Val(ex, 1), v2 = zip64Val(ex, 2);
        if (uncomp === 0xFFFFFFFF && v0 !== null) uncomp = v0;
        if (comp === 0xFFFFFFFF && v1 !== null) comp = v1;
        if (lho === 0xFFFFFFFF && v2 !== null) lho = v2;
      }
      p += 46 + nl + el + cl;
      if (!name || entries.has(name)) continue;
      entries.set(name, name.endsWith('/') ? { dir: true } : { name, flags, method, comp, uncomp, lho });
    }
  } finally {
    try { fs.closeSync(fd); } catch (e) {}
  }
  return {
    file, size: st.size, entries,
    names: () => [...entries.keys()],
    has: n => entries.has(n),
    // maxBytes 是可选的解压上限：读 mods.toml / plugin.yml 这种元信息时不该允许
    // 一个压缩炸弹把整个面板进程撑爆（上传的一侧是管理员，但"管理员传了个坏包"也得能拒）。
    read(name, maxBytes) {
      const it = entries.get(name);
      if (!it || it.dir) return null;
      if (it.flags & 1) throw new Error('条目已加密，读不了：' + name);
      if (maxBytes && it.uncomp > maxBytes) throw new Error('条目解压后过大（' + it.uncomp + ' 字节）：' + name);
      const f = fs.openSync(file, 'r');
      try {
        const lh = readAt(f, it.lho, 30);
        if (lh.length < 30 || u32(lh, 0) !== SIG_LH) throw new Error('局部头损坏：' + name);
        const start = it.lho + 30 + u16(lh, 26) + u16(lh, 28);
        const raw = readAt(f, start, it.comp);
        if (raw.length < it.comp) throw new Error('条目越界：' + name);
        if (it.method === 0) return Buffer.from(raw);
        if (it.method === 8) return zlib.inflateRawSync(raw);
        throw new Error('不支持的压缩方式 ' + it.method + '：' + name);
      } finally { try { fs.closeSync(f); } catch (e) {} }
    },
    // 第三方 jar 里带 UTF-8 BOM 的 JSON 不罕见（Windows 记事本/部分构建脚本生成）：JSON.parse 会被 BOM 拒掉，
    // 于是整个模组的 id/依赖都读不出来，只剩文件名。这里统一剥掉 BOM 再解析。
    json(name, maxBytes) {
      try { const b = this.read(name, maxBytes); return b ? JSON.parse(b.toString('utf8').replace(/^\uFEFF/, '')) : null; }
      catch (e) { return null; }
    },
    text(name, maxBytes) { try { const b = this.read(name, maxBytes); return b ? b.toString('utf8') : ''; } catch (e) { return ''; } }
  };
}

// 解包的路径安全：jar 里写 `../../etc/x` 就能把文件丢到目标目录之外（zip-slip）——
// 这是"读别人做的模组包"最经典的注入面，不该假设包是好意。
function safeJoin(dest, name) {
  const clean = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.split('/').some(s => s === '..')) throw new Error('zip 里有越界路径：' + name);
  const abs = path.resolve(dest, clean), base = path.resolve(dest) + path.sep;
  if (abs !== path.resolve(dest) && !(abs + path.sep).startsWith(base)) throw new Error('zip 里有越界路径：' + name);
  return abs;
}

// 解到目录：filter 决定要哪些条目。单条目坏了不拖垮整包（畸形/没下载完的 jar 很常见）。
function extractTo(file, dest, filter) {
  const z = open(file);
  let n = 0, skipped = 0, firstErr = '';
  for (const [name, it] of z.entries) {
    if (it.dir) continue;
    if (filter && !filter(name)) continue;
    try {
      const out = safeJoin(dest, name);
      const buf = z.read(name);
      if (buf === null) continue;
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
      n++;
    } catch (e) { skipped++; if (!firstErr) firstErr = String(e.message || e); }
  }
  return { files: n, skipped, firstErr };
}

// 只想问"包里有没有某个文件"（判类型用），别为此解包
function findNames(file, re) {
  try { const z = open(file); return z.names().filter(n => re.test(n)); } catch (e) { return []; }
}
// 读一个小文本条目（plugin.yml / mods.toml / fabric.mod.json 这类元信息）
function readTextEntry(file, re) {
  let z; try { z = open(file); } catch (e) { return { text: '', name: '' }; }
  for (const n of z.entries.keys()) if (re.test(n)) { const t = z.text(n); if (t) return { text: t, name: n }; }
  return { text: '', name: '' };
}

module.exports = { open, extractTo, safeJoin, findNames, readTextEntry };
