// 開発用: 起動中のアプリ（WebView2）に CDP でつないで JS を評価する／画面を撮る。
//   アプリは WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223 を付けて起動しておく。
//   node scripts/cdp.mjs eval "<式>"          … シェル（いちばん外のページ）で評価して結果を JSON で出す
//   node scripts/cdp.mjs shot <保存先.png>    … 画面を PNG で保存
// 開発モード（tauri dev）では画面は http://127.0.0.1:1430 から、ビルド版では http://tauri.localhost から配信される。
const PORT = process.env.CDP_PORT || 9223;
const [cmd, arg] = process.argv.slice(2);

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === 'page' && /tauri\.localhost|127\.0\.0\.1:14\d\d/.test(t.url));
if (!page) throw new Error('アプリのページが見つかりません: ' + JSON.stringify(targets.map((t) => t.url)));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
};
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });

if (cmd === 'eval' || cmd === 'evalfile') {
  // evalfile: 式をファイルから読む。Windows の volta 経由だと、引数の改行以降が落ちるため
  const expr = cmd === 'evalfile' ? (await import('node:fs')).readFileSync(arg, 'utf8') : arg;
  const res = await send('Runtime.evaluate', { expression: `(async () => (${expr}))()`, awaitPromise: true, returnByValue: true });
  if (res.result?.exceptionDetails) { console.error(JSON.stringify(res.result.exceptionDetails, null, 2)); process.exitCode = 1; }
  else console.log(JSON.stringify(res.result?.result?.value, null, 2));
} else if (cmd === 'drag') {
  // node scripts/cdp.mjs drag "x1,y1,x2,y2"  … 本物のマウス操作でドラッグする（CSS ピクセル）
  const [x1, y1, x2, y2] = arg.split(',').map(Number);
  const mouse = (type, x, y, buttons) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 });
  await mouse('mouseMoved', x1, y1, 0);
  await mouse('mousePressed', x1, y1, 1);
  for (let i = 1; i <= 10; i++) await mouse('mouseMoved', x1 + ((x2 - x1) * i) / 10, y1 + ((y2 - y1) * i) / 10, 1);
  await mouse('mouseReleased', x2, y2, 0);
  console.log('dragged');
} else if (cmd === 'key') {
  // node scripts/cdp.mjs key "Ctrl+Tab"  … 本物のキー入力（フォーカスのある要素に届く）
  const parts = arg.split('+');
  const key = parts.pop();
  const mods = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };
  const modifiers = parts.reduce((a, p) => a | (mods[p] || 0), 0);
  const code = key.length === 1 ? (/\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`) : key;
  const vk = key === 'Tab' ? 9 : key.toUpperCase().charCodeAt(0);
  const k = { key, code, modifiers, windowsVirtualKeyCode: vk };
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
  console.log('pressed', arg);
} else if (cmd === 'shot') {
  const res = await send('Page.captureScreenshot', { format: 'png' });
  const fs = await import('node:fs');
  fs.writeFileSync(arg, Buffer.from(res.result.data, 'base64'));
  console.log('saved', arg);
}
ws.close();
