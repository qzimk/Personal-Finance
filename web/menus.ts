// 浮层菜单与辅助说明：⋯ 按钮 / 右键 / 长按共用一套弹出层，另含「小叹号」说明浮层。
import { SNAPSHOT, charts } from './state.js';
import { setElementMenuHit } from './state.js';
import { isPending } from './filters.js';
import { openEditModal, doReview, doSplit, doUnsplit, doDeleteTxn } from './modals.js';
/* ---------- 通用浮层菜单：⋯ 按钮 / 右键 / 长按共用 ---------- */
// panelCtx 在 state.ts（图表层与菜单读同一份）
let lastPointer = { clientX: 0, clientY: 0 }; // 右键菜单的弹出锚点（ECharts 回调拿不到原生坐标）
let menuEl = null,
  menuDetach = null,
  menuOwner = null,
  lastMenuClose = null;

document.addEventListener(
  'pointerdown',
  e => {
    lastPointer = { clientX: e.clientX, clientY: e.clientY };
  },
  true,
);
document.addEventListener(
  'contextmenu',
  () => {
    setTimeout(() => {
      setElementMenuHit(false);
    }, 0);
  },
  true,
);

function closeMenu() {
  if (menuEl) lastMenuClose = { owner: menuOwner, time: Date.now() };
  if (menuDetach) {
    menuDetach();
    menuDetach = null;
  }
  if (menuEl) {
    menuEl.remove();
    menuEl = null;
  }
  menuOwner = null;
}

// 图表自带的悬停气泡：ECharts 把它画成卡片里一个 z-index 千万级的 div，
// 菜单一弹出来就该一起收掉——气泡留在原地、菜单压在它上面虽然已经满足层级要求，
// 但两团东西同时飘着，用户分不清哪一层在响应自己。
// （Chart.js 的气泡画在画布内部，本来就压不过任何浮层，这里只需管 ECharts。）
function hideChartTips() {
  for (const c of charts) {
    try {
      if (c && typeof c.dispatchAction === 'function') c.dispatchAction({ type: 'hideTip' });
    } catch {
      /* 图表刚被 dispose 时会抛，属于正常时序 */
    }
  }
}

// anchor：HTMLElement（贴着它弹出）或坐标点 { clientX, clientY }
// owner：同一触发源的标识，再次触发视为收起菜单（⋯ 按钮的开关手感）
// opts：{ width: 面板最小宽 px, align: 'left' 时左边缘与触发器对齐 }
function openMenu(anchor, items, owner: any = null, opts: any = {}) {
  const o = opts || {};
  const toggled =
    owner != null &&
    (menuOwner === owner || (lastMenuClose && lastMenuClose.owner === owner && Date.now() - lastMenuClose.time < 300));
  closeMenu();
  if (toggled || !items.length) return;
  // 菜单是最上层的那一层：说明浮层与图表气泡此时一律让位（层级约定见 styles.css 的 .row-menu 注释）
  hideChartTips();
  if (!infoPinned) closeInfo();
  const menu = document.createElement('div');
  menu.className = 'row-menu';
  // 图标走内联 SVG（与主界面同一张 sprite），文案逐个走 textContent：
  // 「选数据项」子菜单里放的是桶键，按分类/对方/账户/来源文件时那就是账单原文，
  // 拼进 innerHTML 等于给账单文本一个执行入口
  for (const it of items) {
    const b = document.createElement('button');
    if (it.icon) b.innerHTML = `<svg class="ico" aria-hidden="true"><use href="#${it.icon}"></use></svg>`;
    b.appendChild(document.createTextNode(it.label));
    if (it.danger) b.classList.add('rm-danger');
    if (it.selected) b.classList.add('rm-selected');
    if (it.disabled) b.disabled = true;
    b.onclick = () => {
      closeMenu();
      it.act();
    };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  // 最小宽度要在量尺寸之前定下来：夹到视口里靠的就是 offsetWidth/offsetHeight
  if (o.width) menu.style.minWidth = o.width + 'px';
  const r =
    anchor instanceof HTMLElement
      ? anchor.getBoundingClientRect()
      : { left: anchor.clientX, right: anchor.clientX, top: anchor.clientY, bottom: anchor.clientY };
  let top = r.bottom + 4;
  if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - menu.offsetHeight - 4);
  menu.style.left =
    Math.min(
      Math.max(8, r.left - (o.align === 'left' ? 0 : 4)),
      Math.max(8, window.innerWidth - menu.offsetWidth - 8),
    ) + 'px';
  menu.style.top = top + 'px';
  menuEl = menu;
  menuOwner = owner != null ? owner : null;
  const onDown = ev => {
    if (!menu.contains(ev.target)) closeMenu();
  };
  const onKey = ev => {
    // 菜单是最上层：Esc 只收起它，不再往下把弹窗一起关掉（以前文档上那个「关掉最上层窗口」
    // 的监听也会收到这次 keydown，整理卡片里按 Esc 会连弹窗一起消失）。
    // 捕获阶段 + stopPropagation 才能抢在文档冒泡监听之前收掉这一次
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      closeMenu();
    }
  };
  const onScroll = () => closeMenu();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll);
  menuDetach = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll);
  };
}

// 元素级命中（图表内元素、统计卡、明细行）：标记接管，避免卡片级菜单紧接着覆盖
function openElementMenu(ev, items) {
  if (!items || !items.length) return;
  if (ev && ev.preventDefault) {
    ev.preventDefault();
    ev.stopPropagation();
  }
  setElementMenuHit(true);
  const x = ev && typeof ev.clientX === 'number' ? ev.clientX : lastPointer.clientX;
  const y = ev && typeof ev.clientY === 'number' ? ev.clientY : lastPointer.clientY;
  openMenu({ clientX: x, clientY: y }, items);
}

/* ---------- 辅助说明（小叹号） ----------
   解释性的灰字（拖拽怎么用、规则怎么算、批量怎么撤销……）原本直接铺在界面上，
   又占地方又抢视线。这里统一收进一个小叹号：悬停或点击才展开，样式全局一套。
   说明正文是活元素（有的带实时计数），整块搬进浮层而不是复制一份，展开期间照常更新。 */
let infoPop = null,
  infoAnchor = null,
  infoSource = null,
  infoHome = null,
  infoPinned = false;

function infoPopover() {
  if (!infoPop) {
    infoPop = document.createElement('div');
    infoPop.className = 'info-pop hidden';
    document.body.appendChild(infoPop);
  }
  return infoPop;
}

function closeInfo() {
  // 说明正文搬回原位：它可能是带实时计数的活元素，搬走期间仍在更新
  if (infoSource && infoHome) {
    const { parent, next } = infoHome;
    if (next && next.parentNode === parent) parent.insertBefore(infoSource, next);
    else parent.appendChild(infoSource);
    infoSource.setAttribute('hidden', '');
  }
  if (infoPop) infoPop.classList.add('hidden');
  if (infoAnchor) infoAnchor.classList.remove('open');
  infoSource = null;
  infoHome = null;
  infoAnchor = null;
  infoPinned = false;
}

function openInfo(anchor) {
  const id = anchor.dataset.info;
  const src = id && document.getElementById(id);
  if (!src) return;
  if (infoAnchor === anchor) return;
  if (infoSource) closeInfo();
  const pop = infoPopover();
  infoHome = { parent: src.parentNode, next: src.nextSibling };
  src.removeAttribute('hidden');
  pop.appendChild(src);
  infoSource = src;
  infoAnchor = anchor;
  anchor.classList.add('open');
  pop.classList.remove('hidden');
  // 贴着叹号展开；顶到视口边缘就收回来
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth,
    h = pop.offsetHeight;
  let left = r.left;
  if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
  let top = r.bottom + 8;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

/* 叹号上的事件：一律「左键单击」展开，再点一次（或点别处 / Esc）收起。
   以前是桌面悬停展开、触屏点击固定：鼠标划过就弹一层气泡，刚好划过时右键开菜单，
   气泡还挂在卡片上跟着跑，压得菜单像个次级浮层。悬停这一路已经删掉——键鼠与触屏同一个手势，
   少一条「只在某种设备上存在」的路径。触屏长按仍然当右键用（见 attachLongPress）。 */
document.addEventListener('click', e => {
  const dot = e.target.closest && e.target.closest('.info-dot');
  if (dot) {
    e.preventDefault();
    e.stopPropagation();
    if (infoAnchor === dot && infoPinned) closeInfo();
    else {
      openInfo(dot);
      infoPinned = true;
    }
    return;
  }
  if (infoAnchor && !(e.target.closest && e.target.closest('.info-pop'))) closeInfo();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && infoAnchor) closeInfo();
});

// 触屏长按等价于右键；位移超阈值或抬起则取消，避免与滚动冲突
// 不接菜单内容：内容交给各元素自己的 contextmenu 监听（见下面补位那段），这里只负责把右键放出去
function attachLongPress(el: any) {
  let timer = null,
    start = null,
    nativeMenu = false;
  const cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  el.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse') return;
    cancel();
    nativeMenu = false;
    start = { x: e.clientX, y: e.clientY };
    const pt = { clientX: e.clientX, clientY: e.clientY };
    timer = setTimeout(() => {
      if (nativeMenu) return;
      timer = null;
      // 补位补的是「右键这个事件」，不是「卡片菜单这一份逻辑」。明细行、统计卡、图表元素各自监听
      // contextmenu，直接调 getItems 就全绕过了它们——长按明细行只会给出卡片菜单，桌面能做的事触屏做不了。
      // 实测：这台模拟器上用 CDP 注入触摸，WebView 一个 contextmenu 都不发（安卓真机可能发，
      // 所以上面那句 nativeMenu 守卫留着，原生开过就不再补一次），iOS 的 WKWebView 更是不发。
      const under = document.elementFromPoint(pt.clientX, pt.clientY) || el;
      under.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: pt.clientX,
          clientY: pt.clientY,
        }),
      );
    }, 520);
  });
  // 捕获阶段才看得见：明细行的 contextmenu 由 openElementMenu 就地 stopPropagation，
  // 挂在冒泡阶段等于永远收不到，标志位也就白设
  el.addEventListener(
    'contextmenu',
    () => {
      if (start) nativeMenu = true;
    },
    true,
  );
  el.addEventListener('pointermove', e => {
    if (timer && start && Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) > 14) cancel();
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => el.addEventListener(ev, cancel));
}

function rowMenuItems(t) {
  if (SNAPSHOT) return [];
  const items: any[] = [{ label: '编辑', icon: 'i-edit', act: () => openEditModal(t) }];
  if (isPending(t)) items.push({ label: '标记已复核', icon: 'i-check', act: () => doReview([t], 'confirmed') });
  else if (t.reviewState === 'confirmed') items.push({ label: '退回待复核', icon: 'i-undo', act: () => doReview([t], 'pending') });
  if ((t.rawIds || []).length > 1)
    items.push({ label: `解去重（拆为 ${t.rawIds.length} 笔）`, icon: 'i-split', act: () => doSplit(t) });
  if (t.detached) items.push({ label: '重新并入', icon: 'i-merge', act: () => doUnsplit(t) });
  items.push(
    t.manualId
      ? { label: '删除', icon: 'i-trash', danger: true, act: () => doDeleteTxn(t) }
      : { label: '隐藏', icon: 'i-hide', danger: true, act: () => doDeleteTxn(t) },
  );
  return items;
}
function openRowMenu(btn, t) {
  openMenu(btn, rowMenuItems(t), 'row:' + t.id);
}
export {
  closeMenu,
  openMenu,
  openElementMenu,
  lastPointer,
  infoPopover,
  closeInfo,
  openInfo,
  attachLongPress,
  rowMenuItems,
  openRowMenu,
};
