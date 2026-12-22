# docair — Claude の作業ルール

docair（ドックエア。以前の名前は md-review）。リポジトリとフォルダの名前は md-review のまま。

手順の詳細は [docs/develop.md](docs/develop.md)、振る舞いと設計判断は [docs/spec.md](docs/spec.md)、
進み具合と課題は [docs/roadmap.md](docs/roadmap.md) を見る。[README.md](README.md) は使う人向け。

## 直す場所

- 入れたプラグイン（`release/marketplace/docair/`・`~/.claude/plugins/cache/docair-local/…`）のファイルは**直接直さない**。ソースはすべてこのリポジトリにある
  - 人が使うスキル `docair:review` → `skill/SKILL.md`、ブラウザ版 → `skill/scripts/review.js`
  - 下見係・要約係のエージェント `docair:precheck`・`docair:summary` → `agents/precheck.md`・`agents/summary.md`、両方に入る共通の決まり → `agents/_common.md`
    （組み立てのときに `{{common}}`・`{{viewpoints}}` を書き込む。既定の観点は `core/viewpoints.md`）
  - 画面 → `ui/`、ブロック分割・指摘の管理・描画 → `core/`（アプリとブラウザ版で共通）
  - アプリの画面側 → `app/src/`、Rust 側 → `app/src-tauri/src/`
- 種類の表（拡張子）は `core/kinds.js` と `app/src-tauri/src/files.rs` の2か所にある。片方だけ直さない

## 直したあとに必ずやること

1. テスト: `npm test`（Rust を直したら `cd app/src-tauri; cargo test --lib` も）
2. 動作確認（下の「確認のしかた」）
3. アプリの作り直し: `npm run dist`（`ui/`・`core/`・`app/`・`skill/`・`agents/` を直したとき。**必ず実行する**。アプリの zip・プラグイン `release/marketplace/`・組織に上げる用のプラグインの zip `release/docair-plugin-<版>.zip` がここで作られる。最後に `== done: release\docair-plugin-<版>.zip` が出たことを確かめる）
4. プラグインとして入れ直す: `npm run publish-plugin`（`dist` の**後に**）
5. 文書をそろえる: 振る舞いを変えたら `docs/spec.md`、使い方を変えたら README と `skill/SKILL.md`（下見・要約の作法なら `agents/`。アプリの使い方なら `dist-files/README.md` も）、
   手順を変えたら `docs/develop.md`、課題が片付いた・増えたら `docs/roadmap.md`

`npm run dist` は、起動中の docair アプリ（とくに `release/marketplace` の中の exe）があると exe を上書きできずに失敗する。
**ユーザーのアプリを閉じるときは、先に聞く**（閉じると、開いているタブがすべて閉じる）。

## 確認のしかた

- **ユーザーの実データでは試さない。** scratchpad にフォルダを作るかコピーして使う
- 既定のアプリ（Excel など）を開かせない: 環境変数 `DOCAIR_NO_OPEN=1`
- アプリは1つしか起動できない。ユーザーのアプリが起動中だと、確認用に起動したものはそちらのタブに渡ってしまう。
  起動前に `Get-Process docair` で確かめ、起動中なら閉じてよいか聞く
- アプリの中を調べるとき: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<番号>` を付けて起動し、
  `CDP_PORT=<番号> node scripts/cdp.mjs eval "<式>"`
- ユーザーの設定（`%USERPROFILE%\.docair\`、exe の隣の `docair-data\`）を変えない。確かめるときは `USERPROFILE` と `LOCALAPPDATA` を scratchpad に向けて起動する。確認で書いてしまったら元に戻す
- 確認で起動したアプリやサーバは、自分で止める

## 版の上げ方

版は `app/src-tauri/tauri.conf.json` と `app/src-tauri/Cargo.toml` の `version`（`1.2.3` の形）。
**2つを必ずそろえる。** 配布物の名前（`release/docair-app-<版>`・`release/docair-plugin-<版>.zip`）にもこの版が付く。

| 変更 | 上げ方 | 例 |
|---|---|---|
| 機能の追加 | 2つ目を上げ、3つ目を 0 に戻す | 1.1.3 → 1.2.0 |
| バグ修正・微調整 | 3つ目を上げる | 1.1.1 → 1.1.2 |
| 大きな変更（メジャー） | **ユーザーの指示がない限り上げない** | — |

- 上げるのは、変更をコミットするとき。1回のコミットに機能の追加とバグ修正が混ざっていれば、機能の追加として上げる
- 文書だけの変更（README・仕様書・CLAUDE.md など）では上げない
- 版を上げるときは、README の「更新履歴」の表の一番上に1行足す（版・日付・内容。使う人に分かる言葉で、1行に収める）
- コミットしたら、続けて `npm run dist` → `npm run publish-plugin` で作り直して入れ直し、
  `release/` に残った古い版の配布物（`docair-app-<古い版>` のフォルダ・`docair-app-<古い版>.zip`・`docair-plugin-<古い版>.zip`）を消す。
  配布物の名前に新しい版を付けるため（起動中の docair アプリがあれば、閉じる前に聞く）

## してはいけないこと

- 頼まれていないコミット。push はしない
