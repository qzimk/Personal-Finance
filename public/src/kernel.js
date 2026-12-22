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
    // 扫描进度：真正的扫描在这个进程里跑，界面按固定间隔来问一句。
    // 传不传得出进度与「扫描跑在哪一端」无关——Express 与桌面壳都读这一份
    scanProgress: () => send('GET', '/api/scan/progress'),
    createTransaction: e => send('POST', '/api/transactions', e),
    // 单文件导入：字节走二进制请求体（不套 JSON——base64 会把 200MB 的文件再涨三分之一，
    // 壳里的 express.json 也得跟着放宽到同一个量级）。文件名只能走查询参数，解析在内核里做，
    // 结果落在 state.imports，与桌面壳逐字一致。
    // 这一端没有把 ctx 传下去：HTTP 上给不了「逐页 OCR 进度 + 取消」这套回调，
    // 解析进度改由界面轮询 /api/scan/progress 读（见 web/settings.ts）
    importFile: async unit => {
      const name = unit && typeof unit.name === 'string' ? unit.name : '';
      const bytes = unit && unit.bytes;
      if (!name || !bytes || !bytes.length) throw bad('账单文件无效');
      const res = await fetch(`${path}/api/imports?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      });
      if (!res.ok) return httpError(res, await res.text());
      return res.json();
    },
    updateTransaction: (id, e) => send('PUT', `/api/transactions/${id}`, e),
    // 撤销一次单文件导入：只丢掉该文件带进来的行，扫描结果与手动条目不动
    removeImport: key => send('DELETE', `/api/imports/${encodeURIComponent(key)}`),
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
    removeImport: async (key) => store.removeImport(key),
    scan: async (ctx) => store.scan(host, ctx),
    scanProgress: async () => store.scanProgress(),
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
        // 不原地改写 catch 参数（那会让堆栈里的原始错误消失），统一转成带 status 的错误再抛
        const err = e instanceof Error ? e : new Error(String(e || '未知错误'));
        if (!err.status) err.status = 400;
        throw err;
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
//
// 内联一律「按标签种类定位 + 必须命中且只命中一次」，不再按源码里的字面文本匹配：
// 以前写死过 '<title>个人记账财报看板</title>'，而 index.html 的标题是「个人记账财报看板 · OCR 版」，
// 于是快照标题与时间戳从来没写进去过，页面照样能打开，谁也不会发现（2026-12 核实时确认已失效）。
// 现在任何一处标签结构对不上都直接抛错——宁可导出失败，也不产出一份「看着正常、其实没内联」的快照。
function replaceOnce(html, pattern, build, what) {
  const re = new RegExp(pattern, 'g');
  const hits = html.match(re) || [];
  if (hits.length !== 1) throw new Error(`快照内联失败：${what} 命中了 ${hits.length} 处（期望 1 处）`);
  return html.replace(new RegExp(pattern), build);
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export async function renderSnapshot(assets, data) {
  const esc = s => s.replace(/<\/(script)/gi, '<\\/$1');
  // 宿主 assets() 必须交「文本」：少一条就会在下面的 match/replace 上抛
  // `Cannot read properties of undefined (reading 'replace')`，那种话既看不出是哪一端，
  // 也看不出是哪份资源（桌面壳的 .html 快照曾因此一直失败却报得莫名其妙）。这里先按名字点名。
  const needText = (v, what) => {
    if (typeof v !== 'string') throw new Error(`快照内联失败：${what} 没有取到文本（宿主 assets() 必须返回字符串）`);
    return v;
  };
  let html = needText(await assets('index.html'), 'index.html');
  const [cssRaw, appRaw] = await Promise.all([assets('styles.css'), assets('app.js')]);
  const css = needText(cssRaw, 'styles.css');
  const app = needText(appRaw, 'app.js');
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;

  html = replaceOnce(html, '<title>[\\s\\S]*?</title>',
    () => `<title>个人记账财报看板 · 快照 ${ts}</title>`, '标题');
  html = replaceOnce(html, '<link\\b[^>]*href="styles\\.css"[^>]*>',
    () => `<style>\n${css}\n</style>`, '样式表');

  // 图表库按 index.html 里真实写出的标签逐个内联：以后加一个库不必改这里，
  // 少写一个也不会「静默留下一个打不开的 <script src>」
  const libs = [...html.matchAll(/<script\b[^>]*src="[^"]*\/vendor\/([A-Za-z0-9._-]+)"[^>]*><\/script>/g)].map(m => m[1]);
  if (!libs.length) throw new Error('快照内联失败：index.html 里没有找到 /vendor 图表库标签');
  // 内联进去的整块要单独记下来：最后自检「还有没有外链脚本」时必须把它们排除，
  // 否则会把内联 JS 源码里的字符串（例如本函数自己的正则）当成外链标签
  const inlined = [];
  for (const name of libs) {
    const text = needText(await assets(name), `图表库 ${name}`);
    const block = `<script>\n${esc(text)}\n</script>`;
    html = replaceOnce(html, `<script\\b[^>]*src="[^"]*\\/vendor\\/${escapeRe(name)}"[^>]*><\\/script>`,
      () => block, `图表库 ${name}`);
    inlined.push(block);
  }

  const appBlock = `<script>window.__SNAPSHOT__=${esc(JSON.stringify(data))};</script>\n<script>\n${esc(app)}\n</script>`;
  html = replaceOnce(html, '<script\\b[^>]*src="(?:[^"]*\\/)?app\\.js"[^>]*><\\/script>',
    () => appBlock, 'app.js');
  inlined.push(appBlock);

  // 收尾自检：把内联块挖掉之后，页面骨架里不该再剩下任何外链脚本
  let shell = html;
  for (const block of inlined) shell = shell.split(block).join('');
  const left = shell.match(/<script\b[^>]*\bsrc=/g) || [];
  if (left.length) throw new Error(`快照内联失败：仍有 ${left.length} 个外部脚本未内联`);
  return html;
}
