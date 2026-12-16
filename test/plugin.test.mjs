// プラグインの組み立て（scripts/build-plugin.mjs）。エージェントに共通の決まりと既定の観点が書き込まれるか
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildAgents, MARKETPLACE, PLUGIN } from '../scripts/build-plugin.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..');

test('build-plugin: エージェントは下見係と要約係。共通の決まりが入り、{{…}} が残らない', () => {
  const a = buildAgents();
  assert.deepEqual(Object.keys(a).sort(), ['precheck.md', 'summary.md']);
  for (const [f, body] of Object.entries(a)) {
    assert.match(body, /^---\nname: (precheck|summary)\n/, `${f}: 先頭に名前`);
    assert.match(body, /\nmodel: sonnet\n/, `${f}: モデル`);
    assert.match(body, /## 共通の決まり（下見と要約）/, `${f}: 共通の決まり`);
    assert.match(body, /MD は拡張子 `\.md` を外した名前、MD 以外は拡張子を残した名前/, `${f}: ai.json の名前`);
    assert.doesNotMatch(body, /\{\{\w+\}\}/, `${f}: 置き換え忘れ`);
  }
  assert.match(a['precheck.md'], /\ntools: Read, Glob, Grep, Edit, Write\n/);
  assert.match(a['precheck.md'], /## 資料をまたいだ矛盾\n- 範囲: フォルダ/, '既定の観点が入る');
  assert.match(a['summary.md'], /\ntools: Read, Glob, Grep, Edit, Write, Bash\n/, '要約係だけ Bash（Office のため）');
  assert.doesNotMatch(a['summary.md'], /資料をまたいだ矛盾\n- 範囲/, '要約係に観点は要らない');
});

test('build-plugin: プラグインの形（スキル review・エージェント・マーケットプレイス）', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'docair-plugin-'));
  try {
    execFileSync(process.execPath, [path.join(repo, 'scripts', 'build-plugin.mjs'), '--out', out, '--no-exe'], { stdio: 'ignore' });
    const plugin = path.join(out, PLUGIN);
    const market = JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin', 'marketplace.json'), 'utf8'));
    assert.equal(market.name, MARKETPLACE);
    assert.equal(market.plugins[0].source, './docair');
    assert.equal(JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'docair');
    assert.match(fs.readFileSync(path.join(plugin, 'skills', 'review', 'SKILL.md'), 'utf8'), /^---\nname: review\n/);
    assert.ok(fs.existsSync(path.join(plugin, 'skills', 'review', 'scripts', 'review.js')));
    assert.ok(fs.existsSync(path.join(plugin, 'agents', 'precheck.md')) && fs.existsSync(path.join(plugin, 'agents', 'summary.md')));
    assert.ok(!fs.existsSync(path.join(plugin, 'agents', '_common.md')), '共通の決まりは書き込むだけで、ファイルとしては置かない');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
