// Express 壳：只做 HTTP 路由、本机文件与快照内联，业务规则全部在 core/store.js。
// P1 之后浏览器可以直连内核，这份壳保留是给「多标签共享一份状态」和远程查看的场景，不再是必需。
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import * as host from '../hosts/node.js';
import { setUnrarWasm, setCMapUrl, MAX_FILE_SIZE } from '../core/scan.js';
import { createStore } from '../core/store.js';
import { renderSnapshot } from '../public/src/kernel.js';
import { VENDOR, vendorUrl } from '../core/vendor-assets.js';

// 内核不碰文件系统与二进制资源：wasm 字节、pdf.js cmaps 都经宿主适配器注入
host.install({ setUnrarWasm, setCMapUrl });

const ROOT = path.join(import.meta.dirname, '..');
// 数据目录可由环境指定：契约与双内核等价测试要用一次性目录，绝不碰用户真实账本
const DATA_DIR = process.env.PF_DATA_DIR || path.join(ROOT, 'data');
// 界面偏好（看板布局 + 主题）独立成一个小文件：改视图只写它，不再重写整个账本
const UI_FILE = path.join(DATA_DIR, 'ui.json');

/* 账本落盘改成「增量」：提交文件 state.json（KB 级元数据 + 大对象指纹）+ data/ledger/<指纹>.json
   （扫描行、每次单文件导入的行，内容寻址、只增不改）。一次改动只写它真正改了的那部分：
   隐藏一笔 / 复核一行只写几 KB，重扫一次才写一次大对象。
   格式与原子性规则全在 core/ledger.js（浏览器/Tauri 两端共用同一份），这里只提供文件系统能力。
   老账本（整包 state.json）第一次启动时自动「备份原文 → 拆段 → 换提交文件」，读不出来就停写。 */
const ledger = host.openLedger(DATA_DIR);
// 只有「没有账本」（首次启动）才返回 null；读不到 / 解析不了必须抛回内核，
// 因为按空账本继续跑会在下一次写入时把用户的真实数据整个覆盖掉。
const persist = {
  load: () => ledger.load(),
  save: s => ledger.save(s),
};

// 界面偏好持久化：与账本同目录的小文件，同一条「临时文件 + 改名覆盖」规则。
// 容错口径与账本不同：读坏了内核会回落到账本里的备份副本，不会进只读模式
const persistUi = {
  load() {
    let text;
    try {
      text = fs.readFileSync(UI_FILE, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error(`界面偏好读取失败（${UI_FILE}）：${e.message}`);
    }
    return JSON.parse(text); // 解析失败抛给内核，由内核回落到账本副本
  },
  save(u) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${UI_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(u));
    fs.renameSync(tmp, UI_FILE);
  },
};

const store = await createStore({ persist, persistUi });

const app = express();
app.use(express.json({ limit: '5mb' }));
// PF_CSP 由测试注入（tests/tools/csp.mjs 读 src-tauri/tauri.conf.json 里的同一条策略），
// 让 CSP 在出货前就能用真实页面验证；不设环境变量时行为与今天完全一致，开发态不受影响。
if (process.env.PF_CSP) {
  app.use((req, res, next) => {
    if (req.path === '/' || req.path.endsWith('.html')) res.setHeader('Content-Security-Policy', process.env.PF_CSP);
    next();
  });
}
// 默认直出 public/ 源码；PF_STATIC_DIR=dist 时改为验证构建产物形态（快照内联仍读 public/ 源码，见 hosts/node.js）
app.use(express.static(process.env.PF_STATIC_DIR || path.join(ROOT, 'public')));
// 三方库与 pdf.js 资源不入库，按清单从 node_modules 取（Vite 端共用同一张表代理与拷贝）
for (const [name, rel] of Object.entries(VENDOR)) {
  app.get(vendorUrl(name), (req, res) => res.sendFile(path.join(ROOT, 'node_modules', rel)));
}

// 处理函数直接返回要回给前端的数据；抛错时按错误上的 status 映射（规则层已带 404/400 语义）
function wrap(fn, fallback = 400) {
  return (req, res) => {
    try {
      Promise.resolve(fn(req, res)).then(v => { if (v !== undefined) res.json(v); },
        e => res.status(e.status || fallback).json({ error: e.message }));
    } catch (e) {
      res.status(e.status || fallback).json({ error: e.message });
    }
  };
}

app.get('/api/state', (req, res) => res.json({ ...store.info(), caps: host.caps }));

app.post('/api/folders', wrap((req, res) => {
  const p = String((req.body && req.body.path) || '').trim();
  if (!p) throw new Error('路径不能为空');
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error('路径不存在或不是文件夹');
  return store.addFolder(p);
}));
app.delete('/api/folders', wrap((req, res) => store.removeFolder(String((req.body && req.body.path) || '').trim())));

// 扫描失败多为磁盘/权限问题，前端只展示消息文本，用 500 与业务校验区分
app.post('/api/scan', wrap((req, res) => store.scan(host), 500));
// 扫描进度：界面在扫描期间按固定间隔来问，得到 { phase, folder, file, index, total } 或 null。
// 扫描是这条 Express 进程里跑的，进度自然也在这里——前端不必知道扫描跑在哪一端
app.get('/api/scan/progress', wrap(() => store.scanProgress()));

app.post('/api/transactions', wrap((req, res) => store.addEntry(req.body || {})));
// 单文件导入：请求体就是文件原始字节（application/octet-stream），文件名走 ?name=。
// 与桌面壳走同一条内核路径（store.importFile → core/scan.js 的 scanFiles），结果落在 state.imports，
// 前端随后读 /api/state 就能看到「已单独导入的文件」并可撤销。
// 原始文件只读：字节从这里往内走，服务端从不回写来源（这一条由「进程里没有任何写源文件的代码」保证，
// 不是靠运行时判断——上传缓冲与账本都在 data/ 下，来源路径根本没进过这一端）。
app.post(
  '/api/imports',
  express.raw({ type: 'application/octet-stream', limit: MAX_FILE_SIZE + 1024 }),
  wrap(async (req, res) => {
    const name = String((req.query && req.query.name) || '').trim();
    if (!name) throw new Error('缺少文件名');
    const buf = req.body;
    if (!buf || !buf.length) throw new Error('账单文件为空');
    // 复制成独立 Uint8Array：pdf.js 一类依赖会拒收 Node 的 Buffer（共享池视图）
    return store.importFile({ name, bytes: new Uint8Array(buf) });
  }, 500),
);
// 撤销单文件导入：DELETE /api/imports/:key（key 是导入单元的字节指纹）
app.delete('/api/imports/:key', wrap((req, res) => store.removeImport(req.params.key)));
app.put('/api/transactions/:id', wrap((req, res) => store.updateEntry(req.params.id, req.body || {})));
app.get('/api/transactions/:id/parts', wrap((req, res) => store.parts(req.params.id)));
app.post('/api/transactions/:id/edit', wrap((req, res) => store.editRecord(req.params.id, req.body || {})));
app.delete('/api/transactions/:id', wrap((req, res) => store.removeEntry(req.params.id)));
app.post('/api/hidden/clear', wrap(() => store.clearHidden()));

app.post('/api/rules', wrap((req, res) => store.setRules(req.body || {})));
// 界面偏好：看板布局与主题。独立落盘在 ui.json，改视图不再重写整个账本
app.get('/api/ui', wrap(() => store.ui()));
app.post('/api/ui', wrap((req, res) => store.setUi(req.body || {})));
app.post('/api/transactions/:id/split', wrap((req, res) => store.split(req.params.id)));
app.post('/api/transactions/:id/unsplit', wrap((req, res) => store.unsplit(req.params.id)));
app.post('/api/unmerged/clear', wrap(() => store.clearUnmerged()));

app.post('/api/batch/edit', wrap((req, res) => store.batchEdit(req.body || {})));
app.post('/api/batch/hide', wrap((req, res) => store.batchHide(req.body && req.body.ids)));
app.post('/api/batch/review', wrap((req, res) => store.setReview(req.body || {})));
app.post('/api/ops/:id/undo', wrap((req, res) => store.undo(req.params.id)));

app.get('/api/export.csv', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="merged-transactions.csv"');
  res.send(store.exportCsv());
});

app.get('/api/share', (req, res) => {
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) if (n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.')) ips.push(n.address);
  }
  res.json({ ips, port: req.socket.localPort });
});

// 生成自包含网页快照：数据+布局+样式+三个图表库全部内联，离线双击可开。
// 内联逻辑与浏览器直连内核共用同一份 renderSnapshot，两条路径产出的 html 逐字一致
app.post('/api/snapshot', wrap(async (req, res) => {
  const { layout, theme, scale } = req.body || {};
  const html = await renderSnapshot(host.assets, store.snapshotData({ layout, theme, scale }));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}, 500));

function startServer(port) {
  return app.listen(port);
}

export { app, startServer };

// 直接 `node server/index.js` 启动时才监听；测试脚本 import 本模块后自己调 startServer（自定义端口与数据目录）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const PORT = process.env.PORT || 8321;
  startServer(PORT);
  console.log(`个人记账看板已启动: http://localhost:${PORT}`);
}
