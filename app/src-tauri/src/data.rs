//! アプリのデータ（設定と WebView2 のキャッシュ）の置き場所。
//! ポータブル版なので exe の横の `md-review-data\` に置く。
//! そこに書き込めない（Program Files に置いた、読み取り専用の USB など）ときは `%LOCALAPPDATA%\md-review\` に切り替える。

use std::path::{Path, PathBuf};

pub struct DataDir {
    pub path: PathBuf,
    /// exe の横に置けず、%LOCALAPPDATA% に切り替えたか
    pub fallback: bool,
}

/// 実際に書いてみて、書き込めるかを確かめる（フォルダの属性だけでは分からないため）
fn writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(".write-test");
    let ok = std::fs::write(&probe, b"ok").is_ok();
    let _ = std::fs::remove_file(&probe);
    ok
}

pub fn locate() -> DataDir {
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.join("md-review-data"))) {
        if writable(&dir) {
            return DataDir { path: dir, fallback: false };
        }
    }
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = base.join("md-review");
    let _ = std::fs::create_dir_all(&dir);
    DataDir { path: dir, fallback: true }
}
