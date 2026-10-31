// PDF 解析：pdf.js 取带坐标的文本项 → 按 y 聚行、按表头词定列 → 还原成二维表，
// 再交给 normalize 的 mapColumns / rowsToTransactions，字段语义与表格来源完全一致。
// 无文本层 / 编码异常的页走视觉通道：宿主注入的渲染器把页光栅化成位图，OCR 引擎
// 识别出带坐标的词，翻转 y 后与文本项同形，此后全部复用同一条聚行定列管线。
// 那条管线本身不在这里——它与手机照片通道共用一份，见 core/table.js；本文件只留下
// 「与 PDF 有关」的部分：取文本项、判页有没有文本层、把页渲染成位图。
import { toBytes } from './bytes.js';
import { mapColumns, rowsToTransactions } from './normalize.js';
import { getOcrWorker, hasOcrEngine, hasOcrRenderer, renderPdfPage, OCR_TARGET_LONG_EDGE, abortError } from './ocr.js';
import { NOISE_ROW, groupRows, buildColumns, to2D, findHeaderRow, premerge, verifyBalanceChain, ocrWordsToItems } from './table.js';

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

// cmaps 目录（CJK 字体必需）由宿主给 URL：Node 侧是 file://，WebView 侧是随包资源地址。
// 尾斜杠不能少，pdf.js 会直接拼接文件名并校验。
let cMapUrl = '';
function setCMapUrl(url) { cMapUrl = url ? (url.endsWith('/') ? url : url + '/') : ''; }

const MIN_PAGE_CHARS = 60;

// —— 逐页取文本项，聚成「行 → 单元格」——
// 空白项必须丢弃：账单 PDF 常用空格填充对齐，若保留会抹平列间隙、把整行粘成一个单元格
function toItems(rawItems) {
  return rawItems
    .filter(it => typeof it.str === 'string' && it.str.trim().length)
    .map(it => {
      const size = Math.abs(it.transform[0]) || it.height || 8;
      return {
        str: it.str.trim(),
        x: it.transform[4],
        y: it.transform[5],
        w: it.width || size * it.str.length * 0.5,
        h: it.height || size,
      };
    });
}

const OCR_MAX_SCALE = 3;

async function ocrPage(doc, pageNo, worker) {
  const page = await doc.getPage(pageNo);
  const vpUnit = page.getViewport({ scale: 1 });
  const scale = Math.min(OCR_MAX_SCALE, OCR_TARGET_LONG_EDGE / Math.max(vpUnit.width, vpUnit.height));
  const img = await renderPdfPage(page, scale);
  try {
    const { data } = await worker.recognize(img.image, {}, { blocks: true });
    const words = (data.blocks || []).flatMap(b => b.paragraphs || []).flatMap(p => p.lines || []).flatMap(l => l.words || []);
    return groupRows(ocrWordsToItems(words, img.width, img.height, vpUnit.width, vpUnit.height));
  } finally {
    if (img.release) img.release();
  }
}

async function parsePdf(buffer, sourceFile, unitKey, ctx = {}) {
  const source = `${sourceFile}#PDF`;
  const key = `${unitKey || sourceFile}#PDF`;
  const { onProgress, signal } = (ctx && ctx.ocr) || {};
  const pdfjs = await loadPdfjs();
  const docTask = pdfjs.getDocument({
    data: toBytes(buffer),
    cMapUrl,
    cMapPacked: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const doc = await docTask.promise;
  try {
    const numPages = doc.numPages;
    const pageInfos = [];
    const textPageRows = [];
    let noiseRows = 0;
    for (let p = 1; p <= numPages; p++) {
      const page = await doc.getPage(p);
      const { items } = await page.getTextContent();
      const list = toItems(items);
      const rows = groupRows(list);
      const text = list.map(i => i.str).join('');
      const chars = text.replace(/\s/g, '').length;
      const garbled = !!chars && (text.match(/[^\S]/g) || []).filter(ch => ch.charCodeAt(0) === 0xFFFD || (ch.charCodeAt(0) >= 0xE000 && ch.charCodeAt(0) <= 0xF8FF)).length / chars >= 0.01;
      const usable = chars >= MIN_PAGE_CHARS && !garbled;
      pageInfos.push({ page: p, chars, rows: rows.length, textLayer: usable, garbled });
      if (usable) textPageRows.push({ page: p, rows, channel: 'pdf-text' });
      rows.forEach(r => { if (NOISE_ROW.test(r.cells.map(c => c.str).join(' ').trim())) noiseRows++; });
    }

    const imagePages = pageInfos.filter(i => !i.textLayer && !i.garbled).map(i => i.page);
    const garbledPages = pageInfos.filter(i => i.garbled).map(i => i.page);
    const base = {
      kind: 'pdf', file: sourceFile, pages: numPages,
      textPages: pageInfos.length - imagePages.length - garbledPages.length,
      imagePages, garbledPages, noiseRows,
    };

    // 无文本层 / 编码异常的页交给视觉通道。引擎或渲染器未注入（如快照端）时保持旧的 needs-ocr 语义。
    const ocrPages = [...imagePages, ...garbledPages].sort((a, b) => a - b);
    const canOcr = ocrPages.length > 0 && hasOcrEngine() && hasOcrRenderer();
    const ocrRowPages = [];
    let ocrFailed = null;
    if (canOcr) {
      try {
        const worker = await getOcrWorker();
        for (let i = 0; i < ocrPages.length; i++) {
          if (signal && signal.aborted) throw abortError();
          const p = ocrPages[i];
          if (onProgress) onProgress({ file: sourceFile, page: p, index: i, total: ocrPages.length });
          ocrRowPages.push({ page: p, rows: await ocrPage(doc, p, worker), channel: 'pdf-ocr' });
        }
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        ocrFailed = `OCR 视觉通道失败：${e.message}`;
      }
    }

    // 行页按页码归并：文本页与 OCR 页交错时保持账单的行序，余额链才能跨页连续
    const rowPages = [...textPageRows, ...ocrRowPages].sort((a, b) => a.page - b.page);

    const notes = [];
    if (imagePages.length) notes.push(`${imagePages.length} 页无文本层（图片）${canOcr ? '' : '，未解析'}`);
    if (garbledPages.length) notes.push(`${garbledPages.length} 页文本层编码异常（字体缺 ToUnicode）${canOcr ? '' : '，未解析'}`);
    if (ocrFailed) notes.push(ocrFailed);
    else if (ocrRowPages.length && ocrRowPages.length < ocrPages.length) notes.push(`OCR 完成 ${ocrRowPages.length}/${ocrPages.length} 页`);
    else if (ocrRowPages.length) notes.push(`${ocrRowPages.length} 页经 OCR 视觉通道识别（金额请复核）`);

    if (!rowPages.length) {
      // 没有任何行页：没有待 OCR 页也无文本 → empty；OCR 跑了但没认出表格 → unrecognized；
      // 有待 OCR 页但引擎缺失/失败 → needs-ocr（修好引擎后重扫可解）
      const status = !ocrPages.length ? 'empty' : (canOcr && !ocrFailed ? 'unrecognized' : 'needs-ocr');
      if (canOcr && !ocrFailed && status === 'unrecognized') notes.push('OCR 后未识别到交易表格');
      return { rows: [], report: { ...base, ocrPages: ocrRowPages.map(x => x.page), rows: 0, status, notes } };
    }

    // 表头从第一个能定位到它的行页找：纯扫描件的第一页可能只有封面字样
    let header = null, headerEntry = null;
    for (const entry of rowPages) {
      header = findHeaderRow(entry.rows);
      if (header) { headerEntry = entry; break; }
    }
    if (!header) {
      notes.push('未能在文本层中定位表头行');
      return { rows: [], report: { ...base, ocrPages: ocrRowPages.map(x => x.page), rows: 0, status: 'unrecognized', notes } };
    }
    const cols = buildColumns(header.cells);

    const dataRows = [];
    const rowMeta = [];
    rowPages.forEach(entry => {
      entry.rows.forEach((r, ri) => {
        if (entry === headerEntry && ri <= header.index) return;
        const line = r.cells.map(c => c.str).join(' ').trim();
        if (!line) return;
        if (NOISE_ROW.test(line)) return;
        if (entry !== headerEntry && r.cells.length === header.cells.length &&
          r.cells.every((c, i) => c.str.trim() === header.cells[i].str.trim())) return;
        dataRows.push(r);
        if (entry.channel === 'pdf-ocr') {
          const confs = r.cells.map(c => c.conf).filter(v => v != null);
          rowMeta.push({
            channel: 'pdf-ocr',
            conf: confs.length ? Math.round(Math.min(...confs)) / 100 : null,
            reviewState: 'pending',
          });
        } else {
          rowMeta.push({ channel: 'pdf-text' });
        }
      });
    });

    const headerCells = cols.map(c => c.header);
    const table = to2D(dataRows, cols);
    const { mergedTime, balanceCol } = premerge(table, cols);
    const head = headerCells.slice();
    if (mergedTime >= 0) {
      head[mergedTime] = '';
      for (const r of table) r[mergedTime] = '';
      notes.push('日期与时间列已合并');
    }
    if (balanceCol >= 0) head[balanceCol] = '';

    const mapping = mapColumns(head);
    const rows = rowsToTransactions([head, ...table], mapping, 0, source, { channel: 'pdf-text', balanceCol, unitKey: key, rowMeta });
    const chain = verifyBalanceChain(rows);
    if (noiseRows) notes.push(`已剔除 ${noiseRows} 行表头/页眉/合计`);
    if (chain.present >= 2 && chain.broken) notes.push(`余额链 ${chain.checked} 处校验中 ${chain.broken} 处断裂`);
    if (!rows.length) notes.push(ocrRowPages.length ? '文本层/OCR 可读但未解析出交易行' : '文本层可读但未解析出交易行');

    // 有 OCR 行就保持 partial：机器自己没说清过这些金额，是否撤销文件级警告由复核队列在 store 侧判定
    const partial = imagePages.length + garbledPages.length > 0;
    return {
      rows,
      report: {
        ...base,
        ocrPages: ocrRowPages.map(x => x.page),
        rows: rows.length, tableRows: table.length,
        balanceChain: chain,
        status: rows.length ? (partial ? 'partial' : 'full') : 'unrecognized',
        notes,
      },
    };
  } finally {
    await docTask.destroy();
  }
}

export { parsePdf, setCMapUrl };
