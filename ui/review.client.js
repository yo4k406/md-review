(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const DOC = document.body.dataset.doc;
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
  let filter = 'open';
  let version = null;
  let pending = null; // {blockIndex, quote} か、ファイル全体なら {scope: 'doc'}
  let draftId = null; // いま開いている入力欄の下書きキー

  /* ---------- 書きかけの保持 ----------
   * 閉じても文面は捨てず、同じ場所で開き直したら戻す。
   * sessionStorage なのでタブを閉じれば消える（サーバを止めたら破棄でよい、という前提） */
  const DRAFTS = 'mdreview.drafts';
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
  const EDITING = 'mdreview.editing';
  const COMPOSER = 'mdreview.composer';
  const editKey = (id) => [DOC, 'edit', id].join('\u0000');
  let editing = (() => {
    const [doc, id] = (sessionStorage.getItem(EDITING) || '').split('\u0000');
    return doc === DOC && id ? id : null;
  })();

  const blocks = $$('.blk');
  const composer = $('#composer');

  /* ---------- 取得と描画 ---------- */
  let reloadPending = false; // 拡大表示中に版が変わったら、閉じるまでリロードを待つ

  // 宣言より前（pull やキー操作）から見るので、巻き上げされる関数宣言にしておく
  function lightboxOpen() { return !$('#lb').hidden; }

  async function pull() {
    const s = await api('/api/state');
    if (version !== null && s.version !== version) {
      // MD か指摘が外部で変わった。拡大表示を開いている最中に消すと作業を中断させるので待つ
      if (lightboxOpen()) { reloadPending = true; return; }
      return location.reload();
    }
    if (!Array.isArray(s.comments)) return; // 答えられなかった。次の確認で取り直す
    version = s.version;
    comments = s.comments;
    if (editing && !editSnap) {
      // 読み直し直後。指摘がファイルから消えていても、書きかけがあればカードを出して文を残す
      editSnap = comments.find((c) => c.id === editing)
        || (readDrafts()[editKey(editing)] ? { id: editing, body: '', quote: null, status: 'open', reply: null, blockIndex: null, match: { how: 'doc' } } : null);
      if (!editSnap) setEditing(null);
    }
    // 編集中は、中身が変わったときだけ作り直す（毎回作り直すと入力中の変換が切れる）。
    // 変換の途中なら次の確認まで待つ
    const json = JSON.stringify(comments);
    if (!editing || (json !== lastJson && !composing)) { render(); lastJson = json; }
    pullDocs();
  }
  let lastJson = '';
  let composing = false;
  let editSnap = null; // 編集を始めたときの指摘（ファイルから消えてもカードを出し続けるため）
  let editErr = ''; // 編集の保存に失敗したときのメッセージ

  function render() {
    const orphans = comments.filter((c) => c.match.how === 'orphan');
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
    if (editing && !comments.some((c) => c.id === editing && (shown.includes(c) || c.match.how === 'orphan'))) {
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
      `このファイル 未対応 <b>${o}</b> / 全 ${comments.length}` +
      (orphans.length ? ` <span class="how orphan">孤立 ${orphans.length}</span>` : '');

    bindCards();
    markDrafts();
    const ta = editing && $('.cmt.editing textarea');
    if (ta && keep) {
      ta.scrollTop = keep.top;
      if (keep.focus) { ta.focus(); ta.setSelectionRange(keep.s, keep.e); }
    } else if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } // 編集を始めたとき
  }

  function card(c) {
    const how = { exact: '', neighbor: '前後から復元', fuzzy: '類似で追従', orphan: '紐づけ切れ', doc: 'ファイル全体' }[c.match.how];
    return `<div class="cmt ${c.status}${c.id === editing ? ' editing' : ''}" data-id="${c.id}" data-blk="${c.blockIndex ?? ''}">
      <div class="meta"><span>${c.id}</span>${how ? `<span class="how ${c.match.how}">${how}</span>` : ''}</div>
      ${c.quote ? `<div class="quote">${esc(c.quote)}</div>` : ''}
      ${c.id === editing ? editBox(c) : `<div class="txt">${esc(c.body)}</div>`}
      ${c.reply ? `<div class="reply">↩ ${esc(c.reply)}</div>` : ''}
      ${c.id === editing ? '' : `<div class="acts">
        ${c.status !== 'applied' ? '<button data-a="applied">対応済</button>' : ''}
        ${c.status !== 'open' ? '<button data-a="open">戻す</button>' : ''}
        ${c.status !== 'wontfix' ? '<button data-a="wontfix">見送り</button>' : ''}
        <button data-a="edit">編集</button>
        <button data-a="delete">削除</button>
      </div>`}
    </div>`;
  }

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
      const r = await change(`/api/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ body }) });
      savingEdit = false;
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
  const openDirs = new Set(JSON.parse(localStorage.getItem('mdreview.openDirs') || '[]'));
  const saveDirs = () => localStorage.setItem('mdreview.openDirs', JSON.stringify([...openDirs]));

  // 今いるファイルの親は開いておく（閉じたままだと居場所が分からない）。
  // 以降は openDirs だけを見るので、ユーザーが畳んだら畳んだままになる
  (() => {
    let path = '';
    for (const seg of DOC.split('/').slice(0, -1)) {
      path = path ? path + '/' + seg : seg;
      openDirs.add(path);
    }
    saveDirs();
  })();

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
  function sumOpen(node) {
    let n = node.files.reduce((a, f) => a + f.open, 0);
    for (const child of node.dirs.values()) n += sumOpen(child);
    return n;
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
      html += `<a class="nav-item ${f.kind === 'other' ? 'other' : ''} ${f.rel === DOC ? 'on' : ''}" href="/?doc=${encodeURIComponent(f.rel)}"
        style="${pad}">${ico}<span class="nm" title="${esc(f.rel)}">${esc(f.name)}</span>${badge}</a>`;
    }
    // 空のフォルダは後から足すので、名前順に並べ直す
    for (const [name, child] of [...node.dirs].sort((a, b) => a[0].localeCompare(b[0], 'ja'))) {
      const n = sumOpen(child);
      html += `<details class="nav-folder" data-path="${esc(child.path)}"${openDirs.has(child.path) ? ' open' : ''}>
        <summary style="padding-left:${depth * 12 + 6}px"><span class="ico ico-dir"></span><span class="nm" title="${esc(child.path)}">${esc(name)}</span>${
          n ? `<span class="n">${n}</span>` : ''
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
    // 狭い画面では一覧が本文に重なるので、選んだら畳んだ状態で開き直す
    if (innerWidth < 1000)
      $$('#doc-list .nav-item').forEach((a) =>
        a.addEventListener('click', () => localStorage.setItem('mdreview.navHidden', '1'))
      );
  }

  let docsHtml = null; // 直前のツリーHTML。同じなら描き直さない（scrollTop が 0 に戻るため）

  /* 「すべて表示」：表に無い拡張子のファイルと空のフォルダも出す。アプリではフォルダごとに覚える */
  let showAll = localStorage.getItem('mdreview.showAll') === '1';
  $('#show-all').checked = showAll;
  $('#show-all').addEventListener('change', (e) => {
    showAll = e.target.checked;
    showAll ? localStorage.setItem('mdreview.showAll', '1') : localStorage.removeItem('mdreview.showAll');
    pullDocs();
  });

  async function pullDocs() {
    const { docs, dirs = [], truncated, limit } = await (await fetch('/api/docs' + (showAll ? '?all=1' : ''))).json();
    const trunc = $('#nav-trunc');
    trunc.hidden = !truncated;
    if (truncated) trunc.textContent = `ファイルが多いため、最初の ${limit} 件だけ表示しています`;
    const html = treeHtml(buildTree(docs, dirs)) || '<p class="empty">該当なし</p>';
    if (html !== docsHtml) {
      docsHtml = html;
      const box = $('#doc-list');
      const top = box.scrollTop; // 件数が変わったときもスクロール位置は保つ
      box.innerHTML = html;
      box.scrollTop = top;
      bindTree();
    }
    const totalOpen = docs.reduce((a, d) => a + d.open, 0);
    const files = docs.filter((d) => d.open > 0).length;
    $('#nav-total').textContent = totalOpen
      ? `未対応 ${totalOpen} 件 / ${files} ファイル（全 ${docs.length}）`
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
    localStorage.setItem(`mdreview.${which}Hidden`, hidden ? '1' : '0');
    syncHandles();
    return hidden;
  }
  for (const which of ['nav', 'side']) {
    const pref = localStorage.getItem(`mdreview.${which}Hidden`);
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

  function closeComposer() {
    writeDraft(draftId, $('#composer-body').value.trim()); // 閉じても文面は捨てない
    sessionStorage.removeItem(COMPOSER);
    draftId = null;
    composer.hidden = true;
    $('#composer-err').hidden = true;
    $$('.blk.sel').forEach((el) => el.classList.remove('sel'));
    pending = null;
    markDrafts();
  }

  let saving = false;
  async function save() {
    const body = $('#composer-body').value.trim();
    if (!body || !pending) return closeComposer();
    if (saving) return; // キーの押しっぱなしで二重に送らない
    saving = true;
    const r = await change('/api/comments', { method: 'POST', body: JSON.stringify({ ...pending, body }) });
    saving = false;
    if (!r.ok) {
      showComposerErr(`${r.error} ${SAVE_HINT}`); // 閉じない。文面は下書きに残っている
      return;
    }
    writeDraft(draftId, ''); // 保存できたら下書きは要らない
    draftId = null;
    closeComposer();
    pull();
  }

  /* ---------- イベント ---------- */
  $('#doc-add').addEventListener('click', (e) => {
    e.stopPropagation();
    openComposer('doc', null, e.currentTarget.getBoundingClientRect());
  });
  blocks.forEach((el, idx) => {
    $('.blk-add', el).addEventListener('click', (e) => {
      e.stopPropagation();
      openComposer(idx, null, el.getBoundingClientRect());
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
  // 打っている途中で画面が自動リロードされても消えないよう、都度控える
  $('#composer-body').addEventListener('input', () => writeDraft(draftId, $('#composer-body').value.trim()));
  $('#composer-body').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) save();
    if (e.key === 'Escape' && !e.isComposing) closeComposer();
  });

  $$('.tabs button').forEach((b) =>
    b.addEventListener('click', () => {
      $$('.tabs button').forEach((x) => x.classList.remove('on'));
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
      if (ta) {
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
      $$('.acts button', el).forEach((b) =>
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          const id = el.dataset.id;
          if (b.dataset.a === 'edit') { setEditing(id); return render(); }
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
  function toast(msg) {
    const t = document.createElement('div');
    t.className = 'toast';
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
  $$('#doc table').forEach((t) => {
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
  const savedW = Number(localStorage.getItem('mdreview.navW'));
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
      if (w) localStorage.setItem('mdreview.navW', String(w));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
  $('#nav-resizer').addEventListener('dblclick', () => {
    localStorage.setItem('mdreview.navW', String(applyNavW(NAVW)));
  });

  /* ---------- ツリーの高さ（見出し欄との境目をドラッグ） ----------
   * 既定は中身の分だけ（height: auto）。ドラッグするとその高さで固定する */
  const treeH = Number(localStorage.getItem('mdreview.treeH'));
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
      if (h) localStorage.setItem('mdreview.treeH', String(h));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
  $('#nav-split').addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty('--treeh'); // 中身の分だけに戻す
    localStorage.removeItem('mdreview.treeH');
  });

  /* ---------- 見出しナビ ---------- */
  const outline = []; // {blk, idx}

  function buildOutline() {
    const html = [];
    blocks.forEach((blk, idx) => {
      const h = blk.querySelector('.blk-body > h1, .blk-body > h2, .blk-body > h3, .blk-body > h4');
      if (!h) return;
      const text = h.textContent.trim();
      html.push(`<a class="ol-item lv${h.tagName[1]}" data-idx="${idx}" title="${esc(text)}">${esc(text)}</a>`);
      outline.push({ blk, idx });
    });
    if (!html.length) return; // 見出しがないファイルでは欄ごと出さない
    $('#outline-doc').textContent = DOC.split('/').pop();
    $('#outline-doc').title = DOC;
    $('#outline').hidden = false;
    $('#nav-split').hidden = false;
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
   * 別ファイルへのリンクはサーバ側で /?doc=... に書き換えてあるので素直に飛ぶ。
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
    // 外部で MD が変わってリロードされても同じ位置に戻れるよう URL に残す。
    // 履歴は増やさない — 「戻る」でファイル一覧まで遡られると読んでいた位置を失う
    history.replaceState(null, '', location.pathname + location.search + hash);
  });

  /* 別ファイルの見出しに飛んできた場合（/?doc=x.md#見出し）。
   * 読み込み直後は mermaid の描画や画像の読み込みでページの高さが動き、
   * 一度合わせただけでは位置がずれる。落ち着くまで何度か合わせ直す。
   * ただし自分でスクロールし始めたら手を引く（読んでいる位置を奪わない）。 */
  if (location.hash) {
    let handsOff = false;
    const settle = () => { if (!handsOff) jumpToHash(location.hash, 'auto'); };
    for (const ev of ['wheel', 'touchstart', 'keydown']) {
      addEventListener(ev, () => { handsOff = true; }, { passive: true, once: true });
    }
    requestAnimationFrame(() => jumpToHash(location.hash, 'auto'));
    addEventListener('load', settle);
    for (const t of [400, 1200, 2500]) setTimeout(settle, t);
  }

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
    // 開いている間に MD が変わっていたら、ここで初めて読み直す
    if (reloadPending) location.reload();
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

  async function renderMermaid() {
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

  // 画像・Office などには段落が無いので、段落・語句への指摘の案内は出さない
  if ($('#doc .img-file')) $('.bar .hint').textContent = '画像への指摘：右の「＋ このファイル全体に指摘」';
  if ($('#doc .other-file')) {
    // 表に無いファイル（「すべて表示」で出たもの）は指摘を書けない。エクスプローラーで場所を開くだけ
    $('.bar .hint').textContent = 'このファイルには指摘を書けません';
    $('#doc-add').hidden = true;
    $('#reveal').addEventListener('click', async () => {
      const r = await fetch('/api/reveal?doc=' + encodeURIComponent(DOC), { method: 'POST' });
      if (!r.ok) alert((await r.json().catch(() => ({}))).error || '開けませんでした');
    });
  } else if ($('#doc .ext-file')) {
    $('.bar .hint').textContent = 'Office などへの指摘：右の「＋ このファイル全体に指摘」';
    $('#ext-open').addEventListener('click', () => openExternal(DOC));
  }

  buildOutline();
  pull().catch(() => {}).then(reopenComposer);
  setInterval(pull, 2500);
  // アプリが変更を知ったときに呼ぶ（待たずに反映する）
  window.mdReviewPull = () => pull().catch(() => {});
  renderMermaid(); // 図の描画は本文表示を待たせない（失敗してもレビューは動く）
})();
