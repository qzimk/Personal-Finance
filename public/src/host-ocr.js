// OCR 引擎（tesseract.js）在浏览器 / WebView 两端的装配，宿主共用。
// 主线程 API 走 vendor 静态脚本懒加载：不进 vite 单文件 bundle、不进快照，
// 首次用到 OCR 才加载；worker/wasm/语言包都在 /vendor/tesseract/ 下随包分发，全程离线。
import { setOcrEngine, setPdfPageRenderer, setOcrImageDecoder, fitLongEdge } from '../../core/ocr.js';

let loading = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = new URL('/vendor/tesseract/tesseract.min.js', location.href).href;
      s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error('OCR 引擎脚本加载异常')));
      s.onerror = () => { loading = null; reject(new Error('OCR 引擎脚本加载失败')); };
      document.head.appendChild(s);
    });
  }
  return loading;
}

export function installOcrEngine() {
  setOcrEngine(async ({ langs = 'chi_sim+eng', onProgress } = {}) => {
    const T = await loadTesseract();
    // workerBlobURL:false —— worker 直接以同源脚本起（CSP worker-src 'self'），
    // corePath 给目录让 worker 按 SIMD 能力自选 lstm 内核变体
    return T.createWorker(langs, 1, {
      workerPath: new URL('/vendor/tesseract/worker.min.js', location.href).href,
      corePath: new URL('/vendor/tesseract/', location.href).href,
      langPath: new URL('/vendor/tesseract/tessdata/', location.href).href,
      workerBlobURL: false,
      logger: m => { if (onProgress && m && m.status) onProgress(m); },
    });
  });
  // PDF 页光栅化：页画到离屏 canvas 上直接交给引擎。内核按页调 release()，
  // 安卓 WebView 的堆很小，长边限幅（内核侧定 scale）+ 逐页释放是硬要求
  setPdfPageRenderer(async (page, scale) => {
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(vp.width));
    canvas.height = Math.max(1, Math.ceil(vp.height));
    const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    ctx2d.fillStyle = '#ffffff';
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx2d, viewport: vp }).promise;
    return {
      image: canvas, width: canvas.width, height: canvas.height,
      release: () => { canvas.width = 0; canvas.height = 0; },
    };
  });
  // 手机照片解码：EXIF 方向必须在这里转正——竖着拍的照片在 OCR 眼里是一堵躺着的墙，
  // 转不成就读不出行（imageOrientation:'from-image' 让浏览器按 EXIF 摆正，WebChrome/WebView 都支持）。
  // 尺寸按内核算的长边上限缩（手机原图 4000px 起，直接喂会把 WebView 的堆撑爆），
  // 再铺一层白底：截图常带透明通道，透明在引擎那里等于黑底白字，认不得。
  setOcrImageDecoder(async (bytes, opts = {}) => {
    const blob = new Blob([bytes]);
    let bmp;
    try {
      bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
      bmp = await createImageBitmap(blob); // 老引擎不认选项包也得尽量读，方向错了由复核兜住
    }
    try {
      const size = fitLongEdge(bmp.width, bmp.height, opts.maxLongEdge);
      const canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      const ctx2d = canvas.getContext('2d', { willReadFrequently: true });
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);
      ctx2d.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      return {
        image: canvas, width: canvas.width, height: canvas.height,
        release: () => { canvas.width = 0; canvas.height = 0; bmp.close(); },
      };
    } catch (e) {
      bmp.close();
      throw e;
    }
  });
}
