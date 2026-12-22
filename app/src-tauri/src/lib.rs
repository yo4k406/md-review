//! docair デスクトップ版の Rust 側。
//! 受け持つのはファイルまわりだけ（走査・読み書き・監視・ロック・画像配信・外部で開く）。
//! ブロック分割・指摘の紐づけ・描画は画面側の JS（core/）が行う。スキルと実装を1本にするため。

mod claude;
mod cli;
mod data;
mod files;
mod icon;
mod lock;

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Dir,
    File,
}

struct Target {
    root: PathBuf,
    root_str: String,
    kind: Kind,
    doc: Option<String>,
    lock: PathBuf,
    _watcher: Option<RecommendedWatcher>, // 落とすと監視が止まる
}

#[derive(Default)]
struct AppState {
    targets: Mutex<HashMap<String, Target>>,
    next: AtomicU32,
    initial: Mutex<Vec<String>>,
    write: Mutex<()>, // 指摘ファイルの書き込みはアプリ全体で1本ずつ（親子フォルダのタブが同じ JSON を書いても壊さない）
}

impl AppState {
    /// tab の root と kind/doc を取り出す（ロックを長く持たない）
    fn target(&self, tab: &str) -> Result<(PathBuf, Kind, Option<String>), String> {
        let t = self.targets.lock().unwrap();
        let t = t.get(tab).ok_or_else(|| format!("タブがありません: {tab}"))?;
        Ok((t.root.clone(), t.kind, t.doc.clone()))
    }

    /// tab 内のレビュー画面で開くファイル（MD・テキスト・画像）を絶対パスにする。1ファイルだけ開いたタブでは、そのファイル以外は拒否
    fn md(&self, tab: &str, rel: &str) -> Result<PathBuf, String> {
        let (root, kind, doc) = self.target(tab)?;
        // 開いたフォルダ全体（空の名前。仕様書 §13）。root の .folder.md とみなす → .review/.folder.comments.json
        if rel.is_empty() {
            return if kind == Kind::Dir { Ok(root.join(files::FOLDER_MD)) } else { Err("このタブにはフォルダ全体がありません".into()) };
        }
        if !files::is_reviewable(rel) {
            return Err(format!("レビュー画面では開けません: {rel}"));
        }
        if kind == Kind::File && doc.as_deref() != Some(rel) {
            return Err(format!("このタブでは開けません: {rel}"));
        }
        files::resolve(&root, rel)
    }
}

#[derive(Serialize)]
struct Opened {
    tab: String,
    root: String,
    kind: Kind,
    doc: Option<String>,
}

#[derive(Serialize)]
struct Text {
    text: String,
    mtime: f64,
}

#[derive(Serialize)]
struct DocStat {
    rel: String,
    md_mtime: Option<f64>,
    json_mtime: f64,
    ai_mtime: f64, // AI の提案ファイル（無ければ 0）
}

#[derive(Serialize, Clone)]
struct FsChanged {
    tab: String,
    rels: Vec<String>,
    tree: bool,
}

/// path.resolve と同じく絶対パスにして、末尾の区切りを落とす（ロックの名前をスキルと揃えるため）
pub(crate) fn normalize_root(p: &Path) -> Result<PathBuf, String> {
    let abs = std::path::absolute(p).map_err(|e| format!("パスを解釈できません: {e}"))?;
    // Git Bash などから C:/a/b の形で渡されても C:\a\b にそろえる（ロックの名前がスキルのブラウザ版と食い違わないように）
    #[cfg(windows)]
    let abs = PathBuf::from(abs.to_string_lossy().replace('/', "\\"));
    let s = abs.to_string_lossy();
    let trimmed = s.trim_end_matches(['\\', '/']);
    // "C:\" のようなドライブ直下は区切りを残す
    Ok(if trimmed.ends_with(':') { PathBuf::from(format!("{trimmed}\\")) } else { PathBuf::from(trimmed) })
}

/* ---------- コマンド ---------- */

#[tauri::command]
fn open_target(app: AppHandle, state: State<AppState>, path: String) -> Result<Opened, String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("見つかりません: {path}"));
    }
    let abs = normalize_root(&p)?;
    let (root, kind, doc) = if abs.is_dir() {
        (abs, Kind::Dir, None)
    } else {
        let name = abs.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if !files::is_tab_file(&name) {
            return Err(format!("レビューできるファイル（MD・テキスト・画像）ではありません: {path}"));
        }
        (abs.parent().unwrap().to_path_buf(), Kind::File, Some(name))
    };
    let root_str = root.to_string_lossy().into_owned();

    // 同じ対象が既に開いていれば、それを返す
    {
        let t = state.targets.lock().unwrap();
        if let Some((tab, _)) = t.iter().find(|(_, t)| t.root_str.eq_ignore_ascii_case(&root_str) && t.kind == kind && t.doc == doc) {
            return Ok(Opened { tab: tab.clone(), root: root_str, kind, doc });
        }
    }

    let lock = lock::claim(&root_str)?;
    let tab = (state.next.fetch_add(1, Ordering::SeqCst) + 1).to_string();
    let watcher = match start_watch(&app, &tab, &root, kind, doc.clone()) {
        Ok(w) => Some(w),
        Err(e) => {
            eprintln!("監視を始められません（定期確認だけで動きます）: {e}");
            None
        }
    };
    state.targets.lock().unwrap().insert(
        tab.clone(),
        Target { root, root_str: root_str.clone(), kind, doc: doc.clone(), lock, _watcher: watcher },
    );
    Ok(Opened { tab, root: root_str, kind, doc })
}

#[tauri::command]
fn close_target(state: State<AppState>, runs: State<claude::Runs>, tab: String) {
    runs.cancel(&tab); // 下見の途中でタブを閉じたら止める
    let mut t = state.targets.lock().unwrap();
    if let Some(gone) = t.remove(&tab) {
        // 同じロックを他のタブがまだ使っていれば残す
        if !t.values().any(|x| x.lock == gone.lock) {
            lock::release(&gone.lock);
        }
    }
}

/// すべてのタブを閉じる。シェルの起動時に呼ぶ（画面が読み直されたとき、前の画面のタブの監視とロックを残さない）
#[tauri::command]
fn close_all(state: State<AppState>) {
    let mut t = state.targets.lock().unwrap();
    for gone in t.values() {
        lock::release(&gone.lock);
    }
    t.clear();
}

/* ---------- AIの下見（仕様書 §14.1） ---------- */

/// Claude Code の場所。無ければ null（画面は依頼文のコピーにする）
#[tauri::command]
fn find_claude() -> Option<String> {
    claude::find().map(|p| p.to_string_lossy().into_owned())
}

/// タブの root で Claude Code を起動し、終わるまで待つ（async: 待つ間も画面は動く）
#[tauri::command(async)]
fn run_claude(state: State<AppState>, runs: State<claude::Runs>, tab: String, prompt: String, deny: Vec<String>, agent: Option<String>, model: Option<String>, office: Option<bool>) -> Result<claude::RunResult, String> {
    let (root, _, _) = state.target(&tab)?;
    runs.run(&tab, &root, &prompt, &deny, agent.as_deref(), model.as_deref(), office.unwrap_or(false))
}

#[tauri::command]
fn cancel_claude(runs: State<claude::Runs>, tab: String) -> bool {
    runs.cancel(&tab)
}

/// root の .review/観点.md。無ければ null（画面は既定の一覧を使う）。下の階層の観点.md は見ない（§14.2）
#[tauri::command]
fn read_viewpoints(state: State<AppState>, tab: String) -> Result<Option<String>, String> {
    let (root, _, _) = state.target(&tab)?;
    match std::fs::read(root.join(".review").join("観点.md")) {
        Ok(b) => Ok(Some(String::from_utf8_lossy(b.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&b)).into_owned())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("観点.md を読めません: {e}")),
    }
}

#[tauri::command]
fn list_md(state: State<AppState>, tab: String, all: Option<bool>) -> Result<files::Listing, String> {
    let (root, kind, doc) = state.target(&tab)?;
    Ok(match kind {
        Kind::Dir if all.unwrap_or(false) => files::list_all(&root),
        Kind::Dir => files::Listing { files: files::list_md(&root), ..Default::default() },
        Kind::File => files::Listing { files: doc.into_iter().filter(|d| root.join(d).is_file()).collect(), ..Default::default() },
    })
}

/// エクスプローラーに渡す引数。ファイルは選んだ状態でその場所を、フォルダは中を開く
fn explorer_arg(p: &Path, is_dir: bool) -> String {
    // rel から作ったパスには / が混ざる。explorer は / の混ざったパスを正しく受け取れない
    let s = p.display().to_string().replace('/', "\\");
    if !is_dir {
        // /select,"<パス>" の形でないと、空白を含むパスを正しく受け取れない（Windows のパスに " は使えない）
        format!("/select,\"{s}\"")
    } else if s.ends_with('\\') {
        s // ドライブの直下（C:\）。引用符で囲むと最後の \" が引用符の文字と解釈される
    } else {
        format!("\"{s}\"")
    }
}

/// エクスプローラーで開く。ファイルは選んだ状態でその場所を（ファイル自体は開かない。実行もしない）、フォルダは中を開く。
/// 空の名前は開いたフォルダ自体
#[tauri::command]
fn reveal_file(state: State<AppState>, tab: String, rel: String) -> Result<(), String> {
    let (root, _, _) = state.target(&tab)?;
    let p = if rel.is_empty() { root } else { files::resolve(&root, &rel)? };
    if !p.exists() {
        return Err(format!("見つかりません: {}", p.display()));
    }
    let mut cmd = std::process::Command::new("explorer.exe");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.raw_arg(explorer_arg(&p, p.is_dir()));
    }
    cmd.spawn().map(|_| ()).map_err(|e| format!("エクスプローラーを開けません: {e}"))
}

#[tauri::command]
fn read_md(state: State<AppState>, tab: String, rel: String) -> Result<Text, String> {
    let p = state.md(&tab, &rel)?;
    let bytes = std::fs::read(&p).map_err(|e| format!("読めません: {rel} — {e}"))?;
    let text = match files::kind_of(&rel) {
        // テキストは Shift_JIS のことがある
        Some(files::FileKind::Text) => files::decode_text(&bytes),
        Some(files::FileKind::Md) => String::from_utf8_lossy(&bytes).into_owned(), // Node の readFileSync(…, 'utf8') と同じく、BOM は残し、壊れたバイトは U+FFFD にする
        _ => return Err(format!("中身を読むファイルではありません: {rel}")),
    };
    Ok(Text { text, mtime: files::mtime(&p).unwrap_or(0.0) })
}

#[tauri::command]
fn read_comments(state: State<AppState>, tab: String, rel: String) -> Result<Option<Text>, String> {
    let p = files::json_current(&state.md(&tab, &rel)?);
    match files::retry_io(|| std::fs::read(&p)) {
        Ok(bytes) => Ok(Some(Text { text: String::from_utf8_lossy(&bytes).into_owned(), mtime: files::mtime(&p).unwrap_or(0.0) })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("指摘ファイルを読めません: {} — {e}", p.display())),
    }
}

/// AI の提案ファイル（.review/<名前>.ai.json）を読む。無ければ null
#[tauri::command]
fn read_ai(state: State<AppState>, tab: String, rel: String) -> Result<Option<Text>, String> {
    let p = files::ai_path_for(&state.md(&tab, &rel)?);
    match files::retry_io(|| std::fs::read(&p)) {
        Ok(bytes) => Ok(Some(Text { text: String::from_utf8_lossy(&bytes).into_owned(), mtime: files::mtime(&p).unwrap_or(0.0) })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("AI の提案ファイルを読めません: {} — {e}", p.display())),
    }
}

#[derive(Serialize)]
struct CommentsOf {
    rel: String,
    text: String,
    mtime: f64,
}

/// 複数の MD の指摘ファイルを1回で読む。あるものだけを返す（ツリーの件数表示用。
/// 1件ずつ呼ぶと、1000 ファイルのフォルダでは一覧を取るたびに 1000 回の呼び出しになる）
/// 1件だけ頼まれたとき（開いているファイルの読み直し）は、読めなければエラーにする。
/// 「無い」と同じに扱うと、使用中で読めなかっただけで指摘が全部消えたことになる
#[tauri::command]
fn read_comments_many(state: State<AppState>, tab: String, rels: Vec<String>) -> Result<Vec<CommentsOf>, String> {
    read_many(&state, &tab, rels, files::json_current, "指摘ファイル")
}

/// 複数の MD の AI の提案ファイルを1回で読む。読み方は read_comments_many と同じ
#[tauri::command]
fn read_ai_many(state: State<AppState>, tab: String, rels: Vec<String>) -> Result<Vec<CommentsOf>, String> {
    read_many(&state, &tab, rels, files::ai_path_for, "AI の提案ファイル")
}

/// path_of で MD から読むファイルを決める。label はエラーの文言に使う
fn read_many(state: &AppState, tab: &str, rels: Vec<String>, path_of: fn(&Path) -> PathBuf, label: &str) -> Result<Vec<CommentsOf>, String> {
    let strict = rels.len() == 1;
    let mut out = Vec::new();
    for rel in rels {
        let p = path_of(&state.md(tab, &rel)?);
        let read = if strict { files::retry_io(|| std::fs::read(&p)) } else { std::fs::read(&p) };
        match read {
            Ok(bytes) => out.push(CommentsOf { text: String::from_utf8_lossy(&bytes).into_owned(), mtime: files::mtime(&p).unwrap_or(0.0), rel }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) if strict => return Err(format!("{label}を読めません: {} — {e}", p.display())),
            Err(_) => {}
        }
    }
    Ok(out)
}

#[derive(Serialize)]
struct Written {
    ok: bool,   // false = expect と今の更新時刻が違った（外部で書き換えられていた）ので書いていない
    mtime: f64, // ok なら書いた後の、そうでなければ今の更新時刻（無ければ 0）
}

/// 指摘ファイルを書く。text が null なら消す。
/// expect は画面側が最後に知っている更新時刻（無ければ 0）。今の値と違えば書かずに ok:false を返す。
/// Claude が JSON を直している最中に古い内容で上書きして、返信や状態の変更を消さないため。
/// 以前の置き場所（review/）から読んでいたものは、書くときに .review/ へ移し、review/ 側を消す。
#[tauri::command]
fn write_comments(state: State<AppState>, tab: String, rel: String, text: Option<String>, expect: f64) -> Result<Written, String> {
    let md = state.md(&tab, &rel)?;
    let p = files::json_path_for(&md);
    let cur = files::json_current(&md); // いま読んでいるファイル（.review か、以前の review）
    let _w = state.write.lock().unwrap();
    let now = files::mtime(&cur).unwrap_or(0.0);
    if now != expect {
        return Ok(Written { ok: false, mtime: now });
    }
    let legacy = cur != p;
    match text {
        Some(t) => {
            files::write_atomic(&p, &t)?;
            if legacy {
                files::drop_legacy(&cur);
            }
            Ok(Written { ok: true, mtime: files::mtime(&p).unwrap_or(0.0) })
        }
        None => {
            if cur.exists() {
                files::retry_io(|| std::fs::remove_file(&cur)).map_err(|e| format!("消せません: {} — {e}", cur.display()))?;
            }
            if legacy {
                files::drop_legacy(&cur);
            }
            Ok(Written { ok: true, mtime: 0.0 })
        }
    }
}

/// AI の提案ファイルを書く。text が null なら消す。expect の扱いは write_comments と同じ
#[tauri::command]
fn write_ai(state: State<AppState>, tab: String, rel: String, text: Option<String>, expect: f64) -> Result<Written, String> {
    let p = files::ai_path_for(&state.md(&tab, &rel)?);
    let _w = state.write.lock().unwrap();
    let now = files::mtime(&p).unwrap_or(0.0);
    if now != expect {
        return Ok(Written { ok: false, mtime: now });
    }
    match text {
        Some(t) => {
            files::write_atomic(&p, &t)?;
            Ok(Written { ok: true, mtime: files::mtime(&p).unwrap_or(0.0) })
        }
        None => {
            if p.exists() {
                files::retry_io(|| std::fs::remove_file(&p)).map_err(|e| format!("消せません: {} — {e}", p.display()))?;
            }
            Ok(Written { ok: true, mtime: 0.0 })
        }
    }
}

#[tauri::command]
fn stat_docs(state: State<AppState>, tab: String, rels: Vec<String>) -> Result<Vec<DocStat>, String> {
    let mut out = Vec::new();
    for rel in rels {
        let p = state.md(&tab, &rel)?;
        out.push(DocStat {
            // フォルダ全体には本文が無い。「消えた」とみなされないよう、変わらない値を返す
            md_mtime: if rel.is_empty() { Some(1.0) } else { files::mtime(&p) },
            json_mtime: files::mtime(&files::json_current(&p)).unwrap_or(0.0),
            ai_mtime: files::mtime(&files::ai_path_for(&p)).unwrap_or(0.0),
            rel,
        });
    }
    Ok(out)
}

/// 既定のアプリで開く（root の中の、画像と Word・Excel・draw.io などだけ。実行できるファイルは開かない）
#[tauri::command]
fn open_file(app: AppHandle, state: State<AppState>, tab: String, rel: String) -> Result<(), String> {
    let (root, _, _) = state.target(&tab)?;
    let p = files::resolve(&root, &rel)?;
    if !files::is_openable(&rel) || !p.is_file() {
        return Err(format!("開けません: {rel}"));
    }
    app.opener().open_path(p.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

/// 開く対象として渡された（ドロップ・ファイル選択・引数）Word・Excel などを既定のアプリで開く。
/// レビュー画面には出せないので、タブは作らない
#[tauri::command]
fn open_external(app: AppHandle, path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let name = p.file_name().unwrap_or_default().to_string_lossy().into_owned();
    if !matches!(files::kind_of(&name), Some(files::FileKind::External)) || !p.is_file() {
        return Err(format!("開けません: {path}"));
    }
    app.opener().open_path(p.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

/* ---------- 設定 ----------
 * 中身の形は画面側（shell.js）が決める。Rust はファイルとして読み書きするだけ */

struct Settings {
    dir: data::DataDir,
    lock: Mutex<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsFile {
    text: Option<String>,
    data_dir: String,
    fallback: bool,
    plugin: bool,
}

#[tauri::command]
fn get_settings(s: State<Settings>) -> SettingsFile {
    let _l = s.lock.lock().unwrap();
    SettingsFile {
        text: std::fs::read_to_string(s.dir.path.join("settings.json")).ok(),
        data_dir: s.dir.path.to_string_lossy().into_owned(),
        fallback: s.dir.fallback,
        plugin: s.dir.plugin,
    }
}

#[tauri::command]
fn set_settings(s: State<Settings>, text: String) -> Result<(), String> {
    let _l = s.lock.lock().unwrap();
    files::write_atomic(&s.dir.path.join("settings.json"), &text)
}

/// データフォルダをエクスプローラーで開く（設定画面から）
#[tauri::command]
fn open_data_dir(app: AppHandle, s: State<Settings>) -> Result<(), String> {
    app.opener().open_path(s.dir.path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

/// 対象がまだあるか（最近使ったもののうち、消えたものをグレーにするため）
#[tauri::command]
fn exists(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| Path::new(p).exists()).collect()
}

/// 起動時の引数（exe にドロップされた MD やフォルダ。複数可）。1回だけ返す
#[tauri::command]
fn initial_targets(state: State<AppState>) -> Vec<String> {
    std::mem::take(&mut *state.initial.lock().unwrap())
}

/// 引数のうち、開く対象（フラグ以外）を絶対パスにして返す。相対パスは cwd 基準
fn targets_from_args(args: &[String], cwd: &Path) -> Vec<String> {
    args.iter()
        .skip(1) // exe 自身
        .filter(|a| !a.starts_with('-'))
        .map(|a| {
            let p = PathBuf::from(a);
            let abs = if p.is_absolute() { p } else { cwd.join(p) };
            abs.to_string_lossy().into_owned()
        })
        .collect()
}

/* ---------- 監視 ---------- */

/// 変更を 250ms まとめてから画面に知らせる（保存1回で複数のイベントが来るため）
fn start_watch(app: &AppHandle, tab: &str, root: &Path, kind: Kind, doc: Option<String>) -> notify::Result<RecommendedWatcher> {
    let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
    let mut w = notify::recommended_watcher(tx)?;
    w.watch(root, RecursiveMode::Recursive)?;

    let (app, tab, root) = (app.clone(), tab.to_string(), root.to_path_buf());
    std::thread::spawn(move || {
        // watcher が落ちると送り手が消えて recv がエラーになり、このスレッドも終わる
        while let Ok(first) = rx.recv() {
            let mut batch = vec![first];
            while let Ok(ev) = rx.recv_timeout(Duration::from_millis(250)) {
                batch.push(ev);
            }
            let mut rels = BTreeSet::new();
            let mut tree = false;
            for ev in batch.into_iter().flatten() {
                let structural = matches!(
                    ev.kind,
                    EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(notify::event::ModifyKind::Name(_))
                );
                for p in &ev.paths {
                    // 「すべて表示」のツリーのため、表に無いファイルやフォルダの追加・削除でもツリーを作り直す
                    if structural && kind == Kind::Dir && shown_in_all(&root, p) {
                        tree = true;
                    }
                    if let Some((rel, is_doc)) = classify(&root, p) {
                        if kind == Kind::File && doc.as_deref() != Some(rel.as_str()) {
                            continue;
                        }
                        if is_doc && structural {
                            tree = true;
                        }
                        rels.insert(rel);
                    }
                }
            }
            if !rels.is_empty() || tree {
                let _ = app.emit("fs-changed", FsChanged { tab: tab.clone(), rels: rels.into_iter().collect(), tree });
            }
        }
    });
    Ok(w)
}

/// 「すべて表示」のツリーに出る場所か（node_modules・.git・.review の下は出ない）
fn shown_in_all(root: &Path, p: &Path) -> bool {
    match files::to_rel(root, p) {
        Some(rel) if !rel.is_empty() => rel.split('/').all(|s| !files::skipped_all(s)),
        _ => false,
    }
}

/// 変更されたパスを、対応する MD の相対パスにする。(rel, MD そのものか)
///   docs/a.md                       → ("docs/a.md", true)
///   docs/.review/a.comments.json    → ("docs/a.md", false)（以前の docs/review/ も同じ）
///   docs/.review/b.txt.comments.json → ("docs/b.txt", false)
///   docs/.review/a.ai.json          → ("docs/a.md", false)（AI の提案。以前の review/ は見ない）
///   docs/b.txt / docs/c.xlsx        → (そのもの, true)（ツリーに出すもの）
/// .comments.json と .ai.json は末尾が違うので取り違えない（a.ai.comments.json は a.ai.md の指摘）
fn classify(root: &Path, p: &Path) -> Option<(String, bool)> {
    let rel = files::to_rel(root, p)?;
    let parts: Vec<&str> = rel.split('/').collect();
    let (name, dirs) = parts.split_last()?;
    let json = match files::source_of_comments(name) {
        Some(src) => Some((src, true)),
        None => files::source_of_ai(name).map(|src| (src, false)),
    };
    if let Some((src, legacy_ok)) = json {
        let (review, dirs) = dirs.split_last()?;
        let in_review = *review == files::REVIEW_DIR || (legacy_ok && *review == files::LEGACY_REVIEW_DIR);
        if !in_review || dirs.iter().any(|d| files::skipped(d)) {
            return None;
        }
        let mut v: Vec<String> = dirs.iter().map(|s| s.to_string()).collect();
        v.push(src);
        let rel = v.join("/");
        // root の .review/.folder.*.json はフォルダ全体（空の名前）。下の階層のものは見ない
        if rel == files::FOLDER_MD {
            return Some((String::new(), false));
        }
        if rel.rsplit('/').next() == Some(files::FOLDER_MD) {
            return None;
        }
        return Some((rel, false));
    }
    if files::kind_of(name).is_some() && !dirs.iter().any(|d| files::skipped(d)) && !files::skipped(name) {
        return Some((rel, true));
    }
    None
}

/* ---------- 画像の配信 ----------
 * http://mdr.localhost/<tab>/<root からの相対パス>
 * スキルの /media/ と同じく、root の中の画像だけを返す。MD やソースは返さない。 */
fn serve_media(app: &AppHandle, uri: &str) -> tauri::http::Response<Cow<'static, [u8]>> {
    let not_found = || tauri::http::Response::builder().status(404).body(Cow::Borrowed(&b"not found"[..])).unwrap();
    let path = uri.split(['?', '#']).next().unwrap_or("");
    let path = path.split_once("://").map(|(_, r)| r).unwrap_or(path);
    let path = path.split_once('/').map(|(_, r)| r).unwrap_or(""); // ホスト名を落とす
    let Some((tab, enc)) = path.split_once('/') else { return not_found() };

    // Office などのファイルのアイコン: http://mdr.localhost/_icon/<拡張子>
    if tab == "_icon" {
        let ext = enc.to_ascii_lowercase();
        if !files::EXTERNAL_EXT.contains(&ext.as_str()) {
            return not_found();
        }
        let Some(png) = icon::png_for_ext(&ext) else { return not_found() };
        return tauri::http::Response::builder()
            .header("Content-Type", "image/png")
            .header("Cache-Control", "max-age=3600")
            .body(Cow::Owned(png))
            .unwrap();
    }
    let Ok(rel) = percent_encoding::percent_decode_str(enc).decode_utf8() else { return not_found() };

    let state = app.state::<AppState>();
    let Ok((root, _, _)) = state.target(tab) else { return not_found() };
    let Ok(abs) = files::resolve(&root, &rel) else { return not_found() };
    let Some(mime) = files::img_mime(&abs) else { return not_found() };
    let Ok(bytes) = std::fs::read(&abs) else { return not_found() };

    let mut res = tauri::http::Response::builder()
        .header("Content-Type", mime)
        .header("Cache-Control", "max-age=60")
        .header("X-Content-Type-Options", "nosniff");
    if mime == "image/svg+xml" {
        // SVG を単体で開かれても中のスクリプトが動かないように
        res = res.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    }
    res.body(Cow::Owned(bytes)).unwrap()
}

/* ---------- 起動 ---------- */

/// WebView2 の起動引数。指定すると wry の既定（右クリックのミニメニュー・SmartScreen を切る）が
/// 置き換わるので、それも含める。
///   --disable-gpu     メモリが約100MB減る（描くのは文章と SVG だけなので影響は小さい）
///   --in-process-gpu  GPU 用のプロセスを本体のプロセスにまとめる。さらに約10MB減る
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-gpu --in-process-gpu";

const WEBVIEW2_URL: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";

/// 起動できないときの案内。webview2 なら OK で配布ページを開く
#[cfg(windows)]
fn fatal(text: &str, webview2: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDOK, MB_ICONERROR, MB_OK, MB_OKCANCEL};
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (text, title) = (wide(text), wide("docair"));
    let flags = if webview2 { MB_OKCANCEL } else { MB_OK } | MB_ICONERROR;
    let r = unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), flags) };
    if webview2 && r == IDOK {
        let _ = tauri_plugin_opener::open_url(WEBVIEW2_URL, None::<&str>);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // コマンドから開く（docair.exe --wait <対象>）。ウィンドウは出さず、結果を終了コードで返す
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == cli::FLAG) {
        std::process::exit(cli::run(&args));
    }

    // WebView2 ランタイムがなければ、ここで日本語の案内を出して終わる
    // （調べずに進むと、Tauri が英語のメッセージを出したうえで起動に失敗する）
    #[cfg(windows)]
    if wry::webview_version().is_err() {
        fatal(
            "Microsoft Edge WebView2 ランタイムが見つからないため、起動できません。\n\n\
             OK を押すと配布ページを開きます。「Evergreen Bootstrapper」を入れてから、もう一度起動してください。\n\
             （Windows 11 には最初から入っています）",
            true,
        );
        std::process::exit(1);
    }

    let state = AppState::default();
    let data_dir = data::locate();
    let webview_dir = data_dir.path.join("webview");
    let cwd = std::env::current_dir().unwrap_or_default();
    *state.initial.lock().unwrap() = targets_from_args(&args, &cwd);

    let app = tauri::Builder::default()
        // 多重起動しない。2つ目の起動で渡された対象は、起動中のウィンドウに新しいタブで開かせる。
        // （最初に登録すること。2つ目のプロセスはここで終わる）
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let paths = targets_from_args(&args, Path::new(&cwd));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            if !paths.is_empty() {
                let _ = app.emit("open-request", paths);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(state)
        .manage(claude::Runs::default())
        .manage(Settings { dir: data_dir, lock: Mutex::new(()) })
        // ウィンドウは設定ファイルではなくここで作る。WebView2 のデータの置き場所と起動引数を指定するため
        .setup(move |app| {
            let built = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("docair")
                .inner_size(1400.0, 900.0)
                .min_inner_size(720.0, 480.0)
                .data_directory(webview_dir.clone())
                .additional_browser_args(BROWSER_ARGS)
                .build();
            if let Err(e) = built {
                #[cfg(windows)]
                fatal(&format!("画面を作れませんでした。\n\n（詳細: {e}）"), false);
                std::process::exit(1);
            }
            Ok(())
        })
        .register_uri_scheme_protocol("mdr", |ctx, req| serve_media(ctx.app_handle(), &req.uri().to_string()))
        .invoke_handler(tauri::generate_handler![
            open_target,
            close_target,
            close_all,
            list_md,
            read_md,
            read_comments,
            read_ai,
            read_comments_many,
            write_comments,
            read_ai_many,
            write_ai,
            stat_docs,
            open_file,
            open_external,
            reveal_file,
            initial_targets,
            get_settings,
            set_settings,
            open_data_dir,
            exists,
            find_claude,
            run_claude,
            cancel_claude,
            read_viewpoints
        ])
        .build(tauri::generate_context!())
        .expect("起動に失敗しました");

    app.run(|app, ev| {
        if let RunEvent::Exit = ev {
            // 終了時に自分のロックを片付ける（落ちた場合はスキル側と同じく、次回 PID を見て消す）
            app.state::<claude::Runs>().cancel_all(); // 動いている下見も止める
            let state = app.state::<AppState>();
            for t in state.targets.lock().unwrap().values() {
                lock::release(&t.lock);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explorer_args() {
        // rel の / は \ に直す。ファイルは選ぶだけで、開かない
        assert_eq!(explorer_arg(&Path::new(r"C:\my docs").join("sub/a b.exe"), false), r#"/select,"C:\my docs\sub\a b.exe""#);
        assert_eq!(explorer_arg(Path::new(r"C:\my docs,1"), true), r#""C:\my docs,1""#);
        assert_eq!(explorer_arg(Path::new(r"C:\"), true), r"C:\");
    }

    #[test]
    fn classify_paths() {
        let root = Path::new("R");
        let c = |rel: &str| classify(root, &root.join(rel));
        assert_eq!(c("docs/a.md"), Some(("docs/a.md".into(), true)));
        assert_eq!(c("docs/.review/a.comments.json"), Some(("docs/a.md".into(), false)));
        assert_eq!(c("docs/review/a.comments.json"), Some(("docs/a.md".into(), false)));
        assert_eq!(c("docs/.review/b.txt.comments.json"), Some(("docs/b.txt".into(), false)));
        assert_eq!(c("docs/.review/a.ai.json"), Some(("docs/a.md".into(), false)));
        assert_eq!(c(".review/.folder.comments.json"), Some(("".into(), false)));
        assert_eq!(c(".review/.folder.ai.json"), Some(("".into(), false)));
        assert_eq!(c("docs/.review/.folder.comments.json"), None);
        assert_eq!(c("docs/.review/表.xlsx.ai.json"), Some(("docs/表.xlsx".into(), false)));
        assert_eq!(c("docs/review/a.ai.json"), None); // AI の提案は以前の置き場所を見ない
        assert_eq!(c("docs/a.ai.json"), None);
        assert_eq!(c(".review/a.ai.comments.json"), Some(("a.ai.md".into(), false)));
        assert_eq!(c(".review/a.comments.ai.json"), Some(("a.comments.md".into(), false)));
        assert_eq!(c("node_modules/.review/a.ai.json"), None);
        assert_eq!(c("docs/c.xlsx"), Some(("docs/c.xlsx".into(), true)));
    }
}
