//! アプリのデータ（設定と WebView2 のキャッシュ）の置き場所。
//! ポータブル版なので exe の横の `docair-data\` に置く。
//! そこに書き込めない（Program Files に置いた、読み取り専用の USB など）ときは `%LOCALAPPDATA%\docair\` に切り替える。
//! Claude Code のプラグインの中にあるとき（`<プラグイン>/skills/review/bin/docair.exe`）も `%LOCALAPPDATA%\docair\` に置く。
//! プラグインは版ごとに別のフォルダに入り、手元のマーケットプレイス（フォルダ）から入れたときはそのフォルダから直接動くので、
//! exe の横に置くと、更新や組み立て直しのたびに設定が消えるため。
//!
//! 以前の名前（md-review）のときの設定が残っていれば、初めてのときだけ引き継ぐ（`migrate`）。

use std::path::{Path, PathBuf};

pub struct DataDir {
    pub path: PathBuf,
    /// exe の横に置けず、%LOCALAPPDATA% に切り替えたか
    pub fallback: bool,
    /// プラグインとして入っているので、%LOCALAPPDATA% に置いているか
    pub plugin: bool,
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

/// exe が Claude Code のプラグインのキャッシュ（`~/.claude/plugins/cache/<マーケットプレイス>/<名前>/<版>/`）の中にあるか
pub fn in_plugin_cache(exe: &Path) -> bool {
    exe.to_string_lossy().replace('\\', "/").to_lowercase().contains("/.claude/plugins/cache/")
}

/// プラグインのフォルダ（`.claude-plugin/plugin.json` があるところ）。
/// exe は `<プラグイン>/skills/review/bin/docair.exe` に置くので、4つ上（bin → review → skills → プラグイン）を見る。プラグインの中でなければ None
pub fn plugin_root(exe: &Path) -> Option<PathBuf> {
    let root = exe.parent()?.parent()?.parent()?.parent()?;
    root.join(".claude-plugin").join("plugin.json").is_file().then(|| root.to_path_buf())
}

/// 以前の名前のときの設定の置き場所（引き継ぐ元。先にあるものを優先する）
fn old_settings(exe: Option<&Path>, local: Option<&Path>, home: Option<&Path>) -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Some(l) = local {
        v.push(l.join("md-review").join("settings.json")); // プラグインのアプリ・切り替えたとき
    }
    if let Some(d) = exe.and_then(Path::parent) {
        v.push(d.join("md-review-data").join("settings.json")); // 同じフォルダに置いていた zip のアプリ
    }
    if let Some(h) = home {
        v.push(h.join(".claude").join("skills").join("md-review").join("bin").join("md-review-data").join("settings.json")); // スキル
    }
    v
}

/// 設定がまだ無ければ、以前の置き場所のうち最初に見つかったものを写す。
/// WebView2 の作業ファイルは引き継がない（大きく、作り直せるため）。引き継いだら true
fn migrate(dir: &Path, from: &[PathBuf]) -> bool {
    let to = dir.join("settings.json");
    if to.exists() {
        return false;
    }
    from.iter().find(|f| f.is_file()).is_some_and(|f| std::fs::copy(f, &to).is_ok())
}

fn local_root() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
}

fn local_app_data() -> PathBuf {
    local_root().unwrap_or_else(std::env::temp_dir).join("docair")
}

pub fn locate() -> DataDir {
    let exe = std::env::current_exe().ok();
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from);
    let old = old_settings(exe.as_deref(), local_root().as_deref(), home.as_deref());
    let found = |path: PathBuf, fallback: bool, plugin: bool| {
        migrate(&path, &old);
        DataDir { path, fallback, plugin }
    };
    if exe.as_deref().is_some_and(|e| in_plugin_cache(e) || plugin_root(e).is_some()) {
        let dir = local_app_data();
        let _ = std::fs::create_dir_all(&dir);
        return found(dir, false, true);
    }
    if let Some(dir) = exe.as_deref().and_then(|e| e.parent().map(|p| p.join("docair-data"))) {
        if writable(&dir) {
            return found(dir, false, false);
        }
    }
    let dir = local_app_data();
    let _ = std::fs::create_dir_all(&dir);
    found(dir, true, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_plugin_cache() {
        assert!(in_plugin_cache(Path::new(r"C:\Users\a\.claude\plugins\cache\docair-local\docair\1.3.0\skills\review\bin\docair.exe")));
        assert!(!in_plugin_cache(Path::new(r"C:\Users\a\.claude\skills\md-review\bin\md-review.exe")));
        assert!(!in_plugin_cache(Path::new(r"C:\tools\docair\docair.exe")));
    }

    #[test]
    fn finds_plugin_root_and_migrates_once() {
        let t = std::env::temp_dir().join(format!("docair-data-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        // プラグインの形: <root>/.claude-plugin/plugin.json と <root>/skills/review/bin/docair.exe
        let root = t.join("plugin");
        std::fs::create_dir_all(root.join(".claude-plugin")).unwrap();
        std::fs::write(root.join(".claude-plugin").join("plugin.json"), "{}").unwrap();
        let exe = root.join("skills").join("review").join("bin").join("docair.exe");
        assert_eq!(plugin_root(&exe).as_deref(), Some(root.as_path()));
        assert_eq!(plugin_root(&t.join("x").join("y").join("z").join("docair.exe")), None);

        // 以前の名前の設定を引き継ぐ。%LOCALAPPDATA%\md-review がスキルより優先。2回目は上書きしない
        let (local, home) = (t.join("local"), t.join("home"));
        let skill = home.join(".claude").join("skills").join("md-review").join("bin").join("md-review-data");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(skill.join("settings.json"), "skill").unwrap();
        let old = old_settings(Some(&exe), Some(&local), Some(&home));
        let dir = t.join("data");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(migrate(&dir, &old));
        assert_eq!(std::fs::read_to_string(dir.join("settings.json")).unwrap(), "skill");

        std::fs::create_dir_all(local.join("md-review")).unwrap();
        std::fs::write(local.join("md-review").join("settings.json"), "local").unwrap();
        let dir2 = t.join("data2");
        std::fs::create_dir_all(&dir2).unwrap();
        assert!(migrate(&dir2, &old));
        assert_eq!(std::fs::read_to_string(dir2.join("settings.json")).unwrap(), "local");
        assert!(!migrate(&dir2, &old));
        let _ = std::fs::remove_dir_all(&t);
    }
}
