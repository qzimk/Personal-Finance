// OCR 打包尖刺的浏览器一腿：dist 产物 + headless Chrome 里走完整装配路径——
// 懒加载 vendor 主线程脚本 → createWorker（同源 worker 脚本 + 目录型 corePath + 语言包）
// → 画布识别。CSP 在真实页面里生效，worker-src 'self' / wasm-unsafe-eval / connect-src 'self'
// 任何一条不成立都会在这里炸出来。node tests/tools/ocr-browser-spike.mjs
import { launch } from './cdp.mjs';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..', '..', 'dist');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.gz': 'application/gzip' };
const srv = http.createServer(async (req, res) => {
  const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  try {
    const buf = await readFile(p);
    res.setHeader('Content-Type', MIME[path.extname(p)] || 'application/octet-stream');
    res.end(buf);
  } catch { res.statusCode = 404; res.end('nope'); }
});
await new Promise(r => srv.listen(8412, r));

const b = await launch('about:blank');
try {
  await b.goto('http://127.0.0.1:8412/index.html');
  const r = await b.eval(async () => {
    try {
      const s = document.createElement('script');
      s.src = '/vendor/tesseract/tesseract.min.js';
      await new Promise((ok, no) => { s.onload = ok; s.onerror = () => no(new Error('主线程脚本加载失败')); document.head.appendChild(s); });
      const worker = await window.Tesseract.createWorker('chi_sim+eng', 1, {
        workerPath: '/vendor/tesseract/worker.min.js',
        corePath: '/vendor/tesseract/',
        langPath: '/vendor/tesseract/tessdata/',
        workerBlobURL: false,
      });
      try {
        const c = document.createElement('canvas');
        c.width = 600; c.height = 160;
        const g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, 600, 160);
        g.fillStyle = '#000'; g.font = '28px "Microsoft YaHei", sans-serif';
        g.fillText('余额 8,926.30', 40, 80);
        const { data } = await worker.recognize(c, {}, { blocks: true });
        const words = (data.blocks || []).flatMap(x => x.paragraphs).flatMap(p => p.lines).flatMap(l => l.words);
        return { text: data.text.replace(/\s+/g, ''), words: words.length,
          conf: words.length ? Math.round(words.reduce((n, w) => n + w.confidence, 0) / words.length) : 0 };
      } finally { await worker.terminate(); }
    } catch (e) {
      return { error: String((e && e.message) || e), stack: String(e && e.stack || '').split('\n').slice(0, 4).join(' | ') };
    }
  });
  if (r.error) { console.error('浏览器 OCR 尖刺失败：' + r.error + '\n' + (r.stack || '')); process.exit(1); }
  const okr = r.text.replace(/,/g, '').includes('8926.30') && r.words >= 2 && r.conf >= 60;
  console.log(`浏览器 OCR 尖刺${okr ? '通过' : '失败'}：识别「${r.text}」 ${r.words} 词 平均置信度 ${r.conf}`);
  if (!okr) process.exit(1);
} finally {
  b.close();
  srv.close();
}
