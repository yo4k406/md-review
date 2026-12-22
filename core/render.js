/**
 * ブロックを HTML に描く処理（見出し id・画像パス・リンクの書き換え）。
 * スキル（Node のサーバ）とデスクトップ版（WebView2）の両方で使う。Node の API には依存しない。
 *
 * 環境ごとに違うのは URL の作り方だけなので、そこは呼び出し側から関数で受け取る。
 *   mediaUrl(rel)       … root からの相対パスの画像を指す URL（スキル: /media/...）
 *   docUrl(rel, hash)   … 別の MD を開く URL（スキル: /?doc=...#hash）。hash は '#...' か ''
 */
import { join, dirname } from './posix-path.js';
import { kindOf } from './kinds.js';
import { parseFrontMatter } from './frontmatter.js';

export const IMG_EXT = /\.(png|jpe?g|gif|svg|webp|avif|bmp|ico)$/i;

export const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** root からの相対パスを、パス区切りを残して URL エンコードする */
export const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

const dirOf = (rel) => (dirname(rel) === '.' ? '' : dirname(rel));

/* ---------- 見出しの id ----------
 * marked 18 は見出しに id を振らない。MD に書かれた `#見出し` リンクを効かせるため、
 * GitHub と同じ作り方（小文字化・記号落とし・空白をハイフン）で自分で振る。
 * ハイフンとアンダースコアだけは記号でも残す（GitHub がそうしている）。 */
export function slugify(text) {
  return String(text)
    .replace(/<[^>]*>/g, '') // `code` などのタグは中身だけ見る
    .replace(/&(?:amp|lt|gt|quot|#39);/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, (c) => (c === '-' || c === '_' ? c : ''))
    .replace(/\s+/g, '-');
}

/** 見出しに id を振る。同じ文字列が複数あれば GitHub と同じく連番を足す。
 *  marked.parse はブロック単位で呼ぶので、seen と ids はファイル全体で持ち回す。 */
export function addHeadingIds(html, seen, ids) {
  return html.replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (m, lv, inner) => {
    const base = slugify(inner);
    if (!base) return m;
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    const id = n ? `${base}-${n}` : base;
    ids.add(id);
    return `<h${lv} id="${esc(id)}">${inner}</h${lv}>`;
  });
}

/* ---------- 画像 ----------
 * MD に書かれた相対パスは MD の位置を基準に解決し、mediaUrl で配信先の URL に書き換える。 */
export function rewriteImages(html, rel, mediaUrl) {
  const dir = dirOf(rel);
  return html.replace(/(<img\b[^>]*?\bsrc=)(["'])(.*?)\2/gi, (m, head, quote, src) => {
    // 絶対URL・data:・ルート指定・アンカーはそのまま通す
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(src)) return m;
    let decoded;
    try { decoded = decodeURI(src.split(/[?#]/)[0]); } catch { return m; }
    const joined = join(dir, decoded);
    if (joined.startsWith('..')) return m; // 対象フォルダの外は触らない
    return head + quote + mediaUrl(joined) + quote;
  });
}

/* ---------- リンク ----------
 * 素通しすると別ファイルへのリンクが画面の外に落ちる。押せないものは押せない見た目にして、
 * なぜ飛べないのかを title に書く（黙って 404 に落とすより始末がいい）。
 * ids は見出しに振り終えた id の一覧。全ブロックそろってから呼ぶこと。 */
export function rewriteAnchors(html, rel, known, ids, { mediaUrl, docUrl }) {
  const dir = dirOf(rel);
  const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
  return html.replace(/<a\b([^>]*)>/gi, (tag, attrs) => {
    const hm = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hm) return tag;
    const raw = hm[2].replace(/&amp;/g, '&');
    const rest = attrs.replace(hm[0], '').trim();
    const keep = rest ? ' ' + rest : '';
    const dead = (why) => `<a class="lnk-dead" aria-disabled="true" title="${esc(why)}"${keep}>`;

    // 外部リンクは別タブへ。同じタブで開くとレビュー画面（と書きかけ）を失う
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
      return `<a href="${esc(raw)}" target="_blank" rel="noopener noreferrer"${keep}>`;
    }
    // ページ内アンカー。飛べる先があるかここで確かめられる
    if (raw.startsWith('#')) {
      if (!ids.has(decode(raw.slice(1)))) return dead(`見出しが見つかりません: ${decode(raw)}`);
      return `<a href="${esc(raw)}" data-anchor="1"${keep}>`;
    }
    if (raw.startsWith('/')) return dead(`この画面では開けません: ${raw}`);

    const cut = raw.indexOf('#');
    const hash = cut >= 0 ? raw.slice(cut) : '';
    const head = cut >= 0 ? raw.slice(0, cut) : raw;
    if (!head) return tag;
    let decoded;
    try { decoded = decodeURI(head); } catch { return dead(`パスを解釈できません: ${raw}`); }
    const joined = join(dir, decoded);
    if (joined.startsWith('..')) return dead(`レビュー対象の外: ${decoded}`);

    if (/\.md$/i.test(joined) || kindOf(joined) === 'text') {
      if (!known.has(joined)) return dead(`見つかりません: ${joined}`);
      // 相手側の見出しはここでは確かめない。無ければ開いた先で動かないだけ
      return `<a href="${esc(docUrl(joined, hash))}"${keep}>`;
    }
    // 画像は配信しているので、リンクからも開ける
    if (IMG_EXT.test(joined)) {
      return `<a href="${mediaUrl(joined)}" target="_blank" rel="noopener noreferrer"${keep}>`;
    }
    return dead(`この画面では開けません（MD と画像だけ）: ${joined}`);
  });
}

/** フロントマターを「項目名・値」の表にする。表にできない書き方なら、元の文字のまま等幅で出す */
export function renderFrontMatter(raw) {
  const rows = parseFrontMatter(raw);
  if (!rows) return `<pre class="fm-raw">${esc(raw)}</pre>`;
  const cell = (v) => (Array.isArray(v) ? v.map((x) => `<span class="fm-tag">${esc(x)}</span>`).join(' ') : esc(v));
  return `<table class="fm"><tbody>${rows
    .map(({ key, value }) => `<tr><th scope="row">${esc(key)}</th><td>${cell(value)}</td></tr>`)
    .join('')}</tbody></table>`;
}

/**
 * ファイル1つ分の本文 HTML を作る。
 * @param blocks  splitBlocks の結果
 * @param rel     root からの相対パス（'/' 区切り）
 * @param opts    { marked, known: Set<rel>, mediaUrl, docUrl }
 */
export function renderBody(blocks, rel, { marked, known, mediaUrl, docUrl }) {
  const seen = new Map();
  const ids = new Set();
  // まず全ブロックを描いて見出しの id をそろえる。リンクの検査はそのあと（先にやると
  // 自分より下にある見出しを「無い」と判定してしまう）
  // フロントマターは marked に渡さない（閉じの --- が見出しの記号と解釈され、中身が大きな見出しになる）
  const parts = blocks.map((b) => (b.type === 'frontmatter'
    ? renderFrontMatter(b.raw)
    : addHeadingIds(rewriteImages(marked.parse(b.raw), rel, mediaUrl), seen, ids)));
  return parts
    .map((html, i) => `<section class="blk" data-idx="${i}" data-type="${blocks[i].type}">
  <div class="blk-body">${blocks[i].type === 'frontmatter' ? html : rewriteAnchors(html, rel, known, ids, { mediaUrl, docUrl })}</div>
  <button class="blk-add" title="この段落に指摘を書く">＋</button>
  <span class="blk-badge" hidden></span>
  <span class="blk-ai" hidden title="AIの提案があります（押すと右の一覧へ）">AI</span>
</section>`)
    .join('\n');
}

/** テキストファイルの本文。ブロックごとに等幅でそのまま出す（MD としては解釈しない） */
export function renderText(blocks) {
  return blocks
    .map((b, i) => `<section class="blk" data-idx="${i}" data-type="text">
  <div class="blk-body"><pre class="txt">${esc(b.raw)}</pre></div>
  <button class="blk-add" title="この段落に指摘を書く">＋</button>
  <span class="blk-badge" hidden></span>
  <span class="blk-ai" hidden title="AIの提案があります（押すと右の一覧へ）">AI</span>
</section>`)
    .join('\n');
}

/** Office などのファイル。中身は既定のアプリで見るので、ここにはファイル名と開くボタンだけを出す */
export function renderExternal(rel, icon) {
  const name = rel.split('/').pop();
  const ico = icon ? `<img class="ext-icon" src="${esc(icon)}" alt="">` : '<span class="ico ico-ext ext-icon"></span>';
  return `<div class="ext-file">
  ${ico}
  <div class="ext-name">${esc(name)}</div>
  <div class="ext-path">${esc(rel)}</div>
  <button type="button" id="ext-open">既定のアプリで開く</button>
  <p class="ext-note">このファイルは既定のアプリで見てください。指摘は右の「＋ このファイル全体に指摘」から書けます。</p>
</div>`;
}

/**
 * 開いたフォルダ全体（仕様書 §13）。本文の代わりに、フォルダの名前と中のファイルの数を出す
 * @param {string} root フォルダの絶対パス
 * @param {Record<string, number>} counts 種類ごとのファイルの数（md・text・image・external）
 */
export function renderFolder(root, counts) {
  const name = root.split(/[\\/]/).filter(Boolean).pop() || root;
  const label = { md: 'MD', text: 'テキスト', image: '画像', external: 'Office など' };
  const parts = Object.keys(label).filter((k) => counts[k]).map((k) => `${label[k]} ${counts[k]}`);
  return `<div class="ext-file folder-file">
  <span class="ico ico-dir ext-icon"></span>
  <div class="ext-name">${esc(name)}</div>
  <div class="ext-path">${esc(root)}</div>
  <p class="folder-count">${parts.length ? `中のファイル：${parts.join('・')}` : '中に開けるファイルがありません'}</p>
  <p class="ext-note">このフォルダ全体への指摘です。資料の揃え方や足りない資料など、特定のファイルに付けられないことを、右の「＋ このフォルダ全体に指摘」から書きます。</p>
</div>`;
}

/** 表に無いファイル（「すべて表示」で出たもの）。中身は出さず、エクスプローラーで場所を開くボタンだけ。指摘は書けない */
export function renderOther(rel) {
  const name = rel.split('/').pop();
  return `<div class="ext-file other-file">
  <span class="ico ico-md ext-icon"></span>
  <div class="ext-name">${esc(name)}</div>
  <div class="ext-path">${esc(rel)}</div>
  <button type="button" id="reveal">エクスプローラーで場所を開く</button>
  <p class="ext-note">このファイルはこの画面では表示できず、指摘も書けません。ボタンでエクスプローラーが開き、このファイルが選ばれた状態になります（ファイル自体は開きません）。</p>
</div>`;
}

/** 画像ファイル1枚。段落は無いので指摘は「ファイル全体」だけ */
export function renderImage(rel, mediaUrl) {
  const name = rel.split('/').pop();
  return `<figure class="img-file"><img src="${esc(mediaUrl(rel))}" alt="${esc(name)}"></figure>`;
}
