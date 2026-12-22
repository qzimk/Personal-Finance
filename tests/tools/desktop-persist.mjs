// 出货形态的桌面端持久化验收：直接跑打包好的 exe，验证「看板布局 + 主题」真的写进账本。
//
// 为什么不用 tests/tools/ 里其它那几个：无头页面验的是 dist + 直连内核，
// 那是「网页跑在对的地方」；这里验的是「装完只有 exe 的那个程序」——
// 账本落在 %APPDATA%、没有后端进程、配置与数据同在一个文件里。
//
// ⚠ 这条会写真实账本：Tauri 的 appDataDir() 走 Windows 的 known-folder API，
// 不认 APPDATA 环境变量，改不了它的落点。所以默认拒绝运行，要显式加 --real-ledger。
// 跑之前会把真实账本整个备份到临时目录，跑完把用户的界面偏好原样写回去
// （数据一个字节都不动；偏好若原本没有，就保留应用迁移进来的那份——
// 那才是用户真正在用的布局，抹掉就等于把他调好的看板弄丢了）。
//
// 用法：npm run tauri build && node tests/tools/desktop-persist.mjs --real-ledger
import { spawn, execSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXE = process.argv.find(a => a.endsWith('.exe')) || join(ROOT, 'src-tauri', 'target', 'release', 'personal-finance.exe');
const REAL = join(process.env.APPDATA || '', 'com.personalfinance.dashboard', 'state.json');
const PORT = 9345;

const fail = [], ok = [];
const check = (name, cond, detail) => (cond ? ok : fail).push(name + (detail ? ' :: ' + JSON.stringify(detail) : ''));

if (!process.argv.includes('--real-ledger')) {
  console.error('这条会写真实账本（%APPDATA%\\com.personalfinance.dashboard\\state.json）。\n' +
    '确认要跑就加 --real-ledger；跑之前它会先备份，跑完把界面偏好原样写回。');
  process.exit(2);
}
if (!existsSync(EXE)) {
  console.error('找不到可执行文件，请先 npm run tauri build：' + EXE);
  process.exit(1);
}
if (!existsSync(REAL)) {
  console.error('找不到真实账本（应用还没跑过？）：' + REAL);
  process.exit(1);
}

// WebView2 的调试口：Tauri 不自带，得靠这个环境变量让 runtime 把它加进启动参数
async function cdpTargets() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const pages = list.filter(t => t.type === 'page' && t.webSocketDebuggerUrl);
      if (pages.length) return pages[pages.length - 1];
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('WebView2 调试口没起来');
}
async function waitPortClosed() {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/json/list`); }
    catch { return true; }
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

class Client {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      }
    };
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const mid = ++this.id;
      this.pending.set(mid, { resolve, reject });
      this.ws.send(JSON.stringify({ id: mid, method, params }));
    });
  }
  async eval(code) {
    // 箭头函数表达式要包一层再调用；Promise 之类的表达式直接求值
    const src = /^\s*(async\s*)?(\(|function\b)/.test(code) ? `(${code})()` : code;
    const r = await this.send('Runtime.evaluate', { expression: src, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

async function connect() {
  const target = await cdpTargets();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const c = new Client(ws);
  await c.send('Runtime.enable');
  return c;
}

const home = mkdtempSync(join(tmpdir(), 'pf-desk-'));
const backup = join(home, 'state.json.backup');
copyFileSync(REAL, backup);

let proc = null;
function launchApp() {
  proc = spawn(EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}` },
    stdio: 'ignore',
    detached: false,
  });
  return proc;
}
async function killApp() {
  if (!proc) return;
  try { execSync(`taskkill /F /T /PID ${proc.pid}`, { stdio: 'ignore' }); } catch { /* 已经没了 */ }
  proc = null;
  await waitPortClosed();
}
// 账本现在是「提交文件 + ledger/ 大对象」（见 core/ledger.js）：界面偏好落在提交文件的 meta.ui 里，
// 大对象只是扫描行与导入行。这里只读提交文件，把 ui 抬到顶层，好让下面的断言与老账本共用一套写法
const readLedger = () => {
  const j = JSON.parse(readFileSync(REAL, 'utf8'));
  if (j && j.meta && j.meta.ui !== undefined) j.ui = j.meta.ui;
  return j;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
// 换宽度会触发一次全量实测（好几秒），落盘在重画之前发出，但落地仍要等一会儿——轮询着等，别写死时长
async function waitLedger(pred, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (pred(readLedger())) return true; } catch { /* 正在改名，还没写完 */ }
    await sleep(200);
  }
  return false;
}
// 跑完把界面偏好原样写回：只碰 ui 一个字段，数据一个字节都不动
function restoreUi(ui) {
  const j = JSON.parse(readFileSync(REAL, 'utf8'));
  const into = j && j.meta ? j.meta : j; // 新格式写 meta.ui，老整包账本写顶层 ui
  if (ui === undefined) delete into.ui;
  else into.ui = ui;
  const tmp = join(dirname(REAL), 'state.json.restore.tmp');
  writeFileSync(tmp, JSON.stringify(j));
  renameSync(tmp, REAL);
}

let uiAtLaunch;   // 第一次启动后的偏好原样（可能是应用从 localStorage 迁进来的那份）
try {
  // ---------- 第一次启动：改主题与一张卡片的宽度，然后关掉 ----------
  launchApp();
  let c = await connect();
  await c.eval(`new Promise(r => {
    const t = setInterval(() => {
      if (document.querySelectorAll('.panel').length > 0) { clearInterval(t); r(true); }
    }, 200);
  })`);
  await sleep(1500);
  // 启动时应用可能正把旧 localStorage 里的布局迁进账本，等这一笔落定再记下原样
  await waitLedger(j => j.ui !== undefined, 5000);
  uiAtLaunch = readLedger().ui;

  // 选一个不是 light 的主题，并把某张卡片的宽度改成「收缩」
  const applied = await c.eval(`(() => {
    const sel = document.querySelector('#themeSelect');
    const opts = [...sel.options].map(o => o.value);
    const theme = opts.find(o => o !== 'light') || 'dark';
    sel.value = theme;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const w = document.querySelector('.panel .width-select');
    if (!w) return { theme, width: null };
    w.value = 'compact';
    w.dispatchEvent(new Event('change', { bubbles: true }));
    return { theme, width: w.value, card: (document.querySelector('.panel .panel-head h3')||{}).textContent };
  })`);
  check('界面上能改主题与卡片宽度', applied.theme && applied.width === 'compact', applied);
  const landed = await waitLedger(j => !!(j.ui && j.ui.theme === applied.theme
    && (j.ui.layout || []).some(p => p.wmode === 'compact')));
  check('改动落进了账本', landed, { ui: (() => { try { return readLedger().ui; } catch { return null; } })() });

  const mid = readLedger();
  check('账本里出现了界面偏好', !!(mid.ui && Array.isArray(mid.ui.layout) && mid.ui.layout.length), { ui: mid.ui });
  check('主题写进了账本', mid.ui && mid.ui.theme === applied.theme, { theme: mid.ui && mid.ui.theme, want: applied.theme });
  const compact = (mid.ui.layout || []).find(p => p.wmode === 'compact');
  check('卡片宽度写进了账本', !!compact, { compact });
  check('账本里的布局不是空壳（带卡片配置）',
    !!(compact && compact.type && compact.title !== undefined), { compact });

  // 关掉应用：未落盘的那一笔要走 keepalive
  await killApp();
  await sleep(1000);

  // ---------- 第二次启动：偏好还在不在 ----------
  launchApp();
  c = await connect();
  await c.eval(`new Promise(r => {
    const t = setInterval(() => {
      if (document.querySelectorAll('.panel').length > 0) { clearInterval(t); r(true); }
    }, 200);
  })`);
  await sleep(1500);
  const after = await c.eval(`(() => {
    const sel = document.querySelector('#themeSelect');
    const widths = [...document.querySelectorAll('.panel .width-select')].map(w => w.value);
    return { theme: sel.value, body: document.body.dataset.theme, widths,
      hint: (document.querySelector('#storageHint')||{}).textContent || '' };
  })`);
  check('重启后主题还在', after.theme === applied.theme && after.body === applied.theme, after);
  check('重启后卡片宽度还在', after.widths.includes('compact'), after);
  check('侧栏底部显示的是真实账本路径', after.hint.includes('com.personalfinance.dashboard') && after.hint.includes('state.json'), { hint: after.hint });

  const final = readLedger();
  check('重启没有把偏好写坏', final.ui && final.ui.theme === applied.theme, { ui: final.ui });

  // ---------- 第三次启动：改完立刻关窗口，偏好还在不在 ----------
  // 这一条盯的是「落盘排在重画之前」：换宽度要重新实测每张卡片的最小宽度，
  // 会占住主线程好几秒，落盘若排在它后面，用户在这几秒里关掉窗口就白改了
  await killApp();
  await sleep(1000);
  launchApp();
  c = await connect();
  await c.eval(`new Promise(r => {
    const t = setInterval(() => {
      if (document.querySelectorAll('.panel').length > 0) { clearInterval(t); r(true); }
    }, 200);
  })`);
  await sleep(1200);
  const quick = await c.eval(`(() => {
    const sel = document.querySelector('#themeSelect');
    const opts = [...sel.options].map(o => o.value);
    const theme = opts.find(o => o !== applied.theme) || 'light';
    sel.value = theme;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { theme };
  })`);
  await sleep(600);            // 只等落盘，不等重画
  await killApp();             // 模拟「改完就关窗口」
  await sleep(1000);
  launchApp();
  c = await connect();
  await c.eval(`new Promise(r => {
    const t = setInterval(() => {
      if (document.querySelectorAll('.panel').length > 0) { clearInterval(t); r(true); }
    }, 200);
  })`);
  await sleep(1500);
  const reopened = await c.eval(`(() => ({
    theme: document.querySelector('#themeSelect').value,
    body: document.body.dataset.theme,
  }))()`);
  check('改完立刻关窗口，主题没丢', reopened.theme === quick.theme && reopened.body === quick.theme,
    { reopened, want: quick.theme });
} catch (e) {
  fail.push('脚本异常：' + e.message);
  console.error(e.stack);
} finally {
  await killApp();
  // 把用户的界面偏好放回去；原本就没有的话保留应用迁进来的那份（那才是用户在用的布局）
  try {
    if (uiAtLaunch !== undefined) restoreUi(uiAtLaunch);
    else console.log('提示：启动前账本里没有界面偏好，保留应用迁移进来的那份，不动它。');
  } catch (e) {
    console.error('恢复界面偏好失败，备份在：' + backup);
    fail.push('恢复界面偏好失败：' + e.message);
  }
  console.log('\n=== PASS ' + ok.length + ' ===');
  for (const s of ok) console.log('  PASS ' + s);
  console.log('=== FAIL ' + fail.length + ' ===');
  for (const s of fail) console.log('  FAIL ' + s);
  process.exit(fail.length ? 1 : 0);
}
