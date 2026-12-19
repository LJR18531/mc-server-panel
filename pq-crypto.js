'use strict';
/*
 * pq-crypto.js — post-quantum primitives for the MC panel (zero dependencies).
 *
 * Scope, stated plainly:
 *   - ML-KEM-768 (FIPS 203) is used to wrap a random AES-256-GCM data key.
 *   - ML-DSA-65 (FIPS 204) is used for detached signatures (audit / backup).
 *   - Scrypt only protects the local vault's private keys at rest. It is not
 *     presented as a post-quantum KEM: password hashing has a different threat model.
 *   - The vault passphrase remains the weakest link. Lose it and the encrypted
 *     files are unrecoverable; leak it and the PQ layer cannot save you.
 *
 * Node 24 / OpenSSL 3.5 provides ml-kem-768 and ml-dsa-65. On older runtimes
 * capabilities() reports false and the panel must keep working without PQ.
 */

const crypto = require('crypto');
const fs = require('fs');
const tls = require('tls');

const KEM = 'ml-kem-768';
const SIG = 'ml-dsa-65';
const TLS_GROUP = 'X25519MLKEM768';
const DATA_ALG = 'ML-KEM-768+HKDF-SHA256+AES-256-GCM';
const SIG_ALG = 'ML-DSA-65';
const VAULT_ALG = 'scrypt:N32768,r8,p1+ML-KEM-768+ML-DSA-65+AES-256-GCM';
const AAD = Buffer.from('mc-panel-pq-v1', 'utf8');

let CAPS = null;
function capabilities() {
  if (CAPS) return CAPS;
  let kem = false, sig = false, tlsGroup = '';
  try { crypto.generateKeyPairSync(KEM); kem = true; } catch (e) {}
  try { crypto.generateKeyPairSync(SIG); sig = true; } catch (e) {}
  try { tls.createSecureContext({ ecdhCurve: TLS_GROUP }); tlsGroup = TLS_GROUP; } catch (e) {}
  CAPS = {
    node: process.version,
    openssl: process.versions.openssl || '',
    kem, sig, tlsGroup,
    kemName: KEM, sigName: SIG,
    dataAlg: DATA_ALG, sigAlg: SIG_ALG,
    ready: !!(kem && sig),
  };
  return CAPS;
}

function b64u(b) { return Buffer.from(b).toString('base64url'); }
function unb64u(s) { return Buffer.from(String(s || ''), 'base64url'); }
function pemPair(type) {
  const kp = crypto.generateKeyPairSync(type);
  return {
    publicKey: kp.publicKey.export({ type: 'spki', format: 'pem' }),
    privateKey: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}
function fingerprint(publicPem) {
  try {
    const der = crypto.createPublicKey(publicPem).export({ type: 'spki', format: 'der' });
    return crypto.createHash('sha256').update(der).digest('hex');
  } catch (e) { return ''; }
}
function scryptKey(passphrase, salt, n) {
  return crypto.scryptSync(String(passphrase), salt, 32, {
    N: n || 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024,
  });
}
function aesSeal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const ciphertext = Buffer.concat([c.update(plain), c.final()]);
  return { iv, tag: c.getAuthTag(), ciphertext };
}
function aesOpen(key, iv, tag, ciphertext, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (aad) d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ciphertext), d.final()]);
}

function createVault(passphrase) {
  const caps = capabilities();
  if (!caps.ready) throw new Error('当前 Node 不支持 ML-KEM-768 / ML-DSA-65（需要 Node 24 + OpenSSL 3.5）');
  const pw = String(passphrase || '');
  if (pw.length < 12) throw new Error('保险库口令至少 12 位');
  const salt = crypto.randomBytes(16);
  const key = scryptKey(pw, salt, 32768);
  const kem = pemPair(KEM), sig = pemPair(SIG);
  const priv = Buffer.from(JSON.stringify({ kem: kem.privateKey, sig: sig.privateKey }), 'utf8');
  const sealed = aesSeal(key, priv, Buffer.from('mc-panel-pq-vault-v1', 'utf8'));
  const fp = fingerprint(sig.publicKey);
  return {
    v: 1,
    alg: VAULT_ALG,
    salt: b64u(salt),
    iv: b64u(sealed.iv),
    tag: b64u(sealed.tag),
    priv: b64u(sealed.ciphertext),
    kemPublic: kem.publicKey,
    sigPublic: sig.publicKey,
    fp,
    kemFp: fingerprint(kem.publicKey),
    at: new Date().toISOString(),
  };
}

function unlockVault(vault, passphrase) {
  const caps = capabilities();
  if (!caps.ready) throw new Error('当前 Node 不支持后量子密码');
  if (!vault || vault.v !== 1 || !vault.priv) throw new Error('保险库格式不对');
  const salt = unb64u(vault.salt);
  const key = scryptKey(String(passphrase || ''), salt, 32768);
  let raw;
  try {
    raw = aesOpen(key, unb64u(vault.iv), unb64u(vault.tag), unb64u(vault.priv), Buffer.from('mc-panel-pq-vault-v1', 'utf8'));
  } catch (e) {
    throw new Error('口令不对，或保险库被改过（GCM 校验失败）');
  }
  let keys;
  try { keys = JSON.parse(raw.toString('utf8')); } catch (e) { throw new Error('保险库私钥解出来不是 JSON'); }
  const kemPrivate = crypto.createPrivateKey(keys.kem);
  const sigPrivate = crypto.createPrivateKey(keys.sig);
  // 保险库 JSON 里的公钥/指纹没有签名保护，私钥才有 GCM。只核对「指纹 == 公钥」拦不住
  // 把 kemPublic / sigPublic 连同指纹一起换掉的篡改：那样新数据会用错公钥封装、签名也会对不上。
  // 必须从解出来的私钥反推公钥，和库里的公钥逐字节比对。
  if (!publicKeyMatchesPrivate(kemPrivate, vault.kemPublic)) throw new Error('保险库 KEM 私钥与公钥不匹配（文件可能被替换或损坏）');
  if (!publicKeyMatchesPrivate(sigPrivate, vault.sigPublic)) throw new Error('保险库签名私钥与公钥不匹配（文件可能被替换或损坏）');
  const fp = fingerprint(vault.sigPublic);
  if (!fp || fp !== String(vault.fp || '')) throw new Error('保险库公开指纹对不上，拒绝使用');
  if (vault.kemFp && fingerprint(vault.kemPublic) !== String(vault.kemFp)) throw new Error('保险库 KEM 公钥指纹对不上，拒绝使用');
  return { kemPrivate, sigPrivate, fp, publicKey: vault.sigPublic, kemPublic: vault.kemPublic };
}

function publicKeyMatchesPrivate(privateKey, publicPem) {
  try {
    const a = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    const b = crypto.createPublicKey(publicPem).export({ type: 'spki', format: 'der' });
    return a.length > 0 && a.equals(b);
  } catch (e) { return false; }
}

function encapsulate(publicKey) {
  return new Promise((resolve, reject) => {
    try {
      crypto.encapsulate(publicKey, (err, out) => {
        if (err) return reject(err);
        if (!out || !out.sharedKey || !out.ciphertext) return reject(new Error('ML-KEM 没有返回 sharedKey/ciphertext'));
        resolve(out);
      });
    } catch (e) { reject(e); }
  });
}
function decapsulate(privateKey, ciphertext) {
  return new Promise((resolve, reject) => {
    try {
      crypto.decapsulate(privateKey, ciphertext, (err, sharedKey) => {
        if (err) return reject(err);
        if (!sharedKey) return reject(new Error('ML-KEM 没有返回 sharedKey'));
        resolve(sharedKey);
      });
    } catch (e) { reject(e); }
  });
}
function deriveDataKey(sharedKey, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', sharedKey, salt, Buffer.from('mc-panel-pq-data-v1', 'utf8'), 32));
}

async function sealBuffer(plain, publicPem) {
  const caps = capabilities();
  if (!caps.kem) throw new Error('当前 Node 不支持 ML-KEM-768');
  const pub = crypto.createPublicKey(publicPem);
  const kem = await encapsulate(pub);
  const salt = crypto.randomBytes(16);
  const key = deriveDataKey(kem.sharedKey, salt);
  const box = aesSeal(key, Buffer.isBuffer(plain) ? plain : Buffer.from(plain), AAD);
  return {
    v: 1, alg: DATA_ALG,
    kem: b64u(kem.ciphertext), salt: b64u(salt),
    iv: b64u(box.iv), tag: b64u(box.tag),
    fp: fingerprint(publicPem), ciphertext: b64u(box.ciphertext),
  };
}
async function openBuffer(env, privateKey) {
  const priv = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  const shared = await decapsulate(priv, unb64u(env.kem));
  const key = deriveDataKey(shared, unb64u(env.salt));
  return aesOpen(key, unb64u(env.iv), unb64u(env.tag), unb64u(env.ciphertext), AAD);
}

function signBuffer(data, privateKey) {
  const priv = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  return crypto.sign(null, Buffer.isBuffer(data) ? data : Buffer.from(data), priv);
}
function verifyBuffer(data, signature, publicPem) {
  try {
    const pub = typeof publicPem === 'string' ? crypto.createPublicKey(publicPem) : publicPem;
    return crypto.verify(null, Buffer.isBuffer(data) ? data : Buffer.from(data), pub, Buffer.from(signature));
  } catch (e) { return false; }
}
function hashBuffer(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('data', d => h.update(d));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

// fs.writeSync 对普通文件也可能只写一部分（返回 bytesWritten < buf.length，例如被信号打断或空间紧张）；
// 不循环写完就会静默产出截断的密文/明文，GCM 校验或大小校验时才炸。
function writeAllSync(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error('写文件失败：writeSync 返回 ' + n);
    off += n;
  }
}

// 临时文件必须每次唯一：同一进程里两个并发加密/解密同一 dest 时，固定 `.tmp-<pid>` 会撞名，
// 后一个 openSync('wx') 抛 EEXIST 后 catch 还会把前一个正在写的临时文件删掉。
function tmpSibling(dest) {
  return dest + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
}

// Streaming file envelope: "PQENC1\n<base64url JSON header>\n<ciphertext><16-byte tag>"
async function sealFile(src, dest, publicPem) {
  const caps = capabilities();
  if (!caps.kem) throw new Error('当前 Node 不支持 ML-KEM-768');
  const pub = crypto.createPublicKey(publicPem);
  const kem = await encapsulate(pub);
  const st = fs.statSync(src);
  const salt = crypto.randomBytes(16);
  const key = deriveDataKey(kem.sharedKey, salt);
  const iv = crypto.randomBytes(12);
  const header = {
    v: 1, alg: DATA_ALG, fp: fingerprint(publicPem), size: st.size,
    kem: b64u(kem.ciphertext), salt: b64u(salt), iv: b64u(iv), at: new Date().toISOString(),
  };
  const line = Buffer.from('PQENC1\n' + b64u(Buffer.from(JSON.stringify(header), 'utf8')) + '\n', 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const tmp = tmpSibling(dest);
  try {
    const out = fs.openSync(tmp, 'wx');
    try {
      writeAllSync(out, line);
      const rs = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
      for await (const chunk of rs) {
        const d = cipher.update(chunk);
        if (d.length) writeAllSync(out, d);
      }
      const fin = cipher.final();
      if (fin.length) writeAllSync(out, fin);
      writeAllSync(out, cipher.getAuthTag());
    } finally { fs.closeSync(out); }
    fs.renameSync(tmp, dest);
    return { header, bytes: fs.statSync(dest).size };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}

function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    const head = Buffer.alloc(Math.min(st.size, 32768));
    const n = fs.readSync(fd, head, 0, head.length, 0);
    const magic = Buffer.from('PQENC1\n', 'utf8');
    if (n < magic.length + 2 || !head.subarray(0, magic.length).equals(magic)) throw new Error('不是后量子加密文件（缺 PQENC1 头）');
    const nl = head.indexOf(10, magic.length);
    if (nl < 0) throw new Error('后量子文件头不完整');
    const line = head.subarray(magic.length, nl).toString('utf8');
    let h;
    try { h = JSON.parse(unb64u(line).toString('utf8')); } catch (e) { throw new Error('后量子文件头不是 JSON'); }
    if (!h || h.v !== 1 || !h.kem || !h.salt || !h.iv) throw new Error('后量子文件头字段不完整');
    return { header: h, bodyStart: nl + 1, size: st.size, fd };
  } finally { try { fs.closeSync(fd); } catch (e) {} }
}

async function openFile(src, dest, privateKey) {
  const meta = readHeader(src);
  const h = meta.header;
  const wantSize = Number(h.size);
  if (!Number.isInteger(wantSize) || wantSize < 0) throw new Error('后量子文件头 size 不合法');
  const tagAt = meta.size - 16;
  if (tagAt < meta.bodyStart) throw new Error('后量子文件没有认证标签');
  const tag = Buffer.alloc(16);
  const fd = fs.openSync(src, 'r');
  try { fs.readSync(fd, tag, 0, 16, tagAt); } finally { fs.closeSync(fd); }
  const priv = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  const shared = await decapsulate(priv, unb64u(h.kem));
  const key = deriveDataKey(shared, unb64u(h.salt));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64u(h.iv));
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  const tmp = tmpSibling(dest);
  try {
    const out = fs.openSync(tmp, 'wx');
    try {
      // 空明文（0 字节）加密后只有头和 16 字节 tag：此时 tagAt === bodyStart，没有密文可读。
      // 不能建 start > end 的读流（fs.createReadStream 直接抛 ERR_OUT_OF_RANGE: start must be <= end）。
      if (tagAt > meta.bodyStart) {
        const rs = fs.createReadStream(src, { start: meta.bodyStart, end: tagAt - 1, highWaterMark: 1024 * 1024 });
        for await (const chunk of rs) {
          const d = decipher.update(chunk);
          if (d.length) writeAllSync(out, d);
        }
      }
      const fin = decipher.final();
      if (fin.length) writeAllSync(out, fin);
    } finally { fs.closeSync(out); }
    if (fs.statSync(tmp).size !== wantSize) throw new Error('解密后大小和文件头不一致');
    fs.renameSync(tmp, dest);
    return { header: h, bytes: fs.statSync(dest).size };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}

async function signFile(file, privateKey) {
  const sha = await sha256File(file);
  const sig = signBuffer(Buffer.from(sha, 'hex'), privateKey);
  return { v: 1, alg: SIG_ALG, hash: sha, sig: b64u(sig), at: new Date().toISOString() };
}
async function verifyFile(file, record, publicPem) {
  const sha = await sha256File(file);
  if (String(record.hash) !== sha) return false;
  return verifyBuffer(Buffer.from(sha, 'hex'), unb64u(record.sig), publicPem);
}

module.exports = {
  KEM, SIG, TLS_GROUP, DATA_ALG, SIG_ALG, VAULT_ALG,
  capabilities, createVault, unlockVault,
  sealBuffer, openBuffer, sealFile, openFile,
  signBuffer, verifyBuffer, signFile, verifyFile,
  fingerprint, sha256File, b64u, unb64u,
};
