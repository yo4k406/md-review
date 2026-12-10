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
