'use strict';

/*
 * modmarket.js — metadata-only Modrinth / CurseForge client for the zero-dependency
 * Minecraft server panel.
 *
 * Runtime: Node.js built-ins only (https, zlib). Tested on Node 24 / Windows.
 *
 * Design rules:
 *   - No file downloads and no filesystem access. The panel receives metadata plus a
 *     resolved download URL and hashes, then downloads/verifies on its own.
 *   - IPv6 is broken on the target machine, so every outbound request sets `family: 4`.
 *   - Requests have a hard 15 s budget (including redirects), a 2 MB response cap and
 *     follow at most three https-only redirects.
 *   - Public functions never throw: failures resolve to { ok:false, error, status, ... }.
 *
 * Public API:
 *   search({ source, query, kind, runtime, apiKey, limit })
 *   resolve({ source, projectId, kind, runtime, apiKey })
 *   status({ source, apiKey })
 *   facetsFor(runtime, kind)
 */

const https = require('https');
const tls = require('tls');
const zlib = require('zlib');

// Node 24 / OpenSSL 3.5 ships the hybrid X25519MLKEM768 group. Probe it once;
// Node 18/20 simply falls back to the classical group instead of breaking market search.
const PQ_TLS_GROUP = (() => {
  try { tls.createSecureContext({ ecdhCurve: 'X25519MLKEM768' }); return 'X25519MLKEM768'; } catch (e) { return ''; }
})();

const MODULE_VERSION = '1.0.0';
const USER_AGENT = 'MC-Server-Panel-Market/' + MODULE_VERSION + ' (Node.js; metadata only)';
const MODRINTH_API = 'https://api.modrinth.com/v2';
const CURSEFORGE_API = 'https://api.curseforge.com/v1';
const CURSEFORGE_GAME_ID = 432; // Minecraft

const REQUEST_TIMEOUT_MS = 15000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

// ---------------------------------------------------------------------------
// Runtime / kind mapping
// ---------------------------------------------------------------------------

const RUNTIME_KINDS = new Set([
  'neoforge', 'forge', 'fabric', 'quilt', 'sponge',
  'paper', 'spigot', 'bukkit', 'purpur', 'folia',
  'vanilla', 'mixed',
]);

const SERVER_RUNTIME_KINDS = new Set(['paper', 'spigot', 'bukkit', 'purpur', 'folia', 'sponge']);

const PROJECT_KINDS = new Set(['mod', 'plugin', 'datapack', 'modpack', 'shader', 'resourcepack']);

// A modded loader can serve a project for that loader. Quilt accepts Fabric mods too.
const MODRINTH_MOD_LOADERS = {
  neoforge: ['neoforge'],
  forge: ['forge'],
  fabric: ['fabric'],
  quilt: ['quilt', 'fabric'],
  sponge: ['sponge'],
};

// Server runtimes and the Modrinth loader categories whose projects they can run.
// Order matters only for the first (most specific) label in notes.
const MODRINTH_PLUGIN_LOADERS = {
  paper: ['paper', 'spigot', 'bukkit'],
  purpur: ['purpur', 'paper', 'spigot', 'bukkit'],
  spigot: ['spigot', 'bukkit'],
  bukkit: ['bukkit'],
  folia: ['folia'],
  sponge: ['sponge'],
};

const CURSEFORGE_CLASS_IDS = {
  mod: 6,
  plugin: 5,
  datapack: 6945,
  modpack: 4471,
  shader: 6552,
  resourcepack: 12,
};

// CurseForge ModLoaderType enum.
const CURSEFORGE_LOADER_TYPES = {
  forge: 1,
  fabric: 4,
  quilt: 5,
  neoforge: 6,
};

const CURSEFORGE_LOADER_LABELS = {
  forge: 'Forge',
  neoforge: 'NeoForge',
  fabric: 'Fabric',
  quilt: 'Quilt',
};

const CURSEFORGE_RELATION_TYPES = {
  1: 'embedded',
  2: 'optional',
  3: 'required',
  4: 'tool',
  5: 'incompatible',
  6: 'include',
};

const MODRINTH_PROJECT_PATHS = {
  mod: 'mod',
  plugin: 'plugin',
  datapack: 'datapack',
  modpack: 'modpack',
  shader: 'shader',
  resourcepack: 'resourcepack',
};

// The panel's own detectServerKind() also reports Paper forks and hybrid servers.
// Map the ones that behave like a listed runtime; leave proxies/unknown un-mapped.
const RUNTIME_ALIASES = {
  'neo-forge': 'neoforge',
  'neo_forge': 'neoforge',
  pufferfish: 'paper',
  leaf: 'paper',
  leaves: 'paper',
  mohist: 'forge',
  arclight: 'forge',
  magma: 'forge',
  plazma: 'forge',
  catserver: 'forge',
  banner: 'forge',
  crucible: 'forge',
};

function normalizeRuntime(runtime) {
  const r = runtime && typeof runtime === 'object' ? runtime : {};
  let kind = String(r.kind || '').trim().toLowerCase();
  kind = RUNTIME_ALIASES[kind] || kind;
  if (!RUNTIME_KINDS.has(kind)) kind = '';
  return {
    kind,
    mc: String(r.mc || '').trim(),
    loader: String(r.loader || '').trim(),
  };
}

function normalizeKind(kind, runtimeKind) {
  let k = String(kind || '').trim().toLowerCase();
  if (k === 'mods') k = 'mod';
  if (k === 'plugins') k = 'plugin';
  if (k === 'datapacks') k = 'datapack';
  if (k === 'modpacks') k = 'modpack';
  if (k === 'shaders') k = 'shader';
  if (k === 'resourcepacks' || k === 'texturepacks' || k === 'texturepack') k = 'resourcepack';
  if (PROJECT_KINDS.has(k)) return k;
  return SERVER_RUNTIME_KINDS.has(runtimeKind) ? 'plugin' : 'mod';
}

function normalizeSource(source) {
  const s = String(source || '').trim().toLowerCase();
  if (s === 'modrinth' || s === 'mr') return 'modrinth';
  if (s === 'curseforge' || s === 'curse' || s === 'cf') return 'curseforge';
  return '';
}

function normalizeApiKey(apiKey) {
  const key = String(apiKey == null ? '' : apiKey).trim();
  return key || '';
}

function isSafeVersion(version) {
  return /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(String(version || ''));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function cleanQuery(query) {
  return String(query == null ? '' : query)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 200);
}

function describeRuntime(runtime, kind) {
  const parts = [];
  if (runtime.mc) parts.push('Minecraft ' + runtime.mc);
  if (runtime.kind) parts.push(runtime.kind);
  if (!runtime.kind && kind) parts.push(kind);
  return parts.length ? parts.join(' / ') : 'any runtime';
}

/**
 * Build the Modrinth facet array for a runtime/project kind.
 * Each inner array is an AND group; several values inside one inner array are OR.
 * Example: [["project_type:mod"],["versions:26.3"],["categories:neoforge"]]
 */
function facetsFor(runtime, kind) {
  const rt = normalizeRuntime(runtime);
  const k = normalizeKind(kind, rt.kind);
  const facets = [['project_type:' + k]];
  if (isSafeVersion(rt.mc)) facets.push(['versions:' + rt.mc]);

  let loaderGroup = null;
  if (k === 'mod') loaderGroup = MODRINTH_MOD_LOADERS[rt.kind] || null;
  else if (k === 'plugin') loaderGroup = MODRINTH_PLUGIN_LOADERS[rt.kind] || null;
  if (loaderGroup && loaderGroup.length) {
    facets.push(loaderGroup.map((loader) => 'categories:' + loader));
  }
  return facets;
}

function modrinthResolveLoaders(runtime, kind) {
  const k = normalizeKind(kind, runtime.kind);
  if (k === 'mod') return (MODRINTH_MOD_LOADERS[runtime.kind] || []).slice();
  // Version `loaders` are OR-ed by Modrinth, so a Paper server accepts projects whose
  // newest version is tagged paper, spigot or bukkit. Folia stays strict because its
  // scheduler API is not compatible with regular Paper plugins.
  if (k === 'plugin') return (MODRINTH_PLUGIN_LOADERS[runtime.kind] || []).slice();
  return [];
}

function curseforgeLoaderType(runtime, kind) {
  if (normalizeKind(kind, runtime.kind) !== 'mod') return null;
  return CURSEFORGE_LOADER_TYPES[runtime.kind] || null;
}

function curseforgeLoaderLabel(runtimeKind) {
  return CURSEFORGE_LOADER_LABELS[runtimeKind] || null;
}

function curseforgeClassId(kind) {
  return CURSEFORGE_CLASS_IDS[kind] || CURSEFORGE_CLASS_IDS.mod;
}

function modrinthPageUrl(projectType, slugOrId) {
  const path = MODRINTH_PROJECT_PATHS[projectType] || 'project';
  return 'https://modrinth.com/' + path + '/' + encodeURIComponent(String(slugOrId || ''));
}

function curseforgePageUrl(kind, slug) {
  const paths = {
    mod: 'mc-mods',
    plugin: 'bukkit-plugins',
    datapack: 'data-packs',
    modpack: 'modpacks',
    shader: 'shaders',
    resourcepack: 'texture-packs',
  };
  return 'https://www.curseforge.com/minecraft/' + (paths[kind] || 'mc-mods') + '/' + encodeURIComponent(String(slug || ''));
}

// ---------------------------------------------------------------------------
// HTTP (https only, IPv4 forced)
// ---------------------------------------------------------------------------

function decodeBody(body, encodingHeader) {
  return new Promise((resolve, reject) => {
    const encoding = String(encodingHeader || '').trim().toLowerCase();
    if (!encoding || encoding === 'identity') return resolve(body);

    const options = { maxOutputLength: MAX_RESPONSE_BYTES + 1 };
    const done = (err, out) => {
      if (err) return reject(new Error('Could not decompress ' + encoding + ' response: ' + err.message));
      if (out.length > MAX_RESPONSE_BYTES) return reject(new Error('Decompressed response exceeds 2 MB limit'));
      resolve(out);
    };
    if (encoding === 'gzip' || encoding === 'x-gzip') zlib.gunzip(body, options, done);
    else if (encoding === 'deflate') zlib.inflate(body, options, done);
    else if (encoding === 'br') zlib.brotliDecompress(body, options, done);
    else reject(new Error('Unsupported Content-Encoding: ' + encoding));
  });
}

function requestOnce(rawUrl, extraHeaders, deadline, httpMethod, requestBody) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(String(rawUrl));
    } catch (e) {
      return resolve({ ok: false, error: 'Invalid URL: ' + String(rawUrl) });
    }
    if (url.protocol !== 'https:') {
      return resolve({ ok: false, error: 'Only https:// requests are allowed (got ' + url.protocol + ')' });
    }
    if (url.username || url.password) {
      return resolve({ ok: false, error: 'URLs with embedded credentials are not allowed' });
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return resolve({ ok: false, error: 'Request timed out after ' + REQUEST_TIMEOUT_MS + ' ms', code: 'timeout' });
    }
    const method = String(httpMethod || 'GET').toUpperCase();
    const payload = requestBody == null ? null : Buffer.from(String(requestBody), 'utf8');

    let req = null;
    let settled = false;
    let timer = null;
    const chunks = [];
    let total = 0;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const fail = (message, code) => {
      if (settled) return;
      finish({ ok: false, error: message, code: code || 'network' });
      try {
        if (req) req.destroy();
      } catch (_) {
        // ignore
      }
    };

    const headers = Object.assign({
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      'Accept-Encoding': 'identity',
    }, extraHeaders || {});
    if (payload) {
      headers['Content-Length'] = String(payload.length);
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
    }
    const options = {
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method,
      // The panel host has broken IPv6 connectivity; every request must force IPv4.
      family: 4,
      ecdhCurve: PQ_TLS_GROUP || undefined,
      headers,
    };

    try {
      req = https.request(options, (res) => {
        const status = Number(res.statusCode) || 0;
        const location = res.headers.location;

        if (REDIRECT_STATUS.has(status)) {
          res.resume();
          if (!location) return fail('HTTP ' + status + ' redirect without a Location header', 'bad_redirect');
          let next;
          try {
            next = new URL(location, url).toString();
          } catch (e) {
            return fail('Invalid redirect Location', 'bad_redirect');
          }
          if (!/^https:\/\//i.test(next)) {
            return fail('Refusing redirect to a non-https URL', 'bad_redirect');
          }
          return finish({ ok: true, status, redirect: next });
        }

        const declaredLength = Number(res.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
          res.resume();
          return fail('Response exceeds 2 MB limit (Content-Length ' + declaredLength + ')', 'too_large');
        }

        res.on('data', (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            return fail('Response exceeds 2 MB limit', 'too_large');
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => fail('Response error: ' + (err.message || err), 'network'));
        res.on('aborted', () => fail('Response aborted', 'network'));

        res.on('end', async () => {
          if (settled) return;
          try {
            const body = await decodeBody(Buffer.concat(chunks), res.headers['content-encoding']);
            finish({ ok: true, status, headers: res.headers, body, url: url.toString() });
          } catch (err) {
            fail(err.message || 'Could not decode response', 'bad_encoding');
          }
        });
      });
    } catch (err) {
      return fail('Could not start HTTPS request: ' + (err.message || err), 'network');
    }

    req.on('error', (err) => fail('Network error: ' + (err.message || err), 'network'));
    // socket.setTimeout does not fire while a DNS/connect attempt is stuck, so use a
    // wall-clock timer instead. It covers the whole redirect budget via `deadline`.
    timer = setTimeout(() => {
      fail('Request timed out after ' + REQUEST_TIMEOUT_MS + ' ms', 'timeout');
    }, remaining);
    if (payload) req.write(payload);
    req.end();
  });
}

function describeHttpBody(body) {
  if (!body || !body.length) return '';
  let text = body.toString('utf8').replace(/\s+/g, ' ').trim();
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.description === 'string') text = parsed.description;
      else if (typeof parsed.error === 'string') text = parsed.error;
      else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.errorMessage === 'string') {
        text = parsed.error.errorMessage;
      }
    }
  } catch (_) {
    // plain text error body (CurseForge returns one for 403)
  }
  return text.length > 300 ? text.slice(0, 300) + '...' : text;
}

async function requestJson(rawUrl, extraHeaders, requestOptions) {
  const started = Date.now();
  const deadline = started + REQUEST_TIMEOUT_MS;
  let current = String(rawUrl);
  let headers = extraHeaders || {};
  let method = String((requestOptions && requestOptions.method) || 'GET').toUpperCase();
  let body = requestOptions && requestOptions.body != null ? requestOptions.body : null;
  let redirects = 0;

  for (;;) {
    const res = await requestOnce(current, headers, deadline, method, body);
    if (!res.ok) return res;

    if (res.redirect) {
      if (redirects >= MAX_REDIRECTS) {
        return { ok: false, status: res.status, error: 'Too many redirects (max ' + MAX_REDIRECTS + ')' };
      }
      redirects += 1;
      // 303（以及浏览器习惯的 301/302）把 POST 降级为 GET；307/308 必须原样重发。
      if (method === 'POST' && res.status !== 307 && res.status !== 308) {
        method = 'GET';
        body = null;
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !/^content-(length|type)$/i.test(name)));
      }
      // Do not leak a CurseForge key if an API host redirects to a different origin.
      try {
        if (new URL(current).host !== new URL(res.redirect).host) {
          headers = Object.fromEntries(
            Object.entries(headers).filter(([name]) => !/^(x-api-key|authorization|cookie)$/i.test(name))
          );
        }
      } catch (_) {
        // requestOnce already validated the redirect URL; keep the current headers.
      }
      current = res.redirect;
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      const detail = describeHttpBody(res.body);
      return {
        ok: false,
        status: res.status,
        error: 'HTTP ' + res.status + (detail ? ': ' + detail : ''),
      };
    }

    let json;
    try {
      json = JSON.parse(res.body.toString('utf8'));
    } catch (e) {
      return {
        ok: false,
        status: res.status,
        error: 'Invalid JSON in HTTP ' + res.status + ' response (' + res.body.length + ' bytes)',
      };
    }
    return {
      ok: true,
      status: res.status,
      json,
      url: current,
      redirects,
      bodyBytes: res.body.length,
      ms: Date.now() - started,
    };
  }
}

// ---------------------------------------------------------------------------
// Normalisation helpers
// ---------------------------------------------------------------------------

function normalizeModrinthHit(hit, fallbackKind) {
  if (!hit || !hit.project_id) return null;
  const type = hit.project_type || fallbackKind;
  return {
    source: 'modrinth',
    projectId: String(hit.project_id),
    slug: hit.slug || '',
    title: hit.title || hit.slug || String(hit.project_id),
    description: hit.description || '',
    icon: hit.icon_url || null,
    url: modrinthPageUrl(type, hit.slug || hit.project_id),
    downloads: Number(hit.downloads) || 0,
    categories: Array.isArray(hit.categories) ? hit.categories.slice() : [],
    clientSide: hit.client_side || null,
    serverSide: hit.server_side || null,
    projectType: type,
  };
}

function normalizeCurseForgeMod(mod, kind) {
  if (!mod || mod.id == null) return null;
  const slug = mod.slug || String(mod.id);
  const links = mod.links && typeof mod.links === 'object' ? mod.links : {};
  const logo = mod.logo && typeof mod.logo === 'object' ? mod.logo : {};
  return {
    source: 'curseforge',
    projectId: String(mod.id),
    slug,
    title: mod.name || slug,
    description: mod.summary || '',
    icon: logo.thumbnailUrl || logo.url || null,
    url: links.websiteUrl || curseforgePageUrl(kind, slug),
    downloads: Number(mod.downloadCount) || 0,
    categories: Array.isArray(mod.categories)
      ? mod.categories.map((c) => (c && c.name ? c.name : null)).filter(Boolean)
      : [],
    clientSide: null,
    serverSide: null,
    projectType: kind,
    allowModDistribution: typeof mod.allowModDistribution === 'boolean' ? mod.allowModDistribution : null,
  };
}

function modrinthDependencies(list) {
  return (Array.isArray(list) ? list : [])
    .filter((dep) => dep && (dep.project_id || dep.version_id))
    .map((dep) => ({
      id: dep.project_id || dep.version_id || null,
      projectId: dep.project_id || null,
      versionId: dep.version_id || null,
      type: dep.dependency_type || 'unknown',
    }));
}

function curseforgeDependencies(list) {
  return (Array.isArray(list) ? list : [])
    .filter((dep) => dep && dep.modId)
    .map((dep) => ({
      id: Number(dep.modId) || null,
      projectId: Number(dep.modId) || null,
      type: CURSEFORGE_RELATION_TYPES[dep.relationType] || 'unknown',
      relationType: dep.relationType,
    }));
}

function curseforgeHashes(file) {
  const out = { sha1: null, sha512: null };
  const hashes = file && file.hashes;
  if (Array.isArray(hashes)) {
    for (const hash of hashes) {
      if (!hash || typeof hash.value !== 'string') continue;
      const algo = String(hash.algo).toLowerCase();
      if (algo === '1' || algo === 'sha1') out.sha1 = hash.value;
      // CurseForge's FileHashAlgo 2 is MD5, not SHA-512. Do not mislabel it.
      else if (algo === 'sha512' || algo === '4') out.sha512 = hash.value;
    }
  } else if (hashes && typeof hashes === 'object') {
    if (typeof hashes.sha1 === 'string') out.sha1 = hashes.sha1;
    if (typeof hashes.sha512 === 'string') out.sha512 = hashes.sha512;
  }
  return out;
}

function modrinthFileOf(version) {
  const files = version && Array.isArray(version.files) ? version.files : [];
  return files.find((f) => f && f.url && f.primary) || files.find((f) => f && f.url) || null;
}

function versionMatchesRuntime(version, runtime, loaders) {
  if (!version) return false;
  if (!modrinthFileOf(version)) return false;
  if (runtime.mc) {
    const gameVersions = Array.isArray(version.game_versions) ? version.game_versions : [];
    if (!gameVersions.includes(runtime.mc)) return false;
  }
  if (loaders.length) {
    const versionLoaders = Array.isArray(version.loaders) ? version.loaders : [];
    if (!versionLoaders.some((loader) => loaders.includes(loader))) return false;
  }
  return true;
}

function curseforgeFileMatchesRuntime(file, runtime, kind) {
  if (!file) return false;
  const gameVersions = Array.isArray(file.gameVersions) ? file.gameVersions.map((v) => String(v)) : [];
  // When the runtime game version is known, a file with missing/empty gameVersions is not
  // evidence of compatibility: fail closed, same as Modrinth's versionMatchesRuntime.
  if (runtime.mc && !gameVersions.includes(runtime.mc)) return false;

  const label = curseforgeLoaderLabel(runtime.kind);
  if (normalizeKind(kind, runtime.kind) === 'mod' && label) {
    const hasLoader = gameVersions.some((v) => v.toLowerCase() === label.toLowerCase());
    if (!hasLoader) return false;
  }
  return true;
}

function dateValue(value) {
  const ts = Date.parse(String(value || ''));
  return Number.isFinite(ts) ? ts : 0;
}

// ---------------------------------------------------------------------------
// search()
// ---------------------------------------------------------------------------

async function searchModrinth(args) {
  const facets = facetsFor(args.runtime, args.kind);
  const params = new URLSearchParams();
  params.set('query', args.query);
  params.set('limit', String(args.limit));
  params.set('facets', JSON.stringify(facets));

  const res = await requestJson(MODRINTH_API + '/search?' + params.toString());
  if (!res.ok) {
    return {
      ok: false,
      source: 'modrinth',
      configured: true,
      items: [],
      status: Number(res.status) || 0,
      error: res.error || 'Modrinth search failed',
    };
  }

  const body = res.json && typeof res.json === 'object' ? res.json : {};
  const items = (Array.isArray(body.hits) ? body.hits : [])
    .map((hit) => normalizeModrinthHit(hit, args.kind))
    .filter(Boolean);
  const total = Number.isFinite(Number(body.total_hits)) ? Number(body.total_hits) : items.length;

  const noteParts = [];
  noteParts.push('Filtered for ' + describeRuntime(args.runtime, args.kind) + ' using Modrinth facets.');
  if (total > items.length) noteParts.push('Showing ' + items.length + ' of ' + total + ' matches.');
  if (!items.length) {
    noteParts.push('No projects matched this exact filter; try a wider runtime or a different query.');
  }

  return {
    ok: true,
    source: 'modrinth',
    configured: true,
    items,
    total,
    limit: args.limit,
    facets,
    note: noteParts.join(' '),
    ms: res.ms,
    httpStatus: res.status,
  };
}

async function searchCurseForge(args) {
  const key = normalizeApiKey(args.apiKey);
  if (!key) {
    return {
      ok: false,
      source: 'curseforge',
      configured: false,
      items: [],
      status: 0,
      error: 'CurseForge API key is missing',
      note: 'Pass apiKey; it is sent as the x-api-key header. CurseForge rejects anonymous API calls with HTTP 403.',
    };
  }

  const classId = curseforgeClassId(args.kind);
  const loaderType = curseforgeLoaderType(args.runtime, args.kind);
  const params = new URLSearchParams();
  params.set('gameId', String(CURSEFORGE_GAME_ID));
  params.set('classId', String(classId));
  params.set('searchFilter', args.query);
  if (isSafeVersion(args.runtime.mc)) params.set('gameVersion', args.runtime.mc);
  if (loaderType) params.set('modLoaderType', String(loaderType));
  params.set('pageSize', String(args.limit));
  params.set('sortField', '2');
  params.set('sortOrder', 'desc');
  params.set('index', '0');

  const res = await requestJson(
    CURSEFORGE_API + '/mods/search?' + params.toString(),
    { 'x-api-key': key }
  );
  if (!res.ok) {
    const status = Number(res.status) || 0;
    let note = 'CurseForge API key was sent as x-api-key.';
    if (status === 403) note = 'CurseForge rejected the key (HTTP 403). The header must be exactly x-api-key.';
    else if (status === 400) note = 'CurseForge may not recognise gameVersion ' + args.runtime.mc + ' or modLoaderType.';
    return {
      ok: false,
      source: 'curseforge',
      configured: true,
      items: [],
      status,
      error: res.error || 'CurseForge search failed',
      note,
    };
  }

  const body = res.json && typeof res.json === 'object' ? res.json : {};
  const items = (Array.isArray(body.data) ? body.data : [])
    .map((mod) => normalizeCurseForgeMod(mod, args.kind))
    .filter(Boolean);
  const total = Number(body.pagination && body.pagination.totalCount);
  const noteParts = [];
  noteParts.push(
    'CurseForge classId ' + classId + ' (' + args.kind + ')' +
    (args.runtime.mc ? ', gameVersion ' + args.runtime.mc : '') +
    (loaderType ? ', modLoaderType ' + loaderType : '') + '.'
  );
  if (!items.length) {
    noteParts.push('No projects matched; CurseForge may not index this Minecraft version yet.');
  }
  return {
    ok: true,
    source: 'curseforge',
    configured: true,
    items,
    total: Number.isFinite(total) ? total : items.length,
    limit: args.limit,
    note: noteParts.join(' '),
    ms: res.ms,
    httpStatus: res.status,
  };
}

/**
 * Search projects.
 * @param {object} options
 * @param {'modrinth'|'curseforge'} options.source
 * @param {string} [options.query]
 * @param {'mod'|'plugin'|'datapack'|'modpack'|'shader'|'resourcepack'} [options.kind]
 * @param {{kind?:string, mc?:string, loader?:string}} [options.runtime]
 * @param {string} [options.apiKey] CurseForge only
 * @param {number} [options.limit] default 12, clamped to 1..50
 * @returns {Promise<object>} {ok:true, source, items, note, total, facets?} or
 *                            {ok:false, source, error, status, configured?}
 */
async function search(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = normalizeSource(opts.source);
  if (!source) {
    return {
      ok: false,
      source: String(opts.source || ''),
      items: [],
      status: 0,
      error: 'source must be "modrinth" or "curseforge"',
    };
  }

  const runtime = normalizeRuntime(opts.runtime);
  const kind = normalizeKind(opts.kind, runtime.kind);
  const limit = clampInt(opts.limit, 12, 1, 50);
  const query = cleanQuery(opts.query);

  try {
    if (source === 'modrinth') {
      return await searchModrinth({ query, kind, runtime, limit });
    }
    return await searchCurseForge({ query, kind, runtime, limit, apiKey: opts.apiKey });
  } catch (err) {
    return {
      ok: false,
      source,
      configured: source === 'modrinth' ? true : Boolean(normalizeApiKey(opts.apiKey)),
      items: [],
      status: Number(err && err.status) || 0,
      error: (err && err.message) || String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// resolve()
// ---------------------------------------------------------------------------

function resolveFailure(source, projectId, res, extra) {
  return Object.assign({
    ok: false,
    source,
    projectId: projectId == null ? null : String(projectId),
    status: Number(res && res.status) || 0,
    error: (res && res.error) || 'Request failed',
  }, extra || {});
}

async function resolveModrinth(args) {
  const projectId = String(args.projectId).trim();
  if (!projectId) {
    return { ok: false, source: 'modrinth', projectId: null, status: 0, error: 'projectId is required' };
  }

  const encodedId = encodeURIComponent(projectId);
  const projectRes = await requestJson(MODRINTH_API + '/project/' + encodedId);
  if (!projectRes.ok) return resolveFailure('modrinth', projectId, projectRes, { configured: true });

  const project = projectRes.json && typeof projectRes.json === 'object' ? projectRes.json : {};
  if (!project.id) {
    return { ok: false, source: 'modrinth', projectId, status: projectRes.status, error: 'Modrinth returned an unexpected project payload', configured: true };
  }

  const loaders = modrinthResolveLoaders(args.runtime, args.kind);
  const params = new URLSearchParams();
  if (isSafeVersion(args.runtime.mc)) params.set('game_versions', JSON.stringify([args.runtime.mc]));
  if (loaders.length) params.set('loaders', JSON.stringify(loaders));

  const versionsRes = await requestJson(
    MODRINTH_API + '/project/' + encodeURIComponent(project.id) + '/version' +
    (params.toString() ? '?' + params.toString() : '')
  );
  if (!versionsRes.ok) {
    return resolveFailure('modrinth', projectId, versionsRes, {
      configured: true,
      slug: project.slug || null,
      title: project.title || null,
    });
  }

  let versions = Array.isArray(versionsRes.json) ? versionsRes.json.slice() : [];
  versions = versions.filter((version) => versionMatchesRuntime(version, args.runtime, loaders));
  versions.sort((a, b) => dateValue(b.date_published) - dateValue(a.date_published));
  // 更新中心默认只升正式版：项目同时有 release 和 beta 时，不因为 beta 更新就把人推上去。
  // 普通搜索/安装不传这个开关，行为保持不变。
  if (args.preferStable === true) {
    const stable = versions.filter(v => (v.version_type || 'release') === 'release');
    if (stable.length) versions = stable;
  }

  if (!versions.length) {
    return {
      ok: false,
      source: 'modrinth',
      projectId: String(project.id),
      slug: project.slug || null,
      title: project.title || null,
      status: versionsRes.status,
      configured: true,
      error: 'No compatible version found for ' + describeRuntime(args.runtime, args.kind),
      note: 'The project exists but no version matches the requested Minecraft version and loader.',
    };
  }

  const version = versions[0];
  const file = modrinthFileOf(version);
  if (!file) {
    return {
      ok: false,
      source: 'modrinth',
      projectId: String(project.id),
      slug: project.slug || null,
      status: versionsRes.status,
      configured: true,
      error: 'The newest compatible version has no downloadable file',
    };
  }
  if (!/^https:\/\//i.test(String(file.url || ''))) {
    return {
      ok: false,
      source: 'modrinth',
      projectId: String(project.id),
      slug: project.slug || null,
      status: versionsRes.status,
      configured: true,
      error: 'Modrinth returned a non-https file URL',
    };
  }

  const hashes = file.hashes && typeof file.hashes === 'object' ? file.hashes : {};
  const projectType = project.project_type || args.kind;
  return {
    ok: true,
    source: 'modrinth',
    configured: true,
    projectId: String(project.id),
    slug: project.slug || projectId,
    title: project.title || project.slug || projectId,
    icon: project.icon_url || null,
    description: project.description || '',
    url: modrinthPageUrl(projectType, project.slug || project.id),
    file: {
      name: file.filename || (version.version_number || version.id) + '.jar',
      url: file.url,
      size: Number(file.size) || 0,
      sha1: typeof hashes.sha1 === 'string' ? hashes.sha1 : null,
      sha512: typeof hashes.sha512 === 'string' ? hashes.sha512 : null,
    },
    versionName: version.version_number || version.name || version.id,
    versionId: version.id,
    gameVersions: Array.isArray(version.game_versions) ? version.game_versions : [],
    loaders: Array.isArray(version.loaders) ? version.loaders : [],
    dependencies: modrinthDependencies(version.dependencies),
    downloadable: true,
    publishedAt: version.date_published || null,
  };
}

async function resolveCurseForge(args) {
  const key = normalizeApiKey(args.apiKey);
  if (!key) {
    return {
      ok: false,
      source: 'curseforge',
      projectId: args.projectId == null ? null : String(args.projectId),
      configured: false,
      status: 0,
      error: 'CurseForge API key is missing',
      note: 'Pass apiKey; it is sent as the x-api-key header. CurseForge rejects anonymous API calls with HTTP 403.',
    };
  }

  const projectId = String(args.projectId == null ? '' : args.projectId).trim();
  if (!/^\d+$/.test(projectId)) {
    return {
      ok: false,
      source: 'curseforge',
      projectId: projectId || null,
      configured: true,
      status: 0,
      error: 'CurseForge projectId must be the numeric mod id from search results',
    };
  }

  const projectRes = await requestJson(
    CURSEFORGE_API + '/mods/' + projectId,
    { 'x-api-key': key }
  );
  if (!projectRes.ok) return resolveFailure('curseforge', projectId, projectRes, { configured: true });

  const project = projectRes.json && projectRes.json.data && typeof projectRes.json.data === 'object'
    ? projectRes.json.data
    : null;
  if (!project || project.id == null) {
    return { ok: false, source: 'curseforge', projectId, configured: true, status: projectRes.status, error: 'CurseForge returned an unexpected project payload' };
  }

  const kind = normalizeKind(args.kind, args.runtime.kind);
  const loaderType = curseforgeLoaderType(args.runtime, kind);
  const PAGE_SIZE = 50, MAX_PAGES = 4;
  const baseParams = () => {
    const params = new URLSearchParams();
    if (isSafeVersion(args.runtime.mc)) params.set('gameVersion', args.runtime.mc);
    if (loaderType) params.set('modLoaderType', String(loaderType));
    params.set('pageSize', String(PAGE_SIZE));
    return params;
  };

  // One page is not enough: CurseForge does not filter by loader for plugin projects, and
  // a popular project can have dozens of newer files for other MC versions/loaders. Walk up
  // to MAX_PAGES newest pages until a compatible file shows up; stop as soon as one does.
  let pageIndex = 0, allFiles = [], files = [], filesStatus = 0, filesError = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = baseParams();
    params.set('index', String(pageIndex));
    const filesRes = await requestJson(
      CURSEFORGE_API + '/mods/' + projectId + '/files?' + params.toString(),
      { 'x-api-key': key }
    );
    if (!filesRes.ok) {
      filesError = filesRes;
      break;
    }
    filesStatus = filesRes.status;
    const responseBody = filesRes.json && typeof filesRes.json === 'object' ? filesRes.json : {};
    const pageFiles = Array.isArray(responseBody.data) ? responseBody.data : [];
    allFiles = allFiles.concat(pageFiles);
    files = allFiles
      .filter((file) => curseforgeFileMatchesRuntime(file, args.runtime, kind))
      .sort((a, b) => dateValue(b.fileDate) - dateValue(a.fileDate));
    if (files.length) break;
    const total = Number(responseBody.pagination && responseBody.pagination.totalCount);
    if (!pageFiles.length || !Number.isFinite(total) || pageIndex + pageFiles.length >= total) break;
    pageIndex += pageFiles.length;
  }
  if (!files.length && filesError) {
    return resolveFailure('curseforge', projectId, filesError, {
      configured: true,
      slug: project.slug || null,
      title: project.name || null,
    });
  }

  if (!files.length) {
    return {
      ok: false,
      source: 'curseforge',
      projectId,
      slug: project.slug || null,
      title: project.name || null,
      configured: true,
      status: filesStatus,
      error: 'No compatible file found for ' + describeRuntime(args.runtime, kind),
      note: allFiles.length
        ? 'CurseForge returned files, but none matched the requested gameVersion/loader.'
        : 'CurseForge returned no files for this filter.',
    };
  }

  const file = files[0];
  const downloadUrl = file.downloadUrl || null;
  const downloadable = Boolean(downloadUrl);
  const links = project.links && typeof project.links === 'object' ? project.links : {};
  const logo = project.logo && typeof project.logo === 'object' ? project.logo : {};
  const pageUrl = links.websiteUrl || curseforgePageUrl(kind, project.slug || project.id);
  const hashes = curseforgeHashes(file);
  const gameVersions = Array.isArray(file.gameVersions) ? file.gameVersions.slice() : [];
  const loaders = gameVersions
    .filter((v) => /^(forge|neoforge|fabric|quilt|liteloader|rift)$/i.test(String(v)))
    .map((v) => String(v).toLowerCase());

  const noteParts = [];
  if (!downloadable) {
    noteParts.push('The author has disabled third-party downloads for this file; download it manually from the page URL.');
  }
  if (!hashes.sha512) {
    noteParts.push('CurseForge did not return a SHA-512 hash for this file; verify with sha1 and size.');
  }

  return {
    ok: true,
    source: 'curseforge',
    configured: true,
    projectId: String(project.id),
    slug: project.slug || String(project.id),
    title: project.name || project.slug || String(project.id),
    icon: logo.thumbnailUrl || logo.url || null,
    description: project.summary || '',
    url: pageUrl,
    file: {
      name: file.fileName || file.displayName || 'file-' + file.id,
      url: downloadUrl,
      size: Number(file.fileLength) || 0,
      sha1: hashes.sha1,
      sha512: hashes.sha512,
    },
    versionName: file.displayName || file.fileName || String(file.id),
    versionId: String(file.id),
    gameVersions,
    loaders,
    dependencies: curseforgeDependencies(file.dependencies),
    downloadable,
    publishedAt: file.fileDate || null,
    note: noteParts.join(' ') || undefined,
  };
}

/**
 * Resolve the newest compatible file for one project.
 * @param {object} options
 * @param {'modrinth'|'curseforge'} options.source
 * @param {string|number} options.projectId
 * @param {'mod'|'plugin'|'datapack'|'modpack'|'shader'|'resourcepack'} [options.kind]
 * @param {{kind?:string, mc?:string, loader?:string}} [options.runtime]
 * @param {string} [options.apiKey] CurseForge only
 * @returns {Promise<object>} {ok:true, source, projectId, slug, title, ..., file:{name,url,size,sha1,sha512}, dependencies:[]}
 *                            or {ok:false, source, error, status, configured?}
 */
async function resolve(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = normalizeSource(opts.source);
  if (!source) {
    return {
      ok: false,
      source: String(opts.source || ''),
      projectId: opts.projectId == null ? null : String(opts.projectId),
      status: 0,
      error: 'source must be "modrinth" or "curseforge"',
    };
  }

  const runtime = normalizeRuntime(opts.runtime);
  const kind = normalizeKind(opts.kind, runtime.kind);
  try {
    if (source === 'modrinth') {
      return await resolveModrinth({ projectId: opts.projectId, runtime, kind, preferStable: opts.preferStable === true });
    }
    return await resolveCurseForge({
      projectId: opts.projectId,
      runtime,
      kind,
      apiKey: opts.apiKey,
    });
  } catch (err) {
    return {
      ok: false,
      source,
      projectId: opts.projectId == null ? null : String(opts.projectId),
      configured: source === 'modrinth' ? true : Boolean(normalizeApiKey(opts.apiKey)),
      status: Number(err && err.status) || 0,
      error: (err && err.message) || String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// status()
// ---------------------------------------------------------------------------

/**
 * Probe one source. CurseForge without a key returns configured:false without any
 * network request.
 * @param {object} [options]
 * @param {'modrinth'|'curseforge'} options.source
 * @param {string} [options.apiKey] CurseForge only
 */
async function status(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const source = normalizeSource(opts.source);
  if (!source) {
    return { ok: false, source: String(opts.source || ''), configured: false, status: 0, error: 'source must be "modrinth" or "curseforge"' };
  }

  if (source === 'curseforge') {
    const key = normalizeApiKey(opts.apiKey);
    if (!key) {
      return {
        ok: false,
        source,
        configured: false,
        status: 0,
        error: 'CurseForge API key is missing',
        note: 'CurseForge API access requires an x-api-key; the key is not probed when absent.',
      };
    }
    try {
      const params = new URLSearchParams({ gameId: String(CURSEFORGE_GAME_ID), classId: '6', pageSize: '1' });
      const res = await requestJson(CURSEFORGE_API + '/mods/search?' + params.toString(), { 'x-api-key': key });
      if (res.ok) {
        return {
          ok: true,
          source,
          configured: true,
          httpStatus: res.status,
          latencyMs: res.ms,
          note: 'CurseForge accepted the API key.',
        };
      }
      return {
        ok: false,
        source,
        configured: true,
        status: Number(res.status) || 0,
        error: Number(res.status) === 403 ? 'CurseForge rejected the API key (HTTP 403)' : (res.error || 'CurseForge probe failed'),
        note: 'The request used the x-api-key header.',
      };
    } catch (err) {
      return { ok: false, source, configured: true, status: 0, error: (err && err.message) || String(err) };
    }
  }

  try {
    const res = await requestJson(MODRINTH_API + '/search?query=&limit=1');
    if (res.ok) {
      return {
        ok: true,
        source: 'modrinth',
        configured: true,
        httpStatus: res.status,
        latencyMs: res.ms,
        note: 'Modrinth public API reachable; no key required.',
      };
    }
    return {
      ok: false,
      source: 'modrinth',
      configured: true,
      status: Number(res.status) || 0,
      error: res.error || 'Modrinth probe failed',
    };
  } catch (err) {
    return { ok: false, source: 'modrinth', configured: true, status: 0, error: (err && err.message) || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Update centre helpers (3.40)
// ---------------------------------------------------------------------------
// Modrinth 的 /version_files 支持一次用 SHA1 反查最多 100 个文件。返回结构是
// { "<sha1>": version }。它只认 Modrinth 上发布过的文件；自改过、CurseForge
// 独有或作者没上传的文件会自然缺失，这是"没查到"而不是"坏了"。
async function lookupHashes(hashes) {
  const all = [...new Set((Array.isArray(hashes) ? hashes : [])
    .map(x => String(x || '').toLowerCase()).filter(x => /^[0-9a-f]{40}$/.test(x)))];
  if (!all.length) return { ok: true, map: {}, checked: 0, errors: [] };
  const map = {}, errors = [];
  for (let i = 0; i < all.length; i += 80) {
    const chunk = all.slice(i, i + 80);
    const res = await requestJson(MODRINTH_API + '/version_files', {}, {
      method: 'POST',
      body: JSON.stringify({ hashes: chunk, algorithm: 'sha1' }),
    });
    if (!res.ok) {
      errors.push('SHA1 反查失败（' + chunk.length + ' 个）：' + (res.error || ('HTTP ' + res.status)));
      continue;
    }
    const obj = res.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json : {};
    for (const [h, v] of Object.entries(obj)) if (v && v.id) map[String(h).toLowerCase()] = v;
  }
  return { ok: errors.length === 0 || Object.keys(map).length > 0, map, checked: all.length, errors };
}

async function projectsByIds(ids) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(x => String(x || '')).filter(Boolean))];
  if (!list.length) return { ok: true, map: {}, errors: [] };
  const map = {}, errors = [];
  for (let i = 0; i < list.length; i += 40) {
    const chunk = list.slice(i, i + 40);
    const res = await requestJson(MODRINTH_API + '/projects?ids=' + encodeURIComponent(JSON.stringify(chunk)));
    if (!res.ok) {
      errors.push('项目信息失败（' + chunk.length + ' 个）：' + (res.error || ('HTTP ' + res.status)));
      continue;
    }
    for (const p of (Array.isArray(res.json) ? res.json : [])) if (p && p.id) map[String(p.id)] = p;
  }
  return { ok: errors.length === 0 || Object.keys(map).length > 0, map, errors };
}

// 只拿"和当前游戏版本/加载器匹配"的版本列表，再按发布时间倒序。一次请求一个项目：
// 比先拿 project.versions 再 /versions?ids 小得多（Fabric API 一个项目就有几百个版本，
// 全拉回来会把 2 MB 响应上限撑爆）。
async function latestForProject(projectId, runtime, kind) {
  const id = String(projectId || '').trim();
  if (!id) return { ok: false, status: 0, error: 'projectId is required' };
  const loaders = modrinthResolveLoaders(runtime || {}, kind || 'mod');
  const params = new URLSearchParams();
  if (isSafeVersion(runtime && runtime.mc)) params.set('game_versions', JSON.stringify([runtime.mc]));
  if (loaders.length) params.set('loaders', JSON.stringify(loaders));
  const res = await requestJson(
    MODRINTH_API + '/project/' + encodeURIComponent(id) + '/version' +
    (params.toString() ? '?' + params.toString() : '')
  );
  if (!res.ok) return { ok: false, status: Number(res.status) || 0, error: res.error || 'Request failed' };
  const versions = (Array.isArray(res.json) ? res.json.slice() : [])
    .filter(v => v && v.id && versionMatchesRuntime(v, runtime || {}, loaders))
    .sort((a, b) => dateValue(b.date_published) - dateValue(a.date_published));
  if (!versions.length) return { ok: true, version: null, release: null, note: '没有匹配当前游戏版本/加载器的版本' };
  const asVersion = (v) => {
    const file = modrinthFileOf(v);
    const hashes = file && file.hashes && typeof file.hashes === 'object' ? file.hashes : {};
    return {
      id: String(v.id),
      versionName: v.version_number || v.name || String(v.id),
      name: v.name || v.version_number || String(v.id),
      channel: v.version_type || 'release',
      publishedAt: v.date_published || null,
      gameVersions: Array.isArray(v.game_versions) ? v.game_versions : [],
      loaders: Array.isArray(v.loaders) ? v.loaders : [],
      changelog: typeof v.changelog === 'string' ? v.changelog.slice(0, 2000) : '',
      file: file ? {
        name: file.filename || (v.version_number || v.id) + '.jar',
        url: file.url || '',
        size: Number(file.size) || 0,
        sha1: typeof hashes.sha1 === 'string' ? hashes.sha1 : '',
      } : null,
    };
  };
  // 默认优先 release：装的是正式版时，不因为作者刚发了一个 beta 就提示"该升级了"。
  // 如果这个项目根本没有 release，才把最新的 beta/alpha 作为候选，并在界面里标出来。
  const stable = versions.find(v => (v.version_type || 'release') === 'release') || null;
  return {
    ok: true,
    version: asVersion(versions[0]),
    release: stable ? asVersion(stable) : null,
    page: 'https://modrinth.com/project/' + encodeURIComponent(id),
  };
}

module.exports = {
  search,
  resolve,
  status,
  facetsFor,
  lookupHashes,
  projectsByIds,
  latestForProject,
  PQ_TLS_GROUP,
};

