//! 対象フォルダの中のファイルを扱う。画面から来る相対パスは必ずここで検査してから使う。

use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

/// 走査しないフォルダ（スキルと同じ）。加えて '.' で始まるものも飛ばす
pub const SKIP: [&str; 7] = ["node_modules", ".git", ".claude", "review", "outputs", "dist", "build"];

pub fn skipped(name: &str) -> bool {
    name.starts_with('.') || SKIP.contains(&name)
}

/// 「すべて表示」のときに走査しないフォルダ。ほかの '.' で始まるもの（.env・.claude など）は出す
pub const SKIP_ALL: [&str; 3] = ["node_modules", ".git", ".review"];

pub fn skipped_all(name: &str) -> bool {
    SKIP_ALL.contains(&name)
}

/// 「すべて表示」で一覧に出す上限（core/review-store.js の LIST_LIMIT と同じ）
pub const LIST_LIMIT: usize = 5000;

#[derive(serde::Serialize, Default)]
pub struct Listing {
    pub files: Vec<String>,
    pub dirs: Vec<String>, // 空のフォルダ（「すべて表示」のときだけ）
    pub truncated: bool,
}

pub fn is_md(name: &str) -> bool {
    name.to_lowercase().ends_with(".md")
}

/* ---------- ツリーに出すファイルの種類 ----------
 * core/kinds.js と同じ表（test/kinds.test.mjs で突き合わせる）。変えたら両方直すこと */
pub const MD_EXT: [&str; 1] = ["md"];
pub const TEXT_EXT: [&str; 6] = ["txt", "log", "json", "yaml", "yml", "xml"];
pub const IMAGE_EXT: [&str; 9] = ["png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "bmp", "ico"];
pub const EXTERNAL_EXT: [&str; 11] = ["docx", "doc", "xlsx", "xlsm", "xls", "csv", "pptx", "ppt", "pdf", "drawio", "dio"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FileKind {
    Md,
    Text,
    Image,
    External,
}

pub fn kind_of(name: &str) -> Option<FileKind> {
    let (_, ext) = name.rsplit_once('.')?;
    if ext.contains('/') || ext.contains('\\') {
        return None;
    }
    let ext = ext.to_lowercase();
    let e = ext.as_str();
    if MD_EXT.contains(&e) {
        Some(FileKind::Md)
    } else if TEXT_EXT.contains(&e) {
        Some(FileKind::Text)
    } else if IMAGE_EXT.contains(&e) {
        Some(FileKind::Image)
    } else if EXTERNAL_EXT.contains(&e) {
        Some(FileKind::External)
    } else {
        None
    }
}

/// レビュー画面で開くもの（指摘を書けるもの）。ツリーに出すものはすべて（Office などはファイル名だけを出す）
pub fn is_reviewable(name: &str) -> bool {
    kind_of(name).is_some()
}

/// タブとして開けるもの（引数・ドロップ・ファイル選択）。Office などはタブにせず既定のアプリで開く
pub fn is_tab_file(name: &str) -> bool {
    matches!(kind_of(name), Some(FileKind::Md | FileKind::Text | FileKind::Image))
}

/// 既定のアプリで開いてよいもの
pub fn is_openable(name: &str) -> bool {
    matches!(kind_of(name), Some(FileKind::Image | FileKind::External))
}

/// 指摘ファイルの名前。MD は拡張子を外し（以前からの形）、それ以外は残す。a.md → a.comments.json ／ a.txt → a.txt.comments.json
/// 開いたフォルダ全体（仕様書 §13）を置き換える、root にある見えないファイルの名前。
/// これの指摘ファイルが .review/.folder.comments.json、AI の提案が .review/.folder.ai.json になる
pub const FOLDER_MD: &str = ".folder.md";

pub fn comments_name(name: &str) -> String {
    format!("{}.comments.json", stem_of(name))
}

/// 指摘ファイルの名前から元のファイル名に戻す。a.txt.comments.json → a.txt ／ a.comments.json → a.md
pub fn source_of_comments(json_name: &str) -> Option<String> {
    Some(source_of_stem(json_name.strip_suffix(".comments.json")?))
}

/// AI の提案ファイルの名前。指摘ファイルと同じ決め方。a.md → a.ai.json ／ a.txt → a.txt.ai.json
pub fn ai_name(name: &str) -> String {
    format!("{}.ai.json", stem_of(name))
}

/// AI の提案ファイルの名前から元のファイル名に戻す。a.txt.ai.json → a.txt ／ a.ai.json → a.md
pub fn source_of_ai(json_name: &str) -> Option<String> {
    Some(source_of_stem(json_name.strip_suffix(".ai.json")?))
}

/// .review に置くファイルの名前の頭。MD は拡張子を外し、それ以外は残す
fn stem_of(name: &str) -> &str {
    if is_md(name) { &name[..name.len() - 3] } else { name }
}

/// 名前の頭から元のファイル名に戻す。表にある拡張子（MD 以外）ならそのまま、そうでなければ .md を付ける
fn source_of_stem(stem: &str) -> String {
    match kind_of(stem) {
        Some(FileKind::Text | FileKind::Image | FileKind::External) => stem.to_string(),
        _ => format!("{stem}.md"),
    }
}

/// テキストファイルの中身を文字列にする。UTF-8 として読めなければ Shift_JIS として読む（社内の古い .txt / .log 向け）。
/// BOM は残す（Node の readFileSync(…, 'utf8') と同じ。ブロック分割の側で落とす）
pub fn decode_text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::SHIFT_JIS.decode(bytes).0.into_owned(),
    }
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

/// 配下のツリーに出すファイル（kind_of が Some のもの）を root からの相対パス（'/' 区切り）で集める。並べ替えは画面側（スキルと同じ localeCompare）
pub fn list_md(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

/// 「すべて表示」の一覧。表に無いファイルと、空のフォルダ（ツリーに出すものが1つも無いフォルダ）も集める
pub fn list_all(root: &Path) -> Listing {
    let mut l = Listing::default();
    walk_all(root, root, &mut l);
    l
}

/// 戻り値は、このフォルダの下に何か1つでも出したか
fn walk_all(root: &Path, dir: &Path, l: &mut Listing) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else { return false };
    let mut any = false;
    for e in rd.flatten() {
        if l.files.len() + l.dirs.len() >= LIST_LIMIT {
            l.truncated = true;
            return true;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if skipped_all(&name) {
            continue;
        }
        let Ok(ft) = e.file_type() else { continue };
        let full = e.path();
        let Some(rel) = to_rel(root, &full) else { continue };
        if ft.is_dir() {
            if !walk_all(root, &full, l) {
                l.dirs.push(rel);
            }
            any = true;
        } else {
            l.files.push(rel);
            any = true;
        }
    }
    any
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
        } else if kind_of(&name).is_some() {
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

/// 指摘ファイルを置くフォルダ（MD と同じ階層）。'.' で始まるので走査の対象にもならない
pub const REVIEW_DIR: &str = ".review";
/// 以前の置き場所。読むことはあるが、書くときは REVIEW_DIR に移す
pub const LEGACY_REVIEW_DIR: &str = "review";

fn json_in(md_abs: &Path, dir: &str) -> PathBuf {
    let name = md_abs.file_name().unwrap_or_default().to_string_lossy();
    md_abs.parent().unwrap_or(Path::new("")).join(dir).join(comments_name(&name))
}

/// ファイルに対応する指摘ファイル（書く先）: <フォルダ>/.review/<comments_name>
pub fn json_path_for(md_abs: &Path) -> PathBuf {
    json_in(md_abs, REVIEW_DIR)
}

/// ファイルに対応する AI の提案ファイル: <フォルダ>/.review/<ai_name>（以前の review/ は見ない）
pub fn ai_path_for(md_abs: &Path) -> PathBuf {
    let name = md_abs.file_name().unwrap_or_default().to_string_lossy();
    md_abs.parent().unwrap_or(Path::new("")).join(REVIEW_DIR).join(ai_name(&name))
}

/// いま読むべき指摘ファイル。.review に無く、以前の review にだけあればそちらを返す
pub fn json_current(md_abs: &Path) -> PathBuf {
    let new = json_path_for(md_abs);
    if new.exists() {
        return new;
    }
    let old = json_in(md_abs, LEGACY_REVIEW_DIR);
    if old.exists() { old } else { new }
}

/// 以前の review にあった指摘ファイルを消す（.review に書いた後）。空になった review フォルダも消す
pub fn drop_legacy(old: &Path) {
    let _ = std::fs::remove_file(old);
    if let Some(dir) = old.parent() {
        let _ = std::fs::remove_dir(dir); // 空でなければ失敗するだけ
    }
}

/// 更新時刻（ms）。無ければ None
pub fn mtime(p: &Path) -> Option<f64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    Some(m.duration_since(UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
}

/// 一時的なロックで失敗したら、少し待ってやり直す。
/// OneDrive の同期や、ほかのアプリ（Claude の編集、エディタ）が掴んでいる間は
/// 読み書き・差し替えが「アクセスが拒否されました」「別のプロセスが使用中」で失敗する。
/// 無いファイル（NotFound）はやり直しても変わらないので、すぐ返す
pub fn retry_io<T>(mut f: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    const TRIES: u32 = 10;
    let mut n = 0;
    loop {
        match f() {
            Err(e) if n + 1 < TRIES && e.kind() != std::io::ErrorKind::NotFound => {
                n += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            r => return r,
        }
    }
}

/// 書いてから差し替える（書きかけの JSON を Claude やスキルに読ませない）
pub fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("フォルダを作れません: {e}"))?;
    }
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    retry_io(|| std::fs::write(&tmp, text)).map_err(|e| format!("書き込めません: {} — {e}", path.display()))?;
    retry_io(|| std::fs::rename(&tmp, path)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("書き込めません: {} — {e}", path.display())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 更新時刻（ms の小数）は画面と JSON で往復する（write_comments の expect）。
    /// 1ビットでもずれると、そのファイルは「外部で書き換えられた」扱いになり続けて保存できない
    #[test]
    fn mtime_survives_json_roundtrip() {
        use std::time::Duration;
        // 2026-12-10 に保存できなくなった実ファイルの時刻と、その近く
        for i in 0..20000u32 {
            let t = UNIX_EPOCH + Duration::new(1_796_887_766, 462_930_600 + i * 100);
            let ms = t.duration_since(UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0;
            let back: f64 = serde_json::from_str(&serde_json::to_string(&ms).unwrap()).unwrap();
            assert_eq!(back, ms, "{ms} が往復でずれた");
        }
    }

    #[test]
    fn review_dir_migrates_from_legacy() {
        let root = std::env::temp_dir().join(format!("mdr-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("review")).unwrap();
        let md = root.join("a.md");
        std::fs::write(&md, "# a\n").unwrap();

        // 何も無ければ .review を指す
        assert_eq!(json_current(&md), root.join(".review").join("a.comments.json"));

        // 以前の review にだけあれば、そちらを読む
        let old = root.join("review").join("a.comments.json");
        std::fs::write(&old, "{}").unwrap();
        assert_eq!(json_current(&md), old);

        // .review に書いて以前のものを消すと、空の review フォルダも消える
        write_atomic(&json_path_for(&md), "{}").unwrap();
        drop_legacy(&old);
        assert!(!old.exists());
        assert!(!root.join("review").exists());
        assert_eq!(json_current(&md), json_path_for(&md));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn kinds_and_comment_names() {
        assert_eq!(kind_of("a.MD"), Some(FileKind::Md));
        assert_eq!(kind_of("x.drawio.svg"), Some(FileKind::Image));
        assert_eq!(kind_of("a.drawio"), Some(FileKind::External));
        assert_eq!(kind_of("a.exe"), None);
        assert_eq!(kind_of("noext"), None);
        assert_eq!(comments_name("a.md"), "a.comments.json");
        assert_eq!(comments_name("a.txt"), "a.txt.comments.json");
        assert_eq!(source_of_comments("a.txt.comments.json").as_deref(), Some("a.txt"));
        assert_eq!(source_of_comments("v1.2.comments.json").as_deref(), Some("v1.2.md"));
        assert_eq!(source_of_comments("表.xlsx.comments.json").as_deref(), Some("表.xlsx"));
        assert_eq!(source_of_comments("a.ai.json"), None);
    }

    #[test]
    fn ai_names() {
        assert_eq!(ai_name("a.md"), "a.ai.json");
        assert_eq!(ai_name("a.txt"), "a.txt.ai.json");
        assert_eq!(ai_name("表.xlsx"), "表.xlsx.ai.json");
        assert_eq!(source_of_ai("a.ai.json").as_deref(), Some("a.md"));
        assert_eq!(source_of_ai("a.txt.ai.json").as_deref(), Some("a.txt"));
        assert_eq!(source_of_ai("v1.2.ai.json").as_deref(), Some("v1.2.md"));
        assert_eq!(source_of_ai("表.xlsx.ai.json").as_deref(), Some("表.xlsx"));
        assert_eq!(source_of_ai("a.comments.json"), None);
        let md = Path::new("docs").join("a.md");
        assert_eq!(ai_path_for(&md), Path::new("docs").join(".review").join("a.ai.json"));
    }

    #[test]
    fn list_all_includes_others_and_empty_dirs() {
        let root = std::env::temp_dir().join(format!("mdr-all-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for d in ["src", "empty/inner", ".git/objects", ".review", "node_modules/x", "only-dot", "review"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        for f in ["a.md", "src/x.js", "tool.exe", ".env", ".git/objects/o", ".review/a.comments.json", "node_modules/x/i.js", "only-dot/.keep", "review/a.comments.json"] {
            std::fs::write(root.join(f), "x").unwrap();
        }
        let mut l = list_all(&root);
        l.files.sort();
        l.dirs.sort();
        assert_eq!(l.files, vec![".env", "a.md", "only-dot/.keep", "review/a.comments.json", "src/x.js", "tool.exe"]);
        assert_eq!(l.dirs, vec!["empty/inner"]);
        assert!(!l.truncated);
        assert_eq!(list_md(&root), vec!["a.md"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn decode_shift_jis() {
        assert_eq!(decode_text("あいう".as_bytes()), "あいう");
        assert_eq!(decode_text(&[0x82, 0xa0, 0x82, 0xa2]), "あい"); // Shift_JIS の「あい」
    }
}
