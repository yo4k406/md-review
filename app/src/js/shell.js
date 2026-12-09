/**
 * シェル（アプリのいちばん外側のページ）。タブを管理する。
 * - タブは「スタート画面」か「レビュー（開いたフォルダ／MD 1つ）」のどちらか
 * - レビューのタブごとに TabStore（サーバ役）と iframe を1つずつ持つ。
 *   iframe の中のローダーが window.parent.mdr から自分の store を引き、/api を流してくる
 * - Rust からのファイル変更通知を、該当するタブの store に渡す
 */
import { TabStore } from './store.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const dialog = window.__TAURI__.dialog;
const win = window.__TAURI__.window.getCurrentWindow();
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Rust のタブ番号 -> TabStore。iframe の中のローダーが引く */
const stores = new Map();

/* レビュー画面のテンプレート。シェルで一度だけ読む。
 * iframe 側で読むと、読み込み中に iframe が遷移したとき fetch が中断されたまま終わらず、
 * それを待つ次のページがすべて止まる（実際に起きた）。失敗したら次の呼び出しで読み直す。 */
let tpl = null;
function templates() {
  tpl ??= Promise.all(['/ui/review.html', '/ui/review.css', '/ui/review.client.js'].map((p) => fetch(p).then((r) => r.text())))
    .then(([html, css, js]) => ({ html, css, js }))
    .catch((e) => { tpl = null; throw e; });
  return tpl;
}
templates();

/* ---------- タブの状態 ----------
 * tabs: 表示順。{ id, kind: 'start'|'dir'|'file', rust?, store?, name, path, el, frame? } */
const tabs = [];
let active = null;
let seq = 0;

const byId = (id) => tabs.find((t) => t.id === id);
const activeTab = () => byId(active);

function tabEl(t) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.dataset.id = t.id;
  el.dataset.kind = t.kind;
  el.setAttribute('role', 'tab');
  el.title = t.path || '';
  el.innerHTML = `<span class="ico"></span><span class="nm">${esc(t.name)}</span><span class="n" hidden></span><button class="x" title="閉じる（Ctrl+W）">×</button>`;
  el.querySelector('.x').addEventListener('click', (e) => { e.stopPropagation(); closeTab(t.id); });
  el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(t.id); } });
  el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); }); // 中クリックの自動スクロールを出さない
  bindReorder(el, t);
  return el;
}

/** 新しいスタート画面のタブ。既にあればそれに切り替える */
function newStartTab() {
  const existing = tabs.find((t) => t.kind === 'start');
  if (existing) return activate(existing.id);
  const t = { id: `s${++seq}`, kind: 'start', name: '新しいタブ', path: '' };
  t.el = tabEl(t);
  tabs.push(t);
  $('#tabs').append(t.el);
  activate(t.id);
}

/**
 * 対象を開く。同じ対象が既に開いていれば、そのタブに切り替えるだけ。
 * いまスタート画面のタブを見ていれば、それを置き換える。そうでなければ新しいタブにする。
 */
async function openTarget(path) {
  showError(null);
  let r;
  try {
    r = await invoke('open_target', { path });
  } catch (e) {
    showError(String(e));
    return null;
  }
  const same = tabs.find((t) => t.rust === r.tab);
  if (same) {
    activate(same.id);
    return same;
  }
  const store = new TabStore(r);
  stores.set(r.tab, store);
  if (!(await store.listDocs()).length) {
    stores.delete(r.tab);
    await invoke('close_target', { tab: r.tab }).catch(console.error);
    showError(`${r.root} に .md がありません`);
    return null;
  }

  const t = {
    id: `r${r.tab}`,
    kind: r.kind,
    rust: r.tab,
    store,
    name: r.kind === 'file' ? r.doc : r.root.split(/[\\/]/).filter(Boolean).pop() || r.root,
    path: r.kind === 'file' ? `${r.root}\\${r.doc}` : r.root,
  };
  t.el = tabEl(t);
  store.onCount = (n) => setBadge(t, n);

  const f = document.createElement('iframe');
  f.name = `tab-${r.tab}`; // ローダーは window.name で自分のタブを知る（iframe 内の移動でも保たれる）
  f.src = '/review.html';
  f.className = 'bg';
  $('#stage').append(f);
  t.frame = f;

  const cur = activeTab();
  if (cur?.kind === 'start') {
    // スタート画面のタブを置き換える（同じ位置に入れる）
    cur.el.replaceWith(t.el);
    tabs.splice(tabs.indexOf(cur), 1, t);
  } else {
    const at = cur ? tabs.indexOf(cur) + 1 : tabs.length; // 今のタブの右に開く
    tabs.splice(at, 0, t);
    $('#tabs').insertBefore(t.el, tabs[at + 1]?.el || null);
  }
  activate(t.id);
  return t;
}

function activate(id) {
  const t = byId(id);
  if (!t) return;
  active = id;
  for (const x of tabs) {
    x.el.classList.toggle('on', x.id === id);
    x.el.setAttribute('aria-selected', String(x.id === id));
    x.frame?.classList.toggle('bg', x.id !== id);
  }
  $('#start').hidden = t.kind !== 'start';
  if (t.kind !== 'start') showError(null);
  $('#open-parent').hidden = t.kind !== 'file';
  t.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (t.frame) t.frame.contentWindow?.focus();
  const title = t.kind === 'start' ? 'md-review' : `${t.name} — md-review`;
  document.title = title;
  win.setTitle(title).catch(() => {});
}

function setBadge(t, n) {
  const b = t.el.querySelector('.n');
  b.hidden = !n;
  b.textContent = n > 99 ? '99+' : String(n);
  b.title = `未対応 ${n} 件`;
}

/* ---------- 閉じる ---------- */
/** そのタブに書きかけの指摘があるか（ローダーがタブごとに分けて sessionStorage に置いている） */
function hasDrafts(t) {
  if (!t.rust) return false;
  try {
    return Object.values(JSON.parse(sessionStorage.getItem(`t${t.rust}:mdreview.drafts`) || '{}')).some(Boolean);
  } catch {
    return false;
  }
}

async function closeTab(id) {
  const t = byId(id);
  if (!t) return;
  if (hasDrafts(t)) {
    const ok = await dialog.ask(`「${t.name}」に書きかけの指摘があります。閉じると消えます。閉じますか？`, {
      title: 'md-review', kind: 'warning', okLabel: '閉じる', cancelLabel: 'やめる',
    });
    if (!ok) return;
  }
  const i = tabs.indexOf(t);
  tabs.splice(i, 1);
  t.el.remove();
  t.frame?.remove();
  if (t.rust) {
    stores.delete(t.rust);
    sessionStorage.removeItem(`t${t.rust}:mdreview.drafts`); // 書きかけはタブと一緒に捨てる
    await invoke('close_target', { tab: t.rust }).catch(console.error);
  }
  if (!tabs.length) return newStartTab();
  if (active === id) activate((tabs[i] || tabs[i - 1]).id);
}

/* アプリの終了。書きかけがあれば確かめる */
win.onCloseRequested(async (ev) => {
  const dirty = tabs.filter(hasDrafts);
  if (!dirty.length) return;
  ev.preventDefault(); // await より前に止める
  const ok = await dialog.ask(
    `書きかけの指摘があります（${dirty.map((t) => t.name).join('、')}）。終了すると消えます。終了しますか？`,
    { title: 'md-review', kind: 'warning', okLabel: '終了する', cancelLabel: 'やめる' }
  );
  if (ok) await win.destroy();
});

/* ---------- エラー ---------- */
let barErrorTimer = null;
/** 開けなかった理由を出す。スタート画面ならその中に、レビューのタブを見ていればヘッダーに */
function showError(msg) {
  const start = $('#start-error');
  const bar = $('#bar-error');
  clearTimeout(barErrorTimer);
  if (!msg) {
    start.hidden = bar.hidden = true;
    return;
  }
  if (activeTab()?.kind === 'start' || !activeTab()) {
    start.textContent = msg;
    start.hidden = false;
  } else {
    bar.textContent = msg.split('\n')[0];
    bar.title = msg;
    bar.hidden = false;
    barErrorTimer = setTimeout(() => (bar.hidden = true), 10000);
  }
}

/* ---------- 開く ---------- */
async function pick(kind) {
  const path = await dialog.open(
    kind === 'dir'
      ? { directory: true, title: 'レビューするフォルダを開く' }
      : { title: 'レビューする MD ファイルを開く', multiple: true, filters: [{ name: 'Markdown', extensions: ['md'] }] }
  );
  if (!path) return;
  for (const p of [].concat(path)) await openTarget(p);
}

/** 複数を順に開く（ドロップ・起動時の引数・2つ目の起動から） */
async function openAll(paths) {
  for (const p of paths) await openTarget(p);
}

$('#open-dir').onclick = $('#start-dir').onclick = () => pick('dir');
$('#open-file').onclick = $('#start-file').onclick = () => pick('file');
$('#new-tab').onclick = () => newStartTab();
$('#open-parent').onclick = () => {
  const t = activeTab();
  if (t?.kind === 'file') openTarget(t.store.root);
};
$('#tabs').addEventListener('wheel', (e) => { $('#tabs').scrollLeft += e.deltaY; }, { passive: true });

/* ---------- キー操作 ----------
 * iframe にフォーカスがあるときはローダーがここへ回してくる。処理したら true */
function shortcut(e) {
  if (!e.ctrlKey || e.altKey || e.metaKey) return false;
  const k = e.key.toLowerCase();
  const i = tabs.indexOf(activeTab());
  if (k === 'o') { pick(e.shiftKey ? 'dir' : 'file'); return true; }
  if (k === 't' && !e.shiftKey) { newStartTab(); return true; }
  if (k === 'w' && !e.shiftKey) { if (active) closeTab(active); return true; }
  if (e.key === 'Tab') {
    if (tabs.length > 1) activate(tabs[(i + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length].id);
    return true;
  }
  if (/^[1-9]$/.test(e.key) && !e.shiftKey) {
    const n = Number(e.key);
    const t = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
    if (t) activate(t.id);
    return true;
  }
  return false;
}
addEventListener('keydown', (e) => { if (shortcut(e)) e.preventDefault(); });

/* ---------- タブの並べ替え ----------
 * HTML5 の drag & drop は、Tauri のファイルドロップ（dragDropEnabled）と取り合いになって動かないので、
 * ポインタで自前に動かす。5px 動くまではクリック扱い */
function bindReorder(el, t) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.x')) return;
    const x0 = e.clientX;
    let dragging = false;
    // setPointerCapture は使わない。つかんだ要素を DOM 上で動かすとキャプチャが外れ、
    // 以後のイベントが届かなくなる。window で追えば要素がどこへ動いても拾える
    const move = (ev) => {
      if (!dragging && Math.abs(ev.clientX - x0) < 5) return;
      dragging = true;
      el.classList.add('dragging');
      const over = tabs.find((o) => {
        if (o === t) return false;
        const r = o.el.getBoundingClientRect();
        return ev.clientX >= r.left && ev.clientX <= r.right;
      });
      if (!over) return;
      const r = over.el.getBoundingClientRect();
      const after = ev.clientX > r.left + r.width / 2;
      over.el[after ? 'after' : 'before'](el);
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (dragging) {
        // 並びを DOM の順に合わせる
        const order = [...$('#tabs').children].map((c) => c.dataset.id);
        tabs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
      }
      activate(t.id);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  });
}

/* ---------- ドロップ ---------- */
window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((ev) => {
  const p = ev.payload;
  if (p.type === 'enter' || p.type === 'over') $('#drop').hidden = false;
  else if (p.type === 'leave') $('#drop').hidden = true;
  else if (p.type === 'drop') {
    $('#drop').hidden = true;
    if (p.paths?.length) openAll(p.paths);
  }
});

/* ---------- Rust からの通知 ---------- */
await listen('fs-changed', async ({ payload }) => {
  const s = stores.get(payload.tab);
  if (!s) return;
  if (payload.tree) s.onTreeChanged();
  if (payload.rels.length) await s.refresh(payload.rels);
});
// 起動中にもう一度 exe が起動された（MD をダブルクリック、exe へのドロップなど）
await listen('open-request', ({ payload }) => openAll(payload));

// ローダーが使う口と、開発時の確認（scripts/cdp.mjs）から使う口
window.mdr = { stores, templates, shortcut, open: openTarget, openAll, tabs, activate, closeTab, newStartTab, hasDrafts };

/* ---------- 起動 ---------- */
await invoke('close_all'); // 画面の読み直し（WebView の再起動など）で、前のタブが Rust 側に残っていれば片付ける
const initial = await invoke('initial_targets');
newStartTab(); // 先にスタート画面を置き、引数があればそれを置き換える
if (initial.length) await openAll(initial);
