// 画面で使う外部ライブラリ（marked・mermaid）のうち、配るファイルだけをコピーする。
// アプリ（build-front.mjs → app/dist/vendor/）とスキル（publish-skill.mjs → scripts/vendor/）で同じものを使う。
//
//   marked  → <to>/marked.esm.js
//   mermaid → <to>/mermaid/（ESM 版の本体とチャンクだけ。source map は入れない）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nm = path.join(repo, 'node_modules');

/** to にコピーし、コピーしたバイト数を返す */
export function copyVendor(to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.join(to, 'mermaid'), { recursive: true });
  fs.copyFileSync(path.join(nm, 'marked', 'lib', 'marked.esm.js'), path.join(to, 'marked.esm.js'));
  const mmd = path.join(nm, 'mermaid', 'dist');
  fs.copyFileSync(path.join(mmd, 'mermaid.esm.min.mjs'), path.join(to, 'mermaid', 'mermaid.esm.min.mjs'));
  fs.cpSync(path.join(mmd, 'chunks', 'mermaid.esm.min'), path.join(to, 'mermaid', 'chunks', 'mermaid.esm.min'), {
    recursive: true,
    filter: (src) => !src.endsWith('.map'),
  });
  let bytes = 0;
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else bytes += fs.statSync(f).size;
    }
  })(to);
  return bytes;
}
