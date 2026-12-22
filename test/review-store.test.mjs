// core/review-store.js（スキルとアプリで共通の「指摘の管理」）を、メモリ上の偽のファイルで確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReviewStore, nextId } from '../core/review-store.js';
import { marked } from 'marked';

/** メモリ上のファイル。更新時刻は書くたびに増える */
function fakeFs(md) {
  let clock = 1000;
  let failAi = false; // AIのファイルへの書き込みを失敗させる
  const files = new Map(); // rel(md) -> {text, mtime}, 'json:'+rel -> {text, mtime}
  for (const [rel, text] of Object.entries(md)) files.set(rel, { text, mtime: ++clock });
  const io = {
    listDocs: async () => Object.keys(md),
    readMd: async (rel) => ({ ...files.get(rel) }),
    readComments: async (rels) => rels.filter((r) => files.has('json:' + r)).map((r) => ({ rel: r, ...files.get('json:' + r) })),
    writeComments: async (rel, text, expect) => {
      const cur = files.get('json:' + rel)?.mtime ?? 0;
      if (cur !== expect) return { ok: false, mtime: cur };
      if (text === null) { files.delete('json:' + rel); return { ok: true, mtime: 0 }; }
      files.set('json:' + rel, { text, mtime: ++clock });
      return { ok: true, mtime: clock };
    },
    statDocs: async (rels) => rels.map((r) => ({ rel: r, md_mtime: files.get(r)?.mtime ?? null, json_mtime: files.get('json:' + r)?.mtime ?? 0, ai_mtime: files.get('ai:' + r)?.mtime ?? 0 })),
    readAi: async (rel) => (files.has('ai:' + rel) ? { ...files.get('ai:' + rel) } : null),
    readAiMany: async (rels) => rels.filter((r) => files.has('ai:' + r)).map((r) => ({ rel: r, ...files.get('ai:' + r) })),
    writeAi: async (rel, text, expect) => {
      if (failAi) throw new Error('使用中');
      const cur = files.get('ai:' + rel)?.mtime ?? 0;
      if (cur !== expect) return { ok: false, mtime: cur };
      if (text === null) { files.delete('ai:' + rel); return { ok: true, mtime: 0 }; }
      files.set('ai:' + rel, { text, mtime: ++clock });
      return { ok: true, mtime: clock };
    },
  };
  return {
    io,
    json: (rel) => (files.has('json:' + rel) ? JSON.parse(files.get('json:' + rel).text) : null),
    /** 外から書き換える（Claude が直した、など） */
    writeJson: (rel, obj) => files.set('json:' + rel, { text: JSON.stringify(obj, null, 2) + '\n', mtime: ++clock }),
    writeMd: (rel, text) => files.set(rel, { text, mtime: ++clock }),
    /** AIの下見の結果を書く（Claude が書いた） */
    writeAi: (rel, obj) => files.set('ai:' + rel, { text: typeof obj === 'string' ? obj : JSON.stringify(obj), mtime: ++clock }),
    ai: (rel) => files.get('ai:' + rel)?.text ?? null,
    aiJson: (rel) => (files.has('ai:' + rel) ? JSON.parse(files.get('ai:' + rel).text) : null),
    failAi: (v) => { failAi = v; },
  };
}

const MD = '# 見出し\n\n一つ目の段落。\n\n二つ目の段落。\n';
const make = (f) => new ReviewStore({ root: 'R', firstDoc: null, io: f.io, marked, mediaUrl: (r) => '/media/' + r, statEveryMs: 0 });
const api = (s, p, method = 'GET', body) => s.handle(new URL('http://x' + p), method, body);
const q = '?doc=a.md';

test('review-store: nextId は最大の番号 + 1', () => {
  assert.equal(nextId([]), 'c-001');
  assert.equal(nextId([{ id: 'c-002' }, { id: 'c-010' }]), 'c-011');
});

test('review-store: 追加・状態変更・削除で指摘ファイルが変わる。0件になればファイルを消す', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  assert.equal(f.json('a.md'), null); // 開いただけでは作らない
  const [st, c] = await api(s, '/api/comments' + q, 'POST', { blockIndex: 1, body: '直して', quote: '一つ目' });
  assert.equal(st, 200);
  assert.equal(c.id, 'c-001');
  assert.equal(f.json('a.md').comments[0].body, '直して');
  assert.equal(f.json('a.md').source, 'a.md');
  assert.equal('match' in f.json('a.md').comments[0], false); // 内部の項目は書かない

  await api(s, `/api/comments/c-001${q}`, 'PATCH', JSON.stringify({ status: 'applied', reply: '直した' }));
  assert.equal(f.json('a.md').comments[0].status, 'applied');

  // 本文の書き直し（画面の「編集」）。状態と返信はそのまま
  await api(s, `/api/comments/c-001${q}`, 'PATCH', JSON.stringify({ body: '書き直した' }));
  const edited = f.json('a.md').comments[0];
  assert.deepEqual([edited.body, edited.status, edited.reply], ['書き直した', 'applied', '直した']);

  const [ds] = await api(s, `/api/comments/c-001${q}`, 'DELETE');
  assert.equal(ds, 200);
  assert.equal(f.json('a.md'), null);
  assert.equal((await api(s, `/api/comments/c-009${q}`, 'DELETE'))[0], 404);
});

test('review-store: 書く前に外部で JSON が変わっていたら、読み直してから同じ操作をやり直す', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  await api(s, '/api/comments' + q, 'POST', { blockIndex: 1, body: 'A' });
  // Claude が返信を書いた（アプリはまだ知らない）
  const j = f.json('a.md');
  j.comments[0].reply = 'Claude の返信';
  f.writeJson('a.md', j);
  const [st, c] = await api(s, '/api/comments' + q, 'POST', { blockIndex: 2, body: 'B' });
  assert.equal(st, 200);
  assert.equal(c.id, 'c-002');
  const now = f.json('a.md').comments;
  assert.deepEqual(now.map((x) => x.body), ['A', 'B']);
  assert.equal(now[0].reply, 'Claude の返信'); // 相手の変更が残る
});

test('review-store: 外部で JSON が変わったら refresh で読み直す', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  await api(s, '/api/comments' + q, 'POST', { blockIndex: 1, body: 'A' });
  const v1 = (await api(s, '/api/state' + q))[1].version;
  const j = f.json('a.md');
  j.comments[0].status = 'wontfix';
  f.writeJson('a.md', j);
  assert.deepEqual(await s.refresh(['a.md']), ['a.md']);
  const [, st] = await api(s, '/api/state' + q);
  assert.equal(st.comments[0].status, 'wontfix');
  assert.equal(st.version, v1); // 本文は変わっていないので、画面は読み直さずカードだけ描き直す
  assert.deepEqual(await s.refresh(['a.md']), []); // 変わっていなければ何もしない
});

test('review-store: 版が上がるのは本文の中身が変わったときだけ', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  const v1 = (await api(s, '/api/state' + q))[1].version;
  f.writeMd('a.md', MD); // 保存し直しただけ（更新時刻だけ変わる）
  assert.deepEqual(await s.refresh(['a.md']), ['a.md']);
  assert.equal((await api(s, '/api/state' + q))[1].version, v1);
  f.writeMd('a.md', MD + '\n追記した段落。\n');
  await s.refresh(['a.md']);
  assert.ok((await api(s, '/api/state' + q))[1].version > v1);
});

test('review-store: MD と JSON が同時に変わったら、メモリ上の古い指摘ではなくファイルから読む', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  await api(s, '/api/comments' + q, 'POST', { blockIndex: 1, body: 'A' });
  const j = f.json('a.md');
  j.comments[0].status = 'applied';
  j.comments[0].reply = '本文を直した';
  f.writeJson('a.md', j);
  f.writeMd('a.md', MD.replace('一つ目の段落。', '一つ目の段落を直した。'));
  await s.refresh(['a.md']);
  const [, st] = await api(s, '/api/state' + q);
  assert.equal(st.comments[0].status, 'applied');
  assert.equal(st.comments[0].reply, '本文を直した');
});

test('review-store: 紐づけが外れた未対応の指摘は対応済みにし、ファイルにも書き戻す', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  await api(s, '/api/comments' + q, 'POST', { blockIndex: 1, body: 'A' });
  f.writeMd('a.md', '# 別の見出し\n\nまったく別の本文。\n');
  await s.refresh(['a.md']);
  const [, st] = await api(s, '/api/state' + q);
  assert.deepEqual([st.comments[0].match.how, st.comments[0].status], ['orphan', 'applied']);
  assert.equal(f.json('a.md').comments[0].status, 'applied');
  const [, d] = await api(s, '/api/docs');
  assert.deepEqual([d.docs[0].open, d.docs[0].total], [0, 1]);
});

test('review-store: 一覧は件数を数え、知らない doc は 400', async () => {
  const f = fakeFs({ 'b.md': MD, 'sub/a.md': MD });
  const s = make(f);
  let count = -1;
  s.onCount = (n) => (count = n);
  await api(s, '/api/comments?doc=sub/a.md', 'POST', { blockIndex: 1, body: 'A' });
  const [, d] = await api(s, '/api/docs');
  assert.deepEqual(d.docs.map((x) => [x.rel, x.dir, x.name, x.open]), [['b.md', '', 'b.md', 0], ['sub/a.md', 'sub', 'a.md', 1]]);
  assert.equal(count, 1);
  assert.equal((await api(s, '/api/state?doc=nope.md'))[0], 400);
});

test('review-store: ファイル全体への指摘（scope: "doc"）はアンカーなしで保存し、MD を直しても残る', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  const [st, c] = await api(s, '/api/comments' + q, 'POST', { scope: 'doc', body: '全体的に用語を揃えたい', blockIndex: 1, quote: '無視される' });
  assert.equal(st, 200);
  assert.deepEqual([c.id, c.scope, c.anchor, c.quote], ['c-001', 'doc', null, null]);
  const saved = f.json('a.md').comments[0];
  assert.deepEqual([saved.scope, saved.anchor], ['doc', null]);

  // MD をすっかり書き換えても、紐づけ切れ（orphan）にならない
  f.writeMd('a.md', '# 別の見出し\n\nまったく別の本文。\n');
  await s.refresh(['a.md']);
  const [, state] = await api(s, '/api/state' + q);
  assert.deepEqual([state.comments[0].match.how, state.comments[0].blockIndex], ['doc', null]);
  assert.equal(f.json('a.md').comments[0].anchor, null); // 書き戻しでもアンカーを作らない

  // 段落への指摘と同じく、状態を変えられ、件数にも数える
  await api(s, `/api/comments/c-001${q}`, 'PATCH', { status: 'applied', reply: '揃えた' });
  assert.equal(f.json('a.md').comments[0].status, 'applied');
  const [, d] = await api(s, '/api/docs');
  assert.deepEqual([d.docs[0].open, d.docs[0].total], [0, 1]);
});

test('review-store: 指摘ファイルに書けなければ、メモリにも残さずエラーを返す（あとで読み直して消えない）', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  await api(s, '/api/comments' + q, 'POST', { scope: 'doc', body: '一件目' });
  const write = f.io.writeComments;
  let locked = true;
  f.io.writeComments = async (...a) => { if (locked) throw new Error('アクセスが拒否されました。 (os error 5)'); return write(...a); };

  // 追加：書けない → 503、メモリにも無い
  const [st, e] = await api(s, '/api/comments' + q, 'POST', { scope: 'doc', body: '二件目' });
  assert.equal(st, 503);
  assert.match(e.error, /書き込めませんでした/);
  let [, state] = await api(s, '/api/state' + q);
  assert.deepEqual(state.comments.map((c) => c.body), ['一件目']);

  // 編集・削除：書けない → 503、メモリは元のまま
  assert.equal((await api(s, '/api/comments/c-001' + q, 'PATCH', { body: '直した' }))[0], 503);
  assert.equal((await api(s, '/api/comments/c-001' + q, 'DELETE'))[0], 503);
  [, state] = await api(s, '/api/state' + q);
  assert.deepEqual(state.comments.map((c) => c.body), ['一件目']);

  // 書けるようになれば、そのまま保存できる
  locked = false;
  assert.equal((await api(s, '/api/comments' + q, 'POST', { scope: 'doc', body: '二件目' }))[0], 200);
  assert.deepEqual(f.json('a.md').comments.map((c) => [c.id, c.body]), [['c-001', '一件目'], ['c-002', '二件目']]);
});

test('review-store: 指摘ファイルが読めない・壊れているときは、手元の指摘を消さず、上書きもしない', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  await api(s, '/api/comments' + q, 'POST', { scope: 'doc', body: '一件目' });
  // 外で書きかけ（壊れた JSON）になった
  f.writeJson('a.md', { comments: [] });
  const read = f.io.readComments;
  f.io.readComments = async (rels) => (await read(rels)).map((r) => ({ ...r, text: '{"comments": [' }));
  let [, state] = await api(s, '/api/state' + q);
  assert.deepEqual(state.comments.map((c) => c.body), ['一件目']); // 消えない
  const [st] = await api(s, '/api/comments/c-001' + q, 'PATCH', { body: '直した' });
  assert.equal(st, 503); // 読めない JSON の上に書かない
  assert.equal(f.json('a.md').comments.length, 0);

  // 読めるようになれば、ファイルの内容に合わせる
  f.io.readComments = read;
  f.writeJson('a.md', { comments: [{ id: 'c-001', scope: 'doc', body: 'Claude が直した', status: 'applied', quote: null, anchor: null }] });
  await s.refresh(['a.md']); // 監視からの通知と同じ（/api/state の確認は同じミリ秒だと飛ばされる）
  [, state] = await api(s, '/api/state' + q);
  assert.deepEqual(state.comments.map((c) => [c.body, c.status]), [['Claude が直した', 'applied']]);
});

test('review-store: AIの提案（ai.json）を読み、段落に紐づけて /api/state で返す。書き戻さない', async () => {
  const f = fakeFs({ 'a.md': MD });
  const s = make(f);
  let [, st] = await api(s, '/api/state' + q);
  assert.deepEqual(st.ai.proposals, []);
  const v = st.version;

  const raw = { source: 'a.md', proposals: [{ id: 'a-001', viewpoint: '表記揺れ', body: '揃える', quote: '二つ目', status: 'proposed', anchor: { path: ['見出し'], content: '二つ目の段落。' } }] };
  f.writeAi('a.md', raw);
  assert.deepEqual(await s.refresh(['a.md']), ['a.md']);
  [, st] = await api(s, '/api/state' + q);
  assert.equal(st.version, v, 'ai.json だけの変化では版を上げない');
  assert.equal(st.ai.proposals.length, 1);
  assert.equal(st.ai.proposals[0].blockIndex, 2);
  assert.equal(st.ai.proposals[0].viewpoint, '表記揺れ');
  assert.equal(f.ai('a.md'), JSON.stringify(raw), 'ai.json は書き換えない');
  assert.equal(f.json('a.md'), null, '指摘ファイルは作らない');

  // MD を直しても追いかける
  f.writeMd('a.md', '# 見出し\n\n足した段落。\n\n一つ目の段落。\n\n二つ目の段落。\n');
  await s.refresh(['a.md']);
  [, st] = await api(s, '/api/state' + q);
  assert.equal(st.ai.proposals[0].blockIndex, 3);

  // 壊れた ai.json（書いている途中）は、手元の提案のまま表示を続ける
  f.writeAi('a.md', '{"proposals": [');
  await s.refresh(['a.md']);
  [, st] = await api(s, '/api/state' + q);
  assert.equal(st.ai.proposals.length, 1);
});

const AI = () => ({
  source: 'a.md',
  note: '残す項目',
  proposals: [
    { id: 'a-001', viewpoint: '表記揺れ', body: '揃える', quote: '二つ目', status: 'proposed', anchor: { path: ['見出し'], content: '二つ目の段落。' } },
    { id: 'a-002', viewpoint: '曖昧な表現', body: '具体的に', quote: null, status: 'proposed', anchor: { path: ['見出し'], content: '一つ目の段落。' } },
  ],
});

test('review-store: 採用すると、直した本文で指摘になり、提案は adopted になる。アンカーも書き戻す', async () => {
  const f = fakeFs({ 'a.md': MD });
  f.writeAi('a.md', AI());
  const s = make(f);
  let [st, docs] = await api(s, '/api/docs');
  assert.equal(docs.docs[0].ai, 2, 'ツリーに未判断の件数');

  const [code, c] = await api(s, '/api/ai/a-001/adopt' + q, 'POST', { body: '「二つ目」の書き方を揃える' });
  assert.equal(code, 200);
  const saved = f.json('a.md').comments[0];
  assert.equal(saved.id, c.id);
  assert.equal(saved.body, '「二つ目」の書き方を揃える');
  assert.equal(saved.author, 'ai');
  assert.equal(saved.aiId, 'a-001');
  assert.equal(saved.status, 'open');
  assert.equal(saved.quote, '二つ目');
  assert.equal(saved.anchor.content, '二つ目の段落。');
  assert.ok(saved.anchor.hash);

  const a = f.aiJson('a.md');
  assert.equal(a.note, '残す項目', 'ほかの項目は残す');
  assert.equal(a.proposals[0].status, 'adopted');
  assert.equal(a.proposals[0].adoptedAs, c.id);
  assert.ok(a.proposals[0].decided);
  assert.ok(a.proposals[0].anchor.hash, '紐づけたアンカーを書き戻す');
  assert.equal('blockIndex' in a.proposals[0], false, '画面用の項目は書かない');

  [st, docs] = await api(s, '/api/docs');
  assert.equal(docs.docs[0].ai, 1);
  assert.equal(docs.docs[0].open, 1);

  // 二度は採用できない
  const [again] = await api(s, '/api/ai/a-001/adopt' + q, 'POST', { body: 'x' });
  assert.equal(again, 409);
});

test('review-store: ai.json に書けなくても、指摘の aiId から採用済みと分かる（二重に採用しない）', async () => {
  const f = fakeFs({ 'a.md': MD });
  f.writeAi('a.md', AI());
  const s = make(f);
  await api(s, '/api/state' + q);
  f.failAi(true);
  const [code] = await api(s, '/api/ai/a-002/adopt' + q, 'POST', {});
  assert.equal(code, 200, '指摘はできる');
  assert.equal(f.json('a.md').comments[0].body, '具体的に', '本文を送らなければ提案の文のまま');
  assert.equal(f.aiJson('a.md').proposals[1].status, 'proposed', 'ai.json は書けていない');
  const [, st] = await api(s, '/api/state' + q);
  const p = st.ai.proposals.find((x) => x.id === 'a-002');
  assert.equal(p.status, 'adopted');
  assert.equal(p.adoptedAs, 'c-001');
  f.failAi(false);
  const [again] = await api(s, '/api/ai/a-002/adopt' + q, 'POST', {});
  assert.equal(again, 409);
});

test('review-store: 却下と戻す。却下中は採用できない。採用済みは却下できない', async () => {
  const f = fakeFs({ 'a.md': MD });
  f.writeAi('a.md', AI());
  const s = make(f);
  let [code, p] = await api(s, '/api/ai/a-001/reject' + q, 'POST', { reason: '意図して書き分けている' });
  assert.equal(code, 200);
  assert.equal(f.aiJson('a.md').proposals[0].status, 'rejected');
  assert.equal(f.aiJson('a.md').proposals[0].reason, '意図して書き分けている');
  assert.equal(f.json('a.md'), null, '指摘は作らない');
  [code] = await api(s, '/api/ai/a-001/adopt' + q, 'POST', {});
  assert.equal(code, 409);
  [code] = await api(s, '/api/ai/a-001/restore' + q, 'POST', {});
  assert.equal(code, 200);
  const back = f.aiJson('a.md').proposals[0];
  assert.equal(back.status, 'proposed');
  assert.equal('reason' in back, false);

  await api(s, '/api/ai/a-002/adopt' + q, 'POST', {});
  [code] = await api(s, '/api/ai/a-002/reject' + q, 'POST', {});
  assert.equal(code, 409);
  [code] = await api(s, '/api/ai/a-999/reject' + q, 'POST', {});
  assert.equal(code, 404);
});

test('review-store: 外で ai.json が書き換えられていたら、読み直してから却下する（相手の変更を消さない）', async () => {
  const f = fakeFs({ 'a.md': MD });
  f.writeAi('a.md', AI());
  const s = make(f);
  await api(s, '/api/state' + q);
  const changed = AI();
  changed.proposals.push({ id: 'a-003', viewpoint: '抜けと漏れ', body: '足りない', status: 'proposed', anchor: { path: ['見出し'], content: '一つ目の段落。' } });
  f.writeAi('a.md', changed); // 下見のやり直し（refresh の前）
  const [code] = await api(s, '/api/ai/a-002/reject' + q, 'POST', {});
  assert.equal(code, 200);
  const a = f.aiJson('a.md');
  assert.equal(a.proposals.length, 3, '外で足された提案が残る');
  assert.equal(a.proposals[1].status, 'rejected');
});

test('review-store: 要約（summary）をマークダウンとして描いて返す。MD が後で保存されていれば stale', async () => {
  const f = fakeFs({ 'a.md': MD, 'b.png': '' });
  // 要約だけの ai.json（提案は無い）。fakeFs の更新時刻は 1000 台なので、それより前の時刻で「古い」を作る
  f.writeAi('a.md', { source: 'a.md', summary: { body: '- **目的**: 試す', created: '2026-12-11T05:00:00.000Z' }, proposals: [] });
  const s = make(f);
  let [, st] = await api(s, '/api/state' + q);
  assert.equal(st.ai.summaryable, true);
  assert.match(st.ai.summary.html, /<strong>目的<\/strong>/);
  assert.equal(st.ai.summary.stale, false);
  assert.deepEqual(st.ai.proposals, []);

  f.writeAi('a.md', { source: 'a.md', summary: { body: '古い要約', created: '1969-12-31T23:59:50.000Z' } });
  await s.refresh(['a.md']);
  [, st] = await api(s, '/api/state' + q);
  assert.equal(st.ai.summary.stale, true);

  // 本文が空の要約は無いものとして扱う
  f.writeAi('a.md', { summary: { body: '  ' } });
  await s.refresh(['a.md']);
  [, st] = await api(s, '/api/state' + q);
  assert.equal(st.ai.summary, null);

  [, st] = await api(s, '/api/state?doc=b.png');
  assert.equal(st.ai.summaryable, false, '画像は要約できない');
});

test('review-store: 下見の観点の一覧。root の .review/観点.md があればそれ、無ければ既定。起動できなければコピー', async () => {
  const f = fakeFs({ 'a.md': MD });
  f.io.defaultViewpoints = async () => '## 既定の観点\n- 既定: 選ぶ\n\n指示';
  f.io.readViewpoints = async () => null;
  const s = make(f);
  let [st, r] = await api(s, '/api/ai/viewpoints');
  assert.equal(st, 200);
  assert.equal(r.source, 'default');
  assert.equal(r.mode, 'copy', 'runClaude が無ければコピー');
  assert.deepEqual(r.viewpoints, [{ name: '既定の観点', scope: 'file', def: true, body: '指示' }]);
  f.io.readViewpoints = async () => '## チームの観点\n- 範囲: フォルダ\n\nうちの決まり';
  [, r] = await api(s, '/api/ai/viewpoints');
  assert.equal(r.source, 'folder');
  assert.equal(r.viewpoints[0].name, 'チームの観点');

  // コピーのときは依頼文を返す（時刻は入れない）。範囲が「このファイル」なら、フォルダの観点は入れない
  [st, r] = await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'review', scope: 'file', viewpoints: ['チームの観点'] }));
  assert.equal(r.mode, 'copy');
  assert.match(r.text, /^docair で R[\\/]a\.md を下見して。（docair:precheck エージェントに任せること）/);
  assert.doesNotMatch(r.text, /チームの観点|今の時刻/);
  [, r] = await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'review', scope: 'folder', viewpoints: ['チームの観点'], extra: '新人目線で' }));
  assert.match(r.text, /^docair で R を下見して/);
  assert.match(r.text, /## チームの観点\nうちの決まり/);
  assert.match(r.text, /ほかに見てほしいこと: 新人目線で/);
});

test('review-store: アプリから Claude Code を起動する。動いている間は採用・却下できず、終わったら件数を数える', async () => {
  const f = fakeFs({ 'a.md': MD, 'b.md': MD });
  f.writeAi('a.md', { proposals: [{ id: 'a-001', body: '前からある', status: 'proposed', anchor: null, scope: 'doc' }] });
  let finish;
  const calls = [];
  f.io.findClaude = async () => 'claude.exe';
  f.io.defaultViewpoints = async () => '';
  f.io.runClaude = (prompt, deny) => { calls.push({ prompt, deny }); return new Promise((res) => { finish = res; }); };
  f.io.cancelClaude = async () => finish({ ok: false, cancelled: true });
  const s = make(f);
  const runs = [];
  s.onRun = (r) => runs.push(r.state);
  await api(s, '/api/state' + q);

  let [st, r] = await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'review', scope: 'folder' }));
  assert.equal(st, 200);
  assert.equal(r.mode, 'run');
  assert.match(calls[0].prompt, /今の時刻は \d{4}-/, 'Bash が使えないので時刻を渡す');
  assert.ok(calls[0].deny.includes('Edit(**/*.md)') && calls[0].deny.includes('Edit(**/*.comments.json)'));
  assert.ok(!calls[0].deny.some((d) => d.includes('*.json)') && !d.includes('comments')), 'ai.json は禁止しない');
  [, r] = await api(s, '/api/state' + q);
  assert.equal(r.run.state, 'running');
  [st] = await api(s, '/api/ai/a-001/reject' + q, 'POST', '{}');
  assert.equal(st, 409, '下見の最中は却下できない');
  [st] = await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'summary' }));
  assert.equal(st, 409, '同時に2つは動かさない');

  // Claude が b.md に提案を書いて終わる
  f.writeAi('b.md', { proposals: [{ id: 'a-001', body: 'x', status: 'proposed', anchor: null, scope: 'doc' }, { id: 'a-002', body: 'y', status: 'proposed', anchor: null, scope: 'doc' }] });
  finish({ ok: true });
  await new Promise((res) => setTimeout(res, 20));
  [, r] = await api(s, '/api/state' + q);
  assert.equal(r.run.state, 'done');
  assert.deepEqual(r.run.counts, { all: 3, doc: 1 });
  assert.deepEqual(runs, ['running', 'done']);
  [st] = await api(s, '/api/ai/a-001/reject' + q, 'POST', '{}');
  assert.equal(st, 200, '終われば却下できる');

  // 取り消し
  await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'summary' }));
  assert.match(calls[1].prompt, /を要約して。\n/, 'アプリから起動するときは作法を書かない（エージェントが持つ）');
  assert.doesNotMatch(calls[1].prompt, /スキル|エージェントに任せる/);
  [st] = await api(s, '/api/ai/cancel', 'POST');
  assert.equal(st, 200);
  await new Promise((res) => setTimeout(res, 20));
  [, r] = await api(s, '/api/state' + q);
  assert.equal(r.run.state, 'cancelled');

  // 失敗
  f.io.runClaude = async () => ({ ok: false, err: 'API Error: 500' });
  await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'summary' }));
  await new Promise((res) => setTimeout(res, 20));
  [, r] = await api(s, '/api/state' + q);
  assert.equal(r.run.state, 'failed');
  assert.equal(r.run.err, 'API Error: 500');
});

test('review-store: 正常に終わっても ai.json が書かれていなければ empty（Claude が質問して終わった、など）', async () => {
  const f = fakeFs({ 'a.md': MD });
  f.io.findClaude = async () => 'claude.exe';
  f.io.runClaude = async (prompt) => {
    assert.match(prompt, /質問はしない/);
    return { ok: true, out: 'どちらで進めましょうか？' };
  };
  const s = make(f);
  await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'summary' }));
  await new Promise((res) => setTimeout(res, 20));
  let [, r] = await api(s, '/api/state' + q);
  assert.equal(r.run.state, 'empty');
  assert.equal(r.run.out, 'どちらで進めましょうか？');

  f.io.runClaude = async () => { f.writeAi('a.md', { summary: { body: '- 要約', created: new Date().toISOString() } }); return { ok: true }; };
  await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'summary' }));
  await new Promise((res) => setTimeout(res, 20));
  [, r] = await api(s, '/api/state' + q);
  assert.equal(r.run.state, 'done');
  assert.ok(r.ai.summary);
});

test('review-store: Office の要約だけ Bash を使わせ、元のファイルが変わったら知らせる。MD の要約と下見は今までどおり', async () => {
  const f = fakeFs({ 'a.md': MD, 'b.docx': '', 'c.pdf': '', 'd.png': '' });
  f.io.findClaude = async () => 'claude.exe';
  const calls = [];
  let touch = null;
  f.io.runClaude = async (...args) => {
    calls.push(args);
    if (touch) f.writeMd(touch, '');
    f.writeAi(args[0].match(/docair で R[\\/](\S+) を/)[1], { summary: { body: '- 要約', created: new Date().toISOString() } });
    return { ok: true };
  };
  const s = make(f);
  const wait = () => new Promise((res) => setTimeout(res, 20));
  const sumOf = async (rel) => (await api(s, '/api/state?doc=' + rel))[1].ai.summaryable;
  assert.equal(await sumOf('b.docx'), true);
  assert.equal(await sumOf('c.pdf'), true);
  assert.equal(await sumOf('d.png'), false);
  assert.equal((await api(s, '/api/ai/run?doc=d.png', 'POST', JSON.stringify({ kind: 'summary' })))[0], 400);

  // MD の要約: 要約係のエージェントで、Bash なし。依頼文に Bash の行は無い
  await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'summary' }));
  await wait();
  assert.deepEqual(calls[0][2], { agent: 'summary', office: false });
  assert.doesNotMatch(calls[0][0], /Bash/);

  // PDF の要約: Read で読めるので Bash なし
  await api(s, '/api/ai/run?doc=c.pdf', 'POST', JSON.stringify({ kind: 'summary' }));
  await wait();
  assert.deepEqual(calls[1][2], { agent: 'summary', office: false });

  // Office の要約: Bash を使う。元のファイルが変わらなければ srcChanged は無い
  await api(s, '/api/ai/run?doc=b.docx', 'POST', JSON.stringify({ kind: 'summary' }));
  await wait();
  assert.deepEqual(calls[2][2], { agent: 'summary', office: true });
  assert.match(calls[2][0], /Bash（python か powershell）で中身の文字を取り出して読む/);
  let [, r] = await api(s, '/api/state?doc=b.docx');
  assert.equal(r.run.state, 'done');
  assert.equal(r.run.office, true);
  assert.ok(!r.run.srcChanged);
  assert.ok(r.ai.summary);

  // 要約の途中で元のファイルが変わったら srcChanged
  touch = 'b.docx';
  await api(s, '/api/ai/run?doc=b.docx', 'POST', JSON.stringify({ kind: 'summary' }));
  await wait();
  [, r] = await api(s, '/api/state?doc=b.docx');
  assert.equal(r.run.srcChanged, true);

  // 下見は下見係のエージェントで、Bash なし（今までどおり）
  touch = null;
  await api(s, '/api/ai/run' + q, 'POST', JSON.stringify({ kind: 'review', viewpoints: [] }));
  await wait();
  assert.deepEqual(calls.at(-1)[2], { agent: 'precheck', office: false });
});

test('review-store: 開いたフォルダ全体への指摘（空の名前）。件数・採用・1ファイルのときは無い', async () => {
  const f = fakeFs({ 'a.md': MD });
  // フォルダ全体には本文が無い。statDocs は「消えた」とみなされない値を返す（Rust・ブラウザ版と同じ）
  const stat = f.io.statDocs;
  f.io.statDocs = async (rels) => (await stat(rels)).map((s) => (s.rel === '' ? { ...s, md_mtime: 1 } : s));
  let counted = null;
  const s = make(f);
  s.onCount = (n) => { counted = n; };
  assert.equal(await s.canShow(''), true);
  const fq = '?doc=';
  let [st, r] = await api(s, '/api/state' + fq);
  assert.equal(st, 200);
  assert.equal(r.ai.summaryable, false, 'フォルダの要約は作らない');

  [st, r] = await api(s, '/api/comments' + fq, 'POST', JSON.stringify({ body: '資料が足りない' }));
  assert.equal(st, 200);
  assert.equal(r.scope, 'folder');
  assert.equal(r.anchor, null);
  assert.deepEqual(f.json('').comments.map((c) => c.scope), ['folder']);
  [, r] = await api(s, '/api/state' + fq);
  assert.equal(r.comments[0].match.how, 'doc');

  // ツリーの件数とタブの件数に入る
  [, r] = await api(s, '/api/docs');
  assert.deepEqual(r.folder, { open: 1, total: 1, ai: 0 });
  assert.equal(counted, 1);

  // フォルダ全体への提案を採用すると、フォルダ全体の指摘になる
  f.writeAi('', { proposals: [{ id: 'a-001', viewpoint: '構成', body: '用語集が無い', status: 'proposed', anchor: null, scope: 'folder' }] });
  await s.refresh(['']);
  [, r] = await api(s, '/api/docs');
  assert.equal(r.folder.ai, 1);
  [st, r] = await api(s, '/api/ai/a-001/adopt' + fq, 'POST', JSON.stringify({ body: '用語集を足す' }));
  assert.equal(st, 200);
  assert.equal(r.scope, 'folder');
  assert.equal(f.json('').comments.length, 2);
  assert.equal(f.aiJson('').proposals[0].status, 'adopted');

  // ページ
  const html = await s.renderPage('', { html: '{{TITLE}}|{{BODY}}', css: '', js: '' });
  assert.match(html, /^R（フォルダ全体）\|/);
  assert.match(html, /folder-file/);
  assert.match(html, /MD 1/);

  // ファイルを1つだけ開いたときは無い
  const one = new ReviewStore({ root: 'R', firstDoc: 'a.md', single: true, io: f.io, marked, mediaUrl: (x) => x, statEveryMs: 0 });
  assert.equal(await one.canShow(''), false);
  [, r] = await api(one, '/api/docs');
  assert.equal(r.folder, null);
});

test('review-store: ⟳（/api/reload）で一覧を作り直し、開いているファイルの外部変更も読み直す', async () => {
  const f = fakeFs({ 'a.md': MD, 'b.md': MD });
  const names = ['a.md'];
  const io = { ...f.io, listDocs: async () => names.slice() };
  const s = new ReviewStore({ root: 'R', firstDoc: null, io, marked, mediaUrl: (r) => r, statEveryMs: 1e9 });
  await api(s, '/api/state' + q);
  assert.deepEqual((await api(s, '/api/docs'))[1].docs.map((x) => x.rel), ['a.md']);
  names.push('b.md'); // 監視が取りこぼした
  assert.deepEqual((await api(s, '/api/docs'))[1].docs.map((x) => x.rel), ['a.md']);
  f.writeMd('a.md', MD + '\n三つ目の段落。\n');
  const [st, r] = await api(s, '/api/reload', 'POST');
  assert.equal(st, 200);
  assert.deepEqual(r.changed, ['a.md']);
  assert.deepEqual((await api(s, '/api/docs'))[1].docs.map((x) => x.rel), ['a.md', 'b.md']);
});

test('review-store: 新しいタブで開く（/api/newtab）は MD・テキスト・画像とフォルダだけ。io が無ければ 501', async () => {
  const f = fakeFs({ 'a.md': MD, 'sub/b.txt': 'x', 'c.docx': '' });
  assert.equal((await api(make(f), '/api/docs'))[1].newTab, false);
  assert.equal((await api(make(f), '/api/docs'))[1].menu, false); // ブラウザ版はいつもの右クリック
  assert.equal((await api(make(f), '/api/newtab?doc=a.md', 'POST'))[0], 501);
  const opened = [];
  const s = new ReviewStore({ root: 'R', firstDoc: null, io: { ...f.io, openInNewTab: async (rel) => opened.push(rel) }, marked, mediaUrl: (r) => r, statEveryMs: 0 });
  assert.equal((await api(s, '/api/docs'))[1].newTab, true);
  for (const rel of ['a.md', 'sub/b.txt', 'sub']) assert.equal((await api(s, '/api/newtab?doc=' + encodeURIComponent(rel), 'POST'))[0], 200, rel);
  for (const rel of ['c.docx', 'nope.md', 'su', '']) assert.equal((await api(s, '/api/newtab?doc=' + encodeURIComponent(rel), 'POST'))[0], 400, rel);
  assert.deepEqual(opened, ['a.md', 'sub/b.txt', 'sub']);
  // ファイルを1つだけ開いたタブには「新しいタブで開く」を出さない（パスのコピーなどのメニューは出す）
  const one = new ReviewStore({ root: 'R', firstDoc: 'a.md', single: true, io: { ...f.io, openInNewTab: async () => {} }, marked, mediaUrl: (x) => x, statEveryMs: 0 });
  assert.equal((await api(one, '/api/docs'))[1].newTab, false);
  assert.equal((await api(one, '/api/docs'))[1].menu, true);
});

test('review-store: 本文だけの差し替え（/api/page）は、本文と指摘を1回で返す。外部変更は読み直し、消えたファイルは既定のファイルになる', async () => {
  const fs = fakeFs({ 'a.md': '# 題A\n\n本文A\n', 'b.md': '# 題B\n\n本文B\n' });
  const store = new ReviewStore({ root: 'C:\\r', io: fs.io, marked });
  const page = (doc) => store.handle(new URL(`http://x/api/page?doc=${encodeURIComponent(doc)}`), 'GET');
  const post = await store.handle(new URL('http://x/api/comments?doc=b.md'), 'POST', JSON.stringify({ blockIndex: 1, body: '直す' }));
  assert.equal(post[0], 200);

  const [status, b] = await page('b.md');
  assert.equal(status, 200);
  assert.equal(b.doc, 'b.md');
  assert.equal(b.title, 'b.md');
  assert.match(b.html, /本文B/);
  assert.deepEqual(b.state.comments.map((c) => c.body), ['直す']);

  const [, a] = await page('a.md');
  assert.match(a.html, /本文A/);
  assert.deepEqual(a.state.comments, []);

  // 開いたことのあるファイルが外で変わっていれば、新しい本文と新しい版を返す
  fs.writeMd('b.md', '# 題B\n\n直した本文\n');
  const [, b2] = await page('b.md');
  assert.match(b2.html, /直した本文/);
  assert.notEqual(b2.state.version, b.state.version);

  const [, folder] = await page('');
  assert.equal(folder.doc, '');
  assert.match(folder.title, /フォルダ全体/);

  const [, gone] = await page('無い.md');
  assert.equal(gone.doc, 'a.md');
});
