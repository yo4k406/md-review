// app/dist/ に、アプリに埋め込む画面一式を組み立てる。
//   app/src/*   → dist/          シェル・ローダー・store
//   core/*.js   → dist/core/     スキルと共通の処理
//   ui/*        → dist/ui/       レビュー画面のテンプレート
//   marked      → dist/vendor/marked.esm.js
//   mermaid     → dist/vendor/mermaid/（ESM 版の本体とチャンクだけ。source map は入れない）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(repo, 'app', 'dist');
const nm = path.join(repo, 'node_modules');
const noMap = (src) => !src.endsWith('.map');

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(repo, 'app', 'src'), dist, { recursive: true });
fs.cpSync(path.join(repo, 'core'), path.join(dist, 'core'), { recursive: true });
fs.cpSync(path.join(repo, 'ui'), path.join(dist, 'ui'), { recursive: true });

fs.mkdirSync(path.join(dist, 'vendor', 'mermaid'), { recursive: true });
fs.copyFileSync(path.join(nm, 'marked', 'lib', 'marked.esm.js'), path.join(dist, 'vendor', 'marked.esm.js'));
const mmd = path.join(nm, 'mermaid', 'dist');
fs.copyFileSync(path.join(mmd, 'mermaid.esm.min.mjs'), path.join(dist, 'vendor', 'mermaid', 'mermaid.esm.min.mjs'));
fs.cpSync(path.join(mmd, 'chunks', 'mermaid.esm.min'), path.join(dist, 'vendor', 'mermaid', 'chunks', 'mermaid.esm.min'), {
  recursive: true,
  filter: noMap,
});

let bytes = 0, files = 0;
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f);
    else { bytes += fs.statSync(f).size; files++; }
  }
})(dist);
console.log(`app/dist: ${files} files, ${(bytes / 1024 / 1024).toFixed(1)} MB`);
