# docair 開発の手引き

docair（ドックエア。以前の名前は md-review）を開発する人向けの手順。リポジトリ名・フォルダ名は md-review のまま。
使い方は [README.md](../README.md)、振る舞いと設計判断は [spec.md](spec.md)、進み具合と課題は [roadmap.md](roadmap.md) を見る。

## リポジトリの構成

このリポジトリで次の3つを作る。中身は `core/` と `ui/` を共通で使う。

| 形 | 場所 | 必要なもの |
|---|---|---|
| デスクトップ版アプリ（主な使い方） | `app/`（Tauri 2。`docair.exe`） | WebView2 のみ |
| Claude Code プラグイン（スキル `docair:review` と、下見・要約のエージェント） | `skill/`・`agents/`（組み立て先 `release/marketplace/docair/`） | Windows ではアプリを呼ぶので Node 不要 |
| ブラウザ版（Windows 以外、アプリが無いとき） | `skill/scripts/review.js` | Node |

| 場所 | 中身 |
|---|---|
| `skill/` | スキル（`SKILL.md`）とブラウザ版（`scripts/review.js`）。プラグインの `skills/review/` に組み立てる |
| `agents/` | エージェント（`precheck.md`・`summary.md`）と、その共通の決まり（`_common.md`）。プラグインの `agents/` に組み立てる |
| `core/` | ブロック分割・指摘の紐づけ・描画・指摘の管理。アプリとブラウザ版で共通 |
| `ui/` | レビュー画面のテンプレート。アプリとブラウザ版で共通 |
| `app/src/` | アプリの画面側（タブ枠 `shell.js`、iframe 内のローダー、ストア、設定） |
| `app/src-tauri/` | Rust 側（ファイルの読み書き・監視・ロック・画像の配信・設定の保存・Claude Code の起動） |
| `scripts/` | ビルド・配布・開発用の補助 |
| `test/` | `core/` とブラウザ版のサーバ、プラグインの形のテスト（`skill/` を `.skill-stage/` に組み立てて動かす） |
| `dist-files/` | 配布 zip に入れるファイル（利用者向けの `README.md`） |
| `docs/` | この手引き・仕様書（`spec.md`）・ロードマップ（`roadmap.md`） |

種類の表（拡張子）は `core/kinds.js` と `app/src-tauri/src/files.rs` の2か所にある。片方だけ直さない。

## 必要なもの（開発する PC だけ）

- Rust（rustup、MSVC ツールチェーン）
- Visual Studio Build Tools（C++ によるデスクトップ開発）
- Node（volta で管理。画面のバンドルとテストにだけ使う）

使う PC には、WebView2 ランタイムのほかは何も要らない。

```powershell
npm install
```

## 開発

```powershell
npm run dev
```

画面一式を `app/dist/` に組み立ててから、`tauri dev` で起動する。
`app/src/`・`core/`・`ui/` を直したら、もう一度 `npm run build:front` を走らせてアプリを読み直す。

起動中のアプリを外から調べるときは、WebView2 のデバッグポートを開けて起動し、`scripts/cdp.mjs` を使う。

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9223'; npm run dev
```

```powershell
node scripts/cdp.mjs eval "mdr.tabs.length"
```

- 確認のときに既定のアプリ（Excel など）を開かせないようにするには、環境変数 `DOCAIR_NO_OPEN=1` を付ける（以前は `MD_REVIEW_NO_OPEN`）
- アプリは1つしか起動できない（2つ目に渡したものは、起動中のアプリのタブになる）。確かめるときは、起動中の docair が無いことを先に確かめる
- 自分の設定を汚さないように確かめるときは、環境変数 `USERPROFILE`（設定の置き場所 `.docair`）と `LOCALAPPDATA`（引き継ぐ元を探す場所）を別のフォルダに向けて起動する
- Claude デスクトップアプリから起動したプログラムが `%LOCALAPPDATA%` に新しく作ったファイルは、Claude 専用の場所（`%LOCALAPPDATA%\Packages\Claude_…\LocalCache\Local\`）に振り替えられ、エクスプローラーからは見えない。設定を `%USERPROFILE%\.docair\` に置いているのはこのため

## テスト

```powershell
npm test
```

Rust を直したときは、こちらも流す。

```powershell
cd app/src-tauri; cargo test --lib
```

## プラグインの組み立てと入れ直し

docair は Claude Code の**プラグイン**として入れる（以前は md-review の名前で、スキルとして `~/.claude/skills/md-review` に置いたり、プラグイン `md-review@md-review-local` として入れたりしていた）。
プラグインの中身のソースもすべてこのリポジトリが正。入れた先（`release/marketplace/docair/`・`~/.claude/plugins/cache/docair-local/…`）のファイルは手で直さない。

```powershell
npm run dist             # release/marketplace/ にプラグインを組み立てる（アプリの exe も入る）
npm run publish-plugin   # 手元のマーケットプレイス docair-local を登録し（済みなら読み直し）、docair@docair-local を入れ直す
```

プラグインの中身と、そのソースは次のとおり。

| 種類 | 名前 | ソース | 呼ぶもの | 中身 |
|---|---|---|---|---|
| スキル | `docair:review` | `skill/` | 人 | 開く・指摘を反映する。「下見して」「要約して」は下のエージェントに Agent ツールで任せる（今の時刻を調べて依頼文に入れる） |
| エージェント | `docair:precheck` | `agents/precheck.md` | アプリ（`--agent`）と review | 下見の作法。tools は Read, Glob, Grep, Edit, Write。model は sonnet |
| エージェント | `docair:summary` | `agents/summary.md` | アプリ（`--agent`）と review | 要約の作法（Office の読み方を含む）。tools に Bash も入る。model は sonnet |

| 組み立てたもの（`release/marketplace/`） | 中身 |
|---|---|
| `.claude-plugin/marketplace.json` | 手元のマーケットプレイス（名前 `docair-local`） |
| `docair/.claude-plugin/plugin.json` | 名前・版（`tauri.conf.json` の版）・説明 |
| `docair/README.md` | プラグインの中身の説明 |
| `docair/skills/review/` | スキルの中身（`scripts/build-skill.mjs` で組み立てる。`bin/docair.exe` も入る） |
| `docair/agents/` | `precheck.md`・`summary.md` |

- エージェントは自分のフォルダの場所を知らされないので、`scripts/build-plugin.mjs` が組み立てるときに、`agents/*.md` の `{{common}}` に `agents/_common.md` を、`{{viewpoints}}` に `core/viewpoints.md` を書き込む
- 入れ直すたびに、いったん外してから入れる（同じ版のままでは update で入れ替わらないため）。開いている Claude Code には、次に起動したときから効く
- プラグインの中のアプリ（exe の4つ上に `.claude-plugin/plugin.json` があるとき）は、設定を `%USERPROFILE%\.docair\` に置く（プラグインは版ごと・組み立てごとに入れ替わるため。AppData に置かない理由は上の「開発」）。zip のアプリは exe の隣の `docair-data\` に置く
- 設定がまだ無ければ、初めて起動したときだけ以前の設定を引き継ぐ。次の順に探し、最初に見つかったものを使う

  | 順 | 引き継ぐ元 |
  |---|---|
  | 1 | `%LOCALAPPDATA%\docair\settings.json`（1.3.1 まで） |
  | 2 | `%LOCALAPPDATA%\md-review\settings.json` |
  | 3 | exe の隣の `md-review-data\settings.json` |
  | 4 | `~/.claude/skills/md-review/bin/md-review-data/settings.json` |

- プラグインの中のアプリは、Claude Code を起動するときに `--plugin-dir <自分のプラグインのフォルダ>` を付け、`--agent docair:precheck`（下見）・`--agent docair:summary`（要約）で動かす（同じ版の作法を使わせるため）
- プラグインの中の docair アプリが起動中なら、閉じてから入れ直す（zip のアプリが起動していても差し支えない）
- 手元のフォルダから入れたプラグインは、Claude Code が**組み立てたフォルダ（`release/marketplace/docair/`）から直接読む**（`~/.claude/plugins/cache/` に写しはできるが、使われない）。そのため:
  - スキルから開くアプリは `release/marketplace/docair/skills/review/bin/docair.exe`。このアプリが起動中だと `npm run dist` が exe を上書きできずに失敗するので、閉じてから組み立て直す
  - マーケットプレイスは、登録したときのフォルダ（今は worktree の中）を指す。そのフォルダを消したり、別の場所で組み立てるようにしたりしたら、`claude plugin marketplace remove docair-local` してから `npm run publish-plugin` で登録し直す
- 配る場所（GitHub など）はまだ決めていない。今は手元のフォルダをマーケットプレイスにしている

スキルだけを `~/.claude/skills/` に発行する入れ方（`npm run publish-skill`）はやめた。スキルだけでは下見と要約のエージェントが入らないため。
`scripts/build-skill.mjs`（`scripts/publish-skill.mjs` から改名）は、review スキルの中身を `--dest` のフォルダに組み立てる内部用で、`build-plugin.mjs` とテストから呼ぶ。

| リポジトリ | 組み立て先（`--dest`。プラグインでは `skills/review/`） |
|---|---|
| `skill/SKILL.md`・`skill/scripts/` | 同じ名前 |
| `core/*.js`・`core/*.md` | `scripts/core/` |
| marked・mermaid（`scripts/vendor.mjs`。アプリに入れるものと同じ） | `scripts/vendor/` |
| `ui/*` | `templates/` |
| release の `docair.exe`（あれば） | `bin/docair.exe` |

スキルは `node_modules` なしで動く。組み立て先に `node_modules/`・`package*.json` が残っていれば消す。

## 配布

```powershell
npm run dist
```

画面の組み立て → release ビルド → `release/docair-app-<版>/`（`docair.exe` と `README.md`）→ `release/docair-app-<版>.zip` の順に作る。
あわせて、Claude Code のプラグイン（`release/marketplace/`）と、それを固めた `release/docair-plugin-<版>.zip` を作る。
最後に `== done: release\docair-plugin-<版>.zip` が出れば終わり。

| 作るもの | 中身・使い道 |
|---|---|
| `release/docair-app-<版>.zip` | アプリだけ（`docair.exe` と `README.md`） |
| `release/marketplace/` | 手元のマーケットプレイス `docair-local`。`npm run publish-plugin` で入れる |
| `release/docair-plugin-<版>.zip` | プラグインの中身（開いたすぐ下に `.claude-plugin/`・`skills/`・`agents/`・`README.md`）。claude.ai の組織の管理画面の「プラグインを追加」→「ファイルをアップロード」で上げる（上げるのは人が行う） |

- 版は `app/src-tauri/tauri.conf.json` の `version` を使う。上げるときは `app/src-tauri/Cargo.toml` の `version` も揃える。上げ方の基準とコミットしたあとの作業は [CLAUDE.md](../CLAUDE.md) の「版の上げ方」
- スキルだけの zip（以前の `md-review-skill-<版>.zip`）は作らない。スキルだけでは下見と要約のエージェントが入らないため
- exe には署名をしていないので、初回の起動で SmartScreen の警告が出る（利用者向けの `dist-files/README.md` で案内している）

## 文書の役割

| 文書 | 読む人 | 中身 |
|---|---|---|
| [README.md](../README.md) | 使う人 | できること・使い方・プラグインの中身・動作環境 |
| [dist-files/README.md](../dist-files/README.md) | アプリの zip を受け取った人 | アプリの起動と使い方（zip に入る） |
| [skill/SKILL.md](../skill/SKILL.md) | Claude Code | スキル `docair:review` の手順 |
| [agents/](../agents/) | Claude Code | 下見・要約のエージェントの作法 |
| この手引き（develop.md） | 開発する人 | 構成・開発・テスト・組み立て・配布 |
| [spec.md](spec.md) | 開発する人 | 振る舞いと設計判断 |
| [roadmap.md](roadmap.md) | 開発する人 | 進み具合と残っている課題 |
| [CLAUDE.md](../CLAUDE.md) | Claude Code | このリポジトリで作業するときのルール |
