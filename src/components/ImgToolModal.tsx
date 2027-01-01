import { useEffect, useMemo, useRef, useState } from "react";
import { computeSlices, computeStitchLayout, type StitchDir, type StitchFit } from "../lib/imgtool";

const isTauri = typeof window !== "undefined" && ("__TAURI_INTERNALS__" in window || "__TAURI__" in window);

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

interface ImgItem {
  id: string;
  label: string;
  url: string;
  img: HTMLImageElement;
  w: number;
  h: number;
}

export interface ImgToolProps {
  initialTab: "stitch" | "split";
  initialImage: { url: string; w: number; h: number } | null;
  onLoadToEditor: (dataUrl: string, w: number, h: number) => void;
  onClose: () => void;
  onToast: (text: string, bad?: boolean) => void;
}

function loadImg(url: string, label: string): Promise<ImgItem> {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      label, url, img: im, w: im.naturalWidth || im.width, h: im.naturalHeight || im.height,
    });
    im.onerror = () => reject(new Error(`无法解析图片：${label}`));
    im.src = url;
  });
}

function b64ToObjectUrl(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
}

function SliceThumb({ item, y, h, index }: { item: ImgItem; y: number; h: number; index: number }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const tw = 132;
  const th = Math.max(14, Math.min(120, Math.round((h * tw) / item.w)));
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#1a1a20";
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(item.img, 0, y, item.w, h, 0, 0, tw, th);
  }, [item, y, h, th]);
  return (
    <div className="it-slice">
      <canvas ref={ref} width={tw} height={th} />
      <div>{String(index + 1).padStart(2, "0")} · {item.w}×{h}</div>
    </div>
  );
}

export function ImgToolModal({ initialTab, initialImage, onLoadToEditor, onClose, onToast }: ImgToolProps) {
  const [tab, setTab] = useState<"stitch" | "split">(initialTab);
  const [entries, setEntries] = useState<ImgItem[]>([]);
  const [busy, setBusy] = useState(false);

  // 拼接参数
  const [dir, setDir] = useState<StitchDir>("vertical");
  const [fit, setFit] = useState<StitchFit>("first");
  const [gap, setGap] = useState(0);
  const [bg, setBg] = useState("#ffffff");

  // 分割参数
  const [splitId, setSplitId] = useState<string | null>(null);
  const [sliceMode, setSliceMode] = useState<"count" | "height">("count");
  const [sliceVal, setSliceVal] = useState(3);

  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const ownedUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    let alive = true;
    if (initialImage) {
      loadImg(initialImage.url, "当前选区").then((it) => {
        if (!alive) return;
        setEntries([it]);
        setSplitId(it.id);
      }).catch((e) => onToast(String(e.message || e), true));
    }
    return () => {
      alive = false;
      ownedUrlsRef.current.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* 忽略 */ } });
      ownedUrlsRef.current = [];
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const stitchLayout = useMemo(
    () => computeStitchLayout(entries.map((e) => ({ w: e.w, h: e.h })), dir, gap, fit),
    [entries, dir, gap, fit]
  );

  useEffect(() => {
    const c = previewRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    if (!entries.length || stitchLayout.width <= 0 || stitchLayout.height <= 0) {
      c.width = 320; c.height = 120;
      ctx.fillStyle = "#141418"; ctx.fillRect(0, 0, 320, 120);
      ctx.fillStyle = "#777"; ctx.font = "13px sans-serif"; ctx.textAlign = "center";
      ctx.fillText("添加至少一张图片即可预览拼接效果", 160, 62);
      return;
    }
    const k = Math.min(1, 560 / stitchLayout.width, 330 / stitchLayout.height);
    c.width = Math.max(1, Math.round(stitchLayout.width * k));
    c.height = Math.max(1, Math.round(stitchLayout.height * k));
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, c.width, c.height);
    entries.forEach((it, i) => {
      const r = stitchLayout.rects[i];
      if (r) ctx.drawImage(it.img, 0, 0, it.w, it.h, r.x * k, r.y * k, r.w * k, r.h * k);
    });
  }, [entries, stitchLayout, bg]);

  useEffect(() => {
    if (!splitId || !entries.some((e) => e.id === splitId)) {
      setSplitId(entries[0]?.id || null);
    }
  }, [entries, splitId]);

  const splitSource = useMemo(
    () => entries.find((e) => e.id === splitId) || entries[0] || null,
    [entries, splitId]
  );
  const slices = useMemo(
    () => (splitSource ? computeSlices(splitSource.h, sliceMode, sliceVal) : []),
    [splitSource, sliceMode, sliceVal]
  );

  const addFromPaths = async (paths: string[]) => {
    if (!paths.length) return;
    setBusy(true);
    try {
      const b64List = await call<string[]>("read_image_files", { paths });
      const loaded: ImgItem[] = [];
      for (let i = 0; i < b64List.length; i++) {
        const u = b64ToObjectUrl(b64List[i]);
        ownedUrlsRef.current.push(u);
        const shortName = paths[i].split(/[\\/]/).pop() || `图片${i + 1}`;
        loaded.push(await loadImg(u, shortName));
      }
      setEntries((prev) => [...prev, ...loaded]);
      onToast(`已添加 ${loaded.length} 张图片`);
    } catch (e) {
      onToast(`添加图片失败：${String(e)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleAddFilesClick = async () => {
    if (isTauri) {
      try {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const res = await open({ multiple: true, title: "选择要处理的图片", filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }] });
        const paths = !res ? [] : Array.isArray(res) ? res : [res];
        if (paths.length) await addFromPaths(paths);
      } catch (e) {
        onToast(`选择文件失败：${String(e)}`, true);
      }
    } else {
      fileInputRef.current?.click();
    }
  };

  const removeItem = (id: string) => {
    setEntries((prev) => prev.filter((e) => e.id !== id));
  };

  const moveItem = (idx: number, delta: number) => {
    setEntries((prev) => {
      const j = idx + delta;
      if (j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[j]] = [next[j], next[idx]];
      return next;
    });
  };

  const buildStitchCanvas = () => {
    const c = document.createElement("canvas");
    c.width = Math.max(1, stitchLayout.width);
    c.height = Math.max(1, stitchLayout.height);
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    entries.forEach((it, i) => {
      const r = stitchLayout.rects[i];
      if (r) ctx.drawImage(it.img, 0, 0, it.w, it.h, r.x, r.y, r.w, r.h);
    });
    return c;
  };

  const buildSliceCanvas = (s: { y: number; h: number }) => {
    if (!splitSource) throw new Error("没有选择要分割的图片");
    const c = document.createElement("canvas");
    c.width = splitSource.w; c.height = s.h;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(splitSource.img, 0, s.y, splitSource.w, s.h, 0, 0, splitSource.w, s.h);
    return c;
  };

  const handleSaveStitch = async () => {
    if (!entries.length) { onToast("请先添加图片再拼接", true); return; }
    try {
      const c = buildStitchCanvas();
      const b64 = c.toDataURL("image/png").split(",")[1];
      if (!isTauri) {
        const a = document.createElement("a");
        a.href = c.toDataURL("image/png");
        a.download = `snap-stitch-${Date.now()}.png`;
        a.click();
        onToast("已下载拼接图片");
        return;
      }
      const { save: saveDlg } = await import("@tauri-apps/plugin-dialog");
      const dirPath = await call<string>("shot_dir");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const path = await saveDlg({
        defaultPath: `${dirPath}\\snap-stitch-${stamp}.png`,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!path) return;
      await call("shot_save_b64", { pngB64: b64, path });
      onToast("拼接图片已保存");
    } catch (e) {
      onToast(`保存失败：${String(e)}`, true);
    }
  };

  const handleExportSlices = async () => {
    if (!splitSource || !slices.length) { onToast("请先添加一张要分割的图片", true); return; }
    setBusy(true);
    try {
      if (!isTauri) {
        for (let i = 0; i < slices.length; i++) {
          const a = document.createElement("a");
          a.href = buildSliceCanvas(slices[i]).toDataURL("image/png");
          a.download = `slice-${String(i + 1).padStart(2, "0")}.png`;
          a.click();
        }
        onToast(`已下载 ${slices.length} 张切片`);
        return;
      }
      const { open } = await import("@tauri-apps/plugin-dialog");
      const dirSel = await open({ directory: true, title: "选择保存切片的文件夹" });
      if (!dirSel || typeof dirSel !== "string") return;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const items = slices.map((s, i) => ({
        name: `snap-${stamp}-part-${String(i + 1).padStart(2, "0")}.png`,
        png_b64: buildSliceCanvas(s).toDataURL("image/png").split(",")[1],
      }));
      const paths = await call<string[]>("save_images_to_dir", { dir: dirSel, items });
      onToast(`已导出 ${paths.length} 张切片到所选文件夹（时间戳命名，不覆盖旧文件）`);
    } catch (e) {
      onToast(`导出切片失败：${String(e)}`, true);
    } finally {
      setBusy(false);
    }
  };

  const handleLoadToEditor = () => {
    if (!entries.length) { onToast("请先添加图片", true); return; }
    const c = buildStitchCanvas();
    onLoadToEditor(c.toDataURL("image/png"), c.width, c.height);
  };

  return (
    <div className="ocr-mask it-mask" onClick={onClose}>
      <div className="it-card" onClick={(e) => e.stopPropagation()}>
        <div className="it-head">
          <b>图片拼接与分割</b>
          <span className="it-sub">本地离线处理 · 不上传图片</span>
          <button className="icon-btn" onClick={onClose}>关闭 (Esc)</button>
        </div>
        <div className="it-tabs">
          <button className={`it-tab${tab === "stitch" ? " on" : ""}`} onClick={() => setTab("stitch")}>多图拼接</button>
          <button className={`it-tab${tab === "split" ? " on" : ""}`} onClick={() => setTab("split")}>长图分割</button>
          <div className="spacer" />
          <button className="icon-btn" onClick={() => void handleAddFilesClick()} disabled={busy}>{busy ? "处理中…" : "+ 添加图片"}</button>
        </div>

        {tab === "stitch" ? (
          <div className="it-body">
            <div className="it-left">
              <div className="it-row">
                <span className="it-label">方向</span>
                <button className={`act${dir === "vertical" ? " on" : ""}`} onClick={() => setDir("vertical")}>纵向上下</button>
                <button className={`act${dir === "horizontal" ? " on" : ""}`} onClick={() => setDir("horizontal")}>横向左右</button>
              </div>
              <div className="it-row">
                <span className="it-label">尺寸</span>
                <select className="it-select" value={fit} onChange={(e) => setFit(e.target.value as StitchFit)}>
                  <option value="first">{dir === "vertical" ? "按第 1 张宽度等比缩放" : "按第 1 张高度等比缩放"}</option>
                  <option value="original">保持原尺寸（居中留白）</option>
                </select>
              </div>
              <div className="it-row">
                <span className="it-label">间距</span>
                <input className="it-num" type="number" min={0} max={60} value={gap} onChange={(e) => setGap(Math.max(0, Math.min(60, Number(e.target.value) || 0)))} />
                <span className="it-label">px</span>
                <span className="it-label">背景</span>
                <input type="color" value={bg} onChange={(e) => setBg(e.target.value)} />
                <button className="it-mini" onClick={() => setBg("#ffffff")}>白</button>
                <button className="it-mini" onClick={() => setBg("#141418")}>黑</button>
              </div>

              <div className="it-list-title">图片顺序（{entries.length} 张，可调整顺序或移除）</div>
              <div className="it-items">
                {entries.length === 0 && <div className="it-empty">还没有图片，点右上角「+ 添加图片」，或先截屏框选再打开。</div>}
                {entries.map((it, i) => (
                  <div className="it-item" key={it.id}>
                    <img src={it.url} alt="" />
                    <div className="it-item-info">
                      <div className="it-item-name" title={it.label}>{i + 1}. {it.label}</div>
                      <div className="it-item-dim">{it.w} × {it.h}</div>
                    </div>
                    <button className="it-mini" onClick={() => moveItem(i, -1)} disabled={i === 0} title="上移">↑</button>
                    <button className="it-mini" onClick={() => moveItem(i, 1)} disabled={i === entries.length - 1} title="下移">↓</button>
                    <button className="it-mini" onClick={() => removeItem(it.id)} title="移除">×</button>
                  </div>
                ))}
              </div>
            </div>
            <div className="it-right">
              <div className="it-preview-box"><canvas ref={previewRef} /></div>
              <div className="it-preview-meta">输出尺寸 {stitchLayout.width} × {stitchLayout.height} px</div>
            </div>
          </div>
        ) : (
          <div className="it-body">
            <div className="it-left">
              <div className="it-row">
                <span className="it-label">切分图</span>
                <select className="it-select" value={splitSource?.id || ""} onChange={(e) => setSplitId(e.target.value)}>
                  {entries.length === 0 && <option value="">（请先添加图片）</option>}
                  {entries.map((it, i) => <option key={it.id} value={it.id}>{i + 1}. {it.label}（{it.w}×{it.h}）</option>)}
                </select>
              </div>
              <div className="it-row">
                <span className="it-label">方式</span>
                <button className={`act${sliceMode === "count" ? " on" : ""}`} onClick={() => { setSliceMode("count"); setSliceVal(3); }}>按份数等分</button>
                <button className={`act${sliceMode === "height" ? " on" : ""}`} onClick={() => { setSliceMode("height"); setSliceVal(1200); }}>按固定高度</button>
              </div>
              <div className="it-row">
                <span className="it-label">{sliceMode === "count" ? "份数" : "每段高"}</span>
                <input className="it-num" type="number" value={sliceVal}
                  min={sliceMode === "count" ? 1 : 16}
                  max={sliceMode === "count" ? 50 : 100000}
                  onChange={(e) => setSliceVal(Number(e.target.value) || (sliceMode === "count" ? 1 : 16))} />
                <span className="it-label">{sliceMode === "count" ? "段（1~50）" : "px（16~100000）"}</span>
              </div>
              <div className="it-hint">切出 <b>{slices.length}</b> 段（最多 100 段），导出为独立 PNG 文件；文件名自动带时间戳，重名自动加序号、绝不覆盖已有图片。</div>
            </div>
            <div className="it-right it-right-split">
              {splitSource ? (
                <div className="it-slices">
                  {slices.slice(0, 40).map((s, i) => <SliceThumb key={`${s.y}-${s.h}`} item={splitSource} y={s.y} h={s.h} index={i} />)}
                  {slices.length > 40 && <div className="it-empty">其余 {slices.length - 40} 段导出时一并生成…</div>}
                </div>
              ) : (
                <div className="it-empty">先添加一张长图（或截屏框选后打开），即可预览切分效果。</div>
              )}
            </div>
          </div>
        )}

        <div className="it-foot">
          <span className="it-sub">Esc 关闭弹窗</span>
          <div className="qr-actions">
            <button className="act" onClick={onClose}>取消</button>
            {tab === "stitch" ? (
              <>
                <button className="act" onClick={handleLoadToEditor} disabled={!entries.length}>载入编辑器继续标注</button>
                <button className="act primary" onClick={() => void handleSaveStitch()} disabled={!entries.length}>保存拼接 PNG</button>
              </>
            ) : (
              <button className="act primary" onClick={() => void handleExportSlices()} disabled={!slices.length || busy}>保存全部 {slices.length} 张到文件夹</button>
            )}
          </div>
        </div>

        <input ref={fileInputRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = "";
          files.forEach((f) => {
            const u = URL.createObjectURL(f);
            ownedUrlsRef.current.push(u);
            loadImg(u, f.name).then((it) => {
              setEntries((prev) => [...prev, it]);
            }).catch(() => onToast(`无法读取 ${f.name}`, true));
          });
        }} />
      </div>
    </div>
  );
}
