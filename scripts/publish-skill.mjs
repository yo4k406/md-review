// md-review スキルを、このリポジトリからスキルフォルダへ発行する。
// スキルのソースはすべてこのリポジトリが正。スキルフォルダのファイルは手で直さないこと。
//
//   node scripts/publish-skill.mjs [--dest <フォルダ>] [--no-exe]
//
//   skill/SKILL.md          → <dest>/SKILL.md
//   skill/scripts/*         → <dest>/scripts/
//   core/*.js・core/*.md     → <dest>/scripts/core/（.md は下見の観点の既定の一覧 viewpoints.md）
//   marked・mermaid         → <dest>/scripts/vendor/（scripts/vendor.mjs。アプリと同じもの）
//   ui/*                    → <dest>/templates/
//   release の md-review.exe → <dest>/bin/md-review.exe（あれば。--no-exe で飛ばす）
//
// 既定の発行先は ~/.claude/skills/md-review。発行したもの（SKILL.md・scripts/・templates/・bin/md-review.exe）は
// いったん消してから置き直す。bin/md-review-data/（アプリの設定）には触らない。
// スキルは node_modules なしで動く（気軽に人に渡せるように）。発行先に node_modules/・package*.json が残っていれば消す。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyVendor } from './vendor.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => args.includes(name);
const di = args.indexOf('--dest');
const dest = path.resolve(di >= 0 ? args[di + 1] : path.join(os.homedir(), '.claude', 'skills', 'md-review'));

const src = {
  skill: path.join(repo, 'skill'),
  core: path.join(repo, 'core'),
  ui: path.join(repo, 'ui'),
  exe: path.join(repo, 'app', 'src-tauri', 'target', 'release', 'md-review.exe'),
};

fs.mkdirSync(dest, { recursive: true });
const withExe = !opt('--no-exe') && fs.existsSync(src.exe);
// アプリが起動中だと exe を上書きできない。途中で止まるとスキルが欠けた状態になるので、何も消さないうちに確かめる
const destExe = path.join(dest, 'bin', 'md-review.exe');
if (withExe && fs.existsSync(destExe)) {
  try {
    fs.closeSync(fs.openSync(destExe, 'r+'));
  } catch (e) {
    console.error(`発行をやめました: ${destExe} が使用中です（${e.code}）。md-review アプリを閉じてから、もう一度実行してください。`);
    console.error('exe を入れずに発行するなら --no-exe を付けてください。');
    process.exit(1);
  }
}
for (const p of ['SKILL.md', 'scripts', 'templates', ...(withExe ? [path.join('bin', 'md-review.exe')] : [])]) {
  fs.rmSync(path.join(dest, p), { recursive: true, force: true });
}
// 以前の発行で入れた node_modules と package*.json は、もう使わないので消す
const removed = ['node_modules', 'package.json', 'package-lock.json'].filter((p) => fs.existsSync(path.join(dest, p)));
for (const p of removed) fs.rmSync(path.join(dest, p), { recursive: true, force: true });

const copied = [];
const put = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  copied.push(path.relative(dest, to) || '.');
};

put(path.join(src.skill, 'SKILL.md'), path.join(dest, 'SKILL.md'));
put(path.join(src.skill, 'scripts'), path.join(dest, 'scripts'));
for (const f of fs.readdirSync(src.core).filter((f) => f.endsWith('.js') || f.endsWith('.md'))) {
  put(path.join(src.core, f), path.join(dest, 'scripts', 'core', f));
}
put(src.ui, path.join(dest, 'templates'));
const vendorBytes = copyVendor(path.join(dest, 'scripts', 'vendor'));
copied.push(`scripts${path.sep}vendor（marked・mermaid ${(vendorBytes / 1024 / 1024).toFixed(1)} MB）`);
// どこに置かれても読み方が変わらないように、形式だけを決める package.json を置く（依存は書かない）。
// review.js は CommonJS（scripts/package.json）、core と vendor は ES モジュール。
// 置かないと、上のフォルダの package.json（"type": "module" の JS プロジェクトの中など）に左右される
for (const d of ['core', 'vendor']) {
  fs.writeFileSync(path.join(dest, 'scripts', d, 'package.json'), '{ "type": "module" }\n');
}

if (opt('--no-exe')) {
  console.log('exe: 飛ばしました（--no-exe）');
} else if (fs.existsSync(src.exe)) {
  put(src.exe, path.join(dest, 'bin', 'md-review.exe'));
} else {
  console.log('exe: release ビルドがないので飛ばしました（npm run dist で作れます）');
}

console.log(`発行先: ${dest}`);
for (const c of copied) console.log(`  -> ${c}`);
for (const r of removed) console.log(`  消した（もう使わない）: ${r}`);
