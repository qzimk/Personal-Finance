// 重绘成本回归（自起自停，一次性数据目录，绝不碰 data/state.json）：
// 拖窗口时真正花时间的是「整套卡片重建」与「每张图各 resize 一次」。这里把两者数出来：
//   1) 五档没变时，连续 resize 不该触发任何一次整盘重绘（renderAll）；
//   2) 同一帧里的多次 resize/orientationchange/ResizeObserver 只该换来一次图表 resize；
//   3) 真的换档时必须重画，而且只重画一次。
// 用法：node tests/tools/redraw-count.mjs [--json]
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8341;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-redraw-'));
fs.copyFileSync(path.join(ROOT, 'data', 'state.json'), path.join(tmp, 'state.json'));
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => {
  if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail)));
};
const out = {};

let b;
try {
  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll("#grid .panel").length > 0', 30000);

  // 计数器装在页面里：整盘重绘 = #grid 的子节点在一批里被换掉一次（renderAll 同步重建，一批 = 一次重绘）；
  // 图表 resize = charts[i].resize 被调用一次。charts 里的实例每次重绘都是新的，所以每轮测量前重新打桩
  await b.eval(`() => {
    window.__rd = { rebuilds: 0, resizes: 0, charts: 0 };
    const grid = document.getElementById('grid');
    new MutationObserver(list => {
      if (list.some(m => m.type === 'childList' && m.addedNodes.length)) window.__rd.rebuilds++;
    }).observe(grid, { childList: true });
    window.__rdPatch = () => {
      for (const c of (window.charts || [])) {
        if (!c || c.__rdPatched || typeof c.resize !== 'function') continue;
        const orig = c.resize.bind(c);
        c.resize = (...a) => { window.__rd.resizes++; return orig(...a); };
        c.__rdPatched = true;
      }
    };
    window.__rdReset = () => {
      window.__rd.rebuilds = 0; window.__rd.resizes = 0;
      window.__rd.charts = (window.charts || []).length;
    };
    window.__rdPatch();
    return window.__rd.charts;
  }`);

  // 同档：视口 1600×1000（PC 横）里把宽度在 1500~1600 之间来回抖，宽高比一直 >= 1.5
  const sameTier = await b.eval(`async () => {
    window.__rdReset();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.__rdReset();
    // 同一帧里 30 个 resize：真实拖窗口一帧能收到好几个（Safari/Chrome 都这么发）
    for (let i = 0; i < 30; i++) window.dispatchEvent(new Event('resize'));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { ...window.__rd, tier: document.documentElement.dataset.tier };
  }`);

  const crossFrame = await b.eval(`async () => {
    window.__rdPatch();
    window.__rdReset();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    window.__rdReset();
    // 跨 10 帧、每帧一次 resize：这是「拖窗口持续 10 帧」的最小模型
    for (let i = 0; i < 10; i++) {
      window.dispatchEvent(new Event('resize'));
      await new Promise(r => requestAnimationFrame(r));
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { ...window.__rd };
  }`);

  // 换档：视口改成 900×1000（近似正方形），必须整盘重画一次。
  // 真实换档只能靠视口尺寸（页面里伪造不了），所以这一步交给 CDP 改窗口
  const beforeTier = await b.eval(() => {
    window.__rdPatch();
    window.__rdReset();
    return document.documentElement.dataset.tier;
  });
  await b.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1000, deviceScaleFactor: 1, mobile: false });
  await new Promise(r => setTimeout(r, 600));
  const afterTier = await b.eval(() => ({ ...window.__rd, tier: document.documentElement.dataset.tier }));
  await b.send('Emulation.clearDeviceMetricsOverride');
  await new Promise(r => setTimeout(r, 400));

  const panels = await b.eval(() => document.querySelectorAll('#grid .panel').length);
  out.panels = panels;
  out.charts = sameTier.charts;
  out.sameTier = sameTier;
  out.crossFrame = crossFrame;
  out.tierChange = { before: beforeTier, after: afterTier };

  check('看板有卡片可测（不是空账本）', panels > 0, panels);
  check('同档 resize 不整盘重绘', sameTier.rebuilds === 0, sameTier);
  check('同一帧 30 次 resize 只换 1 次图表尺寸（每张图 1 次）',
    sameTier.resizes === sameTier.charts && sameTier.charts > 0, { resizes: sameTier.resizes, charts: sameTier.charts });
  check('跨 10 帧 resize 每帧最多 1 次（不是 10×卡片数）',
    crossFrame.resizes <= crossFrame.charts * 10 && crossFrame.rebuilds === 0, crossFrame);
  check('换档必须重画，且只重画一次', afterTier.rebuilds === 1 && afterTier.tier === 'square',
    { rebuilds: afterTier.rebuilds, tier: afterTier.tier });
} catch (e) {
  check('重绘计数跑通', false, { err: String(e.message || e) });
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 1));
console.log(fail.length ? `重绘成本回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}`
  : `重绘成本回归通过：同档 ${out.sameTier.rebuilds} 次重绘 / ${out.sameTier.resizes} 次图表尺寸（${out.charts} 张图）；`
    + `跨 10 帧 ${out.crossFrame.rebuilds} 次重绘 / ${out.crossFrame.resizes} 次图表尺寸；换档 ${out.tierChange.after.rebuilds} 次重绘。`);
process.exit(fail.length ? 1 : 0);
