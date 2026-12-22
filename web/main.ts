// 启动：把各模块的接线跑起来，发布测试桥，处理窗口梯度变化与首屏刷新。
import { $ } from './state.js';
import {
  layout,
  filters,
  charts,
  txns,
  stateInfo,
  rulesState,
  fieldsState,
  panelCtx,
  setLayout,
  setCharts,
  setTxns,
  setStateInfo,
  setRulesState,
  setFieldsState,
} from './state.js';
import { esc, toast } from './dom.js';
import { refresh } from './kernel.js';
import {
  applyTier,
  tierProfile,
  tierNow,
  uiScale,
  uiPx,
  setScale,
  defaultScale,
  SCALE_MODES,
  scaleNow,
  widthModeHtml,
  scaleTitle,
} from './layout.js';
import { renderAll, renderers } from './panels.js';
import { renderStorageHint, renderFilterTiers } from './settings.js';
import { applyFilters } from './filters.js';
import { renderOrganize, syncEditorWidth } from './modals.js';
import {
  chartBadness,
  getProbeHost,
  panelClass,
  panelMh,
  panelWidth,
  measureMinWidth,
  probeBadness,
  MW_PROBE,
  mwCache,
} from './measure.js';
import './share.js';
// 无头验证脚本（tests/tools/*.mjs）用页面全局调用内部函数：打包成 IIFE 之前这些是全局函数，
// 打包之后必须显式发布。这里按模块命名空间铺出去，且用 getter 读活值（命名空间是活视图）。
import * as layoutApi from './layout.js';
import * as measureApi from './measure.js';
import * as panelsApi from './panels.js';
import * as filtersApi from './filters.js';
import * as modalsApi from './modals.js';
import * as menusApi from './menus.js';
import * as settingsApi from './settings.js';
import * as tableApi from './table.js';
import * as chartsApi from './charts.js';
import * as stateApi from './state.js';
import * as domApi from './dom.js';
import * as kernelApi from './kernel.js';
import * as shareApi from './share.js';
import * as themeApi from './theme.js';
/* ---------- 全局筛选 ---------- */
// 下拉只挂 input 会被漏掉：WebKit（iOS WKWebView / Safari）在 <select> 上只发 change 不发 input，
// 于是「选了就没事发生」。两个都听，值没变就不重画——一次操作 input+change 会连发两次。
const filterInputs = {
  fFrom: 'from',
  fTo: 'to',
  fKeyword: 'keyword',
  fDirection: 'direction',
  fReview: 'review',
  fDedup: 'dedup',
};
let kwTimer = 0;
const applyFilter = (key, v) => {
  if (filters[key] === v) return;
  filters[key] = v;
  renderFilterTiers();
  renderAll();
};
for (const [id, key] of Object.entries(filterInputs)) {
  const commit = e => {
    const v = e.target.value;
    if (key === 'keyword') {
      // 关键字是逐字输入的：每敲一个字都整盘重画 + 重测所有卡片宽度，等于按键盘节奏跑本地机上最贵的活
      clearTimeout(kwTimer);
      kwTimer = setTimeout(() => applyFilter(key, v), 220);
      return;
    }
    applyFilter(key, v);
  };
  const el = $(`#${id}`);
  el.addEventListener('input', commit);
  el.addEventListener('change', commit);
}
$('#fIncludeExcluded').addEventListener('change', e => {
  filters.includeExcluded = e.target.checked;
  renderAll();
});
$('#btnOnlyPending').onclick = () => {
  filters.review = 'pending';
  $('#fReview').value = 'pending';
  renderFilterTiers();
  renderAll();
};

// 隐藏页面中初始化时容器尺寸为 0，切回前台后补一次重排（与 resize 走同一趟）
window.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleLayout();
});
// 下拉一律用原生 <select>：系统选择器在移动端更好用，无障碍语义也由浏览器提供。
// （旧版自绘面板拦掉了 mousedown，触屏上没有系统滚轮、键盘与读屏也都拿不到选项。）
/* 尺寸变化只跑一趟：同一帧里 window 的 resize、orientationchange 与容器 ResizeObserver
   会各报一到多次（拖一次窗口，一帧能收到好几个 resize）。以前是「一个 resize 监听给所有图各
   resize 一遍 + 另一个 resize 监听判梯度 + ResizeObserver 再判一次」，同一帧白跑两三遍；
   现在三条来路统一排进一个 rAF，一帧只跑一趟：
     · 换档 → 整盘重画一次（卡片内部布局、实测宽度、画布尺寸都按新档重建，不必先 resize 旧图）
     · 没换档 → 只把每张图的尺寸重算一次（卡片宽度由 CSS 跟着走，图的坐标系得跟着改）
   五档没变时不做全量重绘这一条是一直就有的判断（applyTier 返回是否真的换档），
   现在被收进了同一趟里，且不再和「先 resize 再看要不要重画」互相抢。 */
function relayout() {
  if (applyTier()) {
    renderAll();
    renderStorageHint(); // 侧栏底部写着当前梯度，换档就得跟着换
    $('#scaleSelect').title = scaleTitle(scaleNow); // 提示条里也带着梯度名
    // 开着的弹窗里宽度控件也得立刻跟着变灰/变文案，不该等用户重开一次
    if (!$('#modal').classList.contains('hidden')) syncEditorWidth();
    if (!$('#organizeModal').classList.contains('hidden')) renderOrganize();
    return;
  }
  for (const c of charts) {
    try {
      c.resize && c.resize();
    } catch {
      /* 图表刚被重建时可能已 dispose，跳过 */
    }
  }
}
let layoutRaf = 0;
function scheduleLayout() {
  if (layoutRaf) return;
  layoutRaf = requestAnimationFrame(() => {
    layoutRaf = 0;
    relayout();
  });
}
window.addEventListener('resize', scheduleLayout);
window.addEventListener('orientationchange', scheduleLayout);
// 容器自己变了（侧栏展开/收起、嵌进别的容器、宽度锁）也要重排：
// 只监听窗口的话，窗口没变而看板可用宽度变了，卡片就停在上一档的尺寸上
if (window.ResizeObserver) {
  new ResizeObserver(scheduleLayout).observe(document.querySelector('main') || document.body);
}
refresh().catch(e => {
  // 启动失败（内核建不起来 / 账本读坏）要在看板上留下长期可见的原因，而不是一闪而过的 toast
  $('#scanSummary').innerHTML = `<span class="fatal-msg">${esc(e.message)}</span>`;
  toast(e.message, 'error');
});

/* ---------- 测试桥 ----------
   发布物里的 app.js 是一个 IIFE（见 vite.config.js 的 lib build），里面的量都不落到全局上；
   而 tests/tools/layout-probe.mjs 那批几何探针必须在无头 Chrome、模拟器和真机上是同一份——
   各写一份的话，桌面改了布局规则，移动端那份还在按老规矩报「通过」，移动端就成了摆设。
   所以这里只交出探针要读的纯函数与配置：不给数据、不给写操作，
   layout 会被整体重指（见 loadLayout），所以用 getter 保持读到的是当前那一份。 */
window.__pfProbe = {
  get layout() {
    return layout;
  },
  tierProfile,
  chartBadness,
  panelWidth,
  panelClass,
  panelMh,
  measureMinWidth,
  probeBadness,
  widthModeHtml,
  renderAll,
  getProbeHost,
  renderers,
  applyFilters,
  MW_PROBE,
  mwCache,
  // 显示大小那一轴：探针要读到当前档位、量到真实乘数，还要能程序化换档（tier-ui 的 5×3 网格）
  SCALE_MODES,
  uiScale,
  uiPx,
  setScale,
  defaultScale,
  get scaleNow() {
    return scaleNow;
  },
};
// 打包成 IIFE 之后，这些名字不再自动成为 window 上的全局函数；
// 而无头验证脚本（tests/tools/*.mjs）是按「页面全局」写的。这里把同一份桥显式铺到 window 上：
// 一份定义、两个入口（window.__pfProbe 给新脚本，裸名字给既有脚本），不再各自维护。
Object.assign(window, window.__pfProbe);
// 各模块导出的函数与状态，按命名空间铺到 window：既有验证脚本按裸名字调用，一份都不用改。
// 用 getter 而不是拷贝：模块里的 let 会变，拷贝会过期。
for (const ns of [
  stateApi,
  domApi,
  kernelApi,
  layoutApi,
  measureApi,
  panelsApi,
  filtersApi,
  modalsApi,
  menusApi,
  settingsApi,
  tableApi,
  chartsApi,
  shareApi,
  themeApi,
] as Array<Record<string, any>>) {
  for (const k of Object.keys(ns)) {
    if (k === 'default') continue;
    Object.defineProperty(window, k, { get: () => ns[k], configurable: true });
  }
}
// 模块状态整体换引用时，Object.assign 只会拷走「当时那一个」：必须用 getter 读活的值。
// 写入也要通：验证脚本与控制台会直接赋值（layout = [...]），没有 setter 就会被静默丢弃，
// 而且它写的是与内部同一个 setter，不会绕过状态层。
const LIVE: Array<[string, () => any, (v: any) => void]> = [
  ['layout', () => layout, setLayout],
  ['charts', () => charts, setCharts],
  ['txns', () => txns, setTxns],
  ['stateInfo', () => stateInfo, setStateInfo],
  ['rulesState', () => rulesState, setRulesState],
  ['fieldsState', () => fieldsState, setFieldsState],
  ['scaleNow', () => scaleNow, setScale],
  // 这两个是对象本身就地改，不需要整体替换
  ['filters', () => filters, () => {}],
  ['panelCtx', () => panelCtx, () => {}],
  ['tierNow', () => tierNow, () => {}],
];
for (const [k, get, set] of LIVE) Object.defineProperty(window, k, { get, set, configurable: true });
export {};
