import { launch } from './cdp.mjs';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..', '..', 'dist');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream' };
const srv = http.createServer(async (req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  try {
    const buf = await readFile(p);
    res.setHeader('Content-Type', MIME[path.extname(p)] || 'application/octet-stream');
    res.end(buf);
  } catch { res.statusCode = 404; res.end('nope'); }
});
await new Promise(r => srv.listen(8399, r));

const b = await launch('about:blank');
try {
  await b.goto('http://127.0.0.1:8399/index.html');
  await new Promise(r => setTimeout(r, 2500));
  const info = await b.eval(`(() => ({
    ready: document.readyState,
    echarts: typeof window.echarts, chart: typeof window.Chart, d3: typeof window.d3,
    hasApp: typeof window.measureMinWidth === 'function' || typeof window.renderAll === 'function',
    bodyLen: document.body.innerText.length,
  }))`);
  console.log('DIST', JSON.stringify(info, null, 2));
  const errs = b.events.filter(e => e.method === 'Log.entryAdded' && e.params.entry.level === 'error')
    .map(e => e.params.entry.text);
  console.log('ERRORS:', JSON.stringify(errs, null, 2));
  const failed = b.events.filter(e => e.method === 'Network.responseReceived' && e.params.response.status >= 400)
    .map(e => ({ status: e.params.response.status, url: e.params.response.url.replace('http://127.0.0.1:8399', '') }));
  console.log('FAILED_RESPONSES:', JSON.stringify(failed, null, 2));
  const bad = failed.filter(f => !f.url.startsWith('/api/') && f.url !== '/favicon.ico');
  console.log(bad.length ? 'ASSET MISSING: ' + JSON.stringify(bad) : 'OK: 只有 /api/* 与浏览器默认的 favicon 缺失（静态服务端没有后端，属预期）');
} catch (e) {
  console.error('FAILED', e.stack);
} finally {
  b.close();
  srv.close();
}
