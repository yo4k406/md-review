/**
 * 1タブ分の「サーバ」。スキルの scripts/review.js の /api 部分を、WebView の中の JS に移したもの。
 * ファイルの読み書きは Rust 側（invoke）に頼み、分割・紐づけ・描画は core/ を使う。
 *
 * 挙動はスキルと揃えること（JSON の形式・書き戻すタイミング・ID の振り方）。
 * 揃っていないと、同じフォルダをスキルとアプリで交互に開いたときに指摘がずれる。
 */
import { splitBlocks, relink } from '../core/blocks.js';
import { renderBody, encodePath, esc } from '../core/render.js';
import { marked } from '../vendor/marked.esm.js';

marked.setOptions({ mangle: false, headerIds: false });

const { invoke } = window.__TAURI__.core;

/** 外部変更の取りこぼし対策。/api/state のたびに、この間隔より空いていれば mtime を確かめる */
const STAT_EVERY_MS = 2000;

export class TabStore {
  /** @param {{tab:string, root:string, kind:'dir'|'file', doc:string|null}} t open_target の戻り値 */
  constructor(t) {
    this.tab = t.tab;
    this.root = t.root;
    this.kind = t.kind;
    this.firstDoc = t.doc;
    this.docs = new Map(); // rel -> {blocks, comments, version, mtime, jsonMtime}
    this.all = null; // listDocs のキャッシュ（tree-changed で捨てる）
    this.lastStat = 0;
    this.queue = Promise.resolve(); // 同じタブの書き込みは1本ずつ
  }

  /* ---------- 一覧 ---------- */
  async listDocs() {
    if (!this.all) {
      const rels = await invoke('list_md', { tab: this.tab });
      this.all = rels.sort((a, b) => a.localeCompare(b, 'ja'));
    }
    return this.all;
  }

  async defaultDoc() {
    const all = await this.listDocs();
    return this.firstDoc && all.includes(this.firstDoc) ? this.firstDoc : all[0] || null;
  }

  /* ---------- 指摘ファイル ---------- */
  async loadComments(rel) {
    return this.parseComments(rel, await invoke('read_comments', { tab: this.tab, rel }));
  }

  /** read_comments の結果（null = ファイルなし）を指摘の配列にする */
  parseComments(rel, r) {
    if (!r) return { comments: [], mtime: 0 };
    try {
      const j = JSON.parse(r.text);
      return { comments: Array.isArray(j) ? j : j.comments || [], mtime: r.mtime };
    } catch (e) {
      console.error(`${rel}: comments.json を読めません — ${e.message}`);
      return { comments: [], mtime: r.mtime };
    }
  }

  /** ファイルから読み、いつの内容かを d.jsonMtime に覚える */
  async loadInto(rel, d) {
    const { comments, mtime } = await this.loadComments(rel);
    d.jsonMtime = mtime;
    return comments;
  }

  /**
   * 指摘ファイルに書く。false なら書いていない（外部で書き換えられていた）。
   * Rust 側は「最後に知っている更新時刻（d.jsonMtime）と今が同じとき」だけ書く。
   * スキルのサーバは確かめずに上書きするので、Claude が JSON を直している最中に開いていると変更が消えうる。
   */
  async saveComments(rel) {
    const d = this.docs.get(rel);
    let text = null; // null = ファイルを消す（開いただけのファイルに空 JSON を散らかさない）
    if (d.comments.length) {
      const payload = {
        source: rel,
        updated: new Date().toISOString(),
        comments: d.comments.map(({ match, blockIndex, ...c }) => c),
      };
      text = JSON.stringify(payload, null, 2) + '\n';
    }
    const r = await invoke('write_comments', { tab: this.tab, rel, text, expect: d.jsonMtime ?? 0 });
    if (!r.ok) {
      console.warn(`[競合] ${rel} — 指摘ファイルが外部で書き換えられていたので、読み直してから書きます`);
      return false;
    }
    d.jsonMtime = r.mtime; // 自分の書き込みを外部変更と誤認しないため
    return true;
  }

  /**
   * 指摘を変える操作（追加・状態変更・削除）。書く前に外部で変わっていたら、
   * ファイルから読み直してから同じ操作をやり直す（相手の変更も自分の操作も消さない）。
   * @param fn  (d) => [status, body]。読み直した後にもう一度呼ばれることがある
   */
  async mutate(rel, fn) {
    const d = await this.ensure(rel);
    let res = fn(d);
    if (res[0] !== 200) return res;
    if (await this.saveComments(rel)) return res;
    await this.reloadComments(rel);
    res = fn(d);
    if (res[0] === 200 && !(await this.saveComments(rel))) return [409, { error: '指摘ファイルが書き換え中です。もう一度試してください' }];
    return res;
  }

  /* ---------- ドキュメントの状態 ---------- */
  async rebuild(rel, reason) {
    const md = await invoke('read_md', { tab: this.tab, rel });
    const d = this.docs.get(rel) || { version: 0 };
    d.blocks = splitBlocks(md.text);
    const src = d.comments?.length ? d.comments : await this.loadInto(rel, d);
    d.comments = relink(src, d.blocks);
    d.version = (d.version || 0) + 1;
    d.mtime = md.mtime;
    this.docs.set(rel, d);
    // スキルと同じく、紐づけ直したアンカーを書き戻す。
    // 外部で JSON が書き換えられていたら、そちらを読み直して紐づけ直してから書く
    if (!(await this.saveComments(rel))) {
      d.comments = relink(await this.loadInto(rel, d), d.blocks);
      await this.saveComments(rel); // ここでも負けたら次の確認で拾う
    }
    const tally = d.comments.reduce((a, c) => ((a[c.match.how] = (a[c.match.how] || 0) + 1), a), {});
    console.log(`[${reason}] ${rel} — ブロック ${d.blocks.length} / 指摘 ${d.comments.length}`, d.comments.length ? tally : '');
  }

  async reloadComments(rel) {
    const d = this.docs.get(rel);
    const { comments, mtime } = await this.loadComments(rel);
    d.comments = relink(comments, d.blocks);
    d.version++;
    d.jsonMtime = mtime;
    console.log(`[指摘の外部更新] ${rel} — ${d.comments.length} 件を読み直しました`);
  }

  async ensure(rel) {
    if (!this.docs.has(rel)) await this.rebuild(rel, '読み込み');
    return this.docs.get(rel);
  }

  /** Rust からの変更通知で呼ばれる。/api の処理と同じ列に並べる（読み直しと書き込みを交差させない） */
  refresh(rels) {
    const run = this.queue.then(() => this.#refresh(rels));
    this.queue = run.catch(() => {});
    return run;
  }

  /** mtime が自分の知っている値と違うときだけ動く。読み直した rel の一覧を返す */
  async #refresh(rels) {
    const changed = [];
    const opened = rels.filter((r) => this.docs.has(r));
    if (!opened.length) return changed;
    const stats = await invoke('stat_docs', { tab: this.tab, rels: opened });
    for (const s of stats) {
      const d = this.docs.get(s.rel);
      if (s.md_mtime === null) continue; // 消えた。一覧の更新で外れる
      const jsonChanged = s.json_mtime !== d.jsonMtime && s.json_mtime;
      if (s.md_mtime !== d.mtime) {
        // MD と JSON が同時に変わった（Claude が直して返信を書いた、など）ときは、
        // メモリ上の古い指摘で紐づけ直さず、ファイルから読ませる
        if (jsonChanged) d.comments = [];
        await this.rebuild(s.rel, 'MD更新');
        changed.push(s.rel);
      } else if (jsonChanged) {
        await this.reloadComments(s.rel);
        changed.push(s.rel);
      }
    }
    return changed;
  }

  onTreeChanged() {
    this.all = null;
  }

  async docIndex() {
    const all = await this.listDocs();
    // 開いていないファイルの指摘は、あるものだけをまとめて読む
    const files = new Map(
      (await invoke('read_comments_many', { tab: this.tab, rels: all.filter((r) => !this.docs.has(r)) })).map((r) => [r.rel, r])
    );
    const out = [];
    for (const rel of all) {
      const cs = this.docs.has(rel) ? this.docs.get(rel).comments : this.parseComments(rel, files.get(rel)).comments;
      const i = rel.lastIndexOf('/');
      out.push({
        rel,
        dir: i < 0 ? '' : rel.slice(0, i),
        name: i < 0 ? rel : rel.slice(i + 1),
        open: cs.filter((c) => c.status === 'open').length,
        total: cs.length,
      });
    }
    // タブ名の横の未対応件数。レビュー画面は一覧を定期的に取りに来るので、そのついでに知らせる
    this.onCount?.(out.reduce((a, d) => a + d.open, 0));
    return out;
  }

  /* ---------- 描画 ---------- */
  mediaUrl = (rel) => `http://mdr.localhost/${this.tab}/${encodePath(rel)}`;
  docUrl = (rel, hash) => `/?doc=${encodeURIComponent(rel)}${hash}`;

  async renderBody(rel) {
    const d = await this.ensure(rel);
    const known = new Set(await this.listDocs());
    return renderBody(d.blocks, rel, { marked, known, mediaUrl: this.mediaUrl, docUrl: this.docUrl });
  }

  /* ---------- /api ---------- */
  nextId(comments) {
    const n = comments.reduce((m, c) => Math.max(m, Number(String(c.id).replace(/\D/g, '')) || 0), 0);
    return `c-${String(n + 1).padStart(3, '0')}`;
  }

  /** fetch の代わり。戻り値は [status, body] */
  handle(url, method, body) {
    // 状態を変える処理が同時に走らないよう、1本の列に並べる
    const run = this.queue.then(() => this.#handle(url, method, body));
    this.queue = run.catch(() => {});
    return run;
  }

  async #handle(url, method, body) {
    const all = await this.listDocs();
    const rel = url.searchParams.get('doc');
    const valid = rel && all.includes(rel);

    if (url.pathname === '/api/docs') return [200, { root: this.root, docs: await this.docIndex() }];
    if (!valid) return [400, { error: 'doc を指定してください' }];

    if (url.pathname === '/api/state' && method === 'GET') {
      if (Date.now() - this.lastStat > STAT_EVERY_MS) {
        this.lastStat = Date.now();
        await this.#refresh([rel]); // いまは列の中にいるので、列に並ばない方を呼ぶ
      }
      const d = await this.ensure(rel);
      return [200, { version: d.version, comments: d.comments, blocks: d.blocks.length }];
    }

    if (url.pathname === '/api/comments' && method === 'POST') {
      const data = parse(body);
      return this.mutate(rel, (d) => {
        const b = d.blocks[data.blockIndex];
        if (!b) return [400, { error: 'unknown block' }];
        const c = {
          id: this.nextId(d.comments),
          body: String(data.body || '').trim(),
          quote: String(data.quote || '').trim() || null,
          status: 'open',
          created: new Date().toISOString(),
          anchor: { hash: b.hash, index: b.index, type: b.type, path: b.path, prevHash: b.prevHash, nextHash: b.nextHash, content: b.content },
        };
        d.comments.push({ ...c, blockIndex: b.index, match: { how: 'exact', score: 1 } });
        return [200, c];
      });
    }

    const m = url.pathname.match(/^\/api\/comments\/([\w-]+)$/);
    if (m && method === 'DELETE') {
      return this.mutate(rel, (d) => {
        if (!d.comments.some((x) => x.id === m[1])) return [404, { error: 'not found' }];
        d.comments = d.comments.filter((x) => x.id !== m[1]);
        return [200, { ok: true }];
      });
    }
    if (m && method === 'PATCH') {
      const data = parse(body);
      return this.mutate(rel, (d) => {
        const c = d.comments.find((x) => x.id === m[1]);
        if (!c) return [404, { error: 'not found' }];
        for (const k of ['status', 'body', 'reply']) if (k in data) c[k] = data[k];
        c.updated = new Date().toISOString();
        return [200, c];
      });
    }
    return [404, { error: 'not found' }];
  }

  /* ---------- ページ ---------- */
  /** スキルの renderPage と同じ置き換えで、レビュー画面の HTML 全体を作る */
  async renderPage(rel, tpl) {
    const fill = (s, k, v) => s.replaceAll(k, () => v);
    const name = rel.split('/').pop();
    let html = tpl.html;
    html = fill(html, '{{TITLE}}', esc(name));
    html = fill(html, '{{ROOT}}', esc(this.root));
    html = fill(html, '{{DOC}}', esc(rel));
    html = fill(html, '{{MERMAID}}', '/vendor/mermaid/mermaid.esm.min.mjs');
    html = fill(html, '{{CSS}}', tpl.css);
    html = fill(html, '{{BODY}}', await this.renderBody(rel));
    html = fill(html, '{{JS}}', tpl.js);
    return html;
  }
}

function parse(body) {
  try { return JSON.parse(body || '{}'); } catch { return {}; }
}
