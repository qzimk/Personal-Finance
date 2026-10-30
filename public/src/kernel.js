// 前端唯一的数据入口。两份实现暴露同名方法、返回与 /api 完全一致的 JSON 形状，
// 于是 app.js 不需要知道自己面对的是本机 Express、Tauri WebView 还是纯浏览器内核。
//   httpKernel  —— 走 HTTP，多标签共享同一份 state，也是今天的默认路径
//   localKernel —— 直接调用 core/store.js，数据与解析都留在本端，无需任何服务
// 失败统一抛 Error，message 是给用户看的话，status 沿用后端语义（404 / 400）。
// 例外：快照内联需要读取随包静态资源，仍由宿主提供（host.assets），没有就明确报「本端不支持」。

function httpError(res, text) {
  let msg = text;
  try { msg = JSON.parse(text).error || text; } catch {}
  const e = new Error(msg);
  e.status = res.status;
  throw e;
}

function makeHttp(path = '') {
  const send = async (method, url, body, opts) => {
    const res = await fetch(`${path}${url}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // keepalive：页面正在关闭时这一次请求也要发得出去，
      // 否则「刚拖完卡片就关窗口」会丢掉最后一次布局
      keepalive: !!(opts && opts.keepalive),
    });
    if (!res.ok) return httpError(res, await res.text());
    return res.json();
  };
  return {
    mode: 'http',
    getState: () => send('GET', '/api/state'),
    addFolder: p => send('POST', '/api/folders', { path: p }),
    removeFolder: p => send('DELETE', '/api/folders', { path: p }),
    scan: () => send('POST', '/api/scan', {}),
    createTransaction: e => send('POST', '/api/transactions', e),
    updateTransaction: (id, e) => send('PUT', `/api/transactions/${id}`, e),
    deleteTransaction: id => send('DELETE', `/api/transactions/${id}`),
    getParts: id => send('GET', `/api/transactions/${id}/parts`),
    editTransaction: (id, e) => send('POST', `/api/transactions/${id}/edit`, e),
    clearHidden: () => send('POST', '/api/hidden/clear', {}),
    setRules: r => send('POST', '/api/rules', r),
    // 界面偏好（看板布局 + 主题）独立落盘：服务端写在 state.json 旁的 ui.json，
    // 改视图只重写这个 KB 级小文件，不再整包重写账本
    getUi: () => send('GET', '/api/ui'),
    setUi: (patch, opts) => {
      // keepalive 有 64KB 上限：超了就照常发，只是关窗口那一刻可能来不及落盘
      const body = JSON.stringify(patch);
      const keep = !!(opts && opts.keepalive) && body.length < 48 * 1024;
      return send('POST', '/api/ui', patch, { keepalive: keep });
    },
    split: id => send('POST', `/api/transactions/${id}/split`, {}),
    unsplit: id => send('POST', `/api/transactions/${id}/unsplit`, {}),
    clearUnmerged: () => send('POST', '/api/unmerged/clear', {}),
    batchEdit: payload => send('POST', '/api/batch/edit', payload),
    batchHide: ids => send('POST', '/api/batch/hide', { ids }),
    batchReview: payload => send('POST', '/api/batch/review', payload),
    undo: id => send('POST', `/api/ops/${id}/undo`),
    // 用 ignoreBOM 解码：fetch 的 text() 会吞掉 UTF-8 BOM，
    // 那样同一份 CSV 走 HTTP 就比直连内核少一个字符，落盘内容不再一致
    exportCsv: async () => {
      const res = await fetch(`${path}/api/export.csv`);
      if (!res.ok) return httpError(res, await res.text());
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
    },
    snapshot: async ({ layout, theme, scale } = {}) => {
      const res = await fetch(`${path}/api/snapshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ layout, theme, scale }),
      });
      if (!res.ok) return httpError(res, await res.text());
      return res.text();
    },
    share: () => send('GET', '/api/share'),
  };
}

export function httpKernel({ base = '' } = {}) {
  return makeHttp(base);
}

// 直连内核：store 来自 core/store.js，host 提供本端能力（caps / walkFiles / isDirectory / assets）
export function localKernel({ store, host }) {
  const need = (fn, msg) => {
    if (!fn) { const e = new Error(msg); e.status = 400; throw e; }
    return fn;
  };
  const k = {
    mode: 'local',
    getState: async () => ({ ...store.info(), caps: host.caps }),
    addFolder: async (p) => {
      const path = String(p || '').trim();
      if (!path) throw bad('路径不能为空');
      // 文件夹是否真实存在由各端自己判定：Node 用 fs，浏览器用目录句柄（选出来就一定存在）
      if (host.isDirectory && !await host.isDirectory(path)) throw bad('路径不存在或不是文件夹');
      return store.addFolder(path);
    },
    removeFolder: async (p) => store.removeFolder(String(p || '').trim()),
    // 浏览器/WebView 拿不到绝对路径，目录由用户手势选出来，宿主返回它的名字标签；
    // 桌面壳可以把输入框里的路径作为对话框预填值传下去（prefill）
    pickFolder: async (prefill) => {
      if (!host.caps.folderPick) throw bad('本端不支持文件夹选择器');
      return need(host.pickFolder, '本端不支持文件夹选择器')(prefill);
    },
    pickFile: async () => need(host.pickFile, '本端不支持文件选择器')(),
    importFile: async (unit, ctx) => store.importFile(unit, ctx),
    scan: async (ctx) => store.scan(host, ctx),
    createTransaction: async (e) => store.addEntry(e || {}),
    updateTransaction: async (id, e) => store.updateEntry(id, e || {}),
    deleteTransaction: async (id) => store.removeEntry(id),
    getParts: async (id) => store.parts(id),
    editTransaction: async (id, e) => store.editRecord(id, e || {}),
    clearHidden: async () => store.clearHidden(),
    setRules: async (r) => store.setRules(r || {}),
    getUi: async () => store.ui(),
    setUi: async (patch) => store.setUi(patch || {}),
    split: async (id) => store.split(id),
    unsplit: async (id) => store.unsplit(id),
    clearUnmerged: async () => store.clearUnmerged(),
    batchEdit: async ({ ids, patch, dryRun } = {}) => store.batchEdit({ ids, patch, dryRun }),
    batchHide: async (ids) => store.batchHide(ids),
    batchReview: async ({ ids, reviewState } = {}) => store.setReview({ ids, reviewState }),
    undo: async (id) => store.undo(id),
    exportCsv: async () => store.exportCsv(),
    // 落盘动作本身归宿主：桌面壳弹原生保存对话框，浏览器宿主没有这项能力（caps.nativeSave=false）。
    // 返回实际写入的路径，用户在对话框里取消则返回 null。
    saveFile: async (name, text) => need(host.saveFile, '本端不支持原生保存')(name, text),
    // 快照要把图表库与样式内联进单个 html，浏览器端由 host.assets(name) 提供同源文本
    snapshot: async ({ layout, theme, scale } = {}) => {
      const data = store.snapshotData({ layout, theme, scale });
      return renderSnapshot(need(host.assets, '本端不支持导出快照'), data);
    },
    // 直连内核这一端没有监听端口：返回 null，让界面明确说「本机没有可分享的网址」，
    // 而不是拼出一个 http://localhost:0 这种看着像地址、其实谁都打不开的东西
    share: async () => null,
  };
  // 与 HTTP 壳同口径：store 抛出的业务错误默认 400，显式标注的（如 404）保持原状态码
  for (const [name, fn] of Object.entries(k)) {
    if (typeof fn !== 'function') continue;
    k[name] = async (...args) => {
      try { return await fn(...args); }
      catch (e) {
        if (!(e instanceof Error)) e = new Error(String(e || '未知错误'));
        if (!e.status) e.status = 400;
        throw e;
      }
    };
  }
  return k;
}

function bad(msg) {
  const e = new Error(msg);
  e.status = 400;
  return e;
}

// 把 index.html + styles + app.js + 三个图表库内联成单个可离线双击的 html。
// 资源读取由宿主提供（Node 读磁盘，浏览器 fetch 同源），因此先全部取回再同步拼接。
export async function renderSnapshot(assets, data) {
  const names = ['index.html', 'styles.css', 'app.js', 'echarts.min.js', 'chart.umd.js', 'd3.min.js'];
  const [html0, css, app, echarts, chart, d3] = await Promise.all(names.map(n => assets(n)));
  const esc = s => s.replace(/<\/(script)/gi, '<\\/$1');
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
  let html = html0.replace('<title>个人记账财报看板</title>', `<title>个人记账看板 · 快照 ${ts}</title>`);
  html = html.replace('<link rel="stylesheet" href="styles.css">', () => `<style>\n${css}\n</style>`);
  for (const [tag, text] of [['/vendor/echarts.min.js', echarts], ['/vendor/chart.umd.js', chart], ['/vendor/d3.min.js', d3]]) {
    html = html.replace(`<script src="${tag}"></script>`, () => `<script>\n${esc(text)}\n</script>`);
  }
  html = html.replace('<script src="app.js"></script>', () => `<script>window.__SNAPSHOT__=${esc(JSON.stringify(data))};</script>\n<script>\n${esc(app)}\n</script>`);
  return html;
}
