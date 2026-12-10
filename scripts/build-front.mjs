// app/dist/ に、アプリに埋め込む画面一式を組み立てる。
//   app/src/*   → dist/          シェル・ローダー・store
//   core/*.js   → dist/core/     スキルと共通の処理
//   ui/*        → dist/ui/       レビュー画面のテンプレート
//   marked・mermaid → dist/vendor/（scripts/vendor.mjs。スキルと同じもの）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyVendor } from './vendor.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(repo, 'app', 'dist');

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(repo, 'app', 'src'), dist, { recursive: true });
fs.cpSync(path.join(repo, 'core'), path.join(dist, 'core'), { recursive: true });
fs.cpSync(path.join(repo, 'ui'), path.join(dist, 'ui'), { recursive: true });

copyVendor(path.join(dist, 'vendor'));

let bytes = 0, files = 0;
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f);
    else { bytes += fs.statSync(f).size; files++; }
  }
})(dist);
console.log(`app/dist: ${files} files, ${(bytes / 1024 / 1024).toFixed(1)} MB`);
