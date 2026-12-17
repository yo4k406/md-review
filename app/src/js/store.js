/**
 * 1タブ分の「サーバ」。中身は core/review-store.js（スキルと共通）で、ここはファイル操作を Rust 側（invoke）に渡すだけ。
 * 書き込みは Rust 側が「最後に知っている更新時刻と今が同じとき」だけ行う（§8.1）。
 */
import { ReviewStore } from '../core/review-store.js';
import { encodePath } from '../core/render.js';
import { marked } from '../vendor/marked.esm.js';
import * as settings from './settings.js';

marked.setOptions({ mangle: false, headerIds: false });

const { invoke } = window.__TAURI__.core;

/** 既定の観点の一覧（core/viewpoints.md。アプリに同梱） */
let defaultVp = null;
const defaultViewpoints = () =>
  (defaultVp ??= fetch(new URL('../core/viewpoints.md', import.meta.url)).then((r) => (r.ok ? r.text() : '')));
/** Claude Code の場所。起動中に入れられることもあるので、見つからなければ毎回探す */
let claudeAt = null;
const findClaude = async () => (claudeAt ??= await invoke('find_claude'));

export class TabStore extends ReviewStore {
  /** @param {{tab:string, root:string, kind:'dir'|'file', doc:string|null}} t open_target の戻り値 */
  constructor(t) {
    const tab = t.tab;
    super({
      root: t.root,
      firstDoc: t.doc,
      single: t.kind === 'file',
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
        readAi: (rel) => invoke('read_ai', { tab, rel }),
        readAiMany: (rels) => (rels.length ? invoke('read_ai_many', { tab, rels }) : []),
        writeAi: (rel, text, expect) => invoke('write_ai', { tab, rel, text, expect }),
        openFile: (rel) => invoke('open_file', { tab, rel }),
        revealFile: (rel) => invoke('reveal_file', { tab, rel }),
        // ツリーの右クリック「新しいタブで開く」。シェルの openTarget に渡す（同じ対象のタブがあればそこへ切り替わる）
        openInNewTab: (rel) => window.mdr.open(`${t.root.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`),
        readViewpoints: () => invoke('read_viewpoints', { tab }),
        defaultViewpoints,
        findClaude,
        runClaude: (prompt, deny, opts = {}) => invoke('run_claude', { tab, prompt, deny, agent: opts.agent || null, model: settings.aiModel(), office: !!opts.office }),
        cancelClaude: () => invoke('cancel_claude', { tab }),
      },
    });
    this.tab = tab;
    this.kind = t.kind;
  }
}
