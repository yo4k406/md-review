//! `md-review.exe --wait <フォルダかファイル>`：コマンドから開くための入り口（Claude Code のスキルが使う。Node は要らない）。
//!
//! ウィンドウは出さず、次のことをして終了コードで結果を返す（文面はもとのスキルの review.js と同じ）。
//!   0 … 開けた（アプリのタブで開いた。Office などは既定のアプリで開いた）
//!   1 … 開けない（見つからない・レビューできないファイル・ブラウザ版が同じフォルダを開いている）
//!   2 … アプリに渡したが、開けたかを確かめられなかった
//!
//! アプリへの受け渡しは、自分を `--wait` なしで起動し直して行う（起動中のアプリがあれば、その新しいタブになる）。
//! このプロセスの中で Tauri を起動しないのは、多重起動を防ぐ仕組みの中で2つ目のプロセスが終わってしまうため。
//! 開けたかは、アプリがそのフォルダのロックを取ったかで確かめる（最大 5 秒待つ）。

use crate::{files, lock};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const FLAG: &str = "--wait";

pub fn run(args: &[String]) -> i32 {
    attach_console();
    let target = args.iter().skip(1).find(|a| !a.starts_with('-')).cloned().unwrap_or_else(|| ".".into());
    let cwd = std::env::current_dir().unwrap_or_default();
    let p = PathBuf::from(&target);
    let p = if p.is_absolute() { p } else { cwd.join(p) };
    if !p.exists() {
        eprintln!("見つかりません: {}", p.display());
        return 1;
    }
    let abs = match crate::normalize_root(&p) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            return 1;
        }
    };

    // Word・Excel・draw.io などは、レビュー画面には出さず既定のアプリで開いて終わる
    let root = if abs.is_dir() {
        abs.clone()
    } else {
        let name = abs.file_name().unwrap_or_default().to_string_lossy().into_owned();
        match files::kind_of(&name) {
            Some(files::FileKind::External) => {
                return match open_default(&abs) {
                    Ok(()) => {
                        println!("\n  既定のアプリで開きました: {}\n", abs.display());
                        0
                    }
                    Err(e) => {
                        eprintln!("既定のアプリで開けません: {} ({e})", abs.display());
                        1
                    }
                };
            }
            Some(_) => abs.parent().map(Path::to_path_buf).unwrap_or_default(),
            None => {
                eprintln!("レビューできるファイル（MD・テキスト・画像）ではありません: {}", abs.display());
                return 1;
            }
        }
    };
    let root_str = root.to_string_lossy().into_owned();

    // ブラウザ版が同じフォルダを開いていれば断る（指摘ファイルを奪い合って消えるため）
    if let Some(l) = lock::live(&root_str) {
        if l.port != 0 {
            eprintln!("\n  このフォルダはブラウザ版のレビュー画面で開かれています。");
            eprintln!("    URL: http://localhost:{}   PID: {}", l.port, l.pid);
            eprintln!("  二重に開くと指摘ファイルを奪い合って消えるので、そちらを使うか、止めてから開き直してください。");
            eprintln!("  止めるなら:  Stop-Process -Id {} -Force\n", l.pid);
            return 1;
        }
    }

    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("md-review.exe"));
    if let Err(e) = spawn_app(&exe, &abs) {
        eprintln!("アプリを起動できません: {e}");
        return 1;
    }

    // アプリがこのフォルダのロックを取るのを待つ
    for _ in 0..25 {
        std::thread::sleep(Duration::from_millis(200));
        if let Some(l) = lock::live(&root_str) {
            if l.port == 0 {
                println!("\n  デスクトップ版アプリで開きました。");
                println!("  対象:     {}", abs.display());
                println!("  アプリ:   {}（PID {}）\n", exe.display(), l.pid);
                return 0;
            }
        }
    }
    eprintln!("\n  アプリに渡しましたが、開けたかを確認できませんでした。");
    eprintln!("  対象:     {}", abs.display());
    eprintln!("  アプリの画面に赤いメッセージが出ていないか確認してください。\n");
    2
}

/// 既定のアプリで開く。MD_REVIEW_NO_OPEN があれば開かずに記録だけ出す（テスト用）
fn open_default(abs: &Path) -> std::io::Result<()> {
    if std::env::var_os("MD_REVIEW_NO_OPEN").is_some() {
        println!("[既定のアプリで開く] {}", abs.display());
        return Ok(());
    }
    detach_std_handles();
    std::process::Command::new("explorer.exe").arg(abs).spawn().map(|_| ())
}

/// アプリ本体を起動する。起動したアプリが、このコマンドの出力（パイプ）を持ち続けないようにする
/// （持ち続けると、呼んだ側がアプリを閉じるまで待たされる）
fn spawn_app(exe: &Path, target: &Path) -> std::io::Result<()> {
    detach_std_handles();
    std::process::Command::new(exe)
        .arg(target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
}

/// このプロセスの標準入出力を、子プロセスに引き継がれないようにする
#[cfg(windows)]
fn detach_std_handles() {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    unsafe {
        for h in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let h = GetStdHandle(h);
            if !h.is_null() {
                SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}
#[cfg(not(windows))]
fn detach_std_handles() {}

/// この exe は画面のあるアプリとして作っているので、コンソールから直接呼ばれたときは出力先が無い。
/// そのときは呼んだコンソールにつなぐ（パイプで受け取られているときは何もしない）
#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE};
    unsafe {
        if GetStdHandle(STD_OUTPUT_HANDLE).is_null() {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}
#[cfg(not(windows))]
fn attach_console() {}
