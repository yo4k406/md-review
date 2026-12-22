// フロントマター（MD の先頭の --- で囲んだ部分）を表にする処理。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from 'marked';
import { parseFrontMatter } from '../core/frontmatter.js';
import { renderBody } from '../core/render.js';
import { splitBlocks } from '../core/blocks.js';

const parse = (body) => {
  const rows = parseFrontMatter(`---\n${body}\n---`);
  return rows && Object.fromEntries(rows.map((r) => [r.key, r.value]));
};

test('frontmatter: 値・引用符・文中の「:」・空の値', () => {
  assert.deepEqual(parse('title: 提案書\n\ndescription: 用途: レビュー\nurl: https://a.example/b\nname: "x: y"\nq: \'it\'\'s\'\ne: "a\\nb"\nnone:\n作成者: 山田'), {
    title: '提案書', description: '用途: レビュー', url: 'https://a.example/b', name: 'x: y', q: "it's", e: '"a\\nb"', none: '', 作成者: '山田',
  });
});

test('frontmatter: リスト（[a, b]・- a。字下げの有無）', () => {
  assert.deepEqual(parse('a: [x, "y, z"]\nb:\n  - p\n  - https://q\nc:\n- r\n- "s"\nd: []\ne: [1, [2]]\nf: [a,\n  b]'), {
    a: ['x', 'y, z'], b: ['p', 'https://q'], c: ['r', 's'], d: [], e: '[1, [2]]', f: ['a', 'b'],
  });
});

test('frontmatter: 複数行の値（>・|・そのまま続ける）', () => {
  assert.deepEqual(parse('a: >\n  一行目\n  二行目\n\n  次の段落\nb: |-\n  一行目\n    字下げ\n  # 本文\nc: 前半\n  後半\nd: >\n  次:\n    - x'), {
    a: '一行目 二行目\n次の段落', b: '一行目\n  字下げ\n# 本文', c: '前半 後半', d: '次:\n  - x',
  });
});

test('frontmatter: 入れ子・コメントなどは表にしない（元の文字のまま出す）', () => {
  for (const s of ['a:\n  b: c', 'a:\n  - b: c', 'a:\n  - b\n    - c', '# メモ\na: b', 'a: b\n  # メモ', 'ただの文', '- a', ''])
    assert.equal(parse(s), null, s);
});

test('renderBody: フロントマターを表で出し、見出しにしない。文字はエスケープする', () => {
  const draw = (md) => renderBody(splitBlocks(md), 'a.md', { marked, known: new Set(), mediaUrl: (r) => r, docUrl: (r) => r });
  const html = draw('---\ntitle: <b>x</b>\ntags: [a, b]\n---\n\n# 本文\n');
  assert.match(html, /data-type="frontmatter">\s*<div class="blk-body"><table class="fm">/);
  assert.match(html, /<th scope="row">title<\/th><td>&lt;b&gt;x&lt;\/b&gt;<\/td>/);
  assert.match(html, /<span class="fm-tag">a<\/span> <span class="fm-tag">b<\/span>/);
  assert.equal(html.match(/<h[1-6]/g).length, 1);
  assert.match(draw('---\na:\n  b: <i>\n---\n'), /<pre class="fm-raw">---\na:\n  b: &lt;i&gt;\n---<\/pre>/);
});
