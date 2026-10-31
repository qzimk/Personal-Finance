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

// worker 按会话缓存：中文语言包加载要数秒，一份账单一个 worker 太浪费。
// PDF 视觉通道与手机照片共用这一个缓存——手机上同时开两个 worker 会把 WebView 的堆撑爆；
// 失败不缓存，下一份文件可重试。
let ocrWorkerPromise = null;
export function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = createOcrWorker({ langs: 'chi_sim+eng' }).catch(e => {
      ocrWorkerPromise = null;
      throw e;
    });
  }
  return ocrWorkerPromise;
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

// 图片解码接缝：手机照片要先变成引擎可接受的位图才能读。签名：
// async (bytes, { maxLongEdge }) => { image, width, height, release() }
// 方向必须由宿主转正（EXIF Orientation 没转正的照片在 OCR 眼里就是一堵墙），
// 长边按 maxLongEdge 缩到内存装得下的尺寸，用完必须 release()。
let imageDecoder = null;

export function setOcrImageDecoder(fn) { imageDecoder = fn; }
export function hasOcrImageDecoder() { return !!imageDecoder; }
export function decodeImage(bytes, opts = {}) {
  if (!imageDecoder) throw new Error('本端未注入图片解码器');
  return imageDecoder(bytes, opts);
}

// 送进引擎的位图长边目标（约 216dpi）：太低读不清小字，太高安卓 WebView 内存吃紧。
// PDF 按它算渲染 scale，照片按它缩放原图——两条视觉通道共用一个上限。
const OCR_TARGET_LONG_EDGE = 2600;

// 缩放尺寸由内核算、两边宿主各自照着画：这条算式 Node 与 WebView 必须一致，
// 否则「测试里认得出、手机上认不出」这种差异没法排查。只缩不放大——
// 放大不带来信息，只把安卓的内存吃掉。
function fitLongEdge(width, height, maxLongEdge = OCR_TARGET_LONG_EDGE) {
  const long = Math.max(width, height);
  const s = maxLongEdge > 0 && long > maxLongEdge ? maxLongEdge / long : 1;
  return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}

function abortError() {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}

export { OCR_TARGET_LONG_EDGE, fitLongEdge, abortError };
