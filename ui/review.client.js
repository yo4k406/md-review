(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  // ファイルを切り替えても画面は読み直さず、本文だけを差し替える（showDoc）。DOC・blocks などはそのとき入れ替わるので、
  // await をまたぐ処理は、始めたときの DOC を控えておいて比べること
  let DOC = document.body.dataset.doc;
  let IS_FOLDER = DOC === ''; // 開いたフォルダ全体（仕様書 §13）
  const q = (p) => p + (p.includes('?') ? '&' : '?') + 'doc=' + encodeURIComponent(DOC);
  const api = (p, opt) => fetch(q(p), { headers: { 'Content-Type': 'application/json' }, ...opt }).then((r) => r.json());
  /** 指摘を変える操作。失敗（書き込めない・競合・見つからない）を { ok:false, error } で返す。
   * 失敗を見ずに閉じると、保存できていないのに保存できたように見える */
  async function change(p, opt) {
    try {
      const r = await fetch(q(p), { headers: { 'Content-Type': 'application/json' }, ...opt });
      const data = await r.json().catch(() => ({}));
      if (r.ok) return { ok: true, data };
      return { ok: false, error: r.status === 404 ? 'この指摘はファイルにありません（削除されたか、読み直しで見つかりません）' : data.error || `保存できませんでした（${r.status}）` };
    } catch (e) {
      return { ok: false, error: `保存できませんでした — ${e?.message || e}` };
    }
  }
  const SAVE_HINT = '書いた文は残っています。もう一度 Ctrl+Enter で保存してください。';

  let comments = [];
  let ai = { summary: null, proposals: [] }; // AIの要約と提案（.review/<名前>.ai.json。仕様書 §14）
  let filter = 'open';
  let version = null;
  let pending = null; // {blockIndex, quote} か、ファイル全体なら {scope: 'doc'}
  let draftId = null; // いま開いている入力欄の下書きキー

  /* ---------- 書きかけの保持 ----------
   * 閉じても文面は捨てず、同じ場所で開き直したら戻す。
   * sessionStorage なのでタブを閉じれば消える（サーバを止めたら破棄でよい、という前提） */
  const DRAFTS = 'docair.drafts';
  const keyOf = (blockIndex, quote) => [DOC, blockIndex, quote || ''].join('\u0000');
  const readDrafts = () => { try { return JSON.parse(sessionStorage.getItem(DRAFTS) || '{}'); } catch { return {}; } };
  function writeDraft(id, text) {
    if (!id) return;
    const d = readDrafts();
    if (text) d[id] = text; else delete d[id];
    sessionStorage.setItem(DRAFTS, JSON.stringify(d));
  }
  /** 書きかけが残っている段落の ＋ を目立たせる（残っていても気づけないと意味がない） */
  function markDrafts() {
    const ids = Object.keys(readDrafts()).filter((k) => k.startsWith(DOC + '\u0000'));
    const keys = ids.map((k) => k.split('\u0000')[1]);
    const has = new Set(keys.map(Number));
    blocks.forEach((el, i) => el.classList.toggle('has-draft', has.has(i)));
    $('#doc-add').classList.toggle('has-draft', keys.includes('doc'));
  }

  /* 指摘の編集。書きかけは同じ下書き置き場に、編集中のカードは別キーに控え、
   * 外部変更で画面が読み直されても同じカードの入力欄に戻す */
  const EDITING = 'docair.editing';
  const COMPOSER = 'docair.composer';
  const editKey = (id) => [DOC, 'edit', id].join('\u0000');
  function savedEditing() {
    const [doc, id] = (sessionStorage.getItem(EDITING) || '').split('\u0000');
    return doc === DOC && id ? id : null;
  }
  let editing = savedEditing();

  let blocks = $$('.blk');
  const composer = $('#composer');

  /* ---------- 取得と描画 ---------- */
  let reloadPending = false; // 拡大表示中に版が変わったら、閉じるまで差し替えを待つ
  let gen = 0; // 本文を差し替えるたびに増える。差し替える前に始めた処理の結果を捨てるため
  let loading = false; // 差し替える本文を取りに行っている最中か

  // 宣言より前（pull やキー操作）から見るので、巻き上げされる関数宣言にしておく
  function lightboxOpen() { return !$('#lb').hidden; }

  async function pull() {
    const g = gen;
    const s = await api('/api/state');
    if (g !== gen || loading) return; // 待つ間に本文が差し替わった（差し替わる）。前のファイルの指摘を出さない
    if (version !== null && s.version !== version) {
      // MD が外部で変わった。拡大表示を開いている最中に消すと作業を中断させるので待つ
      if (lightboxOpen()) { reloadPending = true; return; }
      // 入力欄で変換している途中も待つ（版は変わったままなので、次の確認でまたここに来る）
      if (composing && document.activeElement?.tagName === 'TEXTAREA') return;
      return refreshDoc();
    }
    if (!Array.isArray(s.comments)) return; // 答えられなかった。次の確認で取り直す
    applyState(s);
    pullDocs();
  }

  /** /api/state の答えを画面に出す */
  function applyState(s) {
    version = s.version;
    comments = s.comments;
    ai = s.ai && Array.isArray(s.ai.proposals) ? s.ai : { summary: null, proposals: [] };
    run = s.run || null;
    renderRun();
    if (editing && !editSnap) {
      // 読み直し直後。指摘がファイルから消えていても、書きかけがあればカードを出して文を残す
      editSnap = comments.find((c) => c.id === editing)
        || (readDrafts()[editKey(editing)] ? { id: editing, body: '', quote: null, status: 'open', reply: null, blockIndex: null, match: { how: 'doc' } } : null);
      if (!editSnap) setEditing(null);
    }
    // 編集中は、中身が変わったときだけ作り直す（毎回作り直すと入力中の変換が切れる）。
    // 変換の途中なら次の確認まで待つ
    const json = JSON.stringify([comments, ai, aiLocked()]);
    if (!(editing || aiMode) || (json !== lastJson && !composing)) { render(); lastJson = json; }
  }
  let lastJson = '';
  let composing = false;
  let editSnap = null; // 編集を始めたときの指摘（ファイルから消えてもカードを出し続けるため）
  let editErr = ''; // 編集の保存に失敗したときのメッセージ

  function render() {
    // 紐づけが外れた指摘も状態の絞り込みに従う（対応済み・見送りが未対応タブに残り続けないように）
    const orphans = comments.filter((c) => c.match.how === 'orphan' && (filter === 'all' || c.status === filter));
    const live = comments.filter((c) => c.match.how !== 'orphan');

    blocks.forEach((el) => {
      el.classList.remove('has-open', 'has-applied');
      $('.blk-badge', el).hidden = true;
    });
    const byBlock = new Map();
    live.forEach((c) => {
      if (!byBlock.has(c.blockIndex)) byBlock.set(c.blockIndex, []);
      byBlock.get(c.blockIndex).push(c);
    });
    byBlock.forEach((cs, idx) => {
      const el = blocks[idx];
      if (!el) return;
      const open = cs.filter((c) => c.status === 'open').length;
      el.classList.add(open ? 'has-open' : 'has-applied');
      const badge = $('.blk-badge', el);
      badge.hidden = false;
      badge.textContent = cs.length;
      badge.style.background = open ? 'var(--open)' : 'var(--applied)';
      highlight(el, cs);
    });

    // ファイル全体への指摘を先に並べる（どの段落にも付いていないので、本文の順に混ぜると埋もれる）
    const shown = live
      .filter((c) => filter === 'all' || c.status === filter)
      .sort((a, b) => (b.scope === 'doc') - (a.scope === 'doc'));
    // 編集中のカードは、状態が変わって絞り込みから外れても、ファイルから消えても出し続ける（書いた文を失わせない）
    if (editing && !comments.some((c) => c.id === editing && (shown.includes(c) || orphans.includes(c)))) {
      const cur = comments.find((c) => c.id === editing);
      if (cur || editSnap) shown.unshift(cur || { ...editSnap, gone: true });
    }
    // 編集中のカードの入力欄の状態（フォーカス・選択範囲・スクロール）を作り直しの前後で保つ
    const ta0 = $('.cmt.editing textarea');
    const keep = ta0 && { focus: document.activeElement === ta0, s: ta0.selectionStart, e: ta0.selectionEnd, top: ta0.scrollTop };
    $('#list').innerHTML = shown.length ? shown.map(card).join('') : '<p class="empty">この分類の指摘はありません</p>';
    $('#orphans').hidden = !orphans.length;
    $('#orphan-list').innerHTML = orphans.map(card).join('');

    const o = comments.filter((c) => c.status === 'open').length;
    $('#counts').innerHTML =
      `${IS_FOLDER ? 'このフォルダ全体' : 'このファイル'} 未対応 <b>${o}</b> / 全 ${comments.length}` +
      (orphans.length ? ` <span class="how orphan">孤立 ${orphans.length}</span>` : '') +
      (pendingAi().length && !aiHidden ? ` <span class="ai-tag">AI</span> 提案 ${pendingAi().length}` : '');

    renderAi();
    renderSummary();
    bindCards();
    bindAiCards();
    markDrafts();
    const ta = (editing || aiMode) && $('.cmt.editing textarea');
    if (ta && keep) {
      ta.scrollTop = keep.top;
      if (keep.focus) { ta.focus(); ta.setSelectionRange(keep.s, keep.e); }
    } else if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } // 編集を始めたとき
  }

  function card(c) {
    const how = { exact: '', neighbor: '前後から復元', fuzzy: '類似で追従', orphan: '紐づけ切れ', doc: IS_FOLDER ? 'フォルダ全体' : 'ファイル全体' }[c.match.how];
    return `<div class="cmt ${c.status}${c.id === editing ? ' editing' : ''}" data-id="${c.id}" data-blk="${c.blockIndex ?? ''}">
      <div class="meta"><span>${c.id}</span>${how ? `<span class="how ${c.match.how}">${how}</span>` : ''}</div>
      ${c.quote ? `<div class="quote">${esc(c.quote)}</div>` : ''}
      ${c.author === 'ai' ? aiOrigin(c) : ''}
      ${c.id === editing ? editBox(c) : `<div class="txt">${esc(c.body)}</div>`}
      ${c.author === 'ai' && origOpen.has(c.id) ? `<div class="ai-orig"><span class="ai-tag">AI</span> 元の提案：${esc(ai.proposals.find((p) => p.id === c.aiId)?.body ?? '（AIのファイルに見つかりません）')}</div>` : ''}
      ${c.reply ? `<div class="reply"><span class="reply-by" title="指摘を反映した Claude Code が書いた返信">Claude の返信</span>↩ ${esc(c.reply)}</div>` : ''}
      ${c.id === editing ? '' : `<div class="acts">
        ${c.status !== 'applied' ? '<button data-a="applied">対応済</button>' : ''}
        ${c.status !== 'open' && c.match.how !== 'orphan' ? '<button data-a="open">戻す</button>' : ''}
        ${c.status !== 'wontfix' ? '<button data-a="wontfix">見送り</button>' : ''}
        <button data-a="edit">編集</button>
        <button data-a="delete">削除</button>
      </div>`}
    </div>`;
  }

  /* ---------- AIの提案（仕様書 §14） ----------
   * 人の指摘とは別の欄に、色と「AI」のラベルの両方で出す。採用すると指摘になる（§14.4） */
  const AI_OPEN = 'docair.aiOpen';
  const AI_HIDE = 'docair.aiHide';
  const aiBox = $('#ai-box');
  aiBox.open = localStorage.getItem(AI_OPEN) !== '0';
  aiBox.addEventListener('toggle', () => localStorage.setItem(AI_OPEN, aiBox.open ? '1' : '0'));
  let aiHidden = localStorage.getItem(AI_HIDE) === '1';
  let aiFilter = 'proposed';
  /** 開いている採用・却下の入力欄 { id, kind: 'adopt' | 'reject' }。編集中の指摘と同じく、外部変更で描き直しても保つ */
  const AI_MODE = 'docair.aiMode';
  function savedAiMode() {
    try { const m = JSON.parse(sessionStorage.getItem(AI_MODE) || 'null'); return m && m.doc === DOC ? m : null; } catch { return null; }
  }
  let aiMode = savedAiMode();
  let aiErr = '';
  let aiBusy = false;
  const aiKey = (id, kind) => [DOC, 'ai', kind, id].join('\u0000');
  const origOpen = new Set(); // 「元の提案を見る」を開いている指摘

  function setAiMode(m) {
    aiMode = m ? { doc: DOC, ...m } : null;
    aiErr = '';
    if (aiMode) { setEditing(null); sessionStorage.setItem(AI_MODE, JSON.stringify(aiMode)); }
    else sessionStorage.removeItem(AI_MODE);
  }

  const pendingAi = () => ai.proposals.filter((p) => p.status === 'proposed');

  function renderAi() {
    document.body.classList.toggle('ai-hidden', aiHidden);
    $('#ai-hide').checked = aiHidden;
    const by = { proposed: [], adopted: [], rejected: [] };
    ai.proposals.forEach((p) => (by[p.status] || by.proposed).push(p));
    // ファイル全体 → 本文の順 → 紐づけが外れたもの
    const rank = (p) => (p.match?.how === 'doc' ? -1 : p.match?.how === 'orphan' ? 1e9 : p.blockIndex ?? 1e9);
    const shown = by[aiFilter].slice().sort((a, b) => rank(a) - rank(b));
    // 開いている入力欄の提案は、状態が変わっても出し続ける（書いた文を失わせない）
    if (aiMode && !shown.some((p) => p.id === aiMode.id)) {
      const cur = ai.proposals.find((p) => p.id === aiMode.id);
      if (cur) shown.unshift(cur); else setAiMode(null);
    }
    aiBox.hidden = !ai.proposals.length || aiHidden;
    $('#ai-count').textContent = by.proposed.length ? `未判断 ${by.proposed.length}件` : '判断済み';
    $$('#ai-tabs button').forEach((b) => {
      b.classList.toggle('on', b.dataset.af === aiFilter);
      b.querySelector('b').textContent = by[b.dataset.af].length;
    });
    $('#ai-list').innerHTML = shown.length ? shown.map(aiCard).join('') : '<p class="empty">この分類の提案はありません</p>';
    // 本文の「AI」の印（未判断のものだけ）
    const byBlock = new Map();
    by.proposed.forEach((p) => { if (p.blockIndex != null) byBlock.set(p.blockIndex, (byBlock.get(p.blockIndex) || 0) + 1); });
    blocks.forEach((el, i) => {
      const mark = $('.blk-ai', el);
      if (!mark) return;
      mark.hidden = !byBlock.has(i);
      if (byBlock.has(i)) mark.textContent = byBlock.get(i) > 1 ? `AI ${byBlock.get(i)}` : 'AI';
    });
    highlightAi(by.proposed);
  }

  /** 未判断の提案の引用に印を付ける（人の指摘の黄色とは別。紫の点線） */
  function highlightAi(ps) {
    $$('mark.qa').forEach((m) => { const parent = m.parentNode; m.replaceWith(...m.childNodes); parent.normalize(); });
    if (aiHidden) return;
    for (const p of ps) {
      const el = blocks[p.blockIndex];
      if (!p.quote || !el) continue;
      const walker = document.createTreeWalker(el.querySelector('.blk-body'), NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const i = node.nodeValue.indexOf(p.quote);
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + p.quote.length);
        const mark = document.createElement('mark');
        mark.className = 'qa';
        mark.title = 'AIの提案';
        try { range.surroundContents(mark); } catch { /* タグ跨ぎは諦める */ }
        break;
      }
    }
  }

  function aiCard(p) {
    const how = { neighbor: '前後から復元', fuzzy: '類似で追従', orphan: '紐づけ切れ', doc: IS_FOLDER ? 'フォルダ全体' : 'ファイル全体' }[p.match?.how];
    const rel = Array.isArray(p.related) ? p.related.filter((r) => r && (r.source || r.quote)) : [];
    const mode = aiMode && aiMode.id === p.id ? aiMode.kind : null;
    let foot = '';
    if (mode === 'adopt') {
      const text = readDrafts()[aiKey(p.id, 'adopt')] ?? p.body ?? '';
      foot = `<div class="ai-form"><div class="ai-form-l">指摘にする文（直してから保存できます）</div>
        <textarea class="edit-body" rows="4">${esc(text)}</textarea>
        ${aiErr ? `<div class="save-err">${esc(aiErr)}</div>` : ''}
        <div class="edit-acts"><button data-x="cancel">やめる</button><button data-x="adopt" class="primary">指摘にする（Ctrl+Enter）</button></div></div>`;
    } else if (mode === 'reject') {
      const text = readDrafts()[aiKey(p.id, 'reject')] ?? '';
      foot = `<div class="ai-form"><div class="ai-form-l">却下の理由（任意）</div>
        <textarea class="edit-body" rows="2" placeholder="例: 意図して書き分けている">${esc(text)}</textarea>
        ${aiErr ? `<div class="save-err">${esc(aiErr)}</div>` : ''}
        <div class="edit-acts"><button data-x="cancel">やめる</button><button data-x="reject" class="primary">却下する（Ctrl+Enter）</button></div></div>`;
    } else if (p.status === 'adopted') {
      foot = `<div class="ai-state">✓ <button class="link" data-x="goto" data-c="${esc(p.adoptedAs || '')}">${esc(p.adoptedAs || '')}</button> として採用</div>`;
    } else if (p.status === 'rejected') {
      foot = `<div class="ai-state">却下${p.reason ? `：${esc(p.reason)}` : ''}</div><div class="acts"><button data-x="restore"${aiLocked() ? ' disabled' : ''}>戻す</button></div>`;
    } else {
      const lock = aiLocked() ? ' disabled title="Claude Code が下見をしている最中です"' : '';
      foot = `<div class="acts"><button data-x="adopt-open"${lock}>採用</button><button data-x="reject-open"${lock}>却下</button></div>`;
    }
    return `<div class="cmt ai ${p.status}${mode ? ' editing' : ''}" data-ai="${esc(p.id)}" data-blk="${p.blockIndex ?? ''}">
      <div class="meta"><span class="ai-tag" title="AI（Claude Code）が書いた提案">AI</span>${p.viewpoint ? `<span class="vp">${esc(p.viewpoint)}</span>` : ''}${how ? `<span class="how ${p.match.how}">${how}</span>` : ''}<span class="id">${esc(p.id)}</span></div>
      ${p.quote ? `<div class="quote">${esc(p.quote)}</div>` : ''}
      <div class="txt">${esc(p.body || '')}</div>
      ${rel.length ? `<div class="related">関連する箇所<ul>${rel.map((r) => `<li>${r.source ? relLink(r.source) : 'このファイル'}${r.quote ? `「${esc(r.quote)}」` : ''}</li>`).join('')}</ul></div>` : ''}
      ${foot}
    </div>`;
  }

  /** 関連する箇所のファイル名。同じフォルダの中のファイルなら押して開ける */
  function relLink(src) {
    return `<a class="rel-doc" href="/?doc=${encodeURIComponent(src)}">${esc(src)}</a>`;
  }

  async function aiAct(id, op, payload) {
    if (aiBusy) return false; // キーの押しっぱなしで二重に送らない
    aiBusy = true;
    const doc = DOC;
    const r = await change(`/api/ai/${encodeURIComponent(id)}/${op}`, { method: 'POST', body: JSON.stringify(payload || {}) });
    aiBusy = false;
    if (!r.ok) {
      if (DOC === doc && aiMode && aiMode.id === id) { aiErr = `${r.error} ${SAVE_HINT}`; render(); }
      else toast(`${r.error}`);
      return false;
    }
    return r.data;
  }

  function bindAiCards() {
    $$('.cmt.ai').forEach((el) => {
      const id = el.dataset.ai;
      const ta = $('textarea', el);
      if (ta) {
        const kind = aiMode?.kind;
        ta.addEventListener('click', (e) => e.stopPropagation());
        ta.addEventListener('input', () => writeDraft(aiKey(id, kind), ta.value));
        ta.addEventListener('compositionstart', () => { composing = true; });
        ta.addEventListener('compositionend', () => { composing = false; });
        ta.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitAi(id, kind, ta.value); }
          if (e.key === 'Escape' && !e.isComposing) { setAiMode(null); render(); }
        });
      }
      $$('[data-x]', el).forEach((b) =>
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          e.preventDefault();
          const x = b.dataset.x;
          if (x === 'adopt-open' || x === 'reject-open') { setAiMode({ id, kind: x.slice(0, -5) }); return render(); }
          if (x === 'cancel') { setAiMode(null); return render(); }
          if (x === 'adopt' || x === 'reject') return submitAi(id, x, ta.value);
          if (x === 'restore') { await aiAct(id, 'restore'); return pull(); }
          if (x === 'goto') {
            filter = 'all';
            $$('#pane-cmts > .tabs button').forEach((t) => t.classList.toggle('on', t.dataset.f === 'all'));
            render();
            const c = $(`.cmt[data-id="${b.dataset.c}"]`);
            if (c) { c.scrollIntoView({ block: 'center' }); flash(c); }
          }
        })
      );
    });
    // 関連する箇所のリンクは、カードの「段落へ飛ぶ」より先に効かせる
    $$('.cmt.ai .rel-doc').forEach((a) => a.addEventListener('click', (e) => e.stopPropagation()));
  }

  async function submitAi(id, kind, text) {
    const v = text.trim();
    if (kind === 'adopt' && !v) { aiErr = '本文が空です。'; return render(); }
    const doc = DOC;
    const key = aiKey(id, kind);
    const ok = await aiAct(id, kind, kind === 'adopt' ? { body: v } : { reason: v });
    if (!ok) return;
    writeDraft(key, '');
    if (DOC === doc) setAiMode(null);
    if (kind === 'adopt') toast(`指摘 ${ok.id} にしました（未対応に入りました）`, 'ok');
    pull();
  }

  $$('#ai-tabs button').forEach((b) =>
    b.addEventListener('click', (e) => {
      e.preventDefault();
      aiFilter = b.dataset.af;
      render();
    })
  );
  $('#ai-hide').addEventListener('change', (e) => {
    aiHidden = e.target.checked;
    aiHidden ? localStorage.setItem(AI_HIDE, '1') : localStorage.removeItem(AI_HIDE);
    if (aiHidden) setAiMode(null);
    render();
    docsHtml = null; // ツリーの「AI n」も出し直す
    pullDocs();
  });

  /** AIの提案から採用した指摘の印（仕様書 §14.5）。直していれば「編集あり」 */
  function aiOrigin(c) {
    const p = ai.proposals.find((x) => x.id === c.aiId);
    const edited = p && p.body !== c.body;
    return `<div class="ai-from"><span class="ai-tag">AI</span>AIの提案${c.aiId ? `（${esc(c.aiId)}）` : ''} → 採用${edited ? '<span class="how fuzzy">編集あり</span>' : ''}${
      p ? `<button class="link" data-orig="${esc(c.id)}">${origOpen.has(c.id) ? '元の提案を閉じる' : '元の提案を見る'}</button>` : ''}</div>`;
  }

  /* ---------- 要約のタブ（仕様書 §14.6） ----------
   * 右パネルの上で「指摘」と「要約」を切り替える。要約は Claude Code が .review/<名前>.ai.json の summary に書く */
  const SIDE_PANE = 'docair.sidePane';
  let sidePane = localStorage.getItem(SIDE_PANE) === 'sum' ? 'sum' : 'cmts';
  let lastSumHtml = null;

  function showPane(p) {
    sidePane = p;
    localStorage.setItem(SIDE_PANE, p);
    $$('#side-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.p === p));
    $('#pane-cmts').hidden = p !== 'cmts';
    $('#pane-sum').hidden = p !== 'sum';
  }
  $$('#side-tabs button').forEach((b) => b.addEventListener('click', () => showPane(b.dataset.p)));
  showPane(sidePane);

  function renderSummary() {
    const s = ai.summary;
    let html;
    if (IS_FOLDER) {
      html = '<p class="empty">フォルダの要約は作りません（ファイルごとだけ）</p>';
    } else if (ai.summaryable === false) {
      html = '<p class="empty">このファイルは要約できません（MD・テキスト・PDF・CSV・Word・Excel・PowerPoint だけ）</p>';
    } else if (!s) {
      html = `<div class="sum-none"><p>まだ要約がありません。</p>
        <p class="sum-hint">Claude Code が資料を読んで、目的・結論・決まっていないことを短くまとめます。</p>
        <button class="primary" data-sum="make">要約を作る</button></div>`;
    } else {
      const at = s.created ? new Date(s.created) : null;
      const when = at && !isNaN(at) ? at.toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      html = `${s.stale ? `<div class="sum-stale">本文が変わった可能性があります（要約のあとで、このファイルが保存されています）<button class="primary" data-sum="make">作り直す</button></div>` : ''}
        <div class="sum-meta"><span class="ai-tag">AI</span>Claude Code が作成${when ? `・${esc(when)}` : ''}</div>
        <div class="sum-body">${s.html || esc(s.body)}</div>
        ${s.stale ? '' : '<div class="sum-acts"><button data-sum="make">作り直す</button></div>'}`;
    }
    html += run?.state === 'running' ? '<!--running-->' : ''; // 動いている間はボタンを押せなくする（描き直しの判定に入れる）
    if (html === lastSumHtml) return; // 同じなら描き直さない（選択やスクロールが戻るため）
    lastSumHtml = html;
    $('#sum-body').innerHTML = html;
    $$('#sum-body [data-sum="make"]').forEach((b) => {
      b.disabled = run?.state === 'running';
      b.addEventListener('click', () => requestRun({ kind: 'summary' }));
    });
  }

  /** クリップボードに入れる。入れられたら true */
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* WebView2 の iframe などで使えないとき */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* false のまま */ }
    ta.remove();
    return ok;
  }

  /**
   * Claude Code への依頼文をクリップボードに入れる（仕様書 §14.1 の C）。
   * ブラウザ版と、Claude Code が見つからない PC ではこの形になる
   */
  async function copyRequest(text) {
    const ok = await copyText(text);
    const head = text.split('\n')[0];
    toast(ok ? `依頼文をコピーしました。Claude Code に貼ってください：「${head}${text.includes('\n') ? ' …' : ''}」` : `コピーできませんでした。Claude Code にこう頼んでください：「${text}」`, ok ? 'ok' : '');
  }

  /* ---------- Claude Code の起動（仕様書 §14.1） ----------
   * アプリでは Claude Code を起動し（A）、起動できない環境では依頼文をコピーする（C）。どちらかはサーバが決める */
  let run = null;
  let runTimer = null;
  const RUN_SEEN = 'docair.runSeen';
  const runWhat = (r) => (r.kind === 'summary' ? '要約' : '下見');
  /** 下見の最中で、この画面の提案が書き換わるかもしれないか（採用・却下を止める） */
  function aiLocked() {
    return !!run && run.state === 'running' && run.kind === 'review' && (run.scope === 'folder' || run.doc === DOC);
  }

  async function requestRun(payload) {
    const r = await change('/api/ai/run', { method: 'POST', body: JSON.stringify(payload) });
    if (!r.ok) return toast(r.error), false;
    if (r.data.mode === 'copy') { await copyRequest(r.data.text); return true; }
    run = r.data.run;
    renderRun();
    render();
    return true;
  }

  function elapsed(from) {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(from)) / 1000));
    return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分`;
  }

  function renderRun() {
    const bar = $('#run-bar');
    $('#ai-run').disabled = run?.state === 'running';
    if (run?.state === 'running') {
      const where = run.kind === 'summary' ? run.doc.split('/').pop() : run.scope === 'folder' ? 'フォルダ全体' : run.doc.split('/').pop();
      bar.innerHTML = `<span class="dot"></span><span class="msg">Claude Code が${runWhat(run)}中です（${elapsed(run.started)}）— ${esc(where)}</span><button data-run="cancel">取り消す</button>`;
      bar.hidden = false;
      $('[data-run="cancel"]', bar).onclick = async (e) => {
        e.target.disabled = true;
        const r = await change('/api/ai/cancel', { method: 'POST' });
        if (!r.ok) { e.target.disabled = false; toast(r.error); }
      };
      if (!runTimer) runTimer = setInterval(renderRun, 5000);
      return;
    }
    bar.hidden = true;
    if (runTimer) { clearInterval(runTimer); runTimer = null; }
    if (!run) return;
    // 終わったことを1回だけ知らせる（同じタブのほかのファイルの画面でも、もう知らせたものは出さない）
    const key = `${run.id}:${run.state}`;
    const seen = sessionStorage.getItem(RUN_SEEN) || '';
    if (seen.split(',').includes(key)) return;
    sessionStorage.setItem(RUN_SEEN, [key, ...seen.split(',').filter(Boolean)].slice(0, 20).join(','));
    if (run.state === 'cancelled') return toast(`${runWhat(run)}を取り消しました`);
    if (run.state === 'failed') return toast(`${runWhat(run)}が失敗しました：${run.err || ''}`);
    if (run.state === 'empty') return toast(`${runWhat(run)}の結果が書かれませんでした。${run.out ? `Claude Code の出力：${run.out}` : ''}`);
    if (run.kind === 'summary') {
      showPane('sum');
      if (run.srcChanged) return toast(`要約ができました。ただし、要約の途中で ${run.doc.split('/').pop()} が変わりました。中身を確かめてください`);
      return toast('要約ができました', 'ai');
    }
    const c = run.counts;
    const here = run.doc === DOC ? `（${IS_FOLDER ? 'フォルダ全体' : 'このファイル'} ${c?.doc ?? 0} 件）` : '';
    const n = !c ? '' : run.scope === 'folder' ? `提案 ${c.all} 件${here}` : `提案 ${c.doc} 件`;
    toast(c && c.all === 0 && c.doc === 0 ? '下見が終わりました。提案はありませんでした' : `下見が終わりました。${n}`, 'ai');
    showPane('cmts');
    aiFilter = 'proposed';
    aiBox.open = true;
  }

  /* 下見の画面（範囲・観点・自由記入） */
  const dlg = $('#ai-dlg');
  let dlgMode = 'run';
  async function openRunDialog() {
    const r = await api('/api/ai/viewpoints');
    if (!r || !Array.isArray(r.viewpoints)) return toast('観点の一覧を読めませんでした');
    dlgMode = r.mode;
    $('#ai-vp-src').textContent = r.source === 'folder' ? '（このフォルダの .review/観点.md）' : '';
    $('#ai-scope-folder').hidden = !!r.single;
    $('input[name="ai-scope"][value="file"]', dlg).closest('label').hidden = IS_FOLDER;
    $(`input[name="ai-scope"][value="${IS_FOLDER ? 'folder' : 'file'}"]`, dlg).checked = true;
    $('#ai-vps').innerHTML = r.viewpoints.map((v) =>
      `<label data-scope="${v.scope}"><input type="checkbox" value="${esc(v.name)}"${v.def ? ' checked' : ''}> ${esc(v.name)}${v.scope === 'folder' ? ' <small>（フォルダ全体のときだけ）</small>' : ''}</label>`).join('');
    $('#ai-dlg-mode').textContent = r.mode === 'copy'
      ? 'この環境では Claude Code を起動できません。依頼文をコピーするので、Claude Code に貼ってください。'
      : '終わるまで数分かかります。その間も指摘は書けます（提案の採用・却下は、終わってから）。';
    $('[data-d="go"]', dlg).textContent = r.mode === 'copy' ? '依頼文をコピー' : '下見を始める';
    syncScope();
    dlg.hidden = false;
    $('[data-d="go"]', dlg).focus();
  }
  function syncScope() {
    const folder = $('input[name="ai-scope"]:checked', dlg)?.value === 'folder';
    $$('#ai-vps label', dlg).forEach((l) => {
      const off = l.dataset.scope === 'folder' && !folder;
      l.classList.toggle('off', off);
      $('input', l).disabled = off;
    });
  }
  $$('input[name="ai-scope"]', dlg).forEach((i) => i.addEventListener('change', syncScope));
  $('[data-d="cancel"]', dlg).addEventListener('click', () => { dlg.hidden = true; });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.hidden = true; });
  dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape') dlg.hidden = true; });
  $('[data-d="go"]', dlg).addEventListener('click', async (e) => {
    const scope = $('input[name="ai-scope"]:checked', dlg)?.value || 'file';
    const viewpoints = $$('#ai-vps input:checked:not(:disabled)', dlg).map((i) => i.value);
    e.target.disabled = true;
    const ok = await requestRun({ kind: 'review', scope, viewpoints, extra: $('#ai-extra').value });
    e.target.disabled = false;
    if (ok) { dlg.hidden = true; $('#ai-extra').value = ''; }
  });
  $('#ai-run').addEventListener('click', openRunDialog);

  function editBox(c) {
    const text = readDrafts()[editKey(c.id)] ?? c.body;
    const note = c.gone
      ? 'この指摘はファイルから消えています（ほかの操作で削除されたか、ファイルを読み直したときに見つかりませんでした）。残したい文はコピーしてください。'
      : editErr;
    return `<textarea class="edit-body" rows="4">${esc(text)}</textarea>
      ${note ? `<div class="save-err">${esc(note)}</div>` : ''}
      <div class="edit-acts">
        <button data-e="cancel">キャンセル</button>
        <button data-e="save" class="primary">保存（Ctrl+Enter）</button>
      </div>`;
  }

  function setEditing(id) {
    if (editing && editing !== id) writeDraft(editKey(editing), ''); // 前の編集は捨てる
    editing = id;
    editSnap = id ? comments.find((c) => c.id === id) || null : null;
    editErr = '';
    if (id) sessionStorage.setItem(EDITING, [DOC, id].join('\u0000'));
    else sessionStorage.removeItem(EDITING);
  }

  let savingEdit = false;
  async function saveEdit(id, text) {
    if (savingEdit) return; // キーの押しっぱなしで二重に送らない
    const body = text.trim();
    const c = comments.find((x) => x.id === id);
    if (body && c && body !== c.body) {
      savingEdit = true;
      const doc = DOC;
      const key = editKey(id);
      const r = await change(`/api/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ body }) });
      savingEdit = false;
      if (DOC !== doc) {
        // 保存している間に別のファイルへ移った。いまの画面の編集には触らない
        if (r.ok) writeDraft(key, ''); else toast(`${doc} の指摘 ${id}：${r.error}`);
        return;
      }
      if (!r.ok) {
        // 閉じない。文面は下書きに残っている
        editErr = `${r.error} ${SAVE_HINT}`;
        return render();
      }
    } else if (body && !c) {
      return render(); // ファイルから消えている。カードの注意書きのまま、文を残す
    }
    setEditing(null); // 空・変更なしは何もせず閉じる（消すのは「削除」で）
    pull();
  }

  /* ---------- ファイル一覧 ---------- */
  /* ---------- ファイルツリー ----------
   * 相対パスの一覧をフォルダの入れ子に組み替える。フォルダは既定で閉じる。 */
  const openDirs = new Set(JSON.parse(localStorage.getItem('docair.openDirs') || '[]'));
  const saveDirs = () => localStorage.setItem('docair.openDirs', JSON.stringify([...openDirs]));

  // 今いるファイルの親は開いておく（閉じたままだと居場所が分からない）。
  // 以降は openDirs だけを見るので、ユーザーが畳んだら畳んだままになる
  function openParents() {
    let path = '';
    for (const seg of DOC.split('/').slice(0, -1)) {
      path = path ? path + '/' + seg : seg;
      openDirs.add(path);
    }
    saveDirs();
  }
  openParents();

  /** ツリーの、いま開いているファイルの行に色を付ける。描き直さずに付け替える（スクロール位置とフォーカスを保つ） */
  function markCurrent() {
    let cur = null;
    $$('#doc-list .nav-item').forEach((a) => {
      const on = (a.dataset.rel ?? '') === DOC; // 先頭のフォルダ全体の行には data-rel が無い
      a.classList.toggle('on', on);
      if (on) cur = a;
    });
    return cur;
  }

  /** 本文のリンクや「戻る」で移ったとき、ツリーの行が見える位置に無ければ見せる（ツリーで押したときは動かない） */
  function revealCurrent() {
    const cur = markCurrent();
    if (!cur) return;
    for (let d = cur.closest('details'); d; d = d.parentElement.closest('details')) d.open = true;
    const box = $('#doc-list');
    const b = box.getBoundingClientRect();
    const r = cur.getBoundingClientRect();
    if (r.bottom <= b.top || r.top >= b.bottom) box.scrollTop += r.top - b.top - b.height / 3;
  }

  /** dirs は空のフォルダ（「すべて表示」のときだけ）。ファイルが無くてもフォルダとして出す */
  function buildTree(list, dirs = []) {
    const root = { path: '', dirs: new Map(), files: [] };
    const walk = (segs) => {
      let node = root;
      for (const seg of segs) {
        if (!node.dirs.has(seg))
          node.dirs.set(seg, { path: node.path ? node.path + '/' + seg : seg, dirs: new Map(), files: [] });
        node = node.dirs.get(seg);
      }
      return node;
    };
    for (const d of list) walk(d.rel.split('/').slice(0, -1)).files.push(d);
    for (const p of dirs) walk(p.split('/'));
    return root;
  }

  /** そのフォルダ配下の未対応の合計 */
  function sumOpen(node, key = 'open') {
    let n = node.files.reduce((a, f) => a + (f[key] || 0), 0);
    for (const child of node.dirs.values()) n += sumOpen(child, key);
    return n;
  }
  /** AIの提案（未判断）の件数。人の件数とは別に、紫で出す（「AIの提案を隠す」なら出さない） */
  const aiBadge = (n) => (n && !aiHidden ? `<span class="n-ai" title="AIの提案（未判断）">AI ${n}</span>` : '');

  /**
   * ツリーの先頭の、開いたフォルダ全体の行（仕様書 §13）。押すとフォルダ全体の画面を出す。
   * ファイルを1つだけ開いたときは無い（folder が null）
   */
  function folderRow(folder) {
    if (!folder) return '';
    const root = $('#nav-root').getAttribute('title') || '';
    const name = root.split(/[\\/]/).filter(Boolean).pop() || root;
    const badge = folder.total ? `<span class="n ${folder.open ? '' : 'done'}">${folder.open || '✓'}</span>` : '';
    return `<a class="nav-item nav-root-row" href="/?doc=" title="このフォルダ全体への指摘（資料の揃え方・足りない資料など）">
      <span class="ico ico-dir"></span><span class="nm">${esc(name)}<small>（フォルダ全体）</small></span>${aiBadge(folder.ai)}${badge}</a>`;
  }

  function treeHtml(node, depth = 0) {
    let html = '';
    for (const f of node.files) {
      const pad = `padding-left:${depth * 12 + 8}px`;
      const badge = f.total ? `<span class="n ${f.open ? '' : 'done'}">${f.open || '✓'}</span>` : '';
      // Word・Excel・draw.io などは、本文にファイル名と「既定のアプリで開く」ボタンだけを出す（押しただけでは開かない）。
      // アプリでは既定のアプリのアイコンを出す（取れなければ共通のアイコンに戻す）
      const ico =
        f.kind === 'external' && f.icon
          ? `<img class="ico-app" src="${esc(f.icon)}" alt="">`
          : `<span class="ico ${{ image: 'ico-img', text: 'ico-txt', external: 'ico-ext', other: 'ico-other' }[f.kind] || 'ico-md'}"></span>`;
      html += `<a class="nav-item ${f.kind === 'other' ? 'other' : ''}" href="/?doc=${encodeURIComponent(f.rel)}"
        data-rel="${esc(f.rel)}" data-kind="${esc(f.kind || '')}" style="${pad}">${ico}<span class="nm" title="${esc(f.rel)}">${esc(f.name)}</span>${aiBadge(f.ai)}${badge}</a>`;
    }
    // 空のフォルダは後から足すので、名前順に並べ直す
    for (const [name, child] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0], 'ja'))) {
      const n = sumOpen(child);
      html += `<details class="nav-folder" data-path="${esc(child.path)}"${openDirs.has(child.path) ? ' open' : ''}>
        <summary style="padding-left:${depth * 12 + 6}px"><span class="ico ico-dir"></span><span class="nm" title="${esc(child.path)}">${esc(name)}</span>${
          aiBadge(sumOpen(child, 'ai')) + (n ? `<span class="n">${n}</span>` : '')
        }</summary>${treeHtml(child, depth + 1)}</details>`;
    }
    return html;
  }

  function bindTree() {
    // アイコンが取れなかったら共通のアイコンに戻す
    $$('#doc-list img.ico-app').forEach((img) =>
      img.addEventListener('error', () => {
        const s = document.createElement('span');
        s.className = 'ico ico-ext';
        img.replaceWith(s);
      }, { once: true })
    );
    $$('#doc-list .nav-folder').forEach((el) =>
      el.addEventListener('toggle', () => {
        el.open ? openDirs.add(el.dataset.path) : openDirs.delete(el.dataset.path);
        saveDirs();
      })
    );
    // 狭い画面では一覧が本文に重なるので、選んだら畳む
    $$('#doc-list .nav-item').forEach((a) =>
      a.addEventListener('click', () => { if (innerWidth < 1000) togglePane('nav', true); })
    );
  }

  let docsHtml = null; // 直前のツリーHTML。同じなら描き直さない（scrollTop が 0 に戻るため）

  /* 「すべて表示」：表に無い拡張子のファイルと空のフォルダも出す。アプリではフォルダごとに覚える */
  let showAll = localStorage.getItem('docair.showAll') === '1';
  $('#show-all').checked = showAll;
  $('#show-all').addEventListener('change', (e) => {
    showAll = e.target.checked;
    showAll ? localStorage.setItem('docair.showAll', '1') : localStorage.removeItem('docair.showAll');
    pullDocs();
  });

  /* ⟳：一覧を作り直し、開いているファイルも確かめ直す（監視が取りこぼしたとき）。ファイルを1つだけ開いたタブには出さない */
  $('#nav-reload').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.classList.add('spin');
    try {
      await fetch('/api/reload', { method: 'POST' });
      docsHtml = null; // 同じ HTML でも描き直す
      await pull(); // 表示中のファイルが変わっていれば、ここで本文を差し替える
    } catch (err) {
      console.warn('一覧を読み直せませんでした', err);
    } finally {
      btn.disabled = false;
      btn.classList.remove('spin');
    }
  });

  /* ツリーの右クリックのメニュー（アプリだけ）。「新しいタブで開く」は MD・テキスト・画像とフォルダだけ、
   * 「パスをコピー」「エクスプローラーで開く」はすべての行（先頭のフォルダ全体の行は、空の名前 = 開いたフォルダ自体） */
  let hasMenu = false;
  let canNewTab = false;
  let menuRel = null;
  const menu = $('#nav-menu');
  const closeMenu = () => { menu.hidden = true; menuRel = null; };
  $('#doc-list').addEventListener('contextmenu', (e) => {
    if (!hasMenu) return; // ブラウザ版はいつもの右クリック
    const item = e.target.closest('.nav-item[data-rel]');
    const dir = !item && e.target.closest('.nav-folder > summary')?.parentElement;
    const rel = item ? item.dataset.rel : dir ? dir.dataset.path : e.target.closest('.nav-root-row') ? '' : null;
    e.preventDefault();
    if (rel == null) return closeMenu();
    menuRel = rel;
    $('#nav-newtab').hidden = !(canNewTab && (dir || (item && ['md', 'text', 'image'].includes(item.dataset.kind))));
    $('#nav-newtab').textContent = dir ? 'このフォルダを新しいタブで開く' : '新しいタブで開く';
    menu.hidden = false;
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = Math.min(e.clientX, innerWidth - width - 4) + 'px';
    menu.style.top = Math.min(e.clientY, innerHeight - height - 4) + 'px';
    menu.querySelector('button:not([hidden])').focus();
  });
  $('#nav-newtab').addEventListener('click', async () => {
    const rel = menuRel;
    closeMenu();
    if (rel == null) return;
    const r = await fetch('/api/newtab?doc=' + encodeURIComponent(rel), { method: 'POST' }).catch(() => null);
    if (!r?.ok) console.warn('新しいタブで開けませんでした', rel, r && (await r.json().catch(() => ({}))).error);
  });
  $('#nav-copypath').addEventListener('click', async () => {
    const rel = menuRel;
    closeMenu();
    if (rel == null) return;
    const root = $('#nav-root').getAttribute('title') || '';
    const sep = root.includes('\\') ? '\\' : '/';
    const path = rel ? root.replace(/[\\/]+$/, '') + sep + rel.split('/').join(sep) : root;
    const ok = await copyText(path);
    toast(ok ? `パスをコピーしました：${path}` : `コピーできませんでした：${path}`, ok ? 'ok' : '');
  });
  $('#nav-reveal').addEventListener('click', async () => {
    const rel = menuRel;
    closeMenu();
    if (rel == null) return;
    const r = await fetch('/api/reveal?doc=' + encodeURIComponent(rel), { method: 'POST' }).catch(() => null);
    if (!r?.ok) toast(`エクスプローラーで開けませんでした：${(r && (await r.json().catch(() => ({}))).error) || rel}`);
  });
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.hidden) { e.stopPropagation(); closeMenu(); } }, true);
  addEventListener('blur', () => { if (!menu.hidden) closeMenu(); });
  $('#doc-list').addEventListener('scroll', () => { if (!menu.hidden) closeMenu(); });

  async function pullDocs() {
    const { docs, dirs = [], truncated, limit, folder, newTab, menu: treeMenu } = await (await fetch('/api/docs' + (showAll ? '?all=1' : ''))).json();
    canNewTab = !!newTab;
    hasMenu = !!treeMenu;
    $('#nav-reload').hidden = !folder; // ファイルを1つだけ開いたタブ（folder が null）には出さない
    const trunc = $('#nav-trunc');
    trunc.hidden = !truncated;
    if (truncated) trunc.textContent = `ファイルが多いため、最初の ${limit} 件だけ表示しています`;
    const html = folderRow(folder) + (treeHtml(buildTree(docs, dirs)) || '<p class="empty">該当なし</p>');
    if (html !== docsHtml) {
      docsHtml = html;
      const box = $('#doc-list');
      const top = box.scrollTop; // 件数が変わったときもスクロール位置は保つ
      box.innerHTML = html;
      box.scrollTop = top;
      bindTree();
      markCurrent();
    }
    const totalOpen = docs.reduce((a, d) => a + d.open, 0) + (folder?.open || 0);
    const files = docs.filter((d) => d.open > 0).length;
    $('#nav-total').textContent = totalOpen
      ? `未対応 ${totalOpen} 件 / ${files} ファイル${folder?.open ? '＋フォルダ全体' : ''}（全 ${docs.length}）`
      : `全 ${docs.length} ファイル・未対応なし`;
  }

  /* ---------- 左右パネルの開閉 ----------
   * 狭い画面だと本文が潰れるので、左（ファイル一覧）と右（指摘）はどちらも畳める。
   * 既定は狭い画面では両方畳む。一度でも操作したらその設定を優先する。 */
  const handles = { nav: $('#handle-nav'), side: $('#handle-side') };

  /** つまみの向きと説明を、いまの開閉に合わせる */
  function syncHandles() {
    for (const [which, el] of Object.entries(handles)) {
      const hidden = document.body.classList.contains(which + '-hidden');
      const label = which === 'nav' ? 'ファイル一覧（[ キー）' : '指摘（] キー）';
      el.textContent = which === 'nav' ? (hidden ? '›' : '‹') : hidden ? '‹' : '›';
      el.title = `${hidden ? '開く' : '畳む'}：${label}`;
    }
  }

  function togglePane(which, force) {
    const hidden = document.body.classList.toggle(which + '-hidden', force);
    localStorage.setItem(`docair.${which}Hidden`, hidden ? '1' : '0');
    syncHandles();
    return hidden;
  }
  for (const which of ['nav', 'side']) {
    const pref = localStorage.getItem(`docair.${which}Hidden`);
    if (pref === '1' || (pref === null && innerWidth < 1000)) document.body.classList.add(which + '-hidden');
  }
  syncHandles();
  handles.nav.addEventListener('click', () => togglePane('nav'));
  handles.side.addEventListener('click', () => togglePane('side'));
  document.addEventListener('keydown', (e) => {
    if (e.target?.closest?.('textarea, input') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (lightboxOpen()) return; // 拡大表示中は背後のパネルを動かさない
    if (e.key === '[') togglePane('nav');
    else if (e.key === ']') togglePane('side');
  });

  /** 引用文が本文中にあれば黄色く塗る */
  function highlight(el, cs) {
    const quotes = cs.map((c) => c.quote).filter(Boolean);
    if (!quotes.length) return;
    $$('mark.q', el).forEach((m) => m.replaceWith(...m.childNodes));
    const walker = document.createTreeWalker(el.querySelector('.blk-body'), NodeFilter.SHOW_TEXT);
    const targets = [];
    while (walker.nextNode()) targets.push(walker.currentNode);
    for (const t of quotes) {
      for (const node of targets) {
        const i = node.nodeValue.indexOf(t);
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + t.length);
        const mark = document.createElement('mark');
        mark.className = 'q';
        try { range.surroundContents(mark); } catch { /* タグ跨ぎは諦める */ }
        break;
      }
    }
  }

  /* ---------- 入力 ---------- */
  /** @param blockIndex 段落の番号。ファイル全体への指摘なら 'doc' */
  function openComposer(blockIndex, quote, rect) {
    pending = blockIndex === 'doc' ? { scope: 'doc' } : { blockIndex, quote };
    draftId = keyOf(blockIndex, quote);
    const qEl = $('#composer-quote');
    qEl.hidden = !quote;
    qEl.textContent = quote || '';
    $('#composer-body').value = readDrafts()[draftId] || ''; // 書きかけがあれば戻す
    $('#composer-err').hidden = true;
    composer.hidden = false;
    composer.style.top = Math.min(rect.bottom + 8, innerHeight - 180) + 'px';
    composer.style.left = Math.max(12, Math.min(rect.left, innerWidth - 332)) + 'px';
    $('#composer-body').focus();
    blocks[blockIndex]?.classList.add('sel');
    // 開いていることを控える。保存の失敗や外部変更で画面が読み直されても、同じ場所で開き直す
    sessionStorage.setItem(COMPOSER, JSON.stringify({ doc: DOC, blockIndex, quote: quote || null, err: '' }));
  }

  function showComposerErr(msg) {
    $('#composer-err').textContent = msg;
    $('#composer-err').hidden = false;
    const s = readComposer();
    if (s) sessionStorage.setItem(COMPOSER, JSON.stringify({ ...s, err: msg }));
  }

  /** 読み直す前に開いていた入力欄（このファイルのものだけ） */
  function readComposer() {
    try {
      const s = JSON.parse(sessionStorage.getItem(COMPOSER) || 'null');
      return s && s.doc === DOC ? s : null;
    } catch { return null; }
  }

  /** 読み直す前に開いていた入力欄を、同じ場所で開き直す */
  function reopenComposer() {
    const s = readComposer();
    if (!s) return;
    const el = s.blockIndex === 'doc' ? $('#doc-add') : blocks[s.blockIndex];
    if (!el || el.hidden) return sessionStorage.removeItem(COMPOSER); // 段落が無くなった（書きかけは ＋ に残る）
    el.scrollIntoView({ block: 'center' });
    openComposer(s.blockIndex, s.quote, el.getBoundingClientRect());
    if (s.err) showComposerErr(s.err);
  }

  /** 入力欄をしまう。開いていたことの控えは残す（本文を差し替えたあと reopenComposer で開き直す） */
  function hideComposer() {
    writeDraft(draftId, $('#composer-body').value.trim()); // 閉じても文面は捨てない
    draftId = null;
    composer.hidden = true;
    $('#composer-err').hidden = true;
    pending = null;
  }

  function closeComposer() {
    hideComposer();
    sessionStorage.removeItem(COMPOSER);
    $$('.blk.sel').forEach((el) => el.classList.remove('sel'));
    markDrafts();
  }

  let saving = false;
  async function save() {
    const body = $('#composer-body').value.trim();
    if (!body || !pending) return closeComposer();
    if (saving) return; // キーの押しっぱなしで二重に送らない
    saving = true;
    const doc = DOC;
    const id = draftId;
    const r = await change('/api/comments', { method: 'POST', body: JSON.stringify({ ...pending, body }) });
    saving = false;
    if (!r.ok) {
      // 閉じない。文面は下書きに残っている
      if (draftId === id) showComposerErr(`${r.error} ${SAVE_HINT}`);
      else toast(`${doc || 'フォルダ全体'} への指摘：${r.error}`); // 保存している間に別のファイルへ移った
      return;
    }
    writeDraft(id, ''); // 保存できたら下書きは要らない
    if (draftId === id) {
      draftId = null;
      closeComposer();
    } else if (DOC === doc) markDrafts();
    pull();
  }

  /* ---------- イベント ---------- */
  $('#doc-add').addEventListener('click', (e) => {
    e.stopPropagation();
    openComposer('doc', null, e.currentTarget.getBoundingClientRect());
  });
  const bindBlocks = () => blocks.forEach((el, idx) => {
    $('.blk-add', el).addEventListener('click', (e) => {
      e.stopPropagation();
      openComposer(idx, null, el.getBoundingClientRect());
    });
    $('.blk-ai', el)?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (document.body.classList.contains('side-hidden')) togglePane('side', false);
      aiBox.open = true;
      const first = $(`.cmt.ai[data-blk="${idx}"]`);
      if (first) { first.scrollIntoView({ block: 'center' }); flash(first); }
    });
    $('.blk-badge', el).addEventListener('click', (e) => {
      e.stopPropagation();
      if (document.body.classList.contains('side-hidden')) togglePane('side', false);
      const first = $(`.cmt[data-blk="${idx}"]`);
      if (first) { first.scrollIntoView({ block: 'center' }); flash(first); }
    });
  });

  /* 選択した瞬間に入力欄を開くとフォーカスが移って選択が解除され、本文をコピーできない。
   * なのでまずボタンだけ出し、押されたときに初めて入力欄を開く。 */
  const selBtn = $('#sel-btn');
  let lastSel = null; // {blockIndex, quote, rect}
  const hideSelBtn = () => { selBtn.hidden = true; lastSel = null; };

  document.addEventListener('mouseup', (e) => {
    if (selBtn.contains(e.target) || composer.contains(e.target)) return;
    if ($('#nav').contains(e.target) || $('#side').contains(e.target)) return hideSelBtn();
    const sel = getSelection();
    const text = sel.toString().trim();
    if (!text || sel.isCollapsed) return hideSelBtn();
    const node = sel.anchorNode;
    const blk = (node?.nodeType === 1 ? node : node?.parentElement)?.closest('.blk');
    if (!blk) return hideSelBtn();
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    lastSel = { blockIndex: blocks.indexOf(blk), quote: text.slice(0, 300), rect };
    selBtn.hidden = false;
    const w = selBtn.offsetWidth || 120;
    selBtn.style.left = Math.max(8, Math.min(rect.left + rect.width / 2 - w / 2, innerWidth - w - 8)) + 'px';
    selBtn.style.top = Math.min(rect.bottom + 8, innerHeight - 44) + 'px';
  });

  selBtn.addEventListener('mousedown', (e) => e.preventDefault()); // 選択を保ったまま押せるように
  selBtn.addEventListener('click', () => {
    if (!lastSel) return;
    const { blockIndex, quote, rect } = lastSel;
    hideSelBtn();
    openComposer(blockIndex, quote, rect);
  });
  document.addEventListener('mousedown', (e) => {
    if (!selBtn.contains(e.target)) hideSelBtn();
    // 枠外クリックで入力欄を閉じる（Esc と同じで、書きかけは残さない）。
    // mousedown なので「選択→ボタン→入力欄」の click より先に走り、開いた直後に閉じることはない
    if (!composer.hidden && !composer.contains(e.target)) closeComposer();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideSelBtn(); });
  addEventListener('scroll', hideSelBtn, true);

  $('#composer-save').addEventListener('click', save);
  $('#composer-cancel').addEventListener('click', closeComposer);
  for (const [ev, on] of [['compositionstart', true], ['compositionend', false]])
    $('#composer-body').addEventListener(ev, () => { composing = on; });
  // 打っている途中で本文が差し替わっても消えないよう、都度控える
  $('#composer-body').addEventListener('input', () => writeDraft(draftId, $('#composer-body').value.trim()));
  $('#composer-body').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
    if (e.key === 'Escape' && !e.isComposing) closeComposer();
  });

  $$('#pane-cmts > .tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      $$('#pane-cmts > .tabs button').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      filter = b.dataset.f;
      render();
    })
  );

  function bindCards() {
    $$('.cmt').forEach((el) => {
      el.addEventListener('click', () => {
        const blk = blocks[el.dataset.blk];
        if (blk) { blk.scrollIntoView({ block: 'center' }); flash(blk); }
      });
      const ta = $('textarea', el);
      if (ta && !el.classList.contains('ai')) { // AIの提案の入力欄は bindAiCards で
        const id = el.dataset.id;
        ta.addEventListener('click', (e) => e.stopPropagation());
        ta.addEventListener('input', () => writeDraft(editKey(id), ta.value));
        ta.addEventListener('compositionstart', () => { composing = true; });
        ta.addEventListener('compositionend', () => { composing = false; });
        ta.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveEdit(id, ta.value); }
          // 変換中の Esc は変換の取り消し。編集までやめない
          if (e.key === 'Escape' && !e.isComposing) { setEditing(null); render(); }
        });
        $$('.edit-acts button', el).forEach((b) =>
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            if (b.dataset.e === 'save') saveEdit(id, ta.value);
            else { setEditing(null); render(); }
          })
        );
      }
      $$('[data-orig]', el).forEach((b) =>
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          origOpen.has(b.dataset.orig) ? origOpen.delete(b.dataset.orig) : origOpen.add(b.dataset.orig);
          render();
        })
      );
      $$('.acts button:not([data-x])', el).forEach((b) =>
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          const id = el.dataset.id;
          if (b.dataset.a === 'edit') { setAiMode(null); setEditing(id); return render(); }
          const r = b.dataset.a === 'delete'
            ? await change(`/api/comments/${id}`, { method: 'DELETE' })
            : await change(`/api/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ status: b.dataset.a }) });
          if (!r.ok) toast(`${r.error} もう一度押してください。`);
          pull();
        })
      );
    });
  }

  /** 画面の上に数秒出すお知らせ（一覧は定期的に作り直すので、カードの中に出すと消える） */
  /** 知らせる。kind: 'ok'（できた）・'ai'（AIの下見の結果）。無ければエラーの色 */
  function toast(msg, kind = '') {
    const t = document.createElement('div');
    t.className = `toast ${kind}`.trim();
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 7000);
  }

  function flash(el) {
    el.classList.add('sel');
    setTimeout(() => el.classList.remove('sel'), 900);
  }
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // 表は横スクロールできる枠で包む（はみ出しても本文レイアウトが崩れないように）
  const wrapTables = () => $$('#doc table').forEach((t) => {
    if (t.parentElement?.classList.contains('tbl')) return;
    const w = document.createElement('div');
    w.className = 'tbl';
    t.replaceWith(w);
    w.appendChild(t);
  });

  /* ---------- ツリーの幅（右端をドラッグ） ----------
   * --navw を書き換えるだけで、グリッドの列も開閉つまみの位置も追従する */
  const NAVW = 240;
  const clampW = (px) => Math.max(140, Math.min(px, Math.min(520, Math.round(innerWidth * 0.6))));
  function applyNavW(px) {
    const w = clampW(px);
    document.documentElement.style.setProperty('--navw', w + 'px');
    return w;
  }
  const savedW = Number(localStorage.getItem('docair.navW'));
  if (savedW) applyNavW(savedW);

  $('#nav-resizer').addEventListener('mousedown', (e) => {
    e.preventDefault(); // ドラッグでテキストが選ばれると選択判定が誤爆する
    document.body.classList.add('resizing');
    let w = null;
    const move = (ev) => { w = applyNavW(ev.clientX); };
    const up = () => {
      document.body.classList.remove('resizing');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      if (w) localStorage.setItem('docair.navW', String(w));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
  $('#nav-resizer').addEventListener('dblclick', () => {
    localStorage.setItem('docair.navW', String(applyNavW(NAVW)));
  });

  /* ---------- 右パネル（指摘・要約）の幅（左端をドラッグ） ----------
   * --sidew を書き換えるだけで、グリッドの列も開閉つまみの位置も追従する */
  const SIDEW = 340;
  const clampSide = (px) => Math.max(260, Math.min(px, Math.min(720, Math.round(innerWidth * 0.6))));
  function applySideW(px) {
    const w = clampSide(px);
    document.documentElement.style.setProperty('--sidew', w + 'px');
    return w;
  }
  const savedSide = Number(localStorage.getItem('docair.sideW'));
  if (savedSide) applySideW(savedSide);

  $('#side-resizer').addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('resizing-side');
    let w = null;
    const move = (ev) => { w = applySideW(innerWidth - ev.clientX); };
    const up = () => {
      document.body.classList.remove('resizing-side');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      if (w) localStorage.setItem('docair.sideW', String(w));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
  $('#side-resizer').addEventListener('dblclick', () => {
    localStorage.setItem('docair.sideW', String(applySideW(SIDEW)));
  });

  /* ---------- ツリーの高さ（見出し欄との境目をドラッグ） ----------
   * 既定は中身の分だけ（height: auto）。ドラッグするとその高さで固定する */
  const treeH = Number(localStorage.getItem('docair.treeH'));
  if (treeH) document.documentElement.style.setProperty('--treeh', treeH + 'px');

  $('#nav-split').addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('resizing-v');
    const startY = e.clientY;
    const startH = $('#doc-list').getBoundingClientRect().height;
    // 見出し欄に 60px は残す（いまの2段の実寸から出す）
    const limit = Math.max(56, startH + $('#outline').getBoundingClientRect().height - 60);
    let h = null;
    const move = (ev) => {
      h = Math.round(Math.max(56, Math.min(startH + ev.clientY - startY, limit)));
      document.documentElement.style.setProperty('--treeh', h + 'px');
    };
    const up = () => {
      document.body.classList.remove('resizing-v');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      if (h) localStorage.setItem('docair.treeH', String(h));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
  $('#nav-split').addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty('--treeh'); // 中身の分だけに戻す
    localStorage.removeItem('docair.treeH');
  });

  /* ---------- 見出しナビ ---------- */
  const outline = []; // {blk, idx}

  function buildOutline() {
    const html = [];
    outline.length = 0;
    spyCur = null;
    blocks.forEach((blk, idx) => {
      const h = blk.querySelector('.blk-body > h1, .blk-body > h2, .blk-body > h3, .blk-body > h4');
      if (!h) return;
      const text = h.textContent.trim();
      html.push(`<a class="ol-item lv${h.tagName[1]}" data-idx="${idx}" title="${esc(text)}">${esc(text)}</a>`);
      outline.push({ blk, idx });
    });
    // 見出しがないファイルでは欄ごと出さない
    $('#outline').hidden = !html.length;
    $('#nav-split').hidden = !html.length;
    if (!html.length) return $('#outline-list').replaceChildren();
    $('#outline-doc').textContent = DOC.split('/').pop();
    $('#outline-doc').title = DOC;
    $('#outline-list').innerHTML = html.join('');
    $$('#outline-list .ol-item').forEach((a) =>
      a.addEventListener('click', () => {
        const blk = blocks[a.dataset.idx];
        blk.scrollIntoView({ block: 'start', behavior: 'smooth' });
        flash(blk);
      })
    );
    spyOutline();
  }

  /** いま読んでいる見出しに色を付ける */
  let spyQueued = false;
  let spyCur = null; // 直前の現在見出し。変わったときだけ欄を追従させる
  function spyOutline() {
    if (spyQueued || !outline.length) return;
    spyQueued = true;
    requestAnimationFrame(() => {
      spyQueued = false;
      if (!outline.length) return; // 待つ間に見出しの無いファイルへ移った
      let cur = outline[0].idx;
      for (const t of outline) {
        if (t.blk.getBoundingClientRect().top > 80) break;
        cur = t.idx;
      }
      if (cur === spyCur) return; // 手でスクロールした位置を奪わない
      spyCur = cur;
      $$('#outline-list .ol-item').forEach((a) => a.classList.toggle('on', Number(a.dataset.idx) === cur));
      // 現在位置が欄の外なら、欄の側だけスクロールして見せる（scrollIntoView は本文まで動かすので使わない）
      const on = $('#outline-list .ol-item.on');
      const box = $('#outline');
      if (!on) return;
      const b = box.getBoundingClientRect();
      const r = on.getBoundingClientRect();
      if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - b.height / 3;
    });
  }
  // 本文（ウィンドウ）のスクロールだけで反応させる。capture にすると左メニュー自身の
  // スクロールでも走り、欄が現在見出しの位置に引き戻される
  addEventListener('scroll', spyOutline);

  /* ---------- MD の中のリンク ----------
   * 別ファイルへのリンクはサーバ側で /?doc=... に書き換えてあり、本文だけを差し替えて移る（showDoc）。
   * ページ内アンカー（#見出し）は、見出しに振った id を手がかりに自分で飛ばす。
   * ブラウザ任せだと見出しが画面の上端に張り付くだけで、どこへ来たのか分からない。
   * 飛べないアンカーはサーバ側で無効リンクにしてあるので、ここには来ない。 */
  function jumpToHash(hash, behavior = 'smooth') {
    let id;
    try { id = decodeURIComponent(String(hash).replace(/^#/, '')); } catch { return false; }
    if (!id) return false;
    // id は MD の見出しから作るので、CSS セレクタに通らない文字が混ざりうる
    const h = $$('#doc [id]').find((el) => el.id === id);
    if (!h) return false; // 見つからない hash では動かさない（黙って先頭に飛ばすと迷子になる）
    const blk = h.closest('.blk') || h;
    blk.scrollIntoView({ block: 'start', behavior });
    if (behavior === 'smooth') flash(blk);
    return true;
  }

  document.addEventListener('click', (e) => {
    const a = e.target.closest('#doc a[data-anchor]');
    if (!a) return;
    e.preventDefault();
    const hash = a.getAttribute('href') || '';
    if (!jumpToHash(hash)) return;
    // 開き直しても同じ位置に戻れるよう URL に残す。
    // 履歴は増やさない — 「戻る」でファイル一覧まで遡られると読んでいた位置を失う
    history.replaceState(history.state, '', location.pathname + location.search + hash);
  });

  /* 別ファイルの見出しに飛んできた場合（/?doc=x.md#見出し）と、「戻る」で前の位置に戻る場合。
   * 表示した直後は mermaid の描画や画像の読み込みでページの高さが動き、
   * 一度合わせただけでは位置がずれる。落ち着くまで何度か合わせ直す。
   * ただし自分で操作し始めたら手を引く（読んでいる位置を奪わない）。 */
  let settling = null;
  function settle(fn) {
    settling = fn;
    if (!fn) return;
    fn();
    for (const t of [400, 1200, 2500]) setTimeout(() => { if (settling === fn) fn(); }, t);
  }
  for (const ev of ['wheel', 'touchstart', 'keydown', 'pointerdown'])
    addEventListener(ev, () => { settling = null; }, { passive: true, capture: true });
  addEventListener('load', () => settling?.());

  /* ---------- ファイルの切り替え ----------
   * 画面を読み直さず、本文・見出し・指摘だけを差し替える（ツリーのスクロール位置や開閉、パネルはそのまま残る）。
   * 本文と指摘は /api/page が1回で返すので、前のファイルの指摘が新しい本文に付くことはない。 */
  const defaults = { hint: $('.bar .hint').textContent, add: $('#doc-add').textContent, addTitle: $('#doc-add').title };
  let showSeq = 0;

  /**
   * @param {string} doc 開くファイル（空ならフォルダ全体）
   * @param {{hash?: string, entry?: number}} [o] entry は「戻る」「進む」で来たときの履歴の番号
   */
  async function showDoc(doc, { hash = '', entry = null } = {}) {
    const n = ++showSeq;
    loading = true;
    let p;
    try {
      const r = await fetch('/api/page?doc=' + encodeURIComponent(doc));
      p = await r.json();
      if (!r.ok) throw new Error(p.error || r.status);
    } catch (e) {
      if (n !== showSeq) return;
      loading = false;
      return toast(`開けませんでした：${doc || 'フォルダ全体'} — ${e?.message || e}`);
    }
    if (n !== showSeq) return; // 待つ間に別のファイルが選ばれた
    loading = false;
    if (p.doc == null) return location.reload(); // 開けるファイルが無くなった
    const same = p.doc === DOC;
    ys.set(curEntry, scrollY);
    if (entry != null) curEntry = entry;
    else if (!same) {
      curEntry = Date.now();
      history.pushState({ doc: p.doc, entry: curEntry }, '', urlOf(p.doc, p.doc === doc ? hash : ''));
    }
    const back = entry != null ? ys.get(entry) : undefined;
    swap(p);
    if (back != null) settle(() => scrollTo(0, back));
    else if (hash && p.doc === doc) settle(() => jumpToHash(hash, 'auto'));
    else if (!same) scrollTo(0, 0);
    reopenComposer();
  }

  /** 開いているファイルが外部で変わったとき。読んでいる位置を保ったまま本文を差し替える */
  async function refreshDoc() {
    if (loading) return;
    const n = ++showSeq;
    loading = true;
    let p = null;
    try {
      const r = await fetch(q('/api/page'));
      if (r.ok) p = await r.json();
    } catch (e) {
      console.warn('本文を読み直せませんでした', e); // 次の確認でまた試す
    }
    if (n !== showSeq) return; // 待つ間に別のファイルが選ばれた
    loading = false;
    if (!p) return;
    if (p.doc !== DOC) return location.reload(); // 開いていたファイルが消えた。既定のファイルを開き直す
    if (lightboxOpen()) { reloadPending = true; return; }
    const at = readingAt();
    swap(p);
    keepReading(at);
    reopenComposer();
  }

  /** いま画面の上端で読んでいる段落。本文が変わっても同じ段落に戻せるよう、中身と位置を控える */
  const blkText = (el) => $('.blk-body', el)?.textContent ?? '';
  function readingAt() {
    const idx = blocks.findIndex((el) => el.getBoundingClientRect().bottom > 52);
    return idx < 0 ? { y: scrollY } : { y: scrollY, idx, text: blkText(blocks[idx]), top: blocks[idx].getBoundingClientRect().top };
  }
  function keepReading(at) {
    if (at.y === 0) return scrollTo(0, 0);
    if (at.idx == null) return scrollTo(0, at.y);
    // 中身が同じ段落のうち、元の番号に近いもの。無ければ（その段落が直された）同じ番号
    let hit = -1;
    blocks.forEach((el, i) => {
      if (blkText(el) === at.text && (hit < 0 || Math.abs(i - at.idx) < Math.abs(hit - at.idx))) hit = i;
    });
    const el = blocks[hit < 0 ? Math.min(at.idx, blocks.length - 1) : hit];
    if (!el) return;
    scrollTo(0, scrollY + el.getBoundingClientRect().top - at.top);
  }

  /** 本文と指摘を差し替える。await を挟まず一度に入れ替える */
  function swap(p) {
    const same = p.doc === DOC;
    settle(null);
    reloadPending = false;
    closeLightbox();
    closeMenu();
    hideSelBtn();
    if (!composer.hidden) hideComposer();
    gen++;
    version = null;
    lastJson = '';
    composing = false;
    if (!same) {
      DOC = p.doc;
      IS_FOLDER = DOC === '';
      document.body.dataset.doc = DOC;
      document.title = `レビュー — ${p.title}`;
      $('#cur').textContent = DOC;
      dlg.hidden = true;
      editing = savedEditing();
      editSnap = null;
      editErr = '';
      aiMode = savedAiMode();
      aiErr = '';
      origOpen.clear();
      lastSumHtml = null;
      filter = 'open';
      aiFilter = 'proposed';
      $$('#pane-cmts > .tabs button').forEach((b) => b.classList.toggle('on', b.dataset.f === filter));
      $('#side').scrollTop = 0;
      $('#outline').scrollTop = 0;
      openParents();
    }
    $('#doc').innerHTML = p.html;
    blocks = $$('.blk');
    setupDoc();
    applyState(p.state);
    if (!same) revealCurrent();
    pullDocs();
  }

  /* 履歴。「戻る」「進む」でも本文だけを差し替え、読んでいた位置に戻す */
  const ys = new Map(); // 履歴の番号 -> スクロール位置
  let curEntry = history.state?.entry ?? Date.now();
  const urlOf = (doc, hash = '') => `${location.pathname}?doc=${encodeURIComponent(doc)}${hash}`;
  history.replaceState({ doc: DOC, entry: curEntry }, '');
  // 位置はここで戻す（ブラウザ任せだと、差し替わる前の本文に対して動かしてしまう）。F5 のときはブラウザに任せる
  history.scrollRestoration = 'manual';
  addEventListener('pagehide', () => { history.scrollRestoration = 'auto'; });
  addEventListener('pageshow', () => { history.scrollRestoration = 'manual'; });
  addEventListener('popstate', (e) => {
    if (e.state?.doc == null) return;
    showDoc(e.state.doc, { hash: location.hash, entry: e.state.entry });
  });

  // ツリー・本文・提案の「関連する箇所」のリンク。Ctrl+クリックなど、別に開く操作はブラウザに任せる
  document.addEventListener('click', (e) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a[href^="/?doc="]');
    if (!a || a.target) return;
    e.preventDefault();
    const url = new URL(a.getAttribute('href'), location.origin);
    showDoc(url.searchParams.get('doc'), { hash: url.hash });
  }, true);

  /* ---------- 拡大表示 ----------
   * Mermaid の図と画像を大きく見る。図は SVG（ベクタ）なので何倍でも綺麗に伸びる。
   * 開いたときは画面に合わせ、そこからホイール／キー／ボタンで拡大縮小、ドラッグで移動する。 */
  const lb = $('#lb');
  const lbStage = $('#lb-stage');
  const lbCanvas = $('#lb-canvas');
  const LB_MIN = 0.1, LB_MAX = 8;

  let lbScale = 1, lbX = 0, lbY = 0;
  let lbNat = { w: 0, h: 0 };
  let lbVector = false; // SVG かどうか。ラスタ画像は等倍より上に伸ばしても粗くなるだけ
  let lbFocusBack = null;

  function lbApply() {
    // 左上を画面の中央に置いているので、自分の大きさの半分だけ戻してから動かす
    lbCanvas.style.transform = `translate(calc(-50% + ${lbX}px), calc(-50% + ${lbY}px)) scale(${lbScale})`;
    $('#lb-zoom').textContent = Math.round(lbScale * 100) + '%';
  }

  /** 画面に収まる倍率に戻す */
  function lbFit(retry = 0) {
    const pad = 56;
    const sw = lbStage.clientWidth - pad;
    const sh = lbStage.clientHeight - pad;

    // まだ大きさが確定していない（描画直後・タブが裏など）と、下限に張り付いてしまう。
    // 等倍で出しておき、大きさが分かったら測り直す
    if (sw <= 0 || sh <= 0) {
      lbScale = 1;
      lbX = lbY = 0;
      lbApply();
      if (retry < 20) requestAnimationFrame(() => lbFit(retry + 1));
      return;
    }

    let fit = lbNat.w && lbNat.h ? Math.min(sw / lbNat.w, sh / lbNat.h) : 1;
    // SVG は伸ばしても綺麗なので画面いっぱいに。画像は等倍で止める（それ以上は粗くなるだけ）
    if (!lbVector) fit = Math.min(fit, 1);
    lbScale = Math.min(Math.max(fit, LB_MIN), LB_MAX);
    lbX = lbY = 0;
    lbApply();
  }

  /** 倍率を変える。at（ステージ中心からのずれ）を渡すと、その点を動かさないまま拡大する */
  function lbZoom(factor, at) {
    const next = Math.min(Math.max(lbScale * factor, LB_MIN), LB_MAX);
    if (next === lbScale) return;
    if (at) {
      // カーソルの下にある点を固定する: p = (at - offset) / scale を保つ
      lbX = at.x - ((at.x - lbX) / lbScale) * next;
      lbY = at.y - ((at.y - lbY) / lbScale) * next;
    }
    lbScale = next;
    lbApply();
  }

  function openLightbox(node, title) {
    // 元の要素は触らない。複製を入れて、拡大はこちらだけで行う
    const clone = node.cloneNode(true);
    lbVector = clone.tagName.toLowerCase() === 'svg';
    if (lbVector) {
      const vb = (node.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
      const r = node.getBoundingClientRect();
      lbNat = {
        w: vb.length === 4 && vb[2] ? vb[2] : r.width,
        h: vb.length === 4 && vb[3] ? vb[3] : r.height,
      };
      // 属性の width/height が残ると倍率と二重にかかるので、寸法は style で決め直す
      clone.removeAttribute('width');
      clone.removeAttribute('height');
      clone.style.width = lbNat.w + 'px';
      clone.style.height = lbNat.h + 'px';
    } else {
      const r = node.getBoundingClientRect();
      lbNat = { w: node.naturalWidth || r.width, h: node.naturalHeight || r.height };
      clone.style.width = lbNat.w + 'px';
      clone.style.height = lbNat.h + 'px';
      clone.removeAttribute('class'); // 本文用のクラス（角丸・影など）は持ち込まない
    }

    lbCanvas.replaceChildren(clone);
    $('#lb-title').textContent = title || '';
    lb.hidden = false;
    document.body.classList.add('lb-on'); // 背後の本文をスクロールさせない
    hideSelBtn();
    lbFocusBack = document.activeElement;
    $('#lb-close').focus();
    lbFit();
  }

  function closeLightbox() {
    if (lb.hidden) return;
    lb.hidden = true;
    document.body.classList.remove('lb-on');
    lbCanvas.replaceChildren();
    if (lbFocusBack?.focus) lbFocusBack.focus();
    lbFocusBack = null;
    // 開いている間に MD が変わっていたら、ここで初めて差し替える
    if (reloadPending) { reloadPending = false; refreshDoc(); }
  }

  /* 本文のクリックから開く。Mermaid の枠は後から作られるので、#doc に委譲しておく */
  $('#doc').addEventListener('click', (e) => {
    const svg = e.target.closest?.('.mmd-view svg');
    if (svg) return openLightbox(svg, 'Mermaid');
    const img = e.target.closest?.('img');
    if (img && $('#doc').contains(img)) return openLightbox(img, img.alt || img.getAttribute('src') || '画像');
  });

  $('#lb-close').addEventListener('click', closeLightbox);
  // lbFit は第1引数に再試行回数を取るので、イベントをそのまま渡さないよう包む
  $('#lb-fit').addEventListener('click', () => lbFit());
  $('#lb-in').addEventListener('click', () => lbZoom(1.25));
  $('#lb-out').addEventListener('click', () => lbZoom(1 / 1.25));

  lbStage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = lbStage.getBoundingClientRect();
    const at = { x: e.clientX - (r.left + r.width / 2), y: e.clientY - (r.top + r.height / 2) };
    lbZoom(e.deltaY < 0 ? 1.12 : 1 / 1.12, at);
  }, { passive: false });

  /* ドラッグで移動。動かさずに離したときだけ「背景クリックで閉じる」とみなす */
  let lbDrag = null;
  lbStage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    lbDrag = { x: e.clientX, y: e.clientY, ox: lbX, oy: lbY, moved: false, onCanvas: !!e.target.closest('#lb-canvas') };
    lbStage.setPointerCapture(e.pointerId);
    lbStage.classList.add('grabbing');
  });
  lbStage.addEventListener('pointermove', (e) => {
    if (!lbDrag) return;
    const dx = e.clientX - lbDrag.x, dy = e.clientY - lbDrag.y;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) lbDrag.moved = true;
    lbX = lbDrag.ox + dx;
    lbY = lbDrag.oy + dy;
    lbApply();
  });
  lbStage.addEventListener('pointerup', () => {
    const d = lbDrag;
    lbDrag = null;
    lbStage.classList.remove('grabbing');
    if (d && !d.moved && !d.onCanvas) closeLightbox(); // 何もない所をクリックしたら閉じる
  });
  lbStage.addEventListener('dblclick', () => lbFit());

  document.addEventListener('keydown', (e) => {
    if (lb.hidden) return;
    if (e.key === 'Escape') return closeLightbox();
    if (e.key === '0') return lbFit();
    if (e.key === '+' || e.key === '=') { e.preventDefault(); return lbZoom(1.25); }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); return lbZoom(1 / 1.25); }
  });

  addEventListener('resize', () => { if (!lb.hidden) lbFit(); });

  /* ---------- Mermaid ----------
   * ```mermaid のコードブロックを図にする。
   *
   * 指摘の紐づけには影響しない。アンカーは MD の原文からサーバ側で作っており、
   * コードブロックは 1 ブロック = 1 section なので、section の中身を差し替えても
   * ブロックの並びは変わらない。
   *
   * 原文は捨てずに持っておき、トグルで戻せるようにする。
   * SVG の中の文字は素直に選択できないので、フレーズ単位の指摘はコード表示で書く。 */
  function mermaidTargets() {
    return $$('.blk[data-type="code"] code').filter((c) => /\blanguage-mermaid\b/.test(c.className));
  }

  /** 図 / コードの切り替えを組む。pre は消さずに隠すだけ（ハイライトを効かせるため） */
  function wrapDiagram(pre, svg, errMsg) {
    const box = document.createElement('div');
    box.className = 'mmd' + (errMsg ? ' mmd-bad' : '');
    box.innerHTML =
      `<div class="mmd-bar">` +
      `<span class="mmd-tag">${errMsg ? '⚠ Mermaid 構文エラー' : 'Mermaid'}</span>` +
      `<span class="mmd-acts">` +
      // クリックで開けることに気づけないので、ボタンも出す
      (svg ? `<button class="mmd-zoom" type="button" title="大きく見る">拡大</button>` : '') +
      `<button class="mmd-toggle" type="button"></button></span></div>` +
      (errMsg ? `<div class="mmd-err"></div>` : '') +
      `<div class="mmd-view"></div>`;
    if (errMsg) $('.mmd-err', box).textContent = errMsg;
    if (svg) $('.mmd-view', box).innerHTML = svg;
    $('.mmd-zoom', box)?.addEventListener('click', () => {
      const el = $('.mmd-view svg', box);
      if (el) openLightbox(el, 'Mermaid');
    });

    pre.replaceWith(box);
    $('.mmd-view', box).after(pre); // 原文はトグル用に残す

    // エラーなら最初からコードを見せる（黙って隠すと直せない）
    let showCode = !!errMsg;
    const apply = () => {
      box.classList.toggle('show-code', showCode);
      pre.hidden = !showCode;
      const view = $('.mmd-view', box);
      if (view) view.hidden = showCode || !svg;
      $('.mmd-toggle', box).textContent = showCode ? (svg ? '図を見る' : '図は出せません') : 'コードを見る';
      $('.mmd-toggle', box).disabled = showCode && !svg;
    };
    $('.mmd-toggle', box).addEventListener('click', () => {
      showCode = !showCode;
      apply();
      render(); // コードに戻したとき、引用のハイライトを塗り直す
    });
    apply();
  }

  let mermaidQueue = Promise.resolve();
  /** 前のファイルの図を描いている途中かもしれないので、順番に並べる（mermaid は同時実行に弱い） */
  function queueMermaid() {
    const g = gen;
    mermaidQueue = mermaidQueue.then(() => (g === gen ? renderMermaid(g) : null)).catch((e) => console.warn(e));
  }

  async function renderMermaid(g) {
    const targets = mermaidTargets();
    if (!targets.length) return;

    const src = document.body.dataset.mermaid;
    if (!src) {
      // 未インストール。図は出せないが、何が起きているかは伝える
      for (const code of targets) {
        wrapDiagram(code.closest('pre'), null, 'mermaid が見つかりません（スキルの scripts/vendor/mermaid がありません）。');
      }
      return;
    }

    let mermaid;
    try {
      mermaid = (await import(src)).default;
      mermaid.initialize({
        startOnLoad: false,
        suppressErrorRendering: true, // 失敗時の描画は自前で出す
        theme: 'base',
        themeVariables: {
          background: '#ffffff',
          primaryColor: '#F4F3EE',
          primaryBorderColor: '#1E2761',
          primaryTextColor: '#24263A',
          secondaryColor: '#FDF0D8',
          tertiaryColor: '#fff',
          lineColor: '#6B6F80',
          fontFamily: '"Yu Gothic UI","Hiragino Sans","Noto Sans JP",system-ui,sans-serif',
          fontSize: '14px',
        },
      });
    } catch (e) {
      for (const code of targets) {
        wrapDiagram(code.closest('pre'), null, `mermaid を読み込めませんでした: ${e.message}`);
      }
      return;
    }

    // mermaid は同時実行に弱いので 1 枚ずつ
    for (const [i, code] of targets.entries()) {
      if (g !== gen) return; // 本文が差し替わった。残りは描かない
      const pre = code.closest('pre');
      if (!pre) continue;
      const text = code.textContent;
      try {
        const { svg } = await mermaid.render(`mmd-${Date.now().toString(36)}-${i}`, text);
        wrapDiagram(pre, svg, null);
      } catch (e) {
        // 構文エラーは握り潰さない。原文と併せて出す
        wrapDiagram(pre, null, String(e?.message || e).trim());
      }
    }
  }

  /* ---------- PDF出力 ----------
   * 印刷画面に本文だけを出す（何を隠すかは review.css の @media print）。
   * 保存ファイル名の初期値は document.title になるので、印刷中だけ MD 名にする */
  $('#pdf-btn').addEventListener('click', () => {
    const title = document.title;
    document.title = DOC.split('/').pop().replace(/\.md$/i, '');
    window.addEventListener('afterprint', () => { document.title = title; }, { once: true });
    window.print();
  });

  /** 既定のアプリで開く（Word・Excel・draw.io など） */
  async function openExternal(rel) {
    const r = await fetch('/api/open?doc=' + encodeURIComponent(rel), { method: 'POST' });
    if (!r.ok) alert((await r.json().catch(() => ({}))).error || '開けませんでした');
  }

  /** 本文を出した（差し替えた）あとの組み立て */
  function setupDoc() {
    const hint = $('.bar .hint');
    const add = $('#doc-add');
    hint.textContent = defaults.hint;
    add.textContent = IS_FOLDER ? '＋ このフォルダ全体に指摘' : defaults.add;
    add.title = IS_FOLDER ? '特定のファイルではなく、このフォルダ全体への指摘を書く（資料の揃え方・足りない資料など）' : defaults.addTitle;
    add.hidden = false;
    // 画像・Office などには段落が無いので、段落・語句への指摘の案内は出さない
    if ($('#doc .img-file')) hint.textContent = '画像への指摘：右の「＋ このファイル全体に指摘」';
    if (IS_FOLDER) {
      // 開いたフォルダ全体（仕様書 §13）
      hint.textContent = 'フォルダ全体への指摘：右の「＋ このフォルダ全体に指摘」';
    } else if ($('#doc .other-file')) {
      // 表に無いファイル（「すべて表示」で出たもの）は指摘を書けない。エクスプローラーで場所を開くだけ
      hint.textContent = 'このファイルには指摘を書けません';
      add.hidden = true;
      $('#reveal').addEventListener('click', async () => {
        const r = await fetch('/api/reveal?doc=' + encodeURIComponent(DOC), { method: 'POST' });
        if (!r.ok) alert((await r.json().catch(() => ({}))).error || '開けませんでした');
      });
    } else if ($('#doc .ext-file')) {
      hint.textContent = 'Office などへの指摘：右の「＋ このファイル全体に指摘」';
      $('#ext-open').addEventListener('click', () => openExternal(DOC));
    }
    wrapTables();
    bindBlocks();
    buildOutline();
    queueMermaid(); // 図の描画は本文表示を待たせない（失敗してもレビューは動く）
  }

  setupDoc();
  if (location.hash) settle(() => jumpToHash(location.hash, 'auto'));
  pull().catch(() => {}).then(reopenComposer);
  setInterval(() => pull().catch(() => {}), 2500);
  // アプリが変更を知ったときに呼ぶ（待たずに反映する）
  window.mdReviewPull = () => pull().catch(() => {});
})();
