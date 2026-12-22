// 卡片几何：最小高度表、离屏探针、最小宽度实测与缓存、滚动容器的保存与还原。
// 全应用只有这里能回答「这张卡片需要多宽」。
import { $ } from './state.js';
import { charts, panelCtx, mwCache } from './state.js';
import { esc } from './dom.js';
import { tierNow, scaleNow, uiScale, widthModeHtml } from './layout.js';
import { aggregate } from './filters.js';
import { renderers, autoTitle } from './panels.js';
/* ---------- 卡片渲染 ---------- */
// 最小高按视图类型写死（内容再少也保持这个高度）；最小宽不写死：标签有多长、条目有多少、
// 图例多宽都随数据变，写死的宽度表适应不了真实情况，改成离屏实测（见 measureMinWidth）。
const PANEL_MH = {
  stats: 200,
  table: 440,
  line: 320,
  bar: 320,
  pie: 280,
  rank: 300,
  treemap: 320,
  scatter: 320,
  stacked: 320,
  calendar: 320,
};
const MW_PROBE = { min: 260, max: 1200, step: 20 };
// 卡片高度是画布高度的唯一来源，所以它必须跟着显示大小档走：字大了卡片不高，图就被挤出去
function panelMh(panel) {
  return Math.round((PANEL_MH[panel.type] || 320) * uiScale());
}
// 卡片头高度写在 CSS 的 --panel-head-h 里：这里读同一个数，别两处各写一份。
// 读的也是一个真实元素的实测高度——那条声明现在是个 calc()，parseFloat 拿不到数
let headRule = null;
function headHeight() {
  if (!headRule) {
    headRule = document.createElement('div');
    headRule.style.cssText =
      'position:fixed;top:-9999px;left:0;width:0;visibility:hidden;pointer-events:none;height:var(--panel-head-h)';
    document.documentElement.appendChild(headRule);
  }
  return headRule.getBoundingClientRect().height || 34;
}
// 卡片外框的类名按视图类型分：总览的高度随内容走，明细表自己滚动
function panelClass(panel) {
  if (panel.type === 'table') return 'table-panel';
  if (panel.type === 'stats') return 'stats-panel';
  return '';
}

/* ---------- 动态最小宽度 ----------
   做法：把视图内容离屏渲染到候选宽度，实测画布里有没有文字被裁切或互相压住，
   二分出「不裁也不压」的最小宽度。测量结果按 窗口梯度 + 视图配置 + 数据签名 缓存。 */
let probeHost = null;
let probeMode = false; // 探针模式：关掉动画，避免量到动画中间态

function mwSignature(panel, data) {
  if (panel.type === 'stats' || panel.type === 'table') {
    return `n${data.length}:a${data.reduce((s, t) => s + t.amount, 0).toFixed(2)}`;
  }
  const dim = panel.dimension || 'month';
  return aggregate(data, dim)
    .map(e => `${e.key}:${e.income}/${e.expense}/${e.count}`)
    .join(',');
}

function getProbeHost() {
  if (!probeHost) {
    probeHost = document.createElement('div');
    probeHost.id = 'mw-probe';
    probeHost.style.cssText =
      'position:absolute;left:-99999px;top:0;width:0;height:0;visibility:hidden;pointer-events:none;';
    document.body.appendChild(probeHost);
  }
  return probeHost;
}

// zrender 文本节点 → 全局四角（含旋转）与外接矩形（transform 已含父级变换）
function elGlobalBox(el) {
  const r = el.getBoundingRect();
  const m = el.transform || [1, 0, 0, 1, 0, 0];
  const q = [
    [r.x, r.y],
    [r.x + r.width, r.y],
    [r.x + r.width, r.y + r.height],
    [r.x, r.y + r.height],
  ].map(([x, y]) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] }));
  const xs = q.map(p => p.x),
    ys = q.map(p => p.y);
  const x = Math.min(...xs),
    y = Math.min(...ys);
  return { q, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

const vSub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const vDot = (a, b) => a.x * b.x + a.y * b.y;
const vLen = a => Math.hypot(a.x, a.y) || 1;

// 矩形四角各自向内收 t 像素（沿自己的两条边），用来兑现「咬住 2px 以上才算压字」
function insetRect(q, t) {
  const c = { x: (q[0].x + q[2].x) / 2, y: (q[0].y + q[2].y) / 2 };
  const u = vSub(q[1], q[0]),
    v = vSub(q[3], q[0]);
  const ul = vLen(u),
    vl = vLen(v);
  const eu = { x: u.x / ul, y: u.y / ul },
    ev = { x: v.x / vl, y: v.y / vl };
  return q.map(p => {
    const d = vSub(p, c);
    const a = vDot(d, eu),
      b = vDot(d, ev);
    const na = Math.sign(a) * Math.max(0, Math.abs(a) - t);
    const nb = Math.sign(b) * Math.max(0, Math.abs(b) - t);
    return { x: c.x + na * eu.x + nb * ev.x, y: c.y + na * eu.y + nb * ev.y };
  });
}

// 分离轴定理：文字被转了 30° 之后外接矩形必定互叠，只有按真实四边形判才不误伤
function quadsOverlap(qa, qb) {
  const a = insetRect(qa, 0.5),
    b = insetRect(qb, 0.5);
  const axes = [
    [vSub(a[1], a[0]), vSub(a[3], a[0])],
    [vSub(b[1], b[0]), vSub(b[3], b[0])],
  ].flatMap(([u, v]) => [
    { x: -v.y, y: v.x },
    { x: -u.y, y: u.x },
  ]); // 四条法线
  for (const ax of axes) {
    let a0 = Infinity,
      a1 = -Infinity,
      b0 = Infinity,
      b1 = -Infinity;
    for (const p of a) {
      const s = vDot(p, ax);
      if (s < a0) a0 = s;
      if (s > a1) a1 = s;
    }
    for (const p of b) {
      const s = vDot(p, ax);
      if (s < b0) b0 = s;
      if (s > b1) b1 = s;
    }
    if (a1 <= b0 || b1 <= a0) return false; // 有一条轴上分开，就不相交
  }
  return true;
}

// 同一块文字自己的容器与片段（多行/富文本标签）：不算互相压字
function isAncestor(a, b) {
  for (let n = b.parent; n; n = n.parent) if (n === a) return true;
  return false;
}

// 画布里的文字有没有被裁切或互相压住。
// 判定不按「组」豁免：同一条轴上的刻度标签彼此压住正是最常见的重叠（排行卡片底部轴线就是被
// 组豁免漏掉的），所以只放过同一块文字内部的祖先关系，其余文字一律两两比。
function chartBadness(chart) {
  const zr = chart.getZr();
  const W = zr.getWidth(),
    H = zr.getHeight();
  const items = [];
  for (const el of zr.storage.getDisplayList()) {
    if (el.type !== 'tspan' && el.type !== 'text') continue;
    if (el.ignore || (el.style && el.style.invisible)) continue;
    const g = elGlobalBox(el);
    if (!(g.w > 0) || !(g.h > 0)) continue;
    items.push({ g, el });
  }
  for (const it of items) {
    if (it.g.x < -1 || it.g.y < -1 || it.g.x + it.g.w > W + 1 || it.g.y + it.g.h > H + 1) return '裁切';
  }
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i],
        b = items[j];
      if (isAncestor(a.el, b.el) || isAncestor(b.el, a.el)) continue;
      if (quadsOverlap(a.g.q, b.g.q)) return '压字';
    }
  }
  return null;
}

// 内容是否落在一个能横向滚动的容器里：滚得动就不算「看不见」
function inHScroller(el, root) {
  for (let n = el.parentElement; n && n !== root; n = n.parentElement) {
    const ox = getComputedStyle(n).overflowX;
    if (ox === 'auto' || ox === 'scroll') return true;
  }
  return false;
}

// DOM 内容有没有顶出卡片或被裁掉
function domBadness(probe) {
  if (probe.scrollWidth > probe.clientWidth + 1) return '超出卡片';
  for (const el of probe.querySelectorAll('.panel-body *')) {
    if (!el.clientWidth) continue;
    const cs = getComputedStyle(el);
    if (cs.overflowX !== 'hidden' && cs.overflowX !== 'clip' && cs.textOverflow !== 'ellipsis') continue;
    // 横向滚动区里的省略号不是缺陷：明细表的表体本来就该省略号 + 横向滚动（单元格带 title）。
    // 把它判成「裁切」，这张卡的最小宽度会被一路顶到探测上限——「收缩」反而成了最宽的一档，宽到超出窗口
    if (inHScroller(el, probe)) continue;
    if (el.scrollWidth > el.clientWidth + 1) return '裁切';
  }
  return null;
}

function probeBadness(probe) {
  const body = probe.querySelector('.panel-body');
  const host = body && body.querySelector('.chart-host');
  if (host) {
    const ec = echarts.getInstanceByDom(host);
    if (ec) return chartBadness(ec);
    const cv = host.querySelector('canvas');
    const cj = cv && Chart.getChart(cv);
    if (cj) return cj.canvas.clientWidth > body.clientWidth + 1 ? '超出卡片' : null;
  }
  return domBadness(probe);
}

// 日历的格子尺寸按容器宽度推算，改宽要重画
const MW_EXTRA = {
  calendar(probe) {
    const svg = probe.querySelector('svg.cal-svg');
    if (!svg) return 0;
    return Math.round(parseFloat(svg.getAttribute('width')) || 0) + 36;
  },
  // 明细表：表体省略号 + 横向滚动是设计内的紧凑画法，实测会一路收到探测下限。
  // 但「收缩」不该把金额也滚出去——下限取「主列（到金额为止）全部露出」，仍是按内容量的，不是写死的档位。
  // 卡片内边距与表体的纵向滚动条都吃掉可见宽度，一并从 DOM 上量下来（clientWidth 含内边距，所以比的是外框）
  table(probe) {
    const wrap = probe.querySelector('.table-wrap');
    const ths = wrap ? [...wrap.querySelectorAll('thead th')] : [];
    const i = ths.findIndex(th => th.dataset.k === 'amount');
    if (i < 0) return 0;
    const need = ths.slice(0, i + 1).reduce((s, th) => s + th.getBoundingClientRect().width, 0);
    const chrome = probe.offsetWidth - wrap.offsetWidth + (wrap.offsetWidth - wrap.clientWidth);
    return Math.ceil(need + chrome);
  },
};

function setProbeWidth(probe, w) {
  probe.style.width = w + 'px';
  probe.style.setProperty('--mw', w + 'px');
  const body = probe.querySelector('.panel-body');
  const host = body && body.querySelector('.chart-host');
  if (!host) return;
  const ec = echarts.getInstanceByDom(host);
  if (ec) {
    ec.resize();
    ec.getZr().flush();
    return;
  }
  const cv = host.querySelector('canvas');
  const cj = cv && Chart.getChart(cv);
  if (cj) cj.resize();
}

function searchMinWidth(probe) {
  const step = MW_PROBE.step;
  const fits = w => {
    setProbeWidth(probe, w);
    return !probeBadness(probe);
  };
  if (fits(MW_PROBE.min)) return MW_PROBE.min;
  if (!fits(MW_PROBE.max)) return MW_PROBE.max;
  let lo = MW_PROBE.min,
    hi = MW_PROBE.max;
  // 每轮都要有进展，否则 mid 会一直等于 hi 原地打转
  while (hi - lo > step) {
    const mid = Math.floor((lo + hi) / 2 / step) * step;
    if (mid <= lo) {
      lo = Math.min(lo + step, hi);
      continue;
    }
    if (fits(mid)) hi = mid;
    else lo = mid + step;
  }
  // 二分可能跳过刚好合格的宽度，向下再确认两步
  for (let w = hi - step; w >= MW_PROBE.min && w > hi - step * 3; w -= step) {
    if (fits(w)) {
      hi = w;
      break;
    }
  }
  return hi;
}

function measureMinWidth(panel, data) {
  // 梯度与显示大小都进键：换档等于换一套卡片内部布局，字大一号实测宽度也不是同一个数。
  // 分键而不是清缓存，是为了在 五档梯度 × 三档字号 之间来回切时不必重量
  const key = [
    tierNow,
    scaleNow,
    panel.type,
    panel.dimension || '',
    panel.metric || '',
    panel.topN || '',
    panel.keyword || '',
    panel.from || '',
    panel.to || '',
    mwSignature(panel, data),
  ].join('|');
  const cached = mwCache.get(key);
  if (cached !== undefined) return cached;

  const keep = charts.length;
  const probe = document.createElement('div');
  // 探针必须和实卡片同款：类名决定内容区高度怎么算，控件决定卡片头多高
  probe.className = 'panel ' + panelClass(panel);
  probe.style.setProperty('--mh', panelMh(panel) + 'px');
  // 必须给死高度：卡片是 flex 容器，高度 auto 时里面的 flex:1 撑不开，画布会是 0 高
  probe.style.height = panelMh(panel) + 'px';
  probe.style.width = MW_PROBE.min + 'px';
  probe.style.setProperty('--mw', MW_PROBE.min + 'px');
  probe.innerHTML = `<div class="panel-head"><h3>${esc(panel.title || autoTitle(panel))}</h3>
      <div class="panel-ops">${widthModeHtml(panel)}<button class="btn panel-menu-btn">⋯</button></div></div>
    <div class="panel-body"></div>`;
  getProbeHost().appendChild(probe);
  const probePanel = Object.assign({}, panel, { id: '__mwprobe__' });

  // 在这个宽度上「一次画成」并判一次好坏：真实卡片就是这么来的，不走连续 resize 的来路
  const freshBadness = w => {
    for (let i = charts.length - 1; i >= keep; i--) {
      try {
        charts[i].dispose();
      } catch (e) {}
    }
    charts.length = keep;
    panelCtx.delete('__mwprobe__');
    probe.style.width = w + 'px';
    probe.style.setProperty('--mw', w + 'px');
    probeMode = true;
    try {
      renderers[panel.type || 'stats'](probe.querySelector('.panel-body'), data, probePanel);
    } catch (e) {}
    probeMode = false;
    return probeBadness(probe);
  };

  let width: number;
  try {
    probeMode = true;
    renderers[panel.type || 'stats'](probe.querySelector('.panel-body'), data, probePanel);
    width = searchMinWidth(probe);
    const extra = MW_EXTRA[panel.type] && MW_EXTRA[panel.type](probe);
    if (extra) width = Math.max(width, extra);
    // 饼图这类标签避让会沿用上一次的标签位置，resize 序列里避让成功不代表一次画成也成功：
    // 定下宽度后再按一次画成复核，不合格就按步长放宽直到干净（或到上限）
    // 定宽复核最多 8 次：每次都是一整轮离屏渲染 + 逐节点文本实测，40 次在慢端就是几秒白等。
    // 实测里超过 8 步还脏的情况没出现过；真到上限就按上限定宽，交给视图的紧凑画法降级
    for (let guard = 0; guard < 8; guard++) {
      if (!freshBadness(width)) break;
      if (width >= MW_PROBE.max) break;
      width = Math.min(width + MW_PROBE.step, MW_PROBE.max);
    }
  } catch (e) {
    width = MW_PROBE.min;
  }
  probeMode = false;

  for (let i = charts.length - 1; i >= keep; i--) {
    try {
      charts[i].dispose();
    } catch (e) {}
  }
  charts.length = keep;
  panelCtx.delete('__mwprobe__');
  probe.remove();
  mwCache.set(key, width);
  // 缓存键带着数据签名，账本越用越长、改一次筛选就多一批键：只留最近 240 条，
  // 否则内存只涨不落（Map 保序，删最老的）
  while (mwCache.size > 240) mwCache.delete(mwCache.keys().next().value);
  return width;
}

// 卡片的最小宽度只有实测一个来源；宽度状态（收缩/尽量宽/占整行）决定它在这条行里怎么摆
function panelWidth(panel, data) {
  return Math.round(measureMinWidth(panel, data));
}

// 看板区真正的滚动容器：宽屏是 main 自己滚，窄屏断点下改由 .app（或文档）滚
function boardScroller() {
  const main = document.querySelector('main');
  if (main && main.scrollHeight > main.clientHeight + 1) return main;
  const app = document.querySelector('.app');
  if (app && app.scrollHeight > app.clientHeight + 1) return app;
  return document.scrollingElement || document.documentElement;
}

// 重渲染不再替用户跳回顶部，那就给一个自己跳的入口
const toTopBtn = $('#toTop');
/* 用户刚刚明确说「我要回到顶部」：下一次重绘要按这个意图还原，而不是拿重绘开始前那个旧位置
   把用户拉回去。「回到顶部」是平滑滚动，落点要几百毫秒才到，这期间常有一次重绘在路上
   （改宽度、解去重都会重绘），谁后跑谁说了算——不记这条意图，用户点了等于没点。
   只认很短一段时间：过了这个窗口，那条意图就该作废，别让几分钟后的一次筛选把看板莫名滚到顶。 */
let scrollWant = null;
function wantScrollTop(top) {
  scrollWant = { top, until: Date.now() + 2000 };
}
function takeScrollWant() {
  const w = scrollWant;
  scrollWant = null;
  return w && Date.now() <= w.until ? w.top : null;
}
if (toTopBtn) {
  document.addEventListener(
    'scroll',
    () => {
      toTopBtn.classList.toggle('hidden', boardScroller().scrollTop < 320);
    },
    { capture: true, passive: true },
  );
  toTopBtn.onclick = () => {
    wantScrollTop(0);
    boardScroller().scrollTo({ top: 0, behavior: 'smooth' });
  };
}

// 卡片自己内部的滚动区（明细表的表体）：看板滚动位置保住之后还得保住它，
// 否则解去重、改筛选这类整盘重建会把手里正在看的那几行甩回卡片顶部。
function scrollerPath(el, root) {
  const parts = [];
  for (let n = el; n && n !== root; n = n.parentElement) {
    // getAttribute 而不是 .className：SVG 元素的 className 是对象，拼出来的选择器直接废掉
    const cls = (n.getAttribute('class') || '').trim().split(/\s+/)[0];
    parts.unshift(n.tagName.toLowerCase() + (cls ? `.${cls}` : ''));
  }
  return parts.join('>');
}

// 记下 root 内每个真实可滚元素的偏移；重建后按同一路径找回去
function captureScrollers(root) {
  const out = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const el = n as any;
    if (el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1) continue;
    const cs = getComputedStyle(el);
    if (!/(auto|scroll)/.test(cs.overflowY) && !/(auto|scroll)/.test(cs.overflowX)) continue;
    out.push([scrollerPath(n, root), el.scrollTop, el.scrollLeft]);
  }
  return out;
}

function restoreScrollers(root, keep) {
  if (!keep) return;
  for (const [path, top, left] of keep) {
    const n = root.querySelector(path) as any;
    if (!n) continue;
    if (n.scrollTop !== top) n.scrollTop = top;
    if (n.scrollLeft !== left) n.scrollLeft = left;
  }
}
export {
  PANEL_MH,
  MW_PROBE,
  panelMh,
  headHeight,
  panelClass,
  mwCache,
  getProbeHost,
  chartBadness,
  probeBadness,
  measureMinWidth,
  panelWidth,
  boardScroller,
  wantScrollTop,
  takeScrollWant,
  captureScrollers,
  restoreScrollers,
  probeMode,
};
