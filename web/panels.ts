// 看板渲染：整盘重建、卡片外框、把内容塞进卡片、卡片级菜单与统计卡视图。
import { $ } from './state.js';
import {
  SNAPSHOT,
  layout,
  setLayout,
  setCharts,
  charts,
  stateInfo,
  panelCtx,
  isSkeleton,
  elementMenuHit,
  setElementMenuHit,
  DIM_LABELS,
  METRIC_LABELS,
} from './state.js';
import { esc, dirLabel, toast } from './dom.js';
import { applyTier, widthModeHtml, widthMode, setWidthMode, saveLayout } from './layout.js';
import {
  MW_PROBE,
  panelMh,
  panelClass,
  panelWidth,
  boardScroller,
  takeScrollWant,
  captureScrollers,
  restoreScrollers,
} from './measure.js';
import {
  applyFilters,
  aggregate,
  metricValue,
  makeScope,
  panelScope,
  bucketScope,
  drillItem,
  metricText,
} from './filters.js';
import { applyChartTheme, chartRenderers, animateValue } from './charts.js';
import { tableRenderers } from './table.js';
import { openMenu, openElementMenu, attachLongPress, lastPointer } from './menus.js';
import { openModal, openDrill } from './modals.js';
function renderAll() {
  applyTier(); // 梯度先定下来，后面的实测与渲染才在同一个上下文里
  applyChartTheme();
  charts.forEach(c => c.dispose());
  setCharts([]);
  const grid = $('#grid');
  // 清空会让看板矮一截，浏览器顺手把滚动位置夹回顶部；先记下，重建完再放回去。
  // 用户刚点过「回到顶部」时按他那次的要求（0）还原，别把人家拉回原来的位置
  const scroller = boardScroller();
  const wanted = takeScrollWant();
  const keepTop = wanted == null ? scroller.scrollTop : wanted;
  const backToTop = () => {
    // 也要收一次：用户可能是在这次重绘跑到一半时才点的「回到顶部」，
    // 那一次意图必须赢过重绘开始时记下的旧位置，否则点了等于没点
    const late = takeScrollWant();
    const wantTop = late == null ? keepTop : late;
    if (scroller.scrollTop !== wantTop) scroller.scrollTop = wantTop;
  };
  // 按卡片 id 记内部滚动区：卡片顺序可以被拖动打乱，id 才是同一张卡
  const keepInner = new Map();
  for (const d of grid.children) keepInner.set(d.dataset.id, captureScrollers(d));
  const restoreInner = () => {
    for (const d of grid.children) restoreScrollers(d, keepInner.get(d.dataset.id));
  };
  grid.innerHTML = '';
  $('#empty').classList.toggle('hidden', layout.length > 0);
  // 1) 先实测每个卡片需要多宽（写死的宽度表适应不了真实数据），宽过看板就收到看板宽度
  // 占整行的卡片也一样实测：实测值是它的宽度下限，只是它本来就占满整行、永远不会窄于此
  const maxW = Math.max(320, grid.clientWidth || MW_PROBE.max);
  const sized = layout.map(p => {
    const measured = panelWidth(p, applyFilters(p));
    return { panel: p, measured, mw: Math.min(measured, maxW) };
  });
  // 2) 所有卡片先挂进 DOM，宽度这时才定得下来
  const divs = sized.map(s => createPanel(s.panel, s.mw));
  divs.forEach(d => grid.appendChild(d));
  // 3) 再渲染内容：此时容器已是最终宽度，画布不会按旧尺寸建图
  sized.forEach((s, i) => fillPanelBody(divs[i], s.panel, s.measured));
  backToTop();
  restoreInner();
  // 4) 布局落定（滚动条出现/消失会改可用宽度）后再统一校一次尺寸
  requestAnimationFrame(() => {
    for (const c of charts) {
      try {
        c.resize && c.resize();
      } catch (e) {}
    }
    backToTop();
    // 卡片高度这时才定得下来，偏移在矮容器里被浏览器夹过，需要再放一次
    restoreInner();
  });
}

function createPanel(panel, mw) {
  const div = document.createElement('div');
  const mode = widthMode(panel);
  div.className = `panel ${panelClass(panel)}${mode === 'wide' ? ' wide' : ''}${mode === 'full' ? ' full' : ''}`;
  div.style.setProperty('--mw', mw + 'px');
  div.style.setProperty('--mh', panelMh(panel) + 'px');
  div.draggable = true;
  div.dataset.id = panel.id;
  const title = panel.title || autoTitle(panel);
  div.innerHTML = `
    <div class="panel-head">
      <h3>${esc(title)}</h3>
      <div class="panel-ops">
        ${widthModeHtml(panel)}
        <button class="btn panel-menu-btn" title="卡片操作">⋯</button>
      </div>
    </div>
    <div class="panel-body"></div>`;
  div.querySelector('.panel-menu-btn').onclick = e => {
    e.stopPropagation();
    openMenu(e.currentTarget, panelMenuItems(panel), 'panel:' + panel.id);
  };
  div.querySelector('.width-select').onchange = e => {
    e.stopPropagation();
    setWidthMode(panel, e.target.value);
  };
  // 仅从标题栏按下时才允许拖拽排序（内容区留给右键/长按下钻；按钮和下拉框上不启动拖拽）
  let dragFromHead = false;
  div.addEventListener('mousedown', e => {
    dragFromHead = !!e.target.closest('.panel-head') && !e.target.closest('button, select');
  });
  div.addEventListener('dragstart', e => {
    if (!dragFromHead) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', panel.id);
  });
  // 拖到目标卡片的左半边 = 插到它前面，右半边 = 插到它后面（只调顺序，不换位置）
  div.addEventListener('dragover', e => {
    e.preventDefault();
    const r = div.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    div.classList.toggle('drop-after', after);
    div.classList.toggle('drop-before', !after);
  });
  div.addEventListener('dragleave', e => {
    if (!div.contains(e.relatedTarget as any)) div.classList.remove('drop-before', 'drop-after');
  });
  div.addEventListener('drop', e => {
    e.preventDefault();
    const after = div.classList.contains('drop-after');
    div.classList.remove('drop-before', 'drop-after');
    const srcId = e.dataTransfer.getData('text/plain');
    if (!srcId || srcId === panel.id) return;
    movePanelBefore(srcId, panel.id, after);
  });
  div.addEventListener('dragend', () => clearDropMarks());
  return div;
}

function clearDropMarks() {
  document
    .querySelectorAll('.drop-before, .drop-after')
    .forEach(el => el.classList.remove('drop-before', 'drop-after'));
}

// 把 srcId 卡片插到 targetId 卡片的前面（after=true 则插到后面）
async function movePanelBefore(srcId, targetId, after) {
  const from = layout.findIndex(p => p.id === srcId);
  if (from < 0) return;
  const [moved] = layout.splice(from, 1);
  let to = layout.findIndex(p => p.id === targetId);
  if (to < 0) {
    layout.splice(from, 0, moved);
    return;
  }
  if (after) to += 1;
  layout.splice(to, 0, moved);
  await saveLayout();
  renderAll();
}

function fillPanelBody(div, panel, measured) {
  const body = div.querySelector('.panel-body');
  const data = applyFilters(panel);
  panelCtx.set(panel.id, { panel, data, title: panel.title || autoTitle(panel) });
  // 窗口给不出这个视图实测需要的宽度时（窄档把卡片压到看板宽），视图改用紧凑画法：
  // 与其在窄处压字裁字，不如少画注解。实测宽度本身是「画全」的门槛，所以降级由实际宽度决定。
  const w = div.getBoundingClientRect().width;
  const ctx = { degrade: measured > 0 && w + 1 < measured };
  try {
    renderers[panel.type || 'stats'](body, data, panel, ctx);
  } catch (e) {
    body.innerHTML = `<div class="muted">渲染失败: ${esc(e.message)}</div>`;
  }
  // 右键 / 长按：命中图表元素或某个刻度区间时下钻到该数据项，都没命中则操作整张卡片
  const menuFor = pt => {
    const ctx = panelCtx.get(panel.id);
    const hit = ctx && ctx.axisDrill && ctx.axisDrill(pt);
    return hit && hit.length ? hit : panelMenuItems(panel);
  };
  body.addEventListener('contextmenu', e => {
    e.preventDefault();
    if (elementMenuHit) {
      setElementMenuHit(false);
      return;
    }
    openMenu({ clientX: e.clientX, clientY: e.clientY }, menuFor(e));
  });
  attachLongPress(body);
}

async function removePanel(id) {
  const panel = layout.find(p => p.id === id);
  if (isSkeleton(panel)) {
    toast('总览与交易明细不可删除', 'error');
    return;
  }
  panelCtx.delete(id);
  setLayout(layout.filter(p => p.id !== id));
  await saveLayout();
  renderAll();
}

// 卡片操作项（图表元素级菜单也要带上，右键到柱子上还能顺手改这张卡片）
function panelOpsItems(panel) {
  if (SNAPSHOT) return [];
  const items: any[] = [{ label: '编辑卡片', icon: 'i-edit', act: () => openModal(panel) }];
  if (!isSkeleton(panel)) items.push({ label: '删除卡片', icon: 'i-trash', danger: true, act: () => removePanel(panel.id) });
  return items;
}

// 卡片级菜单：明细下钻 + 按维度挑选数据项 + 卡片编辑/删除
function panelMenuItems(panel) {
  const ctx = panelCtx.get(panel.id);
  if (!ctx) return [];
  const { data } = ctx;
  const items: any[] = [drillItem(panelScope(panel, data))];
  const buckets = topBuckets(panel, data);
  if (buckets.length > 1) {
    items.push({
      label: `选数据项 · ${DIM_LABELS[panel.dimension] || '全部'}`,
      icon: 'i-grid',
      act: () =>
        openMenu(
          lastPointer,
          buckets.map(b => ({
            label: `${b.key}（${b.text}）`,
            act: () => openDrill(bucketScope(panel, panel.dimension, b.key, b.dir, data)),
          })),
        ),
    });
  }
  items.push(...panelOpsItems(panel));
  return items;
}

// 长按无法精确命中画布内的柱条，用榜单代替：取该视图指标最大的若干桶
function topBuckets(panel, data) {
  if (panel.type === 'stats' || panel.type === 'table') return [];
  const dim = panel.dimension || 'month';
  const metric = panel.metric === 'all' ? 'expense' : panel.metric || 'expense';
  const dir = metric === 'expense' || metric === 'income' ? metric : null;
  return aggregate(data, dim)
    .filter(e => metricValue(e, metric) !== 0)
    .sort((a, b) => Math.abs(metricValue(b, metric)) - Math.abs(metricValue(a, metric)))
    .slice(0, 12)
    .map(e => ({ key: e.key, text: metricText(e, metric), dir }));
}

const TYPE_LABELS = {
  stats: '总览',
  table: '交易明细',
  treemap: '矩形树图',
  scatter: '散点分布',
  stacked: '堆叠柱',
  calendar: '日历热力',
};
// 整理卡片里标明这张卡片的视图种类：直接取编辑器「视图类型」的选项名，剥掉实现库后缀
const TYPE_TAGS = (() => {
  const m = {};
  const sel = document.getElementById('pType');
  if (sel) for (const o of sel.options) m[o.value] = o.textContent.replace(/（(?:ECharts|Chart\.js|D3)）/g, '');
  return m;
})();
function autoTitle(p) {
  if (TYPE_LABELS[p.type] && (p.type === 'stats' || p.type === 'table')) return TYPE_LABELS[p.type];
  const base = `${DIM_LABELS[p.dimension] || ''}${METRIC_LABELS[p.metric] || ''}`;
  return TYPE_LABELS[p.type] ? `${TYPE_LABELS[p.type]} · ${base}` : base;
}

const renderers = {
  stats(el, data, panel) {
    const inc = data.filter(t => t.direction === 'income').reduce((s, t) => s + t.amount, 0);
    const exp = data.filter(t => t.direction === 'expense').reduce((s, t) => s + t.amount, 0);
    const net = inc - exp;
    // 「不计收支」的金额两边都不进，笔数却算在里面：界面必须说明，否则看起来像收支合计对不上笔数
    const neutralCount = data.filter(t => t.direction === 'neutral').length;
    el.innerHTML = `
      <div class="stat-cards">
        <div class="stat-card" data-label="总支出" data-dir="expense"><div class="label">总支出</div><div class="value expense" id="svExp"></div></div>
        <div class="stat-card" data-label="总收入" data-dir="income"><div class="label">总收入</div><div class="value income" id="svInc"></div></div>
        <div class="stat-card" data-label="净额"><div class="label">净额</div><div class="value ${net < 0 ? 'net-neg' : 'income'}" id="svNet"></div></div>
        <div class="stat-card" data-label="交易笔数"><div class="label">交易笔数（去重后）</div><div class="value" id="svCnt"></div>
          <div class="muted sub">原始 ${stateInfo.rawCount} 行 / ${stateInfo.files} 个账单文件</div>${
            neutralCount
              ? `<div class="muted sub" title="如信用卡还款、账户互转：金额既不进支出也不进收入，但仍是一笔流水">含 ${neutralCount} 笔「不计收支」，金额不进上面的收支合计</div>`
              : ''
          }</div>
      </div>`;
    animateValue(el.querySelector('#svExp'), exp);
    animateValue(el.querySelector('#svInc'), inc);
    animateValue(el.querySelector('#svNet'), net);
    animateValue(el.querySelector('#svCnt'), data.length, '', true);
    // 统计卡右键：下钻到构成该指标的这批记录
    const title = panel.title || autoTitle(panel);
    el.querySelectorAll('.stat-card').forEach(card => {
      const dir = card.dataset.dir;
      const rows = dir ? data.filter(t => t.direction === dir) : data;
      const scope = makeScope(
        title,
        `${card.dataset.label}${dir ? `（${dirLabel(dir)}）` : ''} · ${rows.length} 笔`,
        rows,
      );
      card.addEventListener('contextmenu', e => openElementMenu(e, [drillItem(scope), ...panelOpsItems(panel)]));
    });
  },
  ...chartRenderers,
  ...tableRenderers,
};
export {
  renderAll,
  createPanel,
  movePanelBefore,
  fillPanelBody,
  removePanel,
  panelOpsItems,
  panelMenuItems,
  topBuckets,
  TYPE_LABELS,
  TYPE_TAGS,
  autoTitle,
  renderers,
};
