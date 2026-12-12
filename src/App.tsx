import { useCallback, useEffect, useRef, useState } from "react";
import { PreferenceControls } from "./lib/i18n";

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

type Tool = "select" | "rect" | "ellipse" | "arrow" | "pen" | "highlighter" | "mosaic" | "text";

interface Shot {
  url: string;
  w: number; // 图片自然像素
  h: number;
  scale: number; // 显示器缩放
}

interface Sel {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 一条标注。坐标一律用图片自然像素，导出时无需换算。 */
interface Mark {
  tool: Tool;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  size: number;
  text?: string;
  /** 画笔是一条折线 */
  pts?: { x: number; y: number }[];
}

const GOLD = "#f3c34a";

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

const winAction = async (action: "minimize" | "maximize" | "close" | "drag") => {
  if (!isTauri) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (action === "minimize") await invoke("win_minimize");
    else if (action === "close") await invoke("win_close");
    else if (action === "drag") await invoke("win_start_drag");
    else await invoke("win_toggle_maximize");
  } catch {
    /* 预览模式忽略 */
  }
};

export default function App() {
  const [shot, setShot] = useState<Shot | null>(null);
  const [sel, setSel] = useState<Sel | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [tool, setTool] = useState<Tool>("select");
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; bad?: boolean } | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const paintRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{
    mode: "sel" | "draw";
    sx: number;
    sy: number;
    mark?: Mark;
  } | null>(null);

  const say = useCallback((text: string, bad = false) => {
    setToast({ text, bad });
    setTimeout(() => setToast(null), 2200);
  }, []);

  /* ---------- 截图 ---------- */

  const capture = useCallback(async () => {
    if (!isTauri) {
      say("预览模式：截屏仅在桌面外壳可用", true);
      return;
    }
    setBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const res = await invoke<{ png: number[]; width: number; height: number; scale: number }>(
        "shot_capture"
      );
      const bytes = new Uint8Array(res.png);
      const blob = new Blob([bytes], { type: "image/png" });
      const url = URL.createObjectURL(blob);

      setShot((prev) => {
        if (prev) URL.revokeObjectURL(prev.url);
        return { url, w: res.width, h: res.height, scale: res.scale };
      });
      setSel(null);
      setMarks([]);
    } catch (e) {
      say(`截屏失败：${String(e)}`, true);
    } finally {
      setBusy(false);
    }
  }, [say]);

  /* ---------- 坐标 ---------- */

  /** 屏幕坐标 → 图片自然像素 */
  const toImage = (e: React.MouseEvent): { x: number; y: number } => {
    const c = paintRef.current!;
    const r = c.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * c.width,
      y: ((e.clientY - r.top) / r.height) * c.height,
    };
  };

  /* ---------- 绘制 ---------- */

  const stroke = (ctx: CanvasRenderingContext2D, m: Mark, dx = 0, dy = 0) => {
    ctx.strokeStyle = m.color;
    ctx.fillStyle = m.color;
    ctx.lineWidth = m.size;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (m.tool === "rect") {
      ctx.strokeRect(m.x1 + dx, m.y1 + dy, m.x2 - m.x1, m.y2 - m.y1);
    } else if (m.tool === "ellipse") {
      const cx = (m.x1 + m.x2) / 2 + dx;
      const cy = (m.y1 + m.y2) / 2 + dy;
      const rx = Math.abs(m.x2 - m.x1) / 2;
      const ry = Math.abs(m.y2 - m.y1) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (m.tool === "arrow") {
      const x1 = m.x1 + dx;
      const y1 = m.y1 + dy;
      const x2 = m.x2 + dx;
      const y2 = m.y2 + dy;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      // 箭头：两段短斜线，角度固定 26°，比三角更不挑方向
      const a = Math.atan2(y2 - y1, x2 - x1);
      const len = Math.max(10, m.size * 4);
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - len * Math.cos(a - 0.46), y2 - len * Math.sin(a - 0.46));
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - len * Math.cos(a + 0.46), y2 - len * Math.sin(a + 0.46));
      ctx.stroke();
    } else if (m.tool === "pen" && m.pts?.length) {
      ctx.beginPath();
      m.pts.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x + dx, p.y + dy);
        else ctx.lineTo(p.x + dx, p.y + dy);
      });
      ctx.stroke();
    } else if (m.tool === "highlighter") {
      ctx.globalAlpha = 0.34;
      ctx.lineWidth = m.size * 3;
      ctx.strokeRect(m.x1 + dx, m.y1 + dy, m.x2 - m.x1, m.y2 - m.y1);
      ctx.globalAlpha = 1;
    } else if (m.tool === "text" && m.text) {
      ctx.font = `${m.size * 4}px "MiSans", "PingFang SC", sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillText(m.text, m.x1 + dx, m.y1 + dy);
    }
  };

  /** 马赛克：把源图的一块区域缩小再放大（像素化），只作用在选定区域内 */
  const mosaic = (
    ctx: CanvasRenderingContext2D,
    img: HTMLImageElement,
    x: number,
    y: number,
    w: number,
    h: number,
    dx = 0,
    dy = 0
  ) => {
    if (w < 2 || h < 2) return;
    const cell = Math.max(6, Math.round(Math.min(w, h) / 14));
    const tmp = document.createElement("canvas");
    tmp.width = Math.max(1, Math.round(w / cell));
    tmp.height = Math.max(1, Math.round(h / cell));
    const tc = tmp.getContext("2d")!;
    tc.drawImage(img, x, y, w, h, 0, 0, tmp.width, tmp.height);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x + dx, y + dy, w, h);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, tmp.width, tmp.height, x + dx, y + dy, w, h);
    ctx.restore();
  };

  const draw = useCallback(() => {
    const c = paintRef.current;
    const img = imgRef.current;
    if (!c || !img || !shot) return;

    // canvas 尺寸必须等于图片自然像素，标注坐标才能直接复用。
    // 放在这里兜底：img.onLoad 有时早于 shot 状态更新，尺寸会停在默认的 300×150，
    // 那时画的遮罩和选区都在错的坐标系里（选区外不会变暗就是这个原因）。
    if (c.width !== shot.w || c.height !== shot.h) {
      c.width = shot.w;
      c.height = shot.h;
    }

    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, c.width, c.height);

    // 遮罩：先把整屏压暗，再把选区挖出来
    ctx.fillStyle = "rgba(5, 5, 5, 0.58)";
    ctx.fillRect(0, 0, c.width, c.height);

    if (sel) {
      ctx.clearRect(sel.x, sel.y, sel.w, sel.h);

      // 选区外的标注不画（避免遮罩层上看不见的标记导出到图外）
      for (const m of marks) {
        if (m.tool === "mosaic") {
          mosaic(ctx, img, Math.min(m.x1, m.x2), Math.min(m.y1, m.y2),
                 Math.abs(m.x2 - m.x1), Math.abs(m.y2 - m.y1));
        } else {
          stroke(ctx, m);
        }
      }

      // 选区框：1px 金色 + 四角短标记
      const dpr = 1;
      ctx.strokeStyle = GOLD;
      ctx.lineWidth = 2 / dpr;
      ctx.strokeRect(sel.x, sel.y, sel.w, sel.h);

      ctx.fillStyle = GOLD;
      const s = 2;
      ctx.fillRect(sel.x, sel.y, s, s);
      ctx.fillRect(sel.x + sel.w - s, sel.y, s, s);
      ctx.fillRect(sel.x, sel.y + sel.h - s, s, s);
      ctx.fillRect(sel.x + sel.w - s, sel.y + sel.h - s, s, s);
    }
  }, [sel, marks, shot]);

  useEffect(() => { draw(); }, [draw]);

  /* ---------- 交互 ---------- */

  const onDown = (e: React.MouseEvent) => {
    if (!shot) return;
    const p = toImage(e);
    const inside = sel && p.x >= sel.x && p.x <= sel.x + sel.w && p.y >= sel.y && p.y <= sel.y + sel.h;

    if (!sel || !inside || tool === "select") {
      // 重新框选
      dragRef.current = { mode: "sel", sx: p.x, sy: p.y };
      setSel({ x: p.x, y: p.y, w: 0, h: 0 });
      return;
    }

    if (tool === "text") {
      const text = window.prompt("输入文字");
      if (text) {
        setMarks((m) => [...m, {
          tool: "text", x1: p.x, y1: p.y, x2: p.x, y2: p.y,
          color: GOLD, size: 6, text,
        }]);
      }
      return;
    }

    dragRef.current = {
      mode: "draw",
      sx: p.x,
      sy: p.y,
      mark: {
        tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y,
        color: GOLD, size: 4,
        pts: tool === "pen" ? [{ x: p.x, y: p.y }] : undefined,
      },
    };
  };

  const onMove = (e: React.MouseEvent) => {
    const d = dragRef.current;
    if (!d || !shot) return;
    const p = toImage(e);

    if (d.mode === "sel") {
      setSel({
        x: Math.min(d.sx, p.x),
        y: Math.min(d.sy, p.y),
        w: Math.abs(p.x - d.sx),
        h: Math.abs(p.y - d.sy),
      });
    } else if (d.mark) {
      const m = d.mark;
      if (m.tool === "pen") {
        m.pts!.push({ x: p.x, y: p.y });
        m.x2 = p.x;
        m.y2 = p.y;
      } else {
        m.x2 = p.x;
        m.y2 = p.y;
      }
      draw();
      // 拖动中的这一笔还没进 marks，单独描一遍
      const c = paintRef.current!;
      const ctx = c.getContext("2d")!;
      if (m.tool === "mosaic" && imgRef.current) {
        mosaic(ctx, imgRef.current, Math.min(m.x1, m.x2), Math.min(m.y1, m.y2),
               Math.abs(m.x2 - m.x1), Math.abs(m.y2 - m.y1));
      } else {
        stroke(ctx, m);
      }
    }
  };

  const onUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;

    if (d.mode === "sel") {
      setSel((s) => {
        if (!s) return s;
        // 太小的框当误触，清掉
        if (s.w < 6 || s.h < 6) return null;
        return s;
      });
      return;
    }

    if (d.mark) {
      const m = d.mark;
      const big = Math.abs(m.x2 - m.x1) > 3 || Math.abs(m.y2 - m.y1) > 3;
      if (big) setMarks((prev) => [...prev, m]);
    }
  };

  /* ---------- 导出 ---------- */

  const renderResult = (): HTMLCanvasElement | null => {
    const img = imgRef.current;
    if (!img || !sel || sel.w < 1 || sel.h < 1) return null;

    const out = document.createElement("canvas");
    out.width = Math.round(sel.w);
    out.height = Math.round(sel.h);
    const ctx = out.getContext("2d")!;

    ctx.drawImage(img, sel.x, sel.y, sel.w, sel.h, 0, 0, out.width, out.height);

    for (const m of marks) {
      if (m.tool === "mosaic") {
        mosaic(ctx, img, Math.min(m.x1, m.x2), Math.min(m.y1, m.y2),
               Math.abs(m.x2 - m.x1), Math.abs(m.y2 - m.y1), -sel.x, -sel.y);
      } else {
        stroke(ctx, m, -sel.x, -sel.y);
      }
    }
    return out;
  };

  const toBytes = async (canvas: HTMLCanvasElement) => {
    const blob: Blob = await new Promise((res) => canvas.toBlob((b) => res(b!), "image/png"));
    return new Uint8Array(await blob.arrayBuffer());
  };

  const copy = async () => {
    const canvas = renderResult();
    if (!canvas) return say("先框选一块区域", true);
    try {
      const bytes = await toBytes(canvas);
      if (isTauri) {
        const { writeImage } = await import("@tauri-apps/plugin-clipboard-manager");
        await writeImage(bytes);
      } else {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes]) })]);
      }
      say(`已复制 ${canvas.width}×${canvas.height}`);
    } catch (e) {
      say(`复制失败：${String(e)}`, true);
    }
  };

  const save = async () => {
    const canvas = renderResult();
    if (!canvas) return say("先框选一块区域", true);
    try {
      const bytes = await toBytes(canvas);
      if (!isTauri) {
        const a = document.createElement("a");
        a.href = canvas.toDataURL("image/png");
        a.download = `snap-${Date.now()}.png`;
        a.click();
        return say("已下载");
      }
      const { save } = await import("@tauri-apps/plugin-dialog");
      const { invoke } = await import("@tauri-apps/api/core");
      const dir = await invoke<string>("shot_dir");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const path = await save({
        defaultPath: `${dir}\\snap-${stamp}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!path) return;
      await invoke("shot_save", { png: Array.from(bytes), path });
      say("已保存");
    } catch (e) {
      say(`保存失败：${String(e)}`, true);
    }
  };

  /* ---------- 演示模式（官网介绍页配图用）---------- */

  useEffect(() => {
    if (new URLSearchParams(location.search).get("demo") !== "1") return;
    const img = new Image();
    img.src = "/shots/games.png";
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      setShot({ url: img.src, w, h, scale: 1 });
      // 预设一块选区 + 三条标注，看起来像「刚画完准备发」
      setSel({ x: w * 0.14, y: h * 0.2, w: w * 0.55, h: h * 0.46 });
      setMarks([
        { tool: "rect", x1: w * 0.17, y1: h * 0.26, x2: w * 0.42, y2: h * 0.36, color: GOLD, size: 4 },
        { tool: "arrow", x1: w * 0.6, y1: h * 0.5, x2: w * 0.47, y2: h * 0.39, color: GOLD, size: 4 },
        { tool: "text", x1: w * 0.19, y1: h * 0.4, x2: w * 0.19, y2: h * 0.4, color: GOLD, size: 4, text: "这里要说明" },
      ]);
    };
  }, []);

  /* ---------- 快捷键 ---------- */

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement) return;
      if (e.key === "Escape") { setSel(null); setMarks([]); }
      if (e.metaKey || e.ctrlKey) {
        if (e.key === "c") { e.preventDefault(); void copy(); }
        if (e.key === "s") { e.preventDefault(); void save(); }
        return;
      }
      const hit = TOOLS.find((t) => t.key.toLowerCase() === e.key.toLowerCase());
      if (hit) setTool(hit.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /* ---------- 渲染 ---------- */

  return (
    <div className="app">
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

        <button className="icon-btn" onClick={() => void capture()} disabled={busy}>
          {busy ? "截取中…" : "重新截屏"}
        </button>
        <button
          className="icon-btn"
          onClick={() => { setSel(null); setMarks([]); }}
          disabled={!sel && marks.length === 0}
        >
          重选
        </button>

        <div className="spacer" />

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

      <main className="stage">
        {!shot && (
          <div className="stage-empty">
            <p>截图、标注、复制。<br />框选一块，说明白它。</p>
            <button className="big-btn" onClick={() => void capture()}>截取屏幕</button>
          </div>
        )}

        {shot && (
          <div className="canvas-wrap">
            <img
              ref={imgRef}
              src={shot.url}
              alt=""
              onLoad={() => {
                const c = paintRef.current;
                if (c) { c.width = shot.w; c.height = shot.h; draw(); }
              }}
            />
            <canvas
              ref={paintRef}
              className="paint"
              onMouseDown={onDown}
              onMouseMove={onMove}
              onMouseUp={onUp}
              onMouseLeave={onUp}
            />
          </div>
        )}

        {sel && (
          <div className="size-badge" style={{ left: 22, top: 6 }}>
            {Math.round(sel.w)} × {Math.round(sel.h)}
          </div>
        )}
      </main>

      <footer className="dock">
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
        <div className="spacer" />

        <button className="act" onClick={() => void copy()} disabled={!sel}>复制</button>
        <button className="act primary" onClick={() => void save()} disabled={!sel}>保存</button>
      </footer>

      {toast && <div className={`toast${toast.bad ? " bad" : ""}`}>{toast.text}</div>}
    </div>
  );
}
