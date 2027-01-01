export interface ImgSize { w: number; h: number }

export type StitchDir = "vertical" | "horizontal";
/** first：以第 1 张的宽（横向则高）为基准等比缩放；original：保持原尺寸、短边居中留白 */
export type StitchFit = "first" | "original";

export interface StitchRect { x: number; y: number; w: number; h: number }
export interface StitchLayout { rects: StitchRect[]; width: number; height: number }

/**
 * 计算多图拼接的每张目标矩形与整体画布尺寸。
 * 若结果超出 maxCanvasSide 或 maxPixels，整体再等比缩小一次（按目标矩形绘制即可保持比例）。
 */
export function computeStitchLayout(
  sizes: ImgSize[],
  dir: StitchDir,
  gap: number,
  fit: StitchFit,
  maxCanvasSide = 32000,
  maxPixels = 120_000_000
): StitchLayout {
  if (!sizes.length) return { rects: [], width: 0, height: 0 };
  const g = Math.max(0, Math.min(200, Math.round(gap || 0)));
  const rects: StitchRect[] = [];

  if (dir === "vertical") {
    const baseW = Math.max(1, sizes[0].w);
    const maxW = Math.max(...sizes.map((s) => Math.max(1, s.w)));
    let y = 0;
    for (const s of sizes) {
      const sw = Math.max(1, s.w), sh = Math.max(1, s.h);
      const w = fit === "first" ? baseW : sw;
      const h = fit === "first" ? Math.max(1, Math.round((sh * baseW) / sw)) : sh;
      const x = fit === "original" ? Math.round((maxW - w) / 2) : 0;
      rects.push({ x, y, w, h });
      y += h + g;
    }
    const width = fit === "first" ? baseW : maxW;
    const height = rects.reduce((acc, r) => acc + r.h, 0) + g * (sizes.length - 1);
    return scaleLayoutIfNeeded(rects, width, height, maxCanvasSide, maxPixels);
  }

  const baseH = Math.max(1, sizes[0].h);
  const maxH = Math.max(...sizes.map((s) => Math.max(1, s.h)));
  let x = 0;
  for (const s of sizes) {
    const sw = Math.max(1, s.w), sh = Math.max(1, s.h);
    const h = fit === "first" ? baseH : sh;
    const w = fit === "first" ? Math.max(1, Math.round((sw * baseH) / sh)) : sw;
    const y = fit === "original" ? Math.round((maxH - h) / 2) : 0;
    rects.push({ x, y, w, h });
    x += w + g;
  }
  const width = rects.reduce((acc, r) => acc + r.w, 0) + g * (sizes.length - 1);
  const height = fit === "first" ? baseH : maxH;
  return scaleLayoutIfNeeded(rects, width, height, maxCanvasSide, maxPixels);
}

function scaleLayoutIfNeeded(
  rects: StitchRect[], width: number, height: number, maxSide: number, maxPixels: number
): StitchLayout {
  const scale = Math.min(1, maxSide / Math.max(1, width), maxSide / Math.max(1, height),
    Math.sqrt(maxPixels / Math.max(1, width * height)));
  if (scale >= 1) return { rects, width, height };
  const sr = rects.map((r) => ({
    x: Math.round(r.x * scale), y: Math.round(r.y * scale),
    w: Math.max(1, Math.round(r.w * scale)), h: Math.max(1, Math.round(r.h * scale)),
  }));
  const sw = Math.max(1, Math.round(width * scale));
  const sh = Math.max(1, Math.round(height * scale));
  return { rects: sr, width: sw, height: sh };
}

export interface SliceRect { y: number; h: number }

/**
 * 把高度为 height 的长图纵向切条。
 * - count 模式：等分成 n 份，余数分配给最前段（相邻段高度差 ≤1），无缝无重叠且总高恰好等于 height。
 * - height 模式：按固定高度 step 切，最后一段取剩余像素。
 */
export function computeSlices(height: number, mode: "count" | "height", value: number): SliceRect[] {
  const H = Math.max(1, Math.round(height));
  if (mode === "count") {
    let n = Math.max(1, Math.min(50, Math.round(value || 1)));
    n = Math.min(n, H);
    const base = Math.floor(H / n);
    const rem = H - base * n;
    const out: SliceRect[] = [];
    let y = 0;
    for (let i = 0; i < n; i++) {
      const h = base + (i < rem ? 1 : 0);
      out.push({ y, h });
      y += h;
    }
    return out;
  }
  // 与导出上限 100 张对齐：步长过小时自动放大有效步长，最多切出 100 段且仍保持均匀
  const minStepForCap = Math.ceil(H / 100);
  const step = Math.max(minStepForCap, Math.max(16, Math.min(100_000, Math.round(value || 1000))));
  const out: SliceRect[] = [];
  let y = 0;
  while (y < H) {
    const h = Math.min(step, H - y);
    out.push({ y, h });
    y += h;
  }
  return out;
}
