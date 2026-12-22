// 看板 UI 回归：无头 Chrome（CDP）跑真实页面，校验实测宽度、图表几何、整行规则与拖拽排序。
// 自己起壳：看板布局现在也写进账本，共用开发服务器会把用例里的布局写进用户真实的 data/state.json。
// 种子是仓库账本的只读副本（里面正是这些用例要的样本扫描结果），副本随便写。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8336;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-verify-'));
const seed = path.join(ROOT, 'data', 'state.json');
if (fs.existsSync(seed)) {
  // 种子只提供样本扫描结果：布局不进种子。用例不该跟着用户当前的面板跑
  // （用户的 state.json 里带着 ui 备份，拆开算宽度之类的断言会跟着变）
  const s = JSON.parse(fs.readFileSync(seed, 'utf8'));
  delete s.ui;
  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify(s));
}
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});
const wait = ms => new Promise(r => setTimeout(r, ms));
// 仓库里没有账本就现扫一遍样本目录，保证用例总拿得到数据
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
const fail = [];
const ok = [];
const check = (name, cond, detail) => (cond ? ok : fail).push(name + (detail ? ' :: ' + JSON.stringify(detail) : ''));

try {
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await new Promise(r => setTimeout(r, 1200));

  // app.js 是普通脚本，内部函数都在 window 上，直接调用实测入口
  await b.eval(`(() => {
    window.__mwOf = (type, extra) => {
      const panel = Object.assign({ id: 'dbg', type, dimension: 'month', metric: 'expense', topN: 10 }, extra || {});
      const data = applyFilters({});
      const t0 = performance.now();
      const w = measureMinWidth(panel, data);
      return { type, w, ms: Math.round(performance.now() - t0) };
    };
    return true;
  })`);

  // ---------- 1) 动态实测最小宽度 ----------
  const types = ['line', 'bar', 'pie', 'rank', 'treemap', 'scatter', 'stacked', 'calendar'];
  const widths = {};
  for (const t of types) widths[t] = await b.eval(`window.__mwOf('${t}')`);
  console.log('WIDTHS', JSON.stringify(widths));
  for (const t of types) {
    check(`width:${t} 不贴上限`, widths[t].w < 1200 && widths[t].w >= 260, { w: widths[t].w });
    check(`width:${t} 测量不卡死(<8s)`, widths[t].ms < 8000, { ms: widths[t].ms });
  }
  check('不同类型实测宽度有差异', new Set(types.map(t => widths[t].w)).size >= 4, [...new Set(types.map(t => widths[t].w))]);

  // 内容敏感性：换了维度/条目数，宽��应当跟着变
  const sens = {
    'pie@month': await b.eval(`window.__mwOf('pie', {dimension:'month', topN:6})`),
    'pie@category': await b.eval(`window.__mwOf('pie', {dimension:'category', topN:6})`),
    'pie@source': await b.eval(`window.__mwOf('pie', {dimension:'source', topN:6})`),
    'rank@month': await b.eval(`window.__mwOf('rank', {dimension:'month'})`),
    'rank@source': await b.eval(`window.__mwOf('rank', {dimension:'source'})`),
  };
  console.log('SENS', JSON.stringify(sens));
  check('宽度随内容变化(饼图 category≠month)', sens['pie@category'].w !== sens['pie@month'].w, { m: sens['pie@month'].w, c: sens['pie@category'].w });
  check('宽度随内容变化(排行 source≠month)', sens['rank@source'].w !== sens['rank@month'].w, { m: sens['rank@month'].w, s: sens['rank@source'].w });
  check('宽度随内容变化(饼图 source≠month)', sens['pie@source'].w !== sens['pie@month'].w, { m: sens['pie@month'].w, s: sens['pie@source'].w });

  // ---------- 2) 几何：文字裁切 / 压字 / 出框（判据直接用应用里的 probeBadness，测试不再另写一份） ----------
  // 只有报错时才展开细节，用的也是应用自己的几何函数，免得两份规则各自漂移。
  const GEO_SRC = `(() => {
    const texts = (ec) => {
      const items = [];
      for (const el of ec.getZr().storage.getDisplayList()) {
        if (el.type !== 'tspan' && el.type !== 'text') continue;
        if (el.ignore || (el.style && el.style.invisible)) continue;
        const g = elGlobalBox(el);
        if (!(g.w > 0) || !(g.h > 0)) continue;
        items.push({ g, el, t: String((el.style && el.style.text) ?? '') });
      }
      return items;
    };
    const detail = (ec) => {
      const items = texts(ec);
      const zr = ec.getZr(), W = zr.getWidth(), H = zr.getHeight();
      const hit = [];
      for (const it of items) {
        if (it.g.x < -1 || it.g.y < -1 || it.g.x + it.g.w > W + 1 || it.g.y + it.g.h > H + 1) hit.push('裁切 ' + it.t);
      }
      for (let i = 0; i < items.length && hit.length < 4; i++) {
        for (let j = i + 1; j < items.length && hit.length < 4; j++) {
          const a = items[i], b = items[j];
          if (isAncestor(a.el, b.el) || isAncestor(b.el, a.el)) continue;
          if (quadsOverlap(a.g.q, b.g.q)) hit.push('压字 ' + a.t + ' × ' + b.t);
        }
      }
      return hit;
    };
    const out = [];
    for (const panel of document.querySelectorAll('.panel')) {
      const title = ((panel.querySelector('.panel-head h3') || {}).textContent || '').trim();
      const body = panel && panel.querySelector('.panel-body');
      const host = body && body.querySelector('.chart-host');
      const ec = host && echarts.getInstanceByDom(host);
      const bad = probeBadness(panel);
      out.push({ title, cls: panel.className, panelW: Math.round(panel.getBoundingClientRect().width),
        bodyW: body ? body.clientWidth : 0, bad,
        hit: ec && (bad === '压字' || bad === '裁切') ? detail(ec) : [] });
    }
    return out;
  })`;
  const geo = await b.eval(GEO_SRC);
  console.log('GEO', JSON.stringify(geo));
  for (const g of geo) check(`几何:${g.title}`, g.bad == null, { bad: g.bad, hit: g.hit, panelW: g.panelW, bodyW: g.bodyW });

  // ---------- 2b) 实测宽度的自洽：任何类型 × 任何维度，在这个宽度上一次画成都不许压字/裁切，也不许顶到上限 ----------
  const audit = [];
  for (const t of ['line', 'bar', 'pie', 'rank', 'treemap', 'scatter', 'stacked']) {
    for (const d of ['month', 'day', 'category', 'counterparty', 'source']) {
      audit.push(await b.eval(`(() => {
        const panel = { id: 'aud', type: '${t}', dimension: '${d}', metric: 'expense', topN: 10 };
        const data = applyFilters({});
        const w = panelWidth(panel, data);
        // 与真实卡片同来路：在这个宽度上一次画成，再问判据本身。
        // 探针必须和实卡片同款——类名、--mh、--mw 都要一样，否则量的是另一套几何，结论不作数
        const host = document.createElement('div');
        host.className = 'panel ' + panelClass(panel);
        host.style.cssText = 'position:absolute;left:-99999px;top:0;width:' + w + 'px;height:' + panelMh(panel) + 'px';
        host.style.setProperty('--mh', panelMh(panel) + 'px');
        host.style.setProperty('--mw', w + 'px');
        host.innerHTML = '<div class="panel-head"><h3>t</h3><div class="panel-ops">' + widthModeHtml(panel) + '<button class="btn panel-menu-btn">⋯</button></div></div><div class="panel-body"></div>';
        document.body.appendChild(host);
        const keep = charts.length;
        probeMode = true;
        renderers['${t}'](host.querySelector('.panel-body'), data, Object.assign({}, panel, { id: '__aud__' }));
        probeMode = false;
        const bad = probeBadness(host);
        for (let i = charts.length - 1; i >= keep; i--) { try { charts[i].dispose(); } catch (e) {} }
        charts.length = keep;
        panelCtx.delete('__aud__');
        host.remove();
        return { key: '${t}/${d}', w, bad };
      })`));
    }
  }
  console.log('AUDIT', JSON.stringify(audit));
  check('每种视图都测得出合格宽度(不顶到 1200 上限)', audit.every(a => a.w < 1200), audit.filter(a => a.w >= 1200).map(a => a.key));
  check('实测宽度上一次画成不压字不裁切', audit.every(a => a.bad == null), audit.filter(a => a.bad).map(a => a.key + '=' + a.bad));

  // ---------- 3) 骨架卡片（总览 / 交易明细）：默认占整行 + 不可删除 ----------
  const pin = await b.eval(`(() => {
    const grid = document.getElementById('grid');
    const gw = grid.clientWidth;
    const panels = [...document.querySelectorAll('.panel')].map(p => {
      const t = (p.querySelector('.panel-head h3')||{}).textContent.trim();
      const r = p.getBoundingClientRect();
      const cfg = layout.find(x => x.id === p.dataset.id);
      return { title: t, full: p.classList.contains('full'), w: Math.round(r.width), left: Math.round(r.left), top: Math.round(r.top),
        mwVar: p.style.getPropertyValue('--mw'),
        measured: cfg ? panelWidth(cfg, applyFilters(cfg)) : null };
    });
    return { gw, panels };
  })`);
  console.log('PIN', JSON.stringify(pin));
  const overview = pin.panels.find(p => p.title.includes('总览'));
  const detail = pin.panels.find(p => p.title.includes('交易明细'));
  check('总览存在', !!overview);
  check('交易明细存在', !!detail);
  if (overview) {
    check('总览占满整行', overview.full && Math.abs(overview.w - pin.gw) <= 2, { w: overview.w, gw: pin.gw });
    check('总览独占一行', pin.panels.every(p => p === overview || p.top !== overview.top), pin.panels.map(p => p.title + '@' + p.top));
  }
  if (detail) {
    check('交易明细占满整行', detail.full && Math.abs(detail.w - pin.gw) <= 2, { w: detail.w, gw: pin.gw });
    check('交易明细独占一行', pin.panels.every(p => p === detail || p.top !== detail.top), pin.panels.map(p => p.title + '@' + p.top));
  }

  // 宽度一律实测：任何卡片都不许回退到写死的宽度
  const mwRows = pin.panels.map(p => ({ title: p.title, mwVar: p.mwVar, measured: p.measured }));
  check('每张卡片的 --mw 都等于实测值', pin.panels.every(p => p.measured > 0
    && Math.abs(parseFloat(p.mwVar) - Math.min(p.measured, Math.max(320, pin.gw))) < 0.5), mwRows);
  const fullRows = pin.panels.filter(p => p.full).map(p => ({ title: p.title, mwVar: p.mwVar, measured: p.measured }));
  check('占整行的卡片同样按内容实测最小宽度', fullRows.length >= 2 && fullRows.every(p => parseFloat(p.mwVar) === p.measured), fullRows);

  const menus = await b.eval(`(() => {
    const res = [];
    for (const btn of document.querySelectorAll('.panel .panel-menu-btn')) {
      const panel = btn.closest('.panel');
      const title = (panel.querySelector('.panel-head h3')||{}).textContent.trim();
      btn.click();
      const menu = document.querySelector('.row-menu');
      const items = menu ? [...menu.querySelectorAll('button')].map(x=>x.textContent.trim()) : null;
      // 菜单项的图标：内联 SVG（引用页面里那张 sprite），而不是 ✎ / ✕ / ⊘ / ≡ 这类字符
      const icons = menu ? [...menu.querySelectorAll('button')].map(x => {
        const use = x.querySelector('svg.ico use');
        return use ? (use.getAttribute('href') || '').replace(/^#/, '') : null;
      }) : null;
      res.push({ title, items, icons });
      if (menu) menu.remove();
    }
    return res;
  })`);
  console.log('MENUS', JSON.stringify(menus));
  check('菜单均能打开', menus.every(m => m.items && m.items.length), menus);
  for (const m of menus) {
    if (m.title.includes('总览') || m.title.includes('交易明细')) {
      check(`菜单无删除:${m.title}`, !m.items.some(t => t.includes('删除')), m.items);
      check(`菜单有编辑:${m.title}`, m.items.some(t => t.includes('编辑')), m.items);
    }
  }
  // 图标这条要能被证伪：每一项都得挂上一个真存在的 symbol（#i-xxx），文案里不许再带字符符号
  const spriteIds = await b.eval(`[...document.querySelectorAll('.icon-sprite symbol')].map(s => s.id)`);
  check('菜单项图标全部是页面 sprite 里的内联 SVG',
    menus.every(m => (m.icons || []).every(i => !!i && spriteIds.includes(i))), menus.map(m => ({ title: m.title, icons: m.icons })));
  check('菜单文案不再用 ✎/✕/⊘/≡ 这类字符当图标',
    menus.every(m => (m.items || []).every(t => !/[✎✕⊘≡⇄⎇↪⊞]/u.test(t))), menus.map(m => m.items));

  // ---------- 4) 拖拽 = 插入式排序 ----------
  // 落下之后要先落盘再重画（落盘排在重画前面，用户在这几秒里关窗口才丢不了改动），
  // 所以读完 DOM 得等重画完，不能同步取
  const drag = await b.eval(`(async () => {
    const panels = [...document.querySelectorAll('.panel')];
    const titles = panels.map(p => (p.querySelector('.panel-head h3')||{}).textContent.trim());
    const src = panels[panels.length - 1];       // 最后一个
    const tgt = panels[2];                        // 目标：第 3 个
    const dt = new DataTransfer();
    const head = src.querySelector('.panel-head h3');
    head.dispatchEvent(new MouseEvent('mousedown', {bubbles:true, cancelable:true}));
    const ds = new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer:dt});
    src.dispatchEvent(ds);
    const r = tgt.getBoundingClientRect();
    const before = tgt.classList.contains('drop-before');
    tgt.dispatchEvent(new DragEvent('dragover', {bubbles:true, cancelable:true, dataTransfer:dt, clientX: Math.round(r.left + 5), clientY: Math.round(r.top + 5)}));
    const marker = tgt.classList.contains('drop-before') || tgt.classList.contains('drop-after');
    tgt.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt, clientX: Math.round(r.left + 5), clientY: Math.round(r.top + 5)}));
    await new Promise(res => setTimeout(res, 1500));
    const after = [...document.querySelectorAll('.panel')].map(p => (p.querySelector('.panel-head h3')||{}).textContent.trim());
    return { titles, before, marker, after };
  })`);
  console.log('DRAG', JSON.stringify(drag));
  check('拖拽有落点指示', drag.marker === true, drag);
  check('拖到左半边=插到目标之前', drag.after[2] === drag.titles[drag.titles.length - 1], { before: drag.titles, after: drag.after });
  check('其余卡片顺序不变', JSON.stringify(drag.after.filter(t => t !== drag.titles[drag.titles.length - 1])) === JSON.stringify(drag.titles.slice(0, -1)), { after: drag.after });

  // ---------- 5) 宽度状态：一个下拉小选单（收缩 / 尽量宽 / 占整行），不是按钮也不是勾选框 ----------
  const CARD = '收支月度趋势';
  const peek = t => `(() => {
    const p = [...document.querySelectorAll('.panel')].find(x => (x.querySelector('.panel-head h3')||{}).textContent.trim() === '${t}');
    const grid = document.getElementById('grid');
    const r = p.getBoundingClientRect();
    const sel = p.querySelector('.width-select');
    const mates = [...document.querySelectorAll('.panel')].filter(x => Math.abs(x.getBoundingClientRect().top - r.top) < 2);
    return { tag: sel.tagName, mode: sel.value, label: sel.selectedOptions[0].textContent.trim(),
      opts: [...sel.options].map(o => o.value + '=' + o.textContent.trim()), title: sel.title,
      hasBtn: !!p.querySelector('.width-btn'), hasCheckbox: !!p.querySelector('input[type=checkbox]'),
      w: Math.round(r.width), mw: Math.round(parseFloat(p.style.getPropertyValue('--mw'))),
      gw: Math.round(grid.clientWidth), alone: mates.length === 1 };
  })`;
  const pick = (t, mode) => `(() => {
    const p = [...document.querySelectorAll('.panel')].find(x => (x.querySelector('.panel-head h3')||{}).textContent.trim() === '${t}');
    const sel = p.querySelector('.width-select');
    sel.value = '${mode}';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return null;
  })`;
  const steps = [];
  for (const mode of ['compact', 'wide', 'full']) {
    await b.eval(pick(CARD, mode));
    await new Promise(r => setTimeout(r, 900));
    steps.push({ picked: mode, ...(await b.eval(peek(CARD))) });
  }
  const stored = await b.eval(`() => (layout.find(p => p.title === '${CARD}') || {}).wmode`);
  console.log('MODES', JSON.stringify(steps, null, 1));
  check('宽度状态是下拉小选单，不是按钮也不是勾选框',
    steps.every(s => s.tag === 'SELECT' && !s.hasBtn && !s.hasCheckbox), steps.map(s => ({ tag: s.tag, btn: s.hasBtn, cb: s.hasCheckbox })));
  check('下拉的选项就是那三种状态',
    steps.every(s => JSON.stringify(s.opts) === JSON.stringify(['compact=收缩', 'wide=尽量宽', 'full=占整行'])), steps[0].opts);
  check('框里显示的就是当前状态',
    steps.every(s => s.mode === s.picked && s.label === { compact: '收缩', wide: '尽量宽', full: '占整行' }[s.picked]),
    steps.map(s => s.mode + '/' + s.label));
  const MODE_DESC = { compact: '只占实测最小宽度', wide: '吃掉本行剩下的宽度', full: '独占一整行，宽度随窗口变化' };
  // 提示里还带着当前窗口梯度：卡片内部布局由梯度定，用户得知道自己看到的是哪一档
  const tier = await b.eval(`() => ({ id: document.documentElement.dataset.tier, label: tierProfile().label })`);
  check('提示说明当前状态的含义', steps.every(s => s.title === `宽度状态：${s.label}（${MODE_DESC[s.mode]}）｜窗口梯度：${tier.label}`), { tier, titles: steps.map(s => s.title) });
  const byMode = {};
  for (const s of steps) byMode[s.mode] = s;
  check('收缩=只占实测最小宽度', Math.abs(byMode.compact.w - byMode.compact.mw) <= 3, byMode.compact);
  check('尽量宽=吃掉本行剩余宽度', byMode.wide.w > byMode.wide.mw, byMode.wide);
  check('占整行=独占一行且吃满看板', byMode.full.alone && Math.abs(byMode.full.w - byMode.full.gw) <= 2, byMode.full);
  check('状态写回布局', stored === 'full', { stored });

  // 下拉框要能被原生选单接管：按下它不能启动卡片的拖拽排序
  const dragGuard = await b.eval(`(() => {
    const p = [...document.querySelectorAll('.panel')].find(x => (x.querySelector('.panel-head h3')||{}).textContent.trim() === '${CARD}');
    const sel = p.querySelector('.width-select');
    const titles = [...document.querySelectorAll('.panel')].map(x => (x.querySelector('.panel-head h3')||{}).textContent.trim());
    sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const ds = new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
    p.dispatchEvent(ds);
    const dt = new DataTransfer();
    p.querySelector('.panel-head h3').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const ds2 = new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt });
    p.dispatchEvent(ds2);
    return { fromSelect: ds.defaultPrevented, fromTitle: ds2.defaultPrevented,
      order: [...document.querySelectorAll('.panel')].map(x => (x.querySelector('.panel-head h3')||{}).textContent.trim()),
      titles, notDraggable: sel.getAttribute('draggable') };
  })`);
  console.log('DRAG-GUARD', JSON.stringify(dragGuard));
  check('按下下拉框不启动卡片拖拽', dragGuard.fromSelect === true && dragGuard.notDraggable === 'false', dragGuard);
  check('按标题栏仍能拖拽排序', dragGuard.fromTitle === false, dragGuard);
  check('卡片顺序没被动过', JSON.stringify(dragGuard.order) === JSON.stringify(dragGuard.titles), dragGuard);

  // 占整行是「宽度随窗口动态变化」，不是某个固定的宽值
  await new Promise(r => setTimeout(r, 400));
  await b.eval(`(() => { const c = layout.find(p => p.title === '${CARD}'); c.wmode = 'full'; saveLayout(); renderAll(); return null; })`);
  await new Promise(r => setTimeout(r, 800));
  const dyn = [];
  for (const vw of [1400, 980]) {
    await b.send('Emulation.setDeviceMetricsOverride', { width: vw, height: 900, deviceScaleFactor: 1, mobile: false });
    await new Promise(r => setTimeout(r, 1200));
    dyn.push({ vw, ...(await b.eval(peek(CARD))) });
  }
  await b.send('Emulation.clearDeviceMetricsOverride');
  await new Promise(r => setTimeout(r, 800));
  console.log('DYN', JSON.stringify(dyn));
  check('占整行宽度贴着看板宽', dyn.every(d => d.mode === 'full' && Math.abs(d.w - d.gw) <= 2), dyn);
  check('占整行宽度随窗口变化', dyn.length === 2 && dyn[0].w !== dyn[1].w, dyn.map(d => d.w));
  await b.eval(`(() => { const c = layout.find(p => p.title === '${CARD}'); c.wmode = 'wide'; saveLayout(); renderAll(); return null; })`);
  await new Promise(r => setTimeout(r, 800));

  await b.screenshot(path.join(import.meta.dirname, 'out', 'dash.png'));

  // ---------- 6) 窄视口：卡片不得超出看板容器 ----------
  await b.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
  await new Promise(r => setTimeout(r, 1500));
  await b.eval('renderAll()');
  await new Promise(r => setTimeout(r, 1200));
  const narrow = await b.eval(GEO_SRC);
  console.log('NARROW', JSON.stringify(narrow));
  for (const g of narrow) check(`窄视口几何:${g.title}`, g.bad == null, { bad: g.bad, hit: g.hit, panelW: g.panelW, bodyW: g.bodyW });
  const fit = await b.eval(`(() => {
    const grid = document.getElementById('grid');
    const gr = grid.getBoundingClientRect();
    const bad = [];
    for (const p of document.querySelectorAll('.panel')) {
      const r = p.getBoundingClientRect();
      if (r.right > gr.right + 1 || r.left < gr.left - 1) bad.push((p.querySelector('.panel-head h3')||{}).textContent.trim() + ' L' + Math.round(r.left) + ' R' + Math.round(r.right));
    }
    return { gridL: Math.round(gr.left), gridR: Math.round(gr.right), gridW: Math.round(gr.width), bad };
  })`);
  console.log('FIT', JSON.stringify(fit));
  check('窄视口卡片不超出看板容器', fit.bad.length === 0, fit);
  await b.screenshot(path.join(import.meta.dirname, 'out', 'dash-narrow.png'));

  // ---------- 7) 日历 SVG 自适应 ----------
  await b.send('Emulation.clearDeviceMetricsOverride');
  await new Promise(r => setTimeout(r, 800));
  const cal1 = await b.eval(`(() => {
    layout.push({ id: uid(), type: 'calendar', title: '日历热力', dimension: 'day', metric: 'expense' });
    saveLayout(); renderAll();
    return null;
  })`);
  void cal1;
  await new Promise(r => setTimeout(r, 1200));
  const calA = await b.eval(`(() => {
    const p = [...document.querySelectorAll('.panel')].find(p => (p.querySelector('.panel-head h3')||{}).textContent.trim() === '日历热力');
    if (!p) return { err: 'no cal' };
    const svg = p.querySelector('svg.cal-svg');
    const body = p.querySelector('.panel-body');
    return { svgW: svg ? Math.round(parseFloat(svg.getAttribute('width'))) : null, bodyW: body.clientWidth, panelW: Math.round(p.getBoundingClientRect().width) };
  })`);
  console.log('CAL-WIDE', JSON.stringify(calA));
  check('日历 SVG 装得下(宽视口)', calA.svgW != null && calA.svgW <= calA.bodyW + 1, calA);

  await b.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
  await new Promise(r => setTimeout(r, 1500));
  const calB = await b.eval(`(() => {
    const p = [...document.querySelectorAll('.panel')].find(p => (p.querySelector('.panel-head h3')||{}).textContent.trim() === '日历热力');
    if (!p) return { err: 'no cal' };
    const svg = p.querySelector('svg.cal-svg');
    const body = p.querySelector('.panel-body');
    return { svgW: svg ? Math.round(parseFloat(svg.getAttribute('width'))) : null, bodyW: body.clientWidth, panelW: Math.round(p.getBoundingClientRect().width) };
  })`);
  console.log('CAL-NARROW', JSON.stringify(calB));
  check('日历 SVG 随容器重排(窄视口)', calB.svgW != null && calB.svgW <= calB.bodyW + 1, calB);
  check('日历随视口变窄而重排', calB.svgW !== calA.svgW || calB.bodyW === calA.bodyW, { a: calA, b: calB });

  // ---------- 8) 整理卡片：拖行首手柄调顺序 ----------
  await b.send('Emulation.clearDeviceMetricsOverride');
  await new Promise(r => setTimeout(r, 600));
  const org = await b.eval(`(async () => {
    openOrganize();
    const menuLabels = (li) => {
      li.querySelector('.organize-menu').click();
      const menu = document.querySelector('.row-menu');
      const labels = menu ? [...menu.querySelectorAll('button, .menu-item')].map(x => x.textContent.trim()) : [];
      // 收起菜单要走用户真实的那条路（在别处按下）。不能拿 Esc：Esc 是「关掉最上层的那一层」，
      // 早先这里按 Esc 会把整理卡片这个弹窗一起关掉，后面的拖拽就量在一张 display:none 的列表上——
      // 每个格子的 rect 都是 0，落点判据全部失效（表现为「点了有变化、但插到了下一张后面」）
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      return labels;
    };
    const items = () => [...document.querySelectorAll('#organizeList .organize-item')].map(li => ({
      id: li.dataset.id,
      title: (li.querySelector('.organize-title')||{}).textContent.trim(),
      kind: (li.querySelector('.organize-kind')||{}).textContent.trim(),
      skeleton: !!li.querySelector('.organize-skeleton'),
      mwval: (li.querySelector('.organize-mwval') || {}).textContent.trim() || null,
      mode: (li.querySelector('.width-select') || {}).value || null,
      modeLabel: (li.querySelector('.width-select') || { selectedOptions: [{}] }).selectedOptions[0].textContent.trim(),
      checkboxes: li.querySelectorAll('input[type=checkbox]').length,
      widthBtns: li.querySelectorAll('.width-btn').length,
      // 同一张卡片在看板上的下拉状态，必须和整理列表里的一致
      boardMode: (() => { const p = [...document.querySelectorAll('#grid .panel')].find(x => x.dataset.id === li.dataset.id); const s2 = p && p.querySelector('.width-select'); return s2 ? s2.value : null; })(),
      menu: menuLabels(li),
    }));
    const before = items();
    const openBeforeDrag = !document.getElementById('organizeModal').classList.contains('hidden');
    const last = [...document.querySelectorAll('#organizeList .organize-item')].pop();
    const second = [...document.querySelectorAll('#organizeList .organize-item')][2];
    const secondH = Math.round(second.getBoundingClientRect().height);
    const dt = new DataTransfer();
    last.dispatchEvent(new DragEvent('dragstart', {bubbles:true, cancelable:true, dataTransfer:dt}));
    const r = second.getBoundingClientRect();
    second.dispatchEvent(new DragEvent('dragover', {bubbles:true, cancelable:true, dataTransfer:dt, clientX: Math.round(r.left+5), clientY: Math.round(r.top+3)}));
    const marker = second.classList.contains('drop-before');
    second.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:dt, clientX: Math.round(r.left+5), clientY: Math.round(r.top+3)}));
    // 整理列表改完顺序要先落盘再重画，等重画完再读看板上的顺序
    await new Promise(res => setTimeout(res, 1500));
    const after = items().map(i => i.title);
    const board = [...document.querySelectorAll('#grid .panel')].map(p => (p.querySelector('.panel-head h3')||{}).textContent.trim());
    closeOrganize();
    return { before, marker, after, board, open: openBeforeDrag, rHeight: secondH };
  })`);
  console.log('ORGANIZE', JSON.stringify(org));
  const orgBefore = org.before.map(i => i.title);
  check('整理列表拖拽前弹窗还在（拖拽量的是真实几何）', org.open === true && org.rHeight > 6, org);
  check('整理列表：骨架卡片（总览/明细）不可删除', org.before.filter(i => i.skeleton).every(i => !i.menu.some(l => l.includes('删除'))) && org.before.filter(i => i.skeleton).length >= 2, org.before);
  check('整理列表：每张都标了卡片名与视图种类', org.before.every(i => i.title && i.kind), org.before.map(i => ({ title: i.title, kind: i.kind })));
  check('整理列表：每张都显示实测最小宽度', org.before.every(i => /^实测最小宽度 \d+px$/.test(i.mwval || '')), org.before.map(i => ({ title: i.title, skeleton: i.skeleton, mwval: i.mwval })));
  check('整理列表：每张（含骨架卡片）都有宽度状态下拉框，且没有勾选框/循环按钮', org.before.every(i => ['compact', 'wide', 'full'].includes(i.mode) && i.checkboxes === 0 && i.widthBtns === 0), org.before.map(i => ({ title: i.title, mode: i.mode, checkboxes: i.checkboxes, widthBtns: i.widthBtns })));
  check('整理列表的状态与看板卡片头一致', org.before.every(i => i.mode === i.boardMode && i.modeLabel === ({ compact: '收缩', wide: '尽量宽', full: '占整行' })[i.mode]), org.before.map(i => ({ title: i.title, mode: i.mode, label: i.modeLabel, boardMode: i.boardMode })));
  check('整理列表：每张都能编辑，普通卡片还能删除', org.before.every(i => i.menu.some(l => l.includes('编辑'))) && org.before.filter(i => !i.skeleton).every(i => i.menu.some(l => l.includes('删除'))), org.before.map(i => ({ title: i.title, skeleton: i.skeleton, menu: i.menu })));
  check('整理列表拖拽有落点指示', org.marker === true, org);
  check('整理列表上半边=插到之前', org.after[2] === orgBefore[orgBefore.length - 1], { before: orgBefore, after: org.after });
  check('看板顺序随之更新', org.board[2] === orgBefore[orgBefore.length - 1], { board: org.board });

  // ---------- 8b) 骨架卡片（总览 / 交易明细）宽度锁定为「占整行」，其它档位变灰；普通卡片仍可改 ----------
  const surfaces = await b.eval(`async function () {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const SKEL = '总览';
    const NORM = '收支月度趋势';
    const pickMode = (sel, mode) => { sel.value = mode; sel.dispatchEvent(new Event('change', { bubbles: true })); };
    const readSel = sel => ({ value: sel.value, opts: [...sel.options].map(o => o.value + (o.disabled ? '(灰)' : '')).join(','), title: sel.title });
    const boardSel = t => {
      const p = [...document.querySelectorAll('.panel')].find(x => (x.querySelector('.panel-head h3') || {}).textContent.trim() === t);
      return p.querySelector('.width-select');
    };
    const rowSel = t => [...document.querySelectorAll('#organizeList .organize-item')]
      .find(x => (x.querySelector('.organize-title') || {}).textContent.trim() === t).querySelector('.width-select');
    // 看板卡片头：骨架卡默认占整行、其它档位变灰；强选「收缩」被挡回
    const skelBoard0 = readSel(boardSel(SKEL));
    pickMode(boardSel(SKEL), 'compact');
    await sleep(800);
    const skelBoard1 = readSel(boardSel(SKEL));
    // 整理列表：骨架卡同样锁死
    openOrganize();
    const skelList0 = readSel(rowSel(SKEL));
    pickMode(rowSel(SKEL), 'wide');
    await sleep(800);
    const skelList1 = readSel(rowSel(SKEL));
    // 普通卡片对照：仍可改宽度（证明没有把所有卡都锁死）
    pickMode(rowSel(NORM), 'compact');
    await sleep(800);
    const normList = readSel(rowSel(NORM));
    closeOrganize();
    // 编辑器：骨架卡同样锁死、其它档位变灰、说明文案写明固定
    openModal(layout.find(p => p.title === SKEL));
    const editorSel = document.getElementById('pWidth');
    const skelEditor0 = readSel(editorSel);
    const desc0 = document.getElementById('pWidthDesc').textContent;
    pickMode(editorSel, 'compact');
    const skelEditor1 = readSel(editorSel);
    const desc1 = document.getElementById('pWidthDesc').textContent;
    document.getElementById('btnModalCancel').click();
    // 复原普通卡片，后续用例按默认宽度跑
    openOrganize(); pickMode(rowSel(NORM), 'wide'); await sleep(600); closeOrganize();
    return { skelBoard0, skelBoard1, skelList0, skelList1, normList, skelEditor0, skelEditor1, desc0, desc1 };
  }`);
  console.log('SURFACES', JSON.stringify(surfaces));
  check('骨架卡片固定占整行', surfaces.skelBoard0.value === 'full' && surfaces.skelBoard1.value === 'full', surfaces);
  check('骨架卡片：其它档位变灰', surfaces.skelBoard1.opts === 'compact(灰),wide(灰),full', surfaces.skelBoard1);
  check('骨架卡片提示写明固定占整行', surfaces.skelBoard0.title.includes('骨架卡片固定占整行'), surfaces.skelBoard0.title);
  check('骨架卡片强选收缩/尽量宽被挡回', surfaces.skelBoard1.value === 'full' && surfaces.skelList1.value === 'full', surfaces);
  check('骨架卡片编辑器同样锁死并置灰', surfaces.skelEditor0.value === 'full' && surfaces.skelEditor0.opts === 'compact(灰),wide(灰),full', surfaces.skelEditor0);
  check('骨架卡片宽度说明写明占整行', surfaces.desc0 === '独占一整行，宽度随窗口变化' && surfaces.desc1 === '独占一整行，宽度随窗口变化', surfaces);
  check('普通卡片仍可改宽度（未被一并锁死）', surfaces.normList.value === 'compact', surfaces.normList);

  // ---------- 8c) 老布局字段迁移：wide / pinned 合成三态，旧字段不再写回 ----------
  const mig = await b.eval(`(() => {
    const legacy = [
      { id: 'a', type: 'stats', title: '总览', pinned: true, wide: true, span: 3 },
      { id: 'b', type: 'pie', title: '关掉的', wide: false, mwLevel: 'compact', span: 1 },
      { id: 'c', type: 'line', title: '没标记的' },
      { id: 'd', type: 'table', title: '交易明细', pinned: true },
    ];
    return normalizeLayout(legacy).map(p => ({ id: p.id, wmode: p.wmode, skeleton: p.skeleton,
      legacy: ['wide', 'pinned', 'span', 'mwLevel'].filter(k => k in p) }));
  })`);
  console.log('MIG', JSON.stringify(mig));
  check('老布局：pinned 卡片迁成占整行 + 骨架', mig.filter(m => m.id === 'a' || m.id === 'd').every(m => m.wmode === 'full' && m.skeleton === true), mig);
  check('老布局：wide:false 迁成收缩', (mig.find(m => m.id === 'b') || {}).wmode === 'compact', mig);
  check('老布局：没标记的迁成尽量宽', (mig.find(m => m.id === 'c') || {}).wmode === 'wide' && mig.find(m => m.id === 'c').skeleton === false, mig);
  check('老布局：旧字段不再写回', mig.every(m => m.legacy.length === 0), mig.map(m => ({ id: m.id, legacy: m.legacy })));

  // ---------- 术语口径：卡片=面板，所以 stats 这个视图种类不能叫「统计卡片」 ----------
  const names = await b.eval(`function () {
    const opts = [...document.querySelectorAll('#pType option')].map(o => o.textContent.trim());
    return { opts, stats: opts[0], kinds: [...document.querySelectorAll('#organizeList .organize-kind')].map(k => k.textContent.trim()) };
  }`);
  check('视图类型选项：stats 名为「总览卡片」', names.stats === '总览卡片', names.opts);
  check('界面文案不再出现「统计卡片」', !names.opts.some(t => t.includes('统计卡片')) && !names.kinds.some(t => t.includes('统计卡片')), names);

  // ---------- 8) 重渲染不该把用户弹回顶部 ----------
  const scroll = await b.eval(`async function () {
    const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const sel = () => [...document.querySelectorAll('.panel .width-select')]
      .find(x => x.closest('.panel').querySelector('.panel-head h3').textContent.trim() === '支出分类占比');
    const pickMode = mode => { sel().value = mode; sel().dispatchEvent(new Event('change', { bubbles: true })); };
    const sc = document.querySelector('main');
    sc.scrollTop = 420;
    await raf2();
    const t0 = sc.scrollTop;
    pickMode('full');
    await raf2();
    const t1 = sc.scrollTop;
    pickMode('compact');
    await raf2();
    const t2 = sc.scrollTop;
    const shown = !document.getElementById('toTop').classList.contains('hidden');
    document.getElementById('toTop').click();
    for (let i = 0; i < 40 && sc.scrollTop > 4; i++) await new Promise(r => setTimeout(r, 50));
    pickMode('wide');
    await raf2();
    return { t0, t1, t2, shown, after: sc.scrollTop, scrollable: sc.scrollHeight > sc.clientHeight };
  }`);
  check('改宽度状态重渲染后停在原处', scroll.t0 > 300 && Math.abs(scroll.t1 - scroll.t0) <= 2 && Math.abs(scroll.t2 - scroll.t0) <= 2, scroll);
  check('滚下去后出现「回到顶部」按钮', scroll.shown === true, scroll);
  check('点「回到顶部」回到顶部', scroll.after <= 4, scroll);

  // ---------- 9) 明细编辑里空属性的占位大小 ----------
  const blank = await b.eval(`async function () {
    for (const t of applyFilters({}).slice(0, 12)) {
      await openEditModal(t);
      await new Promise(r => setTimeout(r, 350));
      const cells = [...document.querySelectorAll('#partsList .pv.blank')].map(el => {
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        return { text: el.textContent, h: Math.round(r.height), padTop: cs.paddingTop, border: cs.borderTopStyle };
      });
      if (cells.length) {
        const big = [...document.querySelectorAll('#partsList .pv')].filter(el => el.getBoundingClientRect().height > 40).length;
        $('#editModal').classList.add('hidden');
        return { id: t.id, n: cells.length, big, cells: cells.slice(0, 3) };
      }
    }
    $('#editModal').classList.add('hidden');
    return { n: 0 };
  }`);
  check('空属性是一行高的小占位（无内边距、无虚线框）', blank.n > 0
    && blank.cells.every(c => c.h <= 22 && c.padTop === '0px' && c.border !== 'dashed') && blank.big === 0, blank);

  // ---------- 10) 窗口层级按操作顺序，不按类型 ----------
  const z = await b.eval(`async function () {
    const zOf = id => parseInt(document.getElementById(id).style.zIndex || '0', 10);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    document.querySelector('.table-bar button[data-act="drill"]').click();
    await sleep(200);
    const drill1 = zOf('drillModal');
    openOrganize();
    await sleep(200);
    const aboveNew = zOf('organizeModal') > zOf('drillModal');
    document.querySelector('#drillModal .drill-head')
      .dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true }));
    await sleep(60);
    const backOnTop = zOf('drillModal') > zOf('organizeModal');
    closeOrganize();
    $('#drillModal').classList.add('hidden');
    return { drill1, org1: zOf('organizeModal'), aboveNew, backOnTop };
  }`);
  check('新弹出的窗口压在旧窗口之上', z.aboveNew === true, z);
  check('点过的窗口回到最顶', z.backOnTop === true, z);

  // ---------- 11) 布局持久化：存了 6 张卡片时，刷新不能把看板悄悄重置回默认 ----------
  // 曾经的坑：loadLayout 里那段「旧默认布局迁移」判断读到了尚未初始化的 const（暂时性死区），
  // 异常被外层 catch 吞掉，于是只有 6 张卡片的布局每次刷新都退回默认——正好是默认张数，人人踩中
  const custom = await b.eval(`(() => {
    const list = [
      { id: 'k1', type: 'stats', title: '总览', skeleton: true, wmode: 'full' },
      { id: 'k2', type: 'bar', title: '对方排行', dimension: 'counterparty', metric: 'expense', wmode: 'wide' },
      { id: 'k3', type: 'treemap', title: '分类矩形', dimension: 'category', metric: 'expense', wmode: 'wide' },
      { id: 'k4', type: 'scatter', title: '现金散点', dimension: 'day', metric: 'expense', wmode: 'wide' },
      { id: 'k5', type: 'calendar', title: '日历热力', dimension: 'day', metric: 'expense', wmode: 'compact' },
      { id: 'k6', type: 'table', title: '交易明细', skeleton: true, wmode: 'full' },
    ];
    layout = list; saveLayout(); renderAll();
    return list.map(p => p.title);
  })`);
  // 布局写进账本是合并写的（有几百毫秒的合并窗），刷新前先等它落盘
  await new Promise(r => setTimeout(r, 900));
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await new Promise(r => setTimeout(r, 1200));
  const reloaded = await b.eval(`() => [...document.querySelectorAll('.panel .panel-head h3')].map(h => h.textContent.trim())`);
  check('6 张卡片的布局刷新后原样恢复', JSON.stringify(reloaded) === JSON.stringify(custom), { want: custom, got: reloaded });
  check('恢复的卡片宽度状态也在', await b.eval(`() => (layout.find(p => p.title === '日历热力') || {}).wmode`) === 'compact');
  await b.eval(`(() => { layout = normalizeLayout(defaultLayout()); saveLayout(); renderAll(); return 1; })`);

  // ---------- 12) 宿主能力分支：导出落盘与分享网址都跟着本端的真实能力走 ----------
  // 桌面壳（Tauri）有原生保存对话框、但没有监听端口；Express 与纯浏览器正好相反。
  // 曾经的两个坑：分享弹窗里出现 http://localhost:0（看着能点、其实谁都打不开），
  // 以及 caps.nativeSave 只是宿主的一句声明、前端从来没读过它。
  // 桌面壳在 CI 里跑不起来，这里用桩把「宿主有/没有这项能力」两种答复演出来，口径仍是前端自己的分支。
  const dl = await b.eval(`(() => {
    const names = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { names.push(this.download); };
    return saveFile('桩.csv', 'x', 'text/csv;charset=utf-8')
      .then(where => { HTMLAnchorElement.prototype.click = orig; return { where, names }; });
  })`);
  check('没有原生保存时落回下载链接', dl.where === '已下载' && dl.names.length === 1, dl);

  // 打桩打在哪：public/app.js 现在是打包产物（IIFE），模块之间的引用是静态绑定，
  // 给 window 上那个名字重新赋值影响不到任何调用点——所以桩必须打在前端真正持有的那个对象上：
  // getKernel() 是缓存的同一个内核单例，改它的方法才会被 saveFile 看见。
  const nat = await b.eval(`(async () => {
    const k = await getKernel();
    const hadSave = Object.prototype.hasOwnProperty.call(k, 'saveFile');
    const origSave = k.saveFile, origCaps = stateInfo.caps;
    const calls = [];
    let cancel = false;
    stateInfo.caps = { nativeSave: true };
    k.saveFile = async (name, text) => { calls.push([name, text.length]); return cancel ? null : 'C:/导出/' + name; };
    const saved = await saveFile('a.csv', 'xx', 'text/csv;charset=utf-8');
    cancel = true;
    const cancelled = await saveFile('b.csv', 'yyy', 'text/html;charset=utf-8');
    if (hadSave) k.saveFile = origSave; else delete k.saveFile;
    stateInfo.caps = origCaps;
    return { saved, cancelled, calls };
  })`);
  check('原生保存报出宿主给的真实路径', nat.saved === '已保存到 C:/导出/a.csv', nat);
  check('对话框里取消不报「已保存」', nat.cancelled === null, nat);
  check('文件名与正文都交给宿主写', JSON.stringify(nat.calls) === '[["a.csv",2],["b.csv",3]]', nat.calls);

  const shareHttp = await b.eval(`(() => {
    document.querySelector('#btnShare').click();
    return new Promise(res => setTimeout(() => res({
      lanHidden: document.querySelector('#shareLan').classList.contains('hidden'),
      offHidden: document.querySelector('#shareLanOff').classList.contains('hidden'),
      url: document.querySelector('#shareUrl').textContent.trim(),
    }), 800));
  })`);
  check('HTTP 端分享给出带端口的网址',
    !shareHttp.lanHidden && shareHttp.offHidden && /:\d+$/.test(shareHttp.url) && !shareHttp.url.endsWith(':0'), shareHttp);

  // 同上：桩打在真内核单例上——这一端没有监听端口时，share 的答复就是 null
  const shareLocal = await b.eval(`(async () => {
    const k = await getKernel();
    const orig = k.share;
    k.share = async () => null;
    document.querySelector('#btnShare').click();
    await new Promise(r => setTimeout(r, 800));
    k.share = orig;
    return {
      lanHidden: document.querySelector('#shareLan').classList.contains('hidden'),
      offHidden: document.querySelector('#shareLanOff').classList.contains('hidden'),
    };
  })`);
  check('这一端没有网址时改说快照那条路', shareLocal.lanHidden && !shareLocal.offHidden, shareLocal);

  // ---------- 9) 时间轴视图的日期范围：按月/按日（含日历/堆叠）可限定区间，其它视图不显示该输入 ----------
  const ta = await b.eval(`(() => {
    const saveTxns = txns, saveF = { ...filters };
    filters.from = ''; filters.to = ''; filters.direction = 'all'; filters.keyword = ''; filters.includeExcluded = true;
    txns = [
      { day: '2026-01-01', amount: 1, direction: 'expense', counterparty: 'a', description: '', category: '', account: '', excluded: false },
      { day: '2026-01-15', amount: 1, direction: 'expense', counterparty: 'b', description: '', category: '', account: '', excluded: false },
      { day: '2026-02-01', amount: 1, direction: 'expense', counterparty: 'c', description: '', category: '', account: '', excluded: false },
    ];
    const all = applyFilters({}).length;
    const jan = applyFilters({ from: '2026-01-01', to: '2026-01-31' }).length;
    const one = applyFilters({ from: '2026-01-01', to: '2026-01-01' }).length;
    const kw = applyFilters({ keyword: 'b' }).length;
    const out = {
      all, jan, one, kw,
      lineMonth: isTimeAxis({ type: 'line', dimension: 'month' }),
      lineDay: isTimeAxis({ type: 'line', dimension: 'day' }),
      cal: isTimeAxis({ type: 'calendar' }),
      stacked: isTimeAxis({ type: 'stacked' }),
      lineCat: isTimeAxis({ type: 'line', dimension: 'category' }),
      pieCat: isTimeAxis({ type: 'pie', dimension: 'category' }),
      table: isTimeAxis({ type: 'table' }),
    };
    txns = saveTxns; Object.assign(filters, saveF);
    return out;
  })`);
  console.log('TIMERANGE', JSON.stringify(ta));
  check('日期范围：不限区间=全部', ta.all === 3, ta);
  check('日期范围：按月区间只留 1 月', ta.jan === 2, ta);
  check('日期范围：单日区间只留当天', ta.one === 1, ta);
  check('日期范围与卡片关键词叠加', ta.kw === 1, ta);
  check('时间轴判定：按月/按日/日历/堆叠都是', ta.lineMonth && ta.lineDay && ta.cal && ta.stacked, ta);
  check('非时间轴判定：按分类折线/饼图/明细表不是', !ta.lineCat && !ta.pieCat && !ta.table, ta);

  const modal = await b.eval(`(() => {
    const d = () => getComputedStyle(document.getElementById('dateRow')).display;
    openModal(null);                       // 默认 折线 + 按月 = 时间轴
    const shown = d() !== 'none';
    document.getElementById('pType').value = 'pie';
    document.getElementById('pDimension').value = 'category';
    document.getElementById('pType').dispatchEvent(new Event('change', { bubbles: true }));
    const hidden = d() === 'none';          // 饼图 + 按分类 = 非时间轴
    document.getElementById('pType').value = 'line';
    document.getElementById('pDimension').value = 'month';
    document.getElementById('pType').dispatchEvent(new Event('change', { bubbles: true }));
    const shown2 = d() !== 'none';          // 折线 + 按月 = 时间轴
    document.getElementById('btnModalCancel').click();
    return { shown, hidden, shown2 };
  })`);
  check('编辑器：时间轴视图显示日期范围输入', modal.shown && modal.shown2, modal);
  check('编辑器：非时间轴视图隐藏日期范围输入', modal.hidden, modal);

  // ---------- 10) 日历热力图：最小高由内容决定，卡片里不留大片空白 ----------
  const cal = await b.eval(async () => {
    // 默认布局里没有日历卡：放一张进去量，量完换回原来的布局
    const backup = layout;
    layout = normalizeLayout([...defaultLayout(),
      { id: 'cal-probe', type: 'calendar', dimension: 'day', metric: 'expense', title: '日历热力', wmode: 'full' }]);
    renderAll();
    await new Promise(r => setTimeout(r, 1200));
    const card = [...document.querySelectorAll('#grid .panel')]
      .find(p => ((p.querySelector('.panel-head h3') || {}).textContent || '').trim() === '日历热力');
    if (!card) { layout = backup; renderAll(); return { err: 'no calendar card' }; }
    const body = card.querySelector('.panel-body');
    const svg = card.querySelector('.cal-svg');
    if (!svg) { layout = backup; renderAll(); return { err: 'no svg' }; }
    const out = {
      mh: parseFloat(getComputedStyle(card).getPropertyValue('--mh')),
      bodyH: Math.round(body.getBoundingClientRect().height),
      svgH: Math.round(svg.getBoundingClientRect().height),
      cardH: Math.round(card.getBoundingClientRect().height),
    };
    layout = backup; renderAll();
    return out;
  });
  check('日历热力图：最小高不再写死 320', cal.mh < 320, cal);
  check('日历热力图：最小高=卡片头+内容高度', Math.abs(cal.mh - (34 + cal.svgH)) <= 2, cal);
  check('日历热力图：内容区与内容等高（没有大片空白）', Math.abs(cal.bodyH - cal.svgH) <= 2, cal);
  check('日历热力图：外框按行规则算（mh + 内边距 + 边框）', Math.abs(cal.cardH - (cal.mh + 30)) <= 2, cal);

  // ---------- 11) 编辑卡片：这个视图用不上的选项要禁用，并写清它实际怎么分类 ----------
  const caps = await b.eval(async () => {
    const pick = async (type, dim) => {
      openModal(null);
      document.getElementById('pType').value = type;
      document.getElementById('pDimension').value = dim;
      document.getElementById('pType').dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 120));
      const d = document.getElementById('pDimension');
      const m = document.getElementById('pMetric');
      const n = document.getElementById('pTopN');
      const out = {
        dimDisabled: d.disabled, dimValue: d.value,
        dimOpts: [...d.options].map(o => o.value + (o.disabled ? '(灰)' : '')).join(','),
        dimNote: (document.getElementById('pDimensionNote').textContent || '').trim(),
        mDisabled: m.disabled,
        mOpts: [...m.options].map(o => o.value + (o.disabled ? '(灰)' : '')).join(','),
        mNote: (document.getElementById('pMetricNote').textContent || '').trim(),
        nDisabled: n.disabled,
        nLabel: document.getElementById('pTopNLabel').textContent.trim(),
        nNote: (document.getElementById('pTopNNote').textContent || '').trim(),
      };
      document.getElementById('btnModalCancel').click();
      return out;
    };
    return {
      calendar: await pick('calendar', 'day'),
      scatter: await pick('scatter', 'month'),
      stacked: await pick('stacked', 'month'),
      line: await pick('line', 'month'),
    };
  });
  console.log('CAPS', JSON.stringify(caps));
  check('日历热力图：统计维度整个禁用，并说明它固定按日', caps.calendar.dimDisabled
    && caps.calendar.dimValue === 'day' && caps.calendar.dimNote.length > 0, caps.calendar);
  check('日历热力图：「收入+支出对比」置灰（只按单一指标着色）', caps.calendar.mOpts.includes('all(灰)'), caps.calendar);
  check('散点图：统计维度与统计指标都禁用，并各给一句说明',
    caps.scatter.dimDisabled && caps.scatter.mDisabled
    && caps.scatter.dimNote.length > 0 && caps.scatter.mNote.length > 0, caps.scatter);
  check('堆叠柱：统计维度只剩月/日可选，其余置灰并说明',
    !caps.stacked.dimDisabled && caps.stacked.dimOpts.startsWith('month,day')
    && caps.stacked.dimOpts.includes('category(灰)') && caps.stacked.dimNote.length > 0, caps.stacked);
  check('堆叠柱：TopN 说明改成分类数', caps.stacked.nLabel.includes('分类数'), caps.stacked);
  check('折线图：统计维度与统计指标都有效，不置灰也不加说明',
    !caps.line.dimDisabled && !caps.line.dimOpts.includes('(灰)') && !caps.line.mOpts.includes('(灰)')
    && caps.line.dimNote === '' && caps.line.mNote === '', caps.line);
  check('TopN 只在饼图/排行/堆叠柱可用，其余视图禁用并说明',
    caps.line.nDisabled && caps.line.nNote.length > 0
    && caps.calendar.nDisabled && caps.scatter.nDisabled
    && !caps.stacked.nDisabled, caps);

  // ---------- 12) 解去重：拆开 → 逐条撤销 → 重新合并 ----------
  // 这个用例的 Chrome 没开自动应答原生对话框：流程能走通，就说明不再依赖 confirm()
  const splitRow = await b.eval(() => {
    const hit = [...document.querySelectorAll('table.data tbody tr')].find(r => /来源/.test(r.textContent));
    if (!hit) return { err: 'no multi-source row' };
    hit.querySelector('.row-menu-btn').click();
    return { id: hit.dataset.id, src: hit.querySelector('td:last-child').textContent.trim() };
  });
  await wait(300);
  const splitMenu = await b.eval(() => {
    const m = document.querySelector('.row-menu');
    return m ? [...m.querySelectorAll('button')].map(x => x.textContent.trim()) : null;
  });
  check('多来源的行菜单里有「解去重」', !!splitMenu && splitMenu.some(x => x.includes('解去重')), splitMenu);
  await b.eval(() => {
    const m = document.querySelector('.row-menu');
    const btn = [...m.querySelectorAll('button')].find(x => x.textContent.includes('解去重'));
    btn.click();
    return true;
  });
  await wait(300);
  // 确认框必须是应用自己的弹窗（不是系统对话框）
  const confirmUi = await b.eval(() => {
    const m = document.getElementById('confirmModal');
    return { shown: m && !m.classList.contains('hidden'), text: (document.getElementById('confirmText') || {}).textContent };
  });
  check('解去重前弹出应用内确认框', confirmUi.shown && /拆回/.test(confirmUi.text || ''), confirmUi);
  await b.eval(() => { document.getElementById('btnConfirmOk').click(); return true; });
  await wait(1500);
  const afterSplit = await b.eval(() => {
    const rows = [...document.querySelectorAll('table.data tbody tr')].map(r => r.querySelector('td:last-child').textContent.trim());
    return { detachedRows: rows.filter(x => /已解去重/.test(x)).length, rows };
  });
  check('点确定后该行被拆成多笔（各自标「已解去重」）', afterSplit.detachedRows >= 2, afterSplit);

  // 逐条撤销：拆开后的行菜单给的是「重新并入」
  const restoreMenu = await b.eval(() => {
    const hit = [...document.querySelectorAll('table.data tbody tr')].find(r => /已解去重/.test(r.textContent));
    if (!hit) return { err: 'no detached row' };
    hit.querySelector('.row-menu-btn').click();
    return { ok: true };
  });
  await wait(300);
  const restoreItems = await b.eval(() => {
    const m = document.querySelector('.row-menu');
    return m ? [...m.querySelectorAll('button')].map(x => x.textContent.trim()) : null;
  });
  check('拆开后的行菜单给的是「重新并入」', !!restoreItems && restoreItems.some(x => x.includes('重新并入')), restoreItems);
  await b.eval(() => {
    const m = document.querySelector('.row-menu');
    const btn = [...m.querySelectorAll('button')].find(x => x.textContent.includes('重新并入'));
    btn.click();
    return true;
  });
  await wait(1500);
  const mid = await b.eval(() => {
    const rows = [...document.querySelectorAll('table.data tbody tr')].map(r => r.querySelector('td:last-child').textContent.trim());
    return { detachedRows: rows.filter(x => /已解去重/.test(x)).length };
  });
  check('撤销一条后只剩一条还处于解去重状态', mid.detachedRows === 1, mid);
  // 剩下那条也撤销 → 重新合并
  await b.eval(() => {
    const hit = [...document.querySelectorAll('table.data tbody tr')].find(r => /已解去重/.test(r.textContent));
    hit.querySelector('.row-menu-btn').click();
    return true;
  });
  await wait(300);
  await b.eval(() => {
    const m = document.querySelector('.row-menu');
    const btn = [...m.querySelectorAll('button')].find(x => x.textContent.includes('重新并入'));
    btn.click();
    return true;
  });
  await wait(1500);
  const merged = await b.eval(() => {
    const rows = [...document.querySelectorAll('table.data tbody tr')].map(r => r.querySelector('td:last-child').textContent.trim());
    return { detachedRows: rows.filter(x => /已解去重/.test(x)).length, multiRows: rows.filter(x => /来源/.test(x)).length };
  });
  check('全部撤销后重新合并（没有已解去重的行）', merged.detachedRows === 0 && merged.multiRows > 0, merged);

  // ---------- 13) 扫描要有逐文件进度：大目录扫描时界面不能只有一个转圈按钮 ----------
  // 小目录几十毫秒就扫完，进度带闪一下谁都抓不到（那不是没实现，是没东西可看），
  // 所以这里先造一个 40 个文件的目录：真机上的大目录也长这样
  const bulkDir = path.join(tmp, 'scan-progress');
  fs.mkdirSync(bulkDir, { recursive: true });
  for (let i = 0; i < 40; i++) {
    fs.writeFileSync(
      path.join(bulkDir, `p${String(i).padStart(2, '0')}.csv`),
      `日期,金额,收支,对方,摘要,分类,账户\n2026-01-${String((i % 28) + 1).padStart(2, '0')},${(i + 1).toFixed(2)},支出,进度测试${i},批量,测试,零钱\n`,
    );
  }
  await fetch(`${ORIGIN}/api/folders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: bulkDir }),
  });
  // 只在这条用例里点「重新扫描」，前面的数都取完了，重扫不影响它们
  const prog = await b.eval(`(async () => {
    const box = document.getElementById('ocrProgress');
    const txt = document.getElementById('ocrProgressText');
    const btn = document.getElementById('btnScan');
    const seen = [];
    btn.click();
    // 按下那一刻进度带就该亮（这一句是同步的，不等任何请求）
    const immediateText = box.classList.contains('hidden') ? '' : txt.textContent.trim();
    for (let i = 0; i < 250; i++) {
      await new Promise(r => setTimeout(r, 80));
      const t = txt.textContent.trim();
      if (!box.classList.contains('hidden') && t) seen.push(t);
      // 扫完的判据是按钮回到常态（finally 里还原按钮与进度带），不是固定等几秒
      if (/重新扫描/.test(btn.textContent)) break;
    }
    return { immediateText, seen: [...new Set(seen)].slice(0, 8), samples: seen.length };
  })`);
  console.log('SCAN-PROGRESS', JSON.stringify(prog));
  check('按下扫描的当下进度带就亮起来', prog.immediateText === '正在查找账单文件…', prog);
  check('扫描期间进度带给出逐文件进度', prog.seen.some(t => /^扫描中 \d+(\/\d+)? · /.test(t) || /^正在查找账单文件/.test(t)), prog);
  check('逐文件进度带上了「第几个 / 共几个」', prog.seen.some(t => /^扫描中 \d+\/\d+ · /.test(t)), prog);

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
