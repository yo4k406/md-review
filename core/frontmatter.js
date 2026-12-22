/**
 * MD の先頭のフロントマター（--- で囲んだ部分）を、画面に表で出すために読む。
 * YAML をすべては解釈しない。表にすると内容が欠ける・変わるおそれのある書き方（入れ子・コメントなど）は null を返し、
 * 呼び出し側が元の文字のまま出す。Node の API には依存しない。
 */

/** 外側の引用符を外す。エスケープを含むなど、外すと意味が変わるものはそのまま */
function unquote(s) {
  if (/^"[^"\\]*"$/.test(s)) return s.slice(1, -1);
  if (/^'(?:[^']|'')*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

/** [a, "b, c"] → ['a', 'b, c']。入れ子など、単純な並びでなければ null */
function flowList(s) {
  if (!/^\[.*\]$/.test(s)) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  const re = /\s*("[^"\\]*"|'(?:[^']|'')*'|[^,"'[\]{}][^,[\]{}]*)\s*(,|$)/y;
  while (re.lastIndex < inner.length) {
    const m = re.exec(inner);
    if (!m) return null;
    items.push(unquote(m[1].trim()));
    if (!m[2]) break;
  }
  return items;
}

const indentOf = (l) => l.match(/^\s*/)[0].length;

/** description: | / > の中身。| は改行を残し、> は1つの文章につなげる（空行は改行） */
function blockText(rest, style) {
  const lines = rest.slice();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const indent = Math.min(...lines.filter((l) => l.trim()).map(indentOf));
  const text = lines.map((l) => l.slice(indent).trimEnd());
  // > でも、さらに字下げした行があれば（箇条書きなど）、つなげずに改行を残す
  if (style === '|' || text.some((l) => /^\s/.test(l))) return text.join('\n');
  return text.join('\n').replace(/\n+/g, (m) => (m.length === 1 ? ' ' : '\n'.repeat(m.length - 1)));
}

/**
 * @param {string} raw 前後の --- を含むブロックの原文
 * @returns {{ key: string, value: string | string[] }[] | null} 表にできなければ null
 */
export function parseFrontMatter(raw) {
  const lines = raw.split('\n').slice(1, -1);
  const rows = [];
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].trim()) { i++; continue; }
    const m = lines[i].match(/^("[^"\\]+"|'[^']+'|[^\s:#\-"'[\]{}?&*!|>%@`][^:]*?)\s*:(?:\s+(.*))?$/);
    if (!m) return null;
    const key = unquote(m[1]);
    const head = (m[2] || '').trim();

    // 次の項目までの続きの行。値が空なら、字下げしない「- a」の並びも続きとみなす
    const rest = [];
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (l.trim() && !/^\s/.test(l) && !(!head && /^-(\s|$)/.test(l))) break;
      rest.push(l);
    }
    const body = rest.filter((l) => l.trim());

    if (/^[|>][+-]?$/.test(head)) {
      rows.push({ key, value: body.length ? blockText(rest, head[0]) : '' });
    } else if (!body.length) {
      rows.push({ key, value: flowList(head) ?? unquote(head) });
    } else if (head) {
      // 値が次の行に続く形。途中に空行やコメントがある・別の書き方の途中なら触らない
      if (/^[|>&*!{]/.test(head) || rest.slice(0, body.length).some((l) => !l.trim()) || body.some((l) => /^\s*#/.test(l))) return null;
      const joined = [head, ...body.map((l) => l.trim())].join(' ');
      const list = flowList(joined);
      if (head.startsWith('[') && !list) return null;
      rows.push({ key, value: list ?? unquote(joined) });
    } else {
      const items = body.map((l) => l.match(/^(\s*)-\s+(.+)$/));
      const flat = items.every((x) => x && x[1] === items[0]?.[1]
        && !/^(?:[-#|>&*!{[]|[^\s"'][^:]*:(?:\s|$))/.test(x[2]));
      if (!flat) return null;
      rows.push({ key, value: items.map((x) => unquote(x[2].trim())) });
    }
  }
  return rows.length ? rows : null;
}
