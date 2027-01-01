import assert from "node:assert/strict";
import { computeStitchLayout, computeSlices } from "../src/lib/imgtool.ts";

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

run("纵向拼接：fit=first 按第 1 张宽等比缩放且 y 连续无重叠", () => {
  const layout = computeStitchLayout([{ w: 800, h: 400 }, { w: 400, h: 600 }, { w: 1600, h: 800 }], "vertical", 20, "first");
  assert.equal(layout.width, 800);
  // heights: 400, 600*2=1200, 800*0.5=400, gap 20*2=40 -> total 2040
  assert.equal(layout.height, 2040);
  assert.deepEqual(layout.rects.map(r => [r.x, r.y, r.w, r.h]), [[0,0,800,400],[0,420,800,1200],[0,1640,800,400]]);
});

run("纵向拼接：fit=original 原尺寸居中留白且画布宽取最大宽", () => {
  const layout = computeStitchLayout([{ w: 300, h: 200 }, { w: 700, h: 150 }], "vertical", 0, "original");
  assert.equal(layout.width, 700);
  assert.equal(layout.height, 350);
  assert.equal(layout.rects[0].x, 200); // (700-300)/2
  assert.equal(layout.rects[1].x, 0);
});

run("横向拼接：fit=first 按第 1 张高等比缩放", () => {
  const layout = computeStitchLayout([{ w: 400, h: 200 }, { w: 600, h: 300 }], "horizontal", 10, "first");
  assert.equal(layout.height, 200);
  assert.equal(layout.width, 400 + 400 + 10);
  assert.deepEqual(layout.rects[1], { x: 410, y: 0, w: 400, h: 200 });
});

run("拼接超大画布尺寸保护等比缩小", () => {
  const sizes = Array.from({ length: 30 }, () => ({ w: 2000, h: 4000 }));
  const layout = computeStitchLayout(sizes, "vertical", 0, "first", 32000, 120_000_000);
  assert.ok(layout.height <= 32000 && layout.width <= 32000);
  assert.ok(layout.width * layout.height <= 120_000_000);
  assert.equal(layout.rects.length, 30);
});

run("等分切片余数均匀分配且首尾无缝总高不变", () => {
  for (const [H, n] of [[1000, 3], [100, 7], [7, 10], [1080, 6]]) {
    const slices = computeSlices(H, "count", n);
    assert.equal(slices.length, Math.min(n, H));
    assert.equal(slices[0].y, 0);
    for (let i = 0; i < slices.length; i++) {
      if (i > 0) assert.equal(slices[i].y, slices[i - 1].y + slices[i - 1].h, "切片必须连续无缝");
      if (i > 0) assert.ok(Math.abs(slices[i].h - slices[0].h) <= 1);
    }
    const last = slices[slices.length - 1];
    assert.equal(last.y + last.h, H, "切片末尾必须恰好到原图底部");
  }
});

run("定高切片最后一段取余数，超大步长只出一段", () => {
  const a = computeSlices(2500, "height", 1000);
  assert.deepEqual(a, [{ y: 0, h: 1000 }, { y: 1000, h: 1000 }, { y: 2000, h: 500 }]);
  const b = computeSlices(600, "height", 5000);
  assert.deepEqual(b, [{ y: 0, h: 600 }]);
});

run("定高切分超过 100 段时自动放大步长保持在 100 段内且无缝", () => {
  const s = computeSlices(50_000, "height", 16);
  assert.ok(s.length <= 100);
  assert.equal(s[0].y, 0);
  for (let i = 1; i < s.length; i++) assert.equal(s[i].y, s[i - 1].y + s[i - 1].h);
  const last = s[s.length - 1];
  assert.equal(last.y + last.h, 50_000);
});

console.log(`\nImgtool geometry tests: ${passed}/7 passed`);
if (passed !== 7) process.exit(1);
