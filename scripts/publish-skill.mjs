// md-review スキルを、このリポジトリからスキルフォルダへ発行する。
// スキルのソースはすべてこのリポジトリが正。スキルフォルダのファイルは手で直さないこと。
//
//   node scripts/publish-skill.mjs [--dest <フォルダ>] [--no-exe] [--no-install]
//
//   skill/SKILL.md          → <dest>/SKILL.md
//   skill/scripts/*         → <dest>/scripts/
//   skill/package*.json     → <dest>/
//   core/*.js               → <dest>/scripts/core/
//   ui/*                    → <dest>/templates/
//   release の md-review.exe → <dest>/bin/md-review.exe（あれば。--no-exe で飛ばす）
//
// 既定の発行先は ~/.claude/skills/md-review。発行したもの（SKILL.md・scripts/・templates/・bin/md-review.exe）は
// いったん消してから置き直す。node_modules/ と bin/md-review-data/（アプリの設定）には触らない。
// package.json が変わったときだけ、発行先で npm install を走らせる（--no-install で飛ばす）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
const pkgBefore = read(path.join(dest, 'package.json'));

fs.mkdirSync(dest, { recursive: true });
for (const p of ['SKILL.md', 'scripts', 'templates', path.join('bin', 'md-review.exe')]) {
  fs.rmSync(path.join(dest, p), { recursive: true, force: true });
}

const copied = [];
const put = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  copied.push(path.relative(dest, to) || '.');
};

put(path.join(src.skill, 'SKILL.md'), path.join(dest, 'SKILL.md'));
put(path.join(src.skill, 'scripts'), path.join(dest, 'scripts'));
for (const f of ['package.json', 'package-lock.json']) put(path.join(src.skill, f), path.join(dest, f));
for (const f of fs.readdirSync(src.core).filter((f) => f.endsWith('.js'))) {
  put(path.join(src.core, f), path.join(dest, 'scripts', 'core', f));
}
put(src.ui, path.join(dest, 'templates'));

if (opt('--no-exe')) {
  console.log('exe: 飛ばしました（--no-exe）');
} else if (fs.existsSync(src.exe)) {
  put(src.exe, path.join(dest, 'bin', 'md-review.exe'));
} else {
  console.log('exe: release ビルドがないので飛ばしました（npm run dist で作れます）');
}

console.log(`発行先: ${dest}`);
for (const c of copied) console.log(`  -> ${c}`);

const pkgAfter = read(path.join(dest, 'package.json'));
const needInstall = pkgBefore !== pkgAfter || !fs.existsSync(path.join(dest, 'node_modules'));
if (needInstall && !opt('--no-install')) {
  console.log('package.json が変わったので npm install を実行します');
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  execFileSync(npm, ['install', '--no-audit', '--no-fund'], { cwd: dest, stdio: 'inherit', shell: process.platform === 'win32' });
}
