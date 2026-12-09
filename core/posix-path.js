/**
 * path.posix の join / dirname のうち、md-review が使う範囲だけを Node 非依存で持つ。
 * 挙動は Node の path.posix に合わせてある（test/ で突き合わせ済み）。
 */

function normalize(p) {
  if (!p) return '.';
  const abs = p.startsWith('/');
  const trailing = p.endsWith('/');
  const out = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!abs) out.push('..');
      continue;
    }
    out.push(seg);
  }
  let s = out.join('/');
  if (!s && !abs) s = '.';
  if (s && trailing && s !== '.') s += '/';
  else if (trailing && s === '.') s = './';
  return abs ? '/' + s.replace(/^\.\/?$/, '') : s;
}

export function join(...parts) {
  const joined = parts.filter((x) => x !== '').join('/');
  return joined ? normalize(joined) : '.';
}

/** MD の相対パス（区切りは '/'）の親フォルダ。直下なら '.' */
export function dirname(p) {
  if (!p) return '.';
  let end = p.length;
  while (end > 1 && p[end - 1] === '/') end--;
  const i = p.lastIndexOf('/', end - 1);
  if (i < 0) return '.';
  if (i === 0) return '/';
  return p.slice(0, i);
}
