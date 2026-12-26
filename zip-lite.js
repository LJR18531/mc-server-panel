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

// ZIP 注释最长 65535 字节，所以从尾部最多回看 64KB+22 一定找得到 EOCD。
// 注释里完全可以出现 0x06054b50 这四个字节（PK\x05\x06），只往后找第一个签名会把注释误认成 EOCD，
// 随后按注释里的垃圾值去读目录。优先认「22 + 注释长度正好到文件尾」的那一条；实在有尾随垃圾才退回宽松匹配。
function findEocd(fd, size) {
  const back = Math.min(size, 66000);
  const tail = readAt(fd, size - back, back);
  let fallback = -1;
  for (let o = tail.length - 22; o >= 0; o--) {
    if (u32(tail, o) !== SIG_EOCD) continue;
    const cl = u16(tail, o + 20);
    if (o + 22 + cl === tail.length) return size - back + o;
    if (fallback < 0 && o + 22 + cl <= tail.length) fallback = size - back + o;
  }
  return fallback;
}

// ZIP64 扩展字段（id 0x0001）里只放"普通字段放不下、被写成 0xFFFF… 的那几项"，顺序固定：
// 未压缩大小 → 压缩大小 → 局部头偏移。哪项没溢出就不占位，所以不能按固定下标硬取：
// 超 4GB 的包里"大小正常、只有偏移是 0xFFFFFFFF"很常见，旧写法取空/取错位，条目直接读不出来。
// 这里返回按出现顺序的数值列表，由调用方只对值为 0xFFFFFFFF 的字段依次消费。
function zip64Vals(extra) {
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = u16(extra, p), len = u16(extra, p + 2);
    if (id === 0x0001) {
      const q = p + 4, end = Math.min(extra.length, q + len), vals = [];
      for (let i = 0; i < 3 && q + (i + 1) * 8 <= end; i++) vals.push(Number(extra.readBigUInt64LE(q + i * 8)));
      return vals;
    }
    p += 4 + len;
  }
  return [];
}

function open(file) {
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  let entries = null;
  try {
    const e = findEocd(fd, st.size);
    if (e < 0) throw new Error(path.basename(file) + ' 不是合法的 ZIP/jar（找不到中央目录结尾）');
    const eo = readAt(fd, e, 22);
    let count = u16(eo, 10), cdSize = u32(eo, 12), cdOff = u32(eo, 16);
    if (cdOff === 0xFFFFFFFF || cdSize === 0xFFFFFFFF || count === 0xFFFF) {   // 超过 4GB / 6.5 万条目的整合包
      const loc = e - 20;
      const lb = loc >= 0 ? readAt(fd, loc, 20) : Buffer.alloc(0);
      if (lb.length === 20 && u32(lb, 0) === SIG_Z64_LOC) {
        const zo = Number(lb.readBigUInt64LE(8));
        const z = (Number.isSafeInteger(zo) && zo >= 0 && zo + 56 <= st.size) ? readAt(fd, zo, 56) : Buffer.alloc(0);
        if (z.length >= 56 && u32(z, 0) === SIG_Z64_EOCD) {
          count = Number(z.readBigUInt64LE(32)); cdSize = Number(z.readBigUInt64LE(40)); cdOff = Number(z.readBigUInt64LE(48));
        }
      }
    }
    // 一个 512MB 的"jar"可以声称有几亿个条目，中央目录会按条目数申请内存 —— 这是现成的内存炸弹。
    // 正常模组/整合包几千个条目就顶天了，超过 20 万直接拒绝，不按对方说的数去分配。
    if (count > 200000) throw new Error(path.basename(file) + ' 的条目数异常（' + count + '），拒绝读取');
    if (!Number.isSafeInteger(cdOff) || cdOff < 0 || cdOff > st.size)
      throw new Error(path.basename(file) + ' 的中央目录偏移越界');
    // 中央目录总长以 EOCD / ZIP64 EOCD 声明的 cdSize 为准。以前按 (条目数 + 1) * 560 估上限：
    // 只要有一条路径较长或 extra field 较大，中央目录后半截就被截掉，后面的条目静默消失
    // （整合包 / 带长签名 extra 的 jar 实际会撞到）。仍然设 128MB 硬上限兜住畸形文件。
    const remain = st.size - cdOff;
    let want = cdSize > 0 ? cdSize : Math.max(560, count * 560);
    want = Math.min(want, remain, 128 * 1024 * 1024);
    const cdBuf = count > 0 ? readAt(fd, cdOff, want) : Buffer.alloc(0);
    entries = new Map();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cdBuf.length || u32(cdBuf, p) !== SIG_CD) break;
      const flags = u16(cdBuf, p + 6), method = u16(cdBuf, p + 10);
      let comp = u32(cdBuf, p + 20), uncomp = u32(cdBuf, p + 24);
      const nl = u16(cdBuf, p + 28), el = u16(cdBuf, p + 30), cl = u16(cdBuf, p + 32);
      let lho = u32(cdBuf, p + 42);
      const recLen = 46 + nl + el + cl;
      if (p + recLen > cdBuf.length) break;
      // 有 Windows 打包工具会把条目分隔符写成反斜杠（PowerShell 的 Compress-Archive 实测如此）：
      // ZIP 规范只认 `/`，但现实里这种包不少，不归一化的话 mods.toml / fabric.mod.json 永远找不到。
      const name = cdBuf.toString('utf8', p + 46, p + 46 + nl).replace(/\\/g, '/');
      if (el && (uncomp === 0xFFFFFFFF || comp === 0xFFFFFFFF || lho === 0xFFFFFFFF)) {
        const ex = cdBuf.subarray(p + 46 + nl, p + 46 + nl + el);
        const vals = zip64Vals(ex);
        let vi = 0;
        if (uncomp === 0xFFFFFFFF && vi < vals.length) uncomp = vals[vi++];
        if (comp === 0xFFFFFFFF && vi < vals.length) comp = vals[vi++];
        if (lho === 0xFFFFFFFF && vi < vals.length) lho = vals[vi++];
      }
      p += recLen;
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
        // 中央目录里的 comp 也是包自己说的：先拿真实文件长度卡一道，免得一个谎报 4GB 的条目
        // 让 readAt 去 alloc 一个 4GB 的 Buffer（RangeError / OOM）。
        if (!(it.comp >= 0 && start + it.comp <= st.size)) throw new Error('条目越界：' + name);
        const raw = readAt(f, start, it.comp);
        if (raw.length < it.comp) throw new Error('条目越界：' + name);
        if (it.method === 0) {
          if (maxBytes && raw.length > maxBytes) throw new Error('条目解压后过大（' + raw.length + ' 字节）：' + name);
          return Buffer.from(raw);
        }
        if (it.method === 8) {
          // 空文件用 deflate 存时，有的打包器写的是 0 字节（而不是 "\x03\x00" 那两字节空流）；
          // inflateRawSync(空 Buffer) 会抛 Z_BUF_ERROR "unexpected end of file"，这里直接给空结果。
          if (it.comp === 0) {
            if (it.uncomp === 0) return Buffer.alloc(0);
            throw new Error('条目数据缺失：' + name);
          }
          // inflate 这一层同样要设上限：it.uncomp 只是中央目录的声明，可以撒谎（声明 10 字节、
          // 实际解出 10GB）。以前预检过 it.uncomp 就直接 inflateRawSync，压缩炸弹照样撑爆内存。
          const cap = maxBytes ? maxBytes : (1 << 30);
          try { return zlib.inflateRawSync(raw, { maxOutputLength: cap }); }
          catch (e) {
            if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || /larger than maxOutputLength/i.test(String(e.message)))) {
              throw new Error('条目解压后过大（超过 ' + cap + ' 字节）：' + name);
            }
            throw e;
          }
        }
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

// ---- 最小的 ZIP 重打包 + HAProxyCompat 的 NeoForge 26.3 修复 ----
// 上游 HAProxyCompat 1.1.0 的 NeoForge 类引用了 NeoForge 26.3 已删掉的 ModConfig.Type.COMMON，
// 模组构造时直接 NoSuchFieldError 让整个服务端起不来。修复只需要把那个 class 常量池里的
// COMMON 改成 STARTUP（字符串长 1 字节，其余条目和资源原样保留）——这里用纯 JS 做同一件事，
// 这样面板的「一键安装真实 IP 模组」在 Windows/Linux 上都不依赖 python。
const HA_PROXY_NEOFORGE_CLASS = 'xyz/atmerek/haproxycompat/neoforge/HAProxyCompatNeoForge.class';
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function classUtf8s(raw) {
  if (!Buffer.isBuffer(raw) || raw.length < 10 || raw.readUInt32BE(0) !== 0xCAFEBABE) throw new Error('不是 Java class 文件');
  const count = raw.readUInt16BE(8), out = [];
  let p = 10;
  for (let i = 1; i < count; i++) {
    if (p >= raw.length) throw new Error('class 常量池被截断');
    const tag = raw[p++];
    if (tag === 1) {
      if (p + 2 > raw.length) throw new Error('class 常量池被截断');
      const n = raw.readUInt16BE(p); p += 2;
      if (p + n > raw.length) throw new Error('class 常量池被截断');
      out.push(raw.toString('utf8', p, p + n)); p += n;
    } else if (tag === 3 || tag === 4) { if (p + 4 > raw.length) throw new Error('class 常量池被截断'); p += 4; }
    else if (tag === 5 || tag === 6) { if (p + 8 > raw.length) throw new Error('class 常量池被截断'); p += 8; i++; }
    else if (tag === 7 || tag === 8 || tag === 16 || tag === 19 || tag === 20) { if (p + 2 > raw.length) throw new Error('class 常量池被截断'); p += 2; }
    else if (tag === 9 || tag === 10 || tag === 11 || tag === 12 || tag === 17 || tag === 18) { if (p + 4 > raw.length) throw new Error('class 常量池被截断'); p += 4; }
    else if (tag === 15) { if (p + 3 > raw.length) throw new Error('class 常量池被截断'); p += 3; }
    else throw new Error('不认识的 class 常量池标签 ' + tag);
  }
  return out;
}
// 只做一件事：把常量池里 COMMON/CLIENT/SERVER 这三个旧配置类型替换成 STARTUP。
// 只有恰好命中 COMMON 一个才放行（和 proxy-v2/patch_haproxycompat.py 同一口径），避免把不明 jar 改坏。
function patchNeoForge263Class(raw) {
  if (!Buffer.isBuffer(raw) || raw.length < 10 || raw.readUInt32BE(0) !== 0xCAFEBABE) throw new Error('不是 Java class 文件');
  const count = raw.readUInt16BE(8);
  let p = 10, i = 1;
  const head = Buffer.from(raw.subarray(0, 10));
  const parts = [], changes = [];
  while (i < count) {
    if (p >= raw.length) throw new Error('class 常量池被截断');
    const tag = raw[p++];
    if (tag === 1) {
      if (p + 2 > raw.length) throw new Error('class 常量池被截断');
      const n = raw.readUInt16BE(p); p += 2;
      if (p + n > raw.length) throw new Error('class 常量池被截断');
      let s = raw.subarray(p, p + n); p += n;
      if (s.equals(Buffer.from('COMMON')) || s.equals(Buffer.from('CLIENT')) || s.equals(Buffer.from('SERVER'))) {
        changes.push(s.toString('utf8')); s = Buffer.from('STARTUP');
      }
      const h = Buffer.alloc(3); h[0] = 1; h.writeUInt16BE(s.length, 1);
      parts.push(h, Buffer.from(s));
    } else if (tag === 3 || tag === 4) { parts.push(Buffer.from([tag]), raw.subarray(p, p + 4)); p += 4; }
    else if (tag === 5 || tag === 6) { parts.push(Buffer.from([tag]), raw.subarray(p, p + 8)); p += 8; i++; }
    else if (tag === 7 || tag === 8 || tag === 16 || tag === 19 || tag === 20) { parts.push(Buffer.from([tag]), raw.subarray(p, p + 2)); p += 2; }
    else if (tag === 9 || tag === 10 || tag === 11 || tag === 12 || tag === 17 || tag === 18) { parts.push(Buffer.from([tag]), raw.subarray(p, p + 4)); p += 4; }
    else if (tag === 15) { parts.push(Buffer.from([tag]), raw.subarray(p, p + 3)); p += 3; }
    else throw new Error('不认识的 class 常量池标签 ' + tag);
    if (p > raw.length) throw new Error('class 常量池被截断');
    i++;
  }
  if (changes.length !== 1 || changes[0] !== 'COMMON') throw new Error('class 常量池里的配置类型不是预期的 COMMON：' + (changes.join(',') || '无'));
  parts.push(raw.subarray(p));
  return Buffer.concat([head, ...parts]);
}
// 读取 jar 里 HAProxyCompat 的 NeoForge 类用到的配置类型；给面板显示"上游原版会崩/已是修复版"。
function haproxyCompatJarState(file) {
  try {
    const z = open(file);
    if (!z.has(HA_PROXY_NEOFORGE_CLASS)) return { ok: false, classFound: false, configTypes: [], patched: false, broken: false };
    const raw = z.read(HA_PROXY_NEOFORGE_CLASS, 2 * 1024 * 1024);
    if (!raw) return { ok: false, classFound: false, configTypes: [], patched: false, broken: false };
    const types = classUtf8s(raw).filter(s => ['COMMON', 'CLIENT', 'SERVER', 'STARTUP', 'LOCAL', 'SYNCED'].includes(s));
    return { ok: true, classFound: true, configTypes: [...new Set(types)], patched: types.includes('STARTUP') && !types.includes('COMMON'), broken: types.includes('COMMON') };
  } catch (e) { return { ok: false, classFound: false, configTypes: [], patched: false, broken: false, error: String(e.message || e) }; }
}
function writeZip(file, entries, date) {
  const d = date || new Date();
  const dosTime = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const dosDate = (((Math.max(1980, d.getFullYear()) - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  const local = [], central = [];
  let off = 0;
  for (const e of entries) {
    const name = Buffer.from(String(e.name).replace(/\\/g, '/'), 'utf8');
    const isDir = !!e.dir || e.name.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : Buffer.from(e.data || []);
    const method = isDir || data.length === 0 ? 0 : 8;
    const comp = method === 8 ? zlib.deflateRawSync(data, { level: 9 }) : data;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(SIG_LH, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    local.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(SIG_CD, 0); ch.writeUInt16LE(0x031E, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(isDir ? 0x10 : 0, 38); ch.writeUInt32LE(off, 42);
    central.push(ch, name);
    off += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16); eocd.writeUInt16LE(0, 20);
  fs.writeFileSync(file, Buffer.concat([...local, cd, eocd]));
}
function patchHAProxyCompatNeoForge263(src, dst) {
  const z = open(src);
  if (!z.has(HA_PROXY_NEOFORGE_CLASS)) throw new Error('jar 里没有 HAProxyCompat 的 NeoForge 类，可能不是预期版本');
  const entries = [];
  let hit = false;
  for (const name of z.names()) {
    const it = z.entries.get(name);
    if (it && it.dir) { entries.push({ name, dir: true }); continue; }
    let data = z.read(name, 64 * 1024 * 1024);
    if (name === HA_PROXY_NEOFORGE_CLASS) { data = patchNeoForge263Class(data); hit = true; }
    entries.push({ name, data });
  }
  if (!hit) throw new Error('没找到要修复的 NeoForge 类');
  writeZip(dst, entries);
  const chk = haproxyCompatJarState(dst);
  if (!chk.patched || chk.broken) throw new Error('重打包后的 jar 校验没通过');
  return chk;
}

module.exports = { open, extractTo, safeJoin, findNames, readTextEntry,
  classUtf8s, patchNeoForge263Class, haproxyCompatJarState, patchHAProxyCompatNeoForge263, writeZip };
