//! 滚动长截图：隐藏自身全屏覆盖层后，锁定屏幕物理像素区域循环抓屏，
//! 用垂直重叠匹配把相邻帧的新增底部行拼接到长图画布上。
//!
//! 支持自动滚轮（三档速度）与用户手动滚轮混合滚动；
//! 自动模式下连续多帧无变化视为到底部并自动完成；任意时刻可按 Esc 或点「取消」退出。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{imageops::FilterType, RgbaImage};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindow};

#[cfg(target_os = "windows")]
use windows::Win32::{
    Foundation::POINT,
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, SendInput, INPUT, INPUT_MOUSE, MOUSEEVENTF_WHEEL, VK_ESCAPE,
        },
        WindowsAndMessaging::{
            GetCursorPos, SetCursorPos, SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST,
            SWP_NOACTIVATE, SWP_SHOWWINDOW,
        },
    },
};

use crate::{encode_png, monitor_bounds_at, OverlayState};

const MAX_TOTAL_H: u32 = 24_000;
const CTRL_W: f64 = 420.0;
const CTRL_H: f64 = 156.0;

#[derive(Default)]
pub struct ScrollState(Mutex<Option<Arc<ScrollShared>>>);

pub struct ScrollShared {
    stop: AtomicBool,
    cancel: AtomicBool,
    auto_scroll: AtomicBool,
    auto_gen: AtomicU32,
    wheel_delta: AtomicI32,
    finished: AtomicBool,
    cancelled: AtomicBool,
    total_h: AtomicU32,
    frames: AtomicU32,
    last_dy: AtomicI32,
    status: Mutex<String>,
    preview_b64: Mutex<String>,
    result_png: Mutex<Option<Vec<u8>>>,
}

#[derive(Serialize)]
pub struct ScrollStatusOut {
    pub running: bool,
    pub finished: bool,
    pub cancelled: bool,
    pub auto_scroll: bool,
    pub total_h: u32,
    pub frames: u32,
    pub last_dy: i32,
    pub status: String,
    pub preview_b64: String,
}

/* ================= 纯函数：重叠匹配与拼接 ================= */

fn sample_mad(prev: &RgbaImage, next: &RgbaImage, dy: u32, xs: &[u32], rows: usize) -> f32 {
    let w = prev.width().min(next.width());
    let h = prev.height().min(next.height());
    if dy >= h {
        return f32::MAX;
    }
    let overlap = h - dy;
    let n = rows.min(overlap as usize).max(1);
    let mut sum = 0u64;
    let mut cnt = 0u64;
    for r in 0..n {
        let y = if n <= 1 { 0 } else { (r as u32 * (overlap - 1)) / (n as u32 - 1) };
        let py = y + dy;
        for &x in xs {
            if x >= w {
                continue;
            }
            let p = prev.get_pixel(x, py).0;
            let q = next.get_pixel(x, y).0;
            sum += (p[0].abs_diff(q[0]) as u64) + (p[1].abs_diff(q[1]) as u64) + (p[2].abs_diff(q[2]) as u64);
            cnt += 3;
        }
    }
    if cnt == 0 { f32::MAX } else { sum as f32 / cnt as f32 }
}

/// 寻找新帧相对上一帧向上滚动的像素位移 dy（prev[y + dy] ≈ next[y]）。
/// 返回 (best_dy, best_mad, mad_at_dy0)。
pub fn find_vertical_shift(prev: &RgbaImage, next: &RgbaImage) -> (i32, f32, f32) {
    let w = prev.width().min(next.width());
    let h = prev.height().min(next.height());
    if w < 20 || h < 40 {
        return (0, f32::MAX, f32::MAX);
    }
    // 排除右侧滚动条区域，减少滚动条滑块变化对匹配的干扰
    let gutter = ((w as f32 * 0.05) as u32).clamp(4, 48).min(w / 4);
    let usable_w = w.saturating_sub(gutter).max(16);
    let xs: Vec<u32> = (0..64).map(|i| 2 + (i as u32 * (usable_w - 5)) / 63).collect();

    let mad0 = sample_mad(prev, next, 0, &xs, 48);
    if mad0 < 1.2 {
        return (0, mad0, mad0);
    }
    // 允许单步最大约 80% 视口高度的位移（至少保留 20% 重叠，最少 40px）
    let min_overlap = ((h as f32 * 0.2) as u32).clamp(40, 160).min(h.saturating_sub(5));
    let max_dy = h.saturating_sub(min_overlap);
    let mut best_dy = 0u32;
    let mut best_m = f32::MAX;
    let mut best_score = f32::MAX;
    if max_dy >= 4 {
        for dy in 4..=max_dy {
            let m = sample_mad(prev, next, dy, &xs, 48);
            // 极轻微的平局偏向小位移，避免纯色区域误跳大位移
            let score = m + (dy as f32) * 0.001;
            if score < best_score {
                best_score = score;
                best_m = m;
                best_dy = dy;
            }
        }
    }
    (best_dy as i32, best_m, mad0)
}

pub struct Stitcher {
    pub buf: RgbaImage,
    pub len: u32,
    pub max_h: u32,
}

impl Stitcher {
    pub fn new(first: &RgbaImage, max_h: u32) -> Self {
        let init_h = first.height().min(max_h);
        let mut buf = RgbaImage::new(first.width(), init_h);
        image::imageops::replace(&mut buf, first, 0, 0);
        Self { buf, len: init_h, max_h }
    }

    /// 把新帧底部新露出的 dy 行（[height - dy, height)）追加到长图末尾，返回实际追加行数。
    pub fn append(&mut self, next: &RgbaImage, dy: u32) -> u32 {
        if dy == 0 || self.len >= self.max_h {
            return 0;
        }
        let can_add = (self.max_h - self.len).min(dy);
        let start_row = next.height() - dy;
        if self.len + can_add > self.buf.height() {
            let new_h = (self.buf.height() * 2).max(self.len + can_add).min(self.max_h);
            let mut nb = RgbaImage::new(self.buf.width(), new_h);
            image::imageops::replace(&mut nb, &self.buf, 0, 0);
            self.buf = nb;
        }
        let row_bytes = (self.buf.width() as usize) * 4;
        let src = next.as_raw();
        let dst = self.buf.as_mut();
        for r in 0..can_add {
            let s0 = ((start_row + r) as usize) * row_bytes;
            let d0 = ((self.len + r) as usize) * row_bytes;
            dst[d0..d0 + row_bytes].copy_from_slice(&src[s0..s0 + row_bytes]);
        }
        self.len += can_add;
        can_add
    }

    pub fn to_image(&self) -> RgbaImage {
        image::imageops::crop_imm(&self.buf, 0, 0, self.buf.width(), self.len).to_image()
    }
}

fn build_preview(st: &Stitcher) -> String {
    let full = st.to_image();
    let w = full.width() as f32;
    let h = full.height() as f32;
    let k = (96.0 / w).min(120.0 / h).min(1.0);
    let pw = (w * k).round().max(1.0) as u32;
    let ph = (h * k).round().max(1.0) as u32;
    let small = image::imageops::resize(&full, pw, ph, FilterType::Triangle);
    match encode_png(&small) {
        Ok(png) => STANDARD.encode(png),
        Err(_) => String::new(),
    }
}

/* ================= 命令 ================= */

#[tauri::command]
pub fn scroll_begin(
    app: tauri::AppHandle,
    main_window: WebviewWindow,
    state: State<'_, ScrollState>,
    sx: i32,
    sy: i32,
    w: u32,
    h: u32,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        if w < 40 || h < 40 {
            return Err("选区太小，长截图选区宽高需至少 40 像素".into());
        }
        {
            let guard = state.0.lock().map_err(|e| e.to_string())?;
            if let Some(old) = guard.as_ref() {
                if !old.finished.load(Ordering::Relaxed) {
                    return Err("已有滚动长截图任务在进行中".into());
                }
            }
        }

        let (_, mx, my, mw, mh, _) = unsafe { monitor_bounds_at(sx + w as i32 / 2, sy + h as i32 / 2) };
        let sx_c = sx.clamp(mx, mx + mw - 40);
        let sy_c = sy.clamp(my, my + mh - 40);
        let w_c = w.min((mx + mw - sx_c) as u32).max(40);
        let h_c = h.min((my + mh - sy_c) as u32).max(40);

        let monitor = xcap::Monitor::from_point(sx_c + w_c as i32 / 2, sy_c + h_c as i32 / 2)
            .map_err(|e| format!("定位显示器失败：{e}"))?;
        let scale = monitor.scale_factor().unwrap_or(1.0) as f64;

        // 隐藏主窗口并去置顶，避免抓到 Snap 自己或把滚轮事件发给 Snap
        let _ = main_window.set_always_on_top(false);
        main_window.hide().map_err(|e| format!("隐藏主窗口失败：{e}"))?;
        std::thread::sleep(Duration::from_millis(220));

        // 控制条优先放选区下方，不够放上方，再不行放侧边，始终避开选区
        let cw_px = (CTRL_W * scale) as i32;
        let ch_px = (CTRL_H * scale) as i32;
        let mut bx = sx_c + (w_c as i32 - cw_px) / 2;
        let mut by = sy_c + h_c as i32 + 14;
        if by + ch_px > my + mh - 8 {
            by = sy_c - ch_px - 14;
        }
        if by < my + 8 {
            by = (sy_c + h_c as i32 - ch_px) / 2;
            bx = sx_c + w_c as i32 + 14;
            if bx + cw_px > mx + mw - 8 {
                bx = sx_c - cw_px - 14;
            }
        }
        bx = bx.clamp(mx + 4, (mx + mw - cw_px - 4).max(mx + 4));
        by = by.clamp(my + 4, (my + mh - ch_px - 4).max(my + 4));

        if let Some(old_win) = app.get_webview_window("scroll-ctrl") {
            let _ = old_win.close();
        }

        let win = tauri::WebviewWindowBuilder::new(
            &app,
            "scroll-ctrl",
            WebviewUrl::App("index.html?scroll=1".into()),
        )
        .title("Snap 滚动长截图")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .inner_size(CTRL_W, CTRL_H)
        .position((bx as f64) / scale, (by as f64) / scale)
        .build()
        .map_err(|e| {
            let _ = main_window.show();
            format!("创建滚动控制条失败：{e}")
        })?;
        let _ = win.set_focus();

        let shared = Arc::new(ScrollShared {
            stop: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            auto_scroll: AtomicBool::new(true),
            auto_gen: AtomicU32::new(0),
            wheel_delta: AtomicI32::new(-300),
            finished: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            total_h: AtomicU32::new(h_c),
            frames: AtomicU32::new(1),
            last_dy: AtomicI32::new(0),
            status: Mutex::new("向下滚动中，也可手动滚动鼠标滚轮…".into()),
            preview_b64: Mutex::new(String::new()),
            result_png: Mutex::new(None),
        });
        {
            let mut guard = state.0.lock().map_err(|e| e.to_string())?;
            *guard = Some(shared.clone());
        }

        let geo = (mx, my, mw, mh, sx_c - mx, sy_c - my, w_c, h_c);
        let mon_cx = sx_c + w_c as i32 / 3; // 略偏左，避开滚动条
        let mon_cy = sy_c + h_c as i32 / 2;
        let app2 = app.clone();
        std::thread::spawn(move || run_session(app2, shared, geo, mon_cx, mon_cy));
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err("滚动长截图目前仅支持 Windows".into())
}

#[tauri::command]
pub fn scroll_status(state: State<'_, ScrollState>) -> ScrollStatusOut {
    let guard = state.0.lock().ok();
    let shared = guard.as_ref().and_then(|g| g.as_ref()).cloned();
    match shared {
        Some(s) => {
            let finished = s.finished.load(Ordering::Relaxed);
            let cancelled = s.cancelled.load(Ordering::Relaxed);
            ScrollStatusOut {
                running: !finished,
                finished,
                cancelled,
                auto_scroll: s.auto_scroll.load(Ordering::Relaxed),
                total_h: s.total_h.load(Ordering::Relaxed),
                frames: s.frames.load(Ordering::Relaxed),
                last_dy: s.last_dy.load(Ordering::Relaxed),
                status: s.status.lock().map(|m| m.clone()).unwrap_or_default(),
                preview_b64: s.preview_b64.lock().map(|m| m.clone()).unwrap_or_default(),
            }
        }
        None => ScrollStatusOut {
            running: false, finished: false, cancelled: false, auto_scroll: false,
            total_h: 0, frames: 0, last_dy: 0, status: String::new(), preview_b64: String::new(),
        },
    }
}

#[tauri::command]
pub fn scroll_set_auto(state: State<'_, ScrollState>, on: bool) -> Result<(), String> {
    if let Some(s) = state.0.lock().map_err(|e| e.to_string())?.as_ref() {
        s.auto_scroll.store(on, Ordering::Relaxed);
        s.auto_gen.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut st) = s.status.lock() {
            *st = if on { "自动滚动已开启…".into() } else { "已暂停自动滚动，请手动滚轮滚动…".into() };
        }
    }
    Ok(())
}

#[tauri::command]
pub fn scroll_set_speed(state: State<'_, ScrollState>, level: String) -> Result<(), String> {
    if let Some(s) = state.0.lock().map_err(|e| e.to_string())?.as_ref() {
        let d = match level.as_str() {
            "slow" => -150,
            "fast" => -520,
            _ => -300,
        };
        s.wheel_delta.store(d, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub fn scroll_finish(state: State<'_, ScrollState>) -> Result<(), String> {
    if let Some(s) = state.0.lock().map_err(|e| e.to_string())?.as_ref() {
        s.stop.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub fn scroll_cancel(state: State<'_, ScrollState>) -> Result<(), String> {
    if let Some(s) = state.0.lock().map_err(|e| e.to_string())?.as_ref() {
        s.cancel.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub fn scroll_take_result(state: State<'_, ScrollState>) -> Result<String, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    let s = guard.as_ref().ok_or("没有滚动截图会话")?;
    let mut slot = s.result_png.lock().map_err(|e| e.to_string())?;
    let png = slot.take().ok_or("长图数据不存在或已取走")?;
    Ok(STANDARD.encode(png))
}

/* ================= 会话主循环（后台线程） ================= */

#[cfg(target_os = "windows")]
fn send_wheel_at(px: i32, py: i32, delta: i32) {
    unsafe {
        let mut cur = POINT { x: 0, y: 0 };
        let _ = GetCursorPos(&mut cur);
        if cur.x != px || cur.y != py {
            let _ = SetCursorPos(px, py);
            std::thread::sleep(Duration::from_millis(18));
        }
        let mut inp: INPUT = std::mem::zeroed();
        inp.r#type = INPUT_MOUSE;
        inp.Anonymous.mi.dx = 0;
        inp.Anonymous.mi.dy = 0;
        inp.Anonymous.mi.mouseData = delta as u32;
        inp.Anonymous.mi.dwFlags = MOUSEEVENTF_WHEEL;
        inp.Anonymous.mi.time = 0;
        inp.Anonymous.mi.dwExtraInfo = 0;
        let _ = SendInput(&[inp], std::mem::size_of::<INPUT>() as i32);
        if cur.x != px || cur.y != py {
            let _ = SetCursorPos(cur.x, cur.y);
        }
    }
}

#[cfg(target_os = "windows")]
fn esc_pressed() -> bool {
    unsafe { (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8000) != 0 }
}

#[cfg(target_os = "windows")]
fn run_session(
    app: tauri::AppHandle,
    shared: Arc<ScrollShared>,
    geo: (i32, i32, i32, i32, i32, i32, u32, u32), // mx, my, mw, mh, cx0, cy0, w, h
    mon_cx: i32,
    mon_cy: i32,
) {
    let (mx, my, mw, mh, cx0, cy0, w, h) = geo;
    let monitor = match xcap::Monitor::from_point(mx + mw / 2, my + mh / 2) {
        Ok(m) => m,
        Err(_) => {
            shared.cancel.store(true, Ordering::Relaxed);
            cleanup_session(&app, &shared, false, geo);
            return;
        }
    };

    let grab = |_: &xcap::Monitor| -> Result<RgbaImage, String> {
        let full = monitor.capture_image().map_err(|e| format!("抓屏失败：{e}"))?;
        let x = cx0.clamp(0, full.width().saturating_sub(1) as i32) as u32;
        let y = cy0.clamp(0, full.height().saturating_sub(1) as i32) as u32;
        let cw = w.min(full.width() - x);
        let ch = h.min(full.height() - y);
        Ok(image::imageops::crop_imm(&full, x, y, cw, ch).to_image())
    };

    let mut prev = match grab(&monitor) {
        Ok(f) => f,
        Err(e) => {
            if let Ok(mut st) = shared.status.lock() { *st = e; }
            cleanup_session(&app, &shared, false, geo);
            return;
        }
    };
    let mut stitcher = Stitcher::new(&prev, MAX_TOTAL_H);
    if let Ok(p) = std::panic::catch_unwind(|| build_preview(&stitcher)) {
        if let Ok(mut g) = shared.preview_b64.lock() { *g = p; }
    }

    let started = Instant::now();
    let mut last_wheel = Instant::now() - Duration::from_millis(900); // 让首帧先稳定，再发第一次滚轮
    let mut last_preview = Instant::now();
    let mut last_auto_gen = 0u32;
    let mut still_count = 0u32;
    let mut esc_was_down = false;

    loop {
        std::thread::sleep(Duration::from_millis(110));

        let cancel_flag = shared.cancel.load(Ordering::Relaxed);
        let stop_flag = shared.stop.load(Ordering::Relaxed);
        let esc_now = esc_pressed();
        let esc_trigger = esc_now && !esc_was_down && started.elapsed() > Duration::from_millis(500);
        esc_was_down = esc_now;

        if cancel_flag || esc_trigger {
            cleanup_session(&app, &shared, false, geo);
            return;
        }
        if stop_flag {
            finish_ok(&shared, &stitcher);
            cleanup_session(&app, &shared, true, geo);
            return;
        }
        if stitcher.len >= MAX_TOTAL_H {
            if let Ok(mut st) = shared.status.lock() { *st = "已达长图高度上限，自动完成".into(); }
            finish_ok(&shared, &stitcher);
            cleanup_session(&app, &shared, true, geo);
            return;
        }

        let auto_on = shared.auto_scroll.load(Ordering::Relaxed);
        let gen = shared.auto_gen.load(Ordering::Relaxed);
        if gen != last_auto_gen {
            last_auto_gen = gen;
            still_count = 0;
            last_wheel = Instant::now() - Duration::from_millis(700);
        }

        let mut do_compare = false;
        if auto_on && last_wheel.elapsed() >= Duration::from_millis(640) {
            send_wheel_at(mon_cx, mon_cy, shared.wheel_delta.load(Ordering::Relaxed));
            last_wheel = Instant::now();
            // 等待页面滚动与重绘稳定后再抓帧
            std::thread::sleep(Duration::from_millis(320));
            do_compare = true;
        } else if last_wheel.elapsed() >= Duration::from_millis(180) {
            // 非刚发滚轮的间隙也抓帧，用户手动滚轮同样能被拼接
            do_compare = true;
        }

        if !do_compare {
            continue;
        }

        let next = match grab(&monitor) {
            Ok(f) => f,
            Err(_) => continue,
        };
        let (best_dy, best_m, mad0) = find_vertical_shift(&prev, &next);

        if mad0 < 1.2 {
            // 画面基本未动：自动模式下持续不动说明可能到底了
            still_count += 1;
            if auto_on && still_count >= 6 && last_wheel.elapsed() >= Duration::from_millis(900) {
                // 连续多帧无变化且距上次滚轮较久 → 视为已滚到底
                if let Ok(mut st) = shared.status.lock() { *st = "已到底部，自动完成".into(); }
                finish_ok(&shared, &stitcher);
                cleanup_session(&app, &shared, true, geo);
                return;
            }
            continue;
        }

        if best_dy >= 4 && best_m < 20.0 {
            let added = stitcher.append(&next, best_dy as u32);
            shared.total_h.store(stitcher.len, Ordering::Relaxed);
            shared.last_dy.store(added as i32, Ordering::Relaxed);
            if added > 0 {
                shared.frames.fetch_add(1, Ordering::Relaxed);
            }
            prev = next;
            still_count = 0;
            if let Ok(mut st) = shared.status.lock() {
                *st = format!("拼接中 · 本次 +{added}px");
            }
            if last_preview.elapsed() >= Duration::from_millis(500) {
                let b64 = build_preview(&stitcher);
                if let Ok(mut g) = shared.preview_b64.lock() { *g = b64; }
                last_preview = Instant::now();
            }
        } else {
            // 画面有变化但重叠不够（滚太快或局部动画）：以最新帧为基准，不破坏已拼结果
            prev = next;
            still_count = 0;
            if let Ok(mut st) = shared.status.lock() {
                *st = "画面变化较大，正在继续跟踪（也可手动慢滚）…".into();
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn finish_ok(shared: &ScrollShared, stitcher: &Stitcher) {
    let img = stitcher.to_image();
    match encode_png(&img) {
        Ok(png) => {
            if let Ok(mut slot) = shared.result_png.lock() {
                *slot = Some(png);
            }
        }
        Err(e) => {
            if let Ok(mut st) = shared.status.lock() { *st = format!("长图编码失败：{e}"); }
        }
    }
}

#[cfg(target_os = "windows")]
fn cleanup_session(
    app: &tauri::AppHandle,
    shared: &Arc<ScrollShared>,
    complete: bool,
    geo: (i32, i32, i32, i32, i32, i32, u32, u32),
) {
    let (mx, my, mw, mh, _, _, _, _) = geo;

    // 1. 关掉小控制条窗口
    if let Some(w) = app.get_webview_window("scroll-ctrl") {
        let _ = w.close();
    }

    // 2. 恢复主窗口
    if let Some(main_win) = app.get_webview_window("main") {
        if complete {
            // 退出全屏覆盖态，回到普通工作台窗口展示长图
            let saved = app
                .state::<OverlayState>()
                .0
                .lock()
                .ok()
                .and_then(|mut g| g.take());
            let _ = main_win.set_always_on_top(false);
            if let Some(s) = saved {
                if let Ok(hwnd) = main_win.hwnd() {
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
                    let _ = main_win.maximize();
                }
            }
            let _ = main_win.show();
            let _ = main_win.unminimize();
            let _ = main_win.set_focus();
            shared.finished.store(true, Ordering::Relaxed);
            let _ = app.emit_to("main", "snap://scroll-ready", ());
        } else {
            // 取消：回到原全屏选区覆盖窗口，选区与标注保持不变
            if let Ok(hwnd) = main_win.hwnd() {
                unsafe {
                    let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), mx, my, mw, mh, SWP_SHOWWINDOW);
                }
            }
            let _ = main_win.show();
            let _ = main_win.set_focus();
            shared.cancelled.store(true, Ordering::Relaxed);
            shared.finished.store(true, Ordering::Relaxed);
        }
    } else {
        shared.cancelled.store(!complete, Ordering::Relaxed);
        shared.finished.store(true, Ordering::Relaxed);
    }
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    /// 生成一块「世界长图」，按行有确定性的伪随机色块和细线，模拟真实文字/卡片内容。
    fn make_world(w: u32, h: u32) -> RgbaImage {
        let mut img = RgbaImage::from_pixel(w, h, Rgba([246, 247, 250, 255]));
        let mut seed: u32 = 12345;
        let mut y = 0u32;
        while y < h {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let bh = 8 + (seed % 28);
            let bh = bh.min(h - y);
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let bx = seed % (w / 3);
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let bw = 20 + seed % (w * 2 / 3);
            let c = Rgba([(seed >> 16) as u8, (seed >> 8) as u8, seed as u8, 255]);
            for yy in y..(y + bh) {
                for xx in bx..(bx + bw).min(w) {
                    img.put_pixel(xx, yy, c);
                }
            }
            // 细暗线模拟文字基线
            let line_y = (y + bh / 2).min(h - 1);
            for xx in 0..w {
                if (xx + y) % 7 != 0 {
                    img.put_pixel(xx, line_y, Rgba([40, 44, 52, 255]));
                }
            }
            y += bh + 6;
        }
        img
    }

    fn crop(world: &RgbaImage, y0: u32, h: u32) -> RgbaImage {
        image::imageops::crop_imm(world, 0, y0, world.width(), h).to_image()
    }

    #[test]
    fn vertical_shift_found_accurately() {
        let world = make_world(420, 4000);
        let prev = crop(&world, 0, 500);
        for offset in [73u32, 180, 260, 330] {
            let next = crop(&world, offset, 500);
            let (dy, mad, _) = find_vertical_shift(&prev, &next);
            assert_eq!(dy, offset as i32, "offset={offset} 匹配位移错误 mad={mad}");
            assert!(mad < 3.0, "完美重合时 MAD 应接近 0，实际 {mad}");
        }
    }

    #[test]
    fn unchanged_frame_reports_zero_mad() {
        let world = make_world(420, 1200);
        let a = crop(&world, 0, 500);
        let (dy, _, mad0) = find_vertical_shift(&a, &a);
        assert_eq!(dy, 0);
        assert!(mad0 < 0.01);
    }

    #[test]
    fn stitcher_matches_ground_truth_world() {
        let world = make_world(360, 3000);
        let h = 420u32;
        let mut st = Stitcher::new(&crop(&world, 0, h), 20_000);
        let mut cur_top = 0u32;
        for step in [180u32, 260, 120, 300, 240, 175] {
            cur_top += step;
            let prev = crop(&world, cur_top - step, h);
            let next = crop(&world, cur_top, h);
            let (dy, mad, _) = find_vertical_shift(&prev, &next);
            assert_eq!(dy, step as i32, "step={step} mad={mad}");
            let added = st.append(&next, dy as u32);
            assert_eq!(added, step);
        }
        let got = st.to_image();
        let expected = crop(&world, 0, st.len);
        assert_eq!(got.dimensions(), expected.dimensions());
        assert_eq!(got.as_raw(), expected.as_raw(), "拼接结果必须与世界原图逐像素一致");
    }

    #[test]
    fn stitcher_respects_max_height_cap() {
        let world = make_world(200, 2000);
        let h = 200u32;
        let mut st = Stitcher::new(&crop(&world, 0, h), 500);
        st.append(&crop(&world, 100, h), 100);
        st.append(&crop(&world, 200, h), 100);
        st.append(&crop(&world, 300, h), 150);
        assert_eq!(st.len, 500);
        assert_eq!(st.to_image().height(), 500);
    }
}
