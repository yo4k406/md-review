'use strict';
/**
 * md-review — マークダウンをブラウザでレビューするためのローカルサーバ。
 *   node review.js <ファイル or フォルダ> [ポート] [--browser]
 *   デスクトップ版アプリ（../bin/md-review.exe か MD_REVIEW_APP）があればアプリで開く。--browser でブラウザに固定。
 * マークダウンは読むだけ。指摘は <md と同じ場所>/review/<名前>.comments.json に貯まる。
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// core/ はデスクトップ版と共通。ソースは C:\Dev\md-review（skill/ と core/）が正で、npm run publish-skill で発行する（ここでは直さない）
const { splitBlocks, relink } = require('./core/blocks.js');
const { renderBody: renderBlocks, encodePath } = require('./core/render.js');

/* ---------- 引数 ---------- */
const FORCE_BROWSER = process.argv.includes('--browser');
const POS = process.argv.slice(2).filter((a) => a !== '--browser');

const lockFileOf = (dir) =>
  path.join(os.tmpdir(), `md-review-${crypto.createHash('sha1').update(dir.toLowerCase()).digest('hex').slice(0, 10)}.lock`);

/** ロックを持つプロセスが生きていれば、その中身を返す */
function liveLock(file) {
  try {
    const l = JSON.parse(fs.readFileSync(file, 'utf8'));
    try { process.kill(l.pid, 0); return l; } catch (e) { return e.code === 'EPERM' ? l : null; } // EPERM は権限がないだけ＝生存
  } catch { return null; }
}

/* ---------- デスクトップ版アプリで開く ----------
 * アプリ（md-review.exe）があれば、サーバは立てずにアプリへ渡して終わる。
 * アプリが起動中なら、そのウィンドウの新しいタブで開く（同じ対象が開いていればそのタブに切り替わる）。
 * アプリが見つからない／Windows 以外／--browser 指定のときは、これまでどおりブラウザ用のサーバを立てる。 */
const APP_EXE = process.env.MD_REVIEW_APP || path.resolve(__dirname, '..', 'bin', 'md-review.exe');
if (process.platform === 'win32' && !FORCE_BROWSER && fs.existsSync(APP_EXE)) {
  const { spawn } = require('node:child_process');
  const target = path.resolve(POS[0] || '.');
  if (!fs.existsSync(target)) {
    console.error(`見つかりません: ${target}`);
    process.exit(1);
  }
  const root = fs.statSync(target).isDirectory() ? target : path.dirname(target);
  const lockFile = lockFileOf(root);
  const before = liveLock(lockFile);
  if (before && before.port !== 0) {
    console.error(`\n  このフォルダはブラウザ版のレビュー画面で開かれています。`);
    console.error(`    URL: http://localhost:${before.port}   PID: ${before.pid}`);
    console.error(`  二重に開くと指摘ファイルを奪い合って消えるので、そちらを使うか、止めてから開き直してください。`);
    console.error(`  止めるなら:  Stop-Process -Id ${before.pid} -Force\n`);
    process.exit(1);
  }
  spawn(APP_EXE, [target], { detached: true, stdio: 'ignore', windowsHide: false }).unref();

  // アプリがこのフォルダのロックを取るのを待って、開けたかを確かめる（最大 5 秒）
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  let opened = null;
  for (let i = 0; i < 25 && !opened; i++) {
    sleep(200);
    const l = liveLock(lockFile);
    if (l && l.port === 0) opened = l;
  }
  if (opened) {
    console.log(`\n  デスクトップ版アプリで開きました。`);
    console.log(`  対象:     ${target}`);
    console.log(`  アプリ:   ${APP_EXE}（PID ${opened.pid}）\n`);
    process.exit(0);
  }
  console.error(`\n  アプリに渡しましたが、開けたかを確認できませんでした。`);
  console.error(`  対象:     ${target}`);
  console.error(`  アプリの画面に赤いメッセージが出ていないか確認してください。`);
  console.error(`  ブラウザで開くなら --browser を付けて実行し直してください。\n`);
  process.exit(2);
}

/* ---------- marked（スキル配下 → 作業フォルダ の順に探す） ---------- */
const marked = (() => {
  for (const p of ['marked', path.join(process.cwd(), 'node_modules', 'marked')]) {
    try { return require(p).marked; } catch { /* 次を試す */ }
  }
  console.error('marked が見つかりません。次で入れてください:');
  console.error(`  npm install marked --prefix "${path.resolve(__dirname, '..')}"`);
  process.exit(1);
})();
marked.setOptions({ mangle: false, headerIds: false });

/* ---------- mermaid（任意。無ければコードブロックのまま出す） ----------
 * mermaid 11 は単一バンドルを廃止し、ESM エントリ + 遅延 import されるチャンク群になっている。
 * そのため dist をまるごと静的配信し、ブラウザ側から ESM として読む。
 * 入れていなくてもレビューは動く（図の代わりに案内が出るだけ）。 */
const mermaidDir = (() => {
  for (const base of [path.resolve(__dirname, '..'), process.cwd()]) {
    const d = path.join(base, 'node_modules', 'mermaid', 'dist');
    if (fs.existsSync(path.join(d, 'mermaid.esm.min.mjs'))) return d;
  }
  return null;
})();
const MERMAID_BASE = '/vendor/mermaid/';
const MERMAID_ENTRY = mermaidDir ? MERMAID_BASE + 'mermaid.esm.min.mjs' : '';

/* ---------- 対象の決定 ---------- */
const target = path.resolve(POS[0] || '.');
const wantPort = Number(POS[1] || 5177);
if (!fs.existsSync(target)) {
  console.error(`見つかりません: ${target}`);
  process.exit(1);
}
const isDir = fs.statSync(target).isDirectory();
const root = isDir ? target : path.dirname(target);
const firstDoc = isDir ? null : path.basename(target);

const SKIP = new Set(['node_modules', '.git', '.claude', 'review', 'outputs', 'dist', 'build']);

function listDocs() {
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.md$/i.test(e.name)) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  })(root);
  return out.sort((a, b) => a.localeCompare(b, 'ja'));
}

const jsonPathFor = (rel) => {
  const abs = path.join(root, rel);
  return path.join(path.dirname(abs), 'review', path.basename(abs).replace(/\.md$/i, '') + '.comments.json');
};

/* ---------- 二重起動の防止 ----------
 * 同じフォルダに2台立てると、それぞれが持つ指摘でファイルを上書きし合って消える。
 * ロックはユーザーのフォルダを汚さないよう temp に置く。 */
const lockPath = lockFileOf(root);

function claimLock() {
  if (fs.existsSync(lockPath)) {
    let live = null;
    try {
      const l = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      process.kill(l.pid, 0); // 例外が出なければ生きている
      live = l;
    } catch (e) {
      if (e.code === 'EPERM') live = JSON.parse(fs.readFileSync(lockPath, 'utf8')); // 権限がないだけ＝生存
    }
    if (live && live.port === 0) {
      console.error(`\n  このフォルダはデスクトップ版アプリで開かれています（PID ${live.pid}）。`);
      console.error(`  二重に開くと指摘ファイルを奪い合って消えるので、アプリのほうを使うか、アプリでそのタブを閉じてから開き直してください。\n`);
      process.exit(1);
    }
    if (live) {
      console.error(`\n  このフォルダのレビューは既に起動しています。`);
      console.error(`    URL: http://localhost:${live.port}   PID: ${live.pid}`);
      console.error(`  二重に立てると指摘ファイルを奪い合って消えるので、そちらを開いてください。`);
      console.error(`  止めるなら:  Stop-Process -Id ${live.pid} -Force\n`);
      process.exit(1);
    }
    fs.unlinkSync(lockPath); // 前回の落ち残り
  }
}

function writeLock(port) {
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port, root, started: new Date().toISOString() }));
  const release = () => { try { fs.unlinkSync(lockPath); } catch { /* 既に消えている */ } };
  process.on('exit', release);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
}

/* ---------- ドキュメントごとの状態 ---------- */
const docs = new Map(); // rel -> {blocks, comments, version, mtime, jsonMtime}

function loadComments(rel) {
  const p = jsonPathFor(rel);
  if (!fs.existsSync(p)) return [];
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(j) ? j : j.comments || [];
  } catch (e) {
    console.error(`${rel}: comments.json を読めません — ${e.message}`);
    return [];
  }
}

function saveComments(rel) {
  const d = docs.get(rel);
  const p = jsonPathFor(rel);
  if (!d.comments.length) {
    if (fs.existsSync(p)) fs.unlinkSync(p); // 開いただけのファイルに空JSONを散らかさない
    d.jsonMtime = 0;
    return;
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const payload = {
    source: rel,
    updated: new Date().toISOString(),
    comments: d.comments.map(({ match, blockIndex, ...c }) => c),
  };
  fs.writeFileSync(p, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  d.jsonMtime = fs.statSync(p).mtimeMs; // 自分の書き込みを外部変更と誤認しないため
}

function rebuild(rel, reason) {
  const abs = path.join(root, rel);
  const d = docs.get(rel) || { version: 0 };
  d.blocks = splitBlocks(fs.readFileSync(abs, 'utf8'));
  d.comments = relink(d.comments?.length ? d.comments : loadComments(rel), d.blocks);
  d.version = (d.version || 0) + 1;
  d.mtime = fs.statSync(abs).mtimeMs;
  docs.set(rel, d);
  saveComments(rel);
  watch(rel);

  const tally = d.comments.reduce((a, c) => ((a[c.match.how] = (a[c.match.how] || 0) + 1), a), {});
  console.log(
    `[${reason}] ${rel} — ブロック ${d.blocks.length} / 指摘 ${d.comments.length}` +
      (d.comments.length ? ` ${JSON.stringify(tally)}` : '')
  );
}

function reloadComments(rel) {
  const d = docs.get(rel);
  d.comments = relink(loadComments(rel), d.blocks);
  d.version++;
  d.jsonMtime = fs.existsSync(jsonPathFor(rel)) ? fs.statSync(jsonPathFor(rel)).mtimeMs : 0;
  console.log(`[指摘の外部更新] ${rel} — ${d.comments.length} 件を読み直しました`);
}

const watched = new Set();
function watch(rel) {
  if (watched.has(rel)) return;
  watched.add(rel);
  fs.watchFile(path.join(root, rel), { interval: 800 }, (cur) => {
    if (cur.mtimeMs !== docs.get(rel)?.mtime) rebuild(rel, 'MD更新');
  });
  fs.watchFile(jsonPathFor(rel), { interval: 800 }, (cur) => {
    if (cur.mtimeMs && cur.mtimeMs !== docs.get(rel)?.jsonMtime) reloadComments(rel);
  });
}

function ensure(rel) {
  if (!docs.has(rel)) rebuild(rel, '読み込み');
  return docs.get(rel);
}

/** 一覧用。開いていないファイルは JSON を数えるだけで済ませる */
function docIndex() {
  return listDocs().map((rel) => {
    const cs = docs.has(rel) ? docs.get(rel).comments : loadComments(rel);
    return {
      rel,
      dir: path.dirname(rel) === '.' ? '' : path.dirname(rel),
      name: path.basename(rel),
      open: cs.filter((c) => c.status === 'open').length,
      total: cs.length,
    };
  });
}

/* ---------- HTML ---------- */
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- 画像 ----------
 * ページの URL は常に "/" なので、MD に書かれた相対パスをそのまま出すと
 * ブラウザはルート基準で取りに行ってしまい、必ず外れる（docs/img/x.png を /img/x.png と解釈する）。
 * そのため MD の位置を基準に解決して /media/<root からの相対パス> に書き換える。 */
const MEDIA_BASE = '/media/';
const IMG_EXT = /\.(png|jpe?g|gif|svg|webp|avif|bmp|ico)$/i;
const IMG_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon',
};

/* ---------- 本文の描画 ----------
 * 見出し id・画像パス・リンクの書き換えは core/render.js（デスクトップ版と共通）。
 * ここで決めるのは、この画面での URL の形だけ。 */
const mediaUrl = (rel) => MEDIA_BASE + encodePath(rel);
const docUrl = (rel, hash) => `/?doc=${encodeURIComponent(rel)}${hash}`;

function renderBody(rel) {
  return renderBlocks(ensure(rel).blocks, rel, { marked, known: new Set(listDocs()), mediaUrl, docUrl });
}

function renderPage(rel) {
  // 置換値に $ が含まれると特殊記号として解釈されるので必ず関数で返す。同じ印が複数あるので replaceAll
  const fill = (s, k, v) => s.replaceAll(k, () => v);
  let html = read('templates/review.html');
  html = fill(html, '{{TITLE}}', esc(path.basename(rel)));
  html = fill(html, '{{ROOT}}', esc(root));
  html = fill(html, '{{DOC}}', esc(rel));
  html = fill(html, '{{MERMAID}}', MERMAID_ENTRY);
  html = fill(html, '{{CSS}}', read('templates/review.css'));
  html = fill(html, '{{BODY}}', renderBody(rel));
  html = fill(html, '{{JS}}', read('templates/review.client.js'));
  return html;
}

/* ---------- サーバ ---------- */
function nextId(comments) {
  const n = comments.reduce((m, c) => Math.max(m, Number(String(c.id).replace(/\D/g, '')) || 0), 0);
  return `c-${String(n + 1).padStart(3, '0')}`;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  /* mermaid の静的配信。図 1 枚でもチャンクを何本も取りに来るので、
   * ファイル一覧の再帰走査（listDocs）より前で返してしまう。 */
  if (url.pathname.startsWith(MERMAID_BASE)) {
    if (!mermaidDir) return res.writeHead(404).end('mermaid not installed');
    const abs = path.resolve(mermaidDir, decodeURIComponent(url.pathname.slice(MERMAID_BASE.length)));
    // dist の外を指す参照（../ など）は拒否する
    if (!abs.startsWith(mermaidDir + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return res.writeHead(404).end('not found');
    }
    res.writeHead(200, {
      'Content-Type': /\.m?js$/.test(abs) ? 'text/javascript; charset=utf-8' : 'application/octet-stream',
      'Cache-Control': 'max-age=3600',
    });
    return fs.createReadStream(abs).pipe(res);
  }

  /* MD に貼られた画像の配信。渡されたフォルダの中だけ、拡張子が画像のものだけを返す。
   * MD は読むだけなので、ここも読み取りしかしない。 */
  if (url.pathname.startsWith(MEDIA_BASE)) {
    let relFile;
    try { relFile = decodeURIComponent(url.pathname.slice(MEDIA_BASE.length)); } catch { relFile = ''; }
    const abs = path.resolve(root, relFile);
    if (
      !abs.startsWith(root + path.sep) || // 対象フォルダの外は出さない
      !IMG_EXT.test(abs) ||               // 画像以外は出さない
      !fs.existsSync(abs) ||
      !fs.statSync(abs).isFile()
    ) {
      return res.writeHead(404).end('not found');
    }
    res.writeHead(200, {
      'Content-Type': IMG_MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'max-age=60',
      'X-Content-Type-Options': 'nosniff',
      // SVG は中にスクリプトを書けるので、単体で開かれても何も動かないようにしておく
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    });
    return fs.createReadStream(abs).pipe(res);
  }

  const all = listDocs();
  const rel = url.searchParams.get('doc');
  const valid = rel && all.includes(rel);

  if (url.pathname === '/' && req.method === 'GET') {
    const pick = valid ? rel : firstDoc && all.includes(firstDoc) ? firstDoc : all[0];
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(pick ? renderPage(pick) : '<p style="font-family:sans-serif;padding:40px">.md が見つかりません</p>');
  }

  if (url.pathname === '/api/docs') return send(200, { root, docs: docIndex() });

  if (!valid && url.pathname.startsWith('/api/')) return send(400, { error: 'doc を指定してください' });

  if (url.pathname === '/api/state' && req.method === 'GET') {
    const d = ensure(rel);
    return send(200, { version: d.version, comments: d.comments, blocks: d.blocks.length });
  }

  if (url.pathname === '/api/comments' && req.method === 'POST') {
    return body(req, (data) => {
      const d = ensure(rel);
      const b = d.blocks[data.blockIndex];
      if (!b) return send(400, { error: 'unknown block' });
      const c = {
        id: nextId(d.comments),
        body: String(data.body || '').trim(),
        quote: String(data.quote || '').trim() || null,
        status: 'open',
        created: new Date().toISOString(),
        anchor: { hash: b.hash, index: b.index, type: b.type, path: b.path, prevHash: b.prevHash, nextHash: b.nextHash, content: b.content },
      };
      d.comments.push({ ...c, blockIndex: b.index, match: { how: 'exact', score: 1 } });
      saveComments(rel);
      return send(200, c);
    });
  }

  const m = url.pathname.match(/^\/api\/comments\/([\w-]+)$/);
  if (m) {
    const d = ensure(rel);
    const c = d.comments.find((x) => x.id === m[1]);
    if (!c) return send(404, { error: 'not found' });
    if (req.method === 'DELETE') {
      d.comments = d.comments.filter((x) => x.id !== m[1]);
      saveComments(rel);
      return send(200, { ok: true });
    }
    if (req.method === 'PATCH') {
      return body(req, (data) => {
        for (const k of ['status', 'body', 'reply']) if (k in data) c[k] = data[k];
        c.updated = new Date().toISOString();
        saveComments(rel);
        return send(200, c);
      });
    }
  }

  res.writeHead(404).end('not found');
});

function body(req, cb) {
  let buf = '';
  req.on('data', (d) => (buf += d));
  req.on('end', () => {
    try { cb(JSON.parse(buf || '{}')); } catch { cb({}); }
  });
}

/* ---------- 起動 ---------- */
claimLock();
const found = listDocs();
if (!found.length) {
  console.error(`${root} に .md がありません`);
  process.exit(1);
}
if (firstDoc) ensure(firstDoc);

(function start(port, left) {
  // listen(port, cb) の cb は listening リスナーとして残り、リトライ時に古い分まで発火するので毎回外す
  server.removeAllListeners('error');
  server.removeAllListeners('listening');
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && left > 0) return start(port + 1, left - 1);
    console.error(e.message);
    process.exit(1);
  });
  server.once('listening', () => {
    writeLock(port);
    // バックグラウンドで起動されると Ctrl+C が届かないので、止め方を必ず出す
    const stop = process.platform === 'win32' ? `Stop-Process -Id ${process.pid} -Force` : `kill ${process.pid}`;
    console.log(`\n  レビュー: http://localhost:${port}`);
    console.log(`  対象:     ${root}（.md ${found.length} 件）`);
    console.log(
      `  Mermaid:  ${mermaidDir ? '有効' : `無効（npm install mermaid --prefix "${path.resolve(__dirname, '..')}"）`}`
    );
    console.log(`  止めるとき: ${stop}`);
    console.log(`             （手元のターミナルで動かしているなら Ctrl+C でも可）\n`);
  });
  server.listen(port);
})(wantPort, 20);
