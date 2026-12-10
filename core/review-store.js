/**
 * 1つの対象（フォルダか MD ファイル1つ）分の「指摘の管理」。レビュー画面からの /api/* に答える。
 * スキル（Node の HTTP サーバ）とデスクトップ版（WebView2 の中の JS）の両方で使う。Node の API には依存しない。
 *
 * ファイルの扱いは環境ごとに違うので、呼び出し側から io として受け取る。
 *   io.listDocs(all)                    → [rel] か { files: [rel], dirs: [rel], truncated }（並びは問わない。ここで並べる）
 *        all が偽なら表（core/kinds.js）にある拡張子だけ。真なら「すべて表示」：表に無いファイルと、空のフォルダ（dirs）も
 *        （見ないフォルダは node_modules・review と '.' 始まり。件数は LIST_LIMIT まで。超えたら truncated）
 *   io.readMd(rel)                      → { text, mtime }（MD とテキスト。画像と Office などは読まない）
 *   io.readComments(rels)               → [{ rel, text, mtime }]（指摘ファイルがあるものだけ）
 *   io.writeComments(rel, text, expect) → { ok, mtime }
 *        text が null ならファイルを消す。今の更新時刻が expect（無ければ 0）と違えば書かずに ok: false
 *   io.statDocs(rels)                   → [{ rel, md_mtime, json_mtime }]（無いものは null か 0）
 *   io.openFile(rel)                    → 既定のアプリで開く（画像と external だけ。無ければ /api/open は 501）
 *   io.revealFile(rel)                  → エクスプローラーでそのファイルの場所を開く（ファイル自体は開かない。無ければ /api/reveal は 501）
 *
 * 書き込みを条件付きにしているのは、Claude が JSON を直している最中に古い内容で上書きして、その変更を消さないため。
 * JSON の形式・書き戻すタイミング・ID の振り方はスキルとアプリで同じでなければならない（ここが1か所なのはそのため）。
 */
import { splitBlocks, splitTextBlocks, relink } from './blocks.js';
import { sha1 } from './sha1.js';
import { renderBody, renderText, renderImage, renderExternal, renderOther, esc } from './render.js';
import { kindOf, isReviewable, isOpenable, hasText } from './kinds.js';

/** 次の指摘 ID（c-001 形式）。既存の最大の番号 + 1 */
export function nextId(comments) {
  const n = comments.reduce((m, c) => Math.max(m, Number(String(c.id).replace(/\D/g, '')) || 0), 0);
  return `c-${String(n + 1).padStart(3, '0')}`;
}

/** 指摘ファイルの中身（無ければ null / undefined）を指摘の配列にする */
export function parseComments(rel, r) {
  if (!r) return { comments: [], mtime: 0 };
  try {
    const j = JSON.parse(r.text);
    return { comments: Array.isArray(j) ? j : j.comments || [], mtime: r.mtime };
  } catch (e) {
    console.error(`${rel}: comments.json を読めません — ${e.message}`);
    return { comments: [], mtime: r.mtime };
  }
}

/** 指摘ファイルに書く文字列。指摘が無ければ null（開いただけのファイルに空 JSON を散らかさない） */
export function commentsText(rel, comments) {
  if (!comments.length) return null;
  const payload = {
    source: rel,
    updated: new Date().toISOString(),
    comments: comments.map(({ match, blockIndex, ...c }) => c),
  };
  return JSON.stringify(payload, null, 2) + '\n';
}

const errText = (e) => String(e?.message || e);

const parseBody = (body) => {
  if (body && typeof body === 'object') return body;
  try { return JSON.parse(body || '{}'); } catch { return {}; }
};

/** 「すべて表示」で一覧に出す上限。超えた分は出さない（ツリーが重くなりすぎないように） */
export const LIST_LIMIT = 5000;

const byName = (a, b) => a.localeCompare(b, 'ja');

export class ReviewStore {
  /**
   * @param {object} o
   * @param {string} o.root        対象のフォルダ（画面に出す）
   * @param {string|null} o.firstDoc MD ファイル1つを開いたときのファイル名
   * @param {object} o.io          上のファイル操作
   * @param {object} o.marked      marked
   * @param {(rel:string)=>string} o.mediaUrl 画像の URL
   * @param {(rel:string, hash:string)=>string} [o.docUrl] 別の MD を開く URL
   * @param {string} [o.mermaid]   mermaid の ESM の URL（無ければ ''）
   * @param {number} [o.statEveryMs] /api/state のたびに、この間隔より空いていれば更新時刻を確かめる（監視の取りこぼし対策）
   * @param {(rel:string)=>void} [o.onOpen] MD を初めて読み込んだとき（スキルはここで監視を始める）
   * @param {(ext:string)=>string} [o.iconUrl] Office などのファイルのアイコン（既定のアプリのもの）の URL。無ければ画面の共通アイコン
   */
  constructor(o) {
    this.root = o.root;
    this.firstDoc = o.firstDoc || null;
    this.io = o.io;
    this.marked = o.marked;
    this.mediaUrl = o.mediaUrl;
    this.docUrl = o.docUrl || ((rel, hash) => `/?doc=${encodeURIComponent(rel)}${hash}`);
    this.mermaid = o.mermaid || '';
    this.statEveryMs = o.statEveryMs ?? 2000;
    this.onOpen = o.onOpen || null;
    this.iconUrl = o.iconUrl || null;
    this.onCount = null; // (未対応の合計) => void。一覧を作るたびに呼ぶ（アプリのタブの件数表示）
    this.docs = new Map(); // rel -> {blocks, comments, version, mtime, jsonMtime, bodySig}
    this.lists = new Map(); // all(true/false) -> { files, dirs, truncated }。onTreeChanged で捨てる
    this.lastStat = 0;
    this.queue = Promise.resolve(); // 状態を変える処理は1本ずつ
  }

  /** 読み直しと書き込みを交差させないよう、1本の列に並べる */
  #enqueue(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /* ---------- 一覧 ---------- */
  /** ツリーに出すもの。all が真なら「すべて表示」（表に無いファイルと空のフォルダも） */
  async listing(all = false) {
    all = !!all;
    if (!this.lists.has(all)) {
      const r = await this.io.listDocs(all);
      const l = Array.isArray(r) ? { files: r, dirs: [], truncated: false } : r;
      this.lists.set(all, {
        files: l.files.slice().sort(byName),
        dirs: all ? (l.dirs || []).slice().sort(byName) : [],
        truncated: !!l.truncated,
      });
    }
    return this.lists.get(all);
  }

  /** 表にある拡張子のファイル（MD・テキスト・画像・Office など） */
  async listDocs() {
    return (await this.listing(false)).files;
  }

  /** レビュー画面に出せるか。表に無いファイルは「すべて表示」の一覧にあるときだけ */
  async canShow(rel) {
    if (!rel) return false;
    if (kindOf(rel)) return (await this.listDocs()).includes(rel);
    return (await this.listing(true)).files.includes(rel);
  }

  /** ツリーに出すファイル・フォルダの追加・削除・改名があったとき */
  onTreeChanged() {
    this.lists.clear();
  }

  async defaultDoc() {
    const all = await this.listDocs();
    if (this.firstDoc && all.includes(this.firstDoc) && isReviewable(this.firstDoc)) return this.firstDoc;
    // MD を優先し、無ければテキスト・画像。Office などは最初には出さない（開くと既定のアプリが立ち上がる印象になる）
    return all.find((r) => kindOf(r) === 'md') || all.find((r) => kindOf(r) === 'text' || kindOf(r) === 'image') || null;
  }

  async docIndex(showAll = false) {
    const all = (await this.listing(showAll)).files;
    // 開いていないファイルの指摘は、あるものだけをまとめて読む
    const want = all.filter((r) => !this.docs.has(r) && isReviewable(r));
    const files = new Map((want.length ? await this.io.readComments(want) : []).map((r) => [r.rel, r]));
    const out = all.map((rel) => {
      const cs = this.docs.has(rel) ? this.docs.get(rel).comments : parseComments(rel, files.get(rel)).comments;
      const i = rel.lastIndexOf('/');
      return {
        rel,
        kind: kindOf(rel) || 'other',
        ...(this.#icon(rel) ? { icon: this.#icon(rel) } : {}),
        dir: i < 0 ? '' : rel.slice(0, i),
        name: i < 0 ? rel : rel.slice(i + 1),
        open: cs.filter((c) => c.status === 'open').length,
        total: cs.length,
      };
    });
    this.onCount?.(out.reduce((a, d) => a + d.open, 0));
    return out;
  }

  /** Office などのファイルのアイコンの URL（iconUrl が無ければ null） */
  #icon(rel) {
    if (!this.iconUrl || kindOf(rel) !== 'external') return null;
    return this.iconUrl(rel.slice(rel.lastIndexOf('.') + 1).toLowerCase());
  }

  /* ---------- 指摘ファイル ---------- */
  /** 読めない・JSON として壊れている（書いている途中など）ときは投げる。「指摘ゼロ」として扱うと全部消える */
  async #loadComments(rel) {
    const [r] = await this.io.readComments([rel]);
    const hit = r && r.rel === rel ? r : null;
    if (hit) JSON.parse(hit.text); // 壊れていれば SyntaxError
    return parseComments(rel, hit);
  }

  /** ファイルから読み、いつの内容かを d.jsonMtime に覚える */
  async #loadInto(rel, d) {
    const { comments, mtime } = await this.#loadComments(rel);
    d.jsonMtime = mtime;
    return comments;
  }

  /** 指摘ファイルに書く。false なら書いていない（外部で書き換えられていた） */
  async #save(rel) {
    const d = this.docs.get(rel);
    const r = await this.io.writeComments(rel, commentsText(rel, d.comments), d.jsonMtime ?? 0);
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
   * ファイルに書けたときだけメモリに残す。書けなければ操作の前に戻してエラーを返す
   * （メモリにだけ指摘が残ると、画面には出るのにファイルには無く、次に読み直したときに消える）。
   * @param fn  (d) => [status, body]。読み直した後にもう一度呼ばれることがある
   */
  async #mutate(rel, fn) {
    const d = await this.ensure(rel);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt) await this.#reloadComments(rel);
      } catch (e) {
        return [503, { error: `指摘ファイルを読めませんでした（ほかのアプリが使用中の可能性があります）— ${errText(e)}` }];
      }
      const before = d.comments;
      d.comments = before.map((c) => ({ ...c })); // fn はこの写しを書き換える
      const res = fn(d);
      if (res[0] !== 200) { d.comments = before; return res; }
      let ok;
      try {
        ok = await this.#save(rel);
      } catch (e) {
        d.comments = before;
        console.error(`[書き込み失敗] ${rel} — ${errText(e)}`);
        return [503, { error: `指摘ファイルに書き込めませんでした（ほかのアプリが使用中の可能性があります）— ${errText(e)}` }];
      }
      if (ok) return res;
      d.comments = before;
    }
    return [409, { error: '指摘ファイルが書き換え中です。もう一度試してください' }];
  }

  /* ---------- ドキュメントの状態 ---------- */
  /** @param reload 指摘もファイルから読み直す（MD と JSON が同時に変わったとき） */
  async #rebuild(rel, reason, reload = false) {
    const kind = kindOf(rel);
    // 画像と Office などは中身を読まない（ブロックも無い）。更新時刻だけ見る
    const md = hasText(rel)
      ? await this.io.readMd(rel)
      : { text: '', mtime: (await this.io.statDocs([rel]))[0]?.md_mtime ?? 0 };
    const first = !this.docs.has(rel);
    const d = this.docs.get(rel) || { version: 0 };
    d.blocks = kind === 'md' ? splitBlocks(md.text) : kind === 'text' ? splitTextBlocks(md.text) : [];
    let src = d.comments || [];
    if (reload || !src.length) {
      try {
        src = await this.#loadInto(rel, d);
      } catch (e) {
        // 読めない（使用中・書きかけ）。手元の指摘で表示を続け、更新時刻をあり得ない値にして
        // 書き込みを止める（読めない JSON を上書きしない）。次の確認で読み直す
        console.error(`[読み込み失敗] ${rel} — ${errText(e)}`);
        d.jsonMtime = -1;
      }
    }
    d.comments = relink(src, d.blocks);
    // 版は「本文が変わった」印。画面は版が変わると読み直す。中身が同じなら（Excel を保存した、
    // 保存し直しただけ、など）上げない。指摘の変化は画面が /api/state の comments で拾う
    const sig = sha1(md.text);
    if (first || sig !== d.bodySig) d.version = (d.version || 0) + 1;
    d.bodySig = sig;
    d.mtime = md.mtime;
    this.docs.set(rel, d);
    // 紐づけ直したアンカーを書き戻す。外部で JSON が書き換えられていたら、そちらを読み直して紐づけ直してから書く
    // 書けなくても表示は続ける（アンカーの書き戻しは次に書けたときでよい）
    try {
      if (!(await this.#save(rel))) {
        d.comments = relink(await this.#loadInto(rel, d), d.blocks);
        await this.#save(rel); // ここでも負けたら次の確認で拾う
      }
    } catch (e) {
      console.warn(`[書き戻し失敗] ${rel} — ${errText(e)}`);
    }
    if (first) this.onOpen?.(rel);
    const tally = d.comments.reduce((a, c) => ((a[c.match.how] = (a[c.match.how] || 0) + 1), a), {});
    console.log(`[${reason}] ${rel} — ブロック ${d.blocks.length} / 指摘 ${d.comments.length}` + (d.comments.length ? ` ${JSON.stringify(tally)}` : ''));
  }

  async #reloadComments(rel) {
    const d = this.docs.get(rel);
    const { comments, mtime } = await this.#loadComments(rel);
    d.comments = relink(comments, d.blocks); // 版は上げない（本文は変わっていない。画面はカードだけ描き直す）
    d.jsonMtime = mtime;
    console.log(`[指摘の外部更新] ${rel} — ${d.comments.length} 件を読み直しました`);
  }

  /** MD を読み込んでいなければ読み込む */
  async ensure(rel) {
    if (!this.docs.has(rel)) await this.#rebuild(rel, '読み込み');
    return this.docs.get(rel);
  }

  /** 外部での変更を確かめて読み直す（監視からの通知で呼ぶ）。読み直した rel の一覧を返す */
  refresh(rels) {
    return this.#enqueue(() => this.#refresh(rels));
  }

  /** 更新時刻が自分の知っている値と違うときだけ動く */
  async #refresh(rels) {
    const changed = [];
    const opened = rels.filter((r) => this.docs.has(r));
    if (!opened.length) return changed;
    for (const s of await this.io.statDocs(opened)) {
      const d = this.docs.get(s.rel);
      if (!d || !s.md_mtime) continue; // 消えた。一覧の更新で外れる
      const jsonChanged = s.json_mtime && s.json_mtime !== d.jsonMtime;
      try {
        if (s.md_mtime !== d.mtime) {
          // MD と JSON が同時に変わった（Claude が直して返信を書いた、など）ときは、
          // メモリ上の古い指摘で紐づけ直さず、ファイルから読ませる
          await this.#rebuild(s.rel, 'MD更新', jsonChanged);
          changed.push(s.rel);
        } else if (jsonChanged) {
          await this.#reloadComments(s.rel);
          changed.push(s.rel);
        }
      } catch (e) {
        // 読めなかった（使用中など）。手元の内容のまま、次の確認でまた試す
        console.warn(`[読み直し失敗] ${s.rel} — ${errText(e)}`);
      }
    }
    return changed;
  }

  /* ---------- /api ---------- */
  /**
   * レビュー画面からの /api/* に答える。戻り値は [status, body]（body はそのまま JSON にする値）
   * @param {URL} url
   * @param {string} method
   * @param {string|object} [body]
   */
  handle(url, method, body) {
    return this.#enqueue(() => this.#handle(url, method, body));
  }

  async #handle(url, method, body) {
    if (url.pathname === '/api/docs') {
      if (url.searchParams.get('all') !== '1') return [200, { root: this.root, docs: await this.docIndex() }];
      const { dirs, truncated } = await this.listing(true);
      return [200, { root: this.root, docs: await this.docIndex(true), dirs, truncated, limit: LIST_LIMIT }];
    }

    const rel = url.searchParams.get('doc');
    if (!(await this.canShow(rel))) return [400, { error: 'doc を指定してください' }];

    // エクスプローラーでそのファイルの場所を開く（ファイル自体は開かない。実行もしない）
    if (url.pathname === '/api/reveal' && method === 'POST') {
      if (!this.io.revealFile) return [501, { error: 'この環境では開けません' }];
      try {
        await this.io.revealFile(rel);
        return [200, { ok: true }];
      } catch (e) {
        return [500, { error: String(e?.message || e) }];
      }
    }
    // 表に無いファイル（「すべて表示」で出たもの）は、ファイル名を出すだけ。指摘は書けない
    if (!kindOf(rel)) {
      if (url.pathname === '/api/state' && method === 'GET') return [200, { version: 0, comments: [], blocks: 0 }];
      return [400, { error: 'このファイルには指摘を書けません' }];
    }

    // 既定のアプリで開く（Word・Excel・draw.io など。画像も）
    if (url.pathname === '/api/open' && method === 'POST') {
      if (!isOpenable(rel)) return [400, { error: 'このファイルは既定のアプリで開けません' }];
      if (!this.io.openFile) return [501, { error: 'この環境では開けません' }];
      try {
        await this.io.openFile(rel);
        return [200, { ok: true }];
      } catch (e) {
        return [500, { error: String(e?.message || e) }];
      }
    }
    if (!isReviewable(rel)) return [400, { error: 'このファイルはレビュー画面では開けません' }];

    if (url.pathname === '/api/state' && method === 'GET') {
      if (Date.now() - this.lastStat > this.statEveryMs) {
        this.lastStat = Date.now();
        // いまは列の中にいるので、列に並ばない方を呼ぶ。読めなければ今の内容で答え、次の確認でまた試す
        try { await this.#refresh([rel]); } catch (e) { console.warn(`[確認失敗] ${rel} — ${errText(e)}`); }
      }
      const d = await this.ensure(rel);
      return [200, { version: d.version, comments: d.comments, blocks: d.blocks.length }];
    }

    if (url.pathname === '/api/comments' && method === 'POST') {
      const data = parseBody(body);
      if (data.scope === 'doc') {
        // ファイル全体への指摘。アンカーは持たない
        return this.#mutate(rel, (d) => {
          const c = {
            id: nextId(d.comments),
            scope: 'doc',
            body: String(data.body || '').trim(),
            quote: null,
            status: 'open',
            created: new Date().toISOString(),
            anchor: null,
          };
          d.comments.push({ ...c, blockIndex: null, match: { how: 'doc', score: 1 } });
          return [200, c];
        });
      }
      return this.#mutate(rel, (d) => {
        const b = d.blocks[data.blockIndex];
        if (!b) return [400, { error: 'unknown block' }];
        const c = {
          id: nextId(d.comments),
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
      return this.#mutate(rel, (d) => {
        if (!d.comments.some((x) => x.id === m[1])) return [404, { error: 'not found' }];
        d.comments = d.comments.filter((x) => x.id !== m[1]);
        return [200, { ok: true }];
      });
    }
    if (m && method === 'PATCH') {
      const data = parseBody(body);
      return this.#mutate(rel, (d) => {
        const c = d.comments.find((x) => x.id === m[1]);
        if (!c) return [404, { error: 'not found' }];
        for (const k of ['status', 'body', 'reply']) if (k in data) c[k] = data[k];
        c.updated = new Date().toISOString();
        return [200, c];
      });
    }
    return [404, { error: 'not found' }];
  }

  /* ---------- 描画 ---------- */
  async renderBody(rel) {
    const kind = kindOf(rel);
    if (!kind) return renderOther(rel);
    const d = await this.ensure(rel);
    if (kind === 'text') return renderText(d.blocks);
    if (kind === 'image') return renderImage(rel, this.mediaUrl);
    if (kind === 'external') return renderExternal(rel, this.#icon(rel));
    const known = new Set(await this.listDocs());
    return renderBody(d.blocks, rel, { marked: this.marked, known, mediaUrl: this.mediaUrl, docUrl: this.docUrl });
  }

  /**
   * レビュー画面の HTML 全体を作る。
   * @param {{html:string, css:string, js:string}} tpl  templates の review.html / review.css / review.client.js
   */
  renderPage(rel, tpl) {
    return this.#enqueue(() => this.#renderPage(rel, tpl)); // 読み込み（書き戻しを含む）を /api と交差させない
  }

  async #renderPage(rel, tpl) {
    // 置換値に $ が含まれると特殊記号として解釈されるので必ず関数で返す。同じ印が複数あるので replaceAll
    const fill = (s, k, v) => s.replaceAll(k, () => v);
    let html = tpl.html;
    html = fill(html, '{{TITLE}}', esc(rel.split('/').pop()));
    html = fill(html, '{{ROOT}}', esc(this.root));
    html = fill(html, '{{DOC}}', esc(rel));
    html = fill(html, '{{MERMAID}}', this.mermaid);
    html = fill(html, '{{CSS}}', tpl.css);
    html = fill(html, '{{BODY}}', await this.renderBody(rel));
    html = fill(html, '{{JS}}', tpl.js);
    return html;
  }
}
