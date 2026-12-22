// 内核接入层：httpKernel / localKernel 同名方法，前端只认方法名不拼 URL。
// 界面偏好（布局 / 主题 / 显示大小）走独立的 ui 通道，改视图不重写整个账本。
import {
  SNAPSHOT,
  LAYOUT_KEY,
  layout,
  stateInfo,
  setStateInfo,
  setTxns,
  setRulesState,
  setFieldsState,
} from './state.js';
import { toast } from './dom.js';
import { SCALE_MODES, URL_SCALE, applyStoredLayout, setScale, readLegacyLayout, scaleNow } from './layout.js';
import { setTheme, readLegacyTheme } from './theme.js';
import { renderAll } from './panels.js';
import { syncDrillWithState, renderOpsCard } from './modals.js';
import { renderFolders, renderImportControls, renderSummary, renderStorageHint, renderRulesCard } from './settings.js';
/* ---------- 内核接入 ----------
   前端只认内核的方法名，不再自己拼 URL：Express 因此退化成可选宿主。
   默认 http（与今天一致）；?kernel=local 时直连 core/store.js，UI 代码一行不改。
   Tauri 壳里根本没有 Express，探测到就自动切直连。 */
// 直连内核时的文件宿主：桌面壳用原生目录对话框 + 插件文件系统，纯浏览器用 File System Access 句柄
async function localHost() {
  if (typeof window.__TAURI_INTERNALS__ !== 'undefined') {
    const { tauriHost } = await import('../public/src/host-tauri.js');
    return tauriHost();
  }
  const { browserHost } = await import('../public/src/host-browser.js');
  return browserHost();
}

let kernelPromise = null;
async function getKernel() {
  if (!kernelPromise) {
    kernelPromise = (async () => {
      const { httpKernel, localKernel } = await import('../public/src/kernel.js');
      const inTauri = typeof window.__TAURI_INTERNALS__ !== 'undefined';
      if (inTauri || new URLSearchParams(location.search).get('kernel') === 'local') {
        const [{ createStore }, host] = await Promise.all([import('../core/store.js'), localHost()]);
        return localKernel({ store: await createStore({ persist: host.persist, persistUi: host.persistUi }), host });
      }
      return httpKernel({ base: location.origin });
    })();
    kernelPromise.catch(() => {
      kernelPromise = null;
    });
  }
  return kernelPromise;
}

// 原 /api 路由表 → 内核调用，返回形状与后端逐字一致（等价性由 tests/kernels.test.js 保证）
const ROUTES: any[] = [
  ['GET', /^\/api\/state$/, k => k.getState()],
  ['POST', /^\/api\/folders$/, (k, b) => k.addFolder(b.path)],
  ['DELETE', /^\/api\/folders$/, (k, b) => k.removeFolder(b.path)],
  ['POST', /^\/api\/scan$/, (k, b, opts) => k.scan(opts && opts.ocrCtx ? { ocr: opts.ocrCtx } : undefined)],
  // 撤销一次单文件导入：只丢掉该文件带进来的行
  ['DELETE', /^\/api\/imports\/([^/]+)$/, (k, b, key) => k.removeImport(key)],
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

async function api(url, opts: any = {}) {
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
let uiPending = null; // 待落盘的偏好
let uiLoop = Promise.resolve(); // 落盘队列：一次只跑一趟
let uiWriting = false; // 正在落盘
let uiKeepalive = false; // 页面正在关闭：这一趟要走 keepalive，免得发不出去
let uiBootstrapped = false; // 账本里的偏好是否已经并进界面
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
  const ui: any = Object.assign({ layout: null, theme: 'light', scale: null }, s.ui || {});
  const patch: any = {};
  const legacyLayout = readLegacyLayout();
  if (!ui.layout && legacyLayout) patch.layout = legacyLayout;
  const legacyTheme = readLegacyTheme();
  if (ui.theme === 'light' && legacyTheme && legacyTheme !== 'light') patch.theme = legacyTheme;
  if (Object.keys(patch).length) {
    try {
      await api('/api/ui', { method: 'POST', body: JSON.stringify(patch) });
      Object.assign(ui, patch);
      if (patch.layout) {
        try {
          localStorage.removeItem(LAYOUT_KEY);
        } catch {}
      }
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
    setStateInfo(SNAPSHOT.stateInfo || stateInfo);
    setTxns(SNAPSHOT.transactions || []);
    renderFolders();
    renderImportControls();
    renderSummary();
    renderStorageHint();
    renderAll();
    return;
  }
  const s = await api('/api/state');
  setStateInfo(s);
  setTxns(s.transactions || []);
  if (s.rules) setRulesState(s.rules);
  if (s.fields) setFieldsState(s.fields);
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
export { localHost, getKernel, ROUTES, api, persistUi, flushUiUrgent, bootstrapUi, applyRemoteUi, saveFile, refresh };
