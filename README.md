# md-review

マークダウンなどの資料を開いて、段落・語句・ファイル単位で指摘（コメント）を書き込むためのツール。
指摘は資料の隣の `.review/*.comments.json` に貯まり、Claude Code がそれを読んで資料を直す。資料そのものには書き込まない
（テキスト・画像も見られ、Word・Excel などは既定のアプリで開く）。

このリポジトリで次の3つを作る。中身は `core/` と `ui/` を共通で使う。

| 形 | 場所 | 必要なもの |
|---|---|---|
| デスクトップ版アプリ（主な使い方） | `app/`（Tauri 2。`md-review.exe`） | WebView2 のみ |
| Claude Code スキル（開く・「指摘を反映して」で直す） | `skill/`（発行先 `~/.claude/skills/md-review`） | Windows ではアプリを呼ぶので Node 不要 |
| ブラウザ版（Windows 以外、アプリが無いとき） | `skill/scripts/review.js` | Node |

この README は開発の手順をまとめる。ほかの文書の役割は次のとおり。

- どう動くか・設計判断: [docs/仕様書.md](docs/仕様書.md)
- 進み具合と残っている課題: [docs/ロードマップ.md](docs/ロードマップ.md)
- Claude で作業するときのルール: [CLAUDE.md](CLAUDE.md)
- 利用者向けの説明（配布物に入れるもの）: [dist-files/README.txt](dist-files/README.txt)

## 構成

| 場所 | 中身 |
|---|---|
| `skill/` | スキル（`SKILL.md`）とブラウザ版（`scripts/review.js`）。発行先は `~/.claude/skills/md-review` |
| `core/` | ブロック分割・指摘の紐づけ・描画・指摘の管理。アプリとブラウザ版で共通 |
| `ui/` | レビュー画面のテンプレート。アプリとブラウザ版で共通 |
| `app/src/` | アプリの画面側（タブ枠 `shell.js`、iframe 内のローダー、ストア、設定） |
| `app/src-tauri/` | Rust 側（ファイルの読み書き・監視・ロック・画像の配信・設定の保存） |
| `scripts/` | ビルド・配布・開発用の補助 |
| `test/` | `core/` とブラウザ版のサーバのテスト（`skill/` を `.skill-stage/` に発行して動かす） |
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
版は `app/src-tauri/tauri.conf.json` の `version` を使う。上げるときは `app/src-tauri/Cargo.toml` の `version` も揃える。上げ方の基準は [CLAUDE.md](CLAUDE.md) の「版の上げ方」。

あわせて、配る用のスキルフォルダ `release/md-review-skill-<版>/md-review/`（`SKILL.md`・`scripts/`・`templates/`・`bin/md-review.exe`）と、それを固めた `release/md-review-skill-<版>.zip` を作る。
受け取った人は `~/.claude/skills/` に `md-review` フォルダごと置けば使える（Windows でアプリを使うだけなら Node も要らない）。自分の設定（`bin/md-review-data/`）は入らない。

exe には署名をしていないので、初回の起動で SmartScreen の警告が出る（利用者向けの README.txt で案内している）。
