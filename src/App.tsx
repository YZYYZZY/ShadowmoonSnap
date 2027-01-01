import { useCallback, useEffect, useRef, useState } from "react";
import { PreferenceControls } from "./lib/i18n";
import { decodeQrFromRgba } from "./lib/qr";
import { ImgToolModal } from "./components/ImgToolModal";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const params = new URLSearchParams(window.location.search);
const isPinWindow = params.get("pin") === "1";
const isScrollWindow = params.get("scroll") === "1";
const isDemo = params.get("demo") === "1";

type Tool = "select" | "rect" | "ellipse" | "arrow" | "pen" | "highlighter" | "mosaic" | "text";

interface Shot {
  url: string;
  w: number; // 图片物理像素宽
  h: number;
  scale: number;
  x: number; // 显示器物理像素左上角
  y: number;
  monitorName?: string;
}

interface Sel {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Mark {
  tool: Tool;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  size: number;
  text?: string;
  pts?: { x: number; y: number }[];
}

interface HoverWin extends Sel {
  title?: string;
}

const GOLD = "#f3c34a";
const COLORS = [GOLD, "#e84c3d", "#3cc878", "#4aa3ff", "#ffffff", "#111111"];
const WIDTHS = [2, 4, 8];

const TOOLS: { id: Tool; label: string; key: string }[] = [
  { id: "select", label: "框选", key: "V" },
  { id: "rect", label: "矩形", key: "R" },
  { id: "ellipse", label: "椭圆", key: "O" },
  { id: "arrow", label: "箭头", key: "A" },
  { id: "pen", label: "画笔", key: "P" },
  { id: "highlighter", label: "高亮", key: "H" },
  { id: "mosaic", label: "马赛克", key: "M" },
  { id: "text", label: "文字", key: "T" },
];

const DELAYS = [0, 3, 5, 10];

const invokeCmd = async <T = unknown,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
};

const winAction = async (action: "minimize" | "maximize" | "close" | "drag") => {
  if (!isTauri) return;
  const map = { minimize: "win_minimize", close: "win_close", drag: "win_start_drag", maximize: "win_toggle_maximize" } as const;
  try {
    await invokeCmd(map[action]);
  } catch {
    /* 预览模式忽略 */
  }
};

/** 画一条标注；ox/oy 是导出裁剪原点偏移（预览传 0，导出传 -sel.x / -sel.y）。 */
function drawMark(ctx: CanvasRenderingContext2D, img: HTMLImageElement | null, m: Mark, ox = 0, oy = 0) {
  const x1 = m.x1 - ox;
  const y1 = m.y1 - oy;
  const x2 = m.x2 - ox;
  const y2 = m.y2 - oy;
  ctx.strokeStyle = m.color;
  ctx.fillStyle = m.color;
  ctx.lineWidth = m.size;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (m.tool === "rect") {
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
  } else if (m.tool === "ellipse") {
    ctx.beginPath();
    ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.abs(x2 - x1) / 2, Math.abs(y2 - y1) / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (m.tool === "arrow") {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    const a = Math.atan2(y2 - y1, x2 - x1);
    const len = Math.max(12, m.size * 4.5);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - len * Math.cos(a - 0.45), y2 - len * Math.sin(a - 0.45));
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - len * Math.cos(a + 0.45), y2 - len * Math.sin(a + 0.45));
    ctx.stroke();
  } else if (m.tool === "pen" && m.pts?.length) {
    ctx.beginPath();
    m.pts.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x - ox, p.y - oy);
      else ctx.lineTo(p.x - ox, p.y - oy);
    });
    ctx.stroke();
  } else if (m.tool === "highlighter") {
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = m.color;
    ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
    ctx.restore();
  } else if (m.tool === "mosaic" && img) {
    // 像素化打码：缩小再放大，比模糊更难猜回原字
    const rx = Math.min(m.x1, m.x2);
    const ry = Math.min(m.y1, m.y2);
    const w = Math.abs(m.x2 - m.x1);
    const h = Math.abs(m.y2 - m.y1);
    if (w < 3 || h < 3) return;
    const cell = Math.max(8, Math.round(Math.min(w, h) / 12));
    const tmp = document.createElement("canvas");
    tmp.width = Math.max(1, Math.round(w / cell));
    tmp.height = Math.max(1, Math.round(h / cell));
    const tc = tmp.getContext("2d")!;
    tc.drawImage(img, rx, ry, w, h, 0, 0, tmp.width, tmp.height);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, tmp.width, tmp.height, rx - ox, ry - oy, w, h);
    ctx.restore();
  } else if (m.tool === "text" && m.text) {
    ctx.font = `${m.size * 4.5}px "MiSans", "PingFang SC", sans-serif`;
    ctx.textBaseline = "top";
    ctx.fillText(m.text, x1, y1);
  }
}

/* ================= 贴图窗口视图 ================= */

function PinView() {
  const [src, setSrc] = useState<string | null>(null);
  const [topmost, setTopmost] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const label = params.get("label") || "";
  const pulledRef = useRef(false);

  const tip = useCallback((t: string) => {
    setMsg(t);
    setTimeout(() => setMsg(null), 1500);
  }, []);

  useEffect(() => {
    if (pulledRef.current) return;
    pulledRef.current = true;
    if (!isTauri) {
      setSrc("/shots/games.png");
      return;
    }
    void invokeCmd<string>("pin_take_png", { label }).then((b64) => {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      setSrc(URL.createObjectURL(new Blob([bytes], { type: "image/png" })));
    }).catch(() => tip("贴图数据读取失败"));
  }, [label, tip]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!isTauri) return;
      const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
      void invokeCmd("pin_zoom", { factor }).catch(() => {});
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void winAction("close");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const copyPin = async () => {
    const img = imgRef.current;
    if (!img) return;
    try {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d")!.drawImage(img, 0, 0);
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (isTauri) {
        const { writeImage } = await import("@tauri-apps/plugin-clipboard-manager");
        await writeImage(bytes);
      }
      tip("已复制");
    } catch {
      tip("复制失败");
    }
  };

  const savePin = async () => {
    const img = imgRef.current;
    if (!img || !isTauri) return;
    try {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d")!.drawImage(img, 0, 0);
      const b64 = c.toDataURL("image/png").split(",")[1];
      const { save } = await import("@tauri-apps/plugin-dialog");
      const path = await save({
        defaultPath: `snap-pin-${Date.now()}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!path) return;
      await invokeCmd("shot_save_b64", { pngB64: b64, path });
      tip("已保存");
    } catch {
      tip("保存失败");
    }
  };

  const toggleTop = async () => {
    const next = !topmost;
    if (isTauri) await invokeCmd("pin_set_topmost", { on: next }).catch(() => {});
    setTopmost(next);
  };

  return (
    <div className="pin-root" ref={rootRef}>
      {src && (
        <img
          ref={imgRef}
          src={src}
          alt="贴图"
          draggable={false}
          onMouseDown={(e) => {
            if (e.button === 0) void winAction("drag");
          }}
          onDoubleClick={() => void winAction("close")}
        />
      )}
      <div className="pin-bar" onMouseDown={(e) => e.stopPropagation()}>
        <button onClick={() => void copyPin()}>复制</button>
        <button onClick={() => void savePin()}>保存</button>
        <button className={topmost ? "on" : ""} onClick={() => void toggleTop()}>{topmost ? "置顶中" : "已取消置顶"}</button>
        <button onClick={() => void winAction("close")}>×</button>
      </div>
      <div className="pin-hint">拖动移动 · 滚轮缩放 · 双击关闭</div>
      {msg && <div className="pin-msg">{msg}</div>}
    </div>
  );
}

/* ================= 滚动长截图控制条窗口 ================= */

interface ScrollStatus {
  running: boolean;
  finished: boolean;
  cancelled: boolean;
  auto_scroll: boolean;
  total_h: number;
  frames: number;
  last_dy: number;
  status: string;
  preview_b64: string;
}

function ScrollBarView() {
  const [st, setSt] = useState<ScrollStatus | null>(null);
  const [speed, setSpeed] = useState<"slow" | "std" | "fast">("std");

  useEffect(() => {
    if (!isTauri) {
      setSt({ running: true, finished: false, cancelled: false, auto_scroll: true, total_h: 1280, frames: 4, last_dy: 280, status: "拼接中 · 本次 +280px（预览模式）", preview_b64: "" });
      return;
    }
    const pull = async () => {
      try {
        const s = await invokeCmd<ScrollStatus>("scroll_status");
        setSt(s);
      } catch {
        /* 会话刚结束窗口即将关闭 */
      }
    };
    void pull();
    const id = window.setInterval(() => void pull(), 280);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isTauri) return;
      if (e.key === "Escape") { e.preventDefault(); void invokeCmd("scroll_cancel").catch(() => {}); }
      else if (e.key === "Enter") { e.preventDefault(); void invokeCmd("scroll_finish").catch(() => {}); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const toggleAuto = () => {
    const next = !(st?.auto_scroll ?? true);
    if (isTauri) void invokeCmd("scroll_set_auto", { on: next }).catch(() => {});
    setSt((p) => (p ? { ...p, auto_scroll: next } : p));
  };

  const setSp = (lv: "slow" | "std" | "fast") => {
    setSpeed(lv);
    if (isTauri) void invokeCmd("scroll_set_speed", { level: lv }).catch(() => {});
  };

  const autoOn = st?.auto_scroll ?? true;

  return (
    <div className="scr-root">
      <div
        className="scr-head"
        onMouseDown={(e) => {
          if (e.button === 0 && !(e.target as HTMLElement).closest("button")) void winAction("drag");
        }}
      >
        <span className="scr-dot" />
        <b>滚动长截图</b>
        <span className="scr-head-hint" title="悬浮条不要遮挡选区；Esc 取消，Enter 完成">勿遮挡选区</span>
      </div>
      <div className="scr-body">
        <div className="scr-thumb">
          {st?.preview_b64 ? <img src={`data:image/png;base64,${st.preview_b64}`} alt="预览" draggable={false} /> : <span>预览</span>}
        </div>
        <div className="scr-info">
          <div className="scr-stats">
            已拼接 {st?.total_h ?? 0} px · {st?.frames ?? 1} 帧
            {(st?.last_dy ?? 0) > 0 && <span className="scr-delta"> +{st!.last_dy}px</span>}
          </div>
          <div className="scr-status" title={st?.status}>{st?.status || "正在准备…"}</div>
          <div className="scr-btns">
            <button className={`scr-btn${autoOn ? " on" : ""}`} onClick={toggleAuto} title="暂停后可手动滚动鼠标滚轮">
              {autoOn ? "自动滚动：开" : "自动滚动：关"}
            </button>
            <div className="scr-speed">
              {([["slow", "慢"], ["std", "标准"], ["fast", "快"]] as const).map(([k, lb]) => (
                <button key={k} className={speed === k ? "on" : ""} onClick={() => setSp(k)}>{lb}</button>
              ))}
            </div>
          </div>
        </div>
      </div>
      <div className="scr-foot">
        <button className="scr-btn" title="取消本次长截图 (Esc)" onClick={() => isTauri && invokeCmd("scroll_cancel").catch(() => {})}>取消 Esc</button>
        <button className="scr-btn primary" title="完成拼接并载入工作台 (Enter)" onClick={() => isTauri && invokeCmd("scroll_finish").catch(() => {})}>完成 Enter</button>
      </div>
    </div>
  );
}

/* ================= 主界面 ================= */

function MainApp() {
  const [shot, setShot] = useState<Shot | null>(null);
  const [overlay, setOverlay] = useState(false);
  const [sel, setSel] = useState<Sel | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState(GOLD);
  const [size, setSize] = useState(4);
  const [busy, setBusy] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [delayIdx, setDelayIdx] = useState(0);
  const [ocr, setOcr] = useState<{ text: string; lines: string[] } | null>(null);
  const [ocrBusy, setOcrBusy] = useState(false);
  const [qrResult, setQrResult] = useState<string | null>(null);
  const [qrBusy, setQrBusy] = useState(false);
  const [imgTool, setImgTool] = useState<{ tab: "stitch" | "split"; initial: { url: string; w: number; h: number } | null } | null>(null);
  const [longShot, setLongShot] = useState(false);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const paintRef = useRef<HTMLCanvasElement | null>(null);
  const magWrapRef = useRef<HTMLDivElement | null>(null);
  const magCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const magCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const probeRef = useRef<HTMLCanvasElement | null>(null);

  const selRef = useRef<Sel | null>(null);
  selRef.current = sel;
  const marksRef = useRef<Mark[]>(marks);
  marksRef.current = marks;
  const colorRef = useRef(color);
  colorRef.current = color;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const toolRef = useRef(tool);
  toolRef.current = tool;
  const shotRef = useRef(shot);
  shotRef.current = shot;

  const dragRef = useRef<{
    mode: "sel" | "draw" | "move" | "resize";
    sx: number;
    sy: number;
    origSel?: Sel;
    corner?: string;
    mark?: Mark;
    moved: boolean;
    pendingWin?: HoverWin | null;
  } | null>(null);
  const hoverRef = useRef<HoverWin | null>(null);
  const mouseRef = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const hoverLastRef = useRef({ t: 0, x: -999, y: -999 });
  const rafRef = useRef(0);
  const cancelCountdownRef = useRef(false);
  const countdownTimerRef = useRef<number | null>(null);

  const say = useCallback((text: string, bad = false) => {
    setToast({ text, bad });
    setTimeout(() => setToast(null), 2000);
  }, []);

  /* ---------- 绘制 ---------- */

  const draw = useCallback(() => {
    const c = paintRef.current;
    const img = imgRef.current;
    const s = shotRef.current;
    if (!c || !img || !s) return;
    if (c.width !== s.w || c.height !== s.h) {
      c.width = s.w;
      c.height = s.h;
    }
    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, c.width, c.height);

    const rect = c.getBoundingClientRect();
    const unit = c.width / (rect.width || c.width); // 屏幕 1 CSS 像素对应的图像像素

    if (!s) return;

    // 遮罩（仅框选模式压暗）
    ctx.fillStyle = "rgba(4, 4, 6, 0.58)";
    ctx.fillRect(0, 0, c.width, c.height);

    const curSel = selRef.current;
    if (curSel) {
      ctx.clearRect(curSel.x, curSel.y, curSel.w, curSel.h);
      // 标注只画在选区内，预览与导出完全一致
      ctx.save();
      ctx.beginPath();
      ctx.rect(curSel.x, curSel.y, curSel.w, curSel.h);
      ctx.clip();
      for (const m of marksRef.current) drawMark(ctx, img, m);
      const d = dragRef.current;
      if (d?.mode === "draw" && d.mark) drawMark(ctx, img, d.mark);
      ctx.restore();

      ctx.strokeStyle = colorRef.current === "#ffffff" ? GOLD : GOLD;
      ctx.lineWidth = Math.max(1.2, 1.2 * unit);
      ctx.strokeRect(curSel.x, curSel.y, curSel.w, curSel.h);

      // 四角手柄
      const hs = 6 * unit;
      ctx.fillStyle = GOLD;
      const corners = [
        [curSel.x, curSel.y],
        [curSel.x + curSel.w, curSel.y],
        [curSel.x, curSel.y + curSel.h],
        [curSel.x + curSel.w, curSel.y + curSel.h],
      ];
      for (const [cx, cy] of corners) {
        ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
      }
    } else {
      // 未框选：窗口自动识别高亮 + 十字线
      const hw = hoverRef.current;
      if (hw) {
        ctx.strokeStyle = GOLD;
        ctx.lineWidth = Math.max(1.5, 1.5 * unit);
        ctx.strokeRect(hw.x, hw.y, hw.w, hw.h);
        if (hw.title) {
          ctx.font = `${Math.max(12, 12 * unit)}px "MiSans", sans-serif`;
          ctx.textBaseline = "top";
          const tw = ctx.measureText(hw.title).width;
          const bx = Math.max(0, Math.min(c.width - tw - 16 * unit, hw.x));
          const by = hw.y > 30 * unit ? hw.y - 26 * unit : hw.y + 4 * unit;
          ctx.fillStyle = "rgba(8,8,10,0.88)";
          ctx.fillRect(bx, by, tw + 14 * unit, 24 * unit);
          ctx.fillStyle = GOLD;
          ctx.fillText(hw.title, bx + 7 * unit, by + 5 * unit);
        }
      }
      const mp = mouseRef.current;
      if (mp) {
        ctx.strokeStyle = "rgba(243, 195, 74, 0.32)";
        ctx.lineWidth = Math.max(1, unit * 0.75);
        ctx.beginPath();
        ctx.moveTo(mp.x, 0); ctx.lineTo(mp.x, c.height);
        ctx.moveTo(0, mp.y); ctx.lineTo(c.width, mp.y);
        ctx.stroke();
      }
    }
  }, []);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  useEffect(() => { scheduleDraw(); }, [sel, marks, shot, scheduleDraw]);

  /* ---------- 放大镜 ---------- */

  const drawMagnifier = useCallback((px: number, py: number, clientX: number, clientY: number) => {
    const wrap = magWrapRef.current;
    const mc = magCanvasRef.current;
    const img = imgRef.current;
    const c = paintRef.current;
    if (!wrap || !mc || !img || !c) return;
    const ctx = magCtxRef.current || (magCtxRef.current = mc.getContext("2d")!);
    const N = 13; // 13×13 源像素
    const half = Math.floor(N / 2);
    const cell = 11;
    const w = N * cell; // 143
    const infoH = 26;

    // 先取中心像素颜色
    if (!probeRef.current) probeRef.current = document.createElement("canvas");
    const probe = probeRef.current;
    if (probe.width !== N) { probe.width = N; probe.height = N; }
    const pctx = probe.getContext("2d")!;
    pctx.imageSmoothingEnabled = false;
    const sx = Math.max(0, Math.min(img.naturalWidth - N, Math.round(px) - half));
    const sy = Math.max(0, Math.min(img.naturalHeight - N, Math.round(py) - half));
    pctx.drawImage(img, sx, sy, N, N, 0, 0, N, N);
    const data = pctx.getImageData(Math.round(px) - sx, Math.round(py) - sy, 1, 1).data;
    const hex = "#" + [data[0], data[1], data[2]].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

    mc.width = w;
    mc.height = w + infoH;
    ctx.clearRect(0, 0, mc.width, mc.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(probe, 0, 0, N, N, 0, 0, w, w);
    // 中心准星方格
    ctx.strokeStyle = GOLD;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(half * cell, half * cell, cell, cell);

    ctx.fillStyle = "rgba(8,8,10,0.94)";
    ctx.fillRect(0, w, w, infoH);
    ctx.fillStyle = "#e8e4da";
    ctx.font = '10px ui-monospace, Consolas, monospace';
    ctx.textBaseline = "middle";
    ctx.fillText(`${Math.round(px)}, ${Math.round(py)}`, 6, w + infoH / 2);
    ctx.fillStyle = hex;
    ctx.fillRect(w - 62, w + 8, 10, 10);
    ctx.fillStyle = "#cfc9bc";
    ctx.fillText(hex, w - 48, w + infoH / 2);

    // 位置避开光标与屏幕边缘（放大镜放在光标右下方）
    const mw = w + 4, mh = w + infoH + 4;
    const vw = window.innerWidth, vh = window.innerHeight;
    let lx = clientX + 22;
    let ly = clientY + 22;
    if (lx + mw > vw - 8) lx = clientX - mw - 18;
    if (ly + mh > vh - 8) ly = clientY - mh - 18;
    wrap.style.display = "block";
    wrap.style.transform = `translate(${Math.max(4, lx)}px, ${Math.max(4, ly)}px)`;
  }, []);

  const hideMagnifier = useCallback(() => {
    if (magWrapRef.current) magWrapRef.current.style.display = "none";
  }, []);

  /* ---------- 截图进入 / 退出覆盖层 ---------- */

  const captureNow = useCallback(async () => {
    setBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if (isTauri) {
        const res = await invoke<{ png: number[]; width: number; height: number; scale: number; x: number; y: number; monitor_name?: string }>(
          "shot_overlay_begin"
        );
        const url = URL.createObjectURL(new Blob([new Uint8Array(res.png)], { type: "image/png" }));
        setShot((prev) => {
          if (prev) URL.revokeObjectURL(prev.url);
          return { url, w: res.width, h: res.height, scale: res.scale, x: res.x, y: res.y, monitorName: res.monitor_name };
        });
      } else {
        // 浏览器预览：载入示例图
        const url = "/shots/games.png";
        const img = await new Promise<HTMLImageElement>((ok, err) => {
          const i = new Image();
          i.onload = () => ok(i);
          i.onerror = err;
          i.src = url;
        });
        setShot((prev) => {
          if (prev) URL.revokeObjectURL(prev.url);
          return { url, w: img.naturalWidth, h: img.naturalHeight, scale: 1, x: 0, y: 0, monitorName: "示例截图" };
        });
        setOverlay(false);
        setSel(null);
        setMarks([]);
        setBusy(false);
        return;
      }
      setSel(null);
      setMarks([]);
      setLongShot(false);
      setHoverWinClear();
      setTool("select");
      setOverlay(true);
    } catch (e) {
      say(`截屏失败：${String(e)}`, true);
    } finally {
      setBusy(false);
    }
  }, [say]);

  function setHoverWinClear() {
    hoverRef.current = null;
  }

  const startCapture = useCallback((delaySec: number) => {
    if (countdownTimerRef.current !== null) return;
    cancelCountdownRef.current = false;
    if (delaySec <= 0) {
      void captureNow();
      return;
    }
    let left = delaySec;
    setCountdown(left);
    countdownTimerRef.current = window.setInterval(() => {
      left -= 1;
      if (cancelCountdownRef.current || left <= 0) {
        if (countdownTimerRef.current !== null) {
          clearInterval(countdownTimerRef.current);
          countdownTimerRef.current = null;
        }
        setCountdown(null);
        if (!cancelCountdownRef.current) void captureNow();
        return;
      }
      setCountdown(left);
    }, 1000);
  }, [captureNow]);

  const exitOverlay = useCallback(async () => {
    hideMagnifier();
    hoverRef.current = null;
    setLongShot(false);
    setOverlay(false);
    if (isTauri) {
      try {
        await invokeCmd("shot_overlay_end");
      } catch {
        /* 忽略 */
      }
    }
  }, [hideMagnifier]);

  // 全局快捷键 Ctrl+Alt+A
  const startCaptureRef = useRef(startCapture);
  startCaptureRef.current = startCapture;
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("snap://hotkey", () => {
        startCaptureRef.current(0);
      })
    ).then((u) => { unlisten = u; });
    return () => { if (unlisten) unlisten(); };
  }, []);

  /* ---------- 演示模式 ---------- */

  useEffect(() => {
    if (!isDemo) return;
    const img = new Image();
    img.src = "/shots/games.png";
    img.onload = () => {
      const w = img.naturalWidth, h = img.naturalHeight;
      setShot({ url: img.src, w, h, scale: 1, x: 0, y: 0, monitorName: "Games 示例" });
      setSel({ x: w * 0.14, y: h * 0.2, w: w * 0.55, h: h * 0.46 });
      setMarks([
        { tool: "rect", x1: w * 0.17, y1: h * 0.26, x2: w * 0.42, y2: h * 0.36, color: GOLD, size: 4 },
        { tool: "arrow", x1: w * 0.6, y1: h * 0.5, x2: w * 0.47, y2: h * 0.39, color: GOLD, size: 4 },
        { tool: "text", x1: w * 0.19, y1: h * 0.4, x2: w * 0.19, y2: h * 0.4, color: GOLD, size: 4, text: "这里要说明" },
      ]);
    };
  }, []);

  /* ---------- 坐标与交互 ---------- */

  const toImage = (e: React.MouseEvent): { x: number; y: number } => {
    const c = paintRef.current!;
    const r = c.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * c.width,
      y: ((e.clientY - r.top) / r.height) * c.height,
    };
  };

  const clampSel = (s: Sel): Sel => {
    const c = paintRef.current!;
    const x = Math.max(0, Math.min(c.width - 1, s.x));
    const y = Math.max(0, Math.min(c.height - 1, s.y));
    const w = Math.max(1, Math.min(c.width - x, s.w));
    const h = Math.max(1, Math.min(c.height - y, s.h));
    return { x, y, w, h };
  };

  const hitCorner = (p: { x: number; y: number }, s: Sel): string | null => {
    const c = paintRef.current!;
    const r = c.getBoundingClientRect();
    const tol = Math.max(6, (10 / r.width) * c.width);
    const cs: [string, number, number][] = [
      ["nw", s.x, s.y],
      ["ne", s.x + s.w, s.y],
      ["sw", s.x, s.y + s.h],
      ["se", s.x + s.w, s.y + s.h],
    ];
    for (const [k, cx, cy] of cs) {
      if (Math.abs(p.x - cx) <= tol && Math.abs(p.y - cy) <= tol) return k;
    }
    return null;
  };

  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || !shotRef.current) return;
    const p = toImage(e);
    hideMagnifier();
    const curSel = selRef.current;
    const t = toolRef.current;

    // 已有选区且处于框选工具：优先响应角点手柄与内部移动
    if (t === "select" && curSel) {
      const corner = hitCorner(p, curSel);
      if (corner) {
        dragRef.current = { mode: "resize", sx: p.x, sy: p.y, origSel: { ...curSel }, corner, moved: false };
        return;
      }
      const inside = p.x >= curSel.x && p.x <= curSel.x + curSel.w && p.y >= curSel.y && p.y <= curSel.y + curSel.h;
      if (inside) {
        dragRef.current = { mode: "move", sx: p.x, sy: p.y, origSel: { ...curSel }, moved: false };
        return;
      }
    }

    // 文字工具：在已有选区内的落点直接输入
    if (t === "text" && curSel) {
      const inside = p.x >= curSel.x && p.x <= curSel.x + curSel.w && p.y >= curSel.y && p.y <= curSel.y + curSel.h;
      if (inside) {
        const txt = window.prompt("输入文字");
        if (txt) {
          setMarks((prev) => [...prev, {
            tool: "text", x1: p.x, y1: p.y, x2: p.x, y2: p.y,
            color: colorRef.current, size: sizeRef.current, text: txt,
          }]);
        }
        return;
      }
    }

    // 标注工具且已有选区：开始画标注
    if (curSel && t !== "select") {
      dragRef.current = {
        mode: "draw",
        sx: p.x,
        sy: p.y,
        moved: false,
        mark: {
          tool: t, x1: p.x, y1: p.y, x2: p.x, y2: p.y,
          color: colorRef.current, size: sizeRef.current,
          pts: t === "pen" ? [{ x: p.x, y: p.y }] : undefined,
        },
      };
      return;
    }

    // 其余情况：开始框选（窗口悬停候选存在时，纯单击即选中该窗口）
    dragRef.current = {
      mode: "sel",
      sx: p.x,
      sy: p.y,
      moved: false,
      pendingWin: (!curSel && overlay && t === "select") ? hoverRef.current : null,
    };
  };

  const onMove = (e: React.MouseEvent) => {
    const d = dragRef.current;
    const s = shotRef.current;
    if (!s) return;
    const p = toImage(e);
    mouseRef.current = { x: p.x, y: p.y, cx: e.clientX, cy: e.clientY };

    if (!d) {
      if (overlay && !selRef.current) {
        drawMagnifier(p.x, p.y, e.clientX, e.clientY);
        const now = performance.now();
        const last = hoverLastRef.current;
        if (now - last.t > 60 && Math.hypot(e.clientX - last.x, e.clientY - last.y) > 3) {
          hoverLastRef.current = { t: now, x: e.clientX, y: e.clientY };
          void invokeCmd<HoverWin | null>("window_at_point", {
            sx: Math.round(s.x + p.x),
            sy: Math.round(s.y + p.y),
            monX: s.x,
            monY: s.y,
          }).then((hw) => {
            hoverRef.current = hw;
            scheduleDraw();
          }).catch(() => {});
        }
      } else {
        hideMagnifier();
      }
      scheduleDraw();
      return;
    }

    hideMagnifier();
    if (d.mode === "sel") {
      if (!d.moved && Math.hypot(p.x - d.sx, p.y - d.sy) < 5) return;
      d.moved = true;
      d.pendingWin = null;
      setSel({
        x: Math.min(d.sx, p.x),
        y: Math.min(d.sy, p.y),
        w: Math.abs(p.x - d.sx),
        h: Math.abs(p.y - d.sy),
      });
    } else if (d.mode === "move" && d.origSel) {
      d.moved = true;
      const dx = p.x - d.sx, dy = p.y - d.sy;
      setSel(clampSel({ ...d.origSel, x: d.origSel.x + dx, y: d.origSel.y + dy }));
    } else if (d.mode === "resize" && d.origSel && d.corner) {
      d.moved = true;
      const o = d.origSel;
      let l = o.x, t = o.y, r = o.x + o.w, b = o.y + o.h;
      if (d.corner.includes("w")) l = Math.min(p.x, r - 4);
      if (d.corner.includes("e")) r = Math.max(p.x, l + 4);
      if (d.corner.includes("n")) t = Math.min(p.y, b - 4);
      if (d.corner.includes("s")) b = Math.max(p.y, t + 4);
      l = Math.max(0, l); t = Math.max(0, t);
      r = Math.min(s.w, r); b = Math.min(s.h, b);
      setSel({ x: l, y: t, w: Math.max(4, r - l), h: Math.max(4, b - t) });
    } else if (d.mode === "draw" && d.mark) {
      d.moved = true;
      const m = d.mark;
      if (m.tool === "pen") m.pts!.push({ x: p.x, y: p.y });
      m.x2 = p.x;
      m.y2 = p.y;
      scheduleDraw();
    }
  };

  const onUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;

    if (d.mode === "sel") {
      if (!d.moved) {
        if (d.pendingWin) {
          setSel(clampSel({ ...d.pendingWin }));
          hoverRef.current = null;
          setTool("select");
        } else {
          setSel(null);
        }
      } else {
        setSel((s) => {
          if (!s || s.w < 4 || s.h < 4) return null;
          return {
            x: Math.round(s.x), y: Math.round(s.y),
            w: Math.round(s.w), h: Math.round(s.h),
          };
        });
      }
      scheduleDraw();
      return;
    }

    if (d.mode === "draw" && d.mark) {
      const m = d.mark;
      const big = m.tool === "pen" ? (m.pts?.length ?? 0) > 1 : Math.abs(m.x2 - m.x1) > 3 || Math.abs(m.y2 - m.y1) > 3;
      if (big) setMarks((prev) => [...prev, m]);
    }
  };

  /* ---------- 导出 ---------- */

  const renderResult = (): HTMLCanvasElement | null => {
    const img = imgRef.current;
    const s = selRef.current;
    if (!img || !s || s.w < 1 || s.h < 1) return null;
    const out = document.createElement("canvas");
    out.width = Math.round(s.w);
    out.height = Math.round(s.h);
    const ctx = out.getContext("2d")!;
    ctx.drawImage(img, s.x, s.y, s.w, s.h, 0, 0, out.width, out.height);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, out.width, out.height);
    ctx.clip();
    for (const m of marksRef.current) drawMark(ctx, img, m, s.x, s.y);
    ctx.restore();
    return out;
  };

  const canvasBytes = async (canvas: HTMLCanvasElement) => {
    const blob: Blob = await new Promise((res) => canvas.toBlob((b) => res(b!), "image/png"));
    return new Uint8Array(await blob.arrayBuffer());
  };

  const copy = useCallback(async () => {
    const canvas = renderResult();
    if (!canvas) { say("先框选一块区域", true); return false; }
    try {
      const bytes = await canvasBytes(canvas);
      if (isTauri) {
        const { writeImage } = await import("@tauri-apps/plugin-clipboard-manager");
        await writeImage(bytes);
      } else {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes]) })]);
      }
      say(`已复制 ${canvas.width}×${canvas.height}`);
      if (overlay) setTimeout(() => void exitOverlay(), 420);
      return true;
    } catch (e) {
      say(`复制失败：${String(e)}`, true);
      return false;
    }
  }, [overlay, exitOverlay, say]);

  const save = useCallback(async () => {
    const canvas = renderResult();
    if (!canvas) { say("先框选一块区域", true); return; }
    try {
      const b64 = canvas.toDataURL("image/png").split(",")[1];
      if (!isTauri) {
        const a = document.createElement("a");
        a.href = canvas.toDataURL("image/png");
        a.download = `snap-${Date.now()}.png`;
        a.click();
        return say("已下载");
      }
      const { save: saveDlg } = await import("@tauri-apps/plugin-dialog");
      const dir = await invokeCmd<string>("shot_dir");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const path = await saveDlg({
        defaultPath: `${dir}\\snap-${stamp}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!path) return;
      await invokeCmd("shot_save_b64", { pngB64: b64, path });
      say("已保存");
      if (overlay) setTimeout(() => void exitOverlay(), 420);
    } catch (e) {
      say(`保存失败：${String(e)}`, true);
    }
  }, [overlay, exitOverlay, say]);

  const pinShot = useCallback(async () => {
    const canvas = renderResult();
    if (!canvas) { say("先框选一块区域", true); return; }
    if (!isTauri) { say("贴图需在桌面应用中使用", true); return; }
    try {
      const b64 = canvas.toDataURL("image/png").split(",")[1];
      const s = selRef.current!;
      const c = paintRef.current!;
      const r = c.getBoundingClientRect();
      const pxLeft = window.screenX + (s.x / c.width) * r.width;
      const pxTop = window.screenY + (s.y / c.height) * r.height;
      await invokeCmd("pin_open", {
        pngB64: b64,
        width: canvas.width,
        height: canvas.height,
        scale: shotRef.current?.scale || 1,
        x: pxLeft,
        y: pxTop,
      });
      say("已钉在屏幕上");
      if (overlay) setTimeout(() => void exitOverlay(), 300);
    } catch (e) {
      say(`贴图失败：${String(e)}`, true);
    }
  }, [exitOverlay, say]);

  /* ---------- 滚动长截图 ---------- */

  const startLongShot = useCallback(async () => {
    const curSel = selRef.current;
    const s = shotRef.current;
    if (!curSel || !s) { say("先框选要滚动截图的区域", true); return; }
    if (curSel.w < 40 || curSel.h < 40) { say("选区太小，宽高需至少 40 像素", true); return; }
    if (!isTauri) { say("滚动长截图需在桌面应用中使用", true); return; }
    hideMagnifier();
    try {
      await invokeCmd("scroll_begin", {
        sx: Math.round(s.x + curSel.x),
        sy: Math.round(s.y + curSel.y),
        w: Math.round(curSel.w),
        h: Math.round(curSel.h),
      });
    } catch (e) {
      say(`长截图启动失败：${String(e)}`, true);
    }
  }, [hideMagnifier, say]);

  // 滚动会话完成：Rust 已恢复普通工作台窗口，这里拉取长图并载入编辑器
  useEffect(() => {
    if (!isTauri) return;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen("snap://scroll-ready", () => {
        void (async () => {
          try {
            const b64 = await invokeCmd<string>("scroll_take_result");
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
            const img = await new Promise<HTMLImageElement>((ok, err) => {
              const im = new Image();
              im.onload = () => ok(im);
              im.onerror = err;
              im.src = url;
            });
            setShot((prev) => {
              if (prev) URL.revokeObjectURL(prev.url);
              return { url, w: img.naturalWidth, h: img.naturalHeight, scale: prev?.scale || 1, x: 0, y: 0, monitorName: "滚动长截图" };
            });
            setMarks([]);
            setSel({ x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight });
            setTool("select");
            setLongShot(true);
            setOverlay(false);
            say(`长截图完成（${img.naturalWidth}×${img.naturalHeight}），可标注、复制或保存`);
          } catch (e) {
            say(`读取长图失败：${String(e)}`, true);
          }
        })();
      })
    ).then((u) => { unlisten = u; });
    return () => { if (unlisten) unlisten(); };
  }, [say]);

  const runOcr = useCallback(async () => {
    const canvas = renderResult();
    if (!canvas) { say("先框选要识别的区域", true); return; }
    if (!isTauri) { say("OCR 需在桌面应用中使用", true); return; }
    setOcrBusy(true);
    try {
      // Windows OCR 对图片边长有上限（约 2600px），超限先等比缩小
      const maxSide = Math.max(canvas.width, canvas.height);
      let target = canvas;
      if (maxSide > 2000) {
        const k = 2000 / maxSide;
        const c2 = document.createElement("canvas");
        c2.width = Math.round(canvas.width * k);
        c2.height = Math.round(canvas.height * k);
        c2.getContext("2d")!.drawImage(canvas, 0, 0, c2.width, c2.height);
        target = c2;
      }
      const b64 = target.toDataURL("image/png").split(",")[1];
      const res = await invokeCmd<{ text: string; lines: string[] }>("ocr_recognize", { pngB64: b64 });
      setOcr(res);
    } catch (e) {
      say(`OCR 失败：${String(e)}`, true);
    } finally {
      setOcrBusy(false);
    }
  }, [say]);

  /* ---------- 二维码识别（纯前端本地解码，离线零上传） ---------- */

  const runQr = useCallback(() => {
    const img = imgRef.current;
    const s = selRef.current;
    if (!img || !s || s.w < 8 || s.h < 8) { say("先框选包含二维码的区域", true); return; }
    setQrBusy(true);
    // 让「扫码中…」先渲染一帧再做同步像素解码
    setTimeout(() => {
      try {
        // 取原始截图选区像素（不带标注，避免标注线盖住二维码）
        const w = Math.max(1, Math.round(s.w));
        const h = Math.max(1, Math.round(s.h));
        const c = document.createElement("canvas");
        c.width = w; c.height = h;
        const ctx = c.getContext("2d")!;
        ctx.drawImage(img, s.x, s.y, s.w, s.h, 0, 0, w, h);
        const pixels = ctx.getImageData(0, 0, w, h);
        const found = decodeQrFromRgba(pixels.data, w, h);
        if (found !== null) {
          setQrResult(found);
        } else {
          say("没识别到二维码，试试把选区缩小到二维码附近再扫", true);
        }
      } catch (e) {
        say(`扫码失败：${String(e)}`, true);
      } finally {
        setQrBusy(false);
      }
    }, 40);
  }, [say]);

  const copyQrText = useCallback(async () => {
    if (qrResult === null) return;
    try {
      if (isTauri) {
        const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
        await writeText(qrResult);
      } else {
        await navigator.clipboard.writeText(qrResult);
      }
      setQrResult(null);
      say("二维码内容已复制");
    } catch {
      say("复制失败，可手动选中文字复制", true);
    }
  }, [qrResult, say]);

  /* ---------- 拼接与分割弹窗 ---------- */

  const openImgTool = useCallback((tab: "stitch" | "split") => {
    let initial: { url: string; w: number; h: number } | null = null;
    const s = selRef.current, img = imgRef.current;
    if (s && img && s.w >= 1 && s.h >= 1) {
      const w = Math.round(s.w), h = Math.round(s.h);
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, s.x, s.y, s.w, s.h, 0, 0, w, h);
        initial = { url: c.toDataURL("image/png"), w, h };
      }
    }
    setImgTool({ tab, initial });
  }, []);

  const handleImgToolToEditor = useCallback(async (dataUrl: string, w: number, h: number) => {
    setImgTool(null);
    try {
      if (overlay && isTauri) {
        // 从全屏覆盖层进入：用后端恢复正常工作台窗口几何并取消最小化（窗口操作失败不影响图片载入）
        await invokeCmd("shot_overlay_end").catch(() => {});
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          await getCurrentWindow().unminimize();
          await getCurrentWindow().setFocus();
        } catch {
          /* 忽略窗口激活细节异常 */
        }
      }
      setOverlay(false);
      setMarks([]);
      setSel({ x: 0, y: 0, w, h });
      setTool("select");
      setLongShot(h > w * 2 && h > 900);
      setShot((prev) => ({ url: dataUrl, w, h, scale: prev?.scale || 1, x: 0, y: 0, monitorName: "拼接合成" }));
      say(`已载入图片（${w}×${h}），可继续标注或导出`);
    } catch (e) {
      say(`载入编辑器失败：${String(e)}`, true);
    }
  }, [overlay, say]);

  /* ---------- 快捷键 ---------- */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 拼接/分割弹窗打开时：只处理 Esc 关闭，其余交互交给弹窗内控件
      if (imgTool) {
        if (e.key === "Escape") { e.preventDefault(); setImgTool(null); }
        return;
      }
      // 二维码弹窗打开时：Esc 关闭、Enter 复制，其余按键（含 Ctrl+C）交给原生文本框
      if (qrResult !== null) {
        if (e.key === "Escape") { e.preventDefault(); setQrResult(null); }
        else if (e.key === "Enter") { e.preventDefault(); void copyQrText(); }
        return;
      }
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT") {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (ocr) { setOcr(null); return; }
        if (countdown !== null) {
          cancelCountdownRef.current = true;
          if (countdownTimerRef.current !== null) {
            clearInterval(countdownTimerRef.current);
            countdownTimerRef.current = null;
          }
          setCountdown(null);
          return;
        }
        if (overlay) void exitOverlay();
        else { setSel(null); setMarks([]); }
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === "c") { e.preventDefault(); void copy(); }
        else if (k === "s") { e.preventDefault(); void save(); }
        else if (k === "z" && !e.shiftKey) { e.preventDefault(); setMarks((m) => m.slice(0, -1)); }
        return;
      }
      if (e.key === "Enter" && selRef.current && !ocr) {
        e.preventDefault();
        void copy();
        return;
      }
      if (selRef.current && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const s = selRef.current;
        const nx = s.x + (e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0);
        const ny = s.y + (e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0);
        setSel(clampSel({ ...s, x: nx, y: ny }));
        return;
      }
      const hit = TOOLS.find((t) => t.key.toLowerCase() === e.key.toLowerCase());
      if (hit && shotRef.current) setTool(hit.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [copy, save, ocr, overlay, countdown, exitOverlay, qrResult, copyQrText, imgTool]);

  /* ---------- 渲染 ---------- */

  const barContent = (
    <>
      {TOOLS.map((t) => (
        <button
          key={t.id}
          className={`tool${tool === t.id ? " on" : ""}`}
          onClick={() => setTool(t.id)}
          disabled={!shot}
          title={`${t.label} (${t.key})`}
        >
          <span>{t.label}</span>
        </button>
      ))}
      <div className="dock-sep" />
      <div className="swatches" onMouseDown={(e) => e.stopPropagation()}>
        {COLORS.map((c) => (
          <button
            key={c}
            className={`sw${color === c ? " on" : ""}`}
            style={{ background: c }}
            title={`颜色 ${c}`}
            onClick={() => setColor(c)}
          />
        ))}
      </div>
      <div className="widths">
        {WIDTHS.map((w) => (
          <button key={w} className={`wb${size === w ? " on" : ""}`} onClick={() => setSize(w)} title={`线宽 ${w}`}>
            <i style={{ height: Math.max(2, w / 2) }} />
          </button>
        ))}
      </div>
      <button className="tool" onClick={() => setMarks((m) => m.slice(0, -1))} disabled={!marks.length} title="撤销 (Ctrl+Z)">
        <span>撤销</span>
      </button>
    </>
  );

  const actButtons = (
    <>
      <button className="act" onClick={() => void pinShot()} disabled={!sel} title="贴图：钉在屏幕上">贴图</button>
      <button className="act" onClick={() => void startLongShot()} disabled={!sel || !overlay} title="滚动长截图：锁定当前选区，自动滚动拼接网页或长文（也可手动滚轮）">
        长截图
      </button>
      <button className="act" onClick={() => runQr()} disabled={!sel || qrBusy} title="离线识别选区内的二维码（纯本地计算，不上传图片）">
        {qrBusy ? "扫码中…" : "扫码"}
      </button>
      {overlay && (
        <button className="act" onClick={() => openImgTool("stitch")} title="拼接多张图片或分割当前长图（本地离线处理）">拼接</button>
      )}
      <button className="act" onClick={() => void runOcr()} disabled={!sel || ocrBusy} title="本地 OCR 识别选区文字">
        {ocrBusy ? "识别中…" : "识字"}
      </button>
      <button className="act" onClick={() => void copy()} disabled={!sel} title="复制到剪贴板 (Ctrl+C，或按 Enter)">复制</button>
      <button className="act primary" onClick={() => void save()} disabled={!sel} title="保存 PNG (Ctrl+S)">保存</button>
    </>
  );

  // 悬浮工具条位置（仅在全屏选区模式且已框选时出现，避开屏幕底边）
  const floatPos = (() => {
    if (!overlay || !sel || !paintRef.current) return null;
    const r = paintRef.current.getBoundingClientRect();
    const lx = (sel.x / (shot?.w || 1)) * r.width + r.left;
    const ly = (sel.y / (shot?.h || 1)) * r.height + r.top;
    const lh = (sel.h / (shot?.h || 1)) * r.height;
    const top = ly + lh + 64 > window.innerHeight - 8 ? Math.max(8, ly - 66) : ly + lh + 10;
    return { left: Math.max(8, Math.min(window.innerWidth - 1000, lx)), top };
  })();

  return (
    <div className={`app${overlay ? " overlay-mode" : ""}${longShot && !overlay ? " long-shot" : ""}`}>
      {!overlay && (
        <header
          className="topbar"
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            const el = e.target as HTMLElement;
            if (el.closest("button, input, a, .pref-group")) return;
            void winAction("drag");
          }}
          onDoubleClick={(e) => {
            const el = e.target as HTMLElement;
            if (el.closest("button, input, a, .pref-group")) return;
            void winAction("maximize");
          }}
        >
          <div className="brand"><i />SHADOWMOON <small>SNAP</small></div>

          <button className="icon-btn" onClick={() => startCapture(0)} disabled={busy || countdown !== null}>
            {busy ? "截取中…" : "截屏 (Ctrl+Alt+A)"}
          </button>
          <button
            className={`icon-btn${DELAYS[delayIdx] > 0 ? " on" : ""}`}
            title="延时截图：到点自动抓屏，避免鼠标悬停干扰"
            onClick={() => setDelayIdx((i) => (i + 1) % DELAYS.length)}
          >
            {DELAYS[delayIdx] > 0 ? `延时 ${DELAYS[delayIdx]}s` : "延时：关"}
          </button>
          {DELAYS[delayIdx] > 0 && (
            <button className="icon-btn" onClick={() => startCapture(DELAYS[delayIdx])}>开始倒计时</button>
          )}
          <button
            className="icon-btn"
            onClick={() => { setSel(null); setMarks([]); }}
            disabled={!sel && marks.length === 0}
          >
            重选
          </button>
          <button className="icon-btn" onClick={() => openImgTool("stitch")} title="拼接多张图片或分割长图（本地离线处理）">拼接/分割</button>

          <div className="spacer" />
          <span className="ver-tag">v0.3.3</span>
          <PreferenceControls />

          <div className="win-controls">
            <button className="wc" aria-label="最小化" onClick={() => void winAction("minimize")}>
              <svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 5h6" stroke="currentColor" strokeWidth="1.2" /></svg>
            </button>
            <button className="wc" aria-label="最大化" onClick={() => void winAction("maximize")}>
              <svg width="10" height="10" viewBox="0 0 10 10"><rect x="2" y="2" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
            </button>
            <button className="wc close" aria-label="关闭" onClick={() => void winAction("close")}>
              <svg width="10" height="10" viewBox="0 0 10 10"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" stroke="currentColor" strokeWidth="1.2" /></svg>
            </button>
          </div>
        </header>
      )}

      <main className="stage">
        {!shot && (
          <div className="stage-empty">
            <p>框住一块，讲清楚它。<br />支持窗口识别、滚动长截图、离线扫码、图片拼接分割与本地识字。</p>
            <button className="big-btn" onClick={() => startCapture(DELAYS[delayIdx])} disabled={busy}>
              {busy ? "正在准备…" : "立即截屏"}
            </button>
            <small className="hint-line">快捷键 Ctrl+Alt+A 随时截屏 · 鼠标在哪块屏就截哪块</small>
          </div>
        )}

        {shot && (
          <div className="canvas-wrap" onMouseLeave={() => { dragRef.current = null; hideMagnifier(); }}>
            <img
              ref={imgRef}
              src={shot.url}
              alt=""
              draggable={false}
              onLoad={() => scheduleDraw()}
            />
            <canvas
              ref={paintRef}
              className="paint"
              onMouseDown={onDown}
              onMouseMove={onMove}
              onMouseUp={onUp}
            />
          </div>
        )}

        {sel && (
          <div className="size-badge" style={
            overlay && paintRef.current ? (() => {
              const r = paintRef.current.getBoundingClientRect();
              const lx = (sel.x / (shot?.w || 1)) * r.width + r.left;
              const ly = (sel.y / (shot?.h || 1)) * r.height + r.top;
              return { left: Math.max(4, lx), top: Math.max(4, ly - 26) };
            })() : { left: 22, top: 6 }
          }>
            {Math.round(sel.w)} × {Math.round(sel.h)}
          </div>
        )}

        {/* 悬浮提示：未框选时的操作引导 */}
        {overlay && !sel && (
          <div className="overlay-tip">
            单击窗口直接选中 · 拖拽自由框选 · Esc 取消
          </div>
        )}

        {/* 全屏模式悬浮工具条 */}
        {overlay && floatPos && (
          <div className="float-bar" style={floatPos} onMouseDown={(e) => e.stopPropagation()}>
            <div className="fb-row">{barContent}</div>
            <div className="fb-row actions">{actButtons}<button className="act" onClick={() => void exitOverlay()}>取消</button></div>
          </div>
        )}

        {countdown !== null && (
          <div className="countdown-box">
            <b>{countdown}</b>
            <span>秒后截屏 · Esc 取消</span>
          </div>
        )}
      </main>

      {!overlay && (
        <footer className="dock">
          {barContent}
          <div className="spacer" />
          {actButtons}
        </footer>
      )}

      {/* 放大镜 */}
      <div className="mag-wrap" ref={magWrapRef} style={{ display: "none" }}>
        <canvas ref={magCanvasRef} />
      </div>

      {/* OCR 结果弹窗 */}
      {ocr && (
        <div className="ocr-mask" onClick={() => setOcr(null)}>
          <div className="ocr-card" onClick={(e) => e.stopPropagation()}>
            <div className="ocr-head">
              <span>识别结果 · {ocr.lines.length} 行</span>
              <button className="icon-btn" onClick={() => setOcr(null)}>关闭</button>
            </div>
            {ocr.text ? (
              <textarea defaultValue={ocr.text} readOnly />
            ) : (
              <div className="ocr-empty">这一区域没识别出文字。</div>
            )}
            <div className="ocr-foot">
              <button
                className="act primary"
                onClick={async () => {
                  try {
                    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
                    await writeText(ocr.text);
                    say("识别文本已复制");
                    setOcr(null);
                  } catch {
                    say("复制失败", true);
                  }
                }}
              >复制文本</button>
            </div>
          </div>
        </div>
      )}

      {/* 二维码识别结果弹窗 */}
      {qrResult !== null && (
        <div className="ocr-mask" onClick={() => setQrResult(null)}>
          <div className="ocr-card" onClick={(e) => e.stopPropagation()}>
            <div className="ocr-head">
              <span>二维码识别结果 · {qrResult.length} 字符</span>
              <button className="icon-btn" onClick={() => setQrResult(null)}>关闭</button>
            </div>
            <textarea defaultValue={qrResult} readOnly autoFocus onFocus={(e) => e.currentTarget.select()} />
            <div className="ocr-foot qr-foot">
              <span className="qr-tip">{/^https?:\/\//i.test(qrResult) ? "识别到链接，请确认可信后再打开" : "本地离线解码 · 未上传图片"}</span>
              <div className="qr-actions">
                <button className="act" onClick={() => setQrResult(null)}>取消</button>
                <button className="act primary" onClick={() => void copyQrText()}>一键复制 (Enter)</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 图片拼接与分割弹窗 */}
      {imgTool && (
        <ImgToolModal
          initialTab={imgTool.tab}
          initialImage={imgTool.initial}
          onLoadToEditor={(url, w, h) => void handleImgToolToEditor(url, w, h)}
          onClose={() => setImgTool(null)}
          onToast={say}
        />
      )}

      {toast && <div className={`toast${toast.bad ? " bad" : ""}`}>{toast.text}</div>}
    </div>
  );
}

export default function App() {
  if (isPinWindow) return <PinView />;
  if (isScrollWindow) return <ScrollBarView />;
  return <MainApp />;
}
