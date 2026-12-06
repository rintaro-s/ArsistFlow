#!/usr/bin/env node
// ==============================================
// ArsistFlow CLI — CI/CD から配信サーバーへ送る
// cli/flow.mjs   (Node.js 18 以上。依存なし。Arsist の CLI (scripts/arsist.mjs) を呼ぶ)
//
//   flow push <project> [--channel main] [--note "…"] [--device X] [--ext-folder D]… [--force-apk | --content-only]
//        1. arsist lower で、ビルドに渡すものを書き出す (Unity 無し、数秒)
//        2. 「焼いた中身」(bake) の指紋を計算する。APK にしか入らないもの = シーン・UI・マニフェスト・
//           プロジェクトの Assets・使う機能・エンジンと拡張機能のコード
//        3. サーバーに同じ bake の APK があれば → 中身 (scripts.json / spatial.json) だけを送る (数秒。APK 入れ直し不要)
//           無ければ → arsist build で APK を作って送り、続けて中身も送る
//   flow bake <project>               bake の指紋だけを出す (サーバーに触らない。APK を作り直す要るかを見る)
//   flow apps                         サーバーのアプリ一覧
//   flow status <package>             APK・中身・端末の一覧
//   flow upload-apk <package> <file.apk> [--name N] [--version V] [--channel C]   手で APK を置く
//   flow promote <package> <sha256> --channel main                              dev の APK を main にも出す
//
// 設定: --server / FLOW_SERVER (既定 https://mirai.xn--nbks.com/arssit)、--token / FLOW_TOKEN (サーバーの PUSH_TOKEN)、
//       --arsist / ARSIST_DIR (Arsist のリポジトリ。既定はこのフォルダの隣の Arsist-EN)。
//       ビルドの Unity・出力先などは Arsist の CLI と同じ (ARSIST_UNITY_PATH、ARSIST_OUTPUT_PATH、ARSIST_SDK_DIR …)。
// ==============================================

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SERVER = 'https://mirai.xn--nbks.com/arssit';
const BAKE_FORMAT = 'arsist-flow.bake/1';

// ---- 引数 ----

function parseArgs(argv) {
  const positional = [];
  const options = { 'ext-folder': [] };
  const booleans = new Set(['json', 'force-apk', 'content-only', 'dev', 'clean', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (booleans.has(k)) { options[k] = true; continue; }
    const v = inline ?? argv[++i];
    if (v === undefined) fail(`--${k} needs a value`, 2);
    if (k === 'ext-folder') options[k].push(v);
    else options[k] = v;
  }
  return { positional, options };
}

class FlowError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}
function fail(message, code = 1) { throw new FlowError(message, code); }

let jsonMode = false;
const say = (s) => { if (!jsonMode) console.log(s); };
const log = (s) => console.error(s);

// ---- サーバー ----

function serverOf(o) {
  return String(o.server || process.env.FLOW_SERVER || DEFAULT_SERVER).replace(/\/+$/, '');
}
function tokenOf(o) {
  return o.token || process.env.FLOW_TOKEN || '';
}

async function api(o, method, p, { body, headers = {}, push = false, raw = false } = {}) {
  const url = serverOf(o) + p;
  const token = tokenOf(o);
  if (push && !token) fail('a push token is required: --token or FLOW_TOKEN (the server\'s PUSH_TOKEN)', 2);
  const res = await fetch(url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body,
    ...(body && typeof body.pipe === 'function' ? { duplex: 'half' } : {}),
  }).catch((e) => fail(`cannot reach ${url}: ${e.cause?.message || e.message}`));
  if (raw) return res;
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 300) }; }
  if (!res.ok) fail(`${method} ${p}: HTTP ${res.status} ${data.error || ''}`);
  return data;
}

// ---- Arsist の CLI ----

function arsistDir(o) {
  const dir = path.resolve(o.arsist || process.env.ARSIST_DIR || path.join(here, '..', '..', 'Arsist-EN'));
  if (!fs.existsSync(path.join(dir, 'scripts', 'arsist.mjs'))) fail(`Arsist was not found at ${dir} (--arsist or ARSIST_DIR)`, 2);
  return dir;
}

/** arsist <args> --json を走らせて JSON を返す (ログは stderr にそのまま流す)。 */
function arsist(o, args) {
  const dir = arsistDir(o);
  const extra = [...(o.device ? ['--device', o.device] : []), ...o['ext-folder'].flatMap((f) => ['--ext-folder', path.resolve(f)])];
  const full = [path.join(dir, 'scripts', 'arsist.mjs'), ...args, ...extra, '--json'];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, full, { stdio: ['ignore', 'pipe', 'inherit'], env: process.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      let data = null;
      try { data = JSON.parse(out); } catch { /* 下で */ }
      if (!data) return reject(new FlowError(`arsist ${args[0]} printed no JSON (exit ${code})`));
      resolve({ code, data });
    });
  });
}

// ---- 焼いた中身の指紋 ----

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** キーを並べ替えた JSON (同じ中身なら同じ文字列)。 */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'Library', 'Temp', 'Build', 'Builds', 'obj', '_preview', '.layster']);

/** フォルダの中のファイル (相対パス → sha256)。 */
function hashTree(root, filter = () => true) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (filter(rel)) out[rel] = sha256(fs.readFileSync(full));
      }
    }
  };
  walk(root);
  return out;
}

/**
 * bake の指紋。ここに入るものが変わったら APK を作り直す。入らないもの (スクリプト・Spatial のルールや data) は中身の束で配る。
 * 迷ったら入れる側に倒す (焼いていないと思って配った中身が、古い APK で動かないのがいちばん困る)。
 */
function computeBake({ lowered, loweredDir, projectDir, arsistRoot, extFolders, device }) {
  const read = (n) => JSON.parse(fs.readFileSync(path.join(loweredDir, n), 'utf8'));
  const manifest = read('manifest.json');
  const scripts = read('scripts.json');
  // その時刻・スクリプトの中身そのものは焼いた中身ではない (スクリプトがあるかどうかは焼く: 無い APK にはスクリプトの仕組みが入らない)
  delete manifest.exportedAt;
  delete manifest.generatedAt;
  delete manifest.scripts;
  delete manifest.storage;
  manifest.__hasScripts = (scripts.scripts ?? []).length > 0;
  const spatial = lowered.kind === 'spatial' ? read('spatial.json') : null;
  const parts = {
    format: BAKE_FORMAT,
    device: lowered.targetDevice || device || '',
    manifest,
    scenes: read('scenes.json'),
    ui: read('ui_layouts.json'),
    features: lowered.features ?? [],
    // Spatial の画像はビルドが Resources に取り込む
    textures: spatial?.textures ?? [],
    assets: hashTree(path.join(projectDir, 'Assets'), (rel) => !rel.endsWith('.meta')),
    engine: hashTree(path.join(arsistRoot, 'UnityBackend', 'ArsistBuilder', 'Assets', 'Arsist')),
    adapters: hashTree(path.join(arsistRoot, 'Adapters')),
    extensions: Object.fromEntries([path.join(arsistRoot, 'Extensions'), ...extFolders].map((d) => [path.basename(d), hashTree(d, (rel) => !rel.endsWith('.md'))])),
  };
  return { bake: sha256(canonical(parts)).slice(0, 32), manifest, spatial, scripts };
}

// ---- コマンド ----

async function push(o, projectArg) {
  if (!projectArg) fail('usage: flow push <project dir> [--channel main] [--note …]', 2);
  const projectDir = path.resolve(projectArg);
  const channel = o.channel || 'main';
  const root = arsistDir(o);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arsist-flow-'));
  try {
    log(`[flow] lowering ${projectDir} …`);
    const lowered = await arsist(o, ['lower', projectDir, '--out', tmp]);
    if (!lowered.data.ok) fail(`arsist lower failed:\n  ${(lowered.data.errors ?? [lowered.data.error]).join('\n  ')}`, 3);
    const extFolders = o['ext-folder'].map((f) => path.resolve(f));
    const { bake, manifest, spatial } = computeBake({ lowered: lowered.data, loweredDir: tmp, projectDir, arsistRoot: root, extFolders, device: o.device });
    const pkg = manifest.build?.packageName || manifest.buildSettings?.packageName;
    if (!pkg) fail('the project has no package name (buildSettings.packageName / app.packageName)');
    const name = manifest.projectName || path.basename(projectDir);
    const version = String(manifest.version || manifest.build?.version || '');
    const files = { 'scripts.json': fs.readFileSync(path.join(tmp, 'scripts.json'), 'utf8') };
    if (spatial) files['spatial.json'] = fs.readFileSync(path.join(tmp, 'spatial.json'), 'utf8');
    log(`[flow] ${pkg} bake ${bake} (${lowered.data.kind}, ${lowered.data.targetDevice})`);

    const known = await api(o, 'GET', `/api/apps/${pkg}/bakes/${bake}?channel=${encodeURIComponent(channel)}`, { push: true });
    let apk = known.apk;
    let built = null;
    if (o['content-only'] && !apk) fail('--content-only: the server has no APK with this bake (scenes, UI, assets or the engine changed)', 4);
    if (!apk || o['force-apk']) {
      log(apk ? '[flow] --force-apk: building anyway' : '[flow] no APK with this bake on the server: building one (Unity) …');
      const args = ['build', projectDir, ...(o.out ? ['--out', o.out] : []), ...(o.dev ? ['--dev'] : []), ...(o.clean ? ['--clean'] : [])];
      const b = await arsist(o, args);
      if (!b.data.ok || !b.data.apk) fail(`arsist build failed: ${b.data.error || (b.data.errors ?? []).join('; ') || `exit ${b.code}`}`);
      built = b.data.apk;
      apk = await uploadApkFile(o, pkg, built, { name, version, channel, bake, note: o.note });
      log(`[flow] uploaded APK ${apk.sha256.slice(0, 12)} (${(apk.size / 1048576).toFixed(1)} MB)`);
    } else if (!apk.channels.includes(channel)) {
      // 同じ bake の APK が別のチャンネルにだけある: このチャンネルにも出す
      apk = await api(o, 'POST', `/api/apps/${pkg}/promote`, { push: true, body: JSON.stringify({ sha256: apk.sha256, channel }), headers: { 'content-type': 'application/json' } });
    }
    const content = await api(o, 'POST', `/api/apps/${pkg}/content`, {
      push: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bake, channel, note: o.note || '', files }),
    });
    const mode = built ? 'apk+content' : 'content';
    say(built
      ? `pushed ${pkg} → ${channel}: new APK ${apk.sha256.slice(0, 12)} + content ${content.id} (devices install the APK from ArsistFlow)`
      : `pushed ${pkg} → ${channel}: content ${content.id}${content.unchanged ? ' (unchanged)' : ''} — no reinstall needed, apps pick it up on next start`);
    return { ok: true, mode, package: pkg, channel, bake, apk: { sha256: apk.sha256, version: apk.version }, content: { id: content.id, unchanged: !!content.unchanged }, ...(built ? { builtApk: built } : {}) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function uploadApkFile(o, pkg, file, { name, version, channel, bake, note }) {
  const st = fs.statSync(file);
  const q = new URLSearchParams({ channel: channel || 'main', ...(name ? { name } : {}), ...(version ? { version } : {}), ...(bake ? { bake } : {}), ...(note ? { note } : {}) });
  return api(o, 'POST', `/api/apps/${pkg}/apk?${q}`, {
    push: true,
    headers: { 'content-type': 'application/vnd.android.package-archive', 'content-length': String(st.size) },
    body: fs.createReadStream(file),
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, options: o } = parseArgs(rest);
  jsonMode = !!o.json;
  if (!cmd || cmd === 'help' || o.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(1, 22).map((l) => l.slice(3)).join('\n'));
    return null;
  }
  switch (cmd) {
    case 'push':
      return push(o, positional[0]);
    case 'bake': {
      if (!positional[0]) fail('usage: flow bake <project dir>', 2);
      const projectDir = path.resolve(positional[0]);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'arsist-flow-'));
      try {
        const lowered = await arsist(o, ['lower', projectDir, '--out', tmp]);
        if (!lowered.data.ok) fail(`arsist lower failed:\n  ${(lowered.data.errors ?? [lowered.data.error]).join('\n  ')}`, 3);
        const { bake, manifest } = computeBake({ lowered: lowered.data, loweredDir: tmp, projectDir, arsistRoot: arsistDir(o), extFolders: o['ext-folder'].map((f) => path.resolve(f)), device: o.device });
        const pkg = manifest.build?.packageName || manifest.buildSettings?.packageName;
        say(bake);
        return { ok: true, package: pkg, bake, kind: lowered.data.kind, targetDevice: lowered.data.targetDevice };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    case 'apps': {
      const r = await api(o, 'GET', `/api/apps?channel=${encodeURIComponent(o.channel || 'main')}`);
      for (const a of r.apps) say(`${a.id.padEnd(36)} ${String(a.latest.version || '').padEnd(10)} ${a.latest.uploadedAt.slice(0, 16)}  ${a.name}${a.content ? `  content ${a.content.id}` : ''}`);
      return r;
    }
    case 'status': {
      if (!positional[0]) fail('usage: flow status <package>', 2);
      const r = await api(o, 'GET', `/api/apps/${positional[0]}`);
      say(`${r.name} (${r.id})`);
      for (const a of r.apks) say(`  APK ${a.sha256.slice(0, 12)} ${String(a.version).padEnd(8)} [${a.channels.join(',')}] bake ${String(a.bake).slice(0, 12)} ${a.uploadedAt.slice(0, 16)} ${a.note || ''}`);
      for (const c of r.contents) say(`  content ${c.id} [${c.channel}] bake ${c.bake.slice(0, 12)} ${c.files.join(',')} ${c.note || ''}`);
      for (const [id, d] of Object.entries(r.devices ?? {})) say(`  device ${id.slice(0, 12)} ${d.model} ${d.name} apk ${String(d.apk).slice(0, 12)} content ${d.content || '-'} seen ${d.seenAt.slice(0, 16)}`);
      return r;
    }
    case 'upload-apk': {
      const [pkg, file] = positional;
      if (!pkg || !file) fail('usage: flow upload-apk <package> <file.apk> [--name N] [--version V] [--channel C]', 2);
      const r = await uploadApkFile(o, pkg, path.resolve(file), { name: o.name, version: o.version, channel: o.channel, bake: o.bake, note: o.note });
      say(`uploaded ${pkg} ${r.sha256.slice(0, 12)} → ${r.channels.join(',')}`);
      return r;
    }
    case 'promote': {
      const [pkg, sha] = positional;
      if (!pkg || !sha || !o.channel) fail('usage: flow promote <package> <sha256> --channel main', 2);
      const r = await api(o, 'POST', `/api/apps/${pkg}/promote`, { push: true, body: JSON.stringify({ sha256: sha, channel: o.channel }), headers: { 'content-type': 'application/json' } });
      say(`${pkg} ${sha.slice(0, 12)} → ${r.channels.join(',')}`);
      return r;
    }
    default:
      fail(`unknown command: ${cmd} (push, bake, apps, status, upload-apk, promote)`, 2);
  }
  return null;
}

main().then((r) => {
  if (jsonMode && r) console.log(JSON.stringify(r, null, 2));
}).catch((e) => {
  if (jsonMode) console.log(JSON.stringify({ ok: false, error: e.message }, null, 2));
  else log(`flow: ${e.message}`);
  process.exit(e instanceof FlowError ? e.code : 1);
});
