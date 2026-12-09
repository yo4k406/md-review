//! 対象フォルダの中のファイルを扱う。画面から来る相対パスは必ずここで検査してから使う。

use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

/// 走査しないフォルダ（スキルと同じ）。加えて '.' で始まるものも飛ばす
pub const SKIP: [&str; 7] = ["node_modules", ".git", ".claude", "review", "outputs", "dist", "build"];

pub fn skipped(name: &str) -> bool {
    name.starts_with('.') || SKIP.contains(&name)
}

pub fn is_md(name: &str) -> bool {
    name.to_lowercase().ends_with(".md")
}

pub fn img_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => return None,
    })
}

/// 配下の .md を root からの相対パス（'/' 区切り）で集める。並べ替えは画面側（スキルと同じ localeCompare）
pub fn list_md(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if skipped(&name) {
            continue;
        }
        let Ok(ft) = e.file_type() else { continue };
        let full = e.path();
        if ft.is_dir() {
            walk(root, &full, out);
        } else if is_md(&name) {
            if let Some(rel) = to_rel(root, &full) {
                out.push(rel);
            }
        }
    }
}

pub fn to_rel(root: &Path, full: &Path) -> Option<String> {
    let r = full.strip_prefix(root).ok()?;
    let parts: Vec<String> = r.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    Some(parts.join("/"))
}

/// 画面から来た相対パスを root の下の絶対パスにする。外に出るもの・おかしな形は拒否
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() || rel.contains('\\') || rel.contains(':') {
        return Err(format!("パスが不正です: {rel}"));
    }
    let p = Path::new(rel);
    for c in p.components() {
        match c {
            Component::Normal(_) => {}
            _ => return Err(format!("パスが不正です: {rel}")),
        }
    }
    Ok(root.join(p))
}

/// MD に対応する指摘ファイル: <MD のフォルダ>/review/<名前>.comments.json
pub fn json_path_for(md_abs: &Path) -> PathBuf {
    let name = md_abs.file_name().unwrap_or_default().to_string_lossy();
    let stem = if is_md(&name) { &name[..name.len() - 3] } else { &name[..] };
    md_abs.parent().unwrap_or(Path::new("")).join("review").join(format!("{stem}.comments.json"))
}

/// 更新時刻（ms）。無ければ None
pub fn mtime(p: &Path) -> Option<f64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    Some(m.duration_since(UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
}

/// 書いてから差し替える（書きかけの JSON を Claude やスキルに読ませない）
pub fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("フォルダを作れません: {e}"))?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    std::fs::write(&tmp, text).map_err(|e| format!("書き込めません: {} — {e}", path.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("書き込めません: {} — {e}", path.display())
    })
}
