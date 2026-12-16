// テスト共通: 新版（このリポジトリから組み立てたスキル）の場所。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 新版: このリポジトリのスキル。テストのたびに .skill-stage/ へ発行して、それを相手にする
 *  （marked・mermaid は発行した scripts/vendor/ から読まれる）。MDR_NEW_SKILL で差し替え可 */
export const NEW_SKILL = process.env.MDR_NEW_SKILL || stageSkill();

function stageSkill() {
  const stage = path.join(here, '..', '.skill-stage');
  execFileSync(process.execPath, [path.join(here, '..', 'scripts', 'build-skill.mjs'), '--dest', stage, '--no-exe'], { stdio: 'ignore' });
  return stage;
}
