//! Office などのファイルのアイコン（Windows がその拡張子に使っているもの＝既定のアプリのアイコン）を PNG にして返す。
//! 拡張子ごとに1回だけ取り出して覚えておく。取れなければ None（画面は共通のアイコンを出す）。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

static CACHE: OnceLock<Mutex<HashMap<String, Option<Vec<u8>>>>> = OnceLock::new();

/// 拡張子（小文字、ドットなし）のアイコンの PNG
pub fn png_for_ext(ext: &str) -> Option<Vec<u8>> {
    if ext.is_empty() || !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().unwrap().get(ext) {
        return hit.clone();
    }
    let got = extract(ext);
    cache.lock().unwrap().insert(ext.to_string(), got.clone());
    got
}

#[cfg(not(windows))]
fn extract(_ext: &str) -> Option<Vec<u8>> {
    None
}

#[cfg(windows)]
fn extract(ext: &str) -> Option<Vec<u8>> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL;
    use windows_sys::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::UI::Shell::{SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_USEFILEATTRIBUTES};
    use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, ICONINFO};

    unsafe {
        // シェルの関数は COM の初期化を求める（初期化済みなら何もしない）
        let _ = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as _);

        // 実在しないファイル名でも、拡張子だけで関連付けのアイコンが取れる
        let name: Vec<u16> = format!("file.{ext}").encode_utf16().chain(Some(0)).collect();
        let mut info: SHFILEINFOW = zeroed();
        let ok = SHGetFileInfoW(
            name.as_ptr(),
            FILE_ATTRIBUTE_NORMAL,
            &mut info,
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON | SHGFI_USEFILEATTRIBUTES,
        );
        if ok == 0 || info.hIcon.is_null() {
            return None;
        }
        let hicon = info.hIcon;

        let mut ii: ICONINFO = zeroed();
        if GetIconInfo(hicon, &mut ii) == 0 {
            DestroyIcon(hicon);
            return None;
        }

        let mut bm: BITMAP = zeroed();
        let read = |hbm, w: i32, h: i32| -> Option<Vec<u8>> {
            let mut bi: BITMAPINFO = zeroed();
            bi.bmiHeader = BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // 上から下へ
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..zeroed()
            };
            let mut buf = vec![0u8; (w * h * 4) as usize];
            let dc = GetDC(std::ptr::null_mut());
            let lines = GetDIBits(dc, hbm, 0, h as u32, buf.as_mut_ptr().cast(), &mut bi, DIB_RGB_COLORS);
            ReleaseDC(std::ptr::null_mut(), dc);
            (lines == h).then_some(buf)
        };

        let mut out = None;
        if !ii.hbmColor.is_null() && GetObjectW(ii.hbmColor, size_of::<BITMAP>() as i32, (&mut bm as *mut BITMAP).cast()) != 0 {
            let (w, h) = (bm.bmWidth, bm.bmHeight);
            if let Some(mut px) = read(ii.hbmColor, w, h) {
                // 古い形式のアイコンは透明度を持たない（すべて 0）。そのときはマスク（黒＝不透明）から作る
                if px.chunks(4).all(|p| p[3] == 0) {
                    if let Some(mask) = read(ii.hbmMask, w, h) {
                        for (p, m) in px.chunks_mut(4).zip(mask.chunks(4)) {
                            p[3] = if m[0] == 0 { 255 } else { 0 };
                        }
                    }
                }
                // BGRA → RGBA
                for p in px.chunks_mut(4) {
                    p.swap(0, 2);
                }
                out = encode_png(&px, w as u32, h as u32);
            }
        }
        if !ii.hbmColor.is_null() {
            DeleteObject(ii.hbmColor);
        }
        if !ii.hbmMask.is_null() {
            DeleteObject(ii.hbmMask);
        }
        DestroyIcon(hicon);
        out
    }
}

#[cfg(windows)]
fn encode_png(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().ok()?;
        wr.write_image_data(rgba).ok()?;
    }
    Some(out)
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn txt_icon_is_png() {
        // .txt はどの Windows にも関連付けがある
        let png = super::png_for_ext("txt").expect("アイコンが取れません");
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert!(super::png_for_ext("../x").is_none());
    }
}
