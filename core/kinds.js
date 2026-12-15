/**
 * ツリーに出すファイルの種類。スキル（Node）とデスクトップ版（WebView2）の両方で使う。
 * ※ アプリ（Rust）の app/src-tauri/src/files.rs にも同じ表がある。変えたら両方直すこと（test/kinds.test.mjs で突き合わせる）。
 *
 *   md       … レビュー画面（段落・語句・ファイル全体への指摘）
 *   text     … レビュー画面で等幅表示（空行で区切った段落ごとに指摘できる）
 *   image    … レビュー画面で画像を1枚表示（ファイル全体への指摘だけ）
 *   external … レビュー画面にはファイル名と「既定のアプリで開く」ボタンだけを出す（ファイル全体への指摘だけ）
 */
export const KINDS = {
  md: ['md'],
  text: ['txt', 'log', 'json', 'yaml', 'yml', 'xml'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'bmp', 'ico'],
  external: ['docx', 'doc', 'xlsx', 'xlsm', 'xls', 'csv', 'pptx', 'ppt', 'pdf', 'drawio', 'dio'],
};

const BY_EXT = new Map(Object.entries(KINDS).flatMap(([k, exts]) => exts.map((e) => [e, k])));

/** ファイル名（相対パスでもよい）の種類。ツリーに出さないものは null */
export function kindOf(name) {
  const m = String(name).match(/\.([^./\\]+)$/);
  return (m && BY_EXT.get(m[1].toLowerCase())) || null;
}

/** レビュー画面で開くもの（指摘を書けるもの）。ツリーに出すものはすべて */
export const isReviewable = (name) => kindOf(name) !== null;

/** 中身を文字として読むもの（段落に分ける） */
export const hasText = (name) => {
  const k = kindOf(name);
  return k === 'md' || k === 'text';
};

/**
 * 要約できるか、どう読むか（仕様書 §14.3）。
 *   text   … MD とテキスト（今までどおり）
 *   read   … PDF・CSV（Claude Code の Read でそのまま読める）
 *   office … Word・Excel・PowerPoint の新しい形式（Read では読めない。要約のときだけ Bash で中身を取り出させる）
 *   null   … 要約できない（画像、古い Office、drawio など）
 */
export const SUMMARY_READ = ['pdf', 'csv'];
export const SUMMARY_OFFICE = ['docx', 'xlsx', 'xlsm', 'pptx'];
export function summaryKind(name) {
  if (hasText(name)) return 'text';
  const m = String(name).match(/\.([^./\\]+)$/);
  const ext = m ? m[1].toLowerCase() : '';
  return SUMMARY_READ.includes(ext) ? 'read' : SUMMARY_OFFICE.includes(ext) ? 'office' : null;
}

/** 既定のアプリで開いてよいもの（画像は拡大の代わりに外で開くことがある） */
export const isOpenable = (name) => {
  const k = kindOf(name);
  return k === 'image' || k === 'external';
};

/**
 * 指摘ファイルの名前（.review/ の中）。MD は拡張子を外し（以前からの形）、それ以外は拡張子を残す。
 * a.md → a.comments.json ／ a.txt → a.txt.comments.json
 */
export function commentsName(name) {
  return (/\.md$/i.test(name) ? name.slice(0, -3) : name) + '.comments.json';
}

/** 指摘ファイルの名前から、元のファイル名を戻す（監視で使う）。a.txt.comments.json → a.txt ／ a.comments.json → a.md */
export function sourceOfComments(jsonName) {
  const stem = jsonName.replace(/\.comments\.json$/i, '');
  const k = kindOf(stem);
  return k && k !== 'md' ? stem : stem + '.md'; // Rust の files.rs の source_of_comments と同じ
}

/**
 * AIが書くもの（要約と提案）の置き場所の名前（.review/ の中）。名前の付け方は指摘ファイルと同じ。
 * a.md → a.ai.json ／ a.txt → a.txt.ai.json（Rust の files.rs の ai_name と同じ）
 */
export function aiName(name) {
  return (/\.md$/i.test(name) ? name.slice(0, -3) : name) + '.ai.json';
}

/** AIのファイルの名前から、元のファイル名を戻す。a.txt.ai.json → a.txt ／ a.ai.json → a.md */
export function sourceOfAi(jsonName) {
  const stem = jsonName.replace(/\.ai\.json$/i, '');
  const k = kindOf(stem);
  return k && k !== 'md' ? stem : stem + '.md'; // Rust の files.rs の source_of_ai と同じ
}
