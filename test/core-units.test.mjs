// core/sha1.js・core/posix-path.js が Node の実装と同じ値を返すことを確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { sha1 } from '../core/sha1.js';
import { join, dirname } from '../core/posix-path.js';
import { splitBlocks, relink } from '../core/blocks.js';

const nodeSha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

test('sha1: 固定の文字列', () => {
  for (const s of ['', 'a', 'abc', '日本語の段落', '🎉 絵文字', 'é́', '\uD800 孤立サロゲート', 'x'.repeat(10000)]) {
    assert.equal(sha1(s), nodeSha1(s), JSON.stringify(s.slice(0, 20)));
  }
});

test('sha1: ブロック境界をまたぐ長さ（0〜300バイト）', () => {
  for (let n = 0; n <= 300; n++) {
    const s = 'あa'.repeat(n).slice(0, n);
    assert.equal(sha1(s), nodeSha1(s), `len=${n}`);
  }
});

test('sha1: ランダム文字列 2000 件', () => {
  const pool = 'abcXYZ012 　、。日本語テスト\n\t#-*|>`🎉é';
  for (let i = 0; i < 2000; i++) {
    let s = '';
    const n = Math.floor(Math.random() * 400);
    for (let j = 0; j < n; j++) s += [...pool][Math.floor(Math.random() * [...pool].length)];
    assert.equal(sha1(s), nodeSha1(s));
  }
});

test('posix-path: join は path.posix.join と同じ', () => {
  const dirs = ['', 'a', 'a/b', 'sub', '日本語/フォルダ'];
  const rels = ['x.png', './x.png', '../x.png', '../../x.png', '../../../x.png', 'img/../x.png', 'a//b.md',
    './', '.', '..', 'x/', 'x/./y/', '/abs.png', '', 'a/b/../../..', '子.md', 'sp ace.md', 'a\\b.md'];
  for (const d of dirs) for (const r of rels) {
    assert.equal(join(d, r), path.posix.join(d, r), `join(${JSON.stringify(d)}, ${JSON.stringify(r)})`);
  }
});

test('posix-path: dirname は path.posix.dirname と同じ', () => {
  for (const p of ['a.md', 'a/b.md', 'a/b/c.md', '日本語/子.md', 'a/', '/a.md', '', 'a//b.md']) {
    assert.equal(dirname(p), path.posix.dirname(p), JSON.stringify(p));
  }
});

test('relink: ファイル全体への指摘（scope: "doc"）は紐づけずにそのまま残す', () => {
  const blocks = splitBlocks('# 見出し\n\n本文。\n');
  const [doc, gone] = relink(
    [
      { id: 'c-001', scope: 'doc', body: '全体', anchor: null },
      { id: 'c-002', body: '段落', anchor: { hash: 'nope', content: 'まったく違う文章が書かれていた段落' } },
    ],
    blocks
  );
  assert.deepEqual([doc.match.how, doc.blockIndex, doc.anchor], ['doc', null, null]);
  assert.equal(gone.match.how, 'orphan'); // 段落への指摘はこれまでどおり
});

test('relink: ハッシュの無いアンカー（AIの提案）は、本文・引用で段落に紐づける', () => {
  const blocks = splitBlocks('# 概要\n\n- 一つ目\n- 二つ目\n\n## 構成\n\nWeb サーバとバッチサーバの2台で動かす。\n\n## 別\n\nWeb サーバとバッチサーバの2台で動かす。\n');
  const [byContent, byRaw, byQuote, scoped, none] = relink(
    [
      { id: 'a-001', quote: null, anchor: { path: ['概要', '構成'], content: 'Web サーバとバッチサーバの2台で動かす。' } },
      { id: 'a-002', quote: null, anchor: { path: ['概要'], content: '- 一つ目\n- 二つ目' } }, // 記号つきの原文
      { id: 'a-003', quote: '二つ目', anchor: { path: [], content: '言い換えた本文' } },
      { id: 'a-004', quote: 'バッチサーバ', anchor: { path: ['概要', '別'] } }, // 同じ本文が2つ。見出しが同じ方
      { id: 'a-005', quote: '無い言葉', anchor: { path: ['概要'], content: 'どこにも無い本文です' } },
    ],
    blocks
  );
  const at = (c) => blocks[c.blockIndex];
  assert.deepEqual(at(byContent).path, ['概要', '構成']);
  assert.equal(at(byRaw).type, 'list');
  assert.equal(at(byQuote).type, 'list');
  assert.deepEqual(at(scoped).path, ['概要', '別']);
  assert.equal(none.match.how, 'orphan');
  assert.ok(byContent.anchor.hash, '紐づけたらハッシュが埋まる');
});

test('ai-request: 観点.md の読み方と依頼文', async () => {
  const { parseViewpoints, buildRequest, denyRules } = await import('../core/ai-request.js');
  const fs = await import('node:fs');
  const def = parseViewpoints(fs.readFileSync(new URL('../core/viewpoints.md', import.meta.url), 'utf8'));
  assert.ok(def.length >= 8, '既定の一覧が読める');
  assert.ok(!def.some((v) => v.name === '表記揺れ' || v.name === '要約'), '固定の観点は一覧に出さない');
  const folder = def.find((v) => v.name === '資料をまたいだ矛盾');
  assert.equal(folder.scope, 'folder');
  assert.equal(folder.def, true);
  assert.equal(def.find((v) => v.name === '誤字と脱字').def, false);
  assert.ok(folder.body.length > 10 && !folder.body.includes('範囲'));

  const vs = parseViewpoints('# 題\n\n## 表記揺れ\n本文\n## A\r\n- 範囲：フォルダ\r\n- 既定: 選ぶ\r\n\r\n指示A\r\n- 箇条書きの指示\r\n## B\n');
  assert.deepEqual(vs, [{ name: 'A', scope: 'folder', def: true, body: '指示A\n- 箇条書きの指示' }, { name: 'B', scope: 'file', def: false, body: '' }]);

  const t = buildRequest({ kind: 'review', target: 'C:\\x', scope: 'file', viewpoints: vs, now: '2026-12-11T00:00:00.000Z' });
  assert.match(t, /観点: 表記揺れ（必ず）、A、B/);
  assert.match(t, /今の時刻は 2026-12-11T00:00:00\.000Z/);
  assert.match(t, /書いてよいのは \.review\/ の \*\.ai\.json だけ/);
  const deny = denyRules();
  assert.ok(deny.includes('Edit(**/*.md)') && deny.includes('Edit(**/*.xlsx)'));
  assert.ok(!deny.includes('Edit(**/*.json)'), 'json を禁止すると ai.json も書けなくなる');
});

test('splitBlocks: BOM 付きでも、1行目の見出しと front matter を認識する', () => {
  for (const md of ['# 概要\n\n本文\n', '---\ntitle: x\n---\n\n# A\n', '本文だけ\r\n\r\n次\r\n']) {
    assert.deepEqual(splitBlocks('\uFEFF' + md), splitBlocks(md), md);
  }
  assert.equal(splitBlocks('\uFEFF# 概要\n')[0].type, 'heading');
});

test('relink: 以前、BOM 付きの見出しを段落として記録した指摘が外れない', () => {
  const now = splitBlocks('\uFEFF# 概要\n\n本文\n');
  const body = now[1];
  const old = splitBlocks('x\n\n本文\n')[0]; // 形だけ借りて、以前の記録（"# 概要" という段落）にする
  const anchor = { ...old, content: '# 概要', hash: sha1('# 概要').slice(0, 10), type: 'para', path: [], prevHash: null, nextHash: body.hash };
  const [c] = relink([{ id: 'c-001', status: 'open', quote: '# 概要', anchor }], now);
  assert.equal(c.blockIndex, 0);
  assert.equal(c.match.how, 'exact');
  assert.equal(c.anchor.hash, now[0].hash); // 次からは今の形で一致する
});
