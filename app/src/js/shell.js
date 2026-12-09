/**
 * シェル（アプリのいちばん外側のページ）。
 * - 開いた対象ごとに TabStore（サーバ役）を持ち、iframe の中のレビュー画面からの /api を受ける
 * - Rust からのファイル変更通知を、該当するタブの store に渡す
 * フェーズ2ではタブは1つだけ（別の対象を開くと置き換える）。
 */
import { TabStore } from './store.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const dialog = window.__TAURI__.dialog;
const $ = (s) => document.querySelector(s);

/** tab -> TabStore。iframe の中のローダーが window.parent.mdr から引く */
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

window.mdr = { stores, templates };

let current = null; // いま表示しているタブ

async function openTarget(path) {
  showError(null);
  let t;
  try {
    t = await invoke('open_target', { path });
  } catch (e) {
    showError(String(e));
    return;
  }
  if (current && current !== t.tab) await closeTab(current);
  if (!stores.has(t.tab)) stores.set(t.tab, new TabStore(t));
  const all = await stores.get(t.tab).listDocs();
  if (!all.length) {
    if (t.tab !== current) await closeTab(t.tab);
    showError(`${t.root} に .md がありません`);
    return;
  }
  current = t.tab;

  const frames = $('#frames');
  frames.innerHTML = '';
  const f = document.createElement('iframe');
  f.name = `tab-${t.tab}`; // ローダーは window.name で自分のタブを知る（iframe 内の移動でも保たれる）
  f.src = '/review.html';
  frames.append(f);

  $('#start').hidden = true;
  $('#target').textContent = t.root + (t.kind === 'file' ? ` › ${t.doc}` : '');
  $('#target').title = t.root;
  document.title = `${t.kind === 'file' ? t.doc : t.root.split(/[\\/]/).pop()} — md-review`;
}

async function closeTab(tab) {
  stores.delete(tab);
  try { await invoke('close_target', { tab }); } catch (e) { console.error(e); }
}

/** 開けなかった理由を出す。開いているタブがあれば、それは残したままヘッダーに出す */
let barErrorTimer = null;
function showError(msg) {
  const start = $('#start-error');
  const bar = $('#bar-error');
  clearTimeout(barErrorTimer);
  if (!msg) {
    start.hidden = bar.hidden = true;
    return;
  }
  if (current) {
    bar.textContent = msg.split('\n')[0];
    bar.title = msg;
    bar.hidden = false;
    barErrorTimer = setTimeout(() => (bar.hidden = true), 10000);
  } else {
    start.textContent = msg;
    start.hidden = false;
  }
}

async function pick(kind) {
  const path = await dialog.open(
    kind === 'dir'
      ? { directory: true, title: 'レビューするフォルダを開く' }
      : { title: 'レビューする MD ファイルを開く', filters: [{ name: 'Markdown', extensions: ['md'] }] }
  );
  if (path) await openTarget(path);
}

$('#open-dir').onclick = $('#start-dir').onclick = () => pick('dir');
$('#open-file').onclick = $('#start-file').onclick = () => pick('file');

addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === 'o') {
    e.preventDefault();
    pick(e.shiftKey ? 'dir' : 'file');
  }
});

/* ---------- ドロップ ---------- */
window.__TAURI__.webview.getCurrentWebview().onDragDropEvent((ev) => {
  const p = ev.payload;
  if (p.type === 'enter' || p.type === 'over') $('#drop').hidden = false;
  else if (p.type === 'leave') $('#drop').hidden = true;
  else if (p.type === 'drop') {
    $('#drop').hidden = true;
    if (p.paths?.length) openTarget(p.paths[0]); // フェーズ2は1つだけ
  }
});

window.mdr.open = openTarget;

/* ---------- ファイル変更の通知（Rust → store） ---------- */
await listen('fs-changed', async ({ payload }) => {
  const s = stores.get(payload.tab);
  if (!s) return;
  if (payload.tree) s.onTreeChanged();
  if (payload.rels.length) await s.refresh(payload.rels);
});

/* ---------- 起動時の引数 ---------- */
const initial = await invoke('initial_target');
if (initial) openTarget(initial);
