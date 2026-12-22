// 筛选与聚合：全局筛选口径、分桶、指标取值、下钻范围。图表与表格都读这一份。
import { txns, filters, DIM_LABELS } from './state.js';
import { fmt, dirLabel } from './dom.js';
import { autoTitle } from './panels.js';
import { openDrill } from './modals.js';
/* ---------- 筛选与聚合 ---------- */
// 时间轴视图：横轴是时间——按月/按日维度，或日历/堆叠这类天生按时间铺开的图。
// 只有这类视图才「按时间选日期范围」才有意义
function isTimeAxis(panel) {
  if (!panel) return false;
  if (panel.type === 'calendar' || panel.type === 'stacked') return true;
  return panel.dimension === 'month' || panel.dimension === 'day';
}
function isPending(t) {
  return t.reviewState === 'pending';
}
const pendingCount = () => txns.filter(isPending).length;
// 去重轴的两个档位：与来源列徽标（N 来源 / 已解去重）读同一份判据，筛选与表格不会各说各话。
// 合并过 = 这条记录背后不止一个原始行；解去重 = 这条被人为拆出来、不再参与合并
const isMerged = t => (t.duplicates || 1) > 1;
const isDetached = t => !!t.detached;
const mergedCount = () => txns.filter(isMerged).length;
const detachedCount = () => txns.filter(isDetached).length;
// 队列里的优先级：余额链对不上 > 其余（置信度只写在角标 tooltip 里，不够硬，不拿来排序）
const riskRank = t => (t.balanceOk === false ? 0 : 1);
// 扫描/导入完成的话术里直接带上「还有几笔要人看」：队列建好了却不吭声，等于没有队列
const reviewHint = () => (pendingCount() ? `，${pendingCount()} 笔待复核` : '');

// 传整张 panel 进来：除全局筛选外，还叠加这张卡自己的关键词与日期范围（from/to）。
// 这样图表聚合与元素下钻共用同一份已过滤数据，口径不会漂移
function applyFilters(panel) {
  const p = panel || {};
  const kw = (filters.keyword || '').toLowerCase();
  const pkw = (p.keyword || '').toLowerCase();
  return txns.filter(t => {
    if (!filters.includeExcluded && t.excluded) return false;
    if (filters.direction !== 'all' && t.direction !== filters.direction) return false;
    // 复核档：待复核 = 视觉通道识别且未经人工确认；已确认 = 确认过或改过
    if (filters.review === 'pending' && !isPending(t)) return false;
    // 「仅已确认」= 不需要人工再看一眼的那些：显式确认过的，以及无损来源（reviewState 为 null 的行）。
    // 以前只留 reviewState === 'confirmed'，把 CSV/PDF 这些本来就不需要复核的行一起筛掉了，与界面文案不符
    if (filters.review === 'confirmed' && isPending(t)) return false;
    // 去重档：合并过的与拆开的互斥——拆开后各自一条记录，两边都不该冒充对方
    if (filters.dedup === 'merged' && !isMerged(t)) return false;
    if (filters.dedup === 'detached' && !isDetached(t)) return false;
    if (filters.from && t.day < filters.from) return false;
    if (filters.to && t.day > filters.to) return false;
    // 卡片自己的日期范围（仅时间轴视图填写），在全局区间之上再收窄
    if (p.from && t.day < p.from) return false;
    if (p.to && t.day > p.to) return false;
    if (kw || pkw) {
      const hay = `${t.counterparty} ${t.description} ${t.category} ${t.account}`.toLowerCase();
      if (kw && !hay.includes(kw)) return false;
      if (pkw && !hay.includes(pkw)) return false;
    }
    return true;
  });
}

// 分桶口径的唯一出口：图表聚合与元素级下钻共用，避免两处逻辑漂移
function bucketKey(t, dimension) {
  switch (dimension) {
    case 'day':
      return t.day;
    case 'month':
      return t.day.slice(0, 7);
    case 'category':
      return t.category || '未分类';
    case 'counterparty':
      return t.counterparty || '未知';
    case 'account':
      return t.account || '未知账户';
    case 'source':
      return ((t.sources && t.sources[0]) || '未知').split('#')[0].split(/[\\/]/).pop();
    default:
      return '全部';
  }
}

function aggregate(data, dimension) {
  const map = new Map();
  for (const t of data) {
    const key = bucketKey(t, dimension);
    let v = map.get(key);
    if (!v) {
      v = { income: 0, expense: 0, count: 0 };
      map.set(key, v);
    }
    if (t.direction === 'income') v.income += t.amount;
    else if (t.direction === 'expense') v.expense += t.amount;
    v.count++;
  }
  const r2 = x => Math.round(x * 100) / 100;
  const arr = [...map.entries()].map(([key, v]) => ({
    key,
    income: r2(v.income),
    expense: r2(v.expense),
    net: r2(v.income - v.expense),
    count: v.count,
  }));
  if (dimension === 'day' || dimension === 'month') arr.sort((a, b) => (a.key < b.key ? -1 : 1));
  return arr;
}

function metricValue(e, metric) {
  return metric === 'expense' ? e.expense : metric === 'income' ? e.income : metric === 'net' ? e.net : e.count;
}

/* ---------- 下钻范围 ---------- */
// 命中某个数据项时，只有真正构成该柱/扇形的记录才算「这一项」
function metricDir(metric, seriesName: string = null) {
  if (seriesName === '支出') return 'expense';
  if (seriesName === '收入') return 'income';
  return metric === 'expense' || metric === 'income' ? metric : null;
}
function makeScope(title, sub, rows) {
  return { title, sub, rows };
}
function panelScope(panel, data) {
  const rng = panel.from || panel.to ? `日期 ${panel.from || '不限'} ~ ${panel.to || '不限'} · ` : '';
  return makeScope(
    panel.title || autoTitle(panel),
    `${rng}${panel.keyword ? `关键词「${panel.keyword}」 · ` : ''}本视图 ${data.length} 笔`,
    data,
  );
}
function bucketScope(panel, dimension, keys, dir, data) {
  const set = new Set(Array.isArray(keys) ? keys : [keys]);
  const rows = data.filter(t => set.has(bucketKey(t, dimension)) && (!dir || t.direction === dir));
  const label = [...set].join('、');
  return makeScope(
    panel.title || autoTitle(panel),
    `${DIM_LABELS[dimension] || ''} = ${label}${dir ? ` · ${dirLabel(dir)}` : ''} · ${rows.length} 笔`,
    rows,
  );
}
function drillItem(scope) {
  return { label: `打开明细（${scope.rows.length} 笔）`, icon: 'i-list', disabled: !scope.rows.length, act: () => openDrill(scope) };
}
function metricText(e, metric) {
  return metric === 'count' ? `${e.count} 笔` : `¥${fmt(metricValue(e, metric))}`;
}
export {
  isTimeAxis,
  isPending,
  pendingCount,
  isMerged,
  isDetached,
  mergedCount,
  detachedCount,
  riskRank,
  reviewHint,
  applyFilters,
  bucketKey,
  aggregate,
  metricValue,
  metricDir,
  makeScope,
  panelScope,
  bucketScope,
  drillItem,
  metricText,
};
