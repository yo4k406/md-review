// docair を Claude Code のプラグインとして組み立てる（手元のマーケットプレイスの形で置く）。
//
//   node scripts/build-plugin.mjs [--out <フォルダ>] [--no-exe]
//
//   <out>/.claude-plugin/marketplace.json        … 手元のマーケットプレイス（名前 docair-local）
//   <out>/docair/.claude-plugin/plugin.json      … 名前・版（app/src-tauri/tauri.conf.json の版）・説明
//   <out>/docair/README.md
//   <out>/docair/skills/review/                  … 人が使うスキル docair:review（build-skill.mjs で組み立てる。exe も入る）
//   <out>/docair/agents/precheck.md・summary.md  … アプリと review から呼ばれる下見係・要約係（agents/ から組み立てる）
//
// エージェントは自分のフォルダの場所を知らされないので、共通の決まり（agents/_common.md）と
// 既定の観点（core/viewpoints.md）は、組み立てるときに本文へ書き込む（{{common}}・{{viewpoints}}）。
// 既定の出力先は release/marketplace。毎回消してから作り直す。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const MARKETPLACE = 'docair-local';
export const PLUGIN = 'docair';

/** agents/ のエージェントに、共通の決まりと既定の観点を書き込んだ本文を返す（名前 → 本文） */
export function buildAgents() {
  const dir = path.join(repo, 'agents');
  const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n').trim();
  const common = read(path.join(dir, '_common.md'));
  // 既定の観点の見出し（# 1つ）は、エージェントの中では「既定の観点」の下に入るので、1段下げる
  const viewpoints = read(path.join(repo, 'core', 'viewpoints.md')).replace(/^(#+) /gm, '$1## ');
  const out = {};
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('_'))) {
    const body = read(path.join(dir, f)).replace('{{common}}', common).replace('{{viewpoints}}', viewpoints);
    if (/\{\{\w+\}\}/.test(body)) throw new Error(`${f}: 置き換えていない {{…}} が残っています`);
    out[f] = body + '\n';
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const oi = args.indexOf('--out');
  const out = path.resolve(oi >= 0 ? args[oi + 1] : path.join(repo, 'release', 'marketplace'));
  const noExe = args.includes('--no-exe');

  const version = JSON.parse(fs.readFileSync(path.join(repo, 'app', 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
  const description =
    '資料（マークダウン・テキスト・Office など）をデスクトップ版アプリ（なければブラウザ）で開き、段落ごとに指摘を書き込むレビュー画面。' +
    '書かれた指摘を読んで資料を直すところと、AI による下見（表記揺れ・矛盾などの提案）と要約も担当する。';

  fs.rmSync(out, { recursive: true, force: true });
  const plugin = path.join(out, PLUGIN);
  const skill = path.join(plugin, 'skills', 'review');

  execFileSync(process.execPath, [path.join(repo, 'scripts', 'build-skill.mjs'), '--dest', skill, ...(noExe ? ['--no-exe'] : [])], { stdio: 'ignore' });
  const agents = buildAgents();
  fs.mkdirSync(path.join(plugin, 'agents'), { recursive: true });
  for (const [f, body] of Object.entries(agents)) fs.writeFileSync(path.join(plugin, 'agents', f), body);

  const json = (p, obj) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
  };
  json(path.join(plugin, '.claude-plugin', 'plugin.json'), { name: PLUGIN, version, description, author: { name: PLUGIN } });
  fs.writeFileSync(
    path.join(plugin, 'README.md'),
    `# docair（ドックエア）${version}\n\n${description}\n\n` +
      '**Claude Code 専用です。** Claude のチャットや Cowork では使えません（スキル・エージェント・アプリの起動が Claude Code の上で動く作りのため）。\n\n' +
      '| 中身 | 呼ぶもの |\n|---|---|\n' +
      '| スキル `docair:review`（skills/review/） | 人。Claude Code に「レビューしたい」「指摘を反映して」「下見して」「要約して」と頼む |\n' +
      '| エージェント `docair:precheck`（agents/precheck.md） | アプリの「AIで下見」と、review スキル |\n' +
      '| エージェント `docair:summary`（agents/summary.md） | アプリの「要約を作る」と、review スキル |\n\n' +
      'Windows ではデスクトップ版アプリ（skills/review/bin/docair.exe）で開きます。ほかの OS や exe が無いときは、ブラウザ版（Node が必要）で開きます。\n',
  );
  json(path.join(out, '.claude-plugin', 'marketplace.json'), {
    name: MARKETPLACE,
    owner: { name: PLUGIN },
    metadata: { description: 'docair の手元のマーケットプレイス', version },
    plugins: [{ name: PLUGIN, description, version, source: `./${PLUGIN}` }],
  });

  const hasExe = fs.existsSync(path.join(skill, 'bin', 'docair.exe'));
  console.log(`プラグイン: ${path.relative(repo, plugin)}（${version}${hasExe ? '' : '、exe なし'}。エージェント ${Object.keys(agents).join('・')}）`);
  console.log(`マーケットプレイス: ${path.relative(repo, out)}（${MARKETPLACE}）`);
}
