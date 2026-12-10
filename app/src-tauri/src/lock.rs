//! 二重起動の防止。スキル（scripts/review.js）と同じ場所・同じ名前・同じ形式のロックファイルを使う。
//! そうすることで、アプリとスキルのサーバが同じフォルダを同時に開くのをお互いに弾ける。
//!
//! スキル側の作り方:
//!   %TEMP%\md-review-<sha1(root を小文字化) の先頭10桁>.lock
//!   中身: {"pid":..,"port":..,"root":"..","started":"ISO8601"}

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize)]
pub struct LockInfo {
    pub pid: u32,
    pub port: u32,
    pub root: String,
    pub started: String,
}

pub fn lock_path(root: &str) -> PathBuf {
    let hash = sha1_smol::Sha1::from(root.to_lowercase()).digest().to_string();
    std::env::temp_dir().join(format!("md-review-{}.lock", &hash[..10]))
}

/// ロックを取る。他のプロセス（スキルのサーバ、または別に起動したアプリ）が持っていれば Err。
/// 自分（このプロセス）が既に持っているロックはそのまま使う。
pub fn claim(root: &str) -> Result<PathBuf, String> {
    let path = lock_path(root);
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(l) = serde_json::from_str::<LockInfo>(&text) {
            if l.pid == std::process::id() {
                return Ok(path);
            }
            if is_alive(l.pid) {
                let who = if l.port == 0 {
                    "別に起動した md-review アプリ".to_string()
                } else {
                    format!("Claude Code 側のレビュー画面（http://localhost:{}）", l.port)
                };
                return Err(format!(
                    "このフォルダは {} で開かれています（PID {}）。\n\
                     同じフォルダを2か所で開くと、指摘ファイルを上書きし合って消えるため開けません。\n\
                     そちらを閉じてから開き直してください。",
                    who, l.pid
                ));
            }
        }
        let _ = std::fs::remove_file(&path); // 前回の落ち残り（または読めない中身）
    }
    let info = LockInfo {
        pid: std::process::id(),
        port: 0, // アプリは HTTP サーバを持たない
        root: root.to_string(),
        started: chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
    };
    std::fs::write(&path, serde_json::to_string(&info).unwrap()).map_err(|e| format!("ロックを作れません: {e}"))?;
    Ok(path)
}

/// そのフォルダのロックを、持ち主が生きていれば返す
pub fn live(root: &str) -> Option<LockInfo> {
    let text = std::fs::read_to_string(lock_path(root)).ok()?;
    let l = serde_json::from_str::<LockInfo>(&text).ok()?;
    is_alive(l.pid).then_some(l)
}

/// 自分が持っているロックなら消す
pub fn release(path: &PathBuf) {
    if let Ok(text) = std::fs::read_to_string(path) {
        if let Ok(l) = serde_json::from_str::<LockInfo>(&text) {
            if l.pid == std::process::id() {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

#[cfg(windows)]
fn is_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            // 権限がなくて開けないだけなら生きている（スキル側の EPERM と同じ扱い）
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

#[cfg(not(windows))]
fn is_alive(_pid: u32) -> bool {
    true
}
