# md-review — Claude の作業ルール

手順の詳細は [README.md](README.md)、振る舞いと設計判断は [docs/仕様書.md](docs/仕様書.md)、
進み具合と課題は [docs/ロードマップ.md](docs/ロードマップ.md) を見る。

## 直す場所

- スキル（`~/.claude/skills/md-review`）のファイルは**直接直さない**。ソースはすべてこのリポジトリにある
  - スキルの説明 → `skill/SKILL.md`、ブラウザ版 → `skill/scripts/review.js`
  - 画面 → `ui/`、ブロック分割・指摘の管理・描画 → `core/`（アプリとブラウザ版で共通）
  - アプリの画面側 → `app/src/`、Rust 側 → `app/src-tauri/src/`
- 種類の表（拡張子）は `core/kinds.js` と `app/src-tauri/src/files.rs` の2か所にある。片方だけ直さない

## 直したあとに必ずやること

1. テスト: `npm test`（Rust を直したら `cd app/src-tauri; cargo test --lib` も）
2. 動作確認（下の「確認のしかた」）
3. アプリの作り直し: `npm run dist`（`ui/`・`core/`・`app/` を直したとき。スキル用の zip もここで作られる）
4. スキルへの発行: `npm run publish-skill`（`dist` の**後に**。release の exe を `bin/` に入れるため）
5. 文書をそろえる: 振る舞いを変えたら仕様書、使い方を変えたら `skill/SKILL.md`、手順を変えたら README、
   課題が片付いた・増えたらロードマップ

`npm run dist` は、起動中の md-review アプリがあると exe を上書きできずに失敗する。
**ユーザーのアプリを閉じるときは、先に聞く**（閉じると、開いているタブがすべて閉じる）。

## 確認のしかた

- **ユーザーの実データでは試さない。** scratchpad にフォルダを作るかコピーして使う
- 既定のアプリ（Excel など）を開かせない: 環境変数 `MD_REVIEW_NO_OPEN=1`
- アプリは1つしか起動できない。ユーザーのアプリが起動中だと、確認用に起動したものはそちらのタブに渡ってしまう。
  起動前に `Get-Process md-review` で確かめ、起動中なら閉じてよいか聞く
- アプリの中を調べるとき: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<番号>` を付けて起動し、
  `CDP_PORT=<番号> node scripts/cdp.mjs eval "<式>"`
- ユーザーの設定（`bin/md-review-data/`、アプリの設定ファイル）を変えない。確認で書いてしまったら元に戻す
- 確認で起動したアプリやサーバは、自分で止める

## 版の上げ方

版は `app/src-tauri/tauri.conf.json` と `app/src-tauri/Cargo.toml` の `version`（`1.2.3` の形）。
**2つを必ずそろえる。** 配布物の名前（`release/md-review-app-<版>`）にもこの版が付く。

| 変更 | 上げ方 | 例 |
|---|---|---|
| 機能の追加 | 2つ目を上げ、3つ目を 0 に戻す | 1.1.3 → 1.2.0 |
| バグ修正・微調整 | 3つ目を上げる | 1.1.1 → 1.1.2 |
| 大きな変更（メジャー） | **ユーザーの指示がない限り上げない** | — |

- 上げるのは、変更をコミットするとき。1回のコミットに機能の追加とバグ修正が混ざっていれば、機能の追加として上げる
- 文書だけの変更（README・仕様書・CLAUDE.md など）では上げない

## してはいけないこと

- 頼まれていないコミット。push はしない
