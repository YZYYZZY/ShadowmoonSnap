import assert from "node:assert/strict";
import createQR from "qrcode-generator";
import { decodeQrFromRgba, scaleRgbaNearest } from "../src/lib/qr.ts";

function utf8Bytes(s) {
  return Array.from(new TextEncoder().encode(s));
}

function makeMatrix(text) {
  createQR.stringToBytes = utf8Bytes; // 静态工厂属性（qrcode-generator 源码内部读取的是模块级 qrcode.stringToBytes）
  const qr = createQR(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  return qr;
}

function rasterize(qr, { cell = 6, quiet = 4, fg = [25, 25, 30], bg = [250, 250, 250], canvasW, canvasH, offsetX = 0, offsetY = 0, noise = false } = {}) {
  const n = qr.getModuleCount();
  const size = (n + quiet * 2) * cell;
  const W = canvasW || size;
  const H = canvasH || size;
  const data = new Uint8ClampedArray(W * H * 4);
  // deterministic pseudo-random background
  let seed = 987654321;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed >>> 24; };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (noise) {
        // coarse blocks of color to mimic page cards/text (avoid making tiny noise that mimics finder pattern)
        const bx = Math.floor(x / 14), by = Math.floor(y / 14);
        const h = ((bx * 73856093) ^ (by * 19349663)) >>> 0;
        data[i] = 180 + (h % 70); data[i + 1] = 170 + ((h >> 8) % 80); data[i + 2] = 160 + ((h >> 16) % 90);
      } else {
        data[i] = bg[0]; data[i + 1] = bg[1]; data[i + 2] = bg[2];
      }
      data[i + 3] = 255;
    }
  }
  const ox = offsetX || (canvasW ? Math.floor((W - size) / 2) : 0);
  const oy = offsetY || (canvasH ? Math.floor((H - size) / 2) : 0);
  // if custom offset given for background stamp without quiet border inside page, use offset as module(0,0) start when offsetExplicit
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      for (let dy = 0; dy < cell; dy++) {
        for (let dx = 0; dx < cell; dx++) {
          const x = ox + (c + quiet) * cell + dx;
          const y = oy + (r + quiet) * cell + dy;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const i = (y * W + x) * 4;
          data[i] = fg[0]; data[i + 1] = fg[1]; data[i + 2] = fg[2];
        }
      }
    }
  }
  return { data, width: W, height: H };
}

let passed = 0;
function run(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

run("标准 URL 精确识别", () => {
  const text = "https://shadowmoon-web.pages.dev/app?id=snap";
  const img = rasterize(makeMatrix(text), { cell: 6 });
  assert.equal(decodeQrFromRgba(img.data, img.width, img.height), text);
});

run("长 URL（带 query 参数）精确识别", () => {
  const text = "https://github.com/YZYYZZY/ShadowmoonSnap/releases/tag/v0.3.2?src=website&utm_medium=share";
  const img = rasterize(makeMatrix(text), { cell: 5 });
  assert.equal(decodeQrFromRgba(img.data, img.width, img.height), text);
});

run("中文 UTF-8 文本不乱码", () => {
  const text = "白总，Shadowmoon Snap 本地离线扫码成功！";
  const img = rasterize(makeMatrix(text), { cell: 5 });
  const got = decodeQrFromRgba(img.data, img.width, img.height);
  assert.equal(got, text, `got=${JSON.stringify(got)}`);
});

run("反色二维码（深底浅码）自动识别", () => {
  const text = "https://example.com/inverted-qr";
  const img = rasterize(makeMatrix(text), { cell: 6, fg: [245, 245, 245], bg: [20, 22, 26] });
  assert.equal(decodeQrFromRgba(img.data, img.width, img.height), text);
});

run("小尺寸二维码嵌在彩色背景大图角落也能兜底识别", () => {
  const text = "https://s.example/mini";
  const qr = makeMatrix(text);
  // module cell = 2px，放在 1280×800 画布右下方（非居中）
  const img = rasterize(qr, { cell: 2, quiet: 4, canvasW: 1280, canvasH: 800, offsetX: 930, offsetY: 560, noise: true });
  const got = decodeQrFromRgba(img.data, img.width, img.height);
  assert.equal(got, text, `got=${JSON.stringify(got)}`);
});

run("无二维码的纯色/彩色背景不误报", () => {
  const W = 400, H = 300;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 230; data[i + 1] = 240; data[i + 2] = 245; data[i + 3] = 255; }
  assert.equal(decodeQrFromRgba(data, W, H), null);
});

run("scaleRgbaNearest 最近邻缩放尺寸与像素正确", () => {
  const src = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]);
  const out = scaleRgbaNearest(src, 2, 1, 2); // 4×2
  assert.equal(out.width, 4);
  assert.equal(out.height, 2);
  assert.deepEqual(Array.from(out.data.slice(0, 8)), [255, 0, 0, 255, 255, 0, 0, 255]);
});

console.log(`\nQR offline decode tests: ${passed}/7 passed`);
if (passed !== 7) process.exit(1);
