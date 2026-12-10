// テスト共通: 旧版（スキルの退避コピー）と新版（このリポジトリから発行したもの）の場所、検証に使うフォルダ。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 旧版: 共通化する前のスキル（退避コピー）。MDR_OLD_SKILL で差し替え可 */
export const OLD_SKILL = process.env.MDR_OLD_SKILL || path.join(os.homedir(), '.claude', 'md-review.bak-20261209');
/** 新版: このリポジトリのスキル。テストのたびに .skill-stage/ へ発行して、それを相手にする
 *  （リポジトリの中に置くので、marked などはリポジトリの node_modules から読まれる）。MDR_NEW_SKILL で差し替え可 */
export const NEW_SKILL = process.env.MDR_NEW_SKILL || stageSkill();

function stageSkill() {
  const stage = path.join(here, '..', '.skill-stage');
  execFileSync(process.execPath, [path.join(here, '..', 'scripts', 'publish-skill.mjs'), '--dest', stage, '--no-exe', '--no-install'], { stdio: 'ignore' });
  return stage;
}

export const FIXTURES = path.join(here, 'fixtures');

/** 検証に使うフォルダ。MDR_REAL_DIRS（; 区切り）で実データのフォルダを足せる */
export function targetDirs() {
  const extra = (process.env.MDR_REAL_DIRS || '').split(';').map((s) => s.trim()).filter(Boolean);
  return [FIXTURES, ...extra].filter((d) => fs.existsSync(d));
}

const SKIP = new Set(['node_modules', '.git', '.claude', 'review', 'outputs', 'dist', 'build']);
/** スキルと同じ規則で .md を集める（絶対パス） */
export function listMd(root) {
  const out = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.md$/i.test(e.name)) out.push(full);
    }
  })(root);
  return out;
}

export const hasOld = () => fs.existsSync(path.join(OLD_SKILL, 'scripts', 'lib', 'blocks.js'));
