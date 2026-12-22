// ツリーに出すファイルの種類（core/kinds.js）と、テキスト・画像の扱い。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import { KINDS, kindOf, isReviewable, isOpenable, commentsName, sourceOfComments, aiName, sourceOfAi } from '../core/kinds.js';
import { splitTextBlocks, relink } from '../core/blocks.js';
import { ReviewStore } from '../core/review-store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('kinds: 拡張子から種類を決める（大文字も同じ）。表に無いものは null', () => {
  assert.equal(kindOf('a.md'), 'md');
  assert.equal(kindOf('dir/b.TXT'), 'text');
  assert.equal(kindOf('x.drawio.svg'), 'image');
  assert.equal(kindOf('仕様.xlsx'), 'external');
  assert.equal(kindOf('a.drawio'), 'external');
  assert.equal(kindOf('a.js'), null);
  assert.equal(kindOf('a.exe'), null);
  assert.equal(kindOf('noext'), null);
  assert.equal(isReviewable('a.png'), true);
  assert.equal(isReviewable('a.pdf'), true); // Office なども画面に出す（ファイル名と、ファイル全体への指摘だけ）
  assert.equal(isReviewable('a.js'), false);
  assert.equal(isOpenable('a.pdf'), true);
  assert.equal(isOpenable('a.txt'), false);
});

test('kinds: 指摘ファイルの名前。MD は拡張子を外し、それ以外は残す。名前から元のファイルに戻せる', () => {
  assert.equal(commentsName('a.md'), 'a.comments.json');
  assert.equal(commentsName('a.txt'), 'a.txt.comments.json');
  assert.equal(commentsName('図.png'), '図.png.comments.json');
  assert.equal(sourceOfComments('a.comments.json'), 'a.md');
  assert.equal(sourceOfComments('a.txt.comments.json'), 'a.txt');
  assert.equal(sourceOfComments('図.png.comments.json'), '図.png');
  assert.equal(sourceOfComments('v1.2.comments.json'), 'v1.2.md'); // 拡張子に見えても表に無ければ MD
  assert.equal(sourceOfComments('表.xlsx.comments.json'), '表.xlsx');
});

test('kinds: AIのファイルの名前。指摘ファイルと同じ付け方で、名前から元のファイルに戻せる', () => {
  assert.equal(aiName('a.md'), 'a.ai.json');
  assert.equal(aiName('a.txt'), 'a.txt.ai.json');
  assert.equal(aiName('表.xlsx'), '表.xlsx.ai.json');
  assert.equal(sourceOfAi('a.ai.json'), 'a.md');
  assert.equal(sourceOfAi('a.txt.ai.json'), 'a.txt');
  assert.equal(sourceOfAi('v1.2.ai.json'), 'v1.2.md');
  assert.equal(sourceOfAi('表.xlsx.ai.json'), '表.xlsx');
});

test('kinds: アプリ（Rust）の表と同じ', () => {
  const rs = fs.readFileSync(path.join(ROOT, 'app/src-tauri/src/files.rs'), 'utf8');
  for (const [kind, exts] of Object.entries(KINDS)) {
    const m = rs.match(new RegExp(`pub const ${kind.toUpperCase()}_EXT: \\[&str; \\d+\\] = \\[([^\\]]*)\\]`));
    assert.ok(m, `files.rs に ${kind.toUpperCase()}_EXT がありません`);
    assert.deepEqual(m[1].match(/"([^"]+)"/g).map((s) => s.slice(1, -1)), exts, kind);
  }
});

test('text: 空行で区切って段落にする。直しても指摘は追いかける', () => {
  const b = splitTextBlocks('﻿一行目\n二行目\n\n\n  三つ目  \r\nの段落\n');
  assert.deepEqual(b.map((x) => x.raw), ['一行目\n二行目', '  三つ目  \nの段落']);
  assert.equal(b[0].type, 'text');
  assert.deepEqual(b[0].path, []);
  const c = [{ id: 'c-001', anchor: { hash: b[1].hash, index: 1, type: 'text', path: [], prevHash: b[0].hash, nextHash: null, content: b[1].content } }];
  const after = splitTextBlocks('前に足した段落\n\n一行目\n二行目\n\n  三つ目  \nの段落\n');
  assert.equal(relink(c, after)[0].blockIndex, 2);
});

/** メモリ上のファイル（種類が混ざったフォルダ） */
function fakeFs(texts) {
  const files = new Map(Object.entries(texts).map(([r, t]) => [r, { text: t, mtime: 1 }]));
  const json = new Map();
  const opened = [];
  let clock = 10;
  return {
    opened,
    json,
    io: {
      listDocs: async () => [...files.keys()],
      readMd: async (rel) => {
        if (kindOf(rel) === 'image') throw new Error('画像を読んだ');
        return { ...files.get(rel) };
      },
      readComments: async (rels) => rels.filter((r) => json.has(r)).map((r) => ({ rel: r, ...json.get(r) })),
      writeComments: async (rel, text, expect) => {
        if ((json.get(rel)?.mtime ?? 0) !== expect) return { ok: false, mtime: json.get(rel)?.mtime ?? 0 };
        if (text === null) json.delete(rel);
        else json.set(rel, { text, mtime: ++clock });
        return { ok: true, mtime: clock };
      },
      statDocs: async (rels) => rels.map((r) => ({ rel: r, md_mtime: files.get(r)?.mtime ?? null, json_mtime: json.get(r)?.mtime ?? 0 })),
      openFile: async (rel) => { opened.push(rel); },
    },
  };
}
const api = (s, p, method = 'GET', body) => s.handle(new URL('http://x' + p), method, body);

test('store: 一覧に種類が付く。既定で開くのは MD', async () => {
  const f = fakeFs({ 'z.md': '# z\n', 'a.txt': 'x\n', 'b.png': '', 'c.xlsx': '' });
  const s = new ReviewStore({ root: 'R', io: f.io, marked, mediaUrl: (r) => '/media/' + r });
  const [, { docs }] = await api(s, '/api/docs');
  assert.deepEqual(docs.map((d) => [d.rel, d.kind]), [['a.txt', 'text'], ['b.png', 'image'], ['c.xlsx', 'external'], ['z.md', 'md']]);
  assert.equal(await s.defaultDoc(), 'z.md');
});

test('store: テキストは段落に、画像と Office などはファイル全体に指摘できる', async () => {
  const f = fakeFs({ 'a.txt': '一つ目\n\n二つ目\n', 'b.png': '', 'c.xlsx': '' });
  const s = new ReviewStore({ root: 'R', io: f.io, marked, mediaUrl: (r) => '/media/' + r });
  assert.equal(await s.defaultDoc(), 'a.txt');

  const [st, c] = await api(s, '/api/comments?doc=a.txt', 'POST', { blockIndex: 1, body: '直して', quote: '二つ' });
  assert.equal(st, 200);
  assert.equal(c.anchor.type, 'text');
  assert.match(await s.renderBody('a.txt'), /<pre class="txt">二つ目<\/pre>/);

  assert.equal((await api(s, '/api/comments?doc=b.png', 'POST', { blockIndex: 0, body: 'x' }))[0], 400);
  assert.equal((await api(s, '/api/comments?doc=b.png', 'POST', { scope: 'doc', body: '全体' }))[0], 200);
  assert.equal((await api(s, '/api/state?doc=b.png'))[1].comments.length, 1);
  assert.match(await s.renderBody('b.png'), /<img src="\/media\/b\.png"/);

  // Office などは中身を読まず、ファイル名と開くボタンだけを出す。指摘はファイル全体だけ
  assert.equal((await api(s, '/api/state?doc=c.xlsx'))[0], 200);
  assert.equal((await api(s, '/api/comments?doc=c.xlsx', 'POST', { blockIndex: 0, body: 'x' }))[0], 400);
  assert.equal((await api(s, '/api/comments?doc=c.xlsx', 'POST', { scope: 'doc', body: '表の見直し' }))[0], 200);
  const ext = await s.renderBody('c.xlsx');
  assert.match(ext, /class="ext-name">c\.xlsx</);
  assert.match(ext, /id="ext-open"/);
  assert.match(ext, /ico-ext/); // iconUrl が無ければ共通のアイコン
});

test('store: /api/open は画像と外部のファイルだけを開く', async () => {
  const f = fakeFs({ 'a.md': '# a\n', 'b.png': '', 'c.docx': '' });
  const s = new ReviewStore({ root: 'R', io: f.io, marked, mediaUrl: (r) => '/media/' + r });
  assert.equal((await api(s, '/api/open?doc=c.docx', 'POST'))[0], 200);
  assert.equal((await api(s, '/api/open?doc=b.png', 'POST'))[0], 200);
  assert.equal((await api(s, '/api/open?doc=a.md', 'POST'))[0], 400);
  assert.equal((await api(s, '/api/open?doc=../x.docx', 'POST'))[0], 400); // 一覧に無いもの
  assert.deepEqual(f.opened, ['c.docx', 'b.png']);
});

test('render: MD からテキストファイルへのリンクはレビュー画面で開く', async () => {
  const f = fakeFs({ 'a.md': '[メモ](memo.txt) と [表](t.xlsx)\n', 'memo.txt': 'x\n', 't.xlsx': '' });
  const s = new ReviewStore({ root: 'R', io: f.io, marked, mediaUrl: (r) => '/media/' + r });
  const html = await s.renderBody('a.md');
  assert.match(html, /href="\/\?doc=memo\.txt"/);
  assert.match(html, /lnk-dead[^>]*t\.xlsx/);
});

test('store: iconUrl を渡すと、Office などに既定のアプリのアイコンを付ける', async () => {
  const f = fakeFs({ 'a.md': '# a\n', 'b.DOCX': '' });
  const s = new ReviewStore({ root: 'R', io: f.io, marked, mediaUrl: (r) => '/media/' + r, iconUrl: (ext) => '/icon/' + ext });
  const [, { docs }] = await api(s, '/api/docs');
  assert.equal(docs.find((d) => d.rel === 'b.DOCX').icon, '/icon/docx');
  assert.equal('icon' in docs.find((d) => d.rel === 'a.md'), false);
  assert.match(await s.renderBody('b.DOCX'), /<img class="ext-icon" src="\/icon\/docx"/);
});

test('store: Office などしか無いフォルダでは、最初に出すファイルが無い', async () => {
  const f = fakeFs({ 'a.xlsx': '', 'b.pdf': '' });
  const s = new ReviewStore({ root: 'R', io: f.io, marked, mediaUrl: (r) => '/media/' + r });
  assert.equal(await s.defaultDoc(), null);
});

test('store: 「すべて表示」では表に無いファイルと空のフォルダも返す。表に無いファイルは表示だけで、指摘は書けない', async () => {
  const revealed = [];
  const io = {
    listDocs: async (all) =>
      all ? { files: ['a.md', 'src/x.js', 'tool.exe'], dirs: ['empty', 'src/sub'], truncated: false } : ['a.md'],
    readMd: async () => ({ text: '# a\n', mtime: 1 }),
    readComments: async () => [],
    writeComments: async () => ({ ok: true, mtime: 1 }),
    statDocs: async (rels) => rels.map((rel) => ({ rel, md_mtime: 1, json_mtime: 0 })),
    revealFile: async (rel) => { revealed.push(rel); },
  };
  const s = new ReviewStore({ root: 'R', io, marked, mediaUrl: (r) => '/media/' + r });

  // オフ（今まで通り）の応答には dirs などを足さない。folder はフォルダ全体の件数（仕様書 §13）、newTab・menu は右クリックのメニューの出し分け
  const [, off] = await api(s, '/api/docs');
  assert.deepEqual(Object.keys(off), ['root', 'docs', 'folder', 'newTab', 'menu']);
  assert.deepEqual(off.docs.map((d) => d.rel), ['a.md']);

  const [, on] = await api(s, '/api/docs?all=1');
  assert.deepEqual(on.docs.map((d) => [d.rel, d.kind]), [['a.md', 'md'], ['src/x.js', 'other'], ['tool.exe', 'other']]);
  assert.deepEqual(on.dirs, ['empty', 'src/sub']);
  assert.equal(on.truncated, false);

  assert.deepEqual((await api(s, '/api/state?doc=src/x.js'))[1], { version: 0, comments: [], blocks: 0 });
  assert.equal((await api(s, '/api/comments?doc=src/x.js', 'POST', { scope: 'doc', body: 'x' }))[0], 400);
  assert.equal((await api(s, '/api/open?doc=tool.exe', 'POST'))[0], 400); // 既定のアプリでは開かない（実行させない）
  assert.match(await s.renderBody('tool.exe'), /id="reveal"/);
  assert.equal((await api(s, '/api/reveal?doc=tool.exe', 'POST'))[0], 200);
  assert.equal((await api(s, '/api/reveal?doc=../x.exe', 'POST'))[0], 400); // 一覧に無いもの
  // フォルダ（空のものも）と、開いたフォルダ自体（空の名前）も開ける
  for (const rel of ['src', 'empty', '', 'a.md']) assert.equal((await api(s, '/api/reveal?doc=' + rel, 'POST'))[0], 200, rel);
  for (const rel of ['sr', 'nope', '..']) assert.equal((await api(s, '/api/reveal?doc=' + rel, 'POST'))[0], 400, rel);
  assert.equal((await api(s, '/api/reveal', 'POST'))[0], 400);
  assert.deepEqual(revealed, ['tool.exe', 'src', 'empty', '', 'a.md']);
});

test('build-skill: node_modules を持たず、marked と mermaid は scripts/vendor/ に入る', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-pub-'));
  // 以前の発行で入れたものは消える
  fs.mkdirSync(path.join(dest, 'node_modules', 'marked'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'package.json'), '{}');
  fs.writeFileSync(path.join(dest, 'package-lock.json'), '{}');
  const repo = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');
  execFileSync(process.execPath, [path.join(repo, 'scripts', 'build-skill.mjs'), '--dest', dest, '--no-exe'], { stdio: 'ignore' });
  for (const p of ['node_modules', 'package.json', 'package-lock.json']) assert.ok(!fs.existsSync(path.join(dest, p)), p);
  assert.ok(fs.existsSync(path.join(dest, 'scripts', 'vendor', 'marked.esm.js')));
  assert.ok(fs.existsSync(path.join(dest, 'scripts', 'vendor', 'mermaid', 'mermaid.esm.min.mjs')));
  const maps = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.map')) maps.push(e.name);
    }
  })(path.join(dest, 'scripts', 'vendor'));
  assert.deepEqual(maps, []);
  fs.rmSync(dest, { recursive: true, force: true });
});
