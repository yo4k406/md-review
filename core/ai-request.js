/**
 * AIの下見・要約の依頼（仕様書 §14.1・§14.2）。アプリ（claude を起動）とブラウザ版（依頼文のコピー）で共通。
 *   - 観点の一覧（core/viewpoints.md か、root の .review/観点.md）を読む
 *   - Claude Code への依頼文を組み立てる
 *   - アプリから起動するときに、書き込みを禁止するファイルの表を作る
 */
import { KINDS } from './kinds.js';

/** いつも見る観点。観点.md に書いてあっても一覧には出さない */
export const FIXED_VIEWPOINT = '表記揺れ';

/**
 * 観点.md を読む。見出し（##）が名前、箇条書きの「範囲」「既定」が設定、その下の文が Claude への指示
 * @returns {{name:string, scope:'file'|'folder', def:boolean, body:string}[]}
 */
export function parseViewpoints(md) {
  const out = [];
  let cur = null;
  for (const line of String(md || '').replace(/\r\n?/g, '\n').split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      cur = { name: h[1], scope: 'file', def: false, lines: [] };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^#\s/.test(line)) { cur = null; continue; }
    const s = line.match(/^\s*[-*]\s*(範囲|既定)\s*[:：]\s*(.+?)\s*$/);
    if (s && !cur.lines.some((l) => l.trim())) {
      if (s[1] === '範囲') cur.scope = s[2] === 'フォルダ' ? 'folder' : 'file';
      else cur.def = s[2] === '選ぶ';
      continue;
    }
    cur.lines.push(line);
  }
  return out
    .filter((v) => v.name !== FIXED_VIEWPOINT && v.name !== '要約')
    .map(({ lines, ...v }) => ({ ...v, body: lines.join('\n').trim() }));
}

/**
 * 依頼文。
 * @param {object} o
 * @param {'review'|'summary'} o.kind 下見か要約か
 * @param {string} o.target 対象の絶対パス（ファイルかフォルダ）
 * @param {'file'|'folder'} [o.scope] 下見の範囲
 * @param {{name:string, body:string}[]} [o.viewpoints] 選んだ観点
 * @param {string} [o.extra] ほかに見てほしいこと（自由記入）
 * 作法（下見・要約のしかた）はプラグインのエージェント docair:precheck・docair:summary が持つので、依頼文には書かない。
 * アプリから起動するときはそのエージェントとして起動する。コピー（Claude Code のチャットに貼る）のときは、エージェントに任せるよう書き添える
 * @param {boolean} [o.office] Office ファイルの要約（アプリから起動するときだけ Bash を使わせる）
 * @param {string} [o.now] アプリから起動するときの今の時刻（ISO）。起動した Claude は Bash を使えず時刻を調べられないため。コピーのときは付けない
 */
export function buildRequest(o) {
  const lines = [];
  const via = (agent) => (o.now ? '' : `（docair:${agent} エージェントに任せること）`);
  if (o.kind === 'summary') {
    lines.push(`docair で ${o.target} を要約して。${via('summary')}`);
  } else {
    const vps = o.viewpoints || [];
    lines.push(`docair で ${o.target} を下見して。${via('precheck')}`);
    lines.push(`範囲: ${o.scope === 'folder' ? 'フォルダ全体' : 'このファイルだけ'}`);
    lines.push(`観点: ${[`${FIXED_VIEWPOINT}（必ず）`, ...vps.map((v) => v.name)].join('、')}`);
    if (vps.length) {
      lines.push('', '観点ごとの指示（観点.md は読まずに、これを使う）:');
      for (const v of vps) lines.push('', `## ${v.name}`, v.body || '（指示なし）');
    }
    const extra = String(o.extra || '').trim();
    if (extra) lines.push('', `ほかに見てほしいこと: ${extra}`);
  }
  if (o.now) {
    lines.push('', `今の時刻は ${o.now}（created にはこれを使う）。`);
    lines.push('Markdown 本体と comments.json には書かない。書いてよいのは .review/ の *.ai.json だけ。');
    lines.push('画面のない起動なので、質問はしない。分からないところは仮定して進め、仮定したことを最後に短く書く。');
    if (o.office) lines.push('Office ファイルなので、今回は Bash が使える（python・py・uv run・powershell で始まるコマンドだけ）。Bash（python か powershell）で中身の文字を取り出して読む。取り出すだけで、ファイルは作らない・書き換えない（元のファイルも一時ファイルも）。');
  }
  return lines.join('\n');
}

/**
 * アプリから起動する Claude Code に、書き込みを禁止するファイル（ツリーに出る種類すべてと comments.json）。
 * 禁止はユーザー設定の「常に許可」より優先される（仕様書 §14.1）
 */
export function denyRules() {
  const exts = Object.values(KINDS).flat().filter((e) => e !== 'json');
  return [...exts.map((e) => `Edit(**/*.${e})`), 'Edit(**/*.comments.json)', 'Edit(**/.review/観点.md)'];
}
