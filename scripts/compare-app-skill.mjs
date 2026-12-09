// 開発用: アプリ（CDP 経由）とスキルのサーバで、同じフォルダに対する応答を突き合わせる。
//   node scripts/compare-app-skill.mjs <アプリのタブ番号> <スキルのサーバの URL>
// 両者は同じ元から取った「別々のコピー」を開いていること（どちらも開いた MD の JSON を書き戻すため）。
// 比べるもの: /api/docs、各 MD の /api/state、本文の HTML（画像 URL の形の違いだけは揃えてから比べる）
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [tab, base] = process.argv.slice(2);
const cdp = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cdp.mjs');
const app = (expr) => JSON.parse(execFileSync(process.execPath, [cdp, 'eval', expr], { encoding: 'utf8', maxBuffer: 1 << 28 }));

const strip = (o) => JSON.parse(JSON.stringify(o).replace(/"updated":"[^"]*"/g, '"updated":"*"'));
const bodyOf = (html) => [...html.matchAll(/<section class="blk"[\s\S]*?<\/section>/g)].map((m) => m[0]).join('\n');
const sameMedia = (html) => html.replace(/http:\/\/mdr\.localhost\/\d+\//g, '/media/');

const S = `window.mdr.stores.get('${tab}')`;
const call = (p) => `${S}.handle(new URL('http://x${p}'), 'GET').then(([s, b]) => ({ s, b }))`;

const appDocs = app(call('/api/docs'));
const skillDocs = await (await fetch(base + '/api/docs')).json();
let ng = 0;
const check = (label, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  if (!ok) { ng++; console.log(`✖ ${label}\n  app:   ${JSON.stringify(a).slice(0, 400)}\n  skill: ${JSON.stringify(b).slice(0, 400)}`); }
  return ok;
};
check('/api/docs の一覧', appDocs.b.docs.map((d) => d.rel), skillDocs.docs.map((d) => d.rel));

let n = 0;
for (const d of skillDocs.docs) {
  const q = `?doc=${encodeURIComponent(d.rel)}`;
  const sState = await (await fetch(base + '/api/state' + q)).json();
  const sHtml = bodyOf(await (await fetch(base + '/' + q)).text());
  const aState = app(call('/api/state' + q)).b;
  const aHtml = sameMedia(app(`${S}.renderBody(${JSON.stringify(d.rel)})`));
  const okS = check(`state: ${d.rel}`, strip({ ...aState, version: 0 }), strip({ ...sState, version: 0 }));
  const okH = check(`本文: ${d.rel}`, aHtml, sHtml);
  if (okS && okH) n++;
}
// 件数は開いた後で揃う（開いていないファイルは JSON を数えるだけなので、書き戻し前後で変わらない）
const appDocs2 = app(call('/api/docs'));
const skillDocs2 = await (await fetch(base + '/api/docs')).json();
check('/api/docs の件数', appDocs2.b.docs, skillDocs2.docs);
console.log(`${n}/${skillDocs.docs.length} files identical, ${ng} mismatches`);
process.exitCode = ng ? 1 : 0;
