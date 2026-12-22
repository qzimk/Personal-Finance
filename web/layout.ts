// 布局模型：窗口梯度、显示大小、卡片宽度三态、排序与落盘。
// 这些函数决定「卡片在哪一行、多宽」，但都不画内容。
import { $ } from './state.js';
import {
  SNAPSHOT,
  LAYOUT_KEY,
  WIDTH_MODES,
  WIDTH_MODE_LABEL,
  WIDTH_MODE_DESC,
  OLD_DEFAULT_ORDER,
  OLD_DEFAULT_TITLES,
  isSkeleton,
  layout,
  setLayout,
  normalizeLayout,
  defaultLayout,
  mwCache,
} from './state.js';
import { esc } from './dom.js';
import { persistUi } from './kernel.js';
import { renderAll } from './panels.js';
/* ---------- 窗口梯度 ----------
   看板内部只有五档布局：PC横 / 平板横 / 近似正方形 / 平板竖 / 手机竖。
   判据只看窗口宽度与宽高比，与机型无关；JS 算完写到 <html data-tier>，CSS 按同一套判据取样式。
   同一档里，卡片内部长什么样、实测最小宽度是多少，全都定死：
   换档才重算，不存在「这张卡片在这个窗口量一套、到那个窗口又一套」。
   这一层是必须的：卡片内部布局以前跟着视口走，而实测是在离屏探针里做的，
   探针与实卡片一旦落在不同的视口规则里，量出来的宽就跟实卡片不是一回事。 */
const TIERS = [
  { id: 'pc', label: 'PC横', cols: 4, narrow: false },
  { id: 'tablet-l', label: '平板横', cols: 4, narrow: false },
  { id: 'square', label: '近似正方形', cols: 2, narrow: false },
  { id: 'tablet-p', label: '平板竖', cols: 2, narrow: true },
  { id: 'phone', label: '手机竖', cols: 1, narrow: true },
];
/* 判据边界（视口宽高比 = innerWidth / innerHeight）：
   1.5（3:2）与以上进 PC 横，1.5~1.25（5:4）是平板横，1.25~0.83 算近似正方形，
   0.83~0.667（2:3）是平板竖，再窄才是手机竖。每一条边界对应的真机视口（iPad 各型号横竖、
   笔电、手机横竖、正好落在边界上的点）列在 tests/tools/layout-probe.mjs 的 BOUNDARIES 里，
   改这里就必须回去对那张表。
   · 为什么正方形/平板竖的分界是 0.83 而不是 5:4 竖过来的 0.8：iPad 9.7 竖屏视口 768×946 的
     比值是 0.81、iPad 10.2 竖屏 810×1080 是 0.80，都只差一点点——按 0.8 判它们会落到「近似正方形」，
     而那两台的观感与实际用法（2 列窄卡）都是平板竖。0.83 把这两台和 5:4 竖窗口（0.80）一起收进平板竖。
   · 为什么不是「屏幕比例」：iPad Safari 横屏时工具栏会吃掉一百多 px 高度，
     iPad Pro 11 的屏幕是 1.43、视口只剩 1.56，按屏幕判会把平板判成 PC；手机地址栏收起/展开也一样。
   · 短边 < 520 直接算手机竖：横过来的手机（844×390）宽高比 2.16，只看比例会一路判到平板横。
     真机上手机短边最大 430（iPhone 15 Pro Max），最小的平板短边 744（iPad mini），中间是空地。
   · PC 横再加一条 w >= 1280：iPad Air 横屏视口 1180×750 的比值已经 1.57，
     只按比值会把它算进 PC 横；而 PC 横与平板横都是 4 列不换行，差别只在名字，所以这条不苛求精确。 */
function tierOf(w, h) {
  const ar = h > 0 ? w / h : 1;
  if (Math.min(w, h) < 520) return 'phone';
  if (ar >= 1.5) return w >= 1280 ? 'pc' : 'tablet-l';
  if (ar > 1.25) return 'tablet-l';
  if (ar >= 0.83) return 'square';
  if (ar >= 2 / 3) return 'tablet-p';
  return 'phone';
}
function currentTier() {
  return tierOf(innerWidth, innerHeight);
}
function tierProfile(id: string = null) {
  return TIERS.find(t => t.id === (id || currentTier())) || TIERS[0];
}

// 窄档（平板竖 / 手机竖）一行放不下两张卡片，三档宽度在这里没有意义
function isNarrowTier() {
  return tierProfile().narrow;
}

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
    scaleRule.style.cssText =
      'position:fixed;top:-9999px;left:0;width:0;visibility:hidden;pointer-events:none;height:calc(100px * var(--ui-scale))';
    document.documentElement.appendChild(scaleRule);
  }
  const h = scaleRule.getBoundingClientRect().height;
  return h > 0 ? h / 100 : 1;
}
// 画布里的数不归 CSS 令牌管（ECharts / Chart.js / D3 都是 JS 给数），所以同样从这个乘数走
function uiPx(n) {
  return Math.round(n * uiScale());
}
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

// 显示大小与主题同一套两条腿：先按首屏缓存上色，refresh() 拿到账本后再以 state.ui.scale 为准。
// 缓存里没有（从没明确选过）就按宿主挑：窄屏给「中」，其余给「小」
let savedScale = '';
try {
  savedScale = localStorage.getItem(SCALE_KEY) || '';
} catch {}
setScale(SNAPSHOT ? SNAPSHOT.scale || '' : savedScale);
// 换档 = 换一套字与控件尺寸：要重画（每张卡片的实测宽度按「梯度 + 档位」分键，不重画就还留着旧档的宽），
// 也要落进账本。落盘走 persistUi，与布局同一个通道
$('#scaleSelect').addEventListener('change', async e => {
  setScale(e.target.value);
  if (!SNAPSHOT && !SCALE_MODES.includes(URL_SCALE)) {
    try {
      localStorage.setItem(SCALE_KEY, e.target.value);
    } catch {}
  }
  await persistUi({ scale: e.target.value });
  renderAll();
});

// 卡片自己存下来的宽度偏好（窄屏档 / 骨架卡强制的是生效值，不是用户的偏好）
function storedWidthMode(panel) {
  const m = panel && panel.wmode;
  return WIDTH_MODES.includes(m) ? m : 'wide';
}
// 宽度锁定：窄屏档（一行放不下两张）与骨架卡（总览 / 交易明细）都强制「占整行」、不可改。
// 骨架是看板的固定结构，宽度若随用户拖拽变化，看板骨架就会被拆散
function widthLocked(panel) {
  return isNarrowTier() || isSkeleton(panel);
}
function widthMode(panel) {
  return widthLocked(panel) ? 'full' : storedWidthMode(panel);
}
// 同一个门面的文案：卡片头、整理卡片、编辑器三处都用它
function widthModeTitle(mode, panel: any = null) {
  // 两个强制原因可以同时成立（窄档里的骨架卡）：都写出来，用户才知道是哪条规则在起作用
  const tags = [];
  if (isSkeleton(panel)) tags.push('骨架卡片固定占整行');
  if (isNarrowTier()) tags.push('窄屏档强制占整行');
  const forced = tags.length ? '｜' + tags.join('｜') : '';
  return `宽度状态：${WIDTH_MODE_LABEL[mode]}（${WIDTH_MODE_DESC[mode]}）｜窗口梯度：${tierProfile().label}${forced}`;
}
// 三个状态就是下拉的三个选项，选项顺序即卡片头里从左到右的语义强度；
// 被锁定时（窄屏档 / 骨架卡）另外两档不是"没有"，而是明确变灰——看得见当前只有一档可选，才知道不是控件坏了
function widthModeOptions(mode, locked: boolean = false) {
  return WIDTH_MODES.map(
    v =>
      `<option value="${v}"${v === mode ? ' selected' : ''}${locked && v !== 'full' ? ' disabled' : ''}>${WIDTH_MODE_LABEL[v]}</option>`,
  ).join('');
}
function widthModeHtml(panel, cls: string = '') {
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
  if (widthLocked(panel) && mode !== 'full') {
    renderAll();
    return;
  }
  panel.wmode = mode;
  // 先落盘再重画：重画要重新实测每张卡片的最小宽度，会占住主线程好几秒。
  // 落盘排在前面，「改完宽度立刻关窗口」才丢不了这一次改动
  await saveLayout();
  renderAll();
}

// 旧布局里的 span（比例跨度）、mwLevel（宽度档位）、wide（是否尽量宽）、pinned（整行且不可删）
// 全部废弃：宽度改成三态 wmode，不可删除改成 skeleton。老数据照读不误，迁移后不再写回旧字段。

// 布局的权威副本在账本里（state.ui.layout）：读取在 refresh() 里，写盘走 persistUi。
// 旧版存在 localStorage 的那份只为迁移存在——读到就并进账本，并成功后删掉旧键。
function readLegacyLayout() {
  let l = null;
  try {
    l = JSON.parse(localStorage.getItem(LAYOUT_KEY));
  } catch {}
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
  setLayout(normalizeLayout(migrateOrder(Array.isArray(list) && list.length ? list : defaultLayout())));
}
function saveLayout() {
  if (SNAPSHOT) return Promise.resolve();
  // 先复制一份再写：写还在路上时用户又改了卡片，落盘的就不该是半改完的状态
  return persistUi({ layout: JSON.parse(JSON.stringify(layout)) });
}
export {
  TIERS,
  tierOf,
  currentTier,
  tierProfile,
  isNarrowTier,
  tierNow,
  applyTier,
  SCALE_MODES,
  SCALE_LABEL,
  SCALE_DESC,
  SCALE_KEY,
  URL_SCALE,
  defaultScale,
  scaleNow,
  uiScale,
  uiPx,
  scaleTitle,
  applyScale,
  setScale,
  storedWidthMode,
  widthLocked,
  widthMode,
  widthModeTitle,
  widthModeOptions,
  widthModeHtml,
  setWidthMode,
  readLegacyLayout,
  migrateOrder,
  applyStoredLayout,
  saveLayout,
  WIDTH_MODE_DESC,
};
