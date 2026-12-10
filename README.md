# md-review デスクトップ版

Claude Code のスキル `md-review` のレビュー画面を、Node.js がなくても使える Windows アプリ（Tauri 2）にしたもの。
フォルダか MD ファイルを開いて、段落ごとに指摘を書き込む（テキスト・画像も見られ、Word・Excel などは既定のアプリで開く）。指摘の形式（`.review/*.comments.json`）はスキルと同じ。

- 仕様: [docs/仕様書.md](docs/仕様書.md)
- 進み具合と残っている課題: [docs/ロードマップ.md](docs/ロードマップ.md)
- 利用者向けの説明（配布物に入れるもの）: [dist-files/README.txt](dist-files/README.txt)

## 構成

| 場所 | 中身 |
|---|---|
| `skill/` | スキル（`SKILL.md`・起動スクリプト `scripts/review.js`）。発行先は `~/.claude/skills/md-review` |
| `core/` | ブロック分割・指摘の紐づけ・描画。スキルとアプリで共通 |
| `ui/` | レビュー画面のテンプレート。スキルとアプリで共通 |
| `app/src/` | アプリの画面側（タブ枠 `shell.js`、iframe 内のローダー、ストア、設定） |
| `app/src-tauri/` | Rust 側（ファイルの読み書き・監視・ロック・画像の配信・設定の保存） |
| `scripts/` | ビルド・配布・開発用の補助 |
| `test/` | `core/` とスキルのサーバのテスト（`skill/` を `.skill-stage/` に発行して動かす） |
| `dist-files/` | 配布 zip に入れるファイル |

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

## テスト

```powershell
npm test
```

## スキルの発行

**スキルのソースはすべてこのリポジトリが正。** スキルフォルダ（`~/.claude/skills/md-review`）のファイルは手で直さず、
ここで直してから発行する。

```powershell
npm run publish-skill
```

| リポジトリ | 発行先 |
|---|---|
| `skill/SKILL.md`・`skill/scripts/` | 同じ名前 |
| `core/*.js` | `scripts/core/` |
| marked・mermaid（`scripts/vendor.mjs`。アプリに入れるものと同じ） | `scripts/vendor/` |
| `ui/*` | `templates/` |
| release の `md-review.exe`（あれば） | `bin/md-review.exe` |

`bin/md-review-data/` には触らない。スキルは `node_modules` なしで動く（フォルダごと人に渡せるように）。発行先に以前の `node_modules/`・`package*.json` が残っていれば消す。

## 配布

```powershell
npm run dist
```

画面の組み立て → release ビルド → `release/md-review-app-<版>/`（`md-review.exe` と `README.txt`）→ `release/md-review-app-<版>.zip` の順に作る。
版は `app/src-tauri/tauri.conf.json` の `version` を使う。上げるときは `app/src-tauri/Cargo.toml` の `version` も揃える。

あわせて、配る用のスキルフォルダ `release/md-review-skill-<版>/md-review/`（`SKILL.md`・`scripts/`・`templates/`・`bin/md-review.exe`）と、それを固めた `release/md-review-skill-<版>.zip` を作る。
受け取った人は `~/.claude/skills/` に `md-review` フォルダごと置けば使える（Windows でアプリを使うだけなら Node も要らない）。自分の設定（`bin/md-review-data/`）は入らない。

exe には署名をしていないので、初回の起動で SmartScreen の警告が出る（利用者向けの README.txt で案内している）。
