//! アプリから Claude Code を起動する（仕様書 §14.1 の A）。
//! 依頼文は標準入力で渡す（コマンドラインの長さの制限を避ける）。
//! 書き込みは .review/ の *.ai.json だけを許し、本文と指摘のファイルは禁止する。
//! 禁止はユーザー設定の「常に許可」より優先される。使える道具そのものも絞り、Bash などは出さない。

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

/// 動いている Claude Code（タブごとに1つ）
#[derive(Default)]
pub struct Runs {
    pids: Mutex<HashMap<String, u32>>,
    cancelled: Mutex<HashSet<String>>,
}

#[derive(serde::Serialize)]
pub struct RunResult {
    ok: bool,
    cancelled: bool,
    code: Option<i32>,
    err: String,
    out: String, // 出力の最後（何も書かれなかったときに、Claude が何と言ったかを見せる）
}

/// Claude Code の場所。PATH、~/.local/bin（ネイティブ版の既定）、%APPDATA%\npm（npm 版）の順に探す。
/// エクスプローラーから起動したアプリは PATH が古いことがあるので、決まった場所も見る
pub fn find() -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(h) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        dirs.push(PathBuf::from(h).join(".local").join("bin"));
    }
    if let Some(a) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(a).join("npm"));
    }
    let names: &[&str] = if cfg!(windows) { &["claude.exe", "claude.cmd"] } else { &["claude"] };
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

/// 起動の引数（依頼文は含めない。標準入力で渡す）
/// agent: precheck（下見）か summary（要約）。プラグインのエージェント docair:<agent> として起動する（作法はエージェントが持つ）
/// model: sonnet・opus。None ならエージェントに決めたモデル（sonnet）
/// office: Office ファイルの要約。中身を取り出すために、Bash を python・powershell などに限って許す（それ以外は今までどおり Bash なし）
/// plugin_dir: アプリがプラグインの中にあるときの、そのプラグインのフォルダ。--plugin-dir で読み込ませ、アプリと同じ版のエージェントを使わせる
pub fn args(deny: &[String], agent: Option<&str>, model: Option<&str>, office: bool, plugin_dir: Option<&Path>) -> Vec<String> {
    let mut a: Vec<String> = [
        "-p",
        "--output-format",
        "text",
        "--permission-mode",
        "dontAsk", // 許可していない操作は聞かずに断る（画面がないため）
        "--tools",
        "Read,Glob,Grep,Edit,Write", // Bash・PowerShell・Web などは出さない。エージェントに決めた道具との両方にあるものだけが使える
        "--strict-mcp-config",                    // ユーザーが入れた MCP（ファイルを書けるものもある）を読まない
        "--no-session-persistence",
        "--allowedTools",
        "Read",
        "Glob",
        "Grep",
        "Edit(**/.review/*.ai.json)", // Edit の許可は Write（新しく作る）にも効く
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if office {
        let i = a.iter().position(|x| x == "--tools").unwrap() + 1;
        a[i].push_str(",Bash");
        // 許すのは中身を取り出すコマンドだけ。ほかの Bash（書き込み・削除など）は dontAsk で断られる（確かめた）。
        // スクリプトの中での書き込みは止められないので、終わったあとで元のファイルの更新時刻を確かめる（review-store.js）
        a.extend(["Bash(python *)", "Bash(py *)", "Bash(uv run *)", "Bash(powershell *)"].iter().map(|s| s.to_string()));
    }
    if let Some(g) = agent.filter(|g| matches!(*g, "precheck" | "summary")) {
        a.extend(["--agent".into(), format!("docair:{g}")]);
    }
    if let Some(p) = plugin_dir {
        a.extend(["--plugin-dir".into(), p.to_string_lossy().into_owned()]);
    }
    // 指定しないとユーザー設定のモデル・思考の量を引き継ぎ、古いモデルや high では1回の下見に数分かかる（§14.1）
    if let Some(m) = model.filter(|m| matches!(*m, "sonnet" | "opus")) {
        a.extend(["--model".into(), m.into(), "--effort".into(), "medium".into()]);
    }
    if !deny.is_empty() {
        a.push("--disallowedTools".into());
        a.extend(deny.iter().cloned());
    }
    a
}

#[cfg(windows)]
fn no_window(c: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    c.creation_flags(CREATE_NO_WINDOW);
}
#[cfg(not(windows))]
fn no_window(_: &mut Command) {}

/// エラー出力から、毎回出る案内（サインインの期限など）を除く
fn error_text(stderr: &str, stdout: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.contains("sign-in") && !l.starts_with("Warning:") && !l.contains("is not matched by file permission checks"))
        .collect();
    let s = if lines.is_empty() { stdout.trim().to_string() } else { lines.join("\n") };
    s.chars().take(500).collect()
}

/// 文の最後の n 文字
fn tail(s: &str, n: usize) -> String {
    let s = s.trim();
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

impl Runs {
    /// root で Claude Code を起動し、終わるまで待つ（呼ぶ側は別のスレッドで呼ぶ）
    pub fn run(&self, tab: &str, root: &Path, prompt: &str, deny: &[String], agent: Option<&str>, model: Option<&str>, office: bool) -> Result<RunResult, String> {
        let exe = find().ok_or("Claude Code が見つかりません")?;
        let mut c = Command::new(&exe);
        let plugin = std::env::current_exe().ok().as_deref().and_then(crate::data::plugin_root);
        c.args(args(deny, agent, model, office, plugin.as_deref()))
            .current_dir(root)
            .env_remove("CLAUDECODE") // Claude Code の中から起動されたアプリでも、入れ子とみなされないように
            .env_remove("CLAUDE_CODE_ENTRYPOINT")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        no_window(&mut c);
        {
            let mut pids = self.pids.lock().unwrap();
            if pids.contains_key(tab) {
                return Err("このタブでは Claude Code がすでに動いています".into());
            }
            let mut child = c.spawn().map_err(|e| format!("Claude Code を起動できません: {e}"))?;
            pids.insert(tab.to_string(), child.id());
            self.cancelled.lock().unwrap().remove(tab);
            drop(pids);
            let r = Self::wait(&mut child, prompt);
            self.pids.lock().unwrap().remove(tab);
            let cancelled = self.cancelled.lock().unwrap().remove(tab);
            let (code, out, err) = r?;
            let ok = code == Some(0) && !cancelled;
            Ok(RunResult { ok, cancelled, code, err: if ok || cancelled { String::new() } else { error_text(&err, &out) }, out: tail(&out, 500) })
        }
    }

    fn wait(child: &mut std::process::Child, prompt: &str) -> Result<(Option<i32>, String, String), String> {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(prompt.as_bytes()); // 閉じると入力の終わりになる
        }
        // 出力は別のスレッドで読み切る（パイプが詰まって止まらないように）
        let mut so = child.stdout.take();
        let mut se = child.stderr.take();
        let t1 = std::thread::spawn(move || {
            let mut b = Vec::new();
            if let Some(s) = so.as_mut() {
                let _ = s.read_to_end(&mut b);
            }
            String::from_utf8_lossy(&b).into_owned()
        });
        let t2 = std::thread::spawn(move || {
            let mut b = Vec::new();
            if let Some(s) = se.as_mut() {
                let _ = s.read_to_end(&mut b);
            }
            String::from_utf8_lossy(&b).into_owned()
        });
        let status = child.wait().map_err(|e| format!("Claude Code の終わりを待てません: {e}"))?;
        Ok((status.code(), t1.join().unwrap_or_default(), t2.join().unwrap_or_default()))
    }

    /// 止める（子プロセスもまとめて）。動いていなければ何もしない
    pub fn cancel(&self, tab: &str) -> bool {
        let pid = self.pids.lock().unwrap().get(tab).copied();
        let Some(pid) = pid else { return false };
        self.cancelled.lock().unwrap().insert(tab.to_string());
        kill_tree(pid);
        true
    }

    /// すべて止める（アプリの終了時）
    pub fn cancel_all(&self) {
        let tabs: Vec<String> = self.pids.lock().unwrap().keys().cloned().collect();
        for t in tabs {
            self.cancel(&t);
        }
    }
}

#[cfg(windows)]
fn kill_tree(pid: u32) {
    let mut c = Command::new("taskkill");
    c.args(["/T", "/F", "/PID", &pid.to_string()]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    no_window(&mut c);
    let _ = c.status();
}
#[cfg(not(windows))]
fn kill_tree(pid: u32) {
    let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_limit_tools_and_writes() {
        let a = args(&["Edit(**/*.md)".into(), "Edit(**/*.comments.json)".into()], None, None, false, None);
        let at = |s: &str| a.iter().position(|x| x == s).unwrap();
        assert_eq!(a[at("--permission-mode") + 1], "dontAsk");
        assert!(!a[at("--tools") + 1].contains("Bash"));
        assert!(a.contains(&"--strict-mcp-config".to_string()));
        assert!(at("--allowedTools") < at("Edit(**/.review/*.ai.json)"));
        assert!(at("--disallowedTools") < at("Edit(**/*.md)"));
        assert!(!a.iter().any(|x| x.contains("Write(")), "Write(...) の許可は効かないので使わない");
        assert!(!args(&[], None, None, false, None).contains(&"--disallowedTools".to_string()));
        assert!(!a.contains(&"--plugin-dir".to_string()), "プラグインの外では付けない");
        assert!(!a.iter().any(|x| x.starts_with("Bash")), "Office の要約のほかは Bash を出さない");
        assert!(!a.contains(&"--model".to_string()), "指定しなければエージェントに決めたモデル");
        assert!(!a.contains(&"--agent".to_string()) && !a[at("--tools") + 1].contains("Skill"));
    }

    #[test]
    fn args_agent() {
        let a = args(&[], Some("summary"), None, false, None);
        assert_eq!(a[a.iter().position(|x| x == "--agent").unwrap() + 1], "docair:summary");
        let b = args(&[], Some("precheck"), None, false, None);
        assert_eq!(b[b.iter().position(|x| x == "--agent").unwrap() + 1], "docair:precheck");
        assert!(!args(&[], Some("bogus"), None, false, None).contains(&"--agent".to_string()), "知らない名前は渡さない");
    }

    #[test]
    fn args_model_and_effort() {
        let a = args(&[], None, Some("sonnet"), false, None);
        let at = |s: &str| a.iter().position(|x| x == s).unwrap();
        assert_eq!(a[at("--model") + 1], "sonnet");
        assert_eq!(a[at("--effort") + 1], "medium");
        assert!(!args(&[], None, Some("bogus"), false, None).contains(&"--model".to_string()), "知らない名前は渡さない");
        let p = args(&[], None, None, false, Some(Path::new(r"C:\p\docair")));
        assert_eq!(p[p.iter().position(|x| x == "--plugin-dir").unwrap() + 1], r"C:\p\docair");
    }

    #[test]
    fn args_office_allows_extract_commands_only() {
        let deny = vec!["Edit(**/*.md)".to_string()];
        let a = args(&deny, None, None, true, None);
        let at = |s: &str| a.iter().position(|x| x == s).unwrap();
        assert!(a[at("--tools") + 1].ends_with(",Bash"));
        assert!(at("--allowedTools") < at("Bash(python *)") && at("Bash(python *)") < at("--disallowedTools"));
        assert!(a.contains(&"Bash(powershell *)".to_string()));
        assert!(!a.contains(&"Bash".to_string()), "Bash 全体は許さない");
        // Office でないときは今までと同じ引数
        let mut plain = args(&deny, None, None, true, None);
        plain.retain(|x| !x.starts_with("Bash("));
        let i = plain.iter().position(|x| x == "--tools").unwrap() + 1;
        plain[i] = plain[i].trim_end_matches(",Bash").to_string();
        assert_eq!(plain, args(&deny, None, None, false, None));
    }

    #[test]
    fn error_text_skips_notices() {
        let e = error_text("Warning: this sign-in ends soon\nAPI Error: 500\n", "out");
        assert_eq!(e, "API Error: 500");
        assert_eq!(error_text("Warning: x\n", " 出力だけ "), "出力だけ");
        assert_eq!(tail(" あいうえお ", 3), "うえお");
    }
}
