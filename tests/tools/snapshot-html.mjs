// 网页快照产物的端到端验收（自起自停，一次性数据目录）：真实账本 → 生成 → 落盘 → 真的打开这个文件核对。
// 为什么要有这一层：快照是「离线单文件」，坏掉的方式都在产物里（外链没内联、图表空白、样式丢、标题没时间戳），
// 单元测试只能证明字符串被换掉了，证明不了「双击打开之后三个图表库真的把图排出来了」。
// 用法：node tests/tools/snapshot-html.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8362;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-snapshot-'));
fs.copyFileSync(path.join(ROOT, 'data', 'state.json'), path.join(tmp, 'state.json'));
fs.copyFileSync(path.join(ROOT, 'data', 'ui.json'), path.join(tmp, 'ui.json'));
const ui = JSON.parse(fs.readFileSync(path.join(tmp, 'ui.json'), 'utf8'));
const out = path.join(tmp, 'snapshot.html');

const fails = [];
let pass = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; return; }
  fails.push(`${name}${detail == null ? '' : ' → ' + JSON.stringify(detail)}`);
};

const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});
let b = null;
try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/api/state`)).ok) break; } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 250));
  }
  const res = await fetch(`http://localhost:${PORT}/api/snapshot`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ layout: ui.layout, theme: ui.theme, scale: ui.scale }),
  });
  const html = await res.text();
  fs.writeFileSync(out, html);
  check('生成接口返回 200 且是 html', res.ok && /text\/html/.test(res.headers.get('content-type') || ''), res.status);
  check('产物是个像样的单文件（> 1MB）', html.length > 1024 * 1024, html.length);
  // 判「有没有外链」必须先把内联的 <script> 整块挖掉：app.js 里带着一份 index.html 的原文
  // （Tauri 端 ?raw 导入打包进来的），里面的 <script src=…> 是字符串、不是标签
  const shell = html.replace(/<script[\s\S]*?<\/script>/g, '');
  check('页面骨架里没有任何外链脚本', !/<script\b[^>]*\bsrc=/.test(shell), (shell.match(/<script\b[^>]*\bsrc=[^>]*>/) || [])[0]);
  check('页面骨架里没有任何外链样式表', !/<link\b[^>]*rel="stylesheet"/.test(shell), (shell.match(/<link\b[^>]*rel="stylesheet"[^>]*>/) || [])[0]);
  check('样式已内联成 <style>', /<style>/.test(html));
  const title = (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
  check('标题带快照时间戳', /^个人记账财报看板 · 快照 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(title), title);
  const data = JSON.parse((html.match(/window\.__SNAPSHOT__=([\s\S]*?);<\/script>/) || [])[1] || 'null');
  check('快照数据里带着账本行与布局', !!data && data.transactions.length > 0 && Array.isArray(data.layout),
    data && { rows: data.transactions.length, panels: (data.layout || []).length });

  // 真的打开这个文件：file:// 就是用户双击的效果，没有任何服务端可用
  b = await launch('about:blank');
  await b.goto('file:///' + out.replace(/\\/g, '/'));
  await b.waitFor('document.querySelectorAll("#grid .panel").length > 0', 30000);
  await new Promise(r => setTimeout(r, 1200)); // 图表首帧
  const m = await b.eval(() => {
    const cvs = [...document.querySelectorAll('canvas')];
    // 每张画布隔 4 个像素采一次样，算「落墨比例」：有没有画上东西看这个，
    // 不看中心点、也不看固定格点命中数（细线图的格点命中数正好卡在阈值边上，会假报警）
    const ink = cvs.map(c => {
      try {
        const ctx = c.getContext('2d');
        let hit = 0, total = 0;
        for (let x = 0; x < c.width; x += 4) {
          for (let y = 0; y < c.height; y += 4) {
            total++;
            const d = ctx.getImageData(x, y, 1, 1).data;
            if (d[3] > 8 && (d[0] + d[1] + d[2]) > 8) hit++;
          }
        }
        return +(hit / Math.max(1, total) * 100).toFixed(1);
      } catch { return -1; }
    });
    const painted = ink.filter(v => v >= 1).length;
    const echa = [...document.querySelectorAll('div')].filter(d => window.echarts && window.echarts.getInstanceByDom(d)).length;
    const cjs = cvs.map(c => (window.Chart && window.Chart.getChart ? window.Chart.getChart(c) : null)).filter(Boolean).length;
    const d3marks = document.querySelectorAll('#grid svg path, #grid svg rect, #grid svg circle, #grid svg line').length;
    // 三个库不只是「文件在」，还要真的能用：各起一个临时实例再销毁。
    // （当前这套卡片布局里没有用 Chart.js 的卡片，只数实例会得出「Chart.js 没在」的错误结论）
    const canMake = {};
    try {
      const c = document.createElement('canvas');
      c.width = 200; c.height = 100;
      const inst = new window.Chart(c, {
        type: 'bar', data: { labels: ['a'], datasets: [{ data: [1] }] },
        options: { animation: false, responsive: false },
      });
      canMake.chartjs = typeof inst.destroy === 'function';
      inst.destroy();
    } catch (e) { canMake.chartjs = String(e && e.message || e); }
    try {
      const box = document.createElement('div');
      box.style.cssText = 'width:120px;height:80px';
      document.body.appendChild(box);
      const inst = window.echarts.init(box);
      canMake.echarts = !!inst && typeof inst.dispose === 'function';
      inst.dispose();
      box.remove();
    } catch (e) { canMake.echarts = String(e && e.message || e); }
    try { canMake.d3 = window.d3.range(3).length === 3 && typeof window.d3.select === 'function'; }
    catch (e) { canMake.d3 = String(e && e.message || e); }
    return {
      title: document.title,
      libs: { echarts: typeof window.echarts, Chart: typeof window.Chart, d3: typeof window.d3 },
      panels: document.querySelectorAll('#grid .panel').length,
      snapshotPanels: (window.__SNAPSHOT__ && window.__SNAPSHOT__.layout || []).length,
      canvases: cvs.length, painted, ink, echa, cjs, d3marks, canMake,
      badge: (document.querySelector('.snapshot-badge') || {}).textContent || null,
      bodyClass: document.body.className,
      surface: getComputedStyle(document.documentElement).getPropertyValue('--surface').trim(),
      panelRadius: getComputedStyle(document.querySelector('#grid .panel')).borderTopLeftRadius,
      tableRows: document.querySelectorAll('#grid .panel.table-panel tbody tr').length,
      readOnly: !!window.__SNAPSHOT__,
    };
  });
  check('三个图表库都从内联脚本里起来了',
    m.libs.echarts === 'object' && m.libs.Chart === 'function' && m.libs.d3 === 'object', m.libs);
  check('三个库都真的能用（各起一个临时实例）',
    m.canMake.echarts === true && m.canMake.chartjs === true && m.canMake.d3 === true, m.canMake);
  check('ECharts 实例都还活着', m.echa >= 3, m.echa);
  check('D3 画出的 SVG 图元还在', m.d3marks >= 10, m.d3marks);
  check('每张画布都画上了东西（没有空白图）', m.painted === m.canvases && m.canvases > 0, { canvases: m.canvases, ink: m.ink });
  check('卡片数量等于布局数量', m.panels === m.snapshotPanels && m.panels > 0, { panels: m.panels, layout: m.snapshotPanels });
  check('明细表在快照里也有行', m.tableRows > 0, m.tableRows);
  check('样式真的生效（主题令牌与卡片圆角都在）', m.surface !== '' && m.panelRadius !== '0px',
    { surface: m.surface, panelRadius: m.panelRadius });
  check('只读徽标在', m.badge === '快照 · 只读' && /snapshot/.test(m.bodyClass), { badge: m.badge, cls: m.bodyClass });
  const jsErrors = (b.events || []).filter(e =>
    (e.method === 'Log.entryAdded' && e.params.entry.level === 'error'
      && e.params.entry.source !== 'network' && !/favicon/.test(e.params.entry.text || ''))
    || e.method === 'Runtime.exceptionThrown');
  check('打开产物时没有 JS 报错', jsErrors.length === 0,
    jsErrors.map(e => (e.params.entry ? e.params.entry.text : e.params.exceptionDetails?.text)).slice(0, 3));
  fs.writeFileSync(path.join(os.tmpdir(), 'pf-snapshot-last.html'), html); // 留一份给人工复核
} catch (e) {
  check('快照端到端跑通', false, { err: String(e.message || e) });
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(fails.length
  ? `快照产物验收失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `快照产物验收通过：${pass} 项——单文件无外链、三库都活着、图表画上了、主题样式生效、标题带时间戳、明细表非空。`);
process.exit(fails.length ? 1 : 0);
