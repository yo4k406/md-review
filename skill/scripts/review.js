'use strict';
/**
 * docair — マークダウンをブラウザでレビューするためのローカルサーバ。
 *   node review.js <ファイル or フォルダ> [ポート]
 *   ブラウザ版の専用。デスクトップ版アプリで開くときは Node を使わず、../bin/docair.exe --wait <対象> を直接呼ぶ。
 *   （以前の --browser は付けても無視する）
 * マークダウンは読むだけ。指摘は <md と同じ場所>/.review/<名前>.comments.json に貯まる。
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// core/ はデスクトップ版と共通。ソースは C:\Dev\md-review（skill/ と core/）が正で、npm run dist でプラグインに組み立てる（ここでは直さない）
const { ReviewStore, LIST_LIMIT } = require('./core/review-store.js');
const { encodePath } = require('./core/render.js');
const { kindOf, isReviewable, commentsName, aiName } = require('./core/kinds.js');

/** 既定のアプリで開く（Word・Excel・draw.io・画像）。テストでは DOCAIR_NO_OPEN=1 で開いたことにするだけ */
function openWithDefaultApp(abs) {
  if (process.env.DOCAIR_NO_OPEN) return console.log(`[既定のアプリで開く] ${abs}`);
  const { spawn } = require('node:child_process');
  const [cmd, args] =
    process.platform === 'win32' ? ['explorer.exe', [abs]] : process.platform === 'darwin' ? ['open', [abs]] : ['xdg-open', [abs]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

/** エクスプローラーで開く。ファイルは選んだ状態でその場所を（ファイル自体は開かない。実行もしない）、フォルダは中を開く */
function revealInExplorer(abs) {
  if (process.env.DOCAIR_NO_OPEN) return console.log(`[場所を開く] ${abs}`);
  const { spawn } = require('node:child_process');
  const isDir = fs.statSync(abs).isDirectory();
  if (process.platform === 'win32') {
    // explorer は /select,"<パス>" の形でないと、空白を含むパスを正しく受け取れない（Windows のパスに " は使えない）
    spawn('explorer.exe', [!isDir ? `/select,"${abs}"` : abs.endsWith('\\') ? abs : `"${abs}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [isDir ? abs : path.dirname(abs)], { detached: true, stdio: 'ignore' }).unref();
  }
}

/* ---------- 引数 ---------- */
const POS = process.argv.slice(2).filter((a) => a !== '--browser'); // --browser は以前の呼び方。今は付けなくてもブラウザで開く

const lockFileOf = (dir) =>
  path.join(os.tmpdir(), `docair-${crypto.createHash('sha1').update(dir.toLowerCase()).digest('hex').slice(0, 10)}.lock`);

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
  console.error('marked が見つかりません。プラグインを入れ直してください（リポジトリで npm run dist → npm run publish-plugin）');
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

/* 「すべて表示」で見ないフォルダ。ほかの '.' で始まるもの（.env・.claude など）は出す（アプリの files.rs と同じ） */
const SKIP_ALL = new Set(['node_modules', '.git', '.review']);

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
      if (SKIP_ALL.has(e.name)) continue;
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
/** 開いたフォルダ全体（空の名前。仕様書 §13）は、root にある「.folder.md」というファイルとみなす → root の .review/.folder.comments.json */
const virt = (rel) => (rel === '' ? '.folder.md' : rel);
const jsonIn = (rel, dir) => {
  const abs = path.join(root, virt(rel));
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
/** AIが書くもの（要約と提案）。.review/ にだけ置く（以前の review/ は見ない） */
const aiPathFor = (rel) => {
  const abs = path.join(root, virt(rel));
  return path.join(path.dirname(abs), '.review', aiName(path.basename(abs)));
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
/** 一時的なロック（OneDrive の同期、ほかのアプリが使用中）で失敗したら、少し待ってやり直す。無いファイルはすぐ投げる */
function retryIo(fn) {
  for (let n = 1; ; n++) {
    try { return fn(); } catch (e) {
      if (n >= 10 || e.code === 'ENOENT') throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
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
      return { rel, text: retryIo(() => fs.readFileSync(p, 'utf8')), mtime: fs.statSync(p).mtimeMs };
    }),
  // 最後に読んだときの更新時刻（expect）と今が違えば書かない。Claude が JSON を直している最中に上書きしないため
  writeComments: (rel, text, expect) => {
    const p = jsonPathFor(rel);
    const cur = jsonCurrent(rel);
    if (statOf(cur) !== expect) return { ok: false, mtime: statOf(cur) };
    if (text === null) {
      if (fs.existsSync(cur)) retryIo(() => fs.unlinkSync(cur)); // 開いただけのファイルに空JSONを散らかさない
      if (cur !== p) dropLegacy(cur);
      return { ok: true, mtime: 0 };
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    retryIo(() => fs.writeFileSync(p, text, 'utf8'));
    if (cur !== p) dropLegacy(cur);
    return { ok: true, mtime: statOf(p) };
  },
  statDocs: (rels) =>
    rels.map((rel) => {
      const md = path.join(root, rel);
      // フォルダ全体には本文が無い。「消えた」とみなされないよう、変わらない値を返す
      const mdMtime = rel === '' ? 1 : fs.existsSync(md) ? fs.statSync(md).mtimeMs : null;
      return { rel, md_mtime: mdMtime, json_mtime: statOf(jsonCurrent(rel)), ai_mtime: statOf(aiPathFor(rel)) };
    }),
  readAi: (rel) => {
    const p = aiPathFor(rel);
    if (!fs.existsSync(p)) return null;
    return { text: retryIo(() => fs.readFileSync(p, 'utf8')), mtime: fs.statSync(p).mtimeMs };
  },
  readAiMany: (rels) =>
    rels.filter((rel) => fs.existsSync(aiPathFor(rel))).flatMap((rel) => {
      try { const p = aiPathFor(rel); return [{ rel, text: fs.readFileSync(p, 'utf8'), mtime: fs.statSync(p).mtimeMs }]; }
      catch { return []; } // 件数用。読めなければ飛ばす
    }),
  // writeComments と同じ条件付きの書き込み（Claude が下見で書いている最中に上書きしないため）
  writeAi: (rel, text, expect) => {
    const p = aiPathFor(rel);
    if (statOf(p) !== expect) return { ok: false, mtime: statOf(p) };
    if (text === null) {
      if (fs.existsSync(p)) retryIo(() => fs.unlinkSync(p));
      return { ok: true, mtime: 0 };
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    retryIo(() => fs.writeFileSync(p, text, 'utf8'));
    return { ok: true, mtime: statOf(p) };
  },
  // 一覧に載っているもの（store が確かめる）だけが来る。念のため対象フォルダの外は断る
  openFile: (rel) => {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep) || !fs.existsSync(abs)) throw new Error(`開けません: ${rel}`);
    openWithDefaultApp(abs);
  },
  revealFile: (rel) => {
    const abs = path.resolve(root, rel); // 空の名前は root
    if ((rel && !abs.startsWith(root + path.sep)) || !fs.existsSync(abs)) throw new Error(`開けません: ${rel}`);
    revealInExplorer(abs);
  },
  // 下見の観点（仕様書 §14.2）。ブラウザ版は Claude Code を起動しない（runClaude が無い）ので、依頼文のコピーになる
  readViewpoints: () => {
    try { return fs.readFileSync(path.join(root, '.review', '観点.md'), 'utf8').replace(/^﻿/, ''); } catch { return null; }
  },
  defaultViewpoints: () => fs.readFileSync(path.join(__dirname, 'core', 'viewpoints.md'), 'utf8'),
};

/* MD と指摘ファイルを 800ms ごとに確かめる。変わっていれば読み直す（中で更新時刻を比べる） */
function watch(rel) {
  const check = () => store.refresh([rel]).catch((e) => console.error(e));
  if (rel !== '') fs.watchFile(path.join(root, rel), { interval: 800 }, check); // フォルダ全体には本文が無い
  fs.watchFile(jsonPathFor(rel), { interval: 800 }, check);
  fs.watchFile(jsonIn(rel, 'review'), { interval: 800 }, check); // 以前の置き場所（移す前）
  fs.watchFile(aiPathFor(rel), { interval: 800 }, check); // AIの要約と提案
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
  single: !!firstDoc,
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
      const html = pick != null // 空の名前はフォルダ全体（仕様書 §13）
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
