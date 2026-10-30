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

  // 4) 自绘下拉：原生 select 的弹层由系统绘制、是直角；这里换成自绘面板，
  //    必须与右键菜单逐字同一套外观（圆角/边框/阴影/进场动效）
  await b.eval(`() => {
    document.body.click();
    const sel = document.querySelector('#grid .panel .width-select');
    if (!sel) return false;
    const r = sel.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + r.height / 2, button: 0, pointerType: 'mouse' };
    sel.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1 }, opts)));
    sel.dispatchEvent(new MouseEvent('mousedown', opts));
    return true;
  }`);
  await wait(400);
  const withSelect = await b.eval(look);
  check('下拉弹出了自绘面板', !!withSelect.menu, withSelect);
  check('下拉面板圆角与右键菜单一致', withSelect.menu.radius === menuOnly.menu.radius, { menu: menuOnly.menu, select: withSelect.menu });
  check('下拉面板边框与右键菜单一致', withSelect.menu.border === menuOnly.menu.border, { menu: menuOnly.menu, select: withSelect.menu });
  check('下拉面板阴影与右键菜单一致', withSelect.menu.shadow === menuOnly.menu.shadow, { menu: menuOnly.menu, select: withSelect.menu });
  check('下拉面板进场动效与右键菜单一致', withSelect.menu.anim === menuOnly.menu.anim, { menu: menuOnly.menu, select: withSelect.menu });

  // 4b) 下拉要真能选中：点面板里的选项 → 原生 select 的值跟着变，change 照常发出
  const picked = await b.eval(async () => {
    // 骨架卡（总览/交易明细）宽度锁死，这里挑一张普通卡的下拉
    const sel = [...document.querySelectorAll('#grid .panel .width-select')].find(s => {
      const card = s.closest('.panel');
      return !card.classList.contains('stats-panel') && !card.classList.contains('table-panel');
    });
    if (!sel) return { err: 'no select' };
    const cur = sel.options[sel.selectedIndex].textContent.trim();
    const r = sel.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + r.height / 2, button: 0, pointerType: 'mouse' };
    sel.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1 }, opts)));
    sel.dispatchEvent(new MouseEvent('mousedown', opts));
    await new Promise(r2 => setTimeout(r2, 250));
    const panel = document.querySelector('.row-menu');
    if (!panel) return { err: 'no panel' };
    const btn = [...panel.querySelectorAll('button')].find(b => !b.disabled && b.textContent.trim() !== cur);
    if (!btn) return { err: 'no option' };
    const label = btn.textContent.trim();
    btn.click();
    await new Promise(r2 => setTimeout(r2, 250));
    const after = sel.options[sel.selectedIndex].textContent.trim();
    return { cur, label, after, changed: after === label };
  });
  check('下拉能真正选中：点选项后原生 select 的值跟着变', picked.changed === true, picked);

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
  //    先收起浮层：说明正文展开时会被搬进浮层（活元素，照常更新），那是设计如此
  await b.eval(`() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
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

  // 清理：临时目录只剩账本与偏好文件
  const leftovers = fs.readdirSync(tmp).filter(f => f !== 'state.json' && f !== 'ui.json');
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
