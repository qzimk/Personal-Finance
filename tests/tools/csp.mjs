// CSP 回归：Tauri 打包时把 src-tauri/tauri.conf.json 里的策略注入每个响应，但那条策略只有在
// 真实页面里跑一遍才知道会不会掐死自己的功能（wasm、pdf.js worker、几十处内联样式）。
// 本脚本用同一条策略头喂 Express 壳 + dist 产物，逐项证明：该拦的拦住、该放的放行。
// 前置：npm run build（策略验的是出货形态的 dist/，不是 public/ 源码）。
// 用法：node tests/tools/csp.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8341;
const ORIGIN = `http://localhost:${PORT}`;

const DIST = path.join(ROOT, 'dist', 'index.html');
if (!fs.existsSync(DIST)) {
  console.log('CSP 回归未运行：缺少 dist/，先执行 npm run build（策略要验的是出货形态）');
  process.exit(1);
}

// 单一事实来源：读打包配置里那条策略，避免「测的」和「出货的」是两个字符串
const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const CSP = conf.app.security.csp;
if (!CSP) { console.log('CSP 回归失败：src-tauri/tauri.conf.json 里 app.security.csp 为空'); process.exit(1); }

// 用真实账本的副本，看板一开就有数据；绝不写 data/state.json
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-csp-'));
fs.copyFileSync(path.join(ROOT, 'data', 'state.json'), path.join(tmp, 'state.json'));
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp, PF_STATIC_DIR: path.join(ROOT, 'dist'), PF_CSP: CSP },
  stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };

let b;
try {
  let res = null;
  for (let i = 0; i < 60 && !res; i++) {
    try { res = await fetch(`${ORIGIN}/`); } catch { await new Promise(r => setTimeout(r, 200)); }
  }
  check('壳已就绪', !!res);
  check('响应头带上了打包配置里的策略', res && res.headers.get('content-security-policy') === CSP, res && res.headers.get('content-security-policy'));

  b = await launch('about:blank');
  // 违规要在任何脚本跑起来之前就开始收集
  await b.send('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__csp=[];addEventListener("securitypolicyviolation",e=>window.__csp.push(String(e.effectiveDirective)+"|"+String(e.blockedURI||"")+"|"+String((e.sourceCode||e.sample||"").slice(0,40))));',
  });
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await new Promise(r => setTimeout(r, 1500));

  // ---------- 该放的必须放行 ----------
  check('策略下看板照常渲染', await b.eval(() => document.querySelectorAll('.panel').length >= 6));
  check('策略下明细表有数据', await b.eval(() => document.querySelectorAll('tbody tr').length > 0));
  const chart = await b.eval(() => [...document.querySelectorAll('canvas')].some(x => x.width > 0 && x.height > 0));
  check('图表画布已绘制（三方库未被 script-src 拦掉）', chart);
  check('外部样式表生效（styles.css 的变量可用）', await b.eval(() =>
    getComputedStyle(document.body).getPropertyValue('--expense').trim().length > 0));
  check('内联 style 属性仍可用（style-src 的 unsafe-inline 是功能必需）', await b.eval(() => {
    // 必须挂进文档再读计算样式：游离节点的 getComputedStyle 拿不到 style 属性
    const d = document.createElement('div');
    d.innerHTML = '<span style="opacity:.6">x</span>';
    document.body.appendChild(d);
    const v = getComputedStyle(d.firstChild).opacity;
    d.remove();
    return v === '0.6';
  }));
  check('unrar.wasm 可编译（script-src 里的 wasm-unsafe-eval 有效）', await b.eval(async () => {
    const buf = await (await fetch('/vendor/unrar.wasm')).arrayBuffer();
    await WebAssembly.compile(buf);
    return true;
  }));
  // worker 被 CSP 拦下时会在 Worker 上派生 error 事件、并记一条 worker-src 违规；
  // 这里只判「有没有被拦」，不看 pdf.js 的私有握手（那不是 CSP 的职责）
  const worker = await b.eval(() => new Promise(resolve => {
    let err = '';
    const w = new Worker('/vendor/pdf.worker.mjs', { type: 'module' });
    w.onerror = e => { err = String(e.message || 'worker 创建失败'); };
    setTimeout(() => { w.terminate(); resolve(err); }, 1500);
  }));
  check('pdf.js worker 未被拦（worker-src 放行同源）', !/Refused|Content Security Policy/i.test(worker), worker);
  check('同源 fetch 正常（connect-src self）', await b.eval(async () => (await fetch('/api/state')).ok));

  const violations = await b.eval(() => window.__csp);
  check('加载与渲染过程零 CSP 违规', violations.length === 0, violations);

  // ---------- 该拦的必须拦住 ----------
  // 说明：CDP 注入的表达式本身不受页面 CSP 约束，所以「禁用 eval」只能验策略文本；
  // 真正走 DOM 的三种执行入口（脚本元素、内联事件属性、javascript: 链接）用行为验证。
  const scriptSrc = (CSP.split(';').find(p => p.trim().startsWith('script-src')) || '').trim();
  const scriptSources = scriptSrc.split(/\s+/).slice(1);
  check('script-src 不放行 eval/内联（wasm-unsafe-eval 除外）',
    !scriptSources.includes("'unsafe-eval'") && !scriptSources.includes("'unsafe-inline'"), scriptSrc);
  await b.eval(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__pwned = 1';
    document.head.appendChild(s);
    return true;
  });
  await b.eval(() => new Promise(resolve => {
    const d = document.createElement('div');
    d.innerHTML = '<img src="/csp-probe-missing.png" onerror="window.__pwnedAttr = 1">';
    document.body.appendChild(d);
    // 图片本身要能加载失败（触发 onerror），才能证明被拦的是内联处理器而不是这张图
    setTimeout(() => { d.remove(); resolve(true); }, 1500);
  }));
  await b.eval(() => {
    const a = document.createElement('a');
    a.href = 'javascript:window.__pwnedUrl = 1';
    a.textContent = 'x';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  });
  const remote = await b.eval(() => new Promise(resolve => {
    const s = document.createElement('script');
    s.src = 'http://127.0.0.1:9/evil.js';
    s.onload = () => resolve('loaded');
    s.onerror = () => resolve('not-loaded');
    document.head.appendChild(s);
    setTimeout(() => resolve('timeout'), 3000);
  }));
  await new Promise(r => setTimeout(r, 400));
  check('注入 <script> 元素不执行（账单文本里的脚本失效）', await b.eval(() => window.__pwned === undefined));
  check('内联 onerror 属性不执行', await b.eval(() => window.__pwnedAttr === undefined));
  check('javascript: 链接不执行', await b.eval(() => window.__pwnedUrl === undefined));
  check('外部脚本不加载（default-src self）', remote === 'not-loaded', remote);
  const blocked = await b.eval(() => window.__csp.filter(v => /script-src/.test(v)));
  check('四类注入都被记为 script-src 违规', blocked.length >= 4, blocked);
  check('外部脚本按 URI 拦下（请求根本没发出）', blocked.some(v => v.includes('evil.js')), blocked);
} catch (e) {
  check('脚本执行', false, String(e.message || e));
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fail.length ? `CSP 回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}` : 'CSP 回归通过：打包配置里那条策略在真实页面成立——三方库/wasm/pdf.js worker/内联样式照常工作且零违规，注入脚本、内联事件属性、javascript: 链接与外部脚本全被拦下。');
process.exit(fail.length ? 1 : 0);
