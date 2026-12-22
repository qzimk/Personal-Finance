// Minimal CDP driver for headless UI verification (dev tool only, not part of npm test).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

// Chrome 可执行文件：CI/其他机器用 PF_CHROME 指定，本机按各平台常见位置找
const CHROME = process.env.PF_CHROME || [
  '<PROGRAMFILES>/Google/Chrome/Application/chrome.exe',
  '<PROGRAMFILES_X86>/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => existsSync(p)) || '<PROGRAMFILES>/Google/Chrome/Application/chrome.exe';
const PORT = 9333;

const pick = list => list?.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
  || list?.find(t => t.webSocketDebuggerUrl && t.type !== 'service_worker');

/* 连上一个已经在监听的 CDP 端点。桌面走 launch（自己起 Chrome），
   安卓走 adb forward 把 WebView 的 devtools 套接字搬到本机端口，再 connect 上去——
   两端用的是同一个驱动、同一批断言，不需要为设备另写一套。 */
export async function connect(port = PORT, opts = {}) {
  let list = null;
  const tries = opts.tries || 120;
  for (let i = 0; i < tries; i++) {
    await new Promise(r => setTimeout(r, 250));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      list = await res.json();
      if (pick(list)) break;
    } catch { /* 端点还没起来 */ }
  }
  const target = pick(list);
  if (!target) throw new Error(`no debuggable page target on port ${port}`);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  const events = [];
  // JS 对话框（confirm/alert）会把页面脚本整个卡住：没人应答就一直停在那儿。
  // autoDialogs: 'accept' | 'dismiss' —— 需要时让驱动代答，别让每个用例自己处理
  const autoDialogs = opts.autoDialogs || null;
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Page.javascriptDialogOpening') {
      if (autoDialogs) {
        Promise.resolve()
          .then(() => send('Page.handleJavaScriptDialog', { accept: autoDialogs === 'accept' }))
          .catch(() => {});
      }
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    } else if (msg.method) events.push(msg);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });

  // 安卓系统 WebView 可能是较老的内核，缺某个域就跳过，别让整个套件起不来
  for (const dom of ['Runtime', 'Page', 'Log', 'Network']) {
    try { await send(`${dom}.enable`); } catch { /* 该内核不支持 */ }
  }

  const api = {
    port, target, ws, send, events, proc: opts.proc || null,
    async goto(u) {
      await send('Page.navigate', { url: u });
      await api.waitFor('document.readyState === "complete"', 30000);
    },
    async eval(code) {
      const src = typeof code === 'function' ? code.toString() : String(code);
      const wrapped = /^\s*(async\s*)?(\(|function\b)/.test(src) ? `(${src})()` : src;
      const r = await send('Runtime.evaluate', {
        expression: wrapped,
        awaitPromise: true, returnByValue: true,
      });
      if (r.exceptionDetails) {
        const e = r.exceptionDetails;
        throw new Error('page error: ' + (e.exception?.description || e.text));
      }
      return r.result.value;
    },
    async waitFor(fn, timeout = 15000, interval = 200) {
      // 只做取源，包装交给 eval：这里先包一次、eval 再包一次，会把函数返回值当函数再调一遍，
      // 于是传函数的 waitFor 永远只看到异常、直到超时
      const src = typeof fn === 'function' ? fn.toString() : String(fn);
      const t0 = Date.now();
      while (Date.now() - t0 < timeout) {
        let v;
        try { v = await api.eval(src); } catch { /* keep polling */ }
        if (v) return v;
        await new Promise(r => setTimeout(r, interval));
      }
      throw new Error('waitFor timed out');
    },
    async screenshot(path, opts = {}) {
      const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!opts.full, ...opts });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(r.data, 'base64'));
      return path;
    },
    close() { try { ws.close(); } catch {} try { api.proc?.kill(); } catch {} },
  };
  return api;
}

export async function launch(url, opts = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'pf-cdp-'));
  const proc = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1600,1000',
    url || 'about:blank',
  ], { stdio: 'ignore', detached: false });
  return connect(PORT, { ...opts, proc });
}
