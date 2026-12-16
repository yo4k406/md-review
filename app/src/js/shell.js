/**
 * シェル（アプリのいちばん外側のページ）。タブを管理する。
 * - タブは「スタート画面」か「レビュー（開いたフォルダ／MD 1つ）」のどちらか
 * - レビューのタブごとに TabStore（サーバ役）と iframe を1つずつ持つ。
 *   iframe の中のローダーが window.parent.mdr から自分の store を引き、/api を流してくる
 * - Rust からのファイル変更通知を、該当するタブの store に渡す
 */
import { TabStore } from './store.js';
import { KINDS, kindOf } from '../core/kinds.js';
import * as settings from './settings.js';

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
 * opts.doc: 最初に開く MD（タブの復元用）。opts.onError: エラーを画面に出さず、これに渡す
 */
async function openTarget(path, opts = {}) {
  const fail = (msg) => (opts.onError ? opts.onError(msg) : showError(msg));
  if (!opts.onError) showError(null);
  // Word・Excel・draw.io などはタブにせず、既定のアプリで開く
  if (kindOf(path) === 'external') {
    await invoke('open_external', { path }).catch((e) => fail(String(e)));
    return null;
  }
  let r;
  try {
    r = await invoke('open_target', { path });
  } catch (e) {
    fail(String(e));
    return null;
  }
  const same = tabs.find((t) => t.rust === r.tab);
  if (same) {
    activate(same.id);
    return same;
  }
  const store = new TabStore(r);
  stores.set(r.tab, store);
  if (!(await store.defaultDoc())) {
    stores.delete(r.tab);
    await invoke('close_target', { tab: r.tab }).catch(console.error);
    fail(`${r.root} に開けるファイル（MD・テキスト・画像）がありません`);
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
  store.onRun = (run) => setRunMark(t, run);

  const f = document.createElement('iframe');
  f.name = `tab-${r.tab}`; // ローダーは window.name で自分のタブを知る（iframe 内の移動でも保たれる）
  f.src = '/review.html' + (opts.doc && r.kind === 'dir' ? `?doc=${encodeURIComponent(opts.doc)}` : '');
  f.className = 'bg';
  t.doc = r.kind === 'file' ? r.doc : opts.doc || null;
  if (!opts.restore) settings.addRecent(t.path, r.kind); // 復元で開き直したものは、最近使った順を変えない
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

/**
 * アプリから起動した Claude Code の印（仕様書 §14.1）。動いている間は紫の点、
 * 終わったときに別のタブを見ていれば「済」を出し、そのタブを開くまで残す
 */
function setRunMark(t, run) {
  let m = t.el.querySelector('.run');
  if (!m) {
    m = document.createElement('span');
    m.className = 'run';
    t.el.querySelector('.nm').after(m);
  }
  const what = run.kind === 'summary' ? '要約' : '下見';
  if (run.state === 'running') {
    m.className = 'run on';
    m.textContent = '';
    m.title = `Claude Code が${what}をしています`;
  } else if (active !== t.id) {
    m.className = `run done ${run.state}`;
    m.textContent = { done: '済', failed: '失敗', empty: '要確認', cancelled: '取消' }[run.state] || '済';
    m.title = { done: `${what}が終わりました`, failed: `${what}が失敗しました`, empty: `${what}の結果が書かれませんでした`, cancelled: `${what}を取り消しました` }[run.state] || '';
  } else {
    m.className = 'run';
  }
}

function activate(id) {
  const t = byId(id);
  if (!t) return;
  active = id;
  const seen = t.el.querySelector('.run.done');
  if (seen) seen.className = 'run'; // 開いたので「済」を消す
  for (const x of tabs) {
    x.el.classList.toggle('on', x.id === id);
    x.el.setAttribute('aria-selected', String(x.id === id));
    x.frame?.classList.toggle('bg', x.id !== id);
  }
  $('#start').hidden = t.kind !== 'start';
  if (t.kind === 'start') renderRecent();
  if (t.kind !== 'start') showError(null);
  $('#open-parent').hidden = t.kind !== 'file';
  t.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (t.frame) t.frame.contentWindow?.focus();
  const title = t.kind === 'start' ? 'docair' : `${t.name} — docair`;
  document.title = title;
  win.setTitle(title).catch(() => {});
  saveSession();
}

/* ---------- 前回のタブ ---------- */
// 起動の処理（スタート画面を置く → 引数を開く／前回のタブを戻す）が終わるまでは保存しない。
// 途中の状態（タブなし など）で前回の記録を上書きしないため
let restoring = true;

function saveSession() {
  if (restoring) return;
  const open = tabs.filter((t) => t.rust);
  settings.setSession({
    tabs: open.map((t) => ({ path: t.path, ...(t.kind === 'dir' && t.doc ? { doc: t.doc } : {}) })),
    active: open.indexOf(activeTab()),
  });
}

/** レビュー画面が MD を表示した（ローダーから） */
function docShown(rust, rel) {
  const t = tabs.find((x) => x.rust === rust);
  if (!t || t.doc === rel) return;
  t.doc = rel;
  saveSession();
}

async function restoreSession() {
  const s = settings.get().session;
  if (!s?.tabs?.length) return;
  const failed = [];
  const opened = [];
  for (const x of s.tabs) {
    opened.push(await openTarget(x.path, { doc: x.doc, restore: true, onError: (m) => failed.push(m.split('\n')[0]) }));
  }
  const want = opened[s.active];
  if (want) activate(want.id);
  else if (s.active === -1) newStartTab();
  if (failed.length) showError(`前回のタブのうち ${failed.length} 件を開けませんでした\n${failed.join('\n')}`);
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
    return Object.values(JSON.parse(sessionStorage.getItem(`t${t.rust}:docair.drafts`) || '{}')).some(Boolean);
  } catch {
    return false;
  }
}

async function closeTab(id) {
  const t = byId(id);
  if (!t) return;
  if (hasDrafts(t)) {
    const ok = await dialog.ask(`「${t.name}」に書きかけの指摘があります。閉じると消えます。閉じますか？`, {
      title: 'docair', kind: 'warning', okLabel: '閉じる', cancelLabel: 'やめる',
    });
    if (!ok) return;
  }
  const i = tabs.indexOf(t);
  tabs.splice(i, 1);
  t.el.remove();
  t.frame?.remove();
  if (t.rust) {
    stores.delete(t.rust);
    sessionStorage.removeItem(`t${t.rust}:docair.drafts`); // 書きかけはタブと一緒に捨てる
    await invoke('close_target', { tab: t.rust }).catch(console.error);
  }
  if (!tabs.length) return newStartTab();
  if (active === id) activate((tabs[i] || tabs[i - 1]).id);
  else saveSession();
}

/* アプリの終了。書きかけがあれば確かめる */
// Tauri はこのハンドラを待ってから閉じる（preventDefault しなければ）
win.onCloseRequested(async (ev) => {
  const dirty = tabs.filter(hasDrafts);
  if (dirty.length) {
    const ok = await dialog.ask(
      `書きかけの指摘があります（${dirty.map((t) => t.name).join('、')}）。終了すると消えます。終了しますか？`,
      { title: 'docair', kind: 'warning', okLabel: '終了する', cancelLabel: 'やめる' }
    );
    if (!ok) return ev.preventDefault();
  }
  await settings.flush(); // 遅らせていた設定の書き込み（前回のタブなど）を済ませてから閉じる
});

/* ---------- 最近使ったもの（スタート画面） ---------- */
async function renderRecent() {
  const list = settings.get().recent;
  $('#recent').hidden = !list.length;
  if (!list.length) return;
  const alive = await invoke('exists', { paths: list.map((r) => r.path) }).catch(() => list.map(() => true));
  $('#recent-list').replaceChildren(
    ...list.map((r, i) => {
      const li = document.createElement('li');
      const name = r.path.split(/[\\/]/).filter(Boolean).pop() || r.path;
      li.dataset.kind = r.kind;
      li.title = r.path;
      li.classList.toggle('gone', !alive[i]);
      li.innerHTML = `<span class="nm">${esc(name)}</span><span class="p">${esc(r.path)}</span>`;
      li.onclick = () => {
        if (alive[i]) return openTarget(r.path);
        settings.removeRecent(r.path);
        renderRecent();
      };
      return li;
    })
  );
}

/* ---------- 設定画面 ---------- */
function openSettings() {
  const s = settings.get();
  $('#set-restore').checked = s.restore;
  $('#set-ai-model').value = settings.AI_MODELS.includes(s.aiModel) ? s.aiModel : 'sonnet';
  $('#set-recent-count').textContent = `${s.recent.length} 件`;
  $('#set-recent-clear').disabled = !s.recent.length;
  $('#set-data-dir').textContent = settings.info.dataDir;
  $('#set-data-note').textContent = settings.info.plugin
    ? 'Claude Code のプラグインとして入っているので、こちらに保存しています（プラグインを更新しても消えません）。'
    : settings.info.fallback
    ? 'exe と同じフォルダに書き込めないため、こちらに保存しています。'
    : '設定と WebView2 のキャッシュを、exe と同じフォルダに置いています。exe と一緒に移動・削除できます。';
  $('#settings').showModal();
}
$('#open-settings').onclick = openSettings;
$('#set-restore').onchange = (e) => settings.setRestore(e.target.checked);
$('#set-ai-model').onchange = (e) => settings.setAiModel(e.target.value);
$('#set-recent-clear').onclick = () => {
  settings.clearRecent();
  $('#set-recent-count').textContent = '0 件';
  $('#set-recent-clear').disabled = true;
  renderRecent();
};
$('#set-data-open').onclick = () => invoke('open_data_dir').catch((e) => showError(String(e)));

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
      : {
          title: 'レビューするファイルを開く',
          multiple: true,
          filters: [
            { name: 'MD・テキスト・画像', extensions: [...KINDS.md, ...KINDS.text, ...KINDS.image] },
            { name: 'Markdown', extensions: KINDS.md },
          ],
        }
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
  if (!payload.rels.length) return;
  const changed = await s.refresh(payload.rels);
  // 表示中のファイルが変わったら、すぐ状態を取りに行かせる（画面は 2.5 秒ごとにしか見に来ないので、待つと反映が遅れる）。
  // 画面全体を読み直すかは画面の JS が決める: 本文が変わったときだけ読み直し、指摘だけならカードを描き直す
  const t = tabs.find((x) => x.rust === payload.tab);
  const w = t?.frame?.contentWindow;
  if (!w || !changed.includes(t.doc)) return;
  if (typeof w.mdReviewPull === 'function') w.mdReviewPull();
  else if (w.document.querySelector('#lb')?.hidden !== false) w.location.reload(); // 古い画面
});
// 起動中にもう一度 exe が起動された（MD をダブルクリック、exe へのドロップなど）
await listen('open-request', ({ payload }) => openAll(payload));

// ローダーが使う口と、開発時の確認（scripts/cdp.mjs）から使う口
window.mdr = {
  stores, templates, shortcut, docShown, uiStorage: settings.uiStorage,
  open: openTarget, openAll, tabs, activate, closeTab, newStartTab, hasDrafts, settings,
};

/* ---------- 起動 ---------- */
await invoke('close_all'); // 画面の読み直し（WebView の再起動など）で、前のタブが Rust 側に残っていれば片付ける
await settings.load();
if (settings.info.fallback) {
  $('#data-note').textContent = `設定は ${settings.info.dataDir} に保存しています（exe と同じフォルダに書き込めないため）`;
  $('#data-note').hidden = false;
}
const initial = await invoke('initial_targets');
newStartTab(); // 先にスタート画面を置き、開くものがあればそれを置き換える
// MD やフォルダを指定して起動されたら、それだけを開く。指定がなければ前回のタブを戻す
try {
  if (initial.length) await openAll(initial);
  else if (settings.get().restore) await restoreSession();
} finally {
  restoring = false;
  saveSession();
}
