/* 看板前端：全局筛选 + 可自定义卡片（每张卡片装一个视图）+ 手动记账 + 桌面集成 */
const $ = sel => document.querySelector(sel);
// 旧版把看板布局存在 localStorage 里。现在权威副本在账本（state.ui.layout），
// 这个键只为迁移读一次：并进账本成功之后它就该消失
const LAYOUT_KEY = 'pf-dashboard-layout-v1';
const DIM_LABELS = { month: '按月', day: '按日', category: '按分类', counterparty: '按交易对方', account: '按账户', source: '按来源文件' };
const METRIC_LABELS = { expense: '支出金额', income: '收入金额', net: '净额', count: '交易笔数', all: '收支对比' };
/* ---------- 各视图真正用到的选项 ----------
   编辑卡片里有不少选项对某些图毫无影响：日历热力图固定按日、散点图固定「时间 × 金额」、
   堆叠柱只按月/日分段——选什么都一样，选项就是假的。
   这里按视图列出真正生效的选项：不在表里的置灰禁用；整组都不生效的，控件整个禁用，
   换成一句「这张图实际怎么分类」的说明。 */
const ALL_DIMS = ['month', 'day', 'category', 'counterparty', 'account', 'source'];
const ALL_METRICS = ['expense', 'income', 'net', 'count', 'all'];
// 「收入+支出对比」只有折线、柱状能真的画出两条系列；其余视图里它会被悄悄当成「笔数」，
// 与选项文案对不上，所以对那些视图一律不算生效
const SINGLE_METRICS = ['expense', 'income', 'net', 'count'];
const METRIC_SINGLE_NOTE = '「收入+支出对比」只对折线、柱状有效，这个视图按单一指标呈现。';
const VIEW_CAPS = {
  line: { dims: ALL_DIMS, metrics: ALL_METRICS },
  bar: { dims: ALL_DIMS, metrics: ALL_METRICS },
  pie: { dims: ALL_DIMS, metrics: SINGLE_METRICS, topN: true, topNLabel: '显示条数 TopN', metricNote: METRIC_SINGLE_NOTE },
  rank: { dims: ALL_DIMS, metrics: SINGLE_METRICS, topN: true, topNLabel: '显示条数 TopN', metricNote: METRIC_SINGLE_NOTE },
  treemap: { dims: ALL_DIMS, metrics: SINGLE_METRICS, metricNote: METRIC_SINGLE_NOTE },
  scatter: {
    dims: [], metrics: [],
    dimNote: '散点图固定以「时间 × 金额」画出每一笔，不按维度分组。',
    metricNote: '每个点就是一笔交易：横轴是时间、纵轴是金额，没有可选的统计指标。',
  },
  stacked: {
    dims: ['month', 'day'], metrics: SINGLE_METRICS, topN: true,
    topNLabel: '显示分类数 TopN（其余归入「其他」）',
    dimNote: '堆叠柱只按「月」或「日」分段：横轴是周期，每一段里按分类堆叠。',
    metricNote: METRIC_SINGLE_NOTE,
  },
  calendar: {
    dims: [], metrics: SINGLE_METRICS, dimValue: 'day',
    dimNote: '日历热力图固定按日展示：一天一格，颜色深浅表示当天的金额。',
    metricNote: METRIC_SINGLE_NOTE,
  },
};
// 卡片宽度的三种状态，收在一个下拉小选单里：收缩 / 尽量宽 / 占整行
// （这些表连同下面的旧默认布局表，都必须在布局的初始化读取之前声明完：const 有暂时性死区，
//   写在 `let layout = ...` 之后会让 loadLayout 抛异常、被 catch 吞掉，用户的布局被无声重置成默认）
const WIDTH_MODES = ['compact', 'wide', 'full'];
const WIDTH_MODE_LABEL = { compact: '收缩', wide: '尽量宽', full: '占整行' };
const WIDTH_MODE_DESC = {
  compact: '只占实测最小宽度',
  wide: '吃掉本行剩下的宽度',
  full: '独占一整行，宽度随窗口变化',
};
// 旧版默认布局的顺序与标题，用来识别「从没手动调过布局」的老数据
const OLD_DEFAULT_ORDER = ['stats', 'line', 'pie', 'rank', 'pie', 'table'];
const OLD_DEFAULT_TITLES = ['总览', '收支月度趋势', '支出分类占比', '支出去向排行', '支出账户分布', '交易明细'];
/* 快照模式：由「分享协作 · 网页快照」生成的自包含只读文件 */
const SNAPSHOT = window.__SNAPSHOT__ || null;

let txns = [];
let stateInfo = { folders: [], rawCount: 0, files: 0, errors: [], scannedAt: null, hiddenCount: 0, fileReports: [] };
// 布局的权威副本在账本里，取回来是异步的：先摆默认布局，refresh() 拿到账本后再换。
// 快照模式直接用内联的那份，不需要账本
let layout = normalizeLayout((SNAPSHOT && SNAPSHOT.layout) ? SNAPSHOT.layout : defaultLayout());
let charts = [];
const filters = { from: '', to: '', direction: 'all', keyword: '', includeExcluded: false, review: 'all', dedup: 'all' };
let rulesState = { useBuiltin: true, custom: [] };
let fieldsState = { standard: [], extra: [] };
let ruleDraft = null; // 规则编辑草稿，保存前不影响后端

function defaultLayout() {
  return [
    { id: uid(), type: 'stats', title: '总览', skeleton: true, wmode: 'full' },
    { id: uid(), type: 'table', title: '交易明细', skeleton: true, wmode: 'full' },
    { id: uid(), type: 'line', dimension: 'month', metric: 'all', title: '收支月度趋势', wmode: 'wide' },
    { id: uid(), type: 'pie', dimension: 'category', metric: 'expense', topN: 10, title: '支出分类占比', wmode: 'wide' },
    { id: uid(), type: 'rank', dimension: 'counterparty', metric: 'expense', topN: 10, title: '支出去向排行', wmode: 'wide' },
    { id: uid(), type: 'pie', dimension: 'account', metric: 'expense', topN: 8, title: '支出账户分布', wmode: 'wide' },
  ];
}

// 总览与交易明细是看板骨架：不可删除。宽度状态和其它卡片一样归用户调，不再是骨架的一部分。
function isSkeleton(panel) { return panel && panel.skeleton === true; }

/* ---------- 窗口梯度 ----------
   看板内部只有五档布局：PC横 / 平板横 / 近似正方形 / 平板竖 / 手机竖。
   判据只看窗口宽度与宽高比，与机型无关；JS 算完写到 <html data-tier>，CSS 按同一套判据取样式。
   同一档里，卡片内部长什么样、实测最小宽度是多少，全都定死：
   换档才重算，不存在「这张卡片在这个窗口量一套、到那个窗口又一套」。
   这一层是必须的：卡片内部布局以前跟着视口走，而实测是在离屏探针里做的，
   探针与实卡片一旦落在不同的视口规则里，量出来的宽就跟实卡片不是一回事。 */
const TIERS = [
  { id: 'pc',       label: 'PC横',       cols: 4, narrow: false },
  { id: 'tablet-l', label: '平板横',     cols: 4, narrow: false },
  { id: 'square',   label: '近似正方形', cols: 2, narrow: false },
  { id: 'tablet-p', label: '平板竖',     cols: 2, narrow: true },
  { id: 'phone',    label: '手机竖',     cols: 1, narrow: true },
];
function tierOf(w, h) {
  const ar = h > 0 ? w / h : 1;
  if (ar >= 1.2) return w >= 1280 ? 'pc' : 'tablet-l';
  if (ar >= 0.85) return 'square';
  return w >= 600 ? 'tablet-p' : 'phone';
}
function currentTier() { return tierOf(innerWidth, innerHeight); }
function tierProfile(id) { return TIERS.find(t => t.id === (id || currentTier())) || TIERS[0]; }

// 窄档（平板竖 / 手机竖）一行放不下两张卡片，三档宽度在这里没有意义
function isNarrowTier() { return tierProfile().narrow; }

// 换档 = 换一套布局：实测宽度要重算，卡片也要重排
let tierNow = currentTier();
function applyTier() {
  const t = currentTier();
  const changed = t !== tierNow;
  tierNow = t;
  document.documentElement.dataset.tier = t;
  if (changed) mwCache.clear();
  return changed;
}

/* ---------- 显示大小（小 / 中 / 大）----------
   与窗口梯度是两条互不相干的轴：梯度管「窗口多宽 → 卡片内部怎么排」，这一档管「字与控件多大」。
   小 = 现在 PC 大屏上那套，中 = 手机与小笔电，大 = 老年友好版。
   乘数只有 CSS 里那一份（--ui-scale，见 styles.css 的 html[data-scale]）：
   JS 要 px 数时量一个真实元素拿回结果，不把 1.14 / 1.3 抄进脚本——抄了就有两处事实，改一处忘一处。 */
const SCALE_MODES = ['sm', 'md', 'lg'];
const SCALE_LABEL = { sm: '小', md: '中', lg: '大' };
const SCALE_DESC = { sm: 'PC 大屏', md: '手机与小笔电', lg: '老年友好' };
// 首屏缓存一份「用户明确选过的档」，权威副本在 state.ui.scale（与主题同一套两条腿，避免加载完才跳一下样式）
// 只存明确选过的：没选过时这一份是空的，才轮得到按宿主挑默认（PC 小、手机中）
const SCALE_KEY = 'pf-scale';
// 预览与探针要直接指定档位：?scale=md。它只影响这一次，不写进任何持久层
const URL_SCALE = new URLSearchParams(location.search).get('scale');
/* 从没存过时按「窗口梯度 + 设备像素比」挑：窄屏（手机竖 / 平板竖）给中，其余给小。
   只在这一刻挑一次——之后窗口拉大缩小动的是梯度，不该偷偷改用户看得见的那个档位。
   dpr 各端含义不同（安卓 = 屏幕密度，桌面 = 系统缩放倍率），能确定的一层意思是
   「这块高分屏到现在一次放大都没做过」：CSS 视口宽到 2400 以上而 dpr 仍是 1，
   多半是小笔电开着 100% 缩放，默认给「小」就是一屏芝麻字；
   dpr 已经 >1 说明系统或屏幕自己放大过了，不该再叠一层。
   这一条只管从没明确选过档位的启动：账本里那份、或首屏缓存里那份永远优先。 */
function defaultScale() {
  if (isNarrowTier()) return 'md';
  if ((window.devicePixelRatio || 1) <= 1 && innerWidth >= 2400) return 'md';
  return 'sm';
}
let scaleNow = '';
let scaleRule = null;
// 量出来的乘数：读那条声明拿到的是没求值的 calc(...) 串，parseFloat 只会得到 NaN
function uiScale() {
  if (!scaleRule) {
    scaleRule = document.createElement('div');
    scaleRule.style.cssText = 'position:fixed;top:-9999px;left:0;width:0;visibility:hidden;pointer-events:none;height:calc(100px * var(--ui-scale))';
    document.documentElement.appendChild(scaleRule);
  }
  const h = scaleRule.getBoundingClientRect().height;
  return h > 0 ? h / 100 : 1;
}
// 画布里的数不归 CSS 令牌管（ECharts / Chart.js / D3 都是 JS 给数），所以同样从这个乘数走
function uiPx(n) { return Math.round(n * uiScale()); }
function scaleTitle(v) {
  return `显示大小：${SCALE_LABEL[v]}（${SCALE_DESC[v]}）｜窗口梯度：${tierProfile().label}｜设备像素比：${window.devicePixelRatio || 1}`;
}
// 返回是否真的换了档：换档要重画，实测宽度按「梯度 + 档位」分键
function applyScale(v) {
  const want = SCALE_MODES.includes(URL_SCALE) ? URL_SCALE : v;
  const next = SCALE_MODES.includes(want) ? want : defaultScale();
  const changed = next !== scaleNow;
  scaleNow = next;
  document.documentElement.dataset.scale = next;
  const sel = $('#scaleSelect');
  if (sel) sel.title = scaleTitle(next);
  return changed;
}
function setScale(v) {
  const sel = $('#scaleSelect');
  const next = SCALE_MODES.includes(v) ? v : defaultScale();
  sel.value = next;
  return applyScale(next);
}

// 卡片自己存下来的宽度偏好（窄屏档 / 骨架卡强制的是生效值，不是用户的偏好）
function storedWidthMode(panel) {
  const m = panel && panel.wmode;
  return WIDTH_MODES.includes(m) ? m : 'wide';
}
// 宽度锁定：窄屏档（一行放不下两张）与骨架卡（总览 / 交易明细）都强制「占整行」、不可改。
// 骨架是看板的固定结构，宽度若随用户拖拽变化，看板骨架就会被拆散
function widthLocked(panel) { return isNarrowTier() || isSkeleton(panel); }
function widthMode(panel) {
  return widthLocked(panel) ? 'full' : storedWidthMode(panel);
}
// 同一个门面的文案：卡片头、整理卡片、编辑器三处都用它
function widthModeTitle(mode, panel) {
  // 两个强制原因可以同时成立（窄档里的骨架卡）：都写出来，用户才知道是哪条规则在起作用
  const tags = [];
  if (isSkeleton(panel)) tags.push('骨架卡片固定占整行');
  if (isNarrowTier()) tags.push('窄屏档强制占整行');
  const forced = tags.length ? '｜' + tags.join('｜') : '';
  return `宽度状态：${WIDTH_MODE_LABEL[mode]}（${WIDTH_MODE_DESC[mode]}）｜窗口梯度：${tierProfile().label}${forced}`;
}
// 三个状态就是下拉的三个选项，选项顺序即卡片头里从左到右的语义强度；
// 被锁定时（窄屏档 / 骨架卡）另外两档不是"没有"，而是明确变灰——看得见当前只有一档可选，才知道不是控件坏了
function widthModeOptions(mode, locked) {
  return WIDTH_MODES.map(v => `<option value="${v}"${v === mode ? ' selected' : ''}${locked && v !== 'full' ? ' disabled' : ''}>${WIDTH_MODE_LABEL[v]}</option>`).join('');
}
function widthModeHtml(panel, cls) {
  const m = widthMode(panel);
  const locked = widthLocked(panel);
  // draggable=false：卡片整体可拖，但下拉框上要留给原生选单，按下它不该变成拖卡片
  return `<select class="width-select${cls ? ' ' + cls : ''}" draggable="false" title="${esc(widthModeTitle(m, panel))}">${widthModeOptions(m, locked)}</select>`;
}
// 换宽度状态：三处入口都走这里，状态存进布局后整块重画
async function setWidthMode(panel, mode) {
  if (!WIDTH_MODES.includes(mode)) return;
  // 变灰的档位不该被任何来路写进去；这里必须重画一次，否则控件会停在选中的变灰值上，
  // 显示「收缩」而卡片其实还占着整行——用户读到的是控件，不是卡片
  if (widthLocked(panel) && mode !== 'full') { renderAll(); return; }
  panel.wmode = mode;
  // 先落盘再重画：重画要重新实测每张卡片的最小宽度，会占住主线程好几秒。
  // 落盘排在前面，「改完宽度立刻关窗口」才丢不了这一次改动
  await saveLayout();
  renderAll();
}

// 旧布局里的 span（比例跨度）、mwLevel（宽度档位）、wide（是否尽量宽）、pinned（整行且不可删）
// 全部废弃：宽度改成三态 wmode，不可删除改成 skeleton。老数据照读不误，迁移后不再写回旧字段。
function normalizeLayout(list) {
  const out = list.map(p => {
    const { span, mwLevel, wide, pinned, ...rest } = p;
    const skeleton = pinned === true || rest.skeleton === true;
    const mode = skeleton ? 'full' : (WIDTH_MODES.includes(rest.wmode) ? rest.wmode : (wide === false ? 'compact' : 'wide'));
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

// 布局的权威副本在账本里（state.ui.layout）：读取在 refresh() 里，写盘走 persistUi。
// 旧版存在 localStorage 的那份只为迁移存在——读到就并进账本，并成功后删掉旧键。
function readLegacyLayout() {
  let l = null;
  try { l = JSON.parse(localStorage.getItem(LAYOUT_KEY)); } catch {}
  return Array.isArray(l) && l.length ? l : null;
}
// 从未手动调过布局的用户（仍是旧默认顺序）迁移为：总览第一、明细第二
function migrateOrder(list) {
  if (!Array.isArray(list)) return list;
  return list.length === 6 && list.every((p, i) => p.type === OLD_DEFAULT_ORDER[i] && p.title === OLD_DEFAULT_TITLES[i])
    ? [list[0], list[5], list[1], list[2], list[3], list[4]]
    : list;
}
// 账本里的布局归一化后生效：老字段迁移、骨架标记补齐，与快照那条路同一套规则
function applyStoredLayout(list) {
  layout = normalizeLayout(migrateOrder(Array.isArray(list) && list.length ? list : defaultLayout()));
}
function saveLayout() {
  if (SNAPSHOT) return Promise.resolve();
  // 先复制一份再写：写还在路上时用户又改了卡片，落盘的就不该是半改完的状态
  return persistUi({ layout: JSON.parse(JSON.stringify(layout)) });
}
function uid() { return Math.random().toString(36).slice(2, 10); }
function fmt(n) { return Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function dirLabel(d) { return d === 'expense' ? '支出' : d === 'income' ? '收入' : '不计收支'; }

/* ---------- 窗口层级 ----------
   叠放次序按操作顺序排，不按窗口类型写死：新弹出的、被点过的那一个都升到最顶。
   菜单与提示条要压在窗口栈之上，所以走固定高层级（见 styles.css 的 .row-menu / #toasts）。 */
let zTop = 100;
function raiseWindow(el) {
  if (parseInt(el.style.zIndex, 10) === zTop) return;
  el.style.zIndex = ++zTop;
}
function showWindow(sel) {
  const el = $(sel);
  el.classList.remove('hidden');
  raiseWindow(el);
}
/* ---------- 应用内确认框 ----------
   原生 confirm() 在桌面壳（WebView）里可能被直接吞掉：点了没反应、也没有报错，
   动作像是凭空失效了；而且它是系统样式，跟九套主题完全不搭。
   这里换成应用自己的确认框，语义不变：确定=继续，取消=当作 false 返回。 */
let confirmResolve = null;
function askConfirm(text, opts = {}) {
  // 上一个还没答的按取消处理：不能把后来的操作卡在「等一个回答」上
  if (confirmResolve) closeConfirm(false);
  return new Promise(resolve => {
    confirmResolve = resolve;
    $('#confirmText').textContent = text;
    const ok = $('#btnConfirmOk');
    ok.textContent = opts.okText || '确定';
    ok.classList.toggle('primary', !opts.danger);
    ok.classList.toggle('danger', !!opts.danger);
    showWindow('#confirmModal');
  });
}
function closeConfirm(ans) {
  $('#confirmModal').classList.add('hidden');
  const r = confirmResolve;
  confirmResolve = null;
  if (r) r(ans);
}
$('#btnConfirmOk').onclick = () => closeConfirm(true);
$('#btnConfirmCancel').onclick = () => closeConfirm(false);
$('#confirmModal').addEventListener('click', e => { if (e.target.id === 'confirmModal') closeConfirm(false); });
document.addEventListener('pointerdown', e => {
  const m = e.target.closest && e.target.closest('.modal');
  if (m) raiseWindow(m);
}, true);
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, type = 'info') {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2800);
}

// 写账本失败现在会一路抛到界面：没自己 catch 的调用统一兜底提示。
// 「点了按钮没反应」在记账软件里等于静默丢数据，必须出声。
window.addEventListener('unhandledrejection', e => {
  toast(`操作未完成：${(e.reason && e.reason.message) || e.reason || '未知错误'}`, 'error');
});

/* ---------- 内核接入 ----------
   前端只认内核的方法名，不再自己拼 URL：Express 因此退化成可选宿主。
   默认 http（与今天一致）；?kernel=local 时直连 core/store.js，UI 代码一行不改。
   Tauri 壳里根本没有 Express，探测到就自动切直连。 */
// 直连内核时的文件宿主：桌面壳用原生目录对话框 + 插件文件系统，纯浏览器用 File System Access 句柄
async function localHost() {
  if (typeof window.__TAURI_INTERNALS__ !== 'undefined') {
    const { tauriHost } = await import('./src/host-tauri.js');
    return tauriHost();
  }
  const { browserHost } = await import('./src/host-browser.js');
  return browserHost();
}

let kernelPromise = null;
async function getKernel() {
  if (!kernelPromise) {
    kernelPromise = (async () => {
      const { httpKernel, localKernel } = await import('./src/kernel.js');
      const inTauri = typeof window.__TAURI_INTERNALS__ !== 'undefined';
      if (inTauri || new URLSearchParams(location.search).get('kernel') === 'local') {
        const [{ createStore }, host] = await Promise.all([import('../core/store.js'), localHost()]);
        return localKernel({ store: await createStore({ persist: host.persist, persistUi: host.persistUi }), host });
      }
      return httpKernel({ base: location.origin });
    })();
    kernelPromise.catch(() => { kernelPromise = null; });
  }
  return kernelPromise;
}

// 原 /api 路由表 → 内核调用，返回形状与后端逐字一致（等价性由 tests/kernels.test.js 保证）
const ROUTES = [
  ['GET', /^\/api\/state$/, k => k.getState()],
  ['POST', /^\/api\/folders$/, (k, b) => k.addFolder(b.path)],
  ['DELETE', /^\/api\/folders$/, (k, b) => k.removeFolder(b.path)],
  ['POST', /^\/api\/scan$/, (k, b, opts) => k.scan(opts && opts.ocrCtx ? { ocr: opts.ocrCtx } : undefined)],
  ['POST', /^\/api\/transactions$/, (k, b) => k.createTransaction(b)],
  ['PUT', /^\/api\/transactions\/([^/]+)$/, (k, b, id) => k.updateTransaction(id, b)],
  ['DELETE', /^\/api\/transactions\/([^/]+)$/, (k, b, id) => k.deleteTransaction(id)],
  ['GET', /^\/api\/transactions\/([^/]+)\/parts$/, (k, b, id) => k.getParts(id)],
  ['POST', /^\/api\/transactions\/([^/]+)\/edit$/, (k, b, id) => k.editTransaction(id, b)],
  ['POST', /^\/api\/transactions\/([^/]+)\/split$/, (k, b, id) => k.split(id)],
  ['POST', /^\/api\/transactions\/([^/]+)\/unsplit$/, (k, b, id) => k.unsplit(id)],
  ['POST', /^\/api\/hidden\/clear$/, k => k.clearHidden()],
  ['POST', /^\/api\/unmerged\/clear$/, k => k.clearUnmerged()],
  ['POST', /^\/api\/rules$/, (k, b) => k.setRules(b)],
  ['GET', /^\/api\/ui$/, k => k.getUi()],
  ['POST', /^\/api\/ui$/, (k, b, opts) => k.setUi(b, opts)],
  ['POST', /^\/api\/batch\/edit$/, (k, b) => k.batchEdit(b)],
  ['POST', /^\/api\/batch\/hide$/, (k, b) => k.batchHide(b.ids)],
  ['POST', /^\/api\/batch\/review$/, (k, b) => k.batchReview(b)],
  ['POST', /^\/api\/ops\/([^/]+)\/undo$/, (k, b, id) => k.undo(id)],
  ['GET', /^\/api\/share$/, k => k.share()],
];

async function api(url, opts) {
  if (SNAPSHOT) throw new Error('快照文件为只读，请在原应用中操作');
  const kernel = await getKernel();
  const method = (opts && opts.method) || 'GET';
  const body = opts && opts.body ? JSON.parse(opts.body) : undefined;
  const route = url.split('?')[0];
  for (const [m, re, run] of ROUTES) {
    if (m !== method) continue;
    const hit = route.match(re);
    // opts 放在捕获组之后：没有捕获组的路由拿到的第三个参数就是它（/api/ui 用得上 keepalive）
    if (hit) return run(kernel, body, ...hit.slice(1).map(decodeURIComponent), opts);
  }
  throw new Error(`前端未接入的调用：${method} ${route}`);
}

/* ---------- 界面偏好落盘 ----------
   看板布局与主题的权威副本在账本里（state.ui）：桌面端装完只有一个 exe，
   配置跟着数据走，备份与迁移才是同一件事。
   代价是每改一处偏好都要重写整个账本（本机账本 5MB 级），
   所以落盘走队列：一次只跑一趟，期间的多次改动合并成一次写。 */
let uiPending = null;        // 待落盘的偏好
let uiLoop = Promise.resolve(); // 落盘队列：一次只跑一趟
let uiWriting = false;       // 正在落盘
let uiKeepalive = false;     // 页面正在关闭：这一趟要走 keepalive，免得发不出去
let uiBootstrapped = false;  // 账本里的偏好是否已经并进界面
let lastWrittenLayout = null; // 上一次写进账本的布局：用来分辨「别人改的」与「我自己改的」

// 把偏好写进账本。返回的 Promise 在这一轮偏好真正落到盘上之后才 resolve：
// 调用方（换宽度、拖完排序）先等它，才能保证「刚改完就关窗口」不丢最后一次改动。
function persistUi(patch) {
  if (SNAPSHOT) return Promise.resolve();
  uiPending = Object.assign({}, uiPending || {}, patch);
  uiLoop = uiLoop.then(runFlush);
  return uiLoop;
}

async function runFlush() {
  const patch = uiPending;
  if (!patch) return;
  uiPending = null;
  uiWriting = true;
  try {
    try {
      await api('/api/ui', { method: 'POST', body: JSON.stringify(patch), keepalive: uiKeepalive });
      if (patch.layout) lastWrittenLayout = JSON.stringify(patch.layout);
    } catch (e) {
      // 偏好没存住要说出来：界面上的看板和账本里的看板对不上，用户得知道差在哪
      toast('设置未能保存：' + e.message, 'error');
    }
    // 写这一趟的期间又攒下了改动，接着写掉
    if (uiPending) await runFlush();
  } finally {
    uiWriting = false;
  }
}

// 关窗口那一刻可能还有一笔没落盘。keepalive 请求浏览器会尽量发出去，
// 否则「刚拖完卡片就关窗口」会丢掉最后一次布局。
function flushUiUrgent() {
  uiKeepalive = true;
  if (!uiPending) return;
  uiLoop = uiLoop.then(runFlush);
}
window.addEventListener('pagehide', flushUiUrgent);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushUiUrgent();
});

// 启动时把账本里的偏好并进界面。
// 旧版把布局与主题存在 localStorage 里：账本还没有时并进来，写成功之后才删旧键，
// 写失败就留着——下次启动还能再迁一次，不至于把用户调好的看板弄丢
async function bootstrapUi(s) {
  const ui = Object.assign({ layout: null, theme: 'light', scale: null }, s.ui || {});
  const patch = {};
  const legacyLayout = readLegacyLayout();
  if (!ui.layout && legacyLayout) patch.layout = legacyLayout;
  const legacyTheme = readLegacyTheme();
  if (ui.theme === 'light' && legacyTheme && legacyTheme !== 'light') patch.theme = legacyTheme;
  if (Object.keys(patch).length) {
    try {
      await api('/api/ui', { method: 'POST', body: JSON.stringify(patch) });
      Object.assign(ui, patch);
      if (patch.layout) { try { localStorage.removeItem(LAYOUT_KEY); } catch {} }
    } catch (e) {
      toast('旧设置未能并入账本：' + e.message, 'error');
    }
  }
  applyStoredLayout(ui.layout);
  // 归一化后的布局与账本里那份不一致（老顺序、老字段）就把新的写回去，下次启动不必再迁
  if (ui.layout && JSON.stringify(layout) !== JSON.stringify(ui.layout)) {
    persistUi({ layout: JSON.parse(JSON.stringify(layout)) });
  }
  setTheme(ui.theme);
  // 账本没存过显示大小就留着首屏那一份（宿主默认档），null 不是「用户选了默认」而是「用户还没选」。
  // ?scale= 是预览/探针这一次的要求，账本不该半路把它顶掉
  if (ui.scale && !SCALE_MODES.includes(URL_SCALE)) setScale(ui.scale);
}

// 账本里的偏好被别处改过（另一个标签页）就跟着换；
// 本地有正在落盘的改动时不动——那会把用户刚做的改动抹掉
function applyRemoteUi(s) {
  const ui = s.ui || {};
  if (uiPending || uiWriting) return;
  if (Array.isArray(ui.layout) && ui.layout.length && JSON.stringify(ui.layout) !== lastWrittenLayout) {
    applyStoredLayout(ui.layout);
  }
  if (ui.theme && ui.theme !== document.body.dataset.theme) setTheme(ui.theme);
  if (ui.scale && ui.scale !== scaleNow && !SCALE_MODES.includes(URL_SCALE)) setScale(ui.scale);
}

// 导出与快照：内核只给文本，落盘动作由本端做。
// 桌面壳（Tauri）用原生保存对话框，用户看得见也选得了位置；其余端回落到浏览器的下载链接。
// 返回给用户看的落点描述，null 表示用户在对话框里取消了——不能报「已保存」。
async function saveFile(filename, text, mime) {
  const kernel = await getKernel();
  // 快照文件会带着来源端的 caps，但这一端的内核未必真有 saveFile（比如用浏览器双击打开的 Tauri 快照），
  // 所以能力和方法都在场才走原生，否则老实走下载链接
  if (kernel.saveFile && stateInfo.caps && stateInfo.caps.nativeSave) {
    const path = await kernel.saveFile(filename, text);
    return path ? `已保存到 ${path}` : null;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return '已下载';
}

async function refresh() {
  if (SNAPSHOT) {
    stateInfo = SNAPSHOT.stateInfo || stateInfo;
    txns = SNAPSHOT.transactions || [];
    renderFolders();
    renderImportControls();
    renderSummary();
    renderStorageHint();
    renderAll();
    return;
  }
  const s = await api('/api/state');
  stateInfo = s;
  txns = s.transactions || [];
  if (s.rules) rulesState = s.rules;
  if (s.fields) fieldsState = s.fields;
  // 布局与主题来自账本：第一次进来要把旧 localStorage 里的那份并进来，之后以账本为准
  if (!uiBootstrapped) {
    uiBootstrapped = true;
    await bootstrapUi(s).catch(e => toast('设置读取失败：' + e.message, 'error'));
  } else {
    applyRemoteUi(s);
  }
  renderFolders();
  renderImportControls();
  renderRulesCard();
  renderOpsCard();
  renderSummary();
  renderStorageHint();
  renderAll();
  syncDrillWithState();
}

function renderImportControls() {
  const caps = stateInfo.caps || {};
  const readonly = !!SNAPSHOT || !!stateInfo.loadError;
  $('#folderImportControls').disabled = readonly || !caps.folderImport;
  $('#folderInput').disabled = readonly || !caps.typedPath;
  $('#btnAddFolder').disabled = readonly || !caps.typedPath;
  $('#btnBrowse').disabled = readonly || !caps.folderPick;
  $('#btnImportFile').disabled = readonly || !caps.filePick;
  $('#importCapabilityHint').textContent = readonly ? '当前账本只读，不能导入。'
    : !caps.folderImport ? (caps.filePick ? '本端不支持文件夹导入，请选择单个账单文件或照片；也可导入 ZIP / RAR 压缩包。' : '本端不支持账单文件或文件夹导入。')
    : caps.filePick ? '选择账单文件或照片直接导入，或添加文件夹后重新扫描（照片走单个导入，文件夹扫描不收）。' : '请输入服务器上的文件夹路径后重新扫描；本端没有文件选择器。';
}

/* 筛选栏里两档「队列」的可见性：侧栏计数 + 下拉里的档位名。
   视觉通道识别的行只有机器把握、没有人的确认，得一直有个地方提醒「还有几笔没看」；
   去重轴同理——档位名上带条数，用户不必先选下去才知道这一档有没有内容 */
function renderFilterTiers() {
  const n = pendingCount();
  $('#reviewBar').classList.toggle('hidden', !n);
  $('#reviewPendingCount').textContent = n;
  const tier = (id, label, count) => {
    const opt = $(`#${id} option[value="${label}"]`);
    opt.textContent = count ? `${opt.dataset.name}（${count}）` : opt.dataset.name;
  };
  tier('fReview', 'pending', n);
  tier('fDedup', 'merged', mergedCount());
  tier('fDedup', 'detached', detachedCount());
  $('#btnOnlyPending').disabled = filters.review === 'pending';
}

function renderSummary() {
  const el = $('#scanSummary');
  renderFilterTiers();
  // 账本读坏时看到的是空数据，必须把原因顶在最前面，否则用户以为「我的账没了」
  if (stateInfo.loadError) {
    el.innerHTML = `<span style="color:var(--expense);font-weight:600">${esc(stateInfo.loadError)}</span>`;
    return;
  }
  if (!stateInfo.scannedAt) { el.textContent = '尚未导入账单'; return; }
  const t = new Date(stateInfo.scannedAt).toLocaleString('zh-CN');
  el.innerHTML = `${stateInfo.files} 个账单文件 → 原始 ${stateInfo.rawCount} 行 → 去重后 <b>${txns.length}</b> 笔<br><span style="opacity:.6">${t}</span>${SNAPSHOT ? `<br><span style="opacity:.6">快照时间 ${new Date(SNAPSHOT.at).toLocaleString('zh-CN')}</span>` : ''}`;
  const hb = $('#hiddenBar');
  hb.classList.toggle('hidden', !stateInfo.hiddenCount);
  $('#hiddenCount').textContent = stateInfo.hiddenCount;
  renderImportStatus();
}

/* 侧栏底部写清楚账本在哪一端：
   写死一句 data/state.json 在桌面端是假的（那儿是 %APPDATA% 下的 state.json），
   路径由宿主自己报（caps.stateFile），浏览器端没有路径就说浏览器存储。
   顺带把当前窗口梯度与显示大小写出来：卡片内部长什么样、实测最小宽度多少全由梯度定，
   字与控件多大由显示大小定——用户看得见这两档，才知道自己看到的是哪一套 */
function renderStorageHint() {
  const el = $('#storageHint');
  if (!el) return;
  const tier = `窗口梯度：${tierProfile().label}｜显示大小：${SCALE_LABEL[scaleNow] || '?'}`;
  if (SNAPSHOT) { el.innerHTML = `<div>${esc(tier)}</div><div>数据已冻结在这份快照文件里</div>`; el.title = ''; return; }
  const p = stateInfo.caps && stateInfo.caps.stateFile;
  const where = p ? `账本：${p}` : '账本保存在本机浏览器存储里';
  el.innerHTML = `<div>${esc(tier)}</div><div>${esc(where)}</div>`;
  el.title = p || '';
}

/* 文件级提醒：不是 full 的文件一直挂在名单里，但两种说法不能混——判据在内核 reportViews 里算一次
   （unparsed / pendingReview / reviewed），这里的每个表面只读它，不再各自数一遍。
   「待复核」= 行都读出来了、只差人看，金额已经在统计里；「未解析」= 有页压根没读出行，金额真的少了。 */
const STATUS_LABEL = {
  partial: '未完全解析',
  'needs-ocr': '未解析（需 OCR，本端未开启视觉通道）',
  empty: '未解析（无文本层）',
  unrecognized: '未解析（未识别到表格）',
};
const warnReports = reports => (reports || stateInfo.fileReports || []).filter(r => r.status !== 'full' && !r.reviewed);
function reviewedReports() {
  return (stateInfo.fileReports || []).filter(r => r.reviewed);
}
// 待复核与未解析各有多少：回执、顶栏角标、账户设置标题都读这一份数
function fileWarnCounts(reports) {
  const warn = warnReports(reports);
  const unparsed = warn.filter(r => r.unparsed).length;
  return { total: warn.length, unparsed, review: warn.length - unparsed };
}
const warnPhrase = (c, where) => !c.total ? '' : `，${[
  c.review ? `${c.review} 个文件待复核` : '',
  c.unparsed ? `${c.unparsed} 个文件未完全解析` : ''].filter(Boolean).join('、')}（${where}）`;
const reportLabel = r => r.reviewed ? 'OCR 视觉通道 · 已全部人工核对'
  : r.unparsed ? `${STATUS_LABEL[r.status] || r.status}${r.pendingReview ? ` · ${r.pendingReview} 笔待复核` : ''}`
  : `待复核（${r.pendingReview} 笔）`;
// 这份账单「是怎么被读出来的」：PDF 论页与文本层，照片只有一张原图，套页的说法会写成「1 页，其中文本层 0 页」
const reportMeta = r => r.kind === 'image'
  ? `照片 1 张，${r.ocrPages && r.ocrPages.length ? '已由本机 OCR 读出' : '本端未做 OCR'}`
  : `${r.pages ?? '?'} 页，其中文本层 ${r.textPages ?? 0} 页${r.ocrPages && r.ocrPages.length ? `，OCR 识别 ${r.ocrPages.length} 页` : ''}`;
function renderImportStatus() {
  const warn = warnReports();
  const unparsed = warn.filter(r => r.unparsed);
  const pending = warn.filter(r => !r.unparsed);
  const done = reviewedReports();
  const list = [...unparsed, ...pending, ...done];
  const box = $('#importStatus');
  const badge = $('#parseWarn');
  badge.classList.toggle('hidden', !warn.length);
  box.classList.toggle('hidden', !list.length);
  if (!list.length) { badge.textContent = ''; box.innerHTML = ''; return; }
  if (warn.length) {
    badge.textContent = `⚠ ${[
      pending.length ? `${pending.length} 个文件待复核` : '',
      unparsed.length ? `${unparsed.length} 个文件未完全解析` : ''].filter(Boolean).join(' · ')}`;
    badge.title = warn.map(r => `${r.file}：${reportLabel(r)}`).join('\n');
  }
  box.innerHTML = `<div class="import-status-head">${!warn.length
    ? `${done.length} 个文件经 OCR 识别，金额已全部人工核对`
    : `⚠ ${[unparsed.length ? `${unparsed.length} 个文件未完全解析，看板金额可能偏小` : '',
        pending.length ? `${pending.length} 个文件的金额等你逐笔核对` : ''].filter(Boolean).join('；')}`}</div>` + list.map(r => `
    <div class="import-item">
      <div class="import-item-title"><span class="fname" title="${esc(r.folder || '')}">${esc(r.file)}</span><em>${esc(reportLabel(r))}</em></div>
      <div class="import-item-meta">${esc(reportMeta(r))}</div>
      ${(r.notes || []).map(n => `<div class="import-item-note">· ${esc(n)}</div>`).join('')}
    </div>`).join('') +
    `<div class="import-status-foot">${
      warn.some(r => r.pendingReview > 0) ? '标了待复核的金额已经计入看板和导出，但可能读错，请在明细中逐笔核对。' : ''}${
      unparsed.some(r => r.status === 'needs-ocr') ? '还没做 OCR 的扫描页与照片，到开启了视觉通道的端重新导入一次即可。' : ''}${
      unparsed.length ? '没解析出来的行不会出现在统计里，也不会用估算补齐。' : ''}${
      done.length ? '已核对的文件里，OCR 行同时解除了去重的弱通道限制。' : ''}</div>`;
}

function renderFolders() {
  const ul = $('#folderList');
  ul.innerHTML = '';
  if (!stateInfo.folders.length) {
    ul.innerHTML = '<li class="muted">尚未添加文件夹</li>';
    return;
  }
  for (const f of stateInfo.folders) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.title = f; span.textContent = f;
    const btn = document.createElement('button');
    btn.className = 'btn danger'; btn.textContent = '移除';
    btn.onclick = async () => {
      await api('/api/folders', { method: 'DELETE', body: JSON.stringify({ path: f }) });
      toast('已移除文件夹');
      await refresh();
    };
    li.append(span, btn);
    ul.appendChild(li);
  }
}

/* ---------- 去重规则 ---------- */
function fieldOptions() {
  const list = (fieldsState.standard || []).slice();
  for (const k of fieldsState.extra || []) list.push([k, `${k}（原始列/标签）`]);
  return list;
}
function renderRulesCard() {
  $('#ruleBuiltin').checked = rulesState.useBuiltin !== false;
  if (!ruleDraft) ruleDraft = (rulesState.custom || []).map(r => ({ id: r.id, fields: r.fields.slice() }));
  const box = $('#ruleList');
  box.innerHTML = '';
  ruleDraft.forEach((r, ri) => {
    const row = document.createElement('div');
    row.className = 'rule-row';
    const opts = fieldOptions().map(([v, label]) =>
      `<option value="${esc(v)}" ${r.fields.includes(v) ? 'selected' : ''}>${esc(label)}</option>`).join('');
    row.innerHTML = `
      <div class="rule-row-head"><span>规则 ${ri + 1}：以下字段全部相同 → 同一笔</span><button class="btn danger sm rule-del">删除</button></div>
      <select multiple size="6" class="rule-fields">${opts}</select>
      <span class="muted">按住 Ctrl 多选（如账户+日期+金额，或单个账单ID列）</span>`;
    row.querySelector('.rule-fields').onchange = e => {
      r.fields = [...e.target.selectedOptions].map(o => o.value);
    };
    row.querySelector('.rule-del').onclick = () => { ruleDraft.splice(ri, 1); renderRulesCard(); };
    box.appendChild(row);
  });
  $('#unmergedCount').textContent = stateInfo.unmergedCount || 0;
  $('#btnRestoreAll').classList.toggle('hidden', !(stateInfo.unmergedCount > 0));
}
$('#btnAddRule').onclick = () => {
  if (!ruleDraft) ruleDraft = (rulesState.custom || []).map(r => ({ id: r.id, fields: r.fields.slice() }));
  ruleDraft.push({ fields: [] });
  renderRulesCard();
};
$('#btnSaveRules').onclick = async () => {
  try {
    const custom = (ruleDraft || []).map(r => ({ id: r.id || `r-${uid()}`, fields: r.fields })).filter(r => r.fields.length);
    const r = await api('/api/rules', {
      method: 'POST',
      body: JSON.stringify({ useBuiltin: $('#ruleBuiltin').checked, custom }),
    });
    rulesState = r.rules; ruleDraft = null;
    await refresh();
    toast(`规则已应用：去重后 ${r.mergedCount} 笔`, 'success');
  } catch (e) { toast(e.message, 'error'); }
};
$('#btnRestoreAll').onclick = async () => {
  try {
    await api('/api/unmerged/clear', { method: 'POST', body: '{}' });
    toast('已全部恢复去重', 'success');
    await refresh();
  } catch (e) { toast(e.message, 'error'); }
};

/* ---------- 筛选与聚合 ---------- */
// 时间轴视图：横轴是时间——按月/按日维度，或日历/堆叠这类天生按时间铺开的图。
// 只有这类视图才「按时间选日期范围」才有意义
function isTimeAxis(panel) {
  if (!panel) return false;
  if (panel.type === 'calendar' || panel.type === 'stacked') return true;
  return panel.dimension === 'month' || panel.dimension === 'day';
}
function isPending(t) { return t.reviewState === 'pending'; }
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
    if (filters.review === 'confirmed' && t.reviewState !== 'confirmed') return false;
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
    case 'day': return t.day;
    case 'month': return t.day.slice(0, 7);
    case 'category': return t.category || '未分类';
    case 'counterparty': return t.counterparty || '未知';
    case 'account': return t.account || '未知账户';
    case 'source': return (t.sources && t.sources[0] || '未知').split('#')[0].split(/[\\/]/).pop();
    default: return '全部';
  }
}

function aggregate(data, dimension) {
  const map = new Map();
  for (const t of data) {
    const key = bucketKey(t, dimension);
    let v = map.get(key);
    if (!v) { v = { income: 0, expense: 0, count: 0 }; map.set(key, v); }
    if (t.direction === 'income') v.income += t.amount;
    else if (t.direction === 'expense') v.expense += t.amount;
    v.count++;
  }
  const r2 = x => Math.round(x * 100) / 100;
  const arr = [...map.entries()].map(([key, v]) => ({ key, income: r2(v.income), expense: r2(v.expense), net: r2(v.income - v.expense), count: v.count }));
  if (dimension === 'day' || dimension === 'month') arr.sort((a, b) => a.key < b.key ? -1 : 1);
  return arr;
}

function metricValue(e, metric) {
  return metric === 'expense' ? e.expense : metric === 'income' ? e.income : metric === 'net' ? e.net : e.count;
}

/* ---------- 下钻范围 ---------- */
// 命中某个数据项时，只有真正构成该柱/扇形的记录才算「这一项」
function metricDir(metric, seriesName) {
  if (seriesName === '支出') return 'expense';
  if (seriesName === '收入') return 'income';
  return metric === 'expense' || metric === 'income' ? metric : null;
}
function makeScope(title, sub, rows) { return { title, sub, rows }; }
function panelScope(panel, data) {
  const rng = (panel.from || panel.to) ? `日期 ${panel.from || '不限'} ~ ${panel.to || '不限'} · ` : '';
  return makeScope(panel.title || autoTitle(panel),
    `${rng}${panel.keyword ? `关键词「${panel.keyword}」 · ` : ''}本视图 ${data.length} 笔`, data);
}
function bucketScope(panel, dimension, keys, dir, data) {
  const set = new Set(Array.isArray(keys) ? keys : [keys]);
  const rows = data.filter(t => set.has(bucketKey(t, dimension)) && (!dir || t.direction === dir));
  const label = [...set].join('、');
  return makeScope(panel.title || autoTitle(panel),
    `${DIM_LABELS[dimension] || ''} = ${label}${dir ? ` · ${dirLabel(dir)}` : ''} · ${rows.length} 笔`, rows);
}
function drillItem(scope) {
  return { label: `≡ 打开明细（${scope.rows.length} 笔）`, disabled: !scope.rows.length, act: () => openDrill(scope) };
}
function metricText(e, metric) {
  return metric === 'count' ? `${e.count} 笔` : `¥${fmt(metricValue(e, metric))}`;
}

/* ---------- 卡片渲染 ---------- */
// 最小高按视图类型写死（内容再少也保持这个高度）；最小宽不写死：标签有多长、条目有多少、
// 图例多宽都随数据变，写死的宽度表适应不了真实情况，改成离屏实测（见 measureMinWidth）。
const PANEL_MH = {
  stats: 200, table: 440, line: 320, bar: 320, pie: 280, rank: 300,
  treemap: 320, scatter: 320, stacked: 320, calendar: 320,
};
const MW_PROBE = { min: 260, max: 1200, step: 20 };
// 卡片高度是画布高度的唯一来源，所以它必须跟着显示大小档走：字大了卡片不高，图就被挤出去
function panelMh(panel) { return Math.round((PANEL_MH[panel.type] || 320) * uiScale()); }
// 卡片头高度写在 CSS 的 --panel-head-h 里：这里读同一个数，别两处各写一份。
// 读的也是一个真实元素的实测高度——那条声明现在是个 calc()，parseFloat 拿不到数
let headRule = null;
function headHeight() {
  if (!headRule) {
    headRule = document.createElement('div');
    headRule.style.cssText = 'position:fixed;top:-9999px;left:0;width:0;visibility:hidden;pointer-events:none;height:var(--panel-head-h)';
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
const mwCache = new Map();
let probeHost = null;
let probeMode = false;   // 探针模式：关掉动画，避免量到动画中间态

function mwSignature(panel, data) {
  if (panel.type === 'stats' || panel.type === 'table') {
    return `n${data.length}:a${data.reduce((s, t) => s + t.amount, 0).toFixed(2)}`;
  }
  const dim = panel.dimension || 'month';
  return aggregate(data, dim).map(e => `${e.key}:${e.income}/${e.expense}/${e.count}`).join(',');
}

function getProbeHost() {
  if (!probeHost) {
    probeHost = document.createElement('div');
    probeHost.id = 'mw-probe';
    probeHost.style.cssText = 'position:absolute;left:-99999px;top:0;width:0;height:0;visibility:hidden;pointer-events:none;';
    document.body.appendChild(probeHost);
  }
  return probeHost;
}

// zrender 文本节点 → 全局四角（含旋转）与外接矩形（transform 已含父级变换）
function elGlobalBox(el) {
  const r = el.getBoundingRect();
  const m = el.transform || [1, 0, 0, 1, 0, 0];
  const q = [[r.x, r.y], [r.x + r.width, r.y], [r.x + r.width, r.y + r.height], [r.x, r.y + r.height]]
    .map(([x, y]) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] }));
  const xs = q.map(p => p.x), ys = q.map(p => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { q, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

const vSub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const vDot = (a, b) => a.x * b.x + a.y * b.y;
const vLen = a => Math.hypot(a.x, a.y) || 1;

// 矩形四角各自向内收 t 像素（沿自己的两条边），用来兑现「咬住 2px 以上才算压字」
function insetRect(q, t) {
  const c = { x: (q[0].x + q[2].x) / 2, y: (q[0].y + q[2].y) / 2 };
  const u = vSub(q[1], q[0]), v = vSub(q[3], q[0]);
  const ul = vLen(u), vl = vLen(v);
  const eu = { x: u.x / ul, y: u.y / ul }, ev = { x: v.x / vl, y: v.y / vl };
  return q.map(p => {
    const d = vSub(p, c);
    const a = vDot(d, eu), b = vDot(d, ev);
    const na = Math.sign(a) * Math.max(0, Math.abs(a) - t);
    const nb = Math.sign(b) * Math.max(0, Math.abs(b) - t);
    return { x: c.x + na * eu.x + nb * ev.x, y: c.y + na * eu.y + nb * ev.y };
  });
}

// 分离轴定理：文字被转了 30° 之后外接矩形必定互叠，只有按真实四边形判才不误伤
function quadsOverlap(qa, qb) {
  const a = insetRect(qa, 0.5), b = insetRect(qb, 0.5);
  const axes = [[vSub(a[1], a[0]), vSub(a[3], a[0])], [vSub(b[1], b[0]), vSub(b[3], b[0])]]
    .flatMap(([u, v]) => [{ x: -v.y, y: v.x }, { x: -u.y, y: u.x }]);   // 四条法线
  for (const ax of axes) {
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const p of a) { const s = vDot(p, ax); if (s < a0) a0 = s; if (s > a1) a1 = s; }
    for (const p of b) { const s = vDot(p, ax); if (s < b0) b0 = s; if (s > b1) b1 = s; }
    if (a1 <= b0 || b1 <= a0) return false;   // 有一条轴上分开，就不相交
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
  const W = zr.getWidth(), H = zr.getHeight();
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
      const a = items[i], b = items[j];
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
    const chrome = (probe.offsetWidth - wrap.offsetWidth) + (wrap.offsetWidth - wrap.clientWidth);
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
  if (ec) { ec.resize(); ec.getZr().flush(); return; }
  const cv = host.querySelector('canvas');
  const cj = cv && Chart.getChart(cv);
  if (cj) cj.resize();
}

function searchMinWidth(probe) {
  const step = MW_PROBE.step;
  const fits = w => { setProbeWidth(probe, w); return !probeBadness(probe); };
  if (fits(MW_PROBE.min)) return MW_PROBE.min;
  if (!fits(MW_PROBE.max)) return MW_PROBE.max;
  let lo = MW_PROBE.min, hi = MW_PROBE.max;
  // 每轮都要有进展，否则 mid 会一直等于 hi 原地打转
  while (hi - lo > step) {
    const mid = Math.floor((lo + hi) / 2 / step) * step;
    if (mid <= lo) { lo = Math.min(lo + step, hi); continue; }
    if (fits(mid)) hi = mid; else lo = mid + step;
  }
  // 二分可能跳过刚好合格的宽度，向下再确认两步
  for (let w = hi - step; w >= MW_PROBE.min && w > hi - step * 3; w -= step) {
    if (fits(w)) { hi = w; break; }
  }
  return hi;
}

function measureMinWidth(panel, data) {
  // 梯度与显示大小都进键：换档等于换一套卡片内部布局，字大一号实测宽度也不是同一个数。
  // 分键而不是清缓存，是为了在 五档梯度 × 三档字号 之间来回切时不必重量
  const key = [tierNow, scaleNow, panel.type, panel.dimension || '', panel.metric || '', panel.topN || '', panel.keyword || '', panel.from || '', panel.to || '', mwSignature(panel, data)].join('|');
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
    for (let i = charts.length - 1; i >= keep; i--) { try { charts[i].dispose(); } catch (e) {} }
    charts.length = keep;
    panelCtx.delete('__mwprobe__');
    probe.style.width = w + 'px';
    probe.style.setProperty('--mw', w + 'px');
    probeMode = true;
    try { renderers[panel.type || 'stats'](probe.querySelector('.panel-body'), data, probePanel); } catch (e) {}
    probeMode = false;
    return probeBadness(probe);
  };

  let width = MW_PROBE.min;
  try {
    probeMode = true;
    renderers[panel.type || 'stats'](probe.querySelector('.panel-body'), data, probePanel);
    width = searchMinWidth(probe);
    const extra = MW_EXTRA[panel.type] && MW_EXTRA[panel.type](probe);
    if (extra) width = Math.max(width, extra);
    // 饼图这类标签避让会沿用上一次的标签位置，resize 序列里避让成功不代表一次画成也成功：
    // 定下宽度后再按一次画成复核，不合格就按步长放宽直到干净（或到上限）
    for (let guard = 0; guard < 40; guard++) {
      if (!freshBadness(width)) break;
      if (width >= MW_PROBE.max) break;
      width = Math.min(width + MW_PROBE.step, MW_PROBE.max);
    }
  } catch (e) {
    width = MW_PROBE.min;
  }
  probeMode = false;

  for (let i = charts.length - 1; i >= keep; i--) { try { charts[i].dispose(); } catch (e) {} }
  charts.length = keep;
  panelCtx.delete('__mwprobe__');
  probe.remove();
  mwCache.set(key, width);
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
if (toTopBtn) {
  document.addEventListener('scroll', () => {
    toTopBtn.classList.toggle('hidden', boardScroller().scrollTop < 320);
  }, { capture: true, passive: true });
  toTopBtn.onclick = () => boardScroller().scrollTo({ top: 0, behavior: 'smooth' });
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
    if (n.scrollHeight <= n.clientHeight + 1 && n.scrollWidth <= n.clientWidth + 1) continue;
    const cs = getComputedStyle(n);
    if (!/(auto|scroll)/.test(cs.overflowY) && !/(auto|scroll)/.test(cs.overflowX)) continue;
    out.push([scrollerPath(n, root), n.scrollTop, n.scrollLeft]);
  }
  return out;
}

function restoreScrollers(root, keep) {
  if (!keep) return;
  for (const [path, top, left] of keep) {
    const n = root.querySelector(path);
    if (!n) continue;
    if (n.scrollTop !== top) n.scrollTop = top;
    if (n.scrollLeft !== left) n.scrollLeft = left;
  }
}

function renderAll() {
  applyTier();   // 梯度先定下来，后面的实测与渲染才在同一个上下文里
  applyChartTheme();
  charts.forEach(c => c.dispose());
  charts = [];
  const grid = $('#grid');
  // 清空会让看板矮一截，浏览器顺手把滚动位置夹回顶部；先记下，重建完再放回去
  const scroller = boardScroller();
  const keepTop = scroller.scrollTop;
  const backToTop = () => { if (scroller.scrollTop !== keepTop) scroller.scrollTop = keepTop; };
  // 按卡片 id 记内部滚动区：卡片顺序可以被拖动打乱，id 才是同一张卡
  const keepInner = new Map();
  for (const d of grid.children) keepInner.set(d.dataset.id, captureScrollers(d));
  const restoreInner = () => { for (const d of grid.children) restoreScrollers(d, keepInner.get(d.dataset.id)); };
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
    for (const c of charts) { try { c.resize && c.resize(); } catch (e) {} }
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
    if (!dragFromHead) { e.preventDefault(); return; }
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
    if (!div.contains(e.relatedTarget)) div.classList.remove('drop-before', 'drop-after');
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
  document.querySelectorAll('.drop-before, .drop-after').forEach(el => el.classList.remove('drop-before', 'drop-after'));
}

// 把 srcId 卡片插到 targetId 卡片的前面（after=true 则插到后面）
async function movePanelBefore(srcId, targetId, after) {
  const from = layout.findIndex(p => p.id === srcId);
  if (from < 0) return;
  const [moved] = layout.splice(from, 1);
  let to = layout.findIndex(p => p.id === targetId);
  if (to < 0) { layout.splice(from, 0, moved); return; }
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
    if (elementMenuHit) { elementMenuHit = false; return; }
    openMenu({ clientX: e.clientX, clientY: e.clientY }, menuFor(e));
  });
  attachLongPress(body);
}

async function removePanel(id) {
  const panel = layout.find(p => p.id === id);
  if (isSkeleton(panel)) { toast('总览与交易明细不可删除', 'error'); return; }
  panelCtx.delete(id);
  layout = layout.filter(p => p.id !== id);
  await saveLayout();
  renderAll();
}

// 卡片操作项（图表元素级菜单也要带上，右键到柱子上还能顺手改这张卡片）
function panelOpsItems(panel) {
  if (SNAPSHOT) return [];
  const items = [{ label: '✎ 编辑卡片', act: () => openModal(panel) }];
  if (!isSkeleton(panel)) items.push({ label: '✕ 删除卡片', danger: true, act: () => removePanel(panel.id) });
  return items;
}

// 卡片级菜单：明细下钻 + 按维度挑选数据项 + 卡片编辑/删除
function panelMenuItems(panel) {
  const ctx = panelCtx.get(panel.id);
  if (!ctx) return [];
  const { data } = ctx;
  const items = [drillItem(panelScope(panel, data))];
  const buckets = topBuckets(panel, data);
  if (buckets.length > 1) {
    items.push({
      label: `⊞ 选数据项 · ${DIM_LABELS[panel.dimension] || '全部'}`,
      act: () => openMenu(lastPointer, buckets.map(b => ({
        label: `${b.key}（${b.text}）`,
        act: () => openDrill(bucketScope(panel, panel.dimension, b.key, b.dir, data)),
      }))),
    });
  }
  items.push(...panelOpsItems(panel));
  return items;
}

// 长按无法精确命中画布内的柱条，用榜单代替：取该视图指标最大的若干桶
function topBuckets(panel, data) {
  if (panel.type === 'stats' || panel.type === 'table') return [];
  const dim = panel.dimension || 'month';
  const metric = panel.metric === 'all' ? 'expense' : (panel.metric || 'expense');
  const dir = metric === 'expense' || metric === 'income' ? metric : null;
  return aggregate(data, dim)
    .filter(e => metricValue(e, metric) !== 0)
    .sort((a, b) => Math.abs(metricValue(b, metric)) - Math.abs(metricValue(a, metric)))
    .slice(0, 12)
    .map(e => ({ key: e.key, text: metricText(e, metric), dir }));
}

const TYPE_LABELS = { stats: '总览', table: '交易明细', treemap: '矩形树图', scatter: '散点分布', stacked: '堆叠柱', calendar: '日历热力' };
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

/* ---------- 主题 ---------- */
const THEME_SERIES = {
  light: ['#4263eb', '#0ca678', '#f59f00', '#e03131', '#7048e8', '#1098ad', '#d6336c', '#5c940d', '#e8590c', '#868e96'],
  dark: ['#748ffc', '#38d9a9', '#fcc419', '#ff8787', '#b197fc', '#3bc9db', '#f783ac', '#a9e34b', '#ffa94d', '#868e96'],
  neon: ['#00e5ff', '#ff2d78', '#39ff88', '#ffd600', '#b366ff', '#ff8c00', '#00ffc8', '#ff5edb', '#7dff3b', '#4d7dff'],
  stock: ['#ff4d4f', '#2ecc71', '#e2b13c', '#5b8def', '#ff8f5a', '#36cfc9', '#9254de', '#73d13d', '#ff7a45', '#8c8c8c'],
  fresh: ['#4d9e77', '#6fa8dc', '#de8f79', '#e3b23c', '#9a7fd1', '#57b8a8', '#d987a6', '#a4b83f', '#e0a458', '#8fa39a'],
  menu: ['#9c6f2b', '#5c7248', '#a34d3f', '#c9a227', '#6b4e7d', '#3e6b6b', '#b0803a', '#7a8450', '#8c5b3f', '#a89b7c'],
  flat: ['#3d5afe', '#00bfa5', '#ff6d00', '#d50000', '#aa00ff', '#2962ff', '#ff1744', '#00c853', '#ff9100', '#9e9e9e'],
  blackgold: ['#c9a86a', '#8fae7c', '#c96a5a', '#d8c9a3', '#9a8fb8', '#6fa3a0', '#b8985a', '#a67c52', '#7d8f6f', '#8a8172'],
  whitegold: ['#a08338', '#6f8f5f', '#b06253', '#c9b27c', '#7d6b9e', '#4f8f8b', '#b98a3e', '#8c7a52', '#87a06f', '#a39a80'],
};
const THEME_HEAT = {
  light: ['#eef1f6', '#2f5fd0'], dark: ['#23272e', '#5b8def'], neon: ['#151528', '#00e5ff'],
  stock: ['#16302a', '#ff4d4f'], fresh: ['#eaf4ec', '#3fa475'], menu: ['#f1e9d8', '#9c6f2b'],
  flat: ['#f0f0f0', '#3d5afe'], blackgold: ['#1e1b16', '#c9a86a'], whitegold: ['#f2eee5', '#a08338'],
};
function cssVar(n) { return getComputedStyle(document.body).getPropertyValue(n).trim(); }
let CT = null, CHART_COLORS = null, TIP = null;
function applyChartTheme() {
  const t = document.body.dataset.theme || 'light';
  CT = {
    series: THEME_SERIES[t] || THEME_SERIES.light,
    text: cssVar('--text'), dim: cssVar('--text-dim'), axis: cssVar('--border-strong'),
    grid: cssVar('--border'), surface: cssVar('--surface'),
    expense: cssVar('--expense'), income: cssVar('--income'),
    heat: THEME_HEAT[t] || THEME_HEAT.light,
    empty: cssVar('--neutral-soft'), other: cssVar('--border-strong'),
  };
  CHART_COLORS = CT.series;
  TIP = { backgroundColor: CT.surface, borderColor: CT.axis, textStyle: { color: CT.text, fontSize: uiPx(13) } };
}

const THEME_KEY = 'pf-theme';
// 主题的权威副本在账本里（state.ui.theme）；localStorage 只留一份首屏缓存，
// 页面一开先按缓存上色，refresh() 拿到账本后再纠正
let savedTheme = 'light';
try { savedTheme = localStorage.getItem(THEME_KEY) || 'light'; } catch {}
$('#themeSelect').value = SNAPSHOT ? (SNAPSHOT.theme || 'light') : savedTheme;
document.body.dataset.theme = $('#themeSelect').value;
function readLegacyTheme() {
  try { return localStorage.getItem(THEME_KEY) || null; } catch { return null; }
}
function setTheme(t) {
  // 下拉里没有的主题名按 light 走：HTMLOptionsCollection 的具名查找认的是 id/name，不是 value
  const v = [...$('#themeSelect').options].some(o => o.value === t) ? t : 'light';
  $('#themeSelect').value = v;
  document.body.dataset.theme = v;
  if (!SNAPSHOT) { try { localStorage.setItem(THEME_KEY, v); } catch {} }
}
$('#themeSelect').addEventListener('change', async e => {
  setTheme(e.target.value);
  // 先落盘再重画：重画要重算每张卡片的实测宽度，会占住主线程好几秒
  await persistUi({ theme: e.target.value });
  renderAll();
});

// 显示大小与主题同一套两条腿：先按缓存上色，refresh() 拿到账本后再以 state.ui.scale 为准。
// 缓存里没有（从没明确选过）就按宿主挑：窄屏给「中」，其余给「小」
let savedScale = '';
try { savedScale = localStorage.getItem(SCALE_KEY) || ''; } catch {}
setScale(SNAPSHOT ? (SNAPSHOT.scale || '') : savedScale);
$('#scaleSelect').addEventListener('change', async e => {
  setScale(e.target.value);
  if (!SNAPSHOT && !SCALE_MODES.includes(URL_SCALE)) {
    try { localStorage.setItem(SCALE_KEY, e.target.value); } catch {}
  }
  await persistUi({ scale: e.target.value });
  renderAll();
});

if (SNAPSHOT) {
  document.body.classList.add('snapshot');
  document.querySelector('.ab-title').insertAdjacentHTML('beforeend', ' <span class="snapshot-badge">快照 · 只读</span>');
}

function makeChart(el, option) {
  const host = document.createElement('div');
  host.className = 'chart-host';
  // 屏蔽浏览器菜单，但让事件继续冒泡到卡片（空白处右键 = 卡片菜单，元素右键 = 下钻菜单）
  host.addEventListener('contextmenu', e => e.preventDefault());
  el.innerHTML = '';
  el.appendChild(host);
  const chart = echarts.init(host, null, { renderer: 'canvas' });
  chart.setOption({
    color: CHART_COLORS,
    backgroundColor: 'transparent',
    textStyle: { color: CT.dim, fontSize: uiPx(12) },
    tooltip: { trigger: 'item', ...TIP },
    animationDuration: probeMode ? 0 : 400,
    animation: probeMode ? false : undefined,
    ...option,
  });
  charts.push(chart);
  return chart;
}

// ECharts 元素级右键：命中的数据项映射回桶键，下钻窗口只选中标柱对应的那批记录
// axis：类目轴图表补一套按坐标反查（折线整条 path 不算数据项、柱间空隙也要能落到那一格）
function bindAggDrill(chart, panel, data, dimension, axis) {
  chart.on('contextmenu', params => {
    if (!params || (params.dataIndex == null && !params.name)) return;
    const keys = (params.data && params.data.keys) || [params.name];
    const scope = bucketScope(panel, dimension, keys, metricDir(panel.metric, params.seriesName), data);
    // 图例、轴标签这类元素命中的名字并不对应任何桶，交回卡片级菜单，避免弹出 0 笔的空选项
    if (!scope.rows.length) return;
    openElementMenu(null, [drillItem(scope), ...panelOpsItems(panel)]);
  });
  if (!axis) return;
  const host = chart.getDom().firstElementChild;
  const ctx = panelCtx.get(panel.id);
  if (!ctx) return;
  ctx.axisDrill = pt => {
    if (!host || typeof pt.clientX !== 'number') return null;
    const rect = host.getBoundingClientRect();
    const zx = pt.clientX - rect.left, zy = pt.clientY - rect.top;
    if (!chart.containPixel('grid', [zx, zy])) return null;
    const idx = Math.round(axis.orient === 'y'
      ? chart.convertFromPixel({ yAxisIndex: 0 }, zy)
      : chart.convertFromPixel({ xAxisIndex: 0 }, zx));
    if (!(idx >= 0) || idx >= axis.keys.length) return null;
    const scope = bucketScope(panel, dimension, axis.keys[idx], metricDir(panel.metric), data);
    if (!scope.rows.length) return null;
    return [drillItem(scope), ...panelOpsItems(panel)];
  };
}

function axisStyle() {
  return {
    axisLine: { lineStyle: { color: CT.axis } },
    axisLabel: { color: CT.dim },
    splitLine: { lineStyle: { color: CT.grid } },
  };
}

function animateValue(el, target, prefix = '¥ ', integer = false) {
  const fmtV = v => integer ? String(Math.round(v)) : fmt(v);
  // 探针里必须一次到位：数字还在从小到大动，量出来的宽度就不是真实内容的宽度
  if (probeMode) { el.textContent = prefix + fmtV(target); return; }
  const dur = 650, start = performance.now();
  let done = false;
  const finish = () => { if (!done) { done = true; el.textContent = prefix + fmtV(target); } };
  const step = now => {
    if (done) return;
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = prefix + fmtV(target * eased);
    if (p < 1) requestAnimationFrame(step); else finish();
  };
  requestAnimationFrame(step);
  setTimeout(finish, dur + 120); // 页面不可见时 rAF 不触发，兜底渲染最终值
}

/* ---------- 明细：卡片与下钻窗口共用同一份分页条与行外观 ----------
   两处形象必须一致，所以 markup 由一个函数生成、行为由一个函数接线（跟宽度三档的「三处同一组件」同一个道理）。
   页码、每页大小、排序按卡片 id 存进 tableViewState：任何一次操作都会整盘重渲染，
   但「翻到第几页、按哪列排」是用户自己站的位置，不该被这一次重渲染冲掉。 */
const TABLE_PAGE_SIZE = 20;
const tableViewState = new Map();

function cardTableView(panel) {
  let st = tableViewState.get(panel.id);
  if (!st) {
    st = { page: 1, size: TABLE_PAGE_SIZE, sortKey: 'date', sortDir: -1 };
    tableViewState.set(panel.id, st);
  }
  return st;
}

const pageCount = (st, total) => Math.max(1, Math.ceil(total / st.size));

// 页码夹进有效区间：批量隐藏或改筛选之后总笔数变少，不能停在一张空页上
function clampPage(st, total) {
  st.page = Math.min(Math.max(1, st.page), pageCount(st, total));
  return st.page;
}

function pagerHtml(st, total) {
  const pages = pageCount(st, total);
  const btn = (pg, label, disabled) =>
    `<button class="btn" data-pg="${pg}"${disabled ? ' disabled' : ''}>${label}</button>`;
  return `<div class="pager">
    <span class="pg-total">共 ${total} 笔</span>
    ${btn('first', '首页', st.page <= 1)}
    ${btn('prev', '上一页', st.page <= 1)}
    <span class="pg-now">第 <input class="pg-jump" type="number" min="1" max="${pages}" value="${st.page}" title="输入页码，回车跳转"> / ${pages} 页</span>
    ${btn('next', '下一页', st.page >= pages)}
    ${btn('last', '末页', st.page >= pages)}
  </div>`;
}

// 明细行也只有一份外观：卡片有的徽章（手动 / 已解去重 / 来源浮层），窗口里一模一样。
// 两处曾各写各的，窗口那份少了三枚徽章——同一个视图给出两种行样子，就是「形象不一致」。
// 视觉通道行的行级标记：金额正是最需要人看一眼的那一列，标记就挂在金额旁边。
// 余额链对不上是硬伤（读丢小数点、读多位数必然断链），单独用警示色；其余只说明「机器读的」
function reviewMark(t) {
  if (!isPending(t)) return '';
  const conf = t.ocrConf == null ? '' : ` · 置信 ${Math.round(t.ocrConf * 100)}%`;
  const why = t.balanceOk === false ? `余额链对不上，这一笔金额多半读错了${conf}` : `视觉通道识别，尚未经人工确认${conf}`;
  return ` <span class="badge review${t.balanceOk === false ? ' risk' : ''}" title="${esc(why)}">复核</span>`;
}

function txnRowHtml(t, checked) {
  return `<tr data-id="${esc(t.id)}" class="${isMerged(t) || isDetached(t) ? 'has-dup ' : ''}${checked ? 'selected' : ''}">
    <td class="sel-cell"><input type="checkbox" data-id="${esc(t.id)}"${checked ? ' checked' : ''}></td>
    <td class="ops-cell"><div class="row-ops"><button class="btn row-menu-btn" title="操作">⋯</button></div></td>
    <td>${t.hasTime ? new Date(t.date).toLocaleString('zh-CN', { hour12: false }) : t.day}</td>
    <td><span class="dir-pill ${t.direction}">${dirLabel(t.direction)}</span>${t.manual ? ' <span class="badge manual">手动</span>' : ''}</td>
    <td class="num ${t.direction}-t">${fmt(t.amount)}${reviewMark(t)}</td>
    <td>${esc(t.category)}</td>
    <td title="${esc(t.counterparty)}">${esc(t.counterparty)}</td>
    <td title="${esc(t.description)}">${esc(t.description)}</td>
    <td>${esc(t.account)}</td>
    <td>${isMerged(t)
      ? `<span class="badge" title="${esc((t.sources || []).join('\n'))}">${t.duplicates} 来源</span>`
      : `<span class="muted" title="${esc((t.sources || []).join('\n'))}">1</span>`}${isDetached(t) ? ' <span class="badge detached" title="该笔已被解去重，不参与合并">已解去重</span>' : ''}</td>
  </tr>`;
}

// 接线：翻页与跳页都是「看到的已不是同一批行」，明确回到顶部（既有约定）；
// 其余重画（勾选、解去重、批量改完刷新）都由外层保住位置
function bindPager(root, st, total, draw) {
  const pager = root.querySelector('.pager');
  if (!pager) return;
  const go = n => {
    const want = Math.min(Math.max(1, n), pageCount(st, total()));
    if (want === st.page) return false;
    st.page = want;
    draw(true);
    return true;
  };
  pager.onclick = e => {
    const b = e.target.closest('button[data-pg]');
    if (!b || b.disabled) return;
    go(b.dataset.pg === 'first' ? 1
      : b.dataset.pg === 'prev' ? st.page - 1
        : b.dataset.pg === 'next' ? st.page + 1
          : pageCount(st, total()));
  };
  const jump = pager.querySelector('.pg-jump');
  jump.onchange = () => {
    const n = parseInt(jump.value, 10);
    // 没换页（越界被夹回原页）就把框里的数字改准，别留一个不存在的页码在那儿
    if (!go(Number.isFinite(n) ? n : st.page)) jump.value = st.page;
  };
  jump.onkeydown = e => { if (e.key === 'Enter') jump.onchange(); };
}

const renderers = {
  stats(el, data, panel) {
    const inc = data.filter(t => t.direction === 'income').reduce((s, t) => s + t.amount, 0);
    const exp = data.filter(t => t.direction === 'expense').reduce((s, t) => s + t.amount, 0);
    const net = inc - exp;
    el.innerHTML = `
      <div class="stat-cards">
        <div class="stat-card" data-label="总支出" data-dir="expense"><div class="label">总支出</div><div class="value expense" id="svExp"></div></div>
        <div class="stat-card" data-label="总收入" data-dir="income"><div class="label">总收入</div><div class="value income" id="svInc"></div></div>
        <div class="stat-card" data-label="净额"><div class="label">净额</div><div class="value ${net < 0 ? 'net-neg' : 'income'}" id="svNet"></div></div>
        <div class="stat-card" data-label="交易笔数"><div class="label">交易笔数（去重后）</div><div class="value" id="svCnt"></div>
          <div class="muted sub">原始 ${stateInfo.rawCount} 行 / ${stateInfo.files} 个账单文件</div></div>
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
      const scope = makeScope(title, `${card.dataset.label}${dir ? `（${dirLabel(dir)}）` : ''} · ${rows.length} 笔`, rows);
      card.addEventListener('contextmenu', e => openElementMenu(e, [drillItem(scope), ...panelOpsItems(panel)]));
    });
  },

  line(el, data, panel) {
    const dim = panel.dimension || 'month';
    const agg = aggregate(data, dim);
    const opt = {
      tooltip: { trigger: 'axis', ...TIP },
      grid: { left: uiPx(8), right: uiPx(16), top: uiPx(32), bottom: uiPx(8), containLabel: true },
      xAxis: { type: 'category', data: agg.map(e => e.key), ...axisStyle() },
      yAxis: { type: 'value', ...axisStyle() },
    };
    if (panel.metric === 'all') {
      opt.legend = { textStyle: { color: CT.dim }, top: 0 };
      opt.series = [
        { name: '支出', type: 'line', smooth: true, data: agg.map(e => e.expense), itemStyle: { color: CT.expense }, areaStyle: { opacity: 0.06 } },
        { name: '收入', type: 'line', smooth: true, data: agg.map(e => e.income), itemStyle: { color: CT.income }, areaStyle: { opacity: 0.06 } },
      ];
    } else {
      opt.series = [{ name: METRIC_LABELS[panel.metric], type: 'line', smooth: true, areaStyle: { opacity: 0.12 }, data: agg.map(e => metricValue(e, panel.metric)) }];
    }
    bindAggDrill(makeChart(el, opt), panel, data, dim, { keys: agg.map(e => e.key) });
  },

  bar(el, data, panel) {
    const dim = panel.dimension || 'month';
    const agg = aggregate(data, dim);
    const opt = {
      tooltip: { trigger: 'axis', ...TIP },
      // containLabel：轴标签要多高多宽由内容定，写死 bottom 会把转 30° 的长标签切在画布外
      grid: { left: uiPx(8), right: uiPx(16), top: uiPx(32), bottom: uiPx(8), containLabel: true },
      xAxis: { type: 'category', data: agg.map(e => e.key), axisLabel: { color: CT.dim, rotate: 30 }, axisLine: { lineStyle: { color: CT.axis } } },
      yAxis: { type: 'value', ...axisStyle() },
    };
    if (panel.metric === 'all') {
      opt.legend = { textStyle: { color: CT.dim }, top: 0 };
      opt.series = [
        { name: '支出', type: 'bar', data: agg.map(e => e.expense), itemStyle: { color: CT.expense, borderRadius: [3, 3, 0, 0] } },
        { name: '收入', type: 'bar', data: agg.map(e => e.income), itemStyle: { color: CT.income, borderRadius: [3, 3, 0, 0] } },
      ];
    } else {
      opt.series = [{ type: 'bar', data: agg.map(e => metricValue(e, panel.metric)), itemStyle: { borderRadius: [3, 3, 0, 0] } }];
    }
    bindAggDrill(makeChart(el, opt), panel, data, dim, { keys: agg.map(e => e.key) });
  },

  pie(el, data, panel, ctx) {
    const dim = panel.dimension || 'category';
    const agg = aggregate(data, dim);
    const sorted = agg.sort((a, b) => metricValue(b, panel.metric) - metricValue(a, panel.metric));
    const topN = panel.topN || 10;
    const top = sorted.slice(0, topN);
    const rest = sorted.slice(topN);
    const restSum = rest.reduce((s, e) => s + metricValue(e, panel.metric), 0);
    const pieData = top.map(e => ({ name: e.key, value: Math.round(metricValue(e, panel.metric) * 100) / 100, keys: [e.key] })).filter(e => e.value > 0);
    if (rest.length && restSum > 0) pieData.push({ name: `其他(${rest.length}项)`, value: Math.round(restSum * 100) / 100, keys: rest.map(e => e.key) });
    // 两种画法：宽档用外置注解 + 右侧图例；卡片实际宽度不足实测宽度时改用紧凑画法——
    // 外置注解在窄处必然被裁，注解改成图例里的名字（过长就截断，完整名字在提示里），
    // 宁可少几个字也不压字不裁字。实测量的始终是宽档，所以实测宽度仍是「画全」的门槛。
    const compact = !!(ctx && ctx.degrade);
    const shortName = name => name.length > 7 ? name.slice(0, 7) + '…' : name;
    const opt = compact ? {
      tooltip: { trigger: 'item', formatter: '{b}: ¥{c} ({d}%)', ...TIP },
      legend: {
        type: 'plain', orient: 'vertical', right: 2, top: 'middle', itemGap: uiPx(4),
        textStyle: { color: CT.dim, fontSize: uiPx(11) }, formatter: shortName,
      },
      series: [{
        type: 'pie', radius: ['34%', '52%'], center: ['30%', '50%'],
        itemStyle: { borderColor: CT.surface, borderWidth: 2 },
        label: { show: false }, data: pieData,
      }],
    } : {
      tooltip: { trigger: 'item', formatter: '{b}: ¥{c} ({d}%)', ...TIP },
      // 图例用 plain：scroll 会画一个页码指示器，它压在第一个图例项上
      legend: { type: 'plain', orient: 'vertical', right: 0, top: 'middle', itemGap: uiPx(6), textStyle: { color: CT.dim, fontSize: uiPx(11) } },
      series: [{
        type: 'pie', radius: ['38%', '68%'], center: ['38%', '50%'],
        itemStyle: { borderColor: CT.surface, borderWidth: 2 },
        // 不截断标签：截断后看不出内容到底有多长，最小宽度也就测不准
        label: { color: CT.text, fontSize: uiPx(11), overflow: 'none' }, data: pieData,
      }],
    };
    bindAggDrill(makeChart(el, opt), panel, data, dim);
  },

  rank(el, data, panel, ctx) {
    const dim = panel.dimension || 'counterparty';
    const agg = aggregate(data, dim);
    const sorted = agg.sort((a, b) => metricValue(b, panel.metric) - metricValue(a, panel.metric)).slice(0, panel.topN || 10);
    // 窗口给不出实测宽度时改用紧凑画法：名字截断（完整名字在提示里），把条与数值的位置让出来。
    // 不截断的话一条 40 字的对手方名就能把整张卡的实测宽度顶爆——宁可少几个字，也不压字不裁字
    const compact = !!(ctx && ctx.degrade);
    const shortName = name => name.length > 7 ? name.slice(0, 7) + '…' : name;
    bindAggDrill(makeChart(el, {
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, ...TIP },
      grid: { left: uiPx(8), right: uiPx(46), top: uiPx(10), bottom: uiPx(10), containLabel: true },
      // 窄处刻度会多到互相压字：少给几个分段并允许重叠的刻度自己消失（hideOverlap）
      xAxis: { type: 'value', ...(compact ? { splitNumber: 3, axisLabel: { hideOverlap: true } } : {}), ...axisStyle() },
      yAxis: { type: 'category', inverse: true, data: sorted.map(e => e.key), axisLabel: { color: CT.dim, overflow: 'none', ...(compact ? { formatter: shortName } : {}) }, axisLine: { lineStyle: { color: CT.axis } } },
      series: [{ type: 'bar', barMaxWidth: uiPx(18), data: sorted.map(e => metricValue(e, panel.metric)), label: { show: true, position: 'right', color: CT.dim, fontSize: uiPx(11), formatter: v => panel.metric === 'count' ? v.value : fmt(v.value) }, itemStyle: { borderRadius: [0, 4, 4, 0] } }],
    }), panel, data, dim, { keys: sorted.map(e => e.key), orient: 'y' });
  },

  treemap(el, data, panel) {
    const metric = panel.metric === 'all' ? 'expense' : panel.metric;
    const dim = panel.dimension || 'category';
    const agg = aggregate(data, dim);
    const items = agg.map(e => ({ name: e.key, value: Math.max(0, metricValue(e, metric)), keys: [e.key] })).filter(e => e.value > 0);
    bindAggDrill(makeChart(el, {
      tooltip: { ...TIP, formatter: p => `${esc(p.name)}: ${metric === 'count' ? p.value : '¥' + fmt(p.value)}` },
      series: [{
        type: 'treemap', roam: false, nodeClick: false, breadcrumb: { show: false },
        label: { show: true, color: '#fff', fontSize: uiPx(11), formatter: '{b}' },
        itemStyle: { borderColor: CT.surface, borderWidth: 2, gapWidth: 2 },
        data: items,
      }],
    }), panel, data, dim);
  },

  scatter(el, data, panel) {
    const pts = dir => data.filter(t => t.direction === dir)
      .map(t => ({ value: [new Date(t.date).getTime(), t.amount], name: t.counterparty || t.description || '', txnId: t.id }));
    const chart = makeChart(el, {
      tooltip: { trigger: 'item', ...TIP, formatter: p => `${new Date(p.value[0]).toLocaleDateString('zh-CN')}<br>${esc(p.name || '')} ¥${fmt(p.value[1])}` },
      legend: { textStyle: { color: CT.dim }, top: 0 },
      grid: { left: uiPx(8), right: uiPx(16), top: uiPx(32), bottom: uiPx(8), containLabel: true },
      xAxis: { type: 'time', ...axisStyle() },
      yAxis: { type: 'value', ...axisStyle() },
      series: [
        { name: '支出', type: 'scatter', symbolSize: uiPx(8), itemStyle: { color: CT.expense, opacity: .65 }, data: pts('expense') },
        { name: '收入', type: 'scatter', symbolSize: uiPx(8), itemStyle: { color: CT.income, opacity: .65 }, data: pts('income') },
      ],
    });
    chart.on('contextmenu', params => {
      const id = params && params.data && params.data.txnId;
      if (!id) return;
      const t = data.find(x => x.id === id);
      if (!t) return;
      const items = [{ label: '≡ 打开明细（这一笔）', act: () => openDrill(makeScope(panel.title || autoTitle(panel), `${t.day} · ${t.counterparty || t.description || ''}`, [t])) }];
      items.push(...rowMenuItems(t));
      openElementMenu(null, items);
    });
  },

  stacked(el, data, panel) {
    // Chart.js 实现：按 月/日 × 分类 的堆叠柱
    const dim = panel.dimension === 'day' ? 'day' : 'month';
    const metric = panel.metric === 'all' || panel.metric === 'expense' ? 'expense' : panel.metric;
    const valOf = t => metric === 'income' ? (t.direction === 'income' ? t.amount : 0)
      : metric === 'count' ? 1
      : metric === 'net' ? (t.direction === 'income' ? t.amount : -t.amount)
      : (t.direction === 'expense' ? t.amount : 0);
    const m = new Map();
    const periodSet = new Set();
    for (const t of data) {
      const p = dim === 'day' ? t.day : t.day.slice(0, 7);
      periodSet.add(p);
      const c = t.category || '未分类';
      m.set(`${p}|${c}`, (m.get(`${p}|${c}`) || 0) + valOf(t));
    }
    const periods = [...periodSet].sort();
    const catTotals = new Map();
    for (const [k, v] of m) {
      const c = k.split('|')[1];
      catTotals.set(c, (catTotals.get(c) || 0) + Math.abs(v));
    }
    const topN = panel.topN || 6;
    const topCats = [...catTotals.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN).map(e => e[0]);
    const topSet = new Set(topCats);
    const r2 = x => Math.round(x * 100) / 100;
    const datasets = topCats.map((c, i) => ({
      label: c, data: periods.map(p => r2(m.get(`${p}|${c}`) || 0)),
      backgroundColor: CHART_COLORS[i % CHART_COLORS.length], stack: 's', borderWidth: 0,
    }));
    const other = periods.map(p => {
      let s = 0;
      for (const [k, v] of m) { const [pp, cc] = k.split('|'); if (pp === p && !topSet.has(cc)) s += v; }
      return r2(s);
    });
    if (other.some(v => Math.abs(v) > 0.005)) datasets.push({ label: '其他', data: other, backgroundColor: CT.other, stack: 's', borderWidth: 0 });
    el.innerHTML = '<div class="chart-host"><canvas></canvas></div>';
    const chart = new Chart(el.querySelector('canvas'), {
      type: 'bar',
      data: { labels: periods, datasets },
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: probeMode ? 0 : 400 },
        plugins: {
          legend: { labels: { color: CT.dim, boxWidth: uiPx(12), font: { size: uiPx(11) } } },
          tooltip: { backgroundColor: CT.surface, titleColor: CT.text, bodyColor: CT.text, borderColor: CT.axis, borderWidth: 1 },
        },
        scales: {
          x: { stacked: true, ticks: { color: CT.dim, maxRotation: 40, font: { size: uiPx(12) } }, grid: { display: false } },
          y: { stacked: true, ticks: { color: CT.dim, font: { size: uiPx(12) } }, grid: { color: CT.grid } },
        },
      },
    });
    charts.push({ dispose: () => chart.destroy(), resize: () => chart.resize() });
    // Chart.js 需按坐标反查命中的（周期 × 分类）方块
    const dir = metric === 'expense' || metric === 'income' ? metric : null;
    const canvas = el.querySelector('canvas');
    canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      const hit = chart.getElementsAtEventForMode(e, 'nearest', { intersect: true }, true);
      if (!hit.length) return;
      const label = chart.data.datasets[hit[0].datasetIndex].label;
      const period = String(chart.data.labels[hit[0].index]);
      const rows = data.filter(t => (dim === 'day' ? t.day : t.day.slice(0, 7)) === period
        && (label === '其他' ? !topSet.has(t.category || '未分类') : (t.category || '未分类') === label)
        && (!dir || t.direction === dir));
      openElementMenu(e, [drillItem(makeScope(panel.title || autoTitle(panel), `${period} · ${label} · ${rows.length} 笔`, rows)), ...panelOpsItems(panel)]);
    });
  },

  calendar(el, data, panel) {
    // D3 实现：按日的日历热力图
    const metric = panel.metric === 'all' ? 'expense' : panel.metric;
    const agg = aggregate(data, 'day');
    const byDay = new Map(agg.map(e => [e.key, metricValue(e, metric)]));
    const days = [...byDay.keys()].filter(k => byDay.get(k) > 0).sort();
    if (!days.length) { el.innerHTML = '<div class="muted" style="padding:20px">暂无数据</div>'; return; }
    const year = (filters.from && days.some(d => d.startsWith(filters.from.slice(0, 4))) ? filters.from.slice(0, 4) : days[days.length - 1].slice(0, 4));
    const host = document.createElement('div');
    host.className = 'chart-host cal-host';
    host.style.overflow = 'auto';
    el.innerHTML = '';
    el.appendChild(host);
    // 轴标签字、格子都要跟着显示大小长：这几个数是 SVG 里的，CSS 令牌管不到，只能从乘数走
    const gap = uiPx(3), left = uiPx(30), top = uiPx(44);
    const draw = () => {
      // 格子按容器宽度反推，保证 53 周铺满也不横向溢出
      const width = Math.max(el.clientWidth || 0, 480);
      const cell = Math.max(uiPx(10), Math.min(uiPx(16), Math.floor((width - left) / 53) - gap));
      // 日历的高度由内容决定（格子随卡片变宽而变大），最小高就跟着实际高度走：
      // 写死一个数，卡片里就会空出一大片白。行里别的卡片更高时，内容居中，不挤在顶上。
      if (!probeMode) {
        const p = el.closest('.panel');
        if (p) p.style.setProperty('--mh', (headHeight() + top + 7 * (cell + gap) + 6) + 'px');
      }
      const start = new Date(+year, 0, 1);
      const end = new Date(+year, 11, 31);
      const all = d3.timeDay.range(start, d3.timeDay.offset(end, 1));
      const fmtD = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const maxV = d3.max(all, d => byDay.get(fmtD(d)) || 0) || 1;
      const color = d3.scaleSequential(d3.interpolateRgb(CT.heat[0], CT.heat[1])).domain([0, maxV]);
      const startDow = start.getDay();
      d3.select(host).selectAll('svg').remove();
      const svg = d3.select(host).append('svg').attr('class', 'cal-svg')
        .attr('width', left + 53 * (cell + gap)).attr('height', top + 7 * (cell + gap) + 6);
      const g = svg.append('g').attr('transform', `translate(${left},${top})`);
      const rects = g.selectAll('rect').data(all).join('rect')
        .attr('x', (d, i) => Math.floor((i + startDow) / 7) * (cell + gap))
        .attr('y', (d, i) => ((i + startDow) % 7) * (cell + gap))
        .attr('width', cell).attr('height', cell).attr('rx', 2)
        .attr('fill', d => { const v = byDay.get(fmtD(d)) || 0; return v > 0 ? color(v) : CT.empty; });
      rects.on('contextmenu', (event, d) => {
        event.preventDefault();
        const key = fmtD(d);
        const rows = data.filter(t => t.day === key);
        openElementMenu(event, [drillItem(makeScope(panel.title || autoTitle(panel), `${key} · ${rows.length} 笔`, rows)), ...panelOpsItems(panel)]);
      });
      rects.append('title').text(d => { const v = byDay.get(fmtD(d)) || 0; return `${fmtD(d)}  ${metric === 'count' ? v + ' 笔' : '¥' + fmt(v)}`; });
      svg.selectAll('text.mo').data(d3.timeMonth.range(start, end)).join('text')
        .attr('class', 'mo')
        .attr('x', d => left + Math.floor((d3.timeDay.count(start, d) + startDow) / 7) * (cell + gap))
        .attr('y', top - 10).attr('fill', CT.dim).attr('font-size', uiPx(10))
        .text(d => `${d.getMonth() + 1}月`);
      ['一', '三', '五'].forEach((w, i) => {
        svg.append('text').attr('x', 2).attr('y', top + (i * 2 + 1) * (cell + gap) + cell - 2)
          .attr('fill', CT.dim).attr('font-size', uiPx(9)).text(w);
      });
      svg.append('text').attr('x', left).attr('y', uiPx(16)).attr('fill', CT.text).attr('font-size', uiPx(12)).attr('font-weight', 600)
        .text(`${year} 年${METRIC_LABELS[metric] || ''}日历`);
    };
    draw();
    // SVG 自己排版，容器变宽变窄都得重画；观察卡片主体（宽度由布局决定，不受 SVG 内容影响）
    if (!probeMode && window.ResizeObserver) {
      let last = el.clientWidth;
      const ro = new ResizeObserver(() => {
        const w = el.clientWidth;
        if (Math.abs(w - last) < 2) return;
        last = w;
        draw();
      });
      ro.observe(el);
    }
  },

  table(el, data, panel) {
    // 页码、每页、排序跨重渲染保留（按卡片 id 存）；勾选仍只在当次渲染里有效：
    // 记录 id 含内容哈希，整盘重建后旧 id 就对不上任何行，留着只会算出一个对不上账的「已选 N 笔」
    const view = cardTableView(panel);
    const sel = new Set();
    const cols = [
      ['sel', ''], ['ops', ''], ['date', '时间'], ['direction', '方向'], ['amount', '金额'], ['category', '分类'],
      ['counterparty', '交易对方'], ['description', '摘要'], ['account', '账户'], ['dup', '来源'],
    ];
    const sortedRows = () => [...data].sort((a, b) => {
      // 「仅待复核」是清队列的界面：余额链断掉的那些金额多半读错了，先排到最前面；
      // 出了这一档不替用户猜排序，仍走他自己选的那一列
      if (filters.review === 'pending') {
        const d = riskRank(a) - riskRank(b);
        if (d) return d;
      }
      const k = view.sortKey === 'dup' || view.sortKey === 'ops' ? 'date' : view.sortKey;
      const va = k === 'amount' ? a.amount : (a[k] || '');
      const vb = k === 'amount' ? b.amount : (b[k] || '');
      return (va < vb ? -1 : va > vb ? 1 : 0) * view.sortDir;
    });
    const selectedRows = () => sortedRows().filter(t => sel.has(t.id));
    const draw = (resetScroll) => {
      const rows = sortedRows();
      clampPage(view, rows.length);
      const slice = rows.slice((view.page - 1) * view.size, view.page * view.size);
      const selCount = sel.size;
      const allOn = selCount && selCount === rows.length;
      // 重画是整块 innerHTML 换掉的：勾一个复选框、点一次解去重都不该把表体甩回顶部，
      // 只有翻页与排序这种「看到的已经不是同一批行」才明确回到顶部
      const oldWrap = el.querySelector('.table-wrap');
      const keep = resetScroll || !oldWrap ? null : { top: oldWrap.scrollTop, left: oldWrap.scrollLeft };
      el.innerHTML = `
        <div class="table-bar">
          <span class="muted">已选 <b>${selCount}</b> / ${rows.length} 笔</span>
          <button class="btn sm" data-act="drill">≡ 明细窗口</button>
          <button class="btn sm" data-act="export"${selCount ? '' : ' disabled'}>⬇ 导出选中</button>
          <button class="btn sm primary batch-only" data-act="batch"${selCount ? '' : ' disabled'}>✎ 批量修改</button>
          <button class="btn sm batch-only" data-act="review"${selCount ? '' : ' disabled'}>✓ 标记已复核</button>
          <button class="btn sm ghost batch-only" data-act="hide"${selCount ? '' : ' disabled'}>⊘ 批量隐藏</button>
          <button class="btn sm ghost" data-act="clear"${selCount ? '' : ' disabled'}>清除选择</button>
        </div>
        <div class="table-wrap"><table class="data"><thead><tr>
          ${cols.map(([k, label]) => k === 'sel'
            ? `<th class="sel-cell"><input type="checkbox" class="sel-all"${allOn ? ' checked' : ''} title="全选本视图 ${rows.length} 笔"></th>`
            : `<th data-k="${k}"${k === 'ops' ? ' class="ops-cell"' : ''}>${label}${view.sortKey === k ? (view.sortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('')}
        </tr></thead><tbody></tbody></table></div>
        ${pagerHtml(view, rows.length)}`;
      const tbody = el.querySelector('tbody');
      tbody.innerHTML = slice.map(t => txnRowHtml(t, sel.has(t.id))).join('');
      const trs = tbody.querySelectorAll('tr');
      slice.forEach((t, i) => {
        const tr = trs[i];
        tr.querySelector('.row-menu-btn').onclick = e => { e.stopPropagation(); openRowMenu(e.currentTarget, t); };
        if (!SNAPSHOT) tr.addEventListener('contextmenu', e => openElementMenu(e, rowMenuItems(t)));
        const box = tr.querySelector('input');
        box.onchange = () => { box.checked ? sel.add(t.id) : sel.delete(t.id); draw(); };
      });
      el.querySelector('.sel-all').onchange = e => {
        if (e.target.checked) for (const t of rows) sel.add(t.id);
        else sel.clear();
        draw();
      };
      el.querySelectorAll('th').forEach(th => th.onclick = () => {
        const k = th.dataset.k;
        if (!k || k === 'ops') return;
        if (view.sortKey === k) view.sortDir *= -1; else { view.sortKey = k; view.sortDir = -1; }
        view.page = 1;   // 换排序就是换内容：从第一页看起
        draw(true);
      });
      const bar = el.querySelector('.table-bar');
      bar.onclick = e => {
        const btn = e.target.closest('button');
        if (!btn || btn.disabled) return;
        const act = btn.dataset.act;
        if (act === 'drill') openDrill(panelScope(panel, data));
        else if (act === 'export') exportRowsCsv(selectedRows(), panel.title || autoTitle(panel));
        else if (act === 'batch') openBatchModal(selectedRows());
        else if (act === 'review') doReview(selectedRows(), 'confirmed');
        else if (act === 'hide') batchHide(selectedRows());
        else if (act === 'clear') { sel.clear(); draw(); }
      };
      bindPager(el, view, () => data.length, draw);
      if (keep) {
        const w = el.querySelector('.table-wrap');
        w.scrollTop = keep.top;
        w.scrollLeft = keep.left;
      }
    };
    draw();
  },
};

/* ---------- 手动记账弹窗 ---------- */
let editingEntryId = null;
let entryDir = 'expense';
const CUSTOM_CAT = '__custom__';

function setDir(dir) {
  entryDir = dir;
  document.querySelectorAll('#eDirSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.dir === dir));
}

function fillCategorySelectInto(sel, customEl, selected) {
  const cats = [...new Set(txns.map(t => t.category).filter(Boolean))].sort();
  sel.innerHTML = '';
  sel.append(new Option('未分类', ''));
  for (const c of cats) sel.append(new Option(c, c));
  sel.append(new Option('自定义…', CUSTOM_CAT));
  if (selected && !cats.includes(selected)) {
    sel.value = CUSTOM_CAT;
    customEl.classList.remove('hidden');
    customEl.value = selected;
  } else {
    sel.value = selected || '';
    customEl.classList.add('hidden');
    customEl.value = '';
  }
}

function fillCategorySelect(selected) {
  fillCategorySelectInto($('#eCategory'), $('#eCategoryCustom'), selected);
}

function catValue(sel, customEl) {
  return sel.value === CUSTOM_CAT ? customEl.value.trim() : sel.value;
}

function getCategoryValue() {
  return catValue($('#eCategory'), $('#eCategoryCustom'));
}

function catCustomToggle(sel, customEl) {
  const isCustom = sel.value === CUSTOM_CAT;
  customEl.classList.toggle('hidden', !isCustom);
  if (isCustom) customEl.focus();
}

$('#eCategory').addEventListener('change', () => catCustomToggle($('#eCategory'), $('#eCategoryCustom')));
$('#edCategory').addEventListener('change', () => catCustomToggle($('#edCategory'), $('#edCategoryCustom')));

function toLocalInputValue(iso) {
  const d = iso ? new Date(iso) : new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function openEntryModal(existing) {
  editingEntryId = existing ? (existing.manualId || existing.id) : null;
  $('#entryTitle').textContent = existing ? '编辑条目' : '记一笔';
  setDir(existing ? existing.direction : 'expense');
  $('#eAmount').value = existing ? existing.amount : '';
  $('#eDate').value = toLocalInputValue(existing && existing.date);
  fillCategorySelect(existing ? existing.category : '');
  $('#eCounterparty').value = existing ? existing.counterparty || '' : '';
  $('#eAccount').value = existing ? existing.account || '' : '';
  $('#eDescription').value = existing ? existing.description || '' : '';
  const accts = [...new Set(txns.map(t => t.account).filter(Boolean))].slice(0, 30);
  $('#acctList').innerHTML = accts.map(a => `<option value="${esc(a)}">`).join('');
  showWindow('#entryModal');
  setTimeout(() => $('#eAmount').focus(), 50);
}

document.querySelectorAll('#eDirSeg .seg-btn').forEach(b => b.onclick = () => setDir(b.dataset.dir));
$('#btnAddEntry').onclick = () => openEntryModal(null);
$('#btnEntryCancel').onclick = () => $('#entryModal').classList.add('hidden');
$('#entryModal').addEventListener('click', e => { if (e.target.id === 'entryModal') $('#entryModal').classList.add('hidden'); });
$('#btnEntrySave').onclick = async () => {
  const body = {
    date: $('#eDate').value,
    amount: $('#eAmount').value,
    direction: entryDir,
    category: getCategoryValue(),
    counterparty: $('#eCounterparty').value,
    account: $('#eAccount').value,
    description: $('#eDescription').value,
  };
  try {
    if (editingEntryId) {
      await api(`/api/transactions/${editingEntryId}`, { method: 'PUT', body: JSON.stringify(body) });
      toast('已保存修改', 'success');
    } else {
      await api('/api/transactions', { method: 'POST', body: JSON.stringify(body) });
      toast('记账成功', 'success');
    }
    $('#entryModal').classList.add('hidden');
    await refresh();
  } catch (e) { toast(e.message, 'error'); }
};
$('#entryModal').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') $('#btnEntrySave').click(); });

/* ---------- 行操作菜单（编辑 / 解去重 / 重新并入 / 隐藏·删除） ---------- */
async function doSplit(t) {
  if (!await askConfirm(`将该记录拆回 ${t.rawIds.length} 笔单独条目？（拆回后可逐笔「重新并入」）`)) return;
  try {
    await api(`/api/transactions/${t.id}/split`, { method: 'POST', body: '{}' });
    toast('已解去重，拆为单独条目', 'success');
    await refresh();
  } catch (e) { toast(e.message, 'error'); }
}
async function doUnsplit(t) {
  try {
    await api(`/api/transactions/${t.id}/unsplit`, { method: 'POST', body: '{}' });
    toast('该笔已重新参与去重', 'success');
    await refresh();
  } catch (e) { toast(e.message, 'error'); }
}
async function doDeleteTxn(t) {
  if (!await askConfirm(t.manualId ? '删除该手动条目？' : '隐藏该记录？（来自文件的记录将被隐藏，可在左栏恢复）',
    { danger: true, okText: t.manualId ? '删除' : '隐藏' })) return;
  await api(`/api/transactions/${t.manualId || t.id}`, { method: 'DELETE' });
  toast(t.manualId ? '已删除' : '已隐藏', 'success');
  await refresh();
}

/* ---------- 通用浮层菜单：⋯ 按钮 / 右键 / 长按共用 ---------- */
const panelCtx = new Map();            // 卡片渲染时登记的 { panel, data }，供菜单回查当前口径
let lastPointer = { clientX: 0, clientY: 0 }; // 右键菜单的弹出锚点（ECharts 回调拿不到原生坐标）
let elementMenuHit = false;            // 本次事件中元素级菜单已接管，卡片级默认菜单跳过
let menuEl = null, menuDetach = null, menuOwner = null, lastMenuClose = null;

document.addEventListener('pointerdown', e => { lastPointer = { clientX: e.clientX, clientY: e.clientY }; }, true);
document.addEventListener('contextmenu', () => { setTimeout(() => { elementMenuHit = false; }, 0); }, true);

function closeMenu() {
  if (menuEl) lastMenuClose = { owner: menuOwner, time: Date.now() };
  if (menuDetach) { menuDetach(); menuDetach = null; }
  if (menuEl) { menuEl.remove(); menuEl = null; }
  menuOwner = null;
}

// anchor：HTMLElement（贴着它弹出）或坐标点 { clientX, clientY }
// owner：同一触发源的标识，再次触发视为收起菜单（⋯ 按钮的开关手感）
// opts：{ width: 面板最小宽 px, align: 'left' 时左边缘与触发器对齐 }
function openMenu(anchor, items, owner, opts) {
  const o = opts || {};
  const toggled = owner != null && (menuOwner === owner
    || (lastMenuClose && lastMenuClose.owner === owner && Date.now() - lastMenuClose.time < 300));
  closeMenu();
  if (toggled || !items.length) return;
  const menu = document.createElement('div');
  menu.className = 'row-menu';
  // 菜单文案逐个走 textContent：「选数据项」子菜单里放的是桶键，按分类/对方/账户/来源文件时
  // 那就是账单原文，拼进 innerHTML 等于给账单文本一个执行入口
  for (const it of items) {
    const b = document.createElement('button');
    b.textContent = it.label;
    if (it.danger) b.classList.add('rm-danger');
    if (it.selected) b.classList.add('rm-selected');
    if (it.disabled) b.disabled = true;
    b.onclick = () => { closeMenu(); it.act(); };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  // 最小宽度要在量尺寸之前定下来：夹到视口里靠的就是 offsetWidth/offsetHeight
  if (o.width) menu.style.minWidth = o.width + 'px';
  const r = anchor instanceof HTMLElement
    ? anchor.getBoundingClientRect()
    : { left: anchor.clientX, right: anchor.clientX, top: anchor.clientY, bottom: anchor.clientY };
  let top = r.bottom + 4;
  if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - menu.offsetHeight - 4);
  menu.style.left = Math.min(Math.max(8, r.left - (o.align === 'left' ? 0 : 4)), Math.max(8, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = top + 'px';
  menuEl = menu;
  menuOwner = owner != null ? owner : null;
  const onDown = ev => { if (!menu.contains(ev.target)) closeMenu(); };
  const onKey = ev => { if (ev.key === 'Escape') closeMenu(); };
  const onScroll = () => closeMenu();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll);
  menuDetach = () => {
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onScroll);
  };
}

// 元素级命中（图表内元素、统计卡、明细行）：标记接管，避免卡片级菜单紧接着覆盖
function openElementMenu(ev, items) {
  if (!items || !items.length) return;
  if (ev && ev.preventDefault) { ev.preventDefault(); ev.stopPropagation(); }
  elementMenuHit = true;
  const x = ev && typeof ev.clientX === 'number' ? ev.clientX : lastPointer.clientX;
  const y = ev && typeof ev.clientY === 'number' ? ev.clientY : lastPointer.clientY;
  openMenu({ clientX: x, clientY: y }, items);
}

/* ---------- 自绘下拉：弹层与右键菜单同款 ----------
   原生 <select> 的弹出层由操作系统绘制，CSS 管不到：宽度下拉是直角、右键明细是圆角，
   同一屏里两套观感。这里保留原生 select 当触发器——焦点、键盘、value/options/disabled
   语义全照旧，既有代码与测试都不用改——只在 mousedown 时拦下系统弹层，改用自绘面板。
   面板直接复用 .row-menu：圆角、边框、阴影、进场动效与右键菜单逐字一致。 */
function selectItems(sel) {
  return [...sel.options].map(o => ({
    label: o.textContent,
    disabled: o.disabled,
    selected: o.selected,
    act: () => {
      sel.value = o.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    },
  }));
}

// 每个下拉一个独立标识：owner 用来实现「再点一次收起」，
// 若所有下拉共用一个 key，点开一张卡的下拉后再点另一张就只会把旧的关掉、新的不开
const selOwnerKeys = new WeakMap();
let selOwnerSeq = 0;
function selOwnerKey(sel) {
  if (!selOwnerKeys.has(sel)) selOwnerKeys.set(sel, 'sel#' + (++selOwnerSeq));
  return selOwnerKeys.get(sel);
}

function openSelectPanel(sel) {
  const w = Math.round(sel.getBoundingClientRect().width);
  openMenu(sel, selectItems(sel), selOwnerKey(sel), { width: Math.max(w, 170), align: 'left' });
}

function bindSelect(sel) {
  if (!sel || sel.dataset.selBound === '1') return;
  sel.dataset.selBound = '1';
  // 拦下系统弹层：原生下拉是直角，跟自绘的右键菜单对不上
  sel.addEventListener('mousedown', e => {
    e.preventDefault();
    sel.focus();
    openSelectPanel(sel);
  });
  // 键盘同样走自绘面板，免得 ArrowDown 弹出系统的直角菜单
  sel.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openSelectPanel(sel);
    }
  });
}

// 宽度下拉是渲染时现生成的（widthModeHtml），所以用观察器兜住新出现的 select
function bindSelectsIn(root) {
  if (!root || root.nodeType !== 1) return;
  if (root.tagName === 'SELECT') bindSelect(root);
  if (root.querySelectorAll) root.querySelectorAll('select').forEach(bindSelect);
}

/* ---------- 辅助说明（小叹号） ----------
   解释性的灰字（拖拽怎么用、规则怎么算、批量怎么撤销……）原本直接铺在界面上，
   又占地方又抢视线。这里统一收进一个小叹号：悬停或点击才展开，样式全局一套。
   说明正文是活元素（有的带实时计数），整块搬进浮层而不是复制一份，展开期间照常更新。 */
let infoPop = null, infoAnchor = null, infoSource = null, infoHome = null, infoPinned = false;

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
  infoSource = null; infoHome = null; infoAnchor = null; infoPinned = false;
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
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let left = r.left;
  if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
  let top = r.bottom + 8;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 8);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}

// 叹号上的事件：悬停即开（桌面），点击则固定（触屏），Esc 与点外部关闭
document.addEventListener('pointerover', e => {
  const dot = e.target.closest && e.target.closest('.info-dot');
  if (dot && !infoPinned) openInfo(dot);
});
document.addEventListener('pointerout', e => {
  const dot = e.target.closest && e.target.closest('.info-dot');
  if (dot && dot.contains(e.relatedTarget)) return;      // 还在叹号内部
  if (e.relatedTarget && infoPop && infoPop.contains(e.relatedTarget)) return; // 移进浮层：保持展开
  if (dot && !infoPinned) closeInfo();
});
document.addEventListener('click', e => {
  const dot = e.target.closest && e.target.closest('.info-dot');
  if (dot) {
    e.preventDefault();
    e.stopPropagation();
    if (infoAnchor === dot && infoPinned) closeInfo();
    else { openInfo(dot); infoPinned = true; }
    return;
  }
  if (infoAnchor && !(e.target.closest && e.target.closest('.info-pop'))) closeInfo();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && infoAnchor) closeInfo(); });

// 触屏长按等价于右键；位移超阈值或抬起则取消，避免与滚动冲突
// 不接菜单内容：内容交给各元素自己的 contextmenu 监听（见下面补位那段），这里只负责把右键放出去
function attachLongPress(el) {
  let timer = null, start = null, nativeMenu = false;
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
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
      under.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: pt.clientX, clientY: pt.clientY,
      }));
    }, 520);
  });
  // 捕获阶段才看得见：明细行的 contextmenu 由 openElementMenu 就地 stopPropagation，
  // 挂在冒泡阶段等于永远收不到，标志位也就白设
  el.addEventListener('contextmenu', () => { if (start) nativeMenu = true; }, true);
  el.addEventListener('pointermove', e => {
    if (timer && start && Math.abs(e.clientX - start.x) + Math.abs(e.clientY - start.y) > 14) cancel();
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => el.addEventListener(ev, cancel));
}

function rowMenuItems(t) {
  if (SNAPSHOT) return [];
  const items = [{ label: '✎ 编辑', act: () => openEditModal(t) }];
  if (isPending(t)) items.push({ label: '✓ 标记已复核', act: () => doReview([t], 'confirmed') });
  else if (t.reviewState === 'confirmed') items.push({ label: '↺ 退回待复核', act: () => doReview([t], 'pending') });
  if ((t.rawIds || []).length > 1) items.push({ label: `⎇ 解去重（拆为 ${t.rawIds.length} 笔）`, act: () => doSplit(t) });
  if (t.detached) items.push({ label: '↪ 重新并入', act: () => doUnsplit(t) });
  items.push({ label: t.manualId ? '✕ 删除' : '⊘ 隐藏', danger: true, act: () => doDeleteTxn(t) });
  return items;
}
function openRowMenu(btn, t) { openMenu(btn, rowMenuItems(t), 'row:' + t.id); }

/* ---------- 明细编辑弹窗（含合并来源展示） ---------- */
let editingTxn = null;
const PART_FIELDS = [
  ['day', '日期'], ['amount', '金额'], ['direction', '方向'], ['counterparty', '对方'],
  ['description', '摘要'], ['category', '分类'], ['account', '账户'], ['txid', '交易号'], ['status', '状态'],
];

async function openEditModal(t) {
  editingTxn = t;
  $('#edAmount').value = t.amount;
  $('#edDirection').value = t.direction;
  $('#edDate').value = toLocalInputValue(t.date);
  fillCategorySelectInto($('#edCategory'), $('#edCategoryCustom'), t.category);
  $('#edCounterparty').value = t.counterparty || '';
  $('#edAccount').value = t.account || '';
  $('#edDescription').value = t.description || '';
  $('#edStatus').value = t.status || '';
  $('#partsCount').textContent = t.duplicates > 1 ? `· 合并自 ${t.duplicates} 条` : '';
  $('#partsList').innerHTML = '<div class="muted">加载中…</div>';
  showWindow('#editModal');
  setTimeout(() => $('#edAmount').focus(), 50);
  try {
    const r = await api(`/api/transactions/${t.id}/parts`);
    renderParts(r.parts);
    if (r.edited) $('#partsCount').textContent = `· ${r.parts.length} 条来源 · 已编辑`;
  } catch (e) {
    $('#partsList').innerHTML = `<div class="muted">${esc(e.message)}</div>`;
  }
}

function renderParts(parts) {
  const list = $('#partsList');
  if (!parts.length) {
    list.innerHTML = '<div class="muted">未找到原始账单行（可能已被重新扫描覆盖）</div>';
    return;
  }
  list.innerHTML = parts.map((p, i) => `
    <div class="part-card">
      <div class="part-head">
        <span class="badge">#${i + 1} ${esc((p.sources || []).join(' | ') || (p.manual ? '手动录入' : '未知来源'))}</span>
        ${p.excluded ? '<span class="badge detached">该行曾标记排除</span>' : ''}
        ${p.manual ? '<span class="badge manual">手动</span>' : ''}
        <span class="muted part-id">${esc(String(p.rawId || '').slice(0, 8))}</span>
      </div>
      <div class="part-grid">
        ${PART_FIELDS.map(([k, label]) => {
          const raw = p[k];
          const v = k === 'amount' ? (raw == null ? '' : fmt(raw))
            : k === 'direction' ? dirLabel(raw) : String(raw == null ? '' : raw);
          return `<span class="pk">${label}</span><span class="pv${v ? '' : ' blank'}" title="${esc(v)}">${v ? esc(v) : '—'}</span>`;
        }).join('')}
      </div>
      ${Object.keys(p.extra || {}).length
        ? `<div class="part-extra">${Object.entries(p.extra).map(([k, v]) => `<span>${esc(k)}: ${esc(String(v))}</span>`).join('')}</div>` : ''}
    </div>`).join('');
}

$('#btnEditCancel').onclick = () => $('#editModal').classList.add('hidden');
$('#editModal').addEventListener('click', e => { if (e.target.id === 'editModal') $('#editModal').classList.add('hidden'); });
$('#editModal').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') $('#btnEditSave').click(); });
$('#btnEditSave').onclick = async () => {
  if (!editingTxn) return;
  const body = {
    date: $('#edDate').value, amount: $('#edAmount').value, direction: $('#edDirection').value,
    category: catValue($('#edCategory'), $('#edCategoryCustom')),
    counterparty: $('#edCounterparty').value, account: $('#edAccount').value,
    description: $('#edDescription').value, status: $('#edStatus').value,
  };
  try {
    if (editingTxn.manualId) {
      await api(`/api/transactions/${editingTxn.id}`, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      await api(`/api/transactions/${editingTxn.id}/edit`, { method: 'POST', body: JSON.stringify(body) });
    }
    toast('已保存修改', 'success');
    $('#editModal').classList.add('hidden');
    await refresh();
  } catch (e) { toast(e.message, 'error'); }
};

/* ---------- 批量导出 / 下钻明细窗口 / 批量修改 ---------- */
const CSV_COLS = [
  ['date', '日期'], ['direction', '收支方向'], ['amount', '金额'], ['category', '分类'],
  ['counterparty', '交易对方'], ['description', '摘要'], ['account', '账户'], ['status', '状态'],
  ['txid', '交易号'], ['duplicates', '来源数'], ['sources', '来源文件'],
];
function csvCell(v) {
  const raw = String(v == null ? '' : v);
  // 与内核 exportCsv 同一条规则：=+-@ 或制表符开头会被 Excel 当公式执行，补单引号按文本读入；
  // 纯数字（金额列）保持原样，否则导出的账本没法直接求和
  const s = /^[=+\-@\t\r]/.test(raw) && !/^[+\-]?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function rowsToCsv(rows) {
  const line = t => CSV_COLS.map(([k]) => csvCell(
    k === 'direction' ? dirLabel(t.direction)
      : k === 'amount' ? Number(t.amount || 0).toFixed(2)
      : k === 'sources' ? (t.sources || []).join(' | ')
      : t[k])).join(',');
  return '\ufeff' + [CSV_COLS.map(c => c[1]).join(','), ...rows.map(line)].join('\n');
}
function fileStamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function exportRowsCsv(rows, name) {
  if (!rows.length) return toast('未选中任何记录', 'error');
  const blob = new Blob([rowsToCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(name || '账本明细').replace(/[\\/:*?"<>|]/g, '_')}-明细-${fileStamp()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast(`已导出 ${rows.length} 笔明细`, 'success');
}

/* 下钻窗口：图表元素、统计卡、明细表共用一套选择 + 批量操作界面 */
let drillScope = null;
const drillSel = new Set();
// 窗口与卡片用的是同一套分页：页码是用户自己站的位置，操作后的整块重画不该把它冲掉
const drillView = { page: 1, size: TABLE_PAGE_SIZE };

/* ---------- 窗口拖拽 ----------
   弹窗按 flex 居中，正好压住它来源的那张卡片；按住标题栏把它切成绝对定位挪开。
   用 pointer capture 而非 document 级监听：指针跑到窗口外也继续跟手，抬起即止。 */
function makeDraggable(box, grip) {
  let offX = 0, offY = 0;
  const clamp = () => {
    const maxX = Math.max(8, innerWidth - box.offsetWidth - 8);
    const maxY = Math.max(8, innerHeight - box.offsetHeight - 8);
    box.style.left = Math.min(Math.max(parseFloat(box.style.left) || 8, 8), maxX) + 'px';
    box.style.top = Math.min(Math.max(parseFloat(box.style.top) || 8, 8), maxY) + 'px';
  };
  grip.addEventListener('pointerdown', e => {
    // 只认左键：右键/中键不该把窗口拖走，也不该被当成拖拽起点
    if (e.button !== 0 || e.isPrimary === false) return;
    e.preventDefault();
    const r = box.getBoundingClientRect();
    // 首次拖动才脱离 flex 居中，先落到当前视觉位置，避免点下去就跳一下
    if (box.style.position !== 'absolute') {
      Object.assign(box.style, { position: 'absolute', margin: '0', left: r.left + 'px', top: r.top + 'px' });
    }
    offX = r.left - e.clientX;
    offY = r.top - e.clientY;
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', e => {
    if (!grip.hasPointerCapture(e.pointerId)) return;
    // 左键松开了（中途换键、或抬起事件丢失）就停止跟随，别让窗口自己飘
    if (!(e.buttons & 1)) { grip.releasePointerCapture(e.pointerId); return; }
    box.style.left = e.clientX + offX + 'px';
    box.style.top = e.clientY + offY + 'px';
    clamp();
  });
  const release = e => { if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId); };
  grip.addEventListener('pointerup', release);
  grip.addEventListener('pointercancel', release);
  addEventListener('resize', () => { if (box.style.position === 'absolute') clamp(); });
}
makeDraggable($('#drillModal .modal-box'), $('#drillModal .drill-head'));

function openDrill(scope) {
  drillScope = scope;
  drillSel.clear();
  drillView.page = 1;
  // 右键进来就是要处理这批数据，默认全选；未选中任何记录时批量按钮不可用
  for (const t of scope.rows) drillSel.add(t.id);
  $('#drillTitle').textContent = scope.title;
  $('#drillSub').textContent = scope.sub;
  renderDrill();
  showWindow('#drillModal');
  // 换了一批数据就是新的下钻：上一次窗口滚到哪儿与这次无关，从顶部看起。
  // 必须在窗口显示之后设——display:none 的元素没有布局， scrollTop 写了也不生效
  $('#drillList').scrollTop = 0;
}
function drillRows() { return drillScope ? drillScope.rows.filter(t => drillSel.has(t.id)) : []; }
function renderDrill(resetScroll) {
  // 顺序与卡片默认一致（时间倒序）：同一个视图的两处列表不该给出两种先后，
  // 否则对着卡片翻到第 2 页、开窗口却从另一批行开始看
  const rows = [...drillScope.rows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  clampPage(drillView, rows.length);
  const shown = rows.slice((drillView.page - 1) * drillView.size, drillView.page * drillView.size);
  const list = $('#drillList');
  // 列表整块重画：勾一格、或就地解去重之后都该留在原来那一屏，而不是弹回顶部；
  // 只有翻页/跳页（看到的已不是同一批行）才明确回到顶部
  const keepTop = resetScroll ? 0 : list.scrollTop;
  list.innerHTML = `
    <table class="data"><thead><tr>
      <th class="sel-cell"><input type="checkbox" class="sel-all" title="全选本视图 ${rows.length} 笔"></th>
      <th class="ops-cell"></th><th>时间</th><th>方向</th><th>金额</th><th>分类</th>
      <th>交易对方</th><th>摘要</th><th>账户</th><th>来源</th>
    </tr></thead><tbody>
      ${shown.map(t => txnRowHtml(t, drillSel.has(t.id))).join('')}
    </tbody></table>`;
  $('#drillPager').innerHTML = pagerHtml(drillView, rows.length);
  const all = $('#drillList .sel-all');
  all.checked = rows.length > 0 && drillSel.size === rows.length;
  all.indeterminate = drillSel.size > 0 && drillSel.size < rows.length;
  all.onchange = () => {
    drillSel.clear();
    if (all.checked) for (const t of rows) drillSel.add(t.id);
    renderDrill();
  };
  // 行内三处接线都按 slice 的下标取行，不必再拿 id 回查
  const trs = list.querySelectorAll('tbody tr');
  shown.forEach((t, i) => {
    const tr = trs[i];
    tr.querySelector('.row-menu-btn').onclick = e => { e.stopPropagation(); openRowMenu(e.currentTarget, t); };
    if (!SNAPSHOT) tr.addEventListener('contextmenu', e => openElementMenu(e, rowMenuItems(t)));
    const box = tr.querySelector('input');
    box.onchange = () => { box.checked ? drillSel.add(t.id) : drillSel.delete(t.id); renderDrill(); };
  });
  bindPager($('#drillPager'), drillView, () => drillScope.rows.length, renderDrill);
  const n = drillSel.size;
  $('#drillInfo').textContent = `已选 ${n} / ${rows.length} 笔`;
  $('#btnDrillExport').disabled = !n;
  $('#btnDrillBatch').disabled = !n;
  $('#btnDrillReview').disabled = !n;
  $('#btnDrillHide').disabled = !n;
  list.scrollTop = keepTop;
}
$('#btnDrillClose').onclick = () => $('#drillModal').classList.add('hidden');
// 明细窗口里的行与卡片里的行是同一套接线（contextmenu + 常驻 ⋯），长按也得同样补位，
// 否则触屏下窗口里的行只能靠那颗按钮
attachLongPress($('#drillList'));
$('#btnDrillExport').onclick = () => exportRowsCsv(drillRows(), drillScope.title);
$('#btnDrillBatch').onclick = () => openBatchModal(drillRows());
$('#btnDrillReview').onclick = () => doReview(drillRows(), 'confirmed');
$('#btnDrillHide').onclick = () => batchHide(drillRows());

const BATCH_FIELDS = [
  { key: 'category', label: '分类', kind: 'text', list: 'catBatchList' },
  { key: 'counterparty', label: '交易对方', kind: 'text' },
  { key: 'account', label: '账户', kind: 'text', list: 'acctBatchList' },
  { key: 'description', label: '摘要', kind: 'text' },
  { key: 'status', label: '状态', kind: 'text' },
  { key: 'amount', label: '金额', kind: 'number' },
  { key: 'direction', label: '收支方向', kind: 'enum' },
  { key: 'date', label: '时间', kind: 'date' },
];
const BATCH_OPS = {
  text: [['set', '替换为'], ['append', '追加'], ['clear', '清空']],
  number: [['set', '替换为'], ['delta', '增减']],
  enum: [['set', '设为']],
  date: [['shift', '偏移天数'], ['set', '替换为']],
};
let batchRows = [];

function batchValueHtml(field, op) {
  if (field.kind === 'enum') {
    return '<select class="bf-val"><option value="expense">支出</option><option value="income">收入</option><option value="neutral">不计收支</option></select>';
  }
  if (op === 'clear') return '<span class="muted bf-hint">（无需填写）</span>';
  if (field.kind === 'date') {
    return op === 'shift'
      ? '<input class="bf-val" type="number" step="1" placeholder="如 30 或 -7">'
      : '<input class="bf-val" type="datetime-local">';
  }
  if (field.kind === 'number') {
    return `<input class="bf-val" type="number" step="0.01" placeholder="${op === 'delta' ? '如 -10（减少）' : '新金额'}">`;
  }
  return `<input class="bf-val" type="text"${field.list ? ` list="${field.list}"` : ''} placeholder="${op === 'append' ? '追加内容' : '新内容'}">`;
}
function openBatchModal(rows) {
  if (SNAPSHOT) return;
  if (!rows.length) return toast('未选中任何记录', 'error');
  batchRows = rows;
  $('#batchScope').textContent = `选中 ${rows.length} 笔`;
  const uniq = key => [...new Set(txns.map(t => t[key]).filter(Boolean))].sort();
  $('#catBatchList').innerHTML = uniq('category').map(v => `<option value="${esc(v)}">`).join('');
  $('#acctBatchList').innerHTML = uniq('account').map(v => `<option value="${esc(v)}">`).join('');
  $('#batchFields').innerHTML = BATCH_FIELDS.map(f => `
    <div class="batch-row" data-k="${f.key}">
      <label class="check"><input type="checkbox" class="bf-on"> ${f.label}</label>
      <select class="bf-op">${BATCH_OPS[f.kind].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <span class="bf-slot">${batchValueHtml(f, BATCH_OPS[f.kind][0][0])}</span>
    </div>`).join('');
  $('#batchFields').querySelectorAll('.batch-row').forEach(row => {
    const field = BATCH_FIELDS.find(f => f.key === row.dataset.k);
    row.querySelector('.bf-on').onchange = e => {
      row.classList.toggle('on', e.target.checked);
      schedulePreview();
    };
    row.querySelector('.bf-op').onchange = e => {
      row.querySelector('.bf-slot').innerHTML = batchValueHtml(field, e.target.value);
      schedulePreview();
    };
    // 预览要跟着两种事件走：WebKit 对 <select>（方向那一档）只发 change 不发 input
    row.addEventListener('input', schedulePreview);
    row.addEventListener('change', schedulePreview);
  });
  $('#batchPreview').innerHTML = '<span class="muted">勾选字段并填写新值后，这里显示影响面与改动预览</span>';
  showWindow('#batchModal');
}
function readPatch() {
  const patch = {};
  $('#batchFields').querySelectorAll('.batch-row').forEach(row => {
    if (!row.querySelector('.bf-on').checked) return;
    const op = row.querySelector('.bf-op').value;
    const val = row.querySelector('.bf-val');
    patch[row.dataset.k] = { op, value: val ? val.value : '' };
  });
  return patch;
}
let previewTimer = null;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(showPreview, 320);
}
// 预览走 dryRun：口径与真正写入用的是同一段服务端逻辑，不在前端复制规则
async function showPreview() {
  const patch = readPatch();
  const box = $('#batchPreview');
  if (!Object.keys(patch).length) {
    box.innerHTML = '<span class="muted">勾选字段并填写新值后，这里显示影响面与改动预览</span>';
    return;
  }
  box.innerHTML = '<span class="muted">计算中…</span>';
  try {
    const r = await api('/api/batch/edit', {
      method: 'POST', body: JSON.stringify({ dryRun: true, ids: batchRows.map(t => t.id), patch }),
    });
    renderPreview(r, box);
  } catch (e) { box.innerHTML = `<span class="muted">${esc(e.message)}</span>`; }
}
function renderPreview(r, box) {
  const head = `<div class="batch-count">影响 <b>${r.count}</b> 笔${r.skipped ? ` · ${r.skipped} 笔已是目标值` : ''}</div>`;
  if (!r.preview || !r.preview.length) { box.innerHTML = head + '<span class="muted">没有需要改动的内容</span>'; return; }
  box.innerHTML = head + r.preview.map(p => `
    <div class="prev-item">
      <div class="prev-at">${esc(p.at)}</div>
      ${p.fields.map(f => `<div class="prev-diff"><span class="pf">${esc(f.field)}</span><s>${f.from ? esc(f.from) : '（空）'}</s><i>→</i><b>${f.to ? esc(f.to) : '（空）'}</b></div>`).join('')}
    </div>`).join('')
    + (r.count > r.preview.length ? `<div class="muted">其余 ${r.count - r.preview.length} 笔同规则</div>` : '');
}
$('#btnBatchCancel').onclick = () => $('#batchModal').classList.add('hidden');
$('#batchModal').addEventListener('click', e => { if (e.target.id === 'batchModal') $('#batchModal').classList.add('hidden'); });
$('#btnBatchSave').onclick = async () => {
  const patch = readPatch();
  if (!Object.keys(patch).length) return toast('未勾选要修改的字段', 'error');
  try {
    const r = await api('/api/batch/edit', { method: 'POST', body: JSON.stringify({ ids: batchRows.map(t => t.id), patch }) });
    $('#batchModal').classList.add('hidden');
    $('#drillModal').classList.add('hidden');
    await refresh();
    toastUndo(`已批量修改 ${r.count} 笔${r.skipped ? `（${r.skipped} 笔无需改动）` : ''}`, r.opId);
  } catch (e) { toast(e.message, 'error'); }
};

async function batchHide(rows) {
  if (!rows.length) return toast('未选中任何记录', 'error');
  if (!await askConfirm(`隐藏选中的 ${rows.length} 笔？\n来自文件的记录只是被隐藏，可在左栏或撤销里恢复。`,
    { danger: true, okText: '隐藏' })) return;
  try {
    const r = await api('/api/batch/hide', { method: 'POST', body: JSON.stringify({ ids: rows.map(t => t.id) }) });
    $('#drillModal').classList.add('hidden');
    await refresh();
    toastUndo(`已隐藏 ${r.count} 笔`, r.opId);
  } catch (e) { toast(e.message, 'error'); }
}

// 复核出队：人的决定按 rawId 存在内核另一层，确认后既退出待复核筛选，也解除去重的弱通道限制
async function doReview(rows, reviewState) {
  if (!rows.length) return toast('未选中任何记录', 'error');
  try {
    const r = await api('/api/batch/review', {
      method: 'POST',
      body: JSON.stringify({ ids: rows.map(t => t.id), reviewState }),
    });
    await refresh();
    toastUndo(`${reviewState === 'confirmed' ? '已确认复核' : '已退回待复核'} ${r.count} 笔`, r.opId);
  } catch (e) { toast(e.message, 'error'); }
}

/* ---------- 可撤销提示：批量操作整组回滚，超时后仍可在账户设置里撤销 ---------- */
function toastUndo(msg, opId) {
  const t = document.createElement('div');
  t.className = 'toast success wide';
  const span = document.createElement('span');
  span.textContent = msg;
  const btn = document.createElement('button');
  btn.className = 'btn sm ghost';
  btn.textContent = '撤销';
  btn.onclick = () => undoOp(opId);
  t.append(span, btn);
  $('#toasts').appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 9000);
}
async function undoOp(opId) {
  if (!await askConfirm('撤销这一组批量操作？改动前的字段值会原样恢复。', { okText: '撤销' })) return;
  try {
    const r = await api(`/api/ops/${opId}/undo`, { method: 'POST', body: '{}' });
    toast(`已撤销：${r.label}（${r.undone} 笔）`, 'success');
    await refresh();
  } catch (e) { toast(e.message, 'error'); }
}
function renderOpsCard() {
  const list = stateInfo.ops || [];
  const box = $('#opsList');
  if (!box) return;
  if (!list.length) { box.innerHTML = '<span class="muted">暂无可撤销的批量操作</span>'; return; }
  box.innerHTML = list.map(o => `
    <div class="ops-row">
      <span class="ops-label" title="${esc(o.label)}">${esc(o.label)}</span>
      <span class="muted">${new Date(o.at).toLocaleString('zh-CN')}</span>
      <button class="btn sm ghost" data-op="${esc(o.id)}">撤销</button>
    </div>`).join('');
  box.querySelectorAll('button').forEach(b => { b.onclick = () => undoOp(b.dataset.op); });
}

/* 记录在去重合并结果里的身份会随编辑变化（id 含内容哈希），用组成员集合把它对回新记录 */
function groupKeyOf(t) {
  return t.rawIds && t.rawIds.length ? t.rawIds.slice().sort().join(',') : (t.rawId || t.id);
}
function syncDrillWithState() {
  if (!drillScope || $('#drillModal').classList.contains('hidden')) return;
  const byGroup = new Map(txns.map(t => [groupKeyOf(t), t]));
  const idMap = new Map();
  const rows = [];
  for (const old of drillScope.rows) {
    const fresh = byGroup.get(groupKeyOf(old));
    if (!fresh) continue;
    idMap.set(old.id, fresh.id);
    rows.push(fresh);
  }
  drillScope = { ...drillScope, rows, sub: drillScope.sub.replace(/· \d+ 笔$/, `· ${rows.length} 笔`) };
  const keep = [];
  for (const id of drillSel) if (idMap.has(id)) keep.push(idMap.get(id));
  drillSel.clear();
  for (const id of keep) drillSel.add(id);
  renderDrill();
}

/* ---------- 卡片编辑弹窗 ---------- */
let editingId = null;
// 编辑器里的宽度状态：和卡片头、整理卡片用的是同一个下拉小选单
let editWmode = 'wide';
// 窄屏档里下拉显示的是「生效状态」（恒为占整行、另两档变灰），但写回的得是这张卡自己的偏好——
// 转回宽屏不该发现原来的档位被一次保存抹掉了
let editWmodeStored = 'wide';
let editSkel = false;   // 正在编辑的是骨架卡（总览/交易明细）：宽度固定占整行
function renderEditWidth() {
  const sel = $('#pWidth');
  const locked = isNarrowTier() || editSkel;
  sel.innerHTML = widthModeOptions(editWmode, locked);
  sel.value = editWmode;
  sel.title = widthModeTitle(editWmode, editSkel ? { skeleton: true } : null);
  $('#pWidthDesc').textContent = WIDTH_MODE_DESC[editWmode];
}
// 编辑器里的下拉只反映生效状态：窄屏档 / 骨架卡里另外两档是变灰的，程序化改动也不许把它显示成「收缩」
$('#pWidth').onchange = e => { editWmode = (isNarrowTier() || editSkel) ? 'full' : e.target.value; renderEditWidth(); };

function openModal(panel) {
  editingId = panel ? panel.id : null;
  $('#modalTitle').textContent = panel ? '编辑卡片' : '添加卡片';
  $('#pTitle').value = (panel && panel.title) || '';
  $('#pType').value = (panel && panel.type) || 'line';
  $('#pDimension').value = (panel && panel.dimension) || 'month';
  $('#pMetric').value = (panel && panel.metric) || 'expense';
  $('#pTopN').value = (panel && panel.topN) || 10;
  editSkel = panel ? isSkeleton(panel) : false;
  editWmode = widthMode(panel);
  editWmodeStored = panel ? storedWidthMode(panel) : 'wide';
  renderEditWidth();
  $('#pKeyword').value = (panel && panel.keyword) || '';
  $('#pFrom').value = (panel && panel.from) || '';
  $('#pTo').value = (panel && panel.to) || '';
  updateDimRows();
  showWindow('#modal');
}
function updateDimRows() {
  const t = $('#pType').value;
  const needDim = !['stats', 'table'].includes(t);
  document.querySelectorAll('.dim-row').forEach(el => el.style.display = needDim ? 'block' : 'none');
  if (needDim) applyViewCaps();
  updateDateRow();
}

// 说明行：讲清这个视图实际怎么分类
function setDimNote(sel, text) {
  const el = $(sel);
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

// 按视图能力表收拾编辑卡片里的三个控件：无效选项置灰；整组无效就禁用控件，换成一句说明
function applyViewCaps() {
  const t = $('#pType').value;
  const caps = VIEW_CAPS[t] || { dims: ALL_DIMS, metrics: ALL_METRICS };
  // 统计维度
  const dimSel = $('#pDimension');
  for (const o of dimSel.options) o.disabled = !caps.dims.includes(o.value);
  const dimOk = caps.dims.length > 0;
  dimSel.disabled = !dimOk;
  // 当前值这张图已经不认了，就换成它实际采用的那个：下拉停在一个假的选项上更糟
  if (!caps.dims.includes(dimSel.value)) dimSel.value = caps.dimValue || caps.dims[0] || dimSel.value;
  setDimNote('#pDimensionNote', caps.dimNote || '');
  // 统计指标
  const mSel = $('#pMetric');
  for (const o of mSel.options) o.disabled = !caps.metrics.includes(o.value);
  const mOk = caps.metrics.length > 0;
  mSel.disabled = !mOk;
  if (!caps.metrics.includes(mSel.value)) mSel.value = caps.metrics[0] || mSel.value;
  setDimNote('#pMetricNote', caps.metricNote || '');
  // TopN：只有饼图、排行、堆叠柱真的截断条目
  const nInp = $('#pTopN');
  nInp.disabled = !caps.topN;
  $('#pTopNLabel').textContent = caps.topNLabel || '显示条数 TopN';
  setDimNote('#pTopNNote', caps.topN ? '' : '这个视图不限制条目数量，TopN 不适用。');
}
// 日期范围只对「时间轴视图」有意义：横轴是时间（按月 / 按日，或日历 / 堆叠这类天生时间轴）时才可限定区间
function updateDateRow() {
  const show = isTimeAxis({ type: $('#pType').value, dimension: $('#pDimension').value });
  $('#dateRow').style.display = show ? 'grid' : 'none';
}
$('#pType').addEventListener('change', updateDimRows);
$('#pDimension').addEventListener('change', updateDateRow);
$('#btnAddPanel').onclick = () => openModal(null);
let organizeAfterEdit = false;   // 从「整理卡片」进入编辑器时，关掉编辑器要回到整理卡片
function closeEditor() {
  $('#modal').classList.add('hidden');
  if (organizeAfterEdit) { organizeAfterEdit = false; openOrganize(); }
}
$('#btnModalCancel').onclick = closeEditor;
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeEditor(); });
$('#btnModalSave').onclick = async () => {
  const skel = editingId ? isSkeleton(layout.find(p => p.id === editingId)) : false;
  const timeAxis = isTimeAxis({ type: $('#pType').value, dimension: $('#pDimension').value });
  const panel = {
    id: editingId || uid(),
    title: $('#pTitle').value.trim(),
    type: $('#pType').value,
    dimension: $('#pDimension').value,
    metric: $('#pMetric').value,
    topN: parseInt($('#pTopN').value, 10) || 10,
    wmode: (skel || isNarrowTier()) ? 'full' : editWmode,
    keyword: $('#pKeyword').value.trim(),
    // 日期范围只对时间轴视图生效；非时间轴视图存空，避免残留区间误过滤掉数据
    from: timeAxis ? ($('#pFrom').value || '') : '',
    to: timeAxis ? ($('#pTo').value || '') : '',
  };
  if (editingId) {
    const i = layout.findIndex(p => p.id === editingId);
    const old = layout[i];
    if (old) panel.skeleton = old.skeleton;   // 骨架标记（不可删除）不能被编辑丢掉
    if (i >= 0) layout[i] = panel;
  } else {
    layout.push(panel);
  }
  await saveLayout();
  $('#modal').classList.add('hidden');
  renderAll();
  if (organizeAfterEdit) { organizeAfterEdit = false; openOrganize(); }
  toast('卡片已保存', 'success');
};

/* ---------- 整理卡片 ---------- */
// 卡片的顺序、实测最小宽度、宽度状态集中在这里调；卡片头部的宽度下拉也能就地改
function openOrganize() { renderOrganize(); showWindow('#organizeModal'); }
function closeOrganize() { $('#organizeModal').classList.add('hidden'); }
function renderOrganize() {
  const list = $('#organizeList');
  list.innerHTML = '';
  if (!layout.length) {
    list.innerHTML = '<li class="muted">还没有卡片，先添加一张</li>';
    return;
  }
  for (const panel of layout) {
    const title = panel.title || autoTitle(panel);
    const li = document.createElement('li');
    li.className = 'organize-item';
    li.draggable = true;
    li.dataset.id = panel.id;
    // 一块 = 一张卡片：上行说清是哪张卡片（卡片名 + 视图种类），下行才是它的控制项
    li.innerHTML = `
      <div class="organize-head">
        <span class="organize-grip" title="拖动排序">⠿</span>
        <span class="organize-title" title="${esc(title)}">${esc(title)}</span>
        <span class="organize-kind">${esc(TYPE_TAGS[panel.type] || '')}</span>
        <button class="btn sm organize-menu" title="卡片操作">⋯</button>
      </div>
      <div class="organize-controls">
        <span class="organize-mwval" title="卡片的最小宽度按内容实测得出">实测最小宽度 ${organizeWidthText(panel)}</span>
        ${widthModeHtml(panel, 'sm')}
        ${isSkeleton(panel) ? '<span class="organize-skeleton">不可删除</span>' : ''}
      </div>`;
    const menuBtn = li.querySelector('.organize-menu');
    menuBtn.onclick = e => {
      e.stopPropagation();
      openMenu(menuBtn, organizeMenuItems(panel), 'organize:' + panel.id);
    };
    list.appendChild(li);
  }
}
function organizeMenuItems(panel) {
  const items = [{ label: '✎ 编辑卡片', act: () => { organizeAfterEdit = true; closeOrganize(); openModal(panel); } }];
  if (!isSkeleton(panel)) items.push({ label: '✕ 删除卡片', danger: true, act: () => { removePanel(panel.id); renderOrganize(); } });
  return items;
}
function organizeWidthText(panel) {
  try {
    return panelWidth(panel, applyFilters(panel)) + 'px';
  } catch (e) {
    return '—';
  }
}
$('#btnOrganize').onclick = () => openOrganize();
$('#btnOrganizeClose').onclick = () => closeOrganize();
$('#btnOrganizeAdd').onclick = () => { organizeAfterEdit = true; closeOrganize(); openModal(null); };
$('#btnOrganizeReset').onclick = async () => {
  layout = normalizeLayout(defaultLayout());
  await saveLayout();
  renderAll(); renderOrganize();
  toast('已恢复默认布局', 'success');
};
$('#organizeModal').addEventListener('click', e => { if (e.target.id === 'organizeModal') closeOrganize(); });
$('#organizeList').addEventListener('click', e => {
  // 编辑/删除都收进每张卡片右上角的「⋯」菜单，这里只负责别让点击冒泡到弹窗背景
  if (e.target.closest('.organize-menu')) e.stopPropagation();
});
// 宽度状态就地改：下拉选完立刻写到看板卡片上，再重刷列表把这一行的提示同步过来
$('#organizeList').addEventListener('change', e => {
  const sel = e.target.closest('.width-select');
  if (!sel) return;
  const li = sel.closest('li');
  const panel = li && layout.find(p => p.id === li.dataset.id);
  if (!panel) return;
  setWidthMode(panel, sel.value);
  renderOrganize();
});
let organizeDragId = null;
$('#organizeList').addEventListener('dragstart', e => {
  const li = e.target.closest('li');
  if (!li) return;
  organizeDragId = li.dataset.id;
  e.dataTransfer.setData('text/plain', organizeDragId);
  e.dataTransfer.effectAllowed = 'move';
});
// 落在目标的上半边 = 插到它前面，下半边 = 插到它后面（只调前后顺序）
$('#organizeList').addEventListener('dragover', e => {
  e.preventDefault();
  const li = e.target.closest('li');
  if (!li) return;
  const r = li.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  li.classList.toggle('drop-after', after);
  li.classList.toggle('drop-before', !after);
});
$('#organizeList').addEventListener('dragleave', e => {
  const li = e.target.closest('li');
  if (li && !li.contains(e.relatedTarget)) li.classList.remove('drop-before', 'drop-after');
});
$('#organizeList').addEventListener('drop', e => {
  e.preventDefault();
  const li = e.target.closest('li');
  const after = li && li.classList.contains('drop-after');
  document.querySelectorAll('#organizeList .drop-before, #organizeList .drop-after')
    .forEach(el => el.classList.remove('drop-before', 'drop-after'));
  const srcId = organizeDragId;
  organizeDragId = null;
  if (!li || !srcId || li.dataset.id === srcId) return;
  movePanelBefore(srcId, li.dataset.id, after);
  renderOrganize();
});

/* ---------- 文件夹与扫描 ---------- */
async function addFolders(paths) {
  for (const p of paths) {
    try { await api('/api/folders', { method: 'POST', body: JSON.stringify({ path: p }) }); }
    catch (e) { toast(e.message, 'error'); }
  }
  await refresh();
}
$('#btnAddFolder').onclick = async () => {
  const input = $('#folderInput');
  const p = input.value.trim();
  if (!p) return;
  try {
    if (stateInfo.caps && stateInfo.caps.typedPathNeedsDialog) {
      const kernel = await getKernel();
      const picked = await kernel.pickFolder(p);
      if (!picked) return;
      await addFolders([picked]);
    } else {
      await addFolders([p]);
    }
    input.value = '';
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'error');
  }
};
$('#folderInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btnAddFolder').click(); });
// 选取文件夹：桌面壳用原生对话框，直连内核的浏览器用 File System Access 选择器，
// 两者都由宿主的 pickFolder 提供；没有这个能力的宿主（Express/Node）只留手敲路径
async function pickFolders() {
  const kernel = await getKernel();
  if (!kernel.pickFolder) throw new Error('本端请在上方输入文件夹路径');
  const label = await kernel.pickFolder();
  return label ? [label] : [];
}
$('#btnBrowse').onclick = async () => {
  try {
    const paths = await pickFolders();
    if (paths && paths.length) {
      await addFolders(paths);
      toast(`已添加 ${paths.length} 个文件夹`, 'success');
    }
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'error');
  }
};
/* OCR 视觉通道的进度与取消：扫描和单文件导入共用一条进度带、同一个取消控制器。
   引擎是全端单例，两路同时跑会互相搅进度，所以也是单飞的 */
let ocrCtl = null;
function ocrProgress(show, text) {
  const box = $('#ocrProgress');
  if (!box) return;
  box.classList.toggle('hidden', !show);
  if (text != null) $('#ocrProgressText').textContent = text;
}
// 进度带上的说法按通道分：PDF 是一页一页地过，照片一次就是一张，写「第 1/1 页」是假装有页
const ocrProgressLabel = p => p.kind === 'image'
  ? `OCR 识别照片 · ${p.file}`
  : `OCR 第 ${p.index + 1}/${p.total} 页 · ${p.file}`;
$('#btnOcrCancel').onclick = () => { if (ocrCtl) ocrCtl.abort(); };

$('#btnScan').onclick = async () => {
  if (ocrCtl) return;
  const btn = $('#btnScan');
  ocrCtl = new AbortController();
  btn.classList.add('loading'); btn.textContent = ' 扫描中…';
  try {
    const r = await api('/api/scan', { method: 'POST', body: '{}', ocrCtx: {
      signal: ocrCtl.signal,
      onProgress: p => ocrProgress(true, ocrProgressLabel(p)),
    } });
    await refresh();
    const errMsg = r.errors && r.errors.length ? `（${r.errors.length} 个文件解析失败）` : '';
    const warnMsg = warnPhrase(fileWarnCounts(r.fileReports), '见账户设置');
    toast(`扫描完成：${r.files} 个账单文件，原始 ${r.rawCount} 行 → 去重后 ${r.mergedCount} 笔${errMsg}${warnMsg}${reviewHint()}`,
      (r.errors && r.errors.length) || warnMsg ? 'error' : 'success');
  } catch (e) {
    if (e.name === 'AbortError') toast('已取消扫描');
    else toast(e.message, 'error');
  } finally {
    ocrProgress(false);
    ocrCtl = null;
    btn.classList.remove('loading'); btn.textContent = '⟳ 重新扫描';
  }
};
async function importBill(file) {
  if (ocrCtl) return;
  const btn = $('#btnImportFile');
  btn.disabled = true;
  btn.classList.add('loading');
  btn.textContent = '导入中…';
  ocrCtl = new AbortController();
  try {
    const kernel = await getKernel();
    let unit;
    if (file) {
      const { MAX_FILE_SIZE } = await import('../core/scan.js');
      if (file.size > MAX_FILE_SIZE) throw new Error('账单文件不能超过 200 MB');
      unit = { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
    } else {
      unit = await kernel.pickFile();
    }
    if (!unit) { toast('已取消导入'); return; }
    const r = await kernel.importFile(unit, { ocr: {
      signal: ocrCtl.signal,
      onProgress: p => ocrProgress(true, ocrProgressLabel(p)),
    } });
    await refresh();
    if (r.duplicate) { toast('该文件已导入，未重复添加'); return; }
    const warnings = (r.errors || []).map(e => `${e.file}：${e.error}`);
    const note = warnPhrase(fileWarnCounts(r.fileReports), '见下方');
    toast(`导入完成：${r.files} 个账单文件，原始 ${r.rawCount} 行 → 账本共 ${r.mergedCount} 笔${note}${reviewHint()}`, warnings.length || note ? 'error' : 'success');
    if (warnings.length) toast(warnings.join('；'), 'error');
  } catch (e) {
    if (e.name === 'AbortError') toast('已取消导入');
    else toast(e.message, 'error');
  } finally {
    ocrProgress(false);
    ocrCtl = null;
    btn.classList.remove('loading');
    btn.textContent = '选择账单文件或照片…';
    $('#billFileInput').value = '';
    renderImportControls();
  }
}
$('#btnImportFile').onclick = () => {
  if (stateInfo.caps && stateInfo.caps.nativeFilePick) importBill();
  else $('#billFileInput').click();
};
$('#billFileInput').onchange = e => {
  const file = e.target.files[0];
  if (file) importBill(file);
};
async function exportCsv() {
  toast('正在导出合并账本 CSV…');
  try {
    const kernel = await getKernel();
    const done = await saveFile('merged-transactions.csv', await kernel.exportCsv(), 'text/csv;charset=utf-8');
    if (done) toast(`CSV ${done}`, 'success');
    else toast('已取消导出');
  } catch (e) { toast(e.message, 'error'); }
}
$('#btnExport').onclick = exportCsv;
$('#btnExportCsv').onclick = exportCsv;
$('#btnClearHidden').onclick = async () => {
  await api('/api/hidden/clear', { method: 'POST', body: '{}' });
  toast('已恢复全部隐藏记录', 'success');
  await refresh();
};

/* ---------- 全局筛选 ---------- */
// 下拉只挂 input 会被漏掉：WebKit（iOS WKWebView / Safari）在 <select> 上只发 change 不发 input，
// 于是「选了就没事发生」。两个都听，值没变就不重画——一次操作 input+change 会连发两次。
const filterInputs = { fFrom: 'from', fTo: 'to', fKeyword: 'keyword', fDirection: 'direction', fReview: 'review', fDedup: 'dedup' };
for (const [id, key] of Object.entries(filterInputs)) {
  const commit = e => {
    const v = e.target.value;
    if (filters[key] === v) return;
    filters[key] = v;
    renderFilterTiers();
    renderAll();
  };
  const el = $(`#${id}`);
  el.addEventListener('input', commit);
  el.addEventListener('change', commit);
}
$('#fIncludeExcluded').addEventListener('change', e => { filters.includeExcluded = e.target.checked; renderAll(); });
$('#btnOnlyPending').onclick = () => {
  filters.review = 'pending';
  $('#fReview').value = 'pending';
  renderFilterTiers();
  renderAll();
};

/* ---------- 账户设置 ---------- */
function openSettings(focusImport) {
  showWindow('#settingsModal');
  if (focusImport) {
    const box = $('#importStatus');
    if (!box.classList.contains('hidden')) box.scrollIntoView({ block: 'nearest' });
    else (stateInfo.caps && stateInfo.caps.typedPath ? $('#folderInput') : $('#btnImportFile')).focus();
  } else (stateInfo.caps && stateInfo.caps.typedPath ? $('#folderInput') : $('#btnImportFile')).focus();
}
$('#tbSettings').onclick = () => openSettings(false);
$('#parseWarn').onclick = () => openSettings(true);
$('#btnSettingsClose').onclick = () => $('#settingsModal').classList.add('hidden');
$('#settingsModal').addEventListener('click', e => { if (e.target === e.currentTarget) $('#settingsModal').classList.add('hidden'); });

/* ---------- 分享协作 ---------- */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板', 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('已复制到剪贴板', 'success'); }
    catch { toast('复制失败，请手动选择复制', 'error'); }
    ta.remove();
  }
}
$('#btnShare').onclick = async () => {
  showWindow('#shareModal');
  try {
    const s = await api('/api/share');
    // 这一端没有 Web 服务时（桌面版直连内核）不显示网址，改说清能用的那条路
    const has = !!(s && s.port);
    $('#shareLan').classList.toggle('hidden', !has);
    // 没有可分享网址时，那条说明收在叹号里；地址可用时不显示这个叹号
    $('#shareLanOff').classList.toggle('hidden', has);
    $('#shareLanInfo').classList.toggle('hidden', !has);
    if (has) $('#shareUrl').textContent = `http://${(s.ips && s.ips[0]) || 'localhost'}:${s.port}`;
  } catch {
    $('#shareLan').classList.remove('hidden');
    $('#shareLanOff').classList.add('hidden');
    $('#shareLanInfo').classList.add('hidden');
    $('#shareUrl').textContent = location.origin;
  }
  const inc = txns.filter(t => t.direction === 'income').reduce((s, t) => s + t.amount, 0);
  const exp = txns.filter(t => t.direction === 'expense').reduce((s, t) => s + t.amount, 0);
  const dates = txns.map(t => t.date).sort();
  $('#shareSummary').textContent = txns.length
    ? `${dates[0].slice(0, 10)} ~ ${dates[dates.length - 1].slice(0, 10)} · 共 ${txns.length} 笔 · 收入 ¥${fmt(inc)} · 支出 ¥${fmt(exp)} · 结余 ¥${fmt(inc - exp)}`
    : '暂无账本数据';
};
$('#btnCopyUrl').onclick = () => copyText($('#shareUrl').textContent);
$('#btnCopySummary').onclick = () => copyText($('#shareSummary').textContent);
$('#btnSnapshot').onclick = async () => {
  const btn = $('#btnSnapshot'), hint = $('#snapHint');
  btn.disabled = true;
  hint.textContent = '正在生成快照…';
  try {
    const kernel = await getKernel();
    const html = await kernel.snapshot({ layout, theme: document.body.dataset.theme || 'light', scale: scaleNow });
    const d = new Date(), p = n => String(n).padStart(2, '0');
    const name = `记账看板快照-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.html`;
    const where = await saveFile(name, html, 'text/html;charset=utf-8');
    const size = `${(new Blob([html]).size / 1048576).toFixed(1)} MB`;
    if (!where) { hint.textContent = `已取消保存 · ${size}`; return; }
    hint.textContent = `${where} · ${size}`;
    toast('快照已生成，发送该 .html 文件即可分享看板', 'success');
  } catch (e) {
    hint.textContent = '';
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
};
$('#btnShareClose').onclick = () => $('#shareModal').classList.add('hidden');
$('#shareModal').addEventListener('click', e => { if (e.target === e.currentTarget) $('#shareModal').classList.add('hidden'); });

window.addEventListener('resize', () => charts.forEach(c => c.resize()));
// 自绘下拉：页面上已有的 select 全部接上（含渲染时现生成的宽度下拉）
bindSelectsIn(document.body);
new MutationObserver(muts => {
  for (const m of muts) for (const n of m.addedNodes) bindSelectsIn(n);
}).observe(document.body, { childList: true, subtree: true });
// 换梯度的那一刻整套卡片要重排：卡片内部布局与实测最小宽度都是按梯度算的，
// 不重排就还留着上一档的宽度与选项（实测缓存也会跟着换档清掉）
function onTierChange() {
  if (!applyTier()) return;
  renderAll();
  renderStorageHint();   // 侧栏底部写着当前梯度，换档就得跟着换
  $('#scaleSelect').title = scaleTitle(scaleNow);   // 提示条里也带着梯度名
  // 开着的弹窗里宽度控件也得立刻跟着变灰/变文案，不该等用户重开一次
  if (!$('#modal').classList.contains('hidden')) {
    editWmode = widthMode(layout.find(x => x.id === editingId));
    renderEditWidth();
  }
  if (!$('#organizeModal').classList.contains('hidden')) renderOrganize();
}
window.addEventListener('resize', onTierChange);
window.addEventListener('orientationchange', onTierChange);
// 隐藏页面中初始化时容器尺寸为 0，切回前台后补一次 resize
document.addEventListener('visibilitychange', () => { if (!document.hidden) charts.forEach(c => c.resize()); });
refresh().catch(e => {
  // 启动失败（内核建不起来 / 账本读坏）要在看板上留下长期可见的原因，而不是一闪而过的 toast
  $('#scanSummary').innerHTML = `<span style="color:var(--expense);font-weight:600">${esc(e.message)}</span>`;
  toast(e.message, 'error');
});

/* ---------- 测试桥 ----------
   发布物里的 app.js 是一个 IIFE（见 vite.config.js 的 lib build），里面的量都不落到全局上；
   而 tests/tools/layout-probe.mjs 那批几何探针必须在无头 Chrome、模拟器和真机上是同一份——
   各写一份的话，桌面改了布局规则，移动端那份还在按老规矩报「通过」，移动端就成了摆设。
   所以这里只交出探针要读的纯函数与配置：不给数据、不给写操作，
   layout 会被整体重指（见 loadLayout），所以用 getter 保持读到的是当前那一份。 */
window.__pfProbe = {
  get layout() { return layout; },
  tierProfile, chartBadness, panelWidth, panelClass, panelMh, widthModeHtml,
  getProbeHost, renderers, applyFilters, MW_PROBE, mwCache,
  // 显示大小那一轴：探针要读到当前档位、量到真实乘数，还要能程序化换档（tier-ui 的 5×3 网格）
  SCALE_MODES, uiScale, uiPx, setScale, defaultScale,
  get scaleNow() { return scaleNow; },
};
