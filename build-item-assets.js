// 一次性把物品/方块贴图与中文名抽进 panel/item-assets，之后面板运行时不再依赖 E 盘。
// 用法：node panel/build-item-assets.js [客户端jar路径]
// 来源：PCL 那份 26.3 客户端 jar（贴图与模型）+ 资产仓库里的 zh_cn 语言文件 + server/mods 每个模组自己的贴图与中文 lang。
const fs = require('fs');
const ZL = require('./zip-lite.js');   // 零依赖 ZIP/jar 读取：不再要求系统里有 bsdtar/unzip
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT_FINAL = path.join(__dirname, 'item-assets');
// 先建到 .new 再整体换：中途报错（jar 读不动、tar 失败、磁盘满）时线上那份贴图不会被清空
const OUT = path.join(__dirname, 'item-assets.new');
const TMP = path.join(__dirname, '_asset-tmp');
// ---- 路径全部从同一套配置层来（命令行 > 环境变量 > panel.config.json > 各平台的默认存档位置）----
// 这里以前写死过开发机自己的 .minecraft 盘符和目录名，也写死过 Windows 的 tar 绝对路径 ——
// 于是「重建物品库」按钮换一台机器就必然失败。开源交付物里不许出现任何一家的路径（自检有闸门扫整个交付清单）。
const CFG = (() => {
  try {
    // 记事本 / PowerShell 写的 UTF-8 配置常带 BOM；不剥掉会 JSON.parse 失败，
    // 整份配置被当成空对象，于是"明明配了 assetJar 还说没有客户端 jar"。
    const raw = fs.readFileSync(path.join(__dirname, 'panel.config.json'), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw) || {};
  } catch (e) { return {}; }
})();
const flag = k => { const i = process.argv.indexOf('--' + k); return i >= 0 ? String(process.argv[i + 1] || '').trim() : ''; };
const SERVER_DIR = flag('server') || process.env.MC_PANEL_SERVER || CFG.serverDir || path.join(ROOT, 'server');
const MODS_DIR = path.join(SERVER_DIR, 'mods');
// 客户端整合包的 mods 目录：配置里给了就用，没给就在根目录下找"某个子目录/mods 里有 jar"的那些
const clientModsDirs = (() => {
  const v = CFG.clientPackDirs || process.env.MC_PANEL_CLIENT_PACKS || '';
  const list = (Array.isArray(v) ? v : String(v).split(/[;,]/)).map(x => String(x).trim()).filter(Boolean);
  if (list.length) return list;
  let subs = []; try { subs = fs.readdirSync(ROOT); } catch (e) { return []; }
  return subs.filter(d => { try { const p = path.join(ROOT, d, 'mods'); return fs.statSync(path.join(ROOT, d)).isDirectory() && fs.readdirSync(p).some(f => /\.jar$/i.test(f)); } catch (e) { return false; } })
    .map(d => path.join(ROOT, d, 'mods'));
})();
const CLIENT_JAR = (process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : '')
  || flag('jar') || process.env.MC_PANEL_ASSET_JAR || CFG.assetJar || '';
function mcHomeFromJar(jar) {
  // 客户端 jar 通常在 <mc>/.minecraft/versions/<版本>/<版本>.jar；从它往上找带 assets/indexes 的那一层。
  // 不这样推的话，默认只会看 %APPDATA%\.minecraft，而 PCL/启动器常把客户端放在别的盘，结果整个原版中文名都读不到。
  let d = path.dirname(path.resolve(jar));
  for (let i = 0; i < 5; i++) {
    if (fs.existsSync(path.join(d, 'assets', 'indexes')) || fs.existsSync(path.join(d, 'assets', 'objects'))) return d;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return '';
}
const MC_HOME = (() => {
  const c = flag('mc-home') || process.env.MC_PANEL_MC_HOME || CFG.mcHome || '';
  if (c) return path.resolve(c);
  if (CLIENT_JAR) { const fromJar = mcHomeFromJar(CLIENT_JAR); if (fromJar) return fromJar; }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), '.minecraft');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'minecraft');
  return path.join(home, '.minecraft');
})();

const rmrf = p => { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {} };
const json = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
// bsdtar 在 Windows 上要反斜杠路径；Linux/macOS 上反过来 —— 原来无条件转正斜杠之外的写法会让 POSIX 直接找不到文件

if (!CLIENT_JAR || !fs.existsSync(CLIENT_JAR)) {
  console.log('★没有可用的客户端 jar' + (CLIENT_JAR ? '：' + CLIENT_JAR : '（还没配）'));
  console.log('  三种给法任选：① 命令行  node build-item-assets.js <jar 路径>');
  console.log('                ② 环境变量 MC_PANEL_ASSET_JAR=<jar 路径>');
  console.log('                ③ panel.config.json 里写 "assetJar": "<jar 路径>"');
  console.log('  常见位置：Windows %APPDATA%\\.minecraft\\versions\\<版本>\\<版本>.jar · Linux ~/.minecraft/versions/…');
  console.log('  没有客户端 jar 也能跑，但只有模组贴图、原版那一万多个会缺。');
  process.exit(1);
}
rmrf(TMP); rmrf(OUT);
fs.mkdirSync(path.join(OUT, 'tex'), { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

console.log('解压客户端 jar（约 34k 条目）…');
// 以前这里是 `tar -xf 客户端jar`：Windows 自带的 tar 是 bsdtar（能读 ZIP），Linux 默认 GNU tar 直接报
// "This does not look like a tar archive" —— 于是"重建物品库"在任何一台正常 Linux 服上都跑不起来。
// 换成随包自带的零依赖 ZIP 读取（zip-lite.js），三个系统同一套行为，也不再需要外部命令。
{
  const r1 = ZL.extractTo(CLIENT_JAR, TMP, n => !/^META-INF\//i.test(n));
  if (!r1.files) { console.log('★客户端 jar 一个条目都没解出来：' + (r1.firstErr || '里面没有 assets/ 或 data/？')); process.exit(1); }
  console.log('  解出 ' + r1.files + ' 个条目' + (r1.skipped ? '（跳过 ' + r1.skipped + ' 个坏条目，首个原因：' + r1.firstErr + '）' : ''));
}

console.log('解压模组 jar（服务端 + 客户端整合包，两边都扫才不漏模组贴图）…');
const modDirs = [];
const seenJar = new Set();
for (const MOD of [MODS_DIR].concat(clientModsDirs)) {
  if (!fs.existsSync(MOD)) continue;
  for (const f of fs.readdirSync(MOD).filter(x => /\.jar$/i.test(x))) {
    const key = f.replace(/\.jar$/i, '');
    if (seenJar.has(key)) continue;          // 同一个模组两边都有，只解一次
    seenJar.add(key);
    const d = path.join(TMP, '_mods', key);
    fs.mkdirSync(d, { recursive: true });
    // 单个 jar 坏了不该带走整轮：解不出条目就丢掉这个目录继续（畸形/未下载完的 jar 很常见）
    let r2 = { files: 0 };
    try { r2 = ZL.extractTo(path.join(MOD, f), d, n => !/^META-INF\//i.test(n)); } catch (e) { r2 = { files: 0 }; }
    if (r2.files) modDirs.push(d); else rmrf(d);
  }
}
console.log('  共 ' + modDirs.length + ' 个模组 jar');

// ---------- 贴图索引：assets/<ns>/textures/{item,block}/**.png ----------
const texIndex = new Map();          // "ns:item/diamond_sword" -> 源文件绝对路径
function scanTex(dir, ns) {
  // entity 也索引，但只给 model 链回捞用（床、马铠、头颅这类贴图的 png 不在 item/block 下），
  // 不拿它生成候选 id，否则会冒出一堆 "ns:entity/cow/cow" 这种永远匹配不到的假物品
  for (const kind of ['item', 'block', 'entity']) {
    const base = path.join(dir, 'assets', ns, 'textures', kind);
    if (!fs.existsSync(base)) continue;
    (function walk(d, rel) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p, rel ? rel + '/' + e.name : e.name); continue; }
        if (!e.name.toLowerCase().endsWith('.png')) continue;
        texIndex.set(ns + ':' + kind + '/' + (rel ? rel + '/' : '') + e.name.replace(/\.png$/i, ''), p);
      }
    })(base, '');
  }
}
scanTex(TMP, 'minecraft');
for (const m of modDirs) {
  const ad = path.join(m, 'assets');
  if (!fs.existsSync(ad)) continue;
  for (const ns of fs.readdirSync(ad)) scanTex(m, ns);
}

// ---------- 配方结果：离线能拿到的"这确实是一件物品"最硬的证据 ----------
// 26.3 里 chain / copper_chain 这类物品既没有 models/item/*.json 也没有 textures/item/*.png
// （模型直接挂在方块模板上），只按资产判"真假"会把它们一起剔掉。
const recipeItems = new Set();
function scanRecipes(dir) {
  const base0 = path.join(dir, 'data');
  if (!fs.existsSync(base0)) return;
  for (const ns of fs.readdirSync(base0)) for (const sub of ['recipe', 'recipes']) {
    const base = path.join(base0, ns, sub);
    if (!fs.existsSync(base)) continue;
    (function walk(d) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!e.name.endsWith('.json')) continue;
        const j = json(p, null); if (!j) continue;
        for (const o of (Array.isArray(j) ? j : [j])) {
          const r = o && o.result;
          const id = typeof r === 'string' ? r : (r && r.id);
          if (typeof id === 'string' && /^[a-z0-9_.-]+:[a-z0-9_.\/-]+$/.test(id)) recipeItems.add(id);
        }
      }
    })(base);
  }
}
scanRecipes(TMP);
for (const m of modDirs) scanRecipes(m);

// ---------- 名称：lang 键 item.<ns>.<name> / block.<ns>.<name> -> "<ns>:<name>" ----------
// cn=中文名（发放/背包显示优先），en=英文名（没中文时兜底，至少比一串 id 可读；搜索也能按英文命）
const cn = new Map(), en = new Map();
function loadLang(obj, target, overwrite) {
  const out = target || cn;
  let n = 0;
  for (const k of Object.keys(obj)) {
    const p = k.split('.');
    let id = '';
    if (p.length >= 3 && (p[0] === 'item' || p[0] === 'block')) id = p[1] + ':' + p.slice(2).join('_');
    // 附魔名背包浮窗里要用，按原始 lang 键存：enchantment.minecraft.mending -> 经验修补
    else if (p.length >= 3 && p[0] === 'enchantment' && out === cn) id = k;
    if (!id) continue;
    if (overwrite || !out.has(id)) {
      // 模组名里常有 %s 占位（如 "%s木桶" 的 %s 是等级罗马数字），格式码 §x 也要去掉
      const v = String(obj[k]).replace(/§./g, '').replace(/%[sdf1-9]/g, '').trim();
      if (v) { out.set(id, v); n++; }
    }
  }
  return n;
}
let langSrc = [], enSrc = [];
for (const m of modDirs) {
  const ad = path.join(m, 'assets');
  if (!fs.existsSync(ad)) continue;
  for (const ns of fs.readdirSync(ad)) {
    const zh = path.join(ad, ns, 'lang', 'zh_cn.json');
    if (fs.existsSync(zh)) { const j = json(zh, null); if (j) { loadLang(j, cn); langSrc.push(ns + '/zh_cn'); } }
    const us = path.join(ad, ns, 'lang', 'en_us.json');
    if (fs.existsSync(us)) { const j = json(us, null); if (j) { loadLang(j, en); enSrc.push(ns + '/en_us'); } }
  }
}
// 原版 zh_cn/en_us：客户端 jar 里通常只有 en_us，真正中文在资产仓库 objects/<前2位>/<sha1>
// 有多个 index 时按版本号从旧到新都合并一遍，新的覆盖旧的（只取最新那个会在缺文件时整体落空）
let zhLoaded = false, enLoaded = false;
const inJar = path.join(TMP, 'assets', 'minecraft', 'lang', 'zh_cn.json');
if (fs.existsSync(inJar)) { const j = json(inJar, null); if (j) { loadLang(j, cn, true); zhLoaded = true; langSrc.push('jar:minecraft/zh_cn'); } }
const inJarEn = path.join(TMP, 'assets', 'minecraft', 'lang', 'en_us.json');
if (fs.existsSync(inJarEn)) { const j = json(inJarEn, null); if (j) { loadLang(j, en, true); enLoaded = true; enSrc.push('jar:minecraft/en_us'); } }
const idxDir = path.join(MC_HOME, 'assets', 'indexes');
if (fs.existsSync(idxDir)) {
  const list = fs.readdirSync(idxDir).filter(f => f.endsWith('.json'))
    .sort((a, b) => (parseFloat(a) || 0) - (parseFloat(b) || 0));   // "1.17" < "34"：新索引名字是纯数字
  for (const ix of list) {
    const o = (json(path.join(idxDir, ix), {}) || {}).objects || {};
    for (const [key, target, flagName] of [['minecraft/lang/zh_cn.json', cn, 'zh'], ['minecraft/lang/en_us.json', en, 'en']]) {
      const e = o[key];
      // hash 来自磁盘上的 index JSON，不能直接拿来拼路径：缺字段会 TypeError，被改成 "../.." 还能读盘上别处
      if (!e || typeof e.hash !== 'string' || !/^[0-9a-f]{40}$/i.test(e.hash)) continue;
      const f = path.join(MC_HOME, 'assets', 'objects', e.hash.slice(0, 2), e.hash);
      const j = json(f, null);
      if (j && (j['block.minecraft.dirt'] || j['item.minecraft.diamond_sword'])) {
        loadLang(j, target, true);                        // 后读的更新版本覆盖先读的，和游戏里的语言文件优先级一致
        if (flagName === 'zh') { zhLoaded = true; langSrc.push('objects:' + ix); }
        else { enLoaded = true; enSrc.push('objects:' + ix); }
      }
    }
  }
}
if (!zhLoaded) console.log('! 没找到原版 zh_cn，中文名会缺（模组那份仍然有）');
if (!enLoaded) console.log('! 没找到原版 en_us，未翻译物品只能用 id 显示');

// ---------- 物品 id -> 贴图 ----------
// 三种情况：有 item/ 贴图（工具食物等，画平面）；只有 block/ 贴图（方块，画游戏里那种等距立方体）；
// 两边都不直接命中时从 models/*.json 里捞 layer0/particle/top。
const ids = new Set();
for (const k of texIndex.keys()) {
  const rest = k.split(':').slice(1).join(':');
  if (/^(entity|models|shaders)\//.test(rest)) continue;
  const ns = k.split(':')[0];
  ids.add(ns + ':' + rest.replace(/^(item|block)\//, ''));
}
// 只有面贴图没有整块贴图的方块（crafter、grass_block 这种 _top/_east 一堆）光靠贴图名推不出裸 id，
// 所以再把 models/{item,block}/*.json 的文件名也登记成候选 id
function scanModels(dir, ns) {
  for (const kind of ['item', 'block']) {
    const base = path.join(dir, 'assets', ns, 'models', kind);
    if (!fs.existsSync(base)) continue;
    (function walk(d, rel) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p, rel ? rel + '/' + e.name : e.name); continue; }
        if (e.name.endsWith('.json')) ids.add(ns + ':' + (rel ? rel + '/' : '') + e.name.replace(/\.json$/i, ''));
      }
    })(base, '');
  }
}
{
  const ad = path.join(TMP, 'assets');
  if (fs.existsSync(ad)) for (const ns of fs.readdirSync(ad)) scanModels(TMP, ns);
  for (const m of modDirs) { const a2 = path.join(m, 'assets'); if (fs.existsSync(a2)) for (const ns of fs.readdirSync(a2)) scanModels(m, ns); }
}
const blockAvail = new Set();     // "ns:block/<name>" 里 name 的部分（含子目录）
for (const k of texIndex.keys()) if (/:block\//.test(k)) blockAvail.add(k.split(':')[0] + '|' + k.split(':block/')[1]);
// 先只在本命名空间里找（模组方块要用模组自己的贴图），跨到 minecraft 的兜底留到最后一步
const bkLocal = (ns, n) => (blockAvail.has(ns + '|' + n) ? ns + ':block/' + n : null);
const bkAny = (ns, n) => bkLocal(ns, n) || bkLocal('minecraft', n);

const map = {};                   // "minecraft:diamond_sword" -> tex 里的文件名（不含 .png）
const cube = {};                  // "minecraft:stone" -> [顶面文件, 侧面文件]
let copied = 0, bytes = 0, viaModel = 0, viaDef = 0, cubes = 0;
function emit(id, key) {
  const flat = key.replace(':', '-').replace(/\//g, '_');
  const dst = path.join(OUT, 'tex', flat + '.png');
  if (!fs.existsSync(dst)) { fs.copyFileSync(texIndex.get(key), dst); copied++; bytes += fs.statSync(dst).size; }
  map[id] = flat;
}
function tryCube(id, ns, nm, look) {
  const t = look(ns, nm + '_top') || look(ns, nm + '_particle');
  const s = look(ns, nm + '_side') || look(ns, nm + '_east') || look(ns, nm + '_north');
  const one = look(ns, nm);
  if (t && s && t !== one) {
    emit(id, t); emit(id, s);
    map[id] = t.replace(':', '-').replace(/\//g, '_');      // 单图回退用顶面
    cube[id] = [t.replace(':', '-').replace(/\//g, '_'), s.replace(':', '-').replace(/\//g, '_')];
    cubes++; return true;
  }
  return false;
}
// 第一步：本命名空间里能直接对上的，全按本家的贴图来（模组的方块/物品绝不先蹭原版贴图）
for (const id of ids) {
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  if (texIndex.has(ns + ':item/' + nm)) { emit(id, ns + ':item/' + nm); continue; }
  if (tryCube(id, ns, nm, bkLocal)) continue;
  if (texIndex.has(ns + ':block/' + nm)) { emit(id, ns + ':block/' + nm); continue; }
}
// 还缺的（头颅/床/蜡烛/药水这类没有独立 item 贴图、靠 parent 链拿贴图的）沿 model 的 parent 往上找
function modelFile(ns, kind, name) {
  const cands = [path.join(TMP, 'assets', ns, 'models', kind, name + '.json')];
  for (const m of modDirs) cands.push(path.join(m, 'assets', ns, 'models', kind, name + '.json'));
  for (const f of cands) if (fs.existsSync(f)) return f;
  return null;
}
// parent 可能是 "minecraft:block/skull"、"block/skull"、"item/generated"，逐级合并 textures（子覆盖父）
function mergedTextures(ns, kind, name, depth) {
  if (depth > 5) return null;
  const f = modelFile(ns, kind, name);
  if (!f) return null;
  const j = json(f, null); if (!j) return null;
  let out = {};
  if (j.parent) {
    const ref = String(j.parent);
    const pns = ref.includes(':') ? ref.split(':')[0] : ns;
    const seg = String(ref.includes(':') ? ref.split(':').slice(1).join(':') : ref).split('/');
    let pk = seg[0], pn = seg.slice(1).join('/');
    if (pk !== 'item' && pk !== 'block') { pn = seg.join('/'); pk = 'block'; }
    out = mergedTextures(pns, pk, pn, depth + 1) || {};
  }
  return Object.assign(out, j.textures || {});
}
// 深度采集：把模型 JSON 里"任意层 textures{} 子树下的贴图引用"全抠出来。
// 自定义 loader（sophisticatedstorage:barrel 的 model_parts{}/partitioned_model_parts{}、neoforge:fluid_container 等）
// 不写顶层 textures，浅合并拿不到，只有整棵树挖一遍才能兜住这些物品。
function deepTextures(obj, out, inTex) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { obj.forEach(x => deepTextures(x, out, inTex)); return; }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') { if (inTex) out.push(v); }
    else if (v && typeof v === 'object') deepTextures(v, out, inTex || k === 'textures');
  }
}
for (const id of ids) {
  if (map[id]) continue;
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  const tx = mergedTextures(ns, 'item', nm, 0) || mergedTextures(ns, 'block', nm, 0);
  if (!tx) continue;
  for (const key of ['layer0', 'layer1', 'particle', 'top', 'all', 'side', 'north']) {
    const raw = String(tx[key] || ''); if (!raw) continue;
    // 模型里的贴图引用不带命名空间时，按 MC 规范默认是 minecraft:（不是模型所在模组的命名空间）。
    // 旧代码回退成 ns:，于是 SecurityCraft "强化方块"这种模型直接引用原版贴图（如 block/black_concrete）的物品
    // 全被判成"缺贴图"。这类引用是模型的正当写法，不是蹭原版，必须按 minecraft 解析。
    const tkey = (raw.includes(':') ? raw : 'minecraft:' + raw).replace(/textures\//g, '').replace(/\.png$/, '');
    if (texIndex.has(tkey)) { emit(id, tkey); viaModel++; break; }
  }
}

// 26.3 把"物品用哪个模型"搬到了 assets/<ns>/items/<名>.json（例如 acacia_button → block/acacia_button_inventory，
// 里面还可能有 selectors/modifiers 多层）。不跟这一层，按钮/栅栏/墙/活板门这类只有方块模型的物品就全对不上贴图。
function findFile(ns, sub, name) {
  // SecurityCraft 这类模组的门/面板物品用的模型文件名带 _item 后缀（keypad_door → keypad_door_item），
  // 直接按物品名找会落空，补一次 _item 候选。
  for (const nm of [name, name + '_item']) {
    const cands = [path.join(TMP, 'assets', ns, sub, nm + '.json')];
    for (const m of modDirs) cands.push(path.join(m, 'assets', ns, sub, nm + '.json'));
    for (const f of cands) if (fs.existsSync(f)) return f;
  }
  return null;
}
// 通用"贴图/模型引用"采集：26.x 的 items/<名>.json 是一棵任意深的模型定义树，各家还有自定义 type：
//   minecraft:select → cases[]/fallback、minecraft:composite → models[]、minecraft:condition → on_true/on_false、
//   neoforge:fluid_container → 直接 textures{}、sophisticatedstorage:barrel → model_parts{}/partitioned_model_parts{}…
// 白名单列举永远追不完，所以改成深度遍历：凡是 'model'/'base' 的字符串当"模型引用"，
// 凡是在 'textures' 子树里的字符串当"贴图引用"（两者取名空间回退规则不同，用 tex 标记区分）。
function collectModelRefs(o, out, inTex) {
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) { o.forEach(x => collectModelRefs(x, out, inTex)); return; }
  for (const [k, v] of Object.entries(o)) {
    if (typeof v === 'string') {
      if (inTex || /(^|_)model$/.test(k) || k === 'base') out.push({ ref: v, tex: !!inTex });
    } else if (v && typeof v === 'object') {
      collectModelRefs(v, out, inTex || k === 'textures');
    }
  }
}
function textureFromModelRef(ref, fallbackNs) {
  const r = String(ref);
  const ns = r.includes(':') ? r.split(':')[0] : fallbackNs;
  const rest = (r.includes(':') ? r.split(':').slice(1).join(':') : r).replace(/\.json$/, '');
  const seg = rest.split('/');
  let kind = seg[0], name = seg.slice(1).join('/');
  if (kind !== 'item' && kind !== 'block') { kind = 'block'; name = rest; }
  const toKey = raw => (String(raw).includes(':') ? String(raw) : 'minecraft:' + String(raw)).replace(/textures\//g, '').replace(/\.png$/, '');
  const tx = mergedTextures(ns, kind, name, 0);
  // 先按常见键，再不管键名把值都试一遍：栅栏/墙这类模型用的键叫 wall/post，写死键名就漏
  const pref = ['layer0', 'layer1', 'particle', 'top', 'all', 'side', 'north', 'texture'];
  if (tx) {
    for (const key of pref) { const raw = tx[key]; if (typeof raw === 'string' && texIndex.has(toKey(raw))) return toKey(raw); }
    for (const key of Object.keys(tx)) { const raw = tx[key]; if (typeof raw === 'string' && texIndex.has(toKey(raw))) return toKey(raw); }
  }
  // 顶层拿不到时，对模型文件整棵树做一次"贴图引用"深挖兜底（自定义 loader 把贴图埋在深处的情况）
  const f = modelFile(ns, kind, name);
  if (f) {
    const j = json(f, null);
    if (j) { const deep = []; deepTextures(j, deep, false); for (const d of deep) { const tk = toKey(d); if (texIndex.has(tk)) return tk; } }
  }
  return null;
}
const itemDef = new Set();   // 有 items/<名>.json 物品定义的 id（用来判定"这确实是一件物品"）
for (const id of [...ids].concat([...cn.keys()].filter(k => k.includes(':') && !k.startsWith('enchantment.')))) {
  if (map[id]) continue;
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  const f = findFile(ns, 'items', nm);
  if (!f) continue;
  itemDef.add(id);
  const j = json(f, null); if (!j) continue;
  const refs = []; collectModelRefs(j.model || j, refs);
  for (const ref of refs) {
    // collectModelRefs 产出的是 {ref, tex}：tex=true 表示这是"贴图引用"（在 textures{} 子树里，
    // 直接当贴图 key），否则是"模型引用"（需要再进模型文件里取贴图）。
    const isTex = ref && typeof ref === 'object' && ref.tex;
    const val = ref && typeof ref === 'object' ? ref.ref : ref;
    if (isTex) {
      const tk = (String(val).includes(':') ? String(val) : 'minecraft:' + String(val)).replace(/textures\//g, '').replace(/\.png$/, '');
      if (texIndex.has(tk)) { emit(id, tk); viaDef++; break; }
      continue;
    }
    const tkey = textureFromModelRef(val, ns);
    if (tkey) { emit(id, tkey); viaDef++; break; }
  }
}

// 最后兜底：本家实在没有，就蹭原版的同名贴图（模组的"强化石头""四级木桶"这类至少有个形状）
for (const id of ids) {
  if (map[id]) continue;
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  if (ns === 'minecraft') continue;
  if (texIndex.has('minecraft:item/' + nm)) { emit(id, 'minecraft:item/' + nm); continue; }
  if (texIndex.has('minecraft:block/' + nm)) { emit(id, 'minecraft:block/' + nm); continue; }
  const t = bkAny(ns, nm + '_top') || bkAny(ns, nm + '_particle') || bkAny(ns, nm)
    || bkAny(ns, nm + '_side') || bkAny(ns, nm + '_post') || bkAny(ns, nm + '_inventory')
    || bkAny(ns, nm + '_0') || bkAny('minecraft', nm + '_top') || bkAny('minecraft', nm);
  if (t) emit(id, t);
}

// ---------- 用模型自己声明的面拼立方体（比按文件名猜 _top/_side 准得多）----------
// 原版方块物品的模型就是 block/*.json，elements[].faces 里明确写着 up/down/north/south/east/west 各用哪张贴图，
// 而 "#side" 这类引用要拿"父子合并后的 textures 表"解析（子覆盖父，和 MC 一样）。
// 以前只有 73 个方块靠"文件名正好带 _top/_side"蒙对，其余（熔炉、发射器、活板门、模组机器…）
// 全被摊平成随机一张面 —— 熔炉显示成侧面、箱子显示成橡木板的，都是这一步没做。
function chainModel(ns, kind, name, depth, acc) {
  if (depth > 5 || !acc) return acc;
  const f = modelFile(ns, kind, name); if (!f) return acc;
  const j = json(f, null); if (!j) return acc;
  if (j.parent) {
    const ref = String(j.parent);
    const pns = ref.includes(':') ? ref.split(':')[0] : ns;
    const seg = String(ref.includes(':') ? ref.split(':').slice(1).join(':') : ref).split('/');
    let pk = seg[0], pn = seg.slice(1).join('/');
    if (pk !== 'item' && pk !== 'block') { pn = seg.join('/'); pk = 'block'; }
    chainModel(pns, pk, pn, depth + 1, acc);
  }
  Object.assign(acc.tex, j.textures || {});                       // 子覆盖父
  for (const el of (Array.isArray(j.elements) ? j.elements : [])) acc.els.push(el);
  return acc;
}
function faceOfItem(id) {
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  let acc = chainModel(ns, 'item', nm, 0, { tex: {}, els: [] });
  if (!acc || (!acc.els.length && !Object.keys(acc.tex).length)) acc = null;
  if (!acc || !acc.els.length) {
    const b = chainModel(ns, 'block', nm, 0, { tex: {}, els: [] });
    if (b && b.els.length) acc = b;
  }
  if (!acc || !acc.els.length) return null;
  const toKey = raw => { const s = String(raw); return (s.includes(':') ? s : 'minecraft:' + s).replace(/textures\//g, '').replace(/\.png$/, ''); };
  const resolve = raw => {
    let s = String(raw || ''); if (!s) return null;
    if (s.startsWith('#')) s = String(acc.tex[s.slice(1)] || '');
    if (!s) return null;
    const tk = toKey(s); return texIndex.has(tk) ? tk : null;
  };
  const out = {};
  for (const el of acc.els) {
    const faces = (el && el.faces) || {};
    for (const dir of ['up', 'down', 'north', 'south', 'east', 'west']) {
      if (out[dir]) continue;
      if (!faces[dir]) continue;
      const t = resolve(faces[dir].texture); if (t) out[dir] = t;
    }
  }
  return out;
}
const flatKey = k => k.replace(':', '-').replace(/\//g, '_');
let cubeFaces = 0;
for (const id of Object.keys(map)) {
  if (cube[id]) continue;
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  if (texIndex.has(ns + ':item/' + nm)) continue;      // 本来就有平面物品贴图，不该改成方块
  const fa = faceOfItem(id); if (!fa) continue;
  const top = fa.up || fa.down, side = fa.east || fa.west || fa.north || fa.south;
  const front = fa.south || fa.north || fa.east;
  if (!top || !side || top === side) continue;         // cube_all 这类六面同图，摊平反而更像
  emit(id, top);
  if (front && front !== side) emit(id, front);
  cube[id] = (front && front !== side) ? [flatKey(top), flatKey(side), flatKey(front)] : [flatKey(top), flatKey(side)];
  map[id] = flatKey(top);
  cubeFaces++;
}
cubes += cubeFaces;

// 只有配方结果、没有任何物品资产的（chain / 铁链这类）：从方块模型或 template_<名> 模板模型里捞贴图
let viaRecipe = 0;
for (const id of [...recipeItems].sort()) {
  if (map[id]) continue;
  const ns = id.split(':')[0], nm = id.split(':').slice(1).join(':');
  if (texIndex.has(ns + ':block/' + nm)) { emit(id, ns + ':block/' + nm); viaRecipe++; continue; }
  for (const cand of ['template_' + nm, nm + '_1', nm]) {
    const t = textureFromModelRef(ns + ':block/' + cand, ns);
    if (t) { emit(id, t); viaRecipe++; break; }
  }
}

// ---------- "这确实是一件物品"的证据表：发放列表只准摆这里有据的 id ----------
// 光按贴图/模型文件名当候选，会把 acacia_log_top / potion_overlay / crossbow_standby / farmland_moist
// 这类**方块的一个面、物品的一个覆盖层、方块状态**全当成物品 —— 实测贴图表 5996 条里 2718 条（45.3%）
// 根本不是物品，点一次发放就报一次错。真物品的判据只有三条硬证据：
//   ① assets/<ns>/models/item/<名>.json    （传统物品模型）
//   ② assets/<ns>/items/<名>.json          （26.3 的物品模型定义）
//   ③ 出现在任何配方的 result 里            （合成/熔炼产物必然是物品）
const itemBacked = new Set();
function scanItemModels(dir) {
  const ad = path.join(dir, 'assets');
  if (!fs.existsSync(ad)) return;
  for (const ns of fs.readdirSync(ad)) {
    for (const [sub, keep] of [[path.join('models', 'item'), true], ['items', true]]) {
      const base = path.join(ad, ns, sub);
      if (!fs.existsSync(base)) continue;
      (function walk(d, rel) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) { walk(p, rel ? rel + '/' + e.name : e.name); continue; }
          if (!e.name.endsWith('.json') || !keep) continue;
          itemBacked.add(ns + ':' + (rel ? rel + '/' : '') + e.name.replace(/\.json$/i, ''));
        }
      })(base, '');
    }
  }
}
scanItemModels(TMP);
for (const m of modDirs) scanItemModels(m);
for (const r of recipeItems) itemBacked.add(r);

// 极少数物品没有可解析的独立贴图（模型里用 #0 占位、真实贴图挂在兄弟模型上），或外形与另一物品完全共用。
// 给它们显式指到真实的贴图文件，避免面板里留空。
const ALIAS = {
  'securitycraft:key_panel': 'securitycraft:block/key_panel_on',
  'securitycraft:deactivated_cage_trap': 'securitycraft:block/reinforced_iron_bars'
};
for (const id of Object.keys(ALIAS)) {
  if (map[id]) continue;
  if (texIndex.has(ALIAS[id])) emit(id, ALIAS[id]);
}

const langIds = [...cn.keys()].filter(k => k.includes(':') && !k.startsWith('enchantment.'));
const covered = langIds.filter(k => map[k]).length;
// 诚实口径：zh_cn 里塞满 *tooltip / *overlay / storage_tooltip* / modifiers:* / op_block_warning:line* /
// 横幅图案(banner_*) 这类"根本不是物品"的 key，拿它们当分母覆盖率永远压在六七成。
// 真正能出现在背包/箱子里的物品 = 有模型或贴图登记的 id（ids 集合）∩ 有中文名。用这个当分母才算贴图覆盖率。
// 还要再剔除"方块状态伪 id"：wall_torch/珊瑚墙扇/air 这种有方块模型和中文名、但本体不是物品
// （它们真正的物品是 torch/珊瑚扇/…，名字不同），否则这些永远不可能有物品贴图的名字会一直压着覆盖率。
const NON_ITEM = new Set(['minecraft:air', 'minecraft:fire', 'minecraft:soul_fire', 'minecraft:cave_air', 'minecraft:void_air', 'minecraft:bamboo_sapling']);
// 物品 id 只能是 ns:name 两段式。模型面名（enhanced_quarries:quarry/front）不是物品。
const ITEM_ID_RE = /^[a-z0-9_.-]+:[a-z0-9_.-]+$/;
// item.modifiers.* / item.spawn_egg.* / item.canUse.* 这类是原版 lang 的子命名空间，
// loadLang 会把它们拼成 "modifiers:head" 这样的假 id —— 全是提示文案，不是物品。
const NON_ITEM_RE = /:[^:]*wall_(torch|fan|head|skull|sign|banner)$/;
const NON_ITEM_NS = new Set(['modifiers', 'canUse', 'spawn_egg', 'op_block_warning', 'item_group', 'death', 'entity', 'block', 'item', 'enchantment', 'filled_map', 'upgrade', 'default', 'options', 'pack']);
const isRealItem = id => ITEM_ID_RE.test(id) && !NON_ITEM.has(id) && !NON_ITEM_RE.test(id) && !NON_ITEM_NS.has(String(id).split(':')[0]);
// 三张表用同一个判据过滤：**没有"物品证据"的 id 一律不出口** —— 否则发放页会摆出点了必然报错的卡片。
// 模型证据还不够：models/item/bow_pulling_0.json、clock_00.json、bundle_open_back.json 都是真实存在的
// **模型变体**，不是能 /give 的物品 id。它们既没有 items/<名>.json 定义，也没有中文/英文名；
// 只靠"有模型"收进来，发放页会多出 500 多个点了必报错的假卡片。所以模型证据必须再有一条名字托底。
const hasName = id => cn.has(id) || en.has(id);
const backed = id => isRealItem(id) && (itemDef.has(id) || recipeItems.has(id) || (itemBacked.has(id) && hasName(id)));
const realNamed = [...ids].filter(k => cn.has(k) && backed(k));
const realCovered = realNamed.filter(k => map[k]).length;
// 假 id 的第二种来源：zh_cn 里 `item.minecraft.banner.base.black` 这种**带点的 lang 键**会被 loadLang
// 拼成 `minecraft:banner_base_black`，形状完全合法但游戏里没这件物品；同类还有 *tooltip / *overlay /
// potion.effect.* / music_disc.* 系列文案键。以前 cn 表根本没过滤，1224 个假物品名一路活到浏览器里。
let fakeTex = 0, fakeCube = 0, fakeCn = 0, fakeVariant = 0;
for (const k of Object.keys(map)) if (!backed(k)) {
  if (itemBacked.has(k) && !itemDef.has(k) && !recipeItems.has(k) && !hasName(k)) fakeVariant++;
  delete map[k]; fakeTex++;
}
for (const k of Object.keys(cube)) if (!backed(k)) { delete cube[k]; fakeCube++; }
for (const k of [...cn.keys()]) {
  if (k.startsWith('enchantment.')) continue;              // 附魔名按 lang 键存，背包浮窗要用，不是物品
  if (!backed(k)) { cn.delete(k); fakeCn++; }
}
let fakeEn = 0;
for (const k of [...en.keys()]) if (!backed(k)) { en.delete(k); fakeEn++; }
const noPic = [...cn.keys()].filter(k => !k.startsWith('enchantment.') && !map[k] && !cube[k]);
fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify({
  built: new Date().toISOString(), src: path.basename(CLIENT_JAR), lang: langSrc, enLang: enSrc,
  tex: map, cube, cn: Object.fromEntries(cn), en: Object.fromEntries(en),
  missing: realNamed.filter(k => !map[k]),
  // noPic = 有中文名、确实存在、但一张图都没有的物品。面板背包格会退化成文字。
  // 这是"贴图补全"唯一该盯的清单，selftest 直接断言它为空。
  noPic,
  counts: { textures: copied, bytes, ids: Object.keys(map).length, names: cn.size, namesEn: en.size, viaModel, viaDef, cubes,
    langIds: langIds.length, covered,
    realNamed: realNamed.length, realCovered,
    fakeTex, fakeCube, fakeCn, fakeEn, fakeVariant, noPic: noPic.length, recipes: recipeItems.size, viaRecipe, itemBacked: itemBacked.size,
    realCoverage: realNamed.length ? +(100 * realCovered / realNamed.length).toFixed(2) : 100 }
}));
console.log('剔掉的假 id：贴图表 ' + fakeTex + '（其中无名字的模型变体 ' + fakeVariant + '）· 立方体表 ' + fakeCube +
  ' · 中文名表 ' + fakeCn + '（配方证据 ' + recipeItems.size + ' 个物品，其中靠它捞回贴图 ' + viaRecipe + '）');
console.log('存在但完全没图的物品：' + noPic.length + (noPic.length ? ' → ' + noPic.slice(0, 12).join(' ') : ''));
console.log('贴图 ' + copied + ' 张（' + (bytes / 1048576).toFixed(1) + ' MB），可显示物品 ' + Object.keys(map).length +
  ' 个（立方体 ' + cubes + '，模型回捞 ' + viaModel + '，items 定义回捞 ' + viaDef + '），中文名 ' + cn.size +
  ' 条，英文名 ' + en.size + ' 条');
console.log('贴图覆盖（真正物品口径）：' + realCovered + '/' + realNamed.length + ' = ' +
  (realNamed.length ? (100 * realCovered / realNamed.length).toFixed(2) : '100') + '%' +
  '（有模型/贴图登记且有中文名的物品）');
console.log('（旧口径）按 zh_cn 里全部 ' + langIds.length + ' 个带命名空间 key 算：' + covered + ' = ' +
  (100 * covered / langIds.length).toFixed(1) + '%——分母混进了 *tooltip/*overlay/modifiers/横幅图案等非物品 key');
console.log('中文来源：' + langSrc.join(', '));
// 整体换：旧那份改名留着（回退只要把名字换回去），新的原子地挪进正式目录
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
try {
  if (fs.existsSync(OUT_FINAL)) fs.renameSync(OUT_FINAL, path.join(__dirname, 'item-assets.bak-' + stamp));
  fs.renameSync(OUT, OUT_FINAL);
} catch (e) { console.log('★换目录失败：' + e.message + '（新结果留在 ' + OUT + '）'); process.exit(1); }
console.log('输出：' + OUT_FINAL + ' · 旧的备份在 item-assets.bak-' + stamp);
rmrf(TMP);
console.log('临时目录已清理');
