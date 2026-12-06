#!/usr/bin/env node
// ==============================================
// ArsistFlow server — Arsist アプリの配信サーバー (Raspberry Pi など)
// server/server.mjs   (Node.js 18 以上。依存なし)
//
// 置くもの:
//   APK           アプリ本体。端末の ArsistFlow アプリが adb 無しで入れる・更新する
//   中身の束      APK を入れ直さずに差し替えられるもの (scripts.json、Spatial の spatial.json)。
//                 アプリに入れた拡張機能 arsist-flow が起動時に取りに来る
// 「焼いた中身」(bake) = APK にしか入らないもの (シーンの物・UI・モデル・拡張機能・エンジン) の指紋。
// 中身の束は bake ごとに置き、同じ bake の APK にだけ配る (合わない APK に新しいスクリプトを渡さない)。
//
// 設定 (環境変数、または DATA_DIR/config.json の同じ名前のキー):
//   PORT=8787  HOST=0.0.0.0  BASE_PATH=/arssit  DATA_DIR=./data
//   PUSH_TOKEN   送る (CI) ための合言葉。必須 (無ければ送れない)
//   READ_TOKEN   取る (端末) ための合言葉。空なら誰でも取れる
//   KEEP_APKS=10 アプリごとに残す APK の数 (古いものから消す。チャンネルの最新は消さない)
//   MAX_UPLOAD_MB=2048
// API は README.md の「サーバーの API」。
// ==============================================

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const here = path.dirname(fileURLToPath(import.meta.url));

// ---- 設定 ----

function loadConfig() {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(here, 'data'));
  let file = {};
  try { file = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')); } catch { /* 無くてよい */ }
  const get = (k, d) => process.env[k] ?? file[k] ?? d;
  let base = String(get('BASE_PATH', '/arssit')).trim();
  if (base && !base.startsWith('/')) base = '/' + base;
  base = base.replace(/\/+$/, '');
  return {
    port: Number(get('PORT', 8787)),
    host: String(get('HOST', '0.0.0.0')),
    base,
    dataDir,
    pushToken: String(get('PUSH_TOKEN', '')),
    readToken: String(get('READ_TOKEN', '')),
    keepApks: Math.max(1, Number(get('KEEP_APKS', 10))),
    maxUpload: Math.max(1, Number(get('MAX_UPLOAD_MB', 2048))) * 1024 * 1024,
  };
}

const cfg = loadConfig();
fs.mkdirSync(path.join(cfg.dataDir, 'apps'), { recursive: true });

// ---- 置き場 ----
//   DATA_DIR/apps/<package>/app.json   { id, name, apks: [...], contents: [...], devices: {...} }
//   DATA_DIR/apps/<package>/apk/<sha256>.apk
//   DATA_DIR/apps/<package>/content/<id>.json

const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const BAKE_RE = /^[0-9a-f]{16,64}$/;
const CHANNEL_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const CONTENT_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
const INSTALLER_ID = 'com.arsist.flow';

const appDir = (id) => path.join(cfg.dataDir, 'apps', id);
const locks = new Map();

/** アプリごとに 1 つずつ (app.json の読み書きが重ならないように)。 */
async function withApp(id, fn) {
  const prev = locks.get(id) ?? Promise.resolve();
  let release;
  const next = new Promise((r) => { release = r; });
  locks.set(id, prev.then(() => next));
  await prev;
  try { return await fn(); } finally { release(); if (locks.get(id) === next) locks.delete(id); }
}

async function readApp(id) {
  try {
    return JSON.parse(await fsp.readFile(path.join(appDir(id), 'app.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function writeApp(app) {
  const dir = appDir(app.id);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `app.json.${process.pid}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(app, null, 2));
  await fsp.rename(tmp, path.join(dir, 'app.json'));
}

async function listApps() {
  const names = await fsp.readdir(path.join(cfg.dataDir, 'apps')).catch(() => []);
  const apps = [];
  for (const n of names) {
    if (!PKG_RE.test(n)) continue;
    const a = await readApp(n);
    if (a) apps.push(a);
  }
  return apps.sort((a, b) => (a.id === INSTALLER_ID ? -1 : b.id === INSTALLER_ID ? 1 : a.name.localeCompare(b.name)));
}

const latestApk = (app, channel) => (app?.apks ?? []).filter((x) => x.channels.includes(channel)).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0] ?? null;
const latestContent = (app, bake, channel) =>
  (app?.contents ?? []).filter((c) => c.bake === bake && c.channel === channel).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0] ?? null;

// ---- HTTP の道具 ----

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function send(res, status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function bearer(req, url) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return url.searchParams.get('token') || '';
}

function requirePush(req, url) {
  if (!cfg.pushToken) throw new HttpError(403, 'PUSH_TOKEN is not set on the server: uploads are off');
  if (!safeEqual(bearer(req, url), cfg.pushToken)) throw new HttpError(401, 'wrong push token');
}

function requireRead(req, url) {
  if (!cfg.readToken) return;
  const t = bearer(req, url);
  if (!(safeEqual(t, cfg.readToken) || (cfg.pushToken && safeEqual(t, cfg.pushToken)))) throw new HttpError(401, 'wrong read token');
}

async function readJsonBody(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'body is not JSON'); }
}

/** 外から見た自分の URL (リバースプロキシの X-Forwarded-* を見る)。 */
function publicBase(req) {
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  return `${proto}://${host}${cfg.base}`;
}

function channelOf(url) {
  const c = url.searchParams.get('channel') || 'main';
  if (!CHANNEL_RE.test(c)) throw new HttpError(400, 'bad channel');
  return c;
}

function stamp(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function apkView(app, a, base) {
  return a && {
    sha256: a.sha256, size: a.size, version: a.version, bake: a.bake, channels: a.channels, uploadedAt: a.uploadedAt, note: a.note,
    url: `${base}/api/apps/${app.id}/apk/${a.sha256}`,
  };
}

function contentView(app, c, base) {
  return c && {
    id: c.id, bake: c.bake, channel: c.channel, sha256: c.sha256, size: c.size, files: c.files, uploadedAt: c.uploadedAt, note: c.note,
    url: `${base}/api/apps/${app.id}/content/${c.id}`,
  };
}

/** ファイルを送る (Range: bytes=a-b に対応。途中から取り直せる)。 */
async function sendFile(req, res, file, type, downloadName) {
  let st;
  try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'file is gone'); }
  const headers = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=31536000, immutable',
    ...(downloadName ? { 'content-disposition': `attachment; filename="${downloadName}"` } : {}),
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    if (start < 0) start = 0;
    if (start >= st.size || end < start) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { ...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${st.size}` });
    if (req.method === 'HEAD') return res.end();
    return pipeline(fs.createReadStream(file, { start, end }), res);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  if (req.method === 'HEAD') return res.end();
  return pipeline(fs.createReadStream(file), res);
}

// ---- 処理 ----

async function uploadApk(req, url, id) {
  requirePush(req, url);
  const channel = channelOf(url);
  const bake = url.searchParams.get('bake') || '';
  if (bake && !BAKE_RE.test(bake)) throw new HttpError(400, 'bake must be hex (16-64)');
  const dir = appDir(id);
  await fsp.mkdir(path.join(dir, 'apk'), { recursive: true });
  const tmp = path.join(dir, 'apk', `upload-${process.pid}-${Date.now()}.part`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  try {
    const out = fs.createWriteStream(tmp);
    await pipeline(req, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > cfg.maxUpload) throw new HttpError(413, `APK larger than ${cfg.maxUpload / 1048576} MB`);
        hash.update(chunk);
        yield chunk;
      }
    }, out);
    if (size < 4) throw new HttpError(400, 'empty body');
    const head = Buffer.alloc(4);
    const fd = await fsp.open(tmp, 'r');
    await fd.read(head, 0, 4, 0);
    await fd.close();
    if (head.readUInt32LE(0) !== 0x04034b50) throw new HttpError(400, 'that is not an APK (not a zip file)');
  } catch (e) {
    await fsp.rm(tmp, { force: true });
    throw e;
  }
  const sha256 = hash.digest('hex');
  return withApp(id, async () => {
    const app = (await readApp(id)) ?? { id, name: id, apks: [], contents: [], devices: {} };
    if (url.searchParams.get('name')) app.name = url.searchParams.get('name').slice(0, 120);
    const dest = path.join(dir, 'apk', `${sha256}.apk`);
    await fsp.rename(tmp, dest);
    const now = new Date().toISOString();
    let entry = app.apks.find((a) => a.sha256 === sha256);
    if (!entry) {
      entry = { sha256, size, version: '', bake: '', channels: [], uploadedAt: now, note: '' };
      app.apks.push(entry);
    }
    entry.uploadedAt = now; // 同じ APK を送り直したら、それをそのチャンネルの最新にする
    if (url.searchParams.get('version')) entry.version = url.searchParams.get('version').slice(0, 40);
    if (bake) entry.bake = bake;
    if (url.searchParams.get('note')) entry.note = url.searchParams.get('note').slice(0, 500);
    if (!entry.channels.includes(channel)) entry.channels.push(channel);
    await pruneApks(app);
    await writeApp(app);
    log(`apk ${id} ${sha256.slice(0, 12)} ${(size / 1048576).toFixed(1)} MB → ${channel}${bake ? ` (bake ${bake.slice(0, 12)})` : ''}`);
    return entry;
  });
}

/** 古い APK を消す (どれかのチャンネルの最新は残す)。 */
async function pruneApks(app) {
  const keep = new Set();
  for (const ch of new Set(app.apks.flatMap((a) => a.channels))) keep.add(latestApk(app, ch)?.sha256);
  const sorted = [...app.apks].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const survivors = [];
  for (const a of sorted) {
    if (keep.has(a.sha256) || survivors.length < cfg.keepApks) survivors.push(a);
    else await fsp.rm(path.join(appDir(app.id), 'apk', `${a.sha256}.apk`), { force: true });
  }
  app.apks = survivors;
  // 使う APK が無くなった bake の中身も消す
  const bakes = new Set(app.apks.map((a) => a.bake).filter(Boolean));
  const gone = app.contents.filter((c) => !bakes.has(c.bake));
  for (const c of gone) await fsp.rm(path.join(appDir(app.id), 'content', `${c.id}.json`), { force: true });
  app.contents = app.contents.filter((c) => bakes.has(c.bake));
}

async function uploadContent(req, url, id) {
  requirePush(req, url);
  const body = await readJsonBody(req);
  const channel = body.channel || url.searchParams.get('channel') || 'main';
  if (!CHANNEL_RE.test(channel)) throw new HttpError(400, 'bad channel');
  if (!BAKE_RE.test(body.bake || '')) throw new HttpError(400, 'bake (hex) is required');
  if (!body.files || typeof body.files !== 'object') throw new HttpError(400, 'files: { "scripts.json": "…" } is required');
  const files = {};
  for (const [name, text] of Object.entries(body.files)) {
    if (!/^[a-z0-9_.-]+\.json$/.test(name)) throw new HttpError(400, `file name not allowed: ${name}`);
    if (typeof text !== 'string') throw new HttpError(400, `${name} must be a string`);
    try { JSON.parse(text); } catch { throw new HttpError(400, `${name} is not JSON`); }
    files[name] = text;
  }
  return withApp(id, async () => {
    const app = await readApp(id);
    if (!app || !app.apks.some((a) => a.bake === body.bake)) {
      throw new HttpError(409, 'no APK with this bake on the server: upload the APK first (flow push does)');
    }
    const canonical = JSON.stringify(Object.keys(files).sort().map((k) => [k, files[k]]));
    const sha256 = crypto.createHash('sha256').update(canonical).digest('hex');
    const last = latestContent(app, body.bake, channel);
    if (last && last.sha256 === sha256) return { ...last, unchanged: true };
    const now = new Date();
    const cid = `${stamp(now)}-${sha256.slice(0, 8)}`;
    const bundle = {
      format: 'arsist-flow.content/1', id: cid, app: id, bake: body.bake, channel, createdAt: now.toISOString(),
      note: String(body.note || '').slice(0, 500), sha256, files,
    };
    const dir = path.join(appDir(id), 'content');
    await fsp.mkdir(dir, { recursive: true });
    const text = JSON.stringify(bundle);
    await fsp.writeFile(path.join(dir, `${cid}.json`), text);
    const entry = { id: cid, bake: body.bake, channel, sha256, size: Buffer.byteLength(text), files: Object.keys(files), uploadedAt: now.toISOString(), note: bundle.note };
    app.contents.push(entry);
    // bake × チャンネルごとに新しい 5 つだけ残す
    const same = app.contents.filter((c) => c.bake === body.bake && c.channel === channel).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    for (const old of same.slice(5)) {
      await fsp.rm(path.join(dir, `${old.id}.json`), { force: true });
      app.contents = app.contents.filter((c) => c !== old);
    }
    await writeApp(app);
    log(`content ${id} ${cid} (${Object.keys(files).join(', ')}) → ${channel}`);
    return entry;
  });
}

/** 端末からの問い合わせ: この APK に合う最新の中身と、新しい APK があるか。 */
async function check(req, url, id, base) {
  requireRead(req, url);
  const channel = channelOf(url);
  const apk = (url.searchParams.get('apk') || '').toLowerCase();
  const app = await readApp(id);
  if (!app) throw new HttpError(404, `no app ${id} on this server`);
  const mine = SHA_RE.test(apk) ? app.apks.find((a) => a.sha256 === apk) : null;
  const latest = latestApk(app, channel);
  const content = mine?.bake ? latestContent(app, mine.bake, channel) : null;
  const device = (url.searchParams.get('device') || '').slice(0, 80);
  if (device) {
    await withApp(id, async () => {
      const a = await readApp(id);
      if (!a) return;
      a.devices = a.devices ?? {};
      a.devices[device] = {
        model: (url.searchParams.get('model') || '').slice(0, 80),
        name: (url.searchParams.get('name') || '').slice(0, 80),
        apk: SHA_RE.test(apk) ? apk : '',
        content: (url.searchParams.get('content') || '').slice(0, 40),
        channel,
        seenAt: new Date().toISOString(),
      };
      await writeApp(a);
    });
  }
  return {
    app: id,
    channel,
    apkKnown: !!mine,
    bake: mine?.bake || null,
    content: contentView(app, content, base),
    apkUpdate: latest && latest.sha256 !== apk ? apkView(app, latest, base) : null,
  };
}

// ---- 案内のページ (ブラウザで開く: ArsistFlow を最初に入れる) ----

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function homePage(base) {
  const apps = await listApps();
  const installer = apps.find((a) => a.id === INSTALLER_ID);
  const rows = apps.filter((a) => a.id !== INSTALLER_ID).map((a) => {
    const l = latestApk(a, 'main') ?? [...a.apks].sort((x, y) => y.uploadedAt.localeCompare(x.uploadedAt))[0];
    return `<tr><td><b>${esc(a.name)}</b><br><small>${esc(a.id)}</small></td><td>${esc(l?.version)}<br><small>${esc(l?.uploadedAt?.slice(0, 16).replace('T', ' '))}</small></td>
      <td>${l ? `<a href="${base}/api/apps/${esc(a.id)}/apk/${l.sha256}">APK</a>` : ''}</td><td>${Object.keys(a.devices ?? {}).length}</td></tr>`;
  }).join('');
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ArsistFlow</title><style>
body{font:15px/1.6 system-ui,sans-serif;margin:0;background:#16181d;color:#e6e6e6}main{max-width:760px;margin:auto;padding:16px}
a{color:#7cc4ff}table{width:100%;border-collapse:collapse}td,th{padding:8px 6px;text-align:left;border-bottom:1px solid #2a2e36}
.box{background:#1f232a;border-radius:8px;padding:12px 16px;margin:16px 0}small{color:#9aa}</style></head><body><main>
<h1>ArsistFlow</h1>
<div class="box"><b>1. 端末に ArsistFlow を入れる</b><br>
${installer ? `<a href="${base}/installer.apk">ArsistFlow.apk をダウンロード</a> (この端末のブラウザで開いて入れる)` : 'まだ ArsistFlow の APK が置かれていません (<code>android/build.sh --upload</code>)'}<br>
<small>入れたら ArsistFlow を開き、「提供元不明のアプリ」を許可すると、下のアプリを adb 無しで入れ・更新できます。</small></div>
<div class="box"><b>2. アプリ</b><table><tr><th>アプリ</th><th>版</th><th></th><th>端末</th></tr>${rows || '<tr><td colspan="4">まだありません</td></tr>'}</table></div>
<p><small>ArsistFlow server ${VERSION} · API: <code>${esc(base)}/api/apps</code></small></p>
</main></body></html>`;
}

// ---- 振り分け ----

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;
  // BASE_PATH 付きでも、プロキシが外した後でも受ける
  if (cfg.base && (p === cfg.base || p.startsWith(cfg.base + '/'))) p = p.slice(cfg.base.length) || '/';
  const base = publicBase(req);
  const m = req.method;
  const seg = p.split('/').filter(Boolean).map(decodeURIComponent);

  if ((m === 'GET' || m === 'HEAD') && (p === '/' || p === '')) return send(res, 200, await homePage(base));
  if (m === 'GET' && p === '/api/health') return send(res, 200, { ok: true, server: 'arsist-flow', version: VERSION });
  if ((m === 'GET' || m === 'HEAD') && p === '/installer.apk') {
    const app = await readApp(INSTALLER_ID);
    const l = latestApk(app, 'main');
    if (!l) throw new HttpError(404, 'the ArsistFlow APK has not been uploaded yet');
    return sendFile(req, res, path.join(appDir(INSTALLER_ID), 'apk', `${l.sha256}.apk`), 'application/vnd.android.package-archive', 'ArsistFlow.apk');
  }
  if (seg[0] !== 'api' || seg[1] !== 'apps') throw new HttpError(404, 'not found');

  if (seg.length === 2 && m === 'GET') {
    requireRead(req, url);
    const channel = channelOf(url);
    const apps = await listApps();
    return send(res, 200, {
      channel,
      apps: apps.map((a) => {
        const l = latestApk(a, channel);
        return { id: a.id, name: a.name, latest: apkView(a, l, base), content: l?.bake ? contentView(a, latestContent(a, l.bake, channel), base) : null };
      }).filter((a) => a.latest),
    });
  }

  const id = seg[2];
  if (!PKG_RE.test(id || '')) throw new HttpError(400, 'bad package name');

  if (seg.length === 3 && m === 'GET') {
    requireRead(req, url);
    const app = await readApp(id);
    if (!app) throw new HttpError(404, `no app ${id}`);
    return send(res, 200, { ...app, apks: app.apks.map((a) => apkView(app, a, base)), contents: app.contents.map((c) => contentView(app, c, base)) });
  }
  if (seg[3] === 'apk' && seg.length === 4 && m === 'POST') return send(res, 200, await uploadApk(req, url, id));
  if (seg[3] === 'apk' && (m === 'GET' || m === 'HEAD')) {
    requireRead(req, url);
    const app = await readApp(id);
    const entry = seg[4] ? app?.apks.find((a) => a.sha256 === seg[4]) : latestApk(app, channelOf(url));
    if (!entry) throw new HttpError(404, 'no such APK');
    const name = `${(app.name || id).replace(/[^\w.-]+/g, '_')}-${entry.version || entry.sha256.slice(0, 8)}.apk`;
    return sendFile(req, res, path.join(appDir(id), 'apk', `${entry.sha256}.apk`), 'application/vnd.android.package-archive', name);
  }
  if (seg[3] === 'content' && seg.length === 4 && m === 'POST') return send(res, 200, await uploadContent(req, url, id));
  if (seg[3] === 'content' && seg.length === 5 && m === 'GET') {
    requireRead(req, url);
    if (!CONTENT_ID_RE.test(seg[4])) throw new HttpError(400, 'bad content id');
    return sendFile(req, res, path.join(appDir(id), 'content', `${seg[4]}.json`), 'application/json; charset=utf-8');
  }
  if (seg[3] === 'check' && m === 'GET') return send(res, 200, await check(req, url, id, base));
  if (seg[3] === 'bakes' && seg.length === 5 && m === 'GET') {
    // CI: この bake の APK はもうあるか (あれば中身だけ送ればよい)
    requirePush(req, url);
    if (!BAKE_RE.test(seg[4])) throw new HttpError(400, 'bad bake');
    const channel = channelOf(url);
    const app = await readApp(id);
    const apks = (app?.apks ?? []).filter((a) => a.bake === seg[4]).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    const apk = apks.find((a) => a.channels.includes(channel)) ?? apks[0] ?? null;
    return send(res, 200, { bake: seg[4], channel, apk: apkView(app, apk, base), content: app ? contentView(app, latestContent(app, seg[4], channel), base) : null });
  }
  if (seg[3] === 'promote' && m === 'POST') {
    // 既にある APK を別のチャンネルにも出す (dev で試したものを main へ)
    requirePush(req, url);
    const body = await readJsonBody(req);
    const channel = body.channel || 'main';
    if (!CHANNEL_RE.test(channel) || !SHA_RE.test(body.sha256 || '')) throw new HttpError(400, '{ sha256, channel } is required');
    return send(res, 200, await withApp(id, async () => {
      const app = await readApp(id);
      const a = app?.apks.find((x) => x.sha256 === body.sha256);
      if (!a) throw new HttpError(404, 'no such APK');
      if (!a.channels.includes(channel)) a.channels.push(channel);
      a.uploadedAt = new Date().toISOString();
      await writeApp(app);
      return apkView(app, a, publicBase(req));
    }));
  }
  throw new HttpError(404, 'not found');
}

function log(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) log(`error ${req.method} ${req.url}: ${e.stack || e}`);
    if (res.headersSent) { res.destroy(); return; }
    send(res, status, { ok: false, error: e.message });
  });
});
server.requestTimeout = 0; // 大きな APK の送受信を途中で切らない
server.listen(cfg.port, cfg.host, () => {
  log(`ArsistFlow server ${VERSION} on http://${cfg.host}:${cfg.port}${cfg.base || '/'} (data ${cfg.dataDir})`);
  if (!cfg.pushToken) log('WARNING: PUSH_TOKEN is not set — nothing can be uploaded');
  if (!cfg.readToken) log('note: READ_TOKEN is not set — anyone who can reach the server can download the APKs');
});
