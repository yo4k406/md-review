// テスト共通: 旧版（スキルの退避コピー）と新版の場所、検証に使うフォルダ。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 旧版: 共通化する前のスキル（退避コピー）。MDR_OLD_SKILL で差し替え可 */
export const OLD_SKILL = process.env.MDR_OLD_SKILL || path.join(os.homedir(), '.claude', 'md-review.bak-20261209');
/** 新版: core/ を使うように直したスキル。MDR_NEW_SKILL で差し替え可 */
export const NEW_SKILL = process.env.MDR_NEW_SKILL || path.join(os.homedir(), '.claude', 'skills', 'md-review');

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
