/**
 * 1つの対象（フォルダか MD ファイル1つ）分の「指摘の管理」。レビュー画面からの /api/* に答える。
 * スキル（Node の HTTP サーバ）とデスクトップ版（WebView2 の中の JS）の両方で使う。Node の API には依存しない。
 *
 * ファイルの扱いは環境ごとに違うので、呼び出し側から io として受け取る。
 *   io.listDocs(all)                    → [rel] か { files: [rel], dirs: [rel], truncated }（並びは問わない。ここで並べる）
 *        all が偽なら表（core/kinds.js）にある拡張子だけ。真なら「すべて表示」：表に無いファイルと、空のフォルダ（dirs）も
 *        （見ないフォルダは node_modules・.git・.review。件数は LIST_LIMIT まで。超えたら truncated）
 *   io.readMd(rel)                      → { text, mtime }（MD とテキスト。画像と Office などは読まない）
 *   io.readComments(rels)               → [{ rel, text, mtime }]（指摘ファイルがあるものだけ）
 *   io.writeComments(rel, text, expect) → { ok, mtime }
 *        text が null ならファイルを消す。今の更新時刻が expect（無ければ 0）と違えば書かずに ok: false
 *   io.statDocs(rels)                   → [{ rel, md_mtime, json_mtime, ai_mtime }]（無いものは null か 0）
 *   io.readAi(rel)                      → { text, mtime } か null（.review/<名前>.ai.json。AIの要約と提案。無ければ AIの提案は出さない）
 *   io.readAiMany(rels)                 → [{ rel, text, mtime }]（あるものだけ。ツリーの件数用。無ければ件数を出さない）
 *   io.writeAi(rel, text, expect)       → { ok, mtime }（writeComments と同じ条件付きの書き込み。無ければ採用・却下は 501）
 *   io.openFile(rel)                    → 既定のアプリで開く（画像と external だけ。無ければ /api/open は 501）
 *   io.revealFile(rel)                  → エクスプローラーで開く。ファイルは選んだ状態でその場所を（ファイル自体は開かない）、フォルダは中を開く。
 *                                         空の名前は root（無ければ /api/reveal は 501）
 *   io.openInNewTab(rel)                → そのファイル（MD・テキスト・画像）かフォルダを新しいタブで開く（アプリだけ。無ければ /api/newtab は 501）
 *   io.readViewpoints()                 → root の .review/観点.md の中身か null（無ければ既定の一覧）
 *   io.defaultViewpoints()              → 既定の観点の一覧（core/viewpoints.md）の中身
 *   io.findClaude()                     → Claude Code の場所か null（無い環境では依頼文のコピーにする）
 *   io.runClaude(prompt, deny, opts)    → Claude Code をエージェント opts.agent（precheck・summary）として root で起動し、終わるまで待つ。
 *                                         opts.office は Office の要約。{ ok, cancelled, err }（仕様書 §14.1 の A）
 *   io.cancelClaude()                   → 動いている Claude Code を止める
 *
 * 書き込みを条件付きにしているのは、Claude が JSON を直している最中に古い内容で上書きして、その変更を消さないため。
 * JSON の形式・書き戻すタイミング・ID の振り方はスキルとアプリで同じでなければならない（ここが1か所なのはそのため）。
 */
import { splitBlocks, splitTextBlocks, relink } from './blocks.js';
import { sha1 } from './sha1.js';
import { renderBody, renderText, renderImage, renderExternal, renderOther, renderFolder, esc } from './render.js';
import { kindOf, isReviewable, isOpenable, hasText, summaryKind } from './kinds.js';
import { parseViewpoints, buildRequest, denyRules, FIXED_VIEWPOINT } from './ai-request.js';

/** 次の指摘 ID（c-001 形式）。既存の最大の番号 + 1 */
export function nextId(comments) {
  const n = comments.reduce((m, c) => Math.max(m, Number(String(c.id).replace(/\D/g, '')) || 0), 0);
  return `c-${String(n + 1).padStart(3, '0')}`;
}

/**
 * 指摘を今のブロックに紐づけ直す。紐づけが外れた（orphan）未対応の指摘は対応済みにする
 * （段落が消えた・書き換わった＝直したもの、とみなす。未対応の件数に残さない）。
 * AIの提案には使わない（提案の状態は ai.json 側で持つ）
 */
export function relinkComments(comments, blocks) {
  return relink(comments, blocks).map((c) =>
    c.match.how === 'orphan' && c.status === 'open' ? { ...c, status: 'applied', updated: new Date().toISOString() } : c
  );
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

/**
 * AIのファイル（.review/<名前>.ai.json。仕様書 §14.3）の中身を { summary, proposals } にする。
 * 壊れていれば投げる（書いている途中など。手元の内容で表示を続ける）
 */
export function parseAi(r) {
  if (!r) return { summary: null, proposals: [], extra: {} };
  const j = JSON.parse(r.text);
  const { summary, proposals, ...extra } = j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  return {
    summary: summary && typeof summary === 'object' ? summary : null,
    proposals: Array.isArray(proposals) ? proposals.filter((p) => p && typeof p === 'object' && p.id) : [],
    extra, // source など。書き戻すときにそのまま残す
  };
}

/** AIのファイルに書く文字列。画面用の項目（match・blockIndex）は落とす。紐づけ直したアンカーはここで一緒に書き戻る */
export function aiText(rel, ai) {
  const payload = { ...(ai.extra || {}), source: rel };
  if (ai.summary) payload.summary = ai.summary;
  payload.proposals = ai.proposals.map(({ match, blockIndex, ...p }) => p);
  return JSON.stringify(payload, null, 2) + '\n';
}

/**
 * 提案の今の状態。指摘（comments.json）の aiId を正とする（仕様書 §14.4）：
 * 採用では2つのファイルを書くので、ai.json だけ書けなかったり、下見のやり直しで上書きされたりしても、二重に採用しないため
 */
export function aiStatus(p, comments) {
  const c = comments.find((x) => x.aiId === p.id);
  if (c) return { status: 'adopted', adoptedAs: c.id };
  return { status: p.status === 'adopted' || p.status === 'rejected' ? p.status : 'proposed', adoptedAs: p.adoptedAs ?? null };
}

/** まだ人が判断していない提案の件数（ツリーの件数） */
export const pendingAiCount = (proposals, comments) => proposals.filter((p) => aiStatus(p, comments).status === 'proposed').length;

const errText = (e) => String(e?.message || e);

/** 開いたフォルダ全体（仕様書 §13）は、名前が空のファイルとして扱う。io にも空の名前で渡す（root の .review/.folder.*.json） */
export const FOLDER = '';

/** 要約が古いかの判定の余裕。Claude が MD を読んでから要約を書くまでの間に、同じ秒で保存された程度は古いとみなさない */
const STALE_SLACK_MS = 2000;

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
   * @param {boolean} [o.single]  ファイルを1つだけ開いたか（下見の範囲に「フォルダ全体」を出さない）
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
    this.single = !!o.single;
    this.run = null; // アプリから起動した Claude Code の実行（仕様書 §14.1）。{ id, kind, scope, doc, started, state, ended?, err?, counts? }
    this.onRun = null; // (run) => void。始まり・終わりのたびに呼ぶ（アプリのタブの印）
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
    if (rel === FOLDER) return !this.single; // 開いたフォルダ全体（仕様書 §13）。ファイルを1つだけ開いたときは無い
    if (!rel) return false;
    if (kindOf(rel)) return (await this.listDocs()).includes(rel);
    return (await this.listing(true)).files.includes(rel);
  }

  /** ツリーに出るフォルダか（「すべて表示」のときだけ出る空のフォルダも含める） */
  async #isTreeDir(rel) {
    if (!rel) return false;
    const inside = (f) => f.startsWith(rel + '/');
    if ((await this.listing(false)).files.some(inside)) return true;
    const all = await this.listing(true);
    return all.files.some(inside) || all.dirs.includes(rel);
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
    // AIの提案の件数（未判断のもの）。開いていないファイルは、あるものだけをまとめて読む
    const aiFiles = new Map((want.length && this.io.readAiMany ? await this.io.readAiMany(want) : []).map((r) => [r.rel, r]));
    const aiOf = (rel, cs) => {
      if (this.docs.has(rel)) return pendingAiCount(this.docs.get(rel).ai?.proposals || [], cs);
      try { return pendingAiCount(parseAi(aiFiles.get(rel)).proposals, cs); } catch { return 0; } // 書いている途中など
    };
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
        ai: aiOf(rel, cs),
      };
    });
    // 開いたフォルダ全体への指摘（仕様書 §13）。ツリーの先頭の行とタブの件数に出す
    this.folderStat = null;
    if (!this.single) {
      let cs = [];
      let n = 0;
      try {
        if (this.docs.has(FOLDER)) {
          const d = this.docs.get(FOLDER);
          cs = d.comments;
          n = pendingAiCount(d.ai?.proposals || [], cs);
        } else {
          cs = parseComments(FOLDER, (await this.io.readComments([FOLDER])).find((r) => r.rel === FOLDER)).comments;
          const a = this.io.readAiMany ? (await this.io.readAiMany([FOLDER])).find((r) => r.rel === FOLDER) : null;
          n = a ? pendingAiCount(parseAi(a).proposals, cs) : 0;
        }
      } catch { /* 読めないときは 0 件で出す */ }
      this.folderStat = { open: cs.filter((c) => c.status === 'open').length, total: cs.length, ai: n };
    }
    this.onCount?.(out.reduce((a, d) => a + d.open, 0) + (this.folderStat?.open || 0));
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

  /** AIのファイルに書く。false なら書いていない（外部で書き換えられていた） */
  async #saveAi(rel) {
    const d = this.docs.get(rel);
    const r = await this.io.writeAi(rel, aiText(rel, d.ai), d.aiMtime ?? 0);
    if (!r.ok) {
      console.warn(`[競合] ${rel} — AIのファイルが外部で書き換えられていたので、読み直してから書きます`);
      return false;
    }
    d.aiMtime = r.mtime;
    return true;
  }

  /** 提案を変える操作（採用・却下・戻す）。作りは #mutate と同じ（外で変わっていたら読み直してやり直す） */
  async #mutateAi(rel, fn) {
    const d = await this.ensure(rel);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await this.#loadAi(rel, d);
      if (d.aiMtime === -1) return [503, { error: 'AIのファイルを読めませんでした（書いている途中か、ほかのアプリが使用中の可能性があります）' }];
      const before = d.ai;
      d.ai = { ...before, proposals: before.proposals.map((p) => ({ ...p })) };
      const res = fn(d);
      if (res[0] !== 200) { d.ai = before; return res; }
      let ok;
      try {
        ok = await this.#saveAi(rel);
      } catch (e) {
        d.ai = before;
        console.error(`[書き込み失敗] ${rel} — ${errText(e)}`);
        return [503, { error: `AIのファイルに書き込めませんでした — ${errText(e)}` }];
      }
      if (ok) return res;
      d.ai = before;
    }
    return [409, { error: 'AIのファイルが書き換え中です（下見の最中かもしれません）。もう一度試してください' }];
  }

  /**
   * 要約を画面に出す形にする（仕様書 §14.6）。本文はマークダウンとして描き（html）、
   * 要約を書いた時刻（created）より後に MD が保存されていれば stale（古い可能性がある）。
   * 時刻で比べるのは、Claude に本文のハッシュを計算させずに済むように（今の時刻を書くだけでよい）
   */
  #summaryView(s, mdMtime) {
    if (!s || typeof s.body !== 'string' || !s.body.trim()) return null;
    let html;
    try { html = this.marked.parse(s.body); } catch { html = `<pre>${esc(s.body)}</pre>`; }
    const at = Date.parse(s.created || '');
    return { ...s, html, stale: Number.isFinite(at) && mdMtime > at + STALE_SLACK_MS };
  }

  /* ---------- Claude Code の起動（仕様書 §14.1） ---------- */
  /** 下見の最中で、このファイルの ai.json が書き換わるかもしれないか */
  #busy(rel) {
    const r = this.run;
    return !!r && r.state === 'running' && r.kind === 'review' && (r.scope === 'folder' || r.doc === rel);
  }

  /** 対象の絶対パス（root と同じ区切りで） */
  #abs(rel) {
    if (rel == null) return this.root;
    const sep = this.root.includes('\\') ? '\\' : '/';
    return this.root.replace(/[\\/]+$/, '') + sep + rel.split('/').join(sep);
  }

  /**
   * 下見・要約を頼む。起動できる環境（アプリで Claude Code がある）なら起動して、すぐ返す（終わるのは待たない）。
   * 起動できなければ { mode: 'copy', text } を返し、画面が依頼文をコピーする（§14.1 の C）
   */
  async #startRun(rel, data) {
    const kind = data.kind === 'summary' ? 'summary' : 'review';
    if (kind === 'summary' && !summaryKind(rel)) return [400, { error: 'このファイルは要約できません' }];
    const office = kind === 'summary' && summaryKind(rel) === 'office'; // Office の要約だけ Bash を使わせる（§14.1）
    const scope = kind === 'review' && (data.scope === 'folder' || rel === FOLDER) && !this.single ? 'folder' : 'file';
    let vps = [];
    if (kind === 'review') {
      let text = null;
      try { text = this.io.readViewpoints ? await this.io.readViewpoints() : null; } catch { text = null; }
      if (text == null) {
        try { text = this.io.defaultViewpoints ? await this.io.defaultViewpoints() : ''; } catch { text = ''; }
      }
      const want = new Set(Array.isArray(data.viewpoints) ? data.viewpoints : []);
      vps = parseViewpoints(text).filter((v) => want.has(v.name) && (scope === 'folder' || v.scope === 'file'));
    }
    const req = { kind, target: this.#abs(scope === 'folder' ? null : rel), scope, viewpoints: vps, extra: data.extra, office };
    let claude = null;
    try { claude = this.io.runClaude && this.io.findClaude ? await this.io.findClaude() : null; } catch { claude = null; }
    if (!claude) return [200, { mode: 'copy', text: buildRequest(req) }];
    if (this.run?.state === 'running') return [409, { error: 'Claude Code がすでに動いています。終わるか、取り消してから頼んでください' }];

    const run = { id: Date.now(), kind, scope, doc: rel, started: new Date().toISOString(), state: 'running' };
    if (office) run.office = true;
    // 書かれたかどうかを終わったあとで見るため、対象の ai.json の更新時刻を覚えておく
    let watched = [rel];
    if (scope === 'folder') { try { watched = [FOLDER, ...(await this.listing()).files.filter((r) => hasText(r))]; } catch { watched = [rel]; } }
    const aiMtimes = async () => {
      try { return new Map((await this.io.statDocs(watched)).map((x) => [x.rel, x.ai_mtime || 0])); } catch { return null; }
    };
    const before = await aiMtimes();
    // Office の要約では Bash を許すので、元のファイルが書き換えられていないかを終わったあとで確かめる
    const srcMtime = async () => { try { return (await this.io.statDocs([rel]))[0]?.md_mtime ?? null; } catch { return null; } };
    const srcBefore = office ? await srcMtime() : null;
    this.run = run;
    this.onRun?.(run);
    const prompt = buildRequest({ ...req, now: new Date().toISOString() });
    // 終わるのは待たずに返す（列にも並べない。並べると、その間ほかの操作が止まる）
    Promise.resolve()
      .then(() => this.io.runClaude(prompt, denyRules(), { agent: kind === 'summary' ? 'summary' : 'precheck', office: !!office }))
      .then((r) => r || {}, (e) => ({ ok: false, err: errText(e) }))
      .then(async (r) => {
        if (office && srcBefore != null) {
          const after = await srcMtime();
          if (after != null && after !== srcBefore) run.srcChanged = true;
        }
        return this.#enqueue(() => this.#finishRun(run, r, before, aiMtimes));
      })
      .catch((e) => console.warn(`[Claude Code] ${errText(e)}`));
    return [200, { mode: 'run', run }];
  }

  /** 終わった実行の結果を記録する。下見なら、書かれた ai.json を読み直して提案の件数を数える */
  async #finishRun(run, r, before, aiMtimes) {
    run.ended = new Date().toISOString();
    run.state = r.cancelled || run.cancelling ? 'cancelled' : r.ok ? 'done' : 'failed';
    delete run.cancelling;
    if (run.state === 'failed') run.err = String(r.err || '').trim().slice(0, 300) || '原因が分かりません';
    if (run.state === 'done') {
      // 正常に終わっても、ai.json が1つも書かれていなければ「書かれなかった」（Claude が質問して終わった、など）
      const after = await aiMtimes();
      if (before && after && ![...after].some(([rel, m]) => m !== (before.get(rel) || 0))) {
        run.state = 'empty';
        run.out = String(r.out || '').trim().slice(-300);
      }
    }
    if (run.state === 'done') {
      try { await this.#refresh([...this.docs.keys()]); } catch { /* 次の確認で読む */ }
      if (run.kind === 'review') {
        try {
          const idx = await this.docIndex();
          const of = (rel) => idx.find((x) => x.rel === rel)?.ai || 0;
          const of2 = (rel) => (rel === FOLDER ? this.folderStat?.ai || 0 : of(rel));
          run.counts = { all: run.scope === 'folder' ? idx.reduce((a, x) => a + (x.ai || 0), 0) + (this.folderStat?.ai || 0) : of2(run.doc), doc: of2(run.doc) };
        } catch { /* 件数なしで知らせる */ }
      }
    }
    this.onRun?.(run);
  }

  /** 提案を探す。今の状態（aiStatus）も付けて返す */
  #proposal(d, id) {
    const p = d.ai?.proposals.find((x) => x.id === id);
    return p ? { p, ...aiStatus(p, d.comments) } : null;
  }

  /** 採用：指摘を足してから、提案を adopted にする（指摘の aiId が正なので、後半が失敗しても二重には採用しない） */
  async #adopt(rel, id, data) {
    if (!this.io.writeAi) return [501, { error: 'この環境では採用できません' }];
    const d = await this.ensure(rel);
    try { await this.#loadAi(rel, d); } catch { /* #loadAi は投げない */ } // 下見で書き換わっていても、今のファイルの提案で採る
    let made = null;
    const res = await this.#mutate(rel, (dd) => {
      const hit = this.#proposal(dd, id);
      if (!hit) return [404, { error: 'この提案はファイルにありません（下見のやり直しで消えた可能性があります）' }];
      if (hit.status !== 'proposed') return [409, { error: hit.status === 'adopted' ? `この提案は採用済みです（${hit.adoptedAs ?? ''}）` : 'この提案は却下されています。先に「戻す」を押してください' }];
      const { p } = hit;
      const body = String(data.body ?? p.body ?? '').trim();
      if (!body) return [400, { error: '本文が空です' }];
      const whole = rel === FOLDER ? 'folder' : p.scope === 'doc' ? 'doc' : null; // ファイル全体・フォルダ全体
      const b = whole ? null : dd.blocks[p.blockIndex];
      const c = {
        id: nextId(dd.comments),
        ...(whole ? { scope: whole } : {}),
        body,
        quote: whole ? null : p.quote || null,
        status: 'open',
        created: new Date().toISOString(),
        author: 'ai',
        aiId: p.id,
        anchor: whole ? null
          : b ? { hash: b.hash, index: b.index, type: b.type, path: b.path, prevHash: b.prevHash, nextHash: b.nextHash, content: b.content }
          : { ...(p.anchor || {}) }, // 紐づけが外れている提案は、元のアンカーのまま（指摘の側でも紐づけ直す）
      };
      dd.comments.push(relink([c], dd.blocks)[0]);
      made = c;
      return [200, c];
    });
    if (res[0] !== 200) return res;
    const r2 = await this.#mutateAi(rel, (dd) => {
      const p = dd.ai.proposals.find((x) => x.id === id);
      if (!p) return [200, null]; // 提案が消えていても、指摘はできている（aiId で採用済みと分かる）
      p.status = 'adopted';
      p.adoptedAs = made.id;
      p.decided = new Date().toISOString();
      return [200, p];
    });
    if (r2[0] !== 200) console.warn(`[採用] ${rel} ${id} — 指摘は足したが、AIのファイルに書けませんでした: ${r2[1]?.error}`);
    return res;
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
    d.comments = relinkComments(src, d.blocks);
    await this.#loadAi(rel, d);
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
        d.comments = relinkComments(await this.#loadInto(rel, d), d.blocks);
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
    d.comments = relinkComments(comments, d.blocks); // 版は上げない（本文は変わっていない。画面はカードだけ描き直す）
    d.jsonMtime = mtime;
    console.log(`[指摘の外部更新] ${rel} — ${d.comments.length} 件を読み直しました`);
  }

  /**
   * AIのファイルを読み、提案を今のブロックに紐づける。読むだけで書き戻さない（書き戻しは採用・却下と一緒に作る）。
   * 読めない・壊れているときは手元の内容のまま（次の確認でまた読む）
   */
  async #loadAi(rel, d) {
    if (!this.io.readAi) { d.ai = { summary: null, proposals: [], extra: {} }; d.aiMtime = 0; return; }
    try {
      const r = await this.io.readAi(rel);
      const { summary, proposals, extra } = parseAi(r);
      d.ai = { summary, proposals: relink(proposals, d.blocks), extra };
      d.aiMtime = r ? r.mtime : 0;
    } catch (e) {
      console.warn(`[AIのファイルを読めません] ${rel} — ${errText(e)}`);
      if (d.ai) d.ai = { ...d.ai, proposals: relink(d.ai.proposals, d.blocks) };
      else d.ai = { summary: null, proposals: [], extra: {} };
      d.aiMtime = -1; // 次の確認で必ず読み直す
    }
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
      const aiChanged = (s.ai_mtime || 0) !== (d.aiMtime || 0);
      try {
        if (s.md_mtime !== d.mtime) {
          // MD と JSON が同時に変わった（Claude が直して返信を書いた、など）ときは、
          // メモリ上の古い指摘で紐づけ直さず、ファイルから読ませる（AIのファイルは毎回読み直す）
          await this.#rebuild(s.rel, 'MD更新', jsonChanged);
          changed.push(s.rel);
        } else if (jsonChanged || aiChanged) {
          if (jsonChanged) await this.#reloadComments(s.rel);
          if (aiChanged) {
            await this.#loadAi(s.rel, d); // 版は上げない（画面はカードだけ描き直す）
            console.log(`[AIの提案の外部更新] ${s.rel} — ${d.ai.proposals.length} 件`);
          }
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
      const menu = !!this.io.openInNewTab; // ツリーの右クリックで独自のメニューを出すか（アプリだけ。ブラウザ版は普通のメニュー）
      const newTab = menu && !this.single; // そのメニューに「新しいタブで開く」を出すか
      if (url.searchParams.get('all') !== '1') {
        const docs = await this.docIndex();
        return [200, { root: this.root, docs, folder: this.folderStat, newTab, menu }];
      }
      const { dirs, truncated } = await this.listing(true);
      const docs = await this.docIndex(true);
      return [200, { root: this.root, docs, folder: this.folderStat, dirs, truncated, limit: LIST_LIMIT, newTab, menu }];
    }

    // ツリーの ⟳：一覧を作り直し、開いているファイルの更新時刻も確かめ直す（監視の取りこぼし対策）。
    // 読み直したファイルの一覧を返す（表示中のものが入っていれば、画面は読み直す）
    if (url.pathname === '/api/reload' && method === 'POST') {
      this.onTreeChanged();
      const changed = await this.#refresh([...this.docs.keys()]);
      return [200, { ok: true, changed }];
    }

    // ツリーの右クリック「新しいタブで開く」（アプリだけ）。ファイルは MD・テキスト・画像、またはフォルダ
    if (url.pathname === '/api/newtab' && method === 'POST') {
      if (!this.io.openInNewTab || this.single) return [501, { error: 'この環境では開けません' }];
      const rel = url.searchParams.get('doc') || '';
      const files = (await this.listing(false)).files;
      const isFile = files.includes(rel) && ['md', 'text', 'image'].includes(kindOf(rel));
      if (!isFile && !(await this.#isTreeDir(rel))) return [400, { error: 'このファイルは新しいタブで開けません' }];
      try {
        await this.io.openInNewTab(rel);
        return [200, { ok: true }];
      } catch (e) {
        return [500, { error: String(e?.message || e) }];
      }
    }

    // 下見の観点の一覧（仕様書 §14.2）と、Claude Code を起動できるか
    if (url.pathname === '/api/ai/viewpoints' && method === 'GET') {
      let text = null;
      try { text = this.io.readViewpoints ? await this.io.readViewpoints() : null; } catch { text = null; }
      const source = text != null ? 'folder' : 'default';
      if (text == null) {
        try { text = this.io.defaultViewpoints ? await this.io.defaultViewpoints() : ''; } catch { text = ''; }
      }
      let claude = null;
      try { claude = this.io.runClaude && this.io.findClaude ? await this.io.findClaude() : null; } catch { claude = null; }
      return [200, { viewpoints: parseViewpoints(text), source, fixed: FIXED_VIEWPOINT, single: this.single, mode: claude ? 'run' : 'copy' }];
    }
    if (url.pathname === '/api/ai/cancel' && method === 'POST') {
      if (this.run?.state !== 'running' || !this.io.cancelClaude) return [409, { error: '動いていません' }];
      this.run.cancelling = true;
      try { await this.io.cancelClaude(); } catch (e) { return [500, { error: errText(e) }]; }
      return [200, { ok: true }];
    }

    const rel = url.searchParams.get('doc');

    // 本文だけの差し替え（仕様書 §8.1）。本文と指摘を1回で返し、画面が別々の版を組み合わせないようにする。
    // 開けないファイル（消えたなど）なら、ページ全体を開くときと同じく既定のファイルを返す
    if (url.pathname === '/api/page' && method === 'GET') {
      const doc = (await this.canShow(rel)) ? rel : await this.defaultDoc();
      if (doc == null) return [200, { doc: null }];
      if (kindOf(doc) || doc === FOLDER) {
        // 読めなければ今の内容で答え、次の確認でまた試す
        try { await this.#refresh([doc]); } catch (e) { console.warn(`[確認失敗] ${doc} — ${errText(e)}`); }
      }
      const u = new URL(url);
      u.pathname = '/api/state';
      u.searchParams.set('doc', doc);
      const [status, state] = await this.#handle(u, 'GET');
      if (status !== 200) return [status, state];
      return [200, { doc, title: this.#title(doc), html: await this.renderBody(doc), state }];
    }

    // エクスプローラーで開く。ファイルはその場所を（ファイル自体は開かない。実行もしない）、フォルダは中を開く
    if (url.pathname === '/api/reveal' && method === 'POST') {
      if (!(await this.canShow(rel)) && !(await this.#isTreeDir(rel))) return [400, { error: 'doc を指定してください' }];
      if (!this.io.revealFile) return [501, { error: 'この環境では開けません' }];
      try {
        await this.io.revealFile(rel);
        return [200, { ok: true }];
      } catch (e) {
        return [500, { error: String(e?.message || e) }];
      }
    }

    if (!(await this.canShow(rel))) return [400, { error: 'doc を指定してください' }];

    if (url.pathname === '/api/ai/run' && method === 'POST') return this.#startRun(rel, parseBody(body));

    // 表に無いファイル（「すべて表示」で出たもの）は、ファイル名を出すだけ。指摘は書けない
    if (!kindOf(rel) && rel !== FOLDER) {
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
    if (!isReviewable(rel) && rel !== FOLDER) return [400, { error: 'このファイルはレビュー画面では開けません' }];

    if (url.pathname === '/api/state' && method === 'GET') {
      if (Date.now() - this.lastStat > this.statEveryMs) {
        this.lastStat = Date.now();
        // いまは列の中にいるので、列に並ばない方を呼ぶ。読めなければ今の内容で答え、次の確認でまた試す
        try { await this.#refresh([rel]); } catch (e) { console.warn(`[確認失敗] ${rel} — ${errText(e)}`); }
      }
      const d = await this.ensure(rel);
      const ai = {
        summary: this.#summaryView(d.ai.summary, d.mtime),
        summaryable: !!summaryKind(rel), // MD・テキスト・PDF・CSV・Office（§14.3）
        proposals: d.ai.proposals.map((p) => ({ ...p, ...aiStatus(p, d.comments) })),
      };
      return [200, { version: d.version, comments: d.comments, blocks: d.blocks.length, ai, run: this.run }];
    }

    if (url.pathname === '/api/comments' && method === 'POST') {
      const data = parseBody(body);
      if (data.scope === 'doc' || rel === FOLDER) {
        // ファイル全体・フォルダ全体への指摘。アンカーは持たない
        return this.#mutate(rel, (d) => {
          const c = {
            id: nextId(d.comments),
            scope: rel === FOLDER ? 'folder' : 'doc',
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

    // AIの提案の採用・却下・戻す（仕様書 §14.4）
    const ma = url.pathname.match(/^\/api\/ai\/([\w-]+)\/(adopt|reject|restore)$/);
    if (ma && method === 'POST') {
      const [, id, op] = ma;
      if (this.#busy(rel)) return [409, { error: 'Claude Code が下見をしている最中です。終わってから採用・却下してください' }];
      const data = parseBody(body);
      if (op === 'adopt') return this.#adopt(rel, id, data);
      if (!this.io.writeAi) return [501, { error: 'この環境では変えられません' }];
      return this.#mutateAi(rel, (d) => {
        const hit = this.#proposal(d, id);
        if (!hit) return [404, { error: 'この提案はファイルにありません（下見のやり直しで消えた可能性があります）' }];
        const { p } = hit;
        if (hit.status === 'adopted') return [409, { error: `この提案は採用済みです（${hit.adoptedAs ?? ''}）。指摘のほうで「見送り」にしてください` }];
        if (op === 'reject') {
          p.status = 'rejected';
          p.reason = String(data.reason || '').trim() || null;
          p.decided = new Date().toISOString();
        } else {
          p.status = 'proposed';
          delete p.reason;
          delete p.decided;
        }
        return [200, p];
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
    if (rel === FOLDER) {
      await this.ensure(rel);
      const counts = {};
      for (const r of (await this.listing()).files) { const k = kindOf(r); if (k) counts[k] = (counts[k] || 0) + 1; }
      return renderFolder(this.root, counts);
    }
    const kind = kindOf(rel);
    if (!kind) return renderOther(rel);
    const d = await this.ensure(rel);
    if (kind === 'text') return renderText(d.blocks);
    if (kind === 'image') return renderImage(rel, this.mediaUrl);
    if (kind === 'external') return renderExternal(rel, this.#icon(rel));
    const known = new Set(await this.listDocs());
    return renderBody(d.blocks, rel, { marked: this.marked, known, mediaUrl: this.mediaUrl, docUrl: this.docUrl });
  }

  /** 画面のタイトルに出す名前 */
  #title(rel) {
    return rel === FOLDER ? `${this.root.split(/[\\/]/).filter(Boolean).pop() || this.root}（フォルダ全体）` : rel.split('/').pop();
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
    html = fill(html, '{{TITLE}}', esc(this.#title(rel)));
    html = fill(html, '{{ROOT}}', esc(this.root));
    html = fill(html, '{{DOC}}', esc(rel));
    html = fill(html, '{{MERMAID}}', this.mermaid);
    html = fill(html, '{{CSS}}', tpl.css);
    html = fill(html, '{{BODY}}', await this.renderBody(rel));
    html = fill(html, '{{JS}}', tpl.js);
    return html;
  }
}
