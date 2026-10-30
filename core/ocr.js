// OCR 视觉通道的引擎接缝。内核不直接 import 引擎——WebView 端用 vendor 静态脚本、
// Node 端用 npm 包，宿主按 setUnrarWasm / setCMapUrl 的注入模式把工厂交进来。
// 工厂签名：async ({ langs, onProgress, signal }) => worker
// worker 约定：async recognize(image) => { text, words:[{ text, confidence, bbox }] }、terminate()
let engineFactory = null;

export function setOcrEngine(fn) { engineFactory = fn; }
export function hasOcrEngine() { return !!engineFactory; }

export async function createOcrWorker(opts = {}) {
  if (!engineFactory) throw new Error('本端未注入 OCR 引擎');
  return engineFactory(opts);
}

// PDF 页渲染接缝：OCR 前要把 pdf.js 的页光栅化成位图。浏览器/WebView 用 DOM canvas，
// Node 用 @napi-rs/canvas——同样按宿主注入。签名：async (page, scale) =>
// { image（引擎可接受的位图：canvas / PNG Buffer）, width, height, release() }
let pdfRenderer = null;

export function setPdfPageRenderer(fn) { pdfRenderer = fn; }
export function hasOcrRenderer() { return !!pdfRenderer; }
export function renderPdfPage(page, scale) {
  if (!pdfRenderer) throw new Error('本端未注入 PDF 页渲染器');
  return pdfRenderer(page, scale);
}
