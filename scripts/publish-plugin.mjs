// 組み立てたプラグイン（release/marketplace。npm run dist で作る）を、手元の Claude Code に入れる（入れ直す）。
// スキルのときの build-skill.mjs の代わり。
//
//   node scripts/publish-plugin.mjs
//
//   1. 手元のマーケットプレイス（docair-local = release/marketplace）を登録する。登録済みなら読み直す
//   2. docair@docair-local を入れる。入っていれば、いったん外してから入れ直す
//      （同じ版のままでは update で入れ替わらないため。設定はプラグインの外の %LOCALAPPDATA%\docair にあるので消えない）
//
// プラグインの中の docair アプリが起動中だと exe を入れ替えられないことがあるので、先に閉じてもらう（zip のアプリは差し支えない）。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const market = path.join(repo, 'release', 'marketplace');
const MARKETPLACE = 'docair-local';
const ID = `docair@${MARKETPLACE}`;

const manifest = path.join(market, 'docair', '.claude-plugin', 'plugin.json');
if (!fs.existsSync(manifest)) {
  console.error(`プラグインがありません: ${path.relative(repo, manifest)}。先に npm run dist を実行してください。`);
  process.exit(1);
}
const version = JSON.parse(fs.readFileSync(manifest, 'utf8')).version;

// プラグインの中の exe（~/.claude/plugins/cache/ の下か、このリポジトリの release/marketplace の下）が起動中なら止める
if (process.platform === 'win32') {
  const paths = execFileSync('powershell', ['-NoProfile', '-Command', '(Get-Process docair -ErrorAction SilentlyContinue).Path'], { encoding: 'utf8' });
  const inPlugin = (p) => /[\\/]\.claude[\\/]plugins[\\/]cache[\\/]/i.test(p) || p.toLowerCase().startsWith(market.toLowerCase());
  if (paths.split(/\r?\n/).some((p) => p && inPlugin(p))) {
    console.error('発行をやめました: プラグインの docair アプリが起動中です。閉じてから、もう一度実行してください。');
    process.exit(1);
  }
}

// Claude Code の中から実行されても、入れ子とみなされないように
const env = { ...process.env };
delete env.CLAUDECODE;
delete env.CLAUDE_CODE_ENTRYPOINT;
// claude は claude.exe か claude.cmd（npm 版）。どちらでも動くようにシェルから呼ぶ。引数はすべて自分で決めた値なので、引用符で囲むだけでよい
const claude = (...a) => execSync(['claude', ...a.map((x) => `"${x}"`)].join(' '), { encoding: 'utf8', env });
// --json の出力（字下げした JSON）。前に案内の行が付いていれば飛ばす
const lastJson = (text) => {
  const t = text.trim();
  try { return JSON.parse(t); } catch { /* 前に何か付いている */ }
  const i = t.search(/^[[{]/m);
  return JSON.parse(t.slice(i));
};

const markets = lastJson(claude('plugin', 'marketplace', 'list', '--json'));
const known = (Array.isArray(markets) ? markets : markets.marketplaces || []).some((m) => m.name === MARKETPLACE);
if (known) {
  claude('plugin', 'marketplace', 'update', MARKETPLACE);
  console.log(`マーケットプレイスを読み直しました: ${MARKETPLACE}`);
} else {
  claude('plugin', 'marketplace', 'add', market);
  console.log(`マーケットプレイスを登録しました: ${MARKETPLACE}（${path.relative(repo, market)}）`);
}

const plugins = lastJson(claude('plugin', 'list', '--json'));
const installed = (Array.isArray(plugins) ? plugins : plugins.plugins || []).some((p) => p.id === ID || `${p.name}@${p.marketplace}` === ID);
if (installed) claude('plugin', 'uninstall', ID, '--keep-data');
claude('plugin', 'install', ID);
console.log(`${installed ? '入れ直しました' : '入れました'}: ${ID}（${version}）`);
console.log('開いている Claude Code には、次に起動したときから効きます。');
