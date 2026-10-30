// 直连内核（localKernel）的真实页面回归：跑 dist 出货形态 + ?kernel=local，
// 也就是 Tauri 壳里那份「前端整包自己干活、没有后端」的形态——内核、宿主适配器、落盘都在同一端。
// 这里盯三件事：全程不许出现一个 /api/* 请求；写入真的落在本端存储里（刷新还在）；
// 界面入口跟着本端能力走（没有网址可分享就明说、导出与快照仍然出得来）。
// 数据只写进这个一次性 Chrome 配置的 IndexedDB，绝不碰 data/state.json。
// 前置：npm run build。用法：node tests/tools/local-kernel.mjs
import http from 'node:http';
import path from 'path';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..', 'dist');
const PORT = 8342;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream' };

const srv = http.createServer(async (req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  try {
    const buf = await readFile(p);
    res.setHeader('Content-Type', MIME[path.extname(p)] || 'application/octet-stream');
    res.end(buf);
  } catch { res.statusCode = 404; res.end('nope'); }
});
await new Promise(r => srv.listen(PORT, r));

const b = await launch('about:blank');
const tmp = await mkdtemp(path.join(tmpdir(), 'pf-file-import-'));
const bill = path.join(tmp, '手机账单.csv');
const invalid = path.join(tmp, '不支持.txt');
await writeFile(bill, '日期,金额,收支,交易对方\n2026-10-01,23.45,支出,手机文件导入\n');
await writeFile(invalid, 'not a bill');
const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ` :: ${JSON.stringify(detail)}`)); };

// dist/app.js 是 IIFE，内部函数不在 window 上，所以只按用户那样点按钮；
// 下载链接在这里截住：既不真的落盘，又能拿到导出的原文
const HOOK = `window.__dl = [];
(() => {
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.download) { window.__dl.push({ name: this.download, href: this.href }); return; }
    return click.apply(this, arguments);
  };
})()`;

const apiCalls = () => b.events
  .filter(e => e.method === 'Network.requestWillBeSent' && /\/api\//.test(e.params.request.url))
  .map(e => e.params.request.url.replace(ORIGIN, ''));
const errors = () => b.eval(`Array.from(document.querySelectorAll('.toast.error')).map(t => t.textContent)`);
const rowTexts = () => b.eval(`Array.from(document.querySelectorAll('.panel .data tbody tr')).map(tr => tr.innerText.replace(/\\s+/g, ' ')).join(' | ')`);
// 下载链接截住后还要把 blob 原文取回来比对。用 arrayBuffer + ignoreBOM 解码：
// r.text() 会吞掉 UTF-8 BOM，那就验不出「导出文件到底带不带 BOM」这件事
const dlText = i => b.eval(`fetch(window.__dl[${i}].href)
  .then(r => r.arrayBuffer())
  .then(buf => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf))`);

try {
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
  await b.goto(`${ORIGIN}/index.html?kernel=local`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);

  // ---------- 1) 这一端确实没有后端 ----------
  check('直连内核页面起来了', await b.eval(`document.querySelectorAll('.panel canvas').length >= 1`));
  check('一个 /api/* 请求都没有', apiCalls().length === 0, apiCalls());
  check('启动没有报错气泡', (await errors()).length === 0, await errors());

  // ---------- 2) 记一笔：写进本端存储，刷新还在 ----------
  await b.eval(`(() => {
    document.querySelector('#btnAddEntry').click();
    document.querySelector('#eDate').value = '2026-10-05T10:30';
    document.querySelector('#eAmount').value = '12.34';
    document.querySelector('#eCounterparty').value = '直连内核测试';
    document.querySelector('#eDescription').value = 'local';
    document.querySelector('#btnEntrySave').click();
    return true;
  })`);
  await b.waitFor(`(() => [...document.querySelectorAll('.toast')].some(t => /记账成功/.test(t.textContent)))`, 20000);
  const rows = await rowTexts();
  check('记的那笔出现在明细里', /直连内核测试/.test(rows) && /12\.34/.test(rows), rows);
  check('写入没有报错气泡', (await errors()).length === 0, await errors());
  check('写入仍然零 /api 请求', apiCalls().length === 0, apiCalls());

  await b.goto(`${ORIGIN}/index.html?kernel=local`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await b.waitFor(`(() => [...document.querySelectorAll('.panel .data tbody tr')].some(tr => /直连内核测试/.test(tr.innerText)))`, 20000).catch(() => null);
  check('刷新后这笔还在（账本落在本端存储）', /直连内核测试/.test(await rowTexts()), await rowTexts());

  // ---------- 2b) 界面偏好（主题 + 卡片宽度）也跟着账本走 ----------
  // 桌面端装完只有一个 exe，用户配的看板与主题必须和账本住在同一个文件里
  await b.eval(`(() => {
    const sel = document.querySelector('#themeSelect');
    sel.value = 'neon';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const card = [...document.querySelectorAll('#grid .panel')].find(c => !c.classList.contains('full'));
    const ws = card.querySelector('.width-select');
    ws.value = 'compact';
    ws.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })`);
  await new Promise(r => setTimeout(r, 1500));   // 合并写 + 落盘
  await b.goto(`${ORIGIN}/index.html?kernel=local`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  const ui = await b.eval(`(() => ({
    theme: document.body.dataset.theme,
    sel: document.querySelector('#themeSelect').value,
    wmodes: [...document.querySelectorAll('#grid .panel .width-select')].map(s => s.value),
  }))`);
  check('主题刷新后还在', ui.theme === 'neon' && ui.sel === 'neon', ui);
  check('卡片宽度刷新后还在', ui.wmodes.includes('compact'), ui);
  check('偏好落盘也没有 /api 请求', apiCalls().length === 0, apiCalls());

  // ---------- 3) 界面入口跟着本端能力走 ----------
  const browse = await b.eval(`(() => ({
    shown: !document.querySelector('#btnBrowse').classList.contains('hidden'),
    enabled: !document.querySelector('#btnBrowse').matches(':disabled'),
    canPick: typeof window.showDirectoryPicker === 'function',
    typedDisabled: document.querySelector('#folderInput').matches(':disabled'),
  }))`);
  check('浏览按钮保持可见并按能力置灰', browse.shown && browse.enabled === browse.canPick && browse.typedDisabled, browse);

  await b.eval(`document.querySelector('#btnShare').click()`);
  const share = await b.waitFor(`(() => {
    const lan = document.querySelector('#shareLan'), off = document.querySelector('#shareLanOff');
    return (!lan.classList.contains('hidden') || !off.classList.contains('hidden'))
      ? { lanHidden: lan.classList.contains('hidden'), offHidden: off.classList.contains('hidden') } : false;
  })`, 20000).catch(() => null);
  check('没有可分享网址时明说并指向快照', !!share && share.lanHidden && !share.offHidden, share);

  // ---------- 4) 导出与快照：内核给文本，本端落盘 ----------
  await b.eval(`document.querySelector('#btnExport').click()`);
  await b.waitFor('() => window.__dl.length >= 1', 20000);
  const csv = await dlText(0);
  check('CSV 由本端落盘且含刚记的那笔', /直连内核测试/.test(csv), csv.slice(0, 200));
  check('CSV 是带 BOM 的表格文本', csv.charCodeAt(0) === 0xFEFF && csv.includes('日期,收支方向,金额'), csv.slice(0, 60));

  await b.eval(`document.querySelector('#btnSnapshot').click()`);
  await b.waitFor('() => /MB/.test(document.querySelector("#snapHint").textContent)', 120000);
  check('快照提示没变成错误', (await errors()).length === 0, await errors());
  const snap = await dlText(1);
  // 只看到数据标记之前的那一段，并且按具体文件名找：内联进来的 app.js 原文里本来就带着
  // `'<script src="app.js"></script>'` 这个查找字面量，整文件做子串判断会自己撞上自己
  const head = snap.slice(0, snap.indexOf('window.__SNAPSHOT__='));
  check('快照把外部引用全部内联', snap.includes('window.__SNAPSHOT__=')
    && !head.includes('src="/vendor/') && !head.includes('src="app.js"') && !head.includes('href="styles.css"'),
  { len: snap.length, head: head.slice(-160) });
  check('快照里样式是 CSS 原文而不是模块', /--bg|\.panel\s*\{/.test(snap), (snap.match(/<style>/) || [])[0]);
  check('快照带着刚记的那笔', /直连内核测试/.test(snap));
  check('导出与快照之后依然零 /api 请求', apiCalls().length === 0, apiCalls());

  await b.send('Network.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36' });
  await b.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 1, mobile: true });
  await b.goto(`${ORIGIN}/index.html?kernel=local`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await b.eval(`document.querySelector('#tbSettings').click()`);
  const mobile = await b.eval(`() => ({
    folderDisabled: document.querySelector('#folderImportControls').disabled,
    grey: getComputedStyle(document.querySelector('#folderImportControls')).opacity,
    browseVisible: getComputedStyle(document.querySelector('#btnBrowse')).display !== 'none',
    scanDisabled: document.querySelector('#btnScan').matches(':disabled'),
    fileEnabled: !document.querySelector('#btnImportFile').disabled,
    hint: document.querySelector('#importCapabilityHint').textContent,
  })`);
  check('手机单文件入口可用，文件夹整块可见置灰', mobile.folderDisabled && mobile.grey === '0.45'
    && mobile.browseVisible && mobile.scanDisabled && mobile.fileEnabled && mobile.hint.includes('不支持文件夹'), mobile);
  const choose = async file => {
    await b.eval(`document.querySelectorAll('.toast').forEach(t => t.remove())`);
    const { root } = await b.send('DOM.getDocument');
    const { nodeId } = await b.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#billFileInput' });
    await b.send('DOM.setFileInputFiles', { nodeId, files: [file] });
    await b.waitFor(`!document.querySelector('#btnImportFile').disabled && document.querySelectorAll('.toast').length > 0`, 20000);
    return b.eval(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`);
  };
  const imported = await choose(bill);
  check('手机选择真实 CSV 后解析并显示成功', imported.includes('导入完成') && (await rowTexts()).includes('手机文件导入'), imported);
  const duplicate = await choose(bill);
  check('连续选择同一个文件不重复添加', duplicate.includes('未重复添加'), duplicate);
  const rejected = await choose(invalid);
  check('不支持的文件报错且恢复按钮', rejected.includes('不支持'), rejected);
  await b.goto(`${ORIGIN}/index.html?kernel=local`);
  await b.waitFor(`document.querySelectorAll('.panel').length > 0 && document.querySelector('#scanSummary').textContent.includes('1 个账单文件')`, 30000);
  check('手机刷新后导入数据与文件计数仍在', (await rowTexts()).includes('手机文件导入'), await rowTexts());
  await b.send('Network.setUserAgentOverride', { userAgent: '' });
  await b.goto(`${ORIGIN}/index.html?kernel=local`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await b.eval(`document.querySelector('#btnScan').click()`);
  await b.waitFor(`[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('扫描完成'))`, 20000);
  check('目录重扫不会清空单文件导入', (await rowTexts()).includes('手机文件导入'), await rowTexts());
  check('导入全过程零 /api 请求', apiCalls().length === 0, apiCalls());
} catch (e) {
  check('脚本跑通', false, String(e.stack || e.message || e));
} finally {
  b.close();
  srv.close();
  await rm(tmp, { recursive: true, force: true });
}

console.log(fail.length
  ? `直连内核回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}`
  : '直连内核回归通过：dist + ?kernel=local 全程零 /api 请求，记一笔与看板偏好（主题/卡片宽度）都落在本端存储且刷新仍在，'
    + '无网址时如实相告，CSV 与离线快照都由本端产出；手机单文件导入、重复选择、格式错误、刷新保留与目录重扫隔离均通过。');
process.exit(fail.length ? 1 : 0);
