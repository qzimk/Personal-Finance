// Node 侧 OCR 注入（测试用）：与 hosts/node.js 同源的引擎工厂 + PDF 页渲染器。
// formats.test.js 用它把扫描件夹具走完整条视觉通道；生产装配仍在宿主里。
import path from 'path';

export function installNodeOcr(ROOT) {
  return Promise.all([
    import('../../core/ocr.js'),
    import('tesseract.js'),
    import('@napi-rs/canvas'),
  ]).then(([{ setOcrEngine, setPdfPageRenderer }, T, { createCanvas }]) => {
    setOcrEngine(async ({ langs = 'chi_sim+eng' } = {}) => T.createWorker(langs, 1, {
      langPath: path.join(ROOT, 'public', 'vendor', 'tesseract', 'tessdata'),
      cachePath: path.join(ROOT, 'node_modules', '.cache', 'tesseract'),
    }));
    setPdfPageRenderer(async (page, scale) => {
      const vp = page.getViewport({ scale });
      const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
      const ctx2d = canvas.getContext('2d');
      ctx2d.fillStyle = '#ffffff';
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx2d, viewport: vp }).promise;
      const png = await canvas.encode('png');
      return { image: png, width: canvas.width, height: canvas.height, release: () => {} };
    });
  });
}
