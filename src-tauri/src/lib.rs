//! Shadowmoon Snap —— 截图、标注、钉在屏上。
//!
//! 这一版只做「截下来、标清楚、发出去」这一条主线：
//!   区域截图 → 标注 → 复制 / 保存
//! 贴图、OCR、滚动长截图留在后续版本。
//!
//! 截屏用 xcap（跨平台，支持多显示器与缩放比例），编码用 image。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::path::PathBuf;
use tauri::{Manager, Window};

/* ================= 截图 ================= */

#[derive(Serialize)]
struct Captured {
    width: u32,
    height: u32,
    /// 该显示器的缩放比例（150% 等），前端据此换算逻辑坐标
    scale: f32,
    /// PNG 字节。用 Vec<u8> 而不是 base64 字符串：
    /// 一张 2K 截图 base64 后会膨胀 33%，走 IPC 明显变慢
    png: Vec<u8>,
}

/// 截取主显示器整屏。
///
/// 之所以整屏截、前端再框选：这样框选过程零延迟——
/// 图已经在内存里，拖框只是画在它上面，不需要每动一下都问系统要一张。
#[tauri::command]
fn shot_capture() -> Result<Captured, String> {
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败：{e}"))?;
    if monitors.is_empty() {
        return Err("没有找到显示器".into());
    }

    let monitor = monitors
        .iter()
        .find(|m| m.is_primary().unwrap_or(false))
        .unwrap_or(&monitors[0]);

    let scale = monitor.scale_factor().unwrap_or(1.0);
    let img = monitor
        .capture_image()
        .map_err(|e| format!("截屏失败：{e}"))?;

    let (w, h) = (img.width(), img.height());
    let dyn_img = image::DynamicImage::ImageRgba8(img);
    let mut png: Vec<u8> = Vec::new();
    dyn_img
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|e| format!("编码 PNG 失败：{e}"))?;

    Ok(Captured {
        width: w,
        height: h,
        scale,
        png,
    })
}

/// 把 PNG 字节写到磁盘。路径由前端用保存对话框选好。
#[tauri::command]
fn shot_save(png: Vec<u8>, path: String) -> Result<(), String> {
    std::fs::write(&path, &png).map_err(|e| format!("写入失败：{e}"))
}

/// 默认保存目录：图片库下的 Shadowmoon Snap。
#[tauri::command]
fn shot_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .picture_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("取不到图片目录：{e}"))?;
    let dir: PathBuf = base.join("Shadowmoon Snap");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// base64 版截图（给浏览器预览等不支持二进制 IPC 的场合兜底）。
#[tauri::command]
fn shot_capture_b64() -> Result<String, String> {
    let cap = shot_capture()?;
    Ok(STANDARD.encode(&cap.png))
}

/* ================= 偏好 ================= */

fn prefs_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取不到数据目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
    Ok(dir.join("prefs.json"))
}

#[tauri::command]
fn prefs_get(app: tauri::AppHandle) -> Result<String, String> {
    let p = prefs_path(&app)?;
    if !p.exists() {
        return Ok("{}".into());
    }
    std::fs::read_to_string(&p).map_err(|e| format!("读取失败：{e}"))
}

#[tauri::command]
fn prefs_set(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let p = prefs_path(&app)?;
    std::fs::write(&p, json).map_err(|e| format!("写入失败：{e}"))
}

/* ================= 窗口 ================= */

#[tauri::command]
fn win_minimize(window: Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: Window) -> Result<bool, String> {
    let maxed = window.is_maximized().map_err(|e| e.to_string())?;
    if maxed {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    Ok(!maxed)
}

#[tauri::command]
fn win_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

/// 主动开始拖动。
///
/// Tauri v2 的 `data-tauri-drag-region` 只认「点中的那个元素本身」，
/// 顶栏 brand 里盖着子元素时属性等于摆设，直接调 startDragging 才可靠。
#[tauri::command]
fn win_start_drag(window: Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

/* ================= 入口 ================= */

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            shot_capture,
            shot_capture_b64,
            shot_save,
            shot_dir,
            prefs_get,
            prefs_set,
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_start_drag,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Snap");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    #[test]
    fn png_bytes_nonempty_after_encode() {
        // 一张 4x4 的红图，编码后必须是非空 PNG 且带 PNG 魔数
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 255]));
        let mut buf: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut buf), image::ImageFormat::Png)
            .unwrap();
        assert!(!buf.is_empty());
        assert_eq!(&buf[..4], &[0x89, b'P', b'N', b'G']);
    }
}
