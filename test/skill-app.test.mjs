// スキルの review.js と、デスクトップ版アプリの住み分け（ロックの見分け）を確かめる。
// 実際にアプリやサーバは起動しない。ロックファイルを作って、review.js が開かずに断ることだけを見る。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NEW_SKILL } from './helpers.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mdr-app-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
fs.writeFileSync(path.join(TMP, 'a.md'), '# a\n');

const lockOf = (root) =>
  path.join(os.tmpdir(), `md-review-${crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 10)}.lock`);

/** このテストのプロセス（生きている）を持ち主にしたロックを置いて、review.js を走らせる */
function runWithLock(port, args, env = {}) {
  const lock = lockOf(TMP);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, port, root: TMP, started: new Date().toISOString() }));
  try {
    return spawnSync(process.execPath, [path.join(NEW_SKILL, 'scripts', 'review.js'), TMP, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: 15000,
    });
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

test('skill: アプリが開いているフォルダは、ブラウザ版では開かずにアプリを案内する', () => {
  const r = runWithLock(0, ['--browser']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /デスクトップ版アプリで開かれています/);
  assert.doesNotMatch(r.stderr, /localhost:0/);
});

test('skill: ブラウザ版が開いているフォルダは、アプリに渡さずに断る', () => {
  // アプリの exe として node 自体を指す。渡してしまうと node が a.md を実行しようとして別の終わり方になる
  const r = runWithLock(5999, [], { MD_REVIEW_APP: process.execPath });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ブラウザ版のレビュー画面で開かれています/);
  assert.match(r.stderr, /localhost:5999/);
});
