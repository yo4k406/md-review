/**
 * MD のブロック分割と、指摘の紐づけ直し。
 * スキル（Node）とデスクトップ版（WebView2）の両方で動くよう、Node の API には依存しない。
 * ※ ハッシュの値が変わると既存の指摘が全部外れる。中身を変えたら test/ を必ず通すこと。
 */
import { sha1 } from './sha1.js';

/** 表記ゆれを吸収した比較用テキスト */
export function normalize(s) {
  return s.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export function sha(s) {
  return sha1(s).slice(0, 10);
}

/** 見出し記号やリスト記号を落として「中身」だけにする */
function contentOf(raw, type) {
  let s = raw;
  if (type === 'heading') s = s.replace(/^#{1,6}\s*/, '');
  if (type === 'list') s = s.replace(/^\s*([-*+]|\d+[.)])\s+/gm, '');
  if (type === 'quote') s = s.replace(/^\s*>\s?/gm, '');
  return normalize(s);
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*)$/;

/**
 * MD をブロックに割る。ブロック = 見出し / 段落 / リスト / 表 / 引用 / コード。
 * ファイルには一切書き込まない。紐づけに使う情報はすべてここで作る。
 */
export function splitBlocks(md) {
  const lines = md.replace(/^\uFEFF/, '').split(/\r?\n/); // BOM が残ると、1行目が見出し・front matter と分からない
  const blocks = [];
  const stack = []; // 見出しパス [{level, text}]
  let i = 0;

  // front matter は丸ごと1ブロック
  if (/^---\s*$/.test(lines[0] || '')) {
    let j = 1;
    while (j < lines.length && !/^---\s*$/.test(lines[j])) j++;
    if (j < lines.length) {
      pushBlock('frontmatter', lines.slice(0, j + 1), 0);
      i = j + 1;
    }
  }

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    const fence = line.match(FENCE);
    if (fence) {
      const start = i;
      const marker = fence[1];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(marker)) i++;
      pushBlock('code', lines.slice(start, i + 1), start);
      continue;
    }

    const h = line.match(HEADING);
    if (h) {
      const level = h[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      pushBlock('heading', [line], i);
      stack.push({ level, text: h[2].trim() });
      continue;
    }

    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) continue; // 水平線は指摘対象にしない

    // 空行 / 見出し / フェンスまでを1ブロックに束ねる
    const start = i;
    while (
      i + 1 < lines.length &&
      lines[i + 1].trim() &&
      !HEADING.test(lines[i + 1]) &&
      !FENCE.test(lines[i + 1]) &&
      !/^\s*(---|\*\*\*|___)\s*$/.test(lines[i + 1])
    ) i++;

    const chunk = lines.slice(start, i + 1);
    const head = chunk[0].trim();
    let type = 'para';
    if (/^([-*+]|\d+[.)])\s/.test(head)) type = 'list';
    else if (head.startsWith('|')) type = 'table';
    else if (head.startsWith('>')) type = 'quote';
    pushBlock(type, chunk, start);
  }

  // 近傍ハッシュ（本文が変わっても上下から復元できるように）
  blocks.forEach((b, idx) => {
    b.index = idx;
    b.prevHash = idx > 0 ? blocks[idx - 1].hash : null;
    b.nextHash = idx < blocks.length - 1 ? blocks[idx + 1].hash : null;
  });

  return blocks;

  function pushBlock(type, chunk, line) {
    const raw = chunk.join('\n');
    const content = contentOf(raw, type);
    if (!content) return;
    blocks.push({
      type,
      raw,
      line: line + 1,
      content,
      hash: sha(content),
      path: stack.map((s) => s.text),
    });
  }
}

/**
 * テキストファイル（.txt / .log / .json など）をブロックに割る。空行で区切ったまとまりが1ブロック。
 * 見出しは無いので path は空。ハッシュの作り方は MD と同じなので、紐づけ直し（relink）もそのまま効く。
 */
export function splitTextBlocks(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const start = i;
    while (i + 1 < lines.length && lines[i + 1].trim()) i++;
    const raw = lines.slice(start, i + 1).join('\n');
    const content = normalize(raw);
    blocks.push({ type: 'text', raw, line: start + 1, content, hash: sha(content), path: [] });
  }
  blocks.forEach((b, idx) => {
    b.index = idx;
    b.prevHash = idx > 0 ? blocks[idx - 1].hash : null;
    b.nextHash = idx < blocks.length - 1 ? blocks[idx + 1].hash : null;
  });
  return blocks;
}

/* ---------- 再マッチ ---------- */

function bigrams(s) {
  const g = new Set();
  for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
  return g;
}

/** Dice係数。0〜1 */
export function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return (2 * hit) / (A.size + B.size);
}

const SIM_THRESHOLD = 0.62;

/**
 * 指摘を現在のブロックに繋ぎ直す。
 * 1) ハッシュ完全一致 → 2) 前後ブロックの一致 → 3) 見出しパス配下で引用の類似 → orphan
 */
export function relink(comments, blocks) {
  const byHash = new Map();
  for (const b of blocks) {
    if (!byHash.has(b.hash)) byHash.set(b.hash, []);
    byHash.get(b.hash).push(b);
  }
  // 以前は BOM 付きの MD の先頭の見出しを、記号ごと段落（"# 概要"）として記録していた。その指摘が外れないようにする
  if (blocks[0]?.type === 'heading') {
    const old = sha(normalize(blocks[0].raw));
    if (!byHash.has(old)) byHash.set(old, [blocks[0]]);
  }

  return comments.map((c) => {
    const out = { ...c };
    // ファイル全体・フォルダ全体への指摘は、どのブロックにも紐づけない（MD を直しても追いかける必要がない）
    if (c.scope === 'doc' || c.scope === 'folder') {
      out.blockIndex = null;
      out.match = { how: 'doc', score: 1 };
      return out;
    }
    const a = c.anchor || {};

    // 0) ハッシュの無いアンカー（AIの提案。Claude は見出しのパスと本文だけを書く）
    if (!a.hash && (a.content || c.quote)) {
      const hit = findLoose(a, c.quote, blocks);
      if (hit) return link(out, hit, 'exact');
    }

    // 1) 完全一致（同じハッシュが複数あるときは元の位置に近い方）
    const exact = byHash.get(a.hash);
    if (exact && exact.length) {
      const hit = exact.reduce((best, b) =>
        Math.abs(b.index - (a.index ?? 0)) < Math.abs(best.index - (a.index ?? 0)) ? b : best
      );
      return link(out, hit, 'exact');
    }

    // 2) 前後のブロックが健在なら、その間にいるはず
    if (a.prevHash || a.nextHash) {
      const prev = a.prevHash ? byHash.get(a.prevHash)?.[0] : null;
      const next = a.nextHash ? byHash.get(a.nextHash)?.[0] : null;
      let cand = null;
      if (prev && next && next.index - prev.index === 2) cand = blocks[prev.index + 1];
      else if (prev && blocks[prev.index + 1]) cand = blocks[prev.index + 1];
      else if (next && blocks[next.index - 1]) cand = blocks[next.index - 1];
      if (cand && cand.type === a.type) return link(out, cand, 'neighbor');
    }

    // 3) 同じ見出しの下で、引用文にいちばん似ているブロック
    const needle = normalize(a.quote || a.content || '');
    const scope = blocks.filter((b) => sameHeadingPath(b.path, a.path || []));
    const pool = scope.length ? scope : blocks;
    let best = null, bestScore = 0;
    for (const b of pool) {
      const s = similarity(needle, b.content);
      if (s > bestScore) { bestScore = s; best = b; }
    }
    if (best && bestScore >= SIM_THRESHOLD) return link(out, best, 'fuzzy', bestScore);

    out.match = { how: 'orphan', score: bestScore, hint: best ? best.index : null };
    out.blockIndex = null;
    return out;
  });

  function link(c, b, how, score) {
    c.blockIndex = b.index;
    c.match = { how, score: score ?? 1 };
    // 追従できたら現在の姿でアンカーを更新しておく（次回の完全一致率が上がる）
    c.anchor = {
      ...c.anchor,
      hash: b.hash, index: b.index, type: b.type,
      path: b.path, prevHash: b.prevHash, nextHash: b.nextHash,
      content: b.content,
    };
    return c;
  }
}

/**
 * ハッシュの無いアンカーの行き先。見出しが同じブロックを優先し、
 * ① 本文の一致（Claude は記号つきの原文を書くこともあるので、記号を落とした形とも比べる）→ ② 引用を含むブロック
 */
function findLoose(a, quote, blocks) {
  const scoped = blocks.filter((b) => sameHeadingPath(b.path, a.path || []));
  const pools = scoped.length && scoped.length < blocks.length ? [scoped, blocks] : [blocks];
  if (a.content) {
    const raw = normalize(String(a.content));
    const want = new Set([raw, ...['heading', 'list', 'quote'].map((t) => contentOf(String(a.content), t))]);
    for (const pool of pools) {
      const hit = pool.find((b) => want.has(b.content) || normalize(b.raw) === raw);
      if (hit) return hit;
    }
  }
  if (quote) {
    const q = normalize(String(quote));
    for (const pool of pools) {
      const hit = q && pool.find((b) => b.content.includes(q) || normalize(b.raw).includes(q));
      if (hit) return hit;
    }
  }
  return null;
}

function sameHeadingPath(a, b) {
  if (!b.length) return true;
  return a.length && b.length && a[a.length - 1] === b[b.length - 1];
}

