// core/review-store.js（スキルとアプリで共通の「指摘の管理」）を、メモリ上の偽のファイルで確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReviewStore, nextId } from '../core/review-store.js';
import { marked } from 'marked';

/** メモリ上のファイル。更新時刻は書くたびに増える */
function fakeFs(md) {
  let clock = 1000;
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
    statDocs: async (rels) => rels.map((r) => ({ rel: r, md_mtime: files.get(r)?.mtime ?? null, json_mtime: files.get('json:' + r)?.mtime ?? 0 })),
  };
  return {
    io,
    json: (rel) => (files.has('json:' + rel) ? JSON.parse(files.get('json:' + rel).text) : null),
    /** 外から書き換える（Claude が直した、など） */
    writeJson: (rel, obj) => files.set('json:' + rel, { text: JSON.stringify(obj, null, 2) + '\n', mtime: ++clock }),
    writeMd: (rel, text) => files.set(rel, { text, mtime: ++clock }),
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
