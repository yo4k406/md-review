// スキルのブラウザ版（review.js）と、デスクトップ版アプリ（md-review.exe --wait）の住み分け（ロックの見分け）を確かめる。
// 実際にアプリやサーバは起動しない。ロックファイルを作って、開かずに断ることだけを見る。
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

/* ---------- md-review.exe --wait（スキルが Node なしでアプリを開く入り口） ----------
 * release ビルドの exe を相手にする（無ければ飛ばす）。アプリ本体を起動する場合は、ここでは確かめない */
const EXE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..', 'app', 'src-tauri', 'target', 'release', 'md-review.exe');
const noExe = !fs.existsSync(EXE) && 'release ビルドの exe がありません（npm run dist）';

function exeWait(target, env = {}) {
  return spawnSync(EXE, ['--wait', target], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 15000 });
}

test('exe --wait: ブラウザ版が開いているフォルダは、アプリに渡さずに断る（C:/ の形で渡されても）', { skip: noExe }, () => {
  const lock = lockOf(TMP);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, port: 5999, root: TMP, started: new Date().toISOString() }));
  try {
    for (const target of [TMP, TMP.replace(/\\/g, '/')]) {
      const r = exeWait(target);
      assert.equal(r.status, 1, target);
      assert.match(r.stderr, /ブラウザ版のレビュー画面で開かれています/);
      assert.match(r.stderr, /localhost:5999/);
    }
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('exe --wait: Office などは既定のアプリで開いて 0、見つからない・レビューできないファイルは 1', { skip: noExe }, () => {
  fs.writeFileSync(path.join(TMP, '表.xlsx'), 'x');
  fs.writeFileSync(path.join(TMP, 'tool.exe'), 'x');
  const x = exeWait(path.join(TMP, '表.xlsx'), { MD_REVIEW_NO_OPEN: '1' });
  assert.equal(x.status, 0);
  assert.match(x.stdout, /\[既定のアプリで開く\] .*表\.xlsx/);
  assert.match(x.stdout, /既定のアプリで開きました/);

  const n = exeWait(path.join(TMP, 'nai'));
  assert.equal(n.status, 1);
  assert.match(n.stderr, /見つかりません/);

  const e = exeWait(path.join(TMP, 'tool.exe'));
  assert.equal(e.status, 1);
  assert.match(e.stderr, /レビューできるファイル/);
});
