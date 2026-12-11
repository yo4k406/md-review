// 旧版と新版のスキルのサーバを順に立て、同じフォルダに対する応答（HTML と API）が完全に一致することを確かめる。
//
// ※ サーバは MD を開いた時点で、紐づけ直したアンカーを comments.json に書き戻す（GET でも書く）。
//    元のフォルダを直接開くとユーザーの指摘ファイルが書き換わるので、必ず一時フォルダへコピーしてから開く。
//    旧版・新版それぞれに、元から取った別のコピーを渡す（片方の書き戻しがもう片方の入力にならないように）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OLD_SKILL, NEW_SKILL, targetDirs, hasOld } from './helpers.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-test-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

/** dir を一時フォルダへ複製する。フォルダ名は元と同じにする（応答に root 名が出るため） */
function copyOf(dir, tag) {
  const dst = path.join(TMP, tag, path.basename(dir));
  fs.cpSync(dir, dst, {
    recursive: true,
    filter: (src) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(src),
  });
  return dst;
}

/** 応答に出るコピー先の絶対パスを、元のパスに戻して比べる */
const unroot = (s, from) => s.split(from).join('<ROOT>').split(JSON.stringify(from).slice(1, -1)).join('<ROOT>');

function start(skill, dir, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(skill, 'scripts', 'review.js'), dir, String(port), '--browser'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`起動しません: ${err || out}`)); }, 15000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/http:\/\/localhost:(\d+)/);
      if (m) { clearTimeout(timer); resolve({ child, base: `http://localhost:${m[1]}` }); }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`終了しました (${code}): ${err || out}`)); });
  });
}

const stop = (child) => new Promise((r) => { child.removeAllListeners('exit'); child.on('exit', r); child.kill(); });

/** 強制終了したサーバはロックを片付けないので、こちらで消す（スキルと同じ場所・名前） */
const lockOf = (root) =>
  path.join(os.tmpdir(), `md-review-${crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 10)}.lock`);

async function snapshot(skill, dir, port) {
  const { child, base } = await start(skill, dir, port);
  try {
    const get = async (p) => {
      const r = await fetch(base + p);
      return unroot(`${r.status}\n${await r.text()}`, dir);
    };
    // 旧版は MD しか一覧に出さない。比べるのは MD だけにする（新版で足した kind と ai（AIの提案の件数）も落とす）
    const raw = await get('/api/docs');
    const [status, ...rest] = raw.split('\n');
    const index = JSON.parse(rest.join('\n'));
    const docs = index.docs.filter((d) => !d.kind || d.kind === 'md').map(({ kind, ai, ...d }) => d);
    const snap = { '/api/docs': `${status}\n${JSON.stringify({ ...index, docs })}` };
    for (const d of docs) {
      const q = `?doc=${encodeURIComponent(d.rel)}`;
      snap[`/${q}`] = await get(`/${q}`);
      snap[`/api/state${q}`] = await get(`/api/state${q}`);
    }
    snap['/'] = await get('/');
    return snap;
  } finally {
    await stop(child);
    fs.rmSync(lockOf(path.resolve(dir)), { force: true });
  }
}

/** 旧版のサーバに今の画面テンプレート（ui/）を持たせたコピー。
 *  ページには CSS などが埋め込まれるので、画面を直すたびに差が出る。比べたいのはサーバの処理だけなので、画面は揃える。
 *  リポジトリの中に置くので、marked などはリポジトリの node_modules から読まれる（旧版と同じ 18.0.9）。 */
function oldWithCurrentUi() {
  const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dst = path.join(repo, '.skill-stage-old');
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(path.join(OLD_SKILL, 'scripts'), path.join(dst, 'scripts'), { recursive: true });
  fs.cpSync(path.join(OLD_SKILL, 'package.json'), path.join(dst, 'package.json')); // 無いとリポジトリの "type": "module" が効いて CommonJS として読めない
  fs.cpSync(path.join(repo, 'ui'), path.join(dst, 'templates'), { recursive: true });
  return dst;
}

for (const [i, dir] of targetDirs().entries()) {
  test(`server: ${dir}`, { skip: !hasOld() && '旧版が見つかりません', timeout: 120000 }, async () => {
    const a = await snapshot(oldWithCurrentUi(), copyOf(dir, `old-${i}`), 5310 + i * 2);
    const b = await snapshot(NEW_SKILL, copyOf(dir, `new-${i}`), 5410 + i * 2);
    assert.deepEqual(Object.keys(b), Object.keys(a));
    // 書き戻しの時刻（updated）だけは実行ごとに違うので落とす
    const strip = (s) => s.replace(/"updated":"[^"]*"/g, '"updated":"*"');
    // 新版で足したもの（AIの下見。仕様書 §14）は旧版に無いので落としてから比べる：本文の「AI」の印と、/api/state の ai
    const dropAi = (s) =>
      s.replace(/\n  <span class="blk-ai"[^>]*>AI<\/span>/g, '').replace(/,"ai":\{"summary":null,"summaryable":(true|false),"proposals":\[\]\},"run":null\}$/, '}')
        .replace(/,"folder":\{"open":0,"total":0,"ai":0\}\}$/, '}'); // フォルダ全体の件数（仕様書 §13）
    for (const k of Object.keys(a)) assert.equal(strip(dropAi(b[k])), strip(a[k]), `応答が違います: ${k}`);
    console.log(`  ${Object.keys(a).length} responses identical`);
  });
}
