// 校验动态实测最小宽度不是空转：实测宽度处应当干净，窄 80px 应当真的坏掉。
// 自己起壳（一次性数据目录 + 仓库账本的只读副本）：布局现在也写进账本，
// 共用开发服务器会把用例里的布局写进用户真实的 data/state.json。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8337;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-sens-'));
const seed = path.join(ROOT, 'data', 'state.json');
if (fs.existsSync(seed)) {
  // 种子只提供样本扫描结果：布局不进种子（见 verify.mjs 同样的理由）
  const s = JSON.parse(fs.readFileSync(seed, 'utf8'));
  delete s.ui;
  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify(s));
}
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});
const wait = ms => new Promise(r => setTimeout(r, ms));
for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${ORIGIN}/api/state`)).ok) break; } catch { /* 还没监听 */ }
  await wait(250);
}
if (!fs.existsSync(path.join(tmp, 'state.json'))) {
  for (const d of ['账单A', '账单B']) {
    await fetch(`${ORIGIN}/api/folders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path.join(ROOT, 'samples', d) }),
    });
  }
  await fetch(`${ORIGIN}/api/scan`, { method: 'POST' });
}

const b = await launch('about:blank');
const fail = [], ok = [];
const check = (n, c, d) => (c ? ok : fail).push(n + (d ? ' :: ' + JSON.stringify(d) : ''));

try {
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await new Promise(r => setTimeout(r, 800));

  // 用应用自己的渲染器搭探针。必须「在这个宽度上一次画成」再判：饼图标签避让会沿用上一次的
  // 位置，把图表从窄处 resize 过去量到的状态，真实卡片一辈子见不到。
  const res = await b.eval(`(() => {
    const out = [];
    const cases = [
      { type: 'pie',  extra: { dimension: 'month', metric: 'expense' } },
      { type: 'bar',  extra: { dimension: 'month', metric: 'expense' } },
      { type: 'rank', extra: { dimension: 'counterparty', metric: 'expense' } },
      { type: 'calendar', extra: { dimension: 'day' } },
      { type: 'pie',  extra: { dimension: 'source', metric: 'expense' } },
    ];
    const fresh = (panel, w, data) => {
      const probe = document.createElement('div');
      probe.className = 'panel';
      probe.style.setProperty('--mh', panelMh(panel) + 'px');
      probe.style.height = panelMh(panel) + 'px';   // 卡片是 flex 容器，高度 auto 时画布会是 0 高
      probe.style.width = w + 'px';
      probe.style.setProperty('--mw', w + 'px');
      // 卡片头用应用自己的按钮模板，探针才不会和真实卡片长得不一样
      probe.innerHTML = '<div class="panel-head"><h3>probe</h3><div class="panel-ops">'
        + widthModeHtml(panel) + '<button class="btn panel-menu-btn">⋯</button>'
        + '</div></div><div class="panel-body"></div>';
      getProbeHost().appendChild(probe);
      const keep = charts.length;
      const old = probeMode;
      probeMode = true;
      try { renderers[panel.type](probe.querySelector('.panel-body'), data, panel); } catch (e) {}
      probeMode = old;
      const bad = probeBadness(probe);
      const svg = probe.querySelector('svg.cal-svg');
      const r = { bad, svgW: svg ? Math.round(parseFloat(svg.getAttribute('width')) || 0) : null,
        bodyW: probe.querySelector('.panel-body').clientWidth };
      for (let i = charts.length - 1; i >= keep; i--) { try { charts[i].dispose(); } catch (e) {} }
      charts.length = keep;
      panelCtx.delete('__sens__');
      probe.remove();
      return r;
    };
    for (const c of cases) {
      const panel = Object.assign({ id: '__sens__', type: c.type, metric: 'expense', dimension: 'month' }, c.extra);
      const data = applyFilters({});
      const mw = measureMinWidth(panel, data);
      const at = fresh(panel, mw, data);
      const low = fresh(panel, Math.max(MW_PROBE.min, mw - 80), data);
      out.push({ type: c.type, dim: c.extra.dimension, mw, atMin: at.bad, below: low.bad, svgW: at.svgW, bodyW: at.bodyW });
    }
    return out;
  })`);
  console.log('SENS', JSON.stringify(res, null, 2));
  for (const r of res) {
    check(`实测宽度处干净:${r.type}/${r.dim}`, !r.atMin, { mw: r.mw, bad: r.atMin });
    if (r.type === 'calendar') {
      check(`日历 SVG 装得下:${r.dim}`, r.svgW != null && r.svgW <= r.bodyW + 1, { svgW: r.svgW, bodyW: r.bodyW });
    } else if (r.mw > 300) {
      check(`窄 80px 会出问题(检测器非空转):${r.type}/${r.dim}`, !!r.below, { mw: r.mw, below: r.below });
    }
  }
} catch (e) {
  console.error('FAILED', e.stack);
  fail.push('脚本异常: ' + e.message);
} finally {
  console.log('\n=== PASS ' + ok.length + ' ===');
  for (const s of ok) console.log('  PASS ' + s);
  console.log('=== FAIL ' + fail.length + ' ===');
  for (const s of fail) console.log('  FAIL ' + s);
  b.close();
  try { srv.kill(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(fail.length ? 1 : 0);
}
