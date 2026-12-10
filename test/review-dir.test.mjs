// 指摘ファイルの置き場所（.review/）と、以前の置き場所（review/）からの移し替えを、スキルのサーバで確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NEW_SKILL } from './helpers.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-dir-'));
const lockOf = (root) =>
  path.join(os.tmpdir(), `md-review-${crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 10)}.lock`);

function start(dir, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(NEW_SKILL, 'scripts', 'review.js'), dir, String(port), '--browser'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('起動しません: ' + out)); }, 15000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/http:\/\/localhost:(\d+)/);
      if (m) { clearTimeout(timer); resolve({ child, base: `http://localhost:${m[1]}` }); }
    });
    child.stderr.on('data', (d) => (out += d));
  });
}
const stop = (child, dir) => new Promise((r) => { child.on('exit', r); child.kill(); }).then(() => fs.rmSync(lockOf(dir), { force: true }));

process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

test('review-dir: 以前の review/ にある指摘を読み、書き戻すときに .review/ へ移して review/ を消す', async () => {
  const dir = path.join(TMP, 'legacy');
  fs.mkdirSync(path.join(dir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), '# 見出し\n\n本文。\n');
  const legacy = { source: 'a.md', updated: '2026-01-01T00:00:00.000Z', comments: [{ id: 'c-001', scope: 'doc', body: '以前の指摘', quote: null, status: 'open', created: '2026-01-01T00:00:00.000Z', anchor: null }] };
  fs.writeFileSync(path.join(dir, 'review', 'a.comments.json'), JSON.stringify(legacy, null, 2) + '\n');

  const { child, base } = await start(dir, 5620);
  try {
    // 一覧の件数は、まだ開いていない段階でも以前の場所から数える
    const docs = await (await fetch(base + '/api/docs')).json();
    assert.equal(docs.docs[0].total, 1);
    // 開くと（紐づけ直しの書き戻しで）.review/ に移る
    const st = await (await fetch(base + '/api/state?doc=a.md')).json();
    assert.equal(st.comments[0].body, '以前の指摘');
    assert.ok(fs.existsSync(path.join(dir, '.review', 'a.comments.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'review')), '空になった review/ は消える');
    // 以降の追加は .review/ に書く
    await fetch(base + '/api/comments?doc=a.md', { method: 'POST', body: JSON.stringify({ blockIndex: 1, body: '新しい指摘' }) });
    const now = JSON.parse(fs.readFileSync(path.join(dir, '.review', 'a.comments.json'), 'utf8'));
    assert.deepEqual(now.comments.map((c) => c.body), ['以前の指摘', '新しい指摘']);
  } finally {
    await stop(child, dir);
  }
});

test('review-dir: review/ にほかのファイルが残っていれば、フォルダは消さない', async () => {
  const dir = path.join(TMP, 'shared');
  fs.mkdirSync(path.join(dir, 'review'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), '# a\n\n本文。\n');
  fs.writeFileSync(path.join(dir, 'review', 'a.comments.json'), JSON.stringify({ comments: [{ id: 'c-001', scope: 'doc', body: 'x', status: 'open', anchor: null }] }));
  fs.writeFileSync(path.join(dir, 'review', 'memo.txt'), '関係ないファイル');

  const { child, base } = await start(dir, 5622);
  try {
    await fetch(base + '/api/state?doc=a.md');
    assert.ok(fs.existsSync(path.join(dir, '.review', 'a.comments.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'review', 'a.comments.json')));
    assert.ok(fs.existsSync(path.join(dir, 'review', 'memo.txt')));
  } finally {
    await stop(child, dir);
  }
});
