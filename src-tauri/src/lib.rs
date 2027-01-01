//! Shadowmoon Snap —— 截图、标注、贴图钉屏、OCR。
//!
//! 0.2.0 主线对齐 SnowShot 的核心截选体验：
//!   隐藏自身窗口 → 覆盖鼠标所在显示器全屏选区 → 窗口识别 / 放大镜 → 标注
//!   → 复制 / 保存 / 贴图钉屏 / 本地 OCR（Windows 内置引擎）。
//!
//! 0.3.0：新增滚动长截图（`scroll` 模块）——隐藏覆盖层抓真实屏幕、重叠行匹配拼接、
//! 自动/手动滚轮与到底自动完成，结果回填工作台。
//!
//! 坐标口径：
//!   后端一律用「虚拟屏物理像素」（Win32 rcMonitor / SetWindowPos / GetCursorPos）。
//!   前端画布自然像素即截图物理像素，两者 1:1 对应；选区位置相对截图左上角。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindow};

mod fileio;
mod scroll;

#[cfg(target_os = "windows")]
use windows::{
    core::{HSTRING, BOOL},
    Win32::{
        Foundation::{HWND, LPARAM, POINT, RECT},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
            Gdi::{GetMonitorInfoW, MonitorFromPoint, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        },
        System::Com::{CoInitializeEx, COINIT_MULTITHREADED},
        UI::WindowsAndMessaging::{
            EnumWindows, GetClassNameW, GetCursorPos, GetWindowLongW,
            GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
            SetWindowPos, GWL_EXSTYLE, HWND_NOTOPMOST, HWND_TOPMOST,             MONITORINFOF_PRIMARY, SWP_NOACTIVATE, SWP_SHOWWINDOW, WS_EX_TOOLWINDOW,
        },
    },
};

/* ================= 类型 ================= */

#[derive(Serialize, Clone)]
struct Captured {
    width: u32,
    height: u32,
    scale: f32,
    png: Vec<u8>,
    /// 显示器在虚拟屏中的物理像素左上角
    x: i32,
    y: i32,
    monitor_name: String,
}

#[derive(Serialize, Clone)]
struct MonitorItem {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    scale: f32,
    name: String,
    primary: bool,
}

#[derive(Serialize, Clone)]
struct HoverWin {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    title: String,
}

#[derive(Serialize)]
struct OcrOut {
    text: String,
    lines: Vec<String>,
}

#[derive(Clone, Copy)]
struct SavedWin {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    maximized: bool,
}

#[derive(Default)]
struct OverlayState(Mutex<Option<SavedWin>>);

#[derive(Default)]
struct PinStore(Mutex<HashMap<String, Vec<u8>>>);

/* ================= 纯函数工具 ================= */

fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    STANDARD.decode(s.as_bytes()).map_err(|e| format!("base64 解码失败：{e}"))
}

fn encode_png(img: &image::RgbaImage) -> Result<Vec<u8>, String> {
    let mut png: Vec<u8> = Vec::new();
    image::DynamicImage::ImageRgba8(img.clone())
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map(|_| png)
        .map_err(|e| format!("编码 PNG 失败：{e}"))
}

fn point_in_rect(px: i32, py: i32, left: i32, top: i32, right: i32, bottom: i32) -> bool {
    px >= left && px < right && py >= top && py < bottom
}

fn clean_title(raw: String) -> String {
    let t: String = raw.chars().filter(|c| !c.is_control()).collect();
    t.trim().chars().take(80).collect()
}

fn rel_rect(left: i32, top: i32, right: i32, bottom: i32, mon_x: i32, mon_y: i32) -> Option<(i32, i32, i32, i32)> {
    let w = right - left;
    let h = bottom - top;
    if w < 20 || h < 20 {
        return None;
    }
    Some((left - mon_x, top - mon_y, w, h))
}

/* ================= 截屏与全屏覆盖 ================= */

fn rect_to_bounds(r: &RECT) -> (i32, i32, i32, i32) {
    (r.left, r.top, r.right - r.left, r.bottom - r.top)
}

#[cfg(target_os = "windows")]
unsafe fn monitor_bounds_at(pt_x: i32, pt_y: i32) -> (HMONITOR, i32, i32, i32, i32, bool) {
    let hmon = MonitorFromPoint(POINT { x: pt_x, y: pt_y }, MONITOR_DEFAULTTONEAREST);
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let _ = GetMonitorInfoW(hmon, &mut info);
    let (x, y, w, h) = rect_to_bounds(&info.rcMonitor);
    (hmon, x, y, w, h, (info.dwFlags & MONITORINFOF_PRIMARY) != 0)
}

#[tauri::command]
#[allow(unreachable_code, unused_variables)]
fn monitors_list() -> Vec<MonitorItem> {
    #[cfg(target_os = "windows")]
    unsafe {
        use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC};
        unsafe extern "system" fn cb(
            h: HMONITOR,
            _dc: HDC,
            _r: *mut RECT,
            lp: LPARAM,
        ) -> BOOL {
            (*(lp.0 as *mut Vec<isize>)).push(h.0 as isize);
            BOOL(1)
        }

        let mut handles: Vec<isize> = Vec::new();
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(cb),
            LPARAM(&mut handles as *mut Vec<isize> as isize),
        );

        let mut out = Vec::new();
        for hval in handles {
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let _ = GetMonitorInfoW(HMONITOR(hval as *mut core::ffi::c_void), &mut info);
            let (x, y, w, h) = rect_to_bounds(&info.rcMonitor);
            let scale = xcap::Monitor::from_point(x + 2, y + 2)
                .ok()
                .and_then(|m| m.scale_factor().ok())
                .unwrap_or(1.0);
            let name = xcap::Monitor::from_point(x + 2, y + 2)
                .ok()
                .and_then(|m| m.name().ok())
                .unwrap_or_else(|| format!("显示器 {}", x));
            out.push(MonitorItem {
                x,
                y,
                w,
                h,
                scale,
                name,
                primary: (info.dwFlags & MONITORINFOF_PRIMARY) != 0,
            });
        }
        if out.is_empty() {
            out.push(MonitorItem { x: 0, y: 0, w: 1920, h: 1080, scale: 1.0, name: "主显示器".into(), primary: true });
        }
        return out;
    }
    vec![]
}

#[tauri::command]
fn shot_capture() -> Result<Captured, String> {
    let monitors = xcap::Monitor::all().map_err(|e| format!("枚举显示器失败：{e}"))?;
    let monitor = monitors
        .iter()
        .find(|m| m.is_primary().unwrap_or(false))
        .unwrap_or(monitors.first().ok_or("没有找到显示器")?);
    let scale = monitor.scale_factor().unwrap_or(1.0);
    let img = monitor.capture_image().map_err(|e| format!("截屏失败：{e}"))?;
    let (w, h) = (img.width(), img.height());
    let png = encode_png(&img)?;
    Ok(Captured {
        width: w,
        height: h,
        scale,
        png,
        x: 0,
        y: 0,
        monitor_name: monitor.name().unwrap_or_else(|_| "主显示器".into()),
    })
}

/// 进入全屏截图：保存原窗口位置尺寸 → 隐藏主窗口 → 等桌面重绘 → 抓鼠标所在屏
/// → 把主窗口无闪烁铺到该显示器并置顶显示。
#[tauri::command]
#[allow(unreachable_code, unused_variables)]
fn shot_overlay_begin(
    window: WebviewWindow,
    state: State<'_, OverlayState>,
    x: Option<i32>,
    y: Option<i32>,
) -> Result<Captured, String> {
    #[cfg(target_os = "windows")]
    {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        if guard.is_none() {
            let maxed = window.is_maximized().unwrap_or(false);
            let pos = window.outer_position().map_err(|e| e.to_string())?;
            let sz = window.outer_size().map_err(|e| e.to_string())?;
            *guard = Some(SavedWin { x: pos.x, y: pos.y, w: sz.width as i32, h: sz.height as i32, maximized: maxed });
        }
        drop(guard);

        window.hide().map_err(|e| format!("隐藏窗口失败：{e}"))?;
        // 给 DWM 留时间把自身窗口从屏幕合成里抹掉，否则截出来正中有一个 Snap
        std::thread::sleep(Duration::from_millis(180));

        let (px, py) = match (x, y) {
            (Some(a), Some(b)) => (a, b),
            _ => {
                let mut pt = POINT { x: 0, y: 0 };
                unsafe { let _ = GetCursorPos(&mut pt); }
                (pt.x, pt.y)
            }
        };

        let (_, mx, my, mw, mh, _) = unsafe { monitor_bounds_at(px, py) };
        let monitor = xcap::Monitor::from_point(mx + mw / 2, my + mh / 2)
            .map_err(|e| format!("定位显示器失败：{e}"))?;
        let scale = monitor.scale_factor().unwrap_or(1.0);
        let img = monitor.capture_image().map_err(|e| format!("截屏失败：{e}"))?;
        let (w, h) = (img.width(), img.height());
        let png = encode_png(&img)?;
        let monitor_name = monitor.name().unwrap_or_else(|_| "显示器".into());

        if let Ok(hwnd) = window.hwnd() {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            }
            unsafe {
                let _ = SetWindowPos(
                    hwnd,
                    Some(HWND_TOPMOST),
                    mx,
                    my,
                    mw,
                    mh,
                    SWP_SHOWWINDOW | SWP_NOACTIVATE,
                );
            }
        }
        let _ = window.show();

        return Ok(Captured { width: w, height: h, scale, png, x: mx, y: my, monitor_name });
    }
    #[allow(unreachable_code)]
    Err("仅支持 Windows".into())
}

#[tauri::command]
#[allow(unreachable_code, unused_variables)]
fn shot_overlay_end(window: WebviewWindow, state: State<'_, OverlayState>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let saved = state.0.lock().map_err(|e| e.to_string())?.take();
        let _ = window.set_always_on_top(false);
        if let Some(s) = saved {
            if let Ok(hwnd) = window.hwnd() {
                unsafe {
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_NOTOPMOST),
                        s.x,
                        s.y,
                        s.w,
                        s.h,
                        SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    );
                }
            }
            if s.maximized {
                let _ = window.maximize();
            }
        }
        // 截完退回任务栏，把前台焦点还给用户原来的软件；点任务栏图标可回来看刚截的图
        let _ = window.minimize();
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
}

/* ================= 窗口识别 ================= */

/// 按 Z 序枚举顶层可见窗口，找到第一个包含目标屏幕物理坐标点的窗口。
/// 不用 WindowFromPoint：全屏置顶选区窗口会挡住一切，必须先排除自己所在进程。
#[tauri::command]
#[allow(unreachable_code, unused_variables)]
fn window_at_point(sx: i32, sy: i32, mon_x: i32, mon_y: i32) -> Option<HoverWin> {
    #[cfg(target_os = "windows")]
    unsafe {
        struct Ctx {
            sx: i32,
            sy: i32,
            mon_x: i32,
            mon_y: i32,
            pid: u32,
            found: Option<HoverWin>,
        }

        unsafe fn top_rect(h: HWND) -> Option<RECT> {
            let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            let dwm_ok = DwmGetWindowAttribute(
                h,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                &mut r as *mut RECT as *mut core::ffi::c_void,
                std::mem::size_of::<RECT>() as u32,
            );
            if dwm_ok.is_err() {
                if GetWindowRect(h, &mut r).is_err() {
                    return None;
                }
            }
            if r.right - r.left < 20 || r.bottom - r.top < 20 {
                return None;
            }
            Some(r)
        }

        unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> BOOL {
            let ctx = &mut *(lp.0 as *mut Ctx);
            if ctx.found.is_some() {
                return BOOL(0); // 已找到，停止枚举
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(h, Some(&mut pid));
            if pid == 0 || pid == ctx.pid || !IsWindowVisible(h).as_bool() || IsIconic(h).as_bool() {
                return BOOL(1);
            }
            let style = GetWindowLongW(h, GWL_EXSTYLE);
            if (style & (WS_EX_TOOLWINDOW).0 as i32) != 0 {
                return BOOL(1);
            }
            // 跳过 UWP 的隐形宿主窗口（Cloaked）
            let mut cloaked: u32 = 0;
            if DwmGetWindowAttribute(
                h,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut core::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            ).is_ok() && cloaked != 0 {
                return BOOL(1);
            }
            let mut cls = [0u16; 64];
            let n = GetClassNameW(h, &mut cls);
            if n > 0 {
                let name = String::from_utf16_lossy(&cls[..n as usize]);
                if matches!(name.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
                    return BOOL(1);
                }
            }
            if let Some(r) = top_rect(h) {
                if point_in_rect(ctx.sx, ctx.sy, r.left, r.top, r.right, r.bottom) {
                    if let Some((x, y, w, hgt)) = rel_rect(r.left, r.top, r.right, r.bottom, ctx.mon_x, ctx.mon_y) {
                        let mut buf = [0u16; 256];
                        let len = GetWindowTextW(h, &mut buf);
                        let title = clean_title(String::from_utf16_lossy(&buf[..len.max(0) as usize]));
                        ctx.found = Some(HoverWin { x, y, w, h: hgt, title });
                        return BOOL(0);
                    }
                }
            }
            BOOL(1)
        }

        let mut ctx = Ctx {
            sx, sy, mon_x, mon_y,
            pid: std::process::id(),
            found: None,
        };
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx as isize));
        return ctx.found;
    }
    #[allow(unreachable_code)]
    None
}

/* ================= OCR（Windows 系统内置引擎，离线可用） ================= */

#[tauri::command]
#[allow(unreachable_code, unused_variables)]
fn ocr_recognize(png_b64: String) -> Result<OcrOut, String> {
    let png = b64_decode(&png_b64)?;
    #[cfg(target_os = "windows")]
    {
        let handle = std::thread::spawn(move || -> windows::core::Result<OcrOut> {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            use windows::Graphics::Imaging::BitmapDecoder;
            use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

            let stream = InMemoryRandomAccessStream::new()?;
            {
                let writer = DataWriter::CreateDataWriter(&stream)?;
                writer.WriteBytes(&png)?;
                let _ = writer.StoreAsync()?.join()?;
                writer.Close()?;
            }
            stream.Seek(0)?;

            let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
            let bmp = decoder.GetSoftwareBitmapAsync()?.join()?;

            use windows::Media::Ocr::{OcrEngine, OcrResult};
            let engine: OcrEngine = match OcrEngine::TryCreateFromUserProfileLanguages() {
                Ok(e) => e,
                Err(_) => {
                    let lang = windows::Globalization::Language::CreateLanguage(&HSTRING::from("zh-Hans-CN"))?;
                    OcrEngine::TryCreateFromLanguage(&lang)?
                }
            };
            let res: OcrResult = engine.RecognizeAsync(&bmp)?.join()?;
            let view = res.Lines()?;
            let mut lines = Vec::new();
            for line in view.into_iter() {
                    let s = line.Text()?.to_string();
                    if !s.trim().is_empty() {
                        lines.push(s);
                    }
            }
            let text = lines.join("\n");
            Ok(OcrOut { text, lines })
        });
        return handle
            .join()
            .map_err(|_| "OCR 线程异常退出".to_string())?
            .map_err(|e| format!("OCR 失败：{e}"));
    }
    #[allow(unreachable_code)]
    Err("仅支持 Windows".into())
}

/* ================= 保存与贴图 ================= */

#[tauri::command]
fn shot_save(png: Vec<u8>, path: String) -> Result<(), String> {
    std::fs::write(&path, &png).map_err(|e| format!("写入失败：{e}"))
}

#[tauri::command]
fn shot_save_b64(png_b64: String, path: String) -> Result<(), String> {
    let bytes = b64_decode(&png_b64)?;
    std::fs::write(&path, &bytes).map_err(|e| format!("写入失败：{e}"))
}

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

#[tauri::command]
fn shot_capture_b64() -> Result<String, String> {
    let cap = shot_capture()?;
    Ok(STANDARD.encode(&cap.png))
}

#[tauri::command]
async fn pin_open(
    app: tauri::AppHandle,
    store: State<'_, PinStore>,
    png_b64: String,
    width: u32,
    height: u32,
    scale: f32,
    x: f64,
    y: f64,
) -> Result<String, String> {
    let bytes = b64_decode(&png_b64)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let label = format!("pin-{stamp}-{}", (bytes.len() % 997));
    store.0.lock().map_err(|e| e.to_string())?.insert(label.clone(), bytes);

    let s = if scale > 0.1 { scale as f64 } else { 1.0 };
    let w = (width as f64 / s).clamp(60.0, 4000.0);
    let h = (height as f64 / s).clamp(40.0, 4000.0);
    let url = WebviewUrl::App(format!("index.html?pin=1&label={label}").into());

    tauri::WebviewWindowBuilder::new(&app, &label, url)
        .title("Snap 贴图")
        .decorations(false)
        .transparent(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .inner_size(w, h)
        .position(x, y)
        .build()
        .map_err(|e| {
            if let Ok(mut m) = store.0.lock() {
                m.remove(&label);
            }
            format!("创建贴图窗口失败：{e}")
        })?;
    Ok(label)
}

#[tauri::command]
fn pin_take_png(store: State<'_, PinStore>, label: String) -> Result<String, String> {
    let bytes = store
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&label)
        .ok_or("贴图数据已取走或不存在")?;
    Ok(STANDARD.encode(&bytes))
}

#[tauri::command]
fn pin_zoom(window: WebviewWindow, factor: f64) -> Result<(), String> {
    let cur = window.inner_size().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let outer = window.outer_size().map_err(|e| e.to_string())?;
    let nw = (cur.width as f64 * factor).round().clamp(60.0, 3840.0);
    let nh = (cur.height as f64 * factor).round().clamp(40.0, 3840.0);
    let nx = pos.x + ((outer.width as i32 - nw as i32) / 2);
    let ny = pos.y + ((outer.height as i32 - nh as i32) / 2);
    window
        .set_size(tauri::PhysicalSize::new(nw as u32, nh as u32))
        .map_err(|e| e.to_string())?;
    window
        .set_position(tauri::PhysicalPosition::new(nx, ny))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn pin_set_topmost(window: WebviewWindow, on: bool) -> Result<(), String> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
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
fn win_minimize(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: WebviewWindow) -> Result<bool, String> {
    let maxed = window.is_maximized().map_err(|e| e.to_string())?;
    if maxed {
        window.unmaximize().map_err(|e| e.to_string())?;
    } else {
        window.maximize().map_err(|e| e.to_string())?;
    }
    Ok(!maxed)
}

#[tauri::command]
fn win_close(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_start_drag(window: WebviewWindow) -> Result<(), String> {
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
        .manage(OverlayState::default())
        .manage(PinStore::default())
        .manage(scroll::ScrollState::default())
        .setup(|app| {
            use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
            let handle = app.handle().clone();
            // Ctrl+Alt+A 唤起截图；若被别的软件占用则静默降级（软件内按钮照常可用）
            let _ = app.global_shortcut().on_shortcut("ctrl+alt+a", move |_a, _s, event| {
                if event.state == ShortcutState::Pressed {
                    let _ = handle.emit("snap://hotkey", ());
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            monitors_list,
            shot_capture,
            shot_capture_b64,
            shot_overlay_begin,
            shot_overlay_end,
            window_at_point,
            ocr_recognize,
            shot_save,
            shot_save_b64,
            shot_dir,
            pin_open,
            pin_take_png,
            pin_zoom,
            pin_set_topmost,
            prefs_get,
            prefs_set,
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_start_drag,
            scroll::scroll_begin,
            scroll::scroll_status,
            scroll::scroll_set_auto,
            scroll::scroll_set_speed,
            scroll::scroll_finish,
            scroll::scroll_cancel,
            scroll::scroll_take_result,
            fileio::read_image_files,
            fileio::save_images_to_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Snap");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_bytes_nonempty_after_encode() {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([255, 0, 0, 255]));
        let buf = encode_png(&img).unwrap();
        assert!(!buf.is_empty());
        assert_eq!(&buf[..4], &[0x89, b'P', b'N', b'G']);
        assert_eq!(b64_decode(&STANDARD.encode(&buf)).unwrap(), buf);
    }

    #[test]
    fn hit_test_excludes_right_and_bottom_edge() {
        assert!(point_in_rect(10, 10, 0, 0, 20, 20));
        assert!(!point_in_rect(20, 10, 0, 0, 20, 20));
        assert!(!point_in_rect(-1, 5, 0, 0, 20, 20));
    }

    #[test]
    fn rel_rect_converts_screen_to_image_coords() {
        assert_eq!(rel_rect(150, 220, 450, 520, 100, 200), Some((50, 20, 300, 300)));
        assert_eq!(rel_rect(0, 0, 10, 10, 0, 0), None);
    }

    #[test]
    fn clean_title_strips_newlines_and_trims() {
        assert_eq!(clean_title("  记事本\r\n - 未命名  ".into()), "记事本 - 未命名");
    }
}
