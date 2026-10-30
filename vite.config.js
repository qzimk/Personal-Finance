// Vite 在这个仓库里做两件事：
// 1) dev：不打包，让浏览器按原生 ESM 直接跑到 core/ 内核和 node_modules 依赖上。
//    root 设在仓库根（不是 public），于是 /public/app.js 里的 '../core/store.js' 与 'xlsx' 这类裸包名都能解析；
//    /vendor 下的三方库与 pdf.js 资源用共享清单代理，和 Express 壳完全同源，两端不必各拷一份。
// 2) build：给 Tauri/WebView 出一份 dist。产物刻意保持与 public/ 源码逐字同形
//    （index.html + styles.css + 单个 app.js + vendor/），因为快照内联是按 index.html 里的
//    <script src="app.js"> 这类标签文本匹配的，一旦哈希改名或拆 chunk 就会生成打不开的快照。
//    app.js 打成单文件 IIFE：动态 import 全部内联，双击 file:// 打开也能跑。
import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vite';
import { VENDOR, CMAPS_DIR } from './core/vendor-assets.js';

const ROOT = import.meta.dirname;
const PUB = (...p) => path.join(ROOT, 'public', ...p);
const NM = rel => path.join(ROOT, 'node_modules', rel);
const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm' };

// /vendor 在 dev 的解析规则（出货形态不用它：express.static 与 dist 里的真实目录天然同名）。
// name 是 URL 去掉挂载前缀 /vendor 之后的那一段——connect 把前缀连斜杠一起剥掉，所以 name 自带
// 目录层级（tesseract/worker.min.js），拼路径时不能再补一层：补了就一直 404，预览窗口里
// 扫描件导入 0 行、页面还不报错（2026-10-29 用户报「示例文件解析不出来」查到的就是它）。
export function vendorFile(name) {
  if (!name || name.includes('..')) return null;
  const repo = PUB('vendor', name);            // OCR 引擎随包放在 public/vendor 下，不在 node_modules 清单里
  const npm = name.startsWith('cmaps/')
    ? NM(path.join(CMAPS_DIR, name.slice('cmaps/'.length)))
    : VENDOR[name] ? NM(VENDOR[name]) : null;  // 三方库按共享清单从 node_modules 取
  return [repo, npm].find(p => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
}

function vendorServe() {
  return {
    name: 'pf-vendor',
    configureServer(server) {
      server.middlewares.use('/vendor', (req, res, next) => {
        const file = vendorFile(decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, ''));
        if (!file) return next();
        res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
        fs.createReadStream(file).pipe(res);
      });
    },
  };
}

// 构建产物里 index.html 不走 Vite 的 html 管道（它会哈希改名并注入 module preload），
// 而是原样投递源码 + 按清单把三方资源落到 dist/vendor，路径与 dev 完全一致。
function distMirror() {
  const copy = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  };
  return {
    name: 'pf-dist-mirror',
    closeBundle() {
      const out = path.join(ROOT, 'dist');
      copy(PUB('index.html'), path.join(out, 'index.html'));
      copy(PUB('styles.css'), path.join(out, 'styles.css'));
      for (const [name, rel] of Object.entries(VENDOR)) copy(NM(rel), path.join(out, 'vendor', name));
      for (const f of fs.readdirSync(NM(CMAPS_DIR))) copy(path.join(NM(CMAPS_DIR), f), path.join(out, 'vendor', 'cmaps', f));
      // OCR 引擎资产整目录镜像（public/vendor/tesseract：主线程脚本/worker/lstm 内核/语言包）
      const tess = PUB('vendor', 'tesseract');
      if (fs.existsSync(tess)) fs.cpSync(tess, path.join(out, 'vendor', 'tesseract'), { recursive: true });
    },
  };
}

export default defineConfig({
  root: ROOT,
  publicDir: false,
  plugins: [vendorServe(), distMirror()],
  optimizeDeps: { include: ['xlsx', 'fflate', 'js-md5', 'pdfjs-dist/legacy/build/pdf.mjs'] },
  // open 关掉：Tauri 壳自己会开窗，dev 时不必再弹浏览器标签
  server: { port: 5273, strictPort: true, fs: { allow: [ROOT] } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    lib: { name: 'PFApp', entry: PUB('app.js'), formats: ['iife'], fileName: () => 'app.js' },
    // 单文件：所有动态 import 内联，产物里没有 chunk，快照与离线双击才不依赖相对路径解析
    rollupOptions: { output: { inlineDynamicImports: true, entryFileNames: 'app.js' } },
  },
});
