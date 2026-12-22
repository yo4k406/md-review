/**
 * レビュー画面のローダー（iframe の中で動く）。
 * スキルではサーバが HTML を組み立てて返していたところを、ここでやる。
 *   1. /api/* への fetch を、親（シェル）にある自分のタブの store に振り向ける
 *   2. store にページ全体の HTML を作らせ、document.write で差し替える
 * 画面の JS（ui/review.client.js）はスキルと同じものを、手を入れずに動かす。
 */
const parentMdr = window.parent?.mdr;
const tab = (window.name || '').replace(/^tab-/, '');
const store = parentMdr?.stores.get(tab);

if (!store) {
  document.body.textContent = 'このタブは閉じられています。';
  throw new Error(`store がありません: tab=${tab}`);
}

/* ---------- fetch の振り向け ---------- */
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
  const [status, body] = await store.handle(url, (init.method || 'GET').toUpperCase(), init.body);
  // 本文だけの差し替えでは、このローダーは動き直さない。いま開いているファイルをここで伝える
  if (url.pathname === '/api/page' && status === 200 && body.doc != null) parentMdr.docShown(tab, body.doc);
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
};

/* ---------- 保存領域をタブごとに分ける ----------
 * 画面の JS は sessionStorage（書きかけ）と localStorage（パネル幅・ツリーの開閉）を使う。
 * iframe はすべて同じオリジンなので、そのままだと全タブで共有され、
 * 別フォルダの同じ名前のファイル（README.md など）で書きかけが混ざる。
 *   sessionStorage … すべてのキーをタブごとに分ける（書きかけはタブを閉じたら捨てる）
 *   localStorage   … 設定ファイル（settings.js）に振り向ける。ツリーの開閉はフォルダごと、パネル幅などは全タブ共通 */
function scoped(storage, prefixOf) {
  return {
    getItem: (k) => storage.getItem(prefixOf(k) + k),
    setItem: (k, v) => storage.setItem(prefixOf(k) + k, String(v)),
    removeItem: (k) => storage.removeItem(prefixOf(k) + k),
    key: () => null,
    clear: () => {},
    get length() { return 0; },
  };
}
const realSession = window.sessionStorage;
Object.defineProperty(window, 'sessionStorage', { value: scoped(realSession, () => `t${tab}:`), configurable: true });
Object.defineProperty(window, 'localStorage', { value: parentMdr.uiStorage(store.root), configurable: true });

/* ---------- ページの組み立て ---------- */
const params = new URLSearchParams(location.search);
const asked = params.get('doc');
const rel = (await store.canShow(asked)) ? asked : await store.defaultDoc();
if (rel) parentMdr.docShown(tab, rel); // タブの復元で、このファイルを開き直せるように

// テンプレートはシェルが起動時に読んで持っている（shell.js の loadTemplates）
const html = rel != null // 空の名前はフォルダ全体（仕様書 §13）
  ? await store.renderPage(rel, await parentMdr.templates())
  : '<p style="font-family:sans-serif;padding:40px">開けるファイル（MD・テキスト・画像）が見つかりません</p>';

// 画面の JS は「サーバが返した HTML の中の <script>」として動く前提なので、同じ形で流し込む。
// document.open() はウィンドウ（と上で差し替えた fetch）を保ったまま文書だけを作り直す。
document.open();
document.write(html);
document.close();

/* ---------- 外へのリンク ----------
 * スキルではブラウザの別タブで開いていたもの（外部 URL・画像）を、既定のブラウザ／アプリで開く。
 * WebView の中で開くとレビュー画面が置き換わり、書きかけを失う。 */
// document.open() は document と window のリスナーを消すので、以下は書き込みの後に付ける

/* タブ操作のキー（Ctrl+W / Ctrl+Tab など）。フォーカスが iframe にあるとシェルに届かないので回す */
document.addEventListener('keydown', (e) => {
  if (parentMdr.shortcut(e)) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a[target="_blank"]');
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  const href = a.getAttribute('href') || '';
  const { invoke } = window.parent.__TAURI__.core;
  const media = href.match(/^http:\/\/mdr\.localhost\/([^/]+)\/(.+)$/);
  if (media) invoke('open_file', { tab: media[1], rel: decodeURIComponent(media[2]) }).catch(console.error);
  else if (/^(https?|mailto):/i.test(href)) window.parent.__TAURI__.opener.openUrl(href).catch(console.error);
}, true);
