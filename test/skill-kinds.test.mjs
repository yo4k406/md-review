// スキルのサーバで、MD 以外のファイル（テキスト・画像・Word など）を扱えることを確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NEW_SKILL } from './helpers.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-kinds-'));
const lockOf = (root) =>
  path.join(os.tmpdir(), `md-review-${crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 10)}.lock`);
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

function start(target, port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(NEW_SKILL, 'scripts', 'review.js'), target, String(port), '--browser'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, MD_REVIEW_NO_OPEN: '1' }, // 本当に Word などを立ち上げない
    });
    const out = { text: '' };
    const timer = setTimeout(() => { child.kill(); reject(new Error('起動しません: ' + out.text)); }, 15000);
    child.stdout.on('data', (d) => {
      out.text += d;
      const m = out.text.match(/http:\/\/localhost:(\d+)/);
      if (m && !out.base) { clearTimeout(timer); out.base = `http://localhost:${m[1]}`; resolve({ child, out }); }
    });
    child.stderr.on('data', (d) => (out.text += d));
  });
}

test('skill: テキスト・画像・Word が一覧に出て、テキストは Shift_JIS も読め、指摘ファイルは拡張子付きの名前になる', async () => {
  const dir = path.join(TMP, 'mix');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.md'), '# a\n\n本文。\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), Buffer.from([0x82, 0xa0, 0x82, 0xa2, 0x0a])); // Shift_JIS の「あい」
  fs.writeFileSync(path.join(dir, 'p.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(dir, '表.xlsx'), 'x');
  fs.writeFileSync(path.join(dir, 'run.ps1'), 'x'); // 表に無いものは出さない

  const { child, out } = await start(dir, 5640);
  try {
    const { docs } = await (await fetch(out.base + '/api/docs')).json();
    assert.deepEqual(docs.map((d) => [d.rel, d.kind]), [['a.md', 'md'], ['a.txt', 'text'], ['p.png', 'image'], ['表.xlsx', 'external']]);

    const page = await (await fetch(out.base + '/?doc=a.txt')).text();
    assert.match(page, /<pre class="txt">あい<\/pre>/);

    await fetch(out.base + '/api/comments?doc=a.txt', { method: 'POST', body: JSON.stringify({ blockIndex: 0, body: 'テキストへ' }) });
    await fetch(out.base + '/api/comments?doc=a.md', { method: 'POST', body: JSON.stringify({ blockIndex: 1, body: 'MD へ' }) });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.review', 'a.txt.comments.json'), 'utf8')).comments[0].body, 'テキストへ');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.review', 'a.comments.json'), 'utf8')).comments[0].body, 'MD へ');

    assert.equal((await fetch(out.base + '/api/open?doc=' + encodeURIComponent('表.xlsx'), { method: 'POST' })).status, 200);
    assert.equal((await fetch(out.base + '/api/open?doc=a.md', { method: 'POST' })).status, 400);
    assert.equal((await fetch(out.base + '/api/open?doc=run.ps1', { method: 'POST' })).status, 400);
    await new Promise((r) => setTimeout(r, 100));
    assert.match(out.text, /\[既定のアプリで開く\] .*表\.xlsx/);
    assert.doesNotMatch(out.text, /\[既定のアプリで開く\] .*run\.ps1/);
  } finally {
    await new Promise((r) => { child.on('exit', r); child.kill(); });
    fs.rmSync(lockOf(dir), { force: true });
  }
});

test('skill: Word などを直接渡すと、既定のアプリで開いて終わる（サーバは立てない）', async () => {
  const f = path.join(TMP, '資料.docx');
  fs.writeFileSync(f, 'x');
  const child = spawn(process.execPath, [path.join(NEW_SKILL, 'scripts', 'review.js'), f, '--browser'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, MD_REVIEW_NO_OPEN: '1' },
  });
  let text = '';
  child.stdout.on('data', (d) => (text += d));
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
  assert.match(text, /既定のアプリで開きました/);
  assert.doesNotMatch(text, /localhost/);
});
