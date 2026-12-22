// 前端共享状态与常量：全应用只有这一份可变状态（其余模块 import 后读，写走 setXxx）。
// 这里不碰 DOM、不发请求，便于单独推理「界面上此刻是什么」。

/* ---------- 数据类型 ---------- */
// 一行交易（内核 getView 的输出）。字段大多可缺省：手动条目与解析器产出的行并不对齐，
// 缺省当空串处理是本仓库一贯口径（历史上靠 `|| ''` 兜着）。
export interface Txn {
  id: string;
  rawId?: string;
  rawIds?: string[];
  manualId?: string | null;
  manual?: boolean;
  date: string;
  day: string;
  hasTime?: boolean;
  amount: number;
  direction: 'expense' | 'income' | 'neutral';
  category?: string;
  counterparty?: string;
  account?: string;
  description?: string;
  status?: string;
  txid?: string;
  contentKey?: string | null;
  extra?: Record<string, string>;
  sources?: string[];
  duplicates?: number;
  detached?: boolean;
  excluded?: boolean;
  channel?: string;
  balance?: number | null;
  balanceOk?: boolean | null;
  ocrConf?: number | null;
  reviewState?: 'pending' | 'confirmed' | null;
  [k: string]: any;
}

// 一张看板卡片。type 决定用哪个渲染器；skeleton（总览 / 交易明细）不可删除
export interface Panel {
  id: string;
  type: string;
  title?: string;
  dimension?: string;
  metric?: string;
  topN?: number;
  wmode?: string;
  keyword?: string;
  from?: string;
  to?: string;
  skeleton?: boolean;
  [k: string]: any;
}

// 内核 info() 的形状（前端用到的部分 + 允许扩展）
export interface StateInfo {
  folders: string[];
  transactions?: Txn[];
  rawCount: number;
  files: number;
  errors: { file: string; error: string }[];
  scannedAt: string | null;
  hiddenCount: number;
  fileReports?: any[];
  imports?: any[];
  caps?: Record<string, any>;
  rules?: { useBuiltin: boolean; custom: any[] };
  fields?: { standard: [string, string][]; extra: string[] };
  ui?: { layout: Panel[] | null; theme: string; scale: string | null };
  unmergedCount?: number;
  ops?: any[];
  loadError?: string | null;
  [k: string]: any;
}

export interface Filters {
  from: string;
  to: string;
  direction: string;
  keyword: string;
  includeExcluded: boolean;
  review: string;
  dedup: string;
}

/* ---------- 常量 ---------- */
/** 查询选择器：界面上取到的元素一律当场就有（模板里的 id 都是静态写死的），
 *  类型放宽到 any 是为了让「一定要取到」这件事只在一处声明，不在每行调用点重复断言 */
export const $ = (sel: string): any => document.querySelector(sel);

// 旧版把看板布局存在 localStorage 里。现在权威副本在账本（state.ui.layout），
// 这个键只为迁移读一次：并进账本成功之后它就该消失
export const LAYOUT_KEY = 'pf-dashboard-layout-v1';
export const DIM_LABELS = {
  month: '按月',
  day: '按日',
  category: '按分类',
  counterparty: '按交易对方',
  account: '按账户',
  source: '按来源文件',
};
export const METRIC_LABELS = {
  expense: '支出金额',
  income: '收入金额',
  net: '净额',
  count: '交易笔数',
  all: '收支对比',
};
/* ---------- 各视图真正用到的选项 ----------
   编辑卡片里有不少选项对某些图毫无影响：日历热力图固定按日、散点图固定「时间 × 金额」、
   堆叠柱只按月/日分段——选什么都一样，选项就是假的。
   这里按视图列出真正生效的选项：不在表里的置灰禁用；整组都不生效的，控件整个禁用，
   换成一句「这张图实际怎么分类」的说明。 */
export const ALL_DIMS = ['month', 'day', 'category', 'counterparty', 'account', 'source'];
export const ALL_METRICS = ['expense', 'income', 'net', 'count', 'all'];
// 「收入+支出对比」只有折线、柱状能真的画出两条系列；其余视图里它会被悄悄当成「笔数」，
// 与选项文案对不上，所以对那些视图一律不算生效
export const SINGLE_METRICS = ['expense', 'income', 'net', 'count'];
export const METRIC_SINGLE_NOTE = '「收入+支出对比」只对折线、柱状有效，这个视图按单一指标呈现。';
export const VIEW_CAPS: Record<string, any> = {
  line: { dims: ALL_DIMS, metrics: ALL_METRICS },
  bar: { dims: ALL_DIMS, metrics: ALL_METRICS },
  pie: {
    dims: ALL_DIMS,
    metrics: SINGLE_METRICS,
    topN: true,
    topNLabel: '显示条数 TopN',
    metricNote: METRIC_SINGLE_NOTE,
  },
  rank: {
    dims: ALL_DIMS,
    metrics: SINGLE_METRICS,
    topN: true,
    topNLabel: '显示条数 TopN',
    metricNote: METRIC_SINGLE_NOTE,
  },
  treemap: { dims: ALL_DIMS, metrics: SINGLE_METRICS, metricNote: METRIC_SINGLE_NOTE },
  scatter: {
    dims: [],
    metrics: [],
    dimNote: '散点图固定以「时间 × 金额」画出每一笔，不按维度分组。',
    metricNote: '每个点就是一笔交易：横轴是时间、纵轴是金额，没有可选的统计指标。',
  },
  stacked: {
    dims: ['month', 'day'],
    metrics: SINGLE_METRICS,
    topN: true,
    topNLabel: '显示分类数 TopN（其余归入「其他」）',
    dimNote: '堆叠柱只按「月」或「日」分段：横轴是周期，每一段里按分类堆叠。',
    metricNote: METRIC_SINGLE_NOTE,
  },
  calendar: {
    dims: [],
    metrics: SINGLE_METRICS,
    dimValue: 'day',
    dimNote: '日历热力图固定按日展示：一天一格，颜色深浅表示当天的金额。',
    metricNote: METRIC_SINGLE_NOTE,
  },
};
// 卡片宽度的三种状态，收在一个下拉小选单里：收缩 / 尽量宽 / 占整行
// （这些表连同下面的旧默认布局表，都必须在布局的初始化读取之前声明完：const 有暂时性死区，
//   写在 `let layout = ...` 之后会让 loadLayout 抛异常、被 catch 吞掉，用户的布局被无声重置成默认）
export const WIDTH_MODES = ['compact', 'wide', 'full'];
export const WIDTH_MODE_LABEL = { compact: '收缩', wide: '尽量宽', full: '占整行' };
export const WIDTH_MODE_DESC = {
  compact: '只占实测最小宽度',
  wide: '吃掉本行剩下的宽度',
  full: '独占一整行，宽度随窗口变化',
};
// 旧版默认布局的顺序与标题，用来识别「从没手动调过布局」的老数据
export const OLD_DEFAULT_ORDER = ['stats', 'line', 'pie', 'rank', 'pie', 'table'];
export const OLD_DEFAULT_TITLES = ['总览', '收支月度趋势', '支出分类占比', '支出去向排行', '支出账户分布', '交易明细'];
/* 快照模式：由「分享协作 · 网页快照」生成的自包含只读文件 */
export const SNAPSHOT = window.__SNAPSHOT__ || null;

/* ---------- 可变状态 ---------- */
export let txns: Txn[] = [];
export let stateInfo: StateInfo = {
  folders: [],
  rawCount: 0,
  files: 0,
  errors: [],
  scannedAt: null,
  hiddenCount: 0,
  fileReports: [],
};
// 布局的权威副本在账本里，取回来是异步的：先摆默认布局，refresh() 拿到账本后再换。
// 快照模式直接用内联的那份，不需要账本
export let layout: Panel[] = normalizeLayout(SNAPSHOT && SNAPSHOT.layout ? SNAPSHOT.layout : defaultLayout());
export let charts: any[] = [];
export const filters: Filters = {
  from: '',
  to: '',
  direction: 'all',
  keyword: '',
  includeExcluded: false,
  review: 'all',
  dedup: 'all',
};
export let rulesState: { useBuiltin: boolean; custom: { id?: string; fields: string[] }[] } = {
  useBuiltin: true,
  custom: [],
};
export let fieldsState: { standard: [string, string][]; extra: string[] } = { standard: [], extra: [] };

export function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function defaultLayout(): Panel[] {
  return [
    { id: uid(), type: 'stats', title: '总览', skeleton: true, wmode: 'full' },
    { id: uid(), type: 'table', title: '交易明细', skeleton: true, wmode: 'full' },
    { id: uid(), type: 'line', dimension: 'month', metric: 'all', title: '收支月度趋势', wmode: 'wide' },
    {
      id: uid(),
      type: 'pie',
      dimension: 'category',
      metric: 'expense',
      topN: 10,
      title: '支出分类占比',
      wmode: 'wide',
    },
    {
      id: uid(),
      type: 'rank',
      dimension: 'counterparty',
      metric: 'expense',
      topN: 10,
      title: '支出去向排行',
      wmode: 'wide',
    },
    { id: uid(), type: 'pie', dimension: 'account', metric: 'expense', topN: 8, title: '支出账户分布', wmode: 'wide' },
  ];
}

// 总览与交易明细是看板骨架：不可删除。宽度状态和其它卡片一样归用户调，不再是骨架的一部分。
export function isSkeleton(panel: Panel): boolean {
  return !!(panel && panel.skeleton === true);
}

export function normalizeLayout(list: Panel[]): Panel[] {
  const out = list.map(p => {
    // span / mwLevel 是旧版布局里的废字段：解构出来只是为了从 payload 里摘掉
    const { span: _span, mwLevel: _mwLevel, wide, pinned, ...rest } = p;
    const skeleton = pinned === true || rest.skeleton === true;
    const mode = skeleton
      ? 'full'
      : WIDTH_MODES.includes(rest.wmode)
        ? rest.wmode
        : wide === false
          ? 'compact'
          : 'wide';
    return { ...rest, skeleton, wmode: mode };
  });
  // 老布局里还没有骨架标记：把首个总览与首个交易明细当骨架
  if (!out.some(isSkeleton)) {
    const s = out.find(p => p.type === 'stats');
    const t = out.find(p => p.type === 'table');
    if (s) s.skeleton = true;
    if (t) t.skeleton = true;
  }
  return out;
}

// 卡片渲染时登记的 { panel, data }：菜单与下钻按 id 回查当前口径
export const panelCtx = new Map<string, any>();

// 最小宽度实测缓存。放这里而不是放 measure.ts：布局层（applyTier）与实测层都要清它，
// 又都不能反过来依赖对方。
export const mwCache = new Map<string, number>();

// 「元素级菜单已弹出」的标记：图表里右键（ECharts 事件没有原生 event，stopPropagation 无从下手）
// 只能靠一个标记挡住卡片级菜单，否则会同时弹出两层
export let elementMenuHit = false;
export const setElementMenuHit = (v: boolean) => {
  elementMenuHit = v;
};

// 写口：ES 模块的 import 是只读视图，跨模块写必须走 setter（这样「谁能改」一眼可见）
export const setTxns = (v: Txn[]) => {
  txns = v;
};
export const setStateInfo = (v: StateInfo) => {
  stateInfo = v;
};
export const setLayout = (v: Panel[]) => {
  layout = v;
};
export const setCharts = (v: any[]) => {
  charts = v;
};
export const setRulesState = (v: any) => {
  rulesState = v;
};
export const setFieldsState = (v: any) => {
  fieldsState = v;
};
