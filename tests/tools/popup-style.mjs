// 弹出层外观回归（自起自停，用一次性数据目录，绝不碰 data/state.json）：
// 钉住「右键明细行菜单、弹窗、提示条三者同一套圆角/边框/阴影/进场动效」。
// 样板是右键菜单——用户最熟的那个，所以统一的方向是"都向它看齐"，不是反过来。
// 前置：无需 npm start（本脚本自己起壳）。用法：node tests/tools/popup-style.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8335;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-popup-'));
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };
const wait = ms => new Promise(r => setTimeout(r, ms));

// 只读外观：圆角、边框、阴影、进场动效。提示条用 transition 实现进场，
// 所以它的"动效"读 transition 与起始位移，弹窗/菜单读 animation。
const look = () => {
  const of = (el, kind) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      kind,
      radius: cs.borderRadius,
      border: cs.borderTopWidth + ' ' + cs.borderTopColor,
      shadow: cs.boxShadow.replace(/\s+/g, ' '),
      anim: kind === 'toast'
        ? cs.transitionProperty + ' ' + cs.transitionDuration
        : cs.animationName + ' ' + cs.animationDuration,
      start: kind === 'toast' ? cs.transform + '|' + cs.opacity : '',
    };
  };
  return {
    menu: of(document.querySelector('.row-menu'), 'menu'),
    modal: of(document.querySelector('.modal-box'), 'modal'),
    toast: of(document.querySelector('.toast'), 'toast'),
    radiusControl: getComputedStyle(document.documentElement).getPropertyValue('--radius-control').trim(),
  };
};

let b;
try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${ORIGIN}/api/state`)).ok) break; } catch { /* 还没监听 */ }
    await wait(250);
  }
  const add = async p => (await fetch(`${ORIGIN}/api/folders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }),
  })).status;
  check('样本目录已加入', (await add(path.join(ROOT, 'samples', '账单A'))) === 200);
  check('扫描完成', (await fetch(`${ORIGIN}/api/scan`, { method: 'POST' })).status === 200);

  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll("#grid .panel").length >= 4', 30000);
  await wait(800);

  // 1) 右键明细行 -> 菜单（样板）
  await b.eval(`() => {
    const tr = document.querySelector('table.data tbody tr');
    if (!tr) return false;
    const r = tr.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + r.height / 2, button: 2, pointerType: 'mouse' };
    tr.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1 }, opts)));
    tr.dispatchEvent(new MouseEvent('mousedown', opts));
    tr.dispatchEvent(new PointerEvent('pointerup', Object.assign({ pointerId: 1 }, opts)));
    tr.dispatchEvent(new MouseEvent('mouseup', opts));
    tr.dispatchEvent(new MouseEvent('contextmenu', opts));
    return true;
  }`);
  await wait(400);
  const menuOnly = await b.eval(look);
  check('右键明细行弹出了菜单', !!menuOnly.menu, menuOnly);
  check('菜单圆角取自 --radius-control', menuOnly.menu.radius === menuOnly.radiusControl, menuOnly);

  // 2) 弹窗：先关掉菜单再开弹窗，两者要在同一张页面里各自量到
  await b.eval(`() => { document.body.click(); return true; }`);
  await wait(250);
  await b.eval(`() => {
    const btn = [...document.querySelectorAll('button, .btn')].find(x => x.textContent.includes('账户设置'));
    if (btn) btn.click();
    return true;
  }`);
  await wait(500);
  const withModal = await b.eval(look);
  check('弹窗已打开', !!withModal.modal, withModal);
  check('弹窗圆角与菜单一致', withModal.modal.radius === withModal.menu.radius, { menu: withModal.menu, modal: withModal.modal });
  check('弹窗边框与菜单一致', withModal.modal.border === withModal.menu.border, { menu: withModal.menu, modal: withModal.modal });
  check('弹窗阴影与菜单一致', withModal.modal.shadow === withModal.menu.shadow, { menu: withModal.menu, modal: withModal.modal });
  check('弹窗进场动效与菜单一致', withModal.modal.anim === withModal.menu.anim, { menu: withModal.menu, modal: withModal.modal });

  // 3) 提示条：进场用 transition 实现。起始状态要当场读——等 120ms 再读就已经动完了，
  //    读到的是过渡中段而不是起点，那条断言等于什么都没验。
  // 这段用 String.raw：普通模板字面量会把 \d、\( 里的反斜杠吃掉，正则就废了
  const toastState = await b.eval(String.raw`() => {
    toast('统一外观核对');
    const t = document.querySelector('.toast');
    const cs = getComputedStyle(t);
    const out = { radius: cs.borderRadius, border: cs.borderTopWidth + ' ' + cs.borderTopColor,
                  shadow: cs.boxShadow.replace(/\s+/g, ' '),
                  anim: cs.transitionProperty + ' ' + cs.transitionDuration,
                  start: { transform: cs.transform, opacity: cs.opacity } };
    // 菜单进场的 keyframes：提示条的起始状态必须与它一致（同一组数字，不是各写各的）
    let kf = null;
    for (const s of document.styleSheets) {
      let rules; try { rules = [...s.cssRules]; } catch { continue; }
      for (const r of rules) {
        if (r.type === 7 && r.name === 'popIn') {
          for (const k of r.cssRules) {
            if (k.keyText === 'from' || k.keyText === '0%') kf = k.style;
          }
        }
      }
    }
    out.kf = kf ? { transform: kf.transform, opacity: kf.opacity } : null;
    // 起始位移两边写法不同：计算样式会展开成 matrix，keyframes 里还是 translateY(Npx)
    const ty = s => {
      const m = /matrix\(([^)]*)\)/.exec(s || '');
      if (m) { const p = m[1].split(',').map(v => parseFloat(v)); return p.length >= 6 ? p[5] : null; }
      const t2 = /translateY\(([-\d.]+)px\)/.exec(s || '');
      return t2 ? parseFloat(t2[1]) : null;
    };
    out.startTy = ty(out.start.transform); out.kfTy = ty(out.kf && out.kf.transform);
    out.startOp = parseFloat(out.start.opacity); out.kfOp = out.kf ? parseFloat(out.kf.opacity) : null;
    return out;
  }`);
  check('提示条已出现', !!toastState, toastState);
  check('提示条圆角与菜单一致', toastState.radius === withModal.menu.radius, { menu: withModal.menu, toast: toastState });
  check('提示条边框与菜单一致', toastState.border === withModal.menu.border, { menu: withModal.menu, toast: toastState });
  check('提示条阴影与菜单一致', toastState.shadow === withModal.menu.shadow, { menu: withModal.menu, toast: toastState });
  check('提示条进场含位移与淡入', /transform/.test(toastState.anim) && /opacity/.test(toastState.anim)
    && /0\.12s/.test(toastState.anim), toastState.anim);
  check('提示条起始状态与菜单 keyframes 一致',
    toastState.startTy !== null && toastState.startTy === toastState.kfTy
    && toastState.startOp === toastState.kfOp,
    toastState);

  // 4) 宽度控件：自绘下拉在整改里换成了原生 <select>（系统弹层画不了圆角，也不该再被当成「弹出层」去比外观）。
  //    这里钉两件事：它确实是原生 select（没人偷偷塞回一个半套样式的自绘面板），
  //    以及原生 change 这条路仍然把宽度状态改对——自绘面板没了，功能不能跟着没
  const widthCtl = await b.eval(`() => {
    const sel = [...document.querySelectorAll('#grid .panel .width-select')]
      .find(s => !s.closest('.panel').classList.contains('stats-panel') && !s.closest('.panel').classList.contains('table-panel'));
    if (!sel) return { err: 'no select' };
    const before = sel.value;
    const next = [...sel.options].find(o => o.value !== before && !o.disabled).value;
    sel.value = next;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { tag: sel.tagName, native: sel instanceof HTMLSelectElement, before, next };
  }`);
  check('宽度控件是原生 select（不是自绘面板）',
    widthCtl.native === true && widthCtl.tag === 'SELECT', widthCtl);
  await wait(900);
  const widthAfter = await b.eval(`() => {
    const sel = [...document.querySelectorAll('#grid .panel .width-select')]
      .find(s => !s.closest('.panel').classList.contains('stats-panel') && !s.closest('.panel').classList.contains('table-panel'));
    return { value: sel.value, panel: /占整行|尽量宽|收缩/.test(sel.title), menu: !!document.querySelector('.select-panel') };
  }`);
  check('原生 select 的 change 仍能把宽度状态改掉',
    widthAfter.value === widthCtl.next && widthAfter.panel === true, { widthCtl, widthAfter });
  check('页面里没有残留的自绘下拉面板', widthAfter.menu === false, widthAfter);

  // 5) 辅助说明浮层：同一套外观
  await b.eval(`() => {
    document.body.click();
    const dot = document.querySelector('.toolbar-actions .info-dot');
    if (!dot) return false;
    dot.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  }`);
  await wait(400);
  const withInfo = await b.eval(() => {
    const pop = document.querySelector('.info-pop');
    if (!pop) return null;
    const cs = getComputedStyle(pop);
    return {
      radius: cs.borderRadius, border: cs.borderTopWidth + ' ' + cs.borderTopColor,
      shadow: cs.boxShadow.replace(/\s+/g, ' '), anim: cs.animationName + ' ' + cs.animationDuration,
      shown: !pop.classList.contains('hidden'), text: (pop.textContent || '').trim().slice(0, 30),
    };
  });
  check('叹号展开了说明浮层', !!withInfo && withInfo.shown && withInfo.text.length > 0, withInfo);
  check('说明浮层圆角与右键菜单一致', withInfo.radius === menuOnly.menu.radius, { menu: menuOnly.menu, info: withInfo });
  check('说明浮层边框与右键菜单一致', withInfo.border === menuOnly.menu.border, { menu: menuOnly.menu, info: withInfo });
  check('说明浮层阴影与右键菜单一致', withInfo.shadow === menuOnly.menu.shadow, { menu: menuOnly.menu, info: withInfo });
  check('说明浮层进场动效与右键菜单一致', withInfo.anim === menuOnly.menu.anim, { menu: menuOnly.menu, info: withInfo });

  // 6) 解释性灰字不再占版面：说明正文都收在叹号里
  //    先收起浮层：说明正文展开时会被搬进浮层（活元素，照常更新），那是设计如此。
  //    收的顺序按用户的真实操作来：先点别处收掉右键菜单与说明浮层（Esc 只关最上面那一层，
  //    菜单还开着的时候按 Esc 关的是菜单，不能指望一次 Esc 把底下几层一起清掉）
  await b.eval(`() => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    document.body.click();
    return true;
  }`);
  await wait(300);
  const gray = await b.eval(() => {
    const vis = id => { const el = document.getElementById(id); return !!el && el.offsetParent !== null; };
    return {
      board: vis('hintBoard'), rules: vis('hintRules'), ops: vis('hintOps'),
      parts: vis('hintParts'), batch: vis('hintBatch'), organize: vis('hintOrganize'),
      dots: document.querySelectorAll('.info-dot').length,
    };
  });
  check('解释性灰字已收进叹号（不再占版面）',
    !gray.board && !gray.rules && !gray.ops && !gray.parts && !gray.batch && !gray.organize, gray);
  check('叹号入口已就位', gray.dots >= 7, gray);

  // 7) 层级：右键菜单永远最上层，任何气泡不得压上来
  //    以前 ECharts 的悬停气泡是卡片里一个 z-index: 9999999 的 div（千万级，卡片不建层叠上下文时
  //    它就在根上下文里排），说明浮层原来也排在菜单之上（950 > 900）。现在卡片 isolation:isolate
  //    把气泡封在卡片这一层，说明浮层降到 800。这里不只看数字，还要在「菜单开着」的状态下做命中测试。
  const layer = await b.eval(`async () => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    document.body.click();
    await new Promise(r => setTimeout(r, 200));
    const chart = (window.charts || []).find(c => typeof c.dispatchAction === 'function');
    if (!chart) return { err: '没有 ECharts 图表' };
    // 先把这张图滚进视口：卡片可能在首屏之外，那样子气泡与菜单都会被挤到视口外，
    // elementFromPoint 只会返回 null（那不是层级问题，是坐标问题）
    chart.getDom().scrollIntoView({ block: 'center' });
    await new Promise(r => setTimeout(r, 300));
    // showTip 是确定性的：不用赌鼠标正好落在柱子上
    chart.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: 0 });
    await new Promise(r => setTimeout(r, 300));
    const panel = chart.getDom().closest('.panel');
    const tip = [...panel.querySelectorAll('div')].find(d => {
      const cs = getComputedStyle(d);
      return cs.position === 'absolute' && parseInt(cs.zIndex, 10) > 1000;
    });
    const tipRect = tip ? tip.getBoundingClientRect() : null;
    // 在气泡中心开右键菜单：两者必然互相压住，谁在上面由命中测试说了算
    const at = tipRect && tipRect.width
      ? { x: tipRect.left + tipRect.width / 2, y: tipRect.top + tipRect.height / 2 }
      : { x: panel.getBoundingClientRect().left + 60, y: panel.getBoundingClientRect().top + 80 };
    panel.querySelector('.panel-body').dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: at.x, clientY: at.y, button: 2,
    }));
    await new Promise(r => setTimeout(r, 250));
    const menu = document.querySelector('.row-menu');
    // 说明浮层也打开：它是最容易被误当成「最上层」的那一个
    const dot = document.querySelector('.toolbar-actions .info-dot');
    if (dot) dot.click();
    await new Promise(r => setTimeout(r, 250));
    const pop = document.querySelector('.info-pop');
    if (!menu) return { err: '右键菜单没弹出来', tip: !!tip };
    const mr = menu.getBoundingClientRect();
    const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
    return {
      vw: innerWidth, vh: innerHeight,
      at, rect: { l: Math.round(mr.left), t: Math.round(mr.top), w: Math.round(mr.width), h: Math.round(mr.height) },
      tipRect: tipRect ? { l: Math.round(tipRect.left), t: Math.round(tipRect.top), w: Math.round(tipRect.width), h: Math.round(tipRect.height) } : null,
      tipVisible: !!tipRect && tipRect.width > 0,
      tipZ: tip ? getComputedStyle(tip).zIndex : null,
      isolation: getComputedStyle(panel).isolation,
      menuZ: getComputedStyle(menu).zIndex,
      popZ: pop ? getComputedStyle(pop).zIndex : null,
      popShown: !!pop && !pop.classList.contains('hidden'),
      overlap: !!tipRect && !(tipRect.right < mr.left || tipRect.left > mr.right
        || tipRect.bottom < mr.top || tipRect.top > mr.bottom),
      hitInMenu: !!hit && !!hit.closest('.row-menu'),
      hitWhat: hit ? (hit.className || hit.tagName) : null,
    };
  }`);
  check('图表悬停气泡真的弹出来了（否则这一组等于没验）', layer.tipVisible === true, layer);
  check('图表气泡的 z-index 是千万级（这正是它以前能压过菜单的原因）', Number(layer.tipZ) > 900, layer);
  check('卡片自成一个层叠上下文：气泡被封在卡片里', layer.isolation === 'isolate', layer);
  check('说明浮层的层级低于右键菜单', Number(layer.popZ) < Number(layer.menuZ) && layer.popShown === true, layer);
  check('菜单与气泡确实互相压住（这条断言才有意义）', layer.overlap === true, layer);
  check('菜单开着时气泡压不上来：命中菜单区域的是菜单本身', layer.hitInMenu === true, layer);

  // 悬停不再弹说明浮层：键鼠与触屏同一个手势（左键单击），少一条只在某种设备上存在的路径
  const hoverOnly = await b.eval(`async () => {
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    document.body.click();
    await new Promise(r => setTimeout(r, 200));
    const dot = document.querySelector('.toolbar-actions .info-dot');
    const r = dot.getBoundingClientRect();
    for (const type of ['pointerover', 'pointerenter', 'mouseover']) {
      dot.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: r.left + 2, clientY: r.top + 2 }));
      dot.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: r.left + 2, clientY: r.top + 2 }));
    }
    await new Promise(r => setTimeout(r, 250));
    const pop = document.querySelector('.info-pop');
    return { shown: !!pop && !pop.classList.contains('hidden') };
  }`);
  check('悬停（鼠标划过）不再弹说明浮层', hoverOnly.shown === false, hoverOnly);
  check('说明正文没被悬停搬进浮层（仍在原位）',
    (await b.eval(() => { const el = document.getElementById('hintBoard'); return !!el && !el.closest('.info-pop'); })) === true);
  await b.eval(`() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); document.body.click(); return true; }`);

  // 清理：临时目录只剩账本（提交文件 state.json + ledger/ 里的大对象）与偏好文件
  const leftovers = fs.readdirSync(tmp).filter(f => !['state.json', 'ui.json', 'ledger'].includes(f));
  check('临时数据目录只剩账本与偏好文件', leftovers.length === 0, leftovers);
} catch (e) {
  fail.push('异常：' + e.message);
} finally {
  try { b && b.close(); } catch {}
  try { srv.kill(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fail.length) {
  console.error('✗ 弹出层外观回归失败：\n  ' + fail.join('\n  '));
  process.exit(1);
}
console.log('✓ 弹出层外观回归通过（右键菜单 / 弹窗 / 提示条同一套圆角·边框·阴影·进场动效）');
