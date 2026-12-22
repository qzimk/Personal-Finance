// Node 宿主适配器：内核（scan/normalize/dedup/解析器）只做计算，不碰文件系统；
// 目录遍历、平台资源与能力声明都由这里注入。桌面端用这份实现，
// 移动端各自实现同一组接口（Android SAF / iPadOS Files / 分享导入）。
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { createRequire } from 'module';
import { VENDOR } from '../core/vendor-assets.js';
import { walkFiles as walk } from '../core/walk.js';
import { setOcrEngine, setPdfPageRenderer, setOcrImageDecoder, fitLongEdge } from '../core/ocr.js';
import { createFileLedger, assembleLedger, LEDGER_FORMAT } from '../core/ledger.js';

// 本端能做到什么程度，前端据此决定开放哪些入口（同一份数据模型，能力不同而已）
// 数据目录与 server/index.js 取的是同一个：账本真实路径要在界面上给用户看
const DATA_DIR = process.env.PF_DATA_DIR || path.join(import.meta.dirname, '..', 'data');
const caps = {
  // folderWatch / multiImport / shareIntake 已删除：前端从来没读过它们，
  // 留着只是让「能力声明」比真实行为好看，界面上却没有任何对应功能
  folderPick: false,   // 没有原生目录对话框，账本文件夹靠手敲路径
  folderImport: true,
  typedPath: true,
  // 单文件导入：界面跑在浏览器里，文件选择器由浏览器给（<input type=file>），
  // 选出来的字节走 POST /api/imports 交给服务端内核解析。这一端能做的事与桌面壳相同，
  // 差的只是「谁弹对话框」——能力位必须如实开放，否则按钮会被禁用，服务端接口等于没人用得上
  filePick: true,
  nativeSave: false,   // 没有原生保存对话框：导出与快照走浏览器下载链接
  stateFile: path.join(DATA_DIR, 'state.json'),  // 账本真实路径（界面底部显示）
};

// 递归收集账单文件与压缩包：遍历规则在 core/walk.js（三端共用一份），
// 这里只回答「这一层有什么」与「按路径取字节」。
async function walkFiles(root, opts) {
  return walk(root, {
    ...opts,
    label: root,
    list: dir => fs.readdirSync(dir, { withFileTypes: true }).map(e => ({
      name: e.name,
      dir: e.isDirectory(),
      link: e.isSymbolicLink(),
      token: path.join(dir, e.name),
    })),
    // 交出独立缓冲区的 Uint8Array：Node 的 Buffer 既是 Buffer 构造器、又常常是共享池的视图，
    // pdf.js 一类内核依赖会直接拒收
    read: token => new Uint8Array(fs.readFileSync(token)),
    sizeOf: token => fs.statSync(token).size,
  });
}

// 快照内联需要的同源静态资源文本：public 下的前端文件与清单里的三方库。
// 与浏览器宿主同名同参，内核因此不必知道自己跑在哪一端
const PUB = new Set(['index.html', 'styles.css', 'app.js']);
function assets(name) {
  if (PUB.has(name)) return fs.readFileSync(path.join(import.meta.dirname, '..', 'public', name), 'utf8');
  const rel = VENDOR[name];
  if (!rel) throw new Error(`未知资源：${name}`);
  return fs.readFileSync(path.join(import.meta.dirname, '..', 'node_modules', rel), 'utf8');
}

function isDirectory(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

// 内核需要的二进制资源：wasm 字节与 CJK 字体映射目录，Node 侧从 node_modules 读，
// 浏览器/WebView 侧由打包资源提供同名接口
function install({ setUnrarWasm, setCMapUrl }) {
  try {
    setUnrarWasm(fs.readFileSync(createRequire(import.meta.url).resolve('node-unrar-js/dist/js/unrar.wasm')));
  } catch (e) {
    console.warn('unrar.wasm 载入失败，.rar 压缩包将无法解析:', e.message);
  }
  // pdf.js 用 URL 加载 cmaps，Windows 反斜杠要转成 file:// 且必须带尾斜杠
  const root = path.join(import.meta.dirname, '..', 'node_modules', 'pdfjs-dist', 'cmaps');
  setCMapUrl(pathToFileURL(root).href + '/');
  // OCR 引擎懒注入：只记工厂不建 worker，首次遇到 needs-ocr 文件才真正 import tesseract.js；
  // 语言包指向仓库内 vendored 目录（与 WebView 端同一份），离线可跑
  setOcrEngine(async ({ langs = 'chi_sim+eng' } = {}) => {
    const T = await import('tesseract.js');
    return T.createWorker(langs, 1, {
      langPath: path.join(import.meta.dirname, '..', 'public', 'vendor', 'tesseract', 'tessdata'),
      cachePath: path.join(import.meta.dirname, '..', 'node_modules', '.cache', 'tesseract'),
    });
  });
  // PDF 页光栅化（视觉通道前置步骤）：Node 侧没有 DOM canvas，用 @napi-rs/canvas
  // 画完编码成 PNG Buffer 交给引擎——tesseract.js 两种形态都收
  setPdfPageRenderer(async (page, scale) => {
    const { createCanvas } = await import('@napi-rs/canvas');
    const vp = page.getViewport({ scale });
    const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
    const ctx2d = canvas.getContext('2d');
    ctx2d.fillStyle = '#ffffff';
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx2d, viewport: vp }).promise;
    const png = await canvas.encode('png');
    return { image: png, width: canvas.width, height: canvas.height, release: () => {} };
  });
  // 图片解码（手机照片通道）：缩放算法走内核的 fitLongEdge，与 WebView 端同一份。
  // @napi-rs/canvas 不读 EXIF 方向，所以这里只当图是正的——测试夹具因此用正立的 PNG；
  // 真实照片带 EXIF 转正的那一条只能在设备上验（WebView 端由浏览器按 EXIF 摆正）。
  setOcrImageDecoder(async (bytes, opts = {}) => {
    const { loadImage, createCanvas } = await import('@napi-rs/canvas');
    const img = await loadImage(Buffer.from(bytes));
    const size = fitLongEdge(img.width, img.height, opts.maxLongEdge);
    const canvas = createCanvas(size.width, size.height);
    const ctx2d = canvas.getContext('2d');
    ctx2d.fillStyle = '#ffffff';
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
    const png = await canvas.encode('png');
    return { image: png, width: canvas.width, height: canvas.height, release: () => {} };
  });
}

// 账本落盘（core/ledger.js 的格式）需要的文件系统能力：只这七件事，WebView 端用插件文件系统
// 实现同一组签名。读一个不存在的文件返回 null（不是错误），其它失败必须抛——「没有账本」与
// 「账本读不了」是两件事，后者按空账本跑会覆盖真实数据
const ledgerIo = {
  async readText(p) {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  },
  async writeText(p, text) { fs.writeFileSync(p, text); },
  async rename(from, to) { fs.renameSync(from, to); },
  async exists(p) { return fs.existsSync(p); },
  async remove(p) { try { fs.rmSync(p, { force: true }); } catch { /* 已经不在了 */ } },
  async list(dir) {
    try { return fs.readdirSync(dir); } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  },
  async mkdir(dir) { fs.mkdirSync(dir, { recursive: true }); },
};

// 一个数据目录下的账本（提交文件 + 大对象），Express 壳与测试工具用法相同
function openLedger(dir) {
  return createFileLedger({ dir, io: ledgerIo });
}

// 同步读全一本账：验证脚本要在服务进程之外断言「盘上到底存了什么」，
// 必须走与宿主同一份拼装规则（自己再写一遍解析就等于允许两份事实漂移）
function readLedgerSync(dir) {
  const text = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  const json = JSON.parse(text);
  if (!json || json.format !== LEDGER_FORMAT) return json; // 老账本：整包 JSON 原样
  const read = sha => (sha ? JSON.parse(fs.readFileSync(path.join(dir, 'ledger', `${sha}.json`), 'utf8')) : null);
  return assembleLedger(json, read);
}

export { caps, walkFiles, isDirectory, assets, install, ledgerIo, openLedger, readLedgerSync };

