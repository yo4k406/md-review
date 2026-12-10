// core/blocks.js が旧版の lib/blocks.js と同じ分割・同じ紐づけ結果になることを確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as core from '../core/blocks.js';
import { OLD_SKILL, targetDirs, listMd, hasOld } from './helpers.mjs';

const require = createRequire(import.meta.url);
const old = hasOld() ? require(path.join(OLD_SKILL, 'scripts', 'lib', 'blocks.js')) : null;

const commentsFor = (md) => {
  const p = path.join(path.dirname(md), '.review', path.basename(md).replace(/\.md$/i, '') + '.comments.json');
  if (!fs.existsSync(p)) return [];
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  return Array.isArray(j) ? j : j.comments || [];
};

/** 指摘をわざと崩したもの（近傍一致・類似一致・孤立の経路も通すため） */
function mutated(blocks) {
  const out = [];
  blocks.forEach((b, i) => {
    const anchor = { hash: b.hash, index: b.index, type: b.type, path: b.path, prevHash: b.prevHash, nextHash: b.nextHash, content: b.content };
    out.push({ id: `e-${i}`, anchor });
    out.push({ id: `n-${i}`, anchor: { ...anchor, hash: 'zzzzzzzzzz' } });
    out.push({ id: `f-${i}`, quote: b.content.slice(1, 40), anchor: { ...anchor, hash: 'zzzzzzzzzz', prevHash: null, nextHash: null } });
    out.push({ id: `o-${i}`, anchor: { ...anchor, hash: 'zzzzzzzzzz', prevHash: 'y', nextHash: 'y', content: 'まったく関係のない文章' + i } });
  });
  return out;
}

for (const dir of targetDirs()) {
  test(`blocks: ${dir}`, { skip: !old && '旧版が見つかりません' }, () => {
    const files = listMd(dir);
    assert.ok(files.length, '.md がありません');
    let blocks = 0, comments = 0;
    for (const f of files) {
      const md = fs.readFileSync(f, 'utf8');
      const a = old.splitBlocks(md);
      const b = core.splitBlocks(md);
      assert.deepEqual(b, a, `splitBlocks: ${f}`);
      blocks += a.length;

      for (const cs of [commentsFor(f), mutated(a)]) {
        const clone = () => JSON.parse(JSON.stringify(cs));
        assert.deepEqual(core.relink(clone(), b), old.relink(clone(), a), `relink: ${f}`);
        comments += cs.length;
      }
    }
    console.log(`  ${files.length} files / ${blocks} blocks / ${comments} comments`);
  });
}
