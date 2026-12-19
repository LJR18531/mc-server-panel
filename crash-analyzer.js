// 崩溃报告静态分析：只按报告里**真有的字**下结论，不猜作者意图、不虚构模组。
// 输出给面板「安全 → 崩溃报告」页；调用方负责读文件/限制大小。
//
// 设计边界：
//   - 不联网、不执行任何东西、不读 jar；
//   - 找不到证据时宁可说"没识别出明确原因"，也不把最后一行堆栈当罪魁；
//   - 模组名/文件名只从报告或 opts.mods 来，不从文件名硬猜。
'use strict';

const MAX_EVIDENCE = 300;
const clean = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, MAX_EVIDENCE);

function addMod(map, id, role, weight) {
  id = String(id || '').trim();
  if (!id || id === 'minecraft' || id === 'neoforge' || id === 'forge' || id === 'fabricloader') return;
  const key = id.toLowerCase();
  const cur = map.get(key) || { modId: id, hits: 0, roles: [] };
  cur.hits += weight || 1;
  if (role && !cur.roles.includes(role)) cur.roles.push(role);
  map.set(key, cur);
}

function mineModsFromStack(text) {
  const out = new Set();
  // NeoForge/Forge 的 TRANSFORMER/模组id@版本/... 行；fabric 的 [modid] 行不总是可靠，先只认这一种。
  for (const m of String(text).matchAll(/TRANSFORMER\/([\w.-]+)@/g)) out.add(m[1]);
  return [...out];
}

function analyzeCrash(text, opts) {
  opts = opts || {};
  const t = String(text || '');
  const findings = [], actions = [], mods = new Map();
  const installed = Array.isArray(opts.mods) ? opts.mods : [];
  const modFileToId = new Map();
  for (const m of installed) {
    if (!m) continue;
    if (m.file) modFileToId.set(String(m.file).toLowerCase(), m.id || '');
    if (m.id) addMod(mods, m.id, 'installed', 1);
  }

  const description = clean((t.match(/^Description:\s*(.+)$/m) || [, ''])[1]);
  const time = clean((t.match(/^Time:\s*(.+)$/m) || [, ''])[1]);
  let loadedMod = '';

  // ---- 1. 模组加载失败块（NeoForge/Forge FML 的实际结构） ----
  const issueIds = [...t.matchAll(/--\s*Mod loading issue for:\s*([\w.-]+)\s*--/gi)].map(m => m[1]);
  // 这些行在 FML 报告里常带一个前导 tab（实测 `\tMod file:` / `\tFailure message:`），
  // 只写 `^` 会整段取不到，最后 detail 只剩 Description，看起来像"没分析出原因"。
  const modFiles = [...t.matchAll(/^\s*Mod file:\s*(.+)$/gm)].map(m => clean(m[1]));
  const failMsg = clean((t.match(/^\s*Failure message:\s*(.+)$/m) || [, ''])[1]);
  const excMsg = clean((t.match(/^\s*Exception message:\s*(.+)$/m) || [, ''])[1]);
  for (const id of issueIds) { addMod(mods, id, 'failed-load', 5); loadedMod = loadedMod || id; }
  for (const f of modFiles) {
    const base = f.replace(/\\/g, '/').split('/').pop();
    const id = modFileToId.get(base.toLowerCase()) || '';
    if (id) addMod(mods, id, 'failed-load', 4);
  }
  if (issueIds.length || modFiles.length || /Mod loading has failed|Mod loading failures have occurred/i.test(t)) {
    const ids = issueIds.length ? issueIds : modFiles.map(f => f.split(/[\\/]/).pop());
    findings.push({
      level: 'error', code: 'mod-loading',
      title: ids.length ? '模组加载失败：' + ids.join('、') : '模组加载失败',
      detail: [failMsg, excMsg].filter(Boolean).join(' ｜ ') || description || '服务端在模组加载阶段退出。',
      modId: loadedMod || undefined, modFile: modFiles[0] || undefined,
      evidence: clean((t.match(/A detailed walkthrough[\s\S]{0,800}/) || [, ''])[1])
    });
  }

  // ---- 2. Mixin 注入失败：分清"谁加载"和"谁的 mixin 把谁弄坏" ----
  const mixinHit = /MixinTransformerError|InjectionError|mixin\.injection|Mixin apply failed|Injection failure/i.test(t);
  if (mixinHit) {
    const fromMods = [...t.matchAll(/\bfrom mod\s+([\w.-]+)/gi)].map(m => m[1]);
    const injector = fromMods[0] || '';
    const target = loadedMod || issueIds[0] || '';
    for (const id of fromMods) addMod(mods, id, 'mixin-source', 5);
    findings.push({
      level: 'error', code: 'mixin',
      title: injector && target
        ? 'Mixin 注入失败：' + injector + ' 的 mixin 在 ' + target + ' 上没找到注入点'
        : 'Mixin 注入/转换失败',
      detail: [excMsg, failMsg, injector ? '注入来源：' + injector : '', target ? '被加载的模组：' + target : ''].filter(Boolean).join(' ｜ ')
        || 'SpongeMixin/Mixin 在转换类时失败；常见于模组版本与服务端/加载器不匹配。',
      modId: injector || target || undefined,
      evidence: clean((t.match(/(?:Exception message|Caused by)[^\n]*/i) || [, ''])[0])
    });
    if (injector && target && injector.toLowerCase() !== target.toLowerCase()) {
      actions.push('先停用/升级 ' + injector + '，或把它与 ' + target + ' 的版本组合换回作者验证过的组合；两个 jar 不要同时只改一个版本盲试。');
    } else if (injector || target) {
      actions.push('先停用/升级 ' + (injector || target) + '；如果它是前置，连同依赖它的模组一起查版本。');
    }
  }

  // ---- 2.5 版本不匹配类异常（NoSuchField/NoSuchMethod/NoClassDef 是模组与加载器版本错位的最常见签名） ----
  if (/NoSuchFieldError|NoSuchMethodError|NoClassDefFoundError|ClassNotFoundException/i.test(t)) {
    const line = clean((t.match(/[^\n]*(?:NoSuchFieldError|NoSuchMethodError|NoClassDefFoundError|ClassNotFoundException)[^\n]*/i) || [, ''])[0]);
    findings.push({ level: 'error', code: 'version-mismatch', title: '模组与加载器/服务端版本不匹配',
      detail: line || '报告里出现 NoSuchField / NoSuchMethod / NoClassDef 一类异常，通常是模组编译时依赖的加载器版本和现在跑的不一样。',
      evidence: line });
    actions.push('把报错模组升级/降级到与 NeoForge/Forge 版本匹配的构建（优先作者为当前 MC 版本发布的版本）；一次只换一个模组再启动验证。');
  }

  // ---- 3. 依赖/重复 ----
  if (/Missing or unsupported mandatory dependencies|Missing dependencies|missing dependency|requires .* which is missing/i.test(t)) {
    const block = clean((t.match(/(?:Missing or unsupported mandatory dependencies|Missing dependencies)[\s\S]{0,500}/i) || [, ''])[0]);
    findings.push({ level: 'error', code: 'missing-dependency', title: '缺少必需前置（服务端拒绝加载）', detail: block || '报告说缺少 mandatory dependency。' });
    actions.push('按报告里点名的 modId 安装对应前置（模组页 → 外部模组搜索；Modrinth 会一起取回 required 依赖），再启动。');
  }
  if (/Duplicate mods|duplicate mod|Found duplicate/i.test(t)) {
    findings.push({ level: 'error', code: 'duplicate-mod', title: '同一个 modId 装了多份', detail: clean((t.match(/Duplicate[^\n]{0,300}/i) || [, ''])[0]) });
    actions.push('去「模组」页按内部 id 找同 id 的 jar，只留一份（停用/删除会先备份），再启动。');
  }

  // ---- 4. Java / 内存 / 端口 / 世界 / watchdog ----
  if (/UnsupportedClassVersionError|class file version|requires Java \d+/i.test(t)) {
    findings.push({ level: 'error', code: 'java-version', title: 'Java 版本不对', detail: clean((t.match(/[^\n]*(?:UnsupportedClassVersionError|class file version|requires Java)[^\n]*/i) || [, ''])[0]) });
    actions.push('换到服务端要求的 Java 大版本（面板「进程/穿透」页有 java 兼容性检查；改 MC_PANEL_JAVA 或启动脚本）。');
  }
  if (/OutOfMemoryError|Java heap space|GC overhead limit exceeded|Direct buffer memory/i.test(t)) {
    findings.push({ level: 'error', code: 'oom', title: '内存耗尽（Java heap）', detail: clean((t.match(/[^\n]*(?:OutOfMemoryError|Java heap space|Direct buffer memory)[^\n]*/i) || [, ''])[0]) });
    actions.push('先把 -Xmx 调大（启动脚本 / 面板 javaXmx），再看是不是某个模组在泄漏；不要用 -Xmx 无限加来掩盖循环。');
  }
  if (/Address already in use|BindException/i.test(t)) {
    findings.push({ level: 'error', code: 'port-in-use', title: '端口被占用', detail: clean((t.match(/[^\n]*(?:Address already in use|BindException)[^\n]*/i) || [, ''])[0]) });
    actions.push('先停掉占着 server-port / rcon.port 的进程（面板「进程/穿透」页能看到监听）；确认没有两个服抢同一个端口。');
  }
  // 只认真正的世界/区块证据；`Failed to load` / `corrupt` 这种泛词会把"模组自己加载失败"误报成世界坏了
  // （实测 imfast/sophisticatedcore 的 Failure message 就含 has failed to load correctly）。
  if (/Exception generating new chunk|Region file (?:is|are)|level\.dat (?:is|are|was)|Chunk files? (?:is|are) (?:corrupt|missing)|corrupted (?:world|chunk)|Failed to load chunk/i.test(t)) {
    findings.push({ level: 'error', code: 'world', title: '世界/区块读取异常', detail: clean((t.match(/[^\n]*(?:Exception generating new chunk|Failed to load|corrupt|level\.dat|Region file)[^\n]*/i) || [, ''])[0]) });
    actions.push('先备份世界，再从备份里恢复受影响的世界；不要在没有备份时删 region 文件。');
  }
  if (/Watchdog|server thread.*(?:stuck|hang)|Timed out waiting/i.test(t)) {
    findings.push({ level: 'warn', code: 'watchdog', title: '服务端线程卡死/看门狗', detail: clean((t.match(/[^\n]*(?:Watchdog|Timed out waiting)[^\n]*/i) || [, ''])[0]) });
    actions.push('看崩溃前的「Can\'t keep up」与最近安装的模组；用「实时日志」翻 watchdog 那段，别只删报告。');
  }

  // ---- 5. 兜底：至少把顶层异常写出来，但不硬指模组 ----
  const hasCrashHeader = /----\s*Minecraft Crash Report\s*----/i.test(t);
  if (!findings.length) {
    const top = clean((t.match(/^(?:java|net|org|com|io)\.[\w.$]+(?:Exception|Error):\s*.+$/m) || [, ''])[0]);
    findings.push({ level: hasCrashHeader || top ? 'warn' : 'info', code: hasCrashHeader || top ? 'generic' : 'not-a-crash-report',
      title: top ? '报告里有异常，但没有匹配到已知模式' : (hasCrashHeader ? '没识别出明确原因' : '这不像是崩溃报告'),
      detail: top || (hasCrashHeader ? '报告里没有已知的异常模式，把它原样发给模组/服务端作者更快。' : '文件里既没有崩溃报告头，也没有可识别的异常。') });
  }
  // mixin/版本错位比"某个模组加载失败"更接近根因，排前面；同分时保持发现顺序。
  const ORDER = { mixin: 0, 'version-mismatch': 1, 'mod-loading': 2, 'missing-dependency': 3, 'duplicate-mod': 4, oom: 5, 'port-in-use': 6, 'java-version': 7, world: 8, watchdog: 9 };
  findings.sort((a, b) => (ORDER[a.code] == null ? 20 : ORDER[a.code]) - (ORDER[b.code] == null ? 20 : ORDER[b.code]));
  const cut = findings.slice(0, 20); findings.length = 0; findings.push(...cut);

  // ---- 6. 可疑模组排序 ----
  for (const id of mineModsFromStack(t)) addMod(mods, id, 'stack', 1);
  const suspects = [...mods.values()].filter(x => x.roles.some(r => r !== 'installed'))
    .sort((a, b) => b.hits - a.hits).slice(0, 8);

  const severity = findings.some(f => f.level === 'error') ? 'high' : (findings.some(f => f.level === 'warn') ? 'medium' : 'low');
  if (!actions.length) {
    actions.push('先做一份完整备份，再按「可疑模组」从低风险的一个开始停用/升级；改完启动一次看是否复现。');
    actions.push('把这份报告原文（不是截图）发给对应模组的 Issue 页，附上服务端/加载器版本。');
  }
  const summary = findings[0] ? findings[0].title : (description || '没有识别出明确原因');
  return { ok: true, file: opts.file || '', at: opts.at || 0, time, description, summary, severity, findings, suspects, actions };
}

module.exports = { analyzeCrash };
