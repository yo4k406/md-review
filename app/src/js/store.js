/**
 * 1タブ分の「サーバ」。中身は core/review-store.js（スキルと共通）で、ここはファイル操作を Rust 側（invoke）に渡すだけ。
 * 書き込みは Rust 側が「最後に知っている更新時刻と今が同じとき」だけ行う（§8.1）。
 */
import { ReviewStore } from '../core/review-store.js';
import { encodePath } from '../core/render.js';
import { marked } from '../vendor/marked.esm.js';

marked.setOptions({ mangle: false, headerIds: false });

const { invoke } = window.__TAURI__.core;

export class TabStore extends ReviewStore {
  /** @param {{tab:string, root:string, kind:'dir'|'file', doc:string|null}} t open_target の戻り値 */
  constructor(t) {
    const tab = t.tab;
    super({
      root: t.root,
      firstDoc: t.doc,
      marked,
      mediaUrl: (rel) => `http://mdr.localhost/${tab}/${encodePath(rel)}`,
      mermaid: '/vendor/mermaid/mermaid.esm.min.mjs',
      iconUrl: (ext) => `http://mdr.localhost/_icon/${ext}`, // 既定のアプリのアイコン（Rust の icon.rs）
      io: {
        listDocs: (all) => invoke('list_md', { tab, all: !!all }),
        readMd: (rel) => invoke('read_md', { tab, rel }),
        readComments: (rels) => (rels.length ? invoke('read_comments_many', { tab, rels }) : []),
        writeComments: (rel, text, expect) => invoke('write_comments', { tab, rel, text, expect }),
        statDocs: (rels) => invoke('stat_docs', { tab, rels }),
        openFile: (rel) => invoke('open_file', { tab, rel }),
        revealFile: (rel) => invoke('reveal_file', { tab, rel }),
      },
    });
    this.tab = tab;
    this.kind = t.kind;
  }
}
