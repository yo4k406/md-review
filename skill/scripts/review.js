'use strict';
/**
 * md-review — マークダウンをブラウザでレビューするためのローカルサーバ。
 *   node review.js <ファイル or フォルダ> [ポート] [--browser]
 *   デスクトップ版アプリ（../bin/md-review.exe か MD_REVIEW_APP）があればアプリで開く。--browser でブラウザに固定。
 * マークダウンは読むだけ。指摘は <md と同じ場所>/.review/<名前>.comments.json に貯まる。
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// core/ はデスクトップ版と共通。ソースは C:\Dev\md-review（skill/ と core/）が正で、npm run publish-skill で発行する（ここでは直さない）
const { ReviewStore, LIST_LIMIT } = require('./core/review-store.js');
const { encodePath } = require('./core/render.js');
const { kindOf, isReviewable, commentsName } = require('./core/kinds.js');

/** 既定のアプリで開く（Word・Excel・draw.io・画像）。テストでは MD_REVIEW_NO_OPEN=1 で開いたことにするだけ */
function openWithDefaultApp(abs) {
  if (process.env.MD_REVIEW_NO_OPEN) return console.log(`[既定のアプリで開く] ${abs}`);
  const { spawn } = require('node:child_process');
  const [cmd, args] =
    process.platform === 'win32' ? ['explorer.exe', [abs]] : process.platform === 'darwin' ? ['open', [abs]] : ['xdg-open', [abs]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

/** エクスプローラーで、そのファイルを選んだ状態でフォルダを開く（ファイル自体は開かない。実行もしない） */
function revealInExplorer(abs) {
  if (process.env.MD_REVIEW_NO_OPEN) return console.log(`[場所を開く] ${abs}`);
  const { spawn } = require('node:child_process');
  if (process.platform === 'win32') {
    // explorer は /select,"<パス>" の形でないと、空白を含むパスを正しく受け取れない（Windows のパスに " は使えない）
    spawn('explorer.exe', [`/select,"${abs}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [path.dirname(abs)], { detached: true, stdio: 'ignore' }).unref();
  }
}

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
/* Word・Excel・draw.io などのファイルを直接渡されたら、レビュー画面には出せないので既定のアプリで開いて終わる */
{
  const t = path.resolve(POS[0] || '.');
  if (fs.existsSync(t) && fs.statSync(t).isFile()) {
    if (kindOf(t) === 'external') {
      openWithDefaultApp(t);
      console.log(`\n  既定のアプリで開きました: ${t}\n`);
      process.exit(0);
    }
    if (!isReviewable(t)) {
      console.error(`レビューできるファイル（MD・テキスト・画像）ではありません: ${t}`);
      process.exit(1);
    }
  }
}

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

/* ---------- marked・mermaid ----------
 * 発行したスキルでは scripts/vendor/ に入っている（アプリと同じもの。node_modules は要らない）。
 * リポジトリの中で直接動かすときは、リポジトリの node_modules から読む。 */
const VENDOR = path.join(__dirname, 'vendor');
const REPO_NM = path.resolve(__dirname, '..', '..', 'node_modules');

const marked = (() => {
  for (const p of [path.join(VENDOR, 'marked.esm.js'), path.join(REPO_NM, 'marked')]) {
    if (!fs.existsSync(p)) continue;
    try { return require(p).marked; } catch { /* 次を試す */ }
  }
  console.error('marked が見つかりません。スキルを発行し直してください（リポジトリで npm run publish-skill）');
  process.exit(1);
})();
marked.setOptions({ mangle: false, headerIds: false });

/* mermaid 11 は単一バンドルを廃止し、ESM エントリ + 遅延 import されるチャンク群になっている。
 * そのためフォルダをまるごと静的配信し、ブラウザ側から ESM として読む。
 * 見つからなくてもレビューは動く（図の代わりに案内が出るだけ）。 */
const mermaidDir = (() => {
  for (const d of [path.join(VENDOR, 'mermaid'), path.join(REPO_NM, 'mermaid', 'dist')]) {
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
      else if (kindOf(e.name)) out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  })(root);
  return out.sort((a, b) => a.localeCompare(b, 'ja'));
}

/* 「すべて表示」で見ないフォルダ。'.' で始まるもの（.git・.review など）も常に飛ばす（アプリの files.rs と同じ） */
const SKIP_ALL = new Set(['node_modules', 'review']);

/** 「すべて表示」の一覧。表に無いファイルと、空のフォルダ（出すものが1つも無いフォルダ）も集める */
function listAll() {
  const l = { files: [], dirs: [], truncated: false };
  const rel = (full) => path.relative(root, full).split(path.sep).join('/');
  (function walk(dir) {
    let any = false;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (l.files.length + l.dirs.length >= LIST_LIMIT) { l.truncated = true; return true; }
      if (e.name.startsWith('.') || SKIP_ALL.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!walk(full)) l.dirs.push(rel(full));
      } else l.files.push(rel(full));
      any = true;
    }
    return any;
  })(root);
  return l;
}

/* 指摘ファイルは MD と同じ階層の .review/ に置く（'.' 始まりなので走査の対象にもならない）。
 * 以前は review/ に置いていた。そちらにしか無ければそちらを読み、書くときに .review/ へ移して review/ 側を消す。 */
const jsonIn = (rel, dir) => {
  const abs = path.join(root, rel);
  return path.join(path.dirname(abs), dir, commentsName(path.basename(abs)));
};
const jsonPathFor = (rel) => jsonIn(rel, '.review');
/** いま読むべき指摘ファイル（.review か、以前の review） */
const jsonCurrent = (rel) => {
  const p = jsonPathFor(rel);
  if (fs.existsSync(p)) return p;
  const old = jsonIn(rel, 'review');
  return fs.existsSync(old) ? old : p;
};
/** 以前の review にあった指摘ファイルを消す。空になった review フォルダも消す */
function dropLegacy(old) {
  try { fs.unlinkSync(old); } catch { /* 既に無い */ }
  try { fs.rmdirSync(path.dirname(old)); } catch { /* 空でなければ残す */ }
}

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

/* ---------- 指摘の管理（core/review-store.js。デスクトップ版と共通） ----------
 * ここで決めるのはファイルの扱い（fs）と、この画面での URL の形だけ。 */
const statOf = (p) => (fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0);
const io = {
  listDocs: (all) => (all ? listAll() : listDocs()),
  readMd: (rel) => {
    const abs = path.join(root, rel);
    const buf = fs.readFileSync(abs);
    let text;
    if (kindOf(rel) === 'text') {
      // テキストは Shift_JIS のことがある。UTF-8 として読めなければ Shift_JIS として読む（BOM は残す。分割の側で落とす）
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); }
      catch { text = new TextDecoder('shift_jis').decode(buf); }
    } else text = buf.toString('utf8');
    return { text, mtime: fs.statSync(abs).mtimeMs };
  },
  readComments: (rels) =>
    rels.filter((rel) => fs.existsSync(jsonCurrent(rel))).map((rel) => {
      const p = jsonCurrent(rel);
      return { rel, text: fs.readFileSync(p, 'utf8'), mtime: fs.statSync(p).mtimeMs };
    }),
  // 最後に読んだときの更新時刻（expect）と今が違えば書かない。Claude が JSON を直している最中に上書きしないため
  writeComments: (rel, text, expect) => {
    const p = jsonPathFor(rel);
    const cur = jsonCurrent(rel);
    if (statOf(cur) !== expect) return { ok: false, mtime: statOf(cur) };
    if (text === null) {
      if (fs.existsSync(cur)) fs.unlinkSync(cur); // 開いただけのファイルに空JSONを散らかさない
      if (cur !== p) dropLegacy(cur);
      return { ok: true, mtime: 0 };
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
    if (cur !== p) dropLegacy(cur);
    return { ok: true, mtime: statOf(p) };
  },
  statDocs: (rels) =>
    rels.map((rel) => {
      const md = path.join(root, rel);
      return { rel, md_mtime: fs.existsSync(md) ? fs.statSync(md).mtimeMs : null, json_mtime: statOf(jsonCurrent(rel)) };
    }),
  // 一覧に載っているもの（store が確かめる）だけが来る。念のため対象フォルダの外は断る
  openFile: (rel) => {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep) || !fs.existsSync(abs)) throw new Error(`開けません: ${rel}`);
    openWithDefaultApp(abs);
  },
  revealFile: (rel) => {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep) || !fs.existsSync(abs)) throw new Error(`開けません: ${rel}`);
    revealInExplorer(abs);
  },
};

/* MD と指摘ファイルを 800ms ごとに確かめる。変わっていれば読み直す（中で更新時刻を比べる） */
function watch(rel) {
  const check = () => store.refresh([rel]).catch((e) => console.error(e));
  fs.watchFile(path.join(root, rel), { interval: 800 }, check);
  fs.watchFile(jsonPathFor(rel), { interval: 800 }, check);
  fs.watchFile(jsonIn(rel, 'review'), { interval: 800 }, check); // 以前の置き場所（移す前）
}

/* ---------- HTML ---------- */
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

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

const store = new ReviewStore({
  root,
  firstDoc,
  io,
  marked,
  mediaUrl: (rel) => MEDIA_BASE + encodePath(rel),
  docUrl: (rel, hash) => `/?doc=${encodeURIComponent(rel)}${hash}`,
  mermaid: MERMAID_ENTRY,
  onOpen: watch,
});
const templates = () => ({ html: read('templates/review.html'), css: read('templates/review.css'), js: read('templates/review.client.js') });

/* ---------- サーバ ---------- */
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

  // 一覧は毎回作り直す（ファイルの追加・削除を拾う。監視はしていない）
  store.onTreeChanged();

  if (url.pathname === '/' && req.method === 'GET') {
    return (async () => {
      const rel = url.searchParams.get('doc');
      const pick = (await store.canShow(rel)) ? rel : await store.defaultDoc();
      const html = pick
        ? await store.renderPage(pick, templates())
        : '<p style="font-family:sans-serif;padding:40px">開けるファイル（MD・テキスト・画像）が見つかりません</p>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    })().catch((e) => fail(res, e));
  }

  if (url.pathname.startsWith('/api/')) {
    return body(req, async (data) => {
      const [code, obj] = await store.handle(url, req.method, data);
      send(code, obj);
    }).catch((e) => fail(res, e));
  }

  res.writeHead(404).end('not found');
});

function fail(res, e) {
  console.error(e);
  if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(String(e && e.message));
}

/** 本文を読み終えてから cb(JSON) を呼ぶ。cb の Promise を返す */
function body(req, cb) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (d) => (buf += d));
    req.on('end', () => {
      let data;
      try { data = JSON.parse(buf || '{}'); } catch { data = {}; }
      Promise.resolve(cb(data)).then(resolve, reject);
    });
  });
}

/* ---------- 起動 ---------- */
claimLock();
const found = listDocs();
if (!found.some((r) => ['md', 'text', 'image'].includes(kindOf(r)))) {
  console.error(`${root} に開けるファイル（MD・テキスト・画像）がありません`);
  process.exit(1);
}

function start(port, left) {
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
    const nMd = found.filter((r) => kindOf(r) === 'md').length;
    console.log(`  対象:     ${root}（.md ${nMd} 件${found.length > nMd ? ` ／ ほか ${found.length - nMd} 件` : ''}）`);
    console.log(
      `  Mermaid:  ${mermaidDir ? '有効' : `無効（scripts/vendor/mermaid が見つかりません）`}`
    );
    console.log(`  止めるとき: ${stop}`);
    console.log(`             （手元のターミナルで動かしているなら Ctrl+C でも可）\n`);
  });
  server.listen(port);
}

// ファイルを渡されたときは、先に読み込んでから待ち受ける（最初の要求と読み込みを交差させない）
(firstDoc ? store.ensure(firstDoc) : Promise.resolve()).then(
  () => start(wantPort, 20),
  (e) => { console.error(e); process.exit(1); }
);
