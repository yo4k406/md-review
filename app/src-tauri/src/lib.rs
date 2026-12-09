//! md-review デスクトップ版の Rust 側。
//! 受け持つのはファイルまわりだけ（走査・読み書き・監視・ロック・画像配信・外部で開く）。
//! ブロック分割・指摘の紐づけ・描画は画面側の JS（core/）が行う。スキルと実装を1本にするため。

mod files;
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

    /// tab 内の MD を絶対パスにする。1ファイルだけ開いたタブでは、そのファイル以外は拒否
    fn md(&self, tab: &str, rel: &str) -> Result<PathBuf, String> {
        let (root, kind, doc) = self.target(tab)?;
        if !files::is_md(rel) {
            return Err(format!("MD ではありません: {rel}"));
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
}

#[derive(Serialize, Clone)]
struct FsChanged {
    tab: String,
    rels: Vec<String>,
    tree: bool,
}

/// path.resolve と同じく絶対パスにして、末尾の区切りを落とす（ロックの名前をスキルと揃えるため）
fn normalize_root(p: &Path) -> Result<PathBuf, String> {
    let abs = std::path::absolute(p).map_err(|e| format!("パスを解釈できません: {e}"))?;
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
        if !files::is_md(&name) {
            return Err(format!("MD ファイルではありません: {path}"));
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
fn close_target(state: State<AppState>, tab: String) {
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

#[tauri::command]
fn list_md(state: State<AppState>, tab: String) -> Result<Vec<String>, String> {
    let (root, kind, doc) = state.target(&tab)?;
    Ok(match kind {
        Kind::Dir => files::list_md(&root),
        Kind::File => doc.into_iter().filter(|d| root.join(d).is_file()).collect(),
    })
}

#[tauri::command]
fn read_md(state: State<AppState>, tab: String, rel: String) -> Result<Text, String> {
    let p = state.md(&tab, &rel)?;
    let bytes = std::fs::read(&p).map_err(|e| format!("読めません: {rel} — {e}"))?;
    // Node の readFileSync(…, 'utf8') と同じく、BOM は残し、壊れたバイトは U+FFFD にする
    let text = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Text { text, mtime: files::mtime(&p).unwrap_or(0.0) })
}

#[tauri::command]
fn read_comments(state: State<AppState>, tab: String, rel: String) -> Result<Option<Text>, String> {
    let p = files::json_path_for(&state.md(&tab, &rel)?);
    match std::fs::read(&p) {
        Ok(bytes) => Ok(Some(Text { text: String::from_utf8_lossy(&bytes).into_owned(), mtime: files::mtime(&p).unwrap_or(0.0) })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("指摘ファイルを読めません: {} — {e}", p.display())),
    }
}

#[derive(Serialize)]
struct Written {
    ok: bool,   // false = expect と今の更新時刻が違った（外部で書き換えられていた）ので書いていない
    mtime: f64, // ok なら書いた後の、そうでなければ今の更新時刻（無ければ 0）
}

/// 指摘ファイルを書く。text が null なら消す。
/// expect は画面側が最後に知っている更新時刻（無ければ 0）。今の値と違えば書かずに ok:false を返す。
/// Claude が JSON を直している最中に古い内容で上書きして、返信や状態の変更を消さないため。
#[tauri::command]
fn write_comments(state: State<AppState>, tab: String, rel: String, text: Option<String>, expect: f64) -> Result<Written, String> {
    let p = files::json_path_for(&state.md(&tab, &rel)?);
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
                std::fs::remove_file(&p).map_err(|e| format!("消せません: {} — {e}", p.display()))?;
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
            md_mtime: files::mtime(&p),
            json_mtime: files::mtime(&files::json_path_for(&p)).unwrap_or(0.0),
            rel,
        });
    }
    Ok(out)
}

/// 画像を既定のアプリで開く（root の中の画像だけ）
#[tauri::command]
fn open_media(app: AppHandle, state: State<AppState>, tab: String, rel: String) -> Result<(), String> {
    let (root, _, _) = state.target(&tab)?;
    let p = files::resolve(&root, &rel)?;
    if files::img_mime(&p).is_none() || !p.is_file() {
        return Err(format!("開けません: {rel}"));
    }
    app.opener().open_path(p.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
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
                    if let Some((rel, is_md)) = classify(&root, p) {
                        if kind == Kind::File && doc.as_deref() != Some(rel.as_str()) {
                            continue;
                        }
                        if is_md && structural {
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

/// 変更されたパスを、対応する MD の相対パスにする。(rel, MD そのものか)
///   docs/a.md                       → ("docs/a.md", true)
///   docs/review/a.comments.json     → ("docs/a.md", false)
fn classify(root: &Path, p: &Path) -> Option<(String, bool)> {
    let rel = files::to_rel(root, p)?;
    let parts: Vec<&str> = rel.split('/').collect();
    let (name, dirs) = parts.split_last()?;
    if let Some(stem) = name.strip_suffix(".comments.json") {
        let (review, dirs) = dirs.split_last()?;
        if *review != "review" || dirs.iter().any(|d| files::skipped(d)) {
            return None;
        }
        let mut v: Vec<String> = dirs.iter().map(|s| s.to_string()).collect();
        v.push(format!("{stem}.md"));
        return Some((v.join("/"), false));
    }
    if files::is_md(name) && !dirs.iter().any(|d| files::skipped(d)) && !files::skipped(name) {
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let state = AppState::default();
    let args: Vec<String> = std::env::args().collect();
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
        .register_uri_scheme_protocol("mdr", |ctx, req| serve_media(ctx.app_handle(), &req.uri().to_string()))
        .invoke_handler(tauri::generate_handler![
            open_target,
            close_target,
            close_all,
            list_md,
            read_md,
            read_comments,
            write_comments,
            stat_docs,
            open_media,
            initial_targets
        ])
        .build(tauri::generate_context!())
        .expect("起動に失敗しました");

    app.run(|app, ev| {
        if let RunEvent::Exit = ev {
            // 終了時に自分のロックを片付ける（落ちた場合はスキル側と同じく、次回 PID を見て消す）
            let state = app.state::<AppState>();
            for t in state.targets.lock().unwrap().values() {
                lock::release(&t.lock);
            }
        }
    });
}
