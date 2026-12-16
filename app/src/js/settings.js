/**
 * アプリの設定（docair-data\settings.json。プラグインのアプリなどは %USERPROFILE%\.docair\settings.json）。
 * 起動時に一度読み、以後はメモリ上の値を読み書きする。書き込みは少し遅らせてまとめる。
 *
 * 形:
 *   restore  起動時に前回のタブを戻すか（既定 true）
 *   recent   最近使ったもの [{ path, kind }]（新しい順、最大 10）
 *   session  前回のタブ { tabs: [{ path, doc }], active }（active は tabs の添字。-1 = スタート画面）
 *   ui       画面の設定（レビュー画面が localStorage に置いていたもの。全タブ共通）
 *   roots    フォルダごとの画面の設定（ツリーの開閉）{ <root の小文字>: { key: value } }
 *   aiModel  アプリから起動する Claude のモデル（§14.1）。sonnet（既定）・opus。以前の user（Claude Code の設定に従う）は sonnet として扱う
 */
const { invoke } = window.__TAURI__.core;

const RECENT_MAX = 10;
const DEFAULTS = () => ({ version: 1, restore: true, recent: [], session: null, ui: {}, roots: {}, aiModel: 'sonnet' });

let data = DEFAULTS();
export const info = { dataDir: '', fallback: false, plugin: false };

export async function load() {
  const r = await invoke('get_settings');
  info.dataDir = r.dataDir;
  info.fallback = r.fallback;
  info.plugin = !!r.plugin;
  if (r.text) {
    try {
      data = { ...DEFAULTS(), ...JSON.parse(r.text) };
    } catch (e) {
      console.error('設定を読めません。既定で始めます', e);
    }
  }
  return data;
}

let timer = null;
let saving = Promise.resolve();
function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 300);
}
/** 遅らせている書き込みを、今すぐ済ませる（終了の前に呼ぶ） */
export function flush() {
  clearTimeout(timer);
  timer = null;
  const text = JSON.stringify(data, null, 2) + '\n';
  saving = saving.then(() => invoke('set_settings', { text })).catch((e) => console.error('設定を保存できません', e));
  return saving;
}

export const get = () => data;

export function setRestore(on) {
  data.restore = !!on;
  save();
}

export const AI_MODELS = ['sonnet', 'opus'];
export function setAiModel(m) {
  data.aiModel = AI_MODELS.includes(m) ? m : 'sonnet';
  save();
}
/** 起動に渡すモデル */
export function aiModel() {
  return AI_MODELS.includes(data.aiModel) ? data.aiModel : 'sonnet';
}

/* ---------- 最近使ったもの ---------- */
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

export function addRecent(path, kind) {
  data.recent = [{ path, kind }, ...data.recent.filter((r) => !same(r.path, path))].slice(0, RECENT_MAX);
  save();
}
export function removeRecent(path) {
  data.recent = data.recent.filter((r) => !same(r.path, path));
  save();
}
export function clearRecent() {
  data.recent = [];
  save();
}

/* ---------- 前回のタブ ---------- */
export function setSession(session) {
  const next = JSON.stringify(session);
  if (JSON.stringify(data.session) === next) return;
  data.session = session;
  save();
}

/* ---------- 画面の設定 ----------
 * レビュー画面（スキルと同じ JS）は localStorage を使う。ローダーがそれをここに振り向ける。
 * WebView2 のデータの置き場所や origin が変わっても消えないように、設定ファイルに持つ */
const PER_ROOT = new Set(['docair.openDirs', 'docair.showAll']);

export function uiStorage(root) {
  const rootKey = root.toLowerCase();
  const bag = (k) => (PER_ROOT.has(k) ? (data.roots[rootKey] ??= {}) : data.ui);
  return {
    getItem: (k) => (k in bag(k) ? bag(k)[k] : null),
    setItem(k, v) {
      // ツリーを1つも開いていないフォルダは覚えない（開いたフォルダの数だけ設定ファイルが膨らまないように）
      if (PER_ROOT.has(k) && String(v) === '[]') return this.removeItem(k);
      const b = bag(k);
      if (b[k] === String(v)) return;
      b[k] = String(v);
      save();
    },
    removeItem: (k) => {
      const b = bag(k);
      if (!(k in b)) return;
      delete b[k];
      if (PER_ROOT.has(k) && !Object.keys(b).length) delete data.roots[rootKey];
      save();
    },
    key: () => null,
    clear: () => {},
    get length() {
      return 0;
    },
  };
}
