import jsQR from "jsqr";

export interface QrRgba {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** 最近邻缩放：保持二维码黑白块边缘锐利，避免双线性模糊破坏二值化。 */
export function scaleRgbaNearest(src: Uint8ClampedArray, w: number, h: number, scale: number): QrRgba {
  const nw = Math.max(1, Math.round(w * scale));
  const nh = Math.max(1, Math.round(h * scale));
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(h - 1, Math.floor(y / scale));
    const rowSrc = sy * w;
    const rowDst = y * nw;
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(w - 1, Math.floor(x / scale));
      const si = (rowSrc + sx) * 4;
      const di = (rowDst + x) * 4;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
      out[di + 3] = 255;
    }
  }
  return { data: out, width: nw, height: nh };
}

function tryDecode(img: QrRgba): string | null {
  try {
    const res = jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" });
    if (res) {
      if (res.data) return res.data;
      if (res.binaryData && res.binaryData.length > 0) {
        // 少数旧二维码字节流非标准 UTF-8 导致 jsQR data 为空时，按字节重新解一次
        try { return new TextDecoder("utf-8").decode(new Uint8Array(res.binaryData)); } catch { /* 忽略 */ }
      }
      return res.data ?? null;
    }
  } catch {
    /* 解码异常按未识别处理，继续下一尺度 */
  }
  return null;
}

/**
 * 纯本地离线识别选区像素中的二维码。
 * 依次尝试：原尺寸（自动兼容正色/反色）→ 小图最近邻放大 → 大图最近邻缩小。
 * 不发起任何网络请求、不上传图片。找到返回文本（可能是空串），未找到返回 null。
 */
export function decodeQrFromRgba(data: Uint8ClampedArray, width: number, height: number): string | null {
  if (width < 12 || height < 12 || data.length < width * height * 4) return null;
  const base: QrRgba = { data, width, height };

  const hit = tryDecode(base);
  if (hit !== null) return hit;

  const maxSide = Math.max(width, height);
  if (maxSide <= 1400) {
    const up = scaleRgbaNearest(data, width, height, 2);
    const r2 = tryDecode(up);
    if (r2 !== null) return r2;
  }

  // 大图降采样一次，降低背景杂讯/细小文字干扰定位图案的概率
  if (maxSide > 900) {
    const scale = Math.min(1, 1000 / maxSide);
    if (scale < 1) {
      const down = scaleRgbaNearest(data, width, height, scale);
      const r3 = tryDecode(down);
      if (r3 !== null) return r3;
    }
  }
  return null;
}
