// PDF 解析：pdf.js 取带坐标的文本项 → 按 y 聚行、按表头词定列 → 还原成二维表，
// 再交给 normalize 的 mapColumns / rowsToTransactions，字段语义与表格来源完全一致。
// 无文本层 / 编码异常的页走视觉通道：宿主注入的渲染器把页光栅化成位图，OCR 引擎
// 识别出带坐标的词，翻转 y 后与文本项同形，此后全部复用同一条聚行定列管线。
import { toBytes } from './bytes.js';
import { mapColumns, rowsToTransactions, bestField } from './normalize.js';
import { createOcrWorker, hasOcrEngine, hasOcrRenderer, renderPdfPage } from './ocr.js';

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

// cmaps 目录（CJK 字体必需）由宿主给 URL：Node 侧是 file://，WebView 侧是随包资源地址。
// 尾斜杠不能少，pdf.js 会直接拼接文件名并校验。
let cMapUrl = '';
function setCMapUrl(url) { cMapUrl = url ? (url.endsWith('/') ? url : url + '/') : ''; }

const HEADER_HINTS = /(日期|时间|金额|交易|摘要|附言|对方|账户|余额|流水|序号|状态|币种|户名|记账)/;
const NOISE_ROW = /^(小计|合计|共计|总计|本页合计|累计|第\s*\d+\s*页|页\s*\d+|共\s*\d+\s*页|首页|客户名称|查询时间|打印时间|账号[:：]|币种[:：])/;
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

// 同一行内的相邻项按间隙合并成一个单元格
function groupRows(items) {
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  for (const it of items) {
    let row = null;
    for (let k = rows.length - 1; k >= 0 && k >= rows.length - 4; k--) {
      if (Math.abs(rows[k].y - it.y) <= Math.max(1.6, Math.min(it.h, rows[k].h) * 0.6)) { row = rows[k]; break; }
    }
    if (row) { row.cells.push(it); row.h = Math.max(row.h, it.h); }
    else rows.push({ y: it.y, h: it.h, cells: [it] });
  }
  return rows.map(r => {
    r.cells.sort((a, b) => a.x - b.x);
    const cells = [];
    for (const c of r.cells) {
      const prev = cells[cells.length - 1];
      const avgW = c.w / Math.max(1, c.str.length);
      const gap = prev ? c.x - (prev.x + prev.w) : Infinity;
      if (prev && gap <= Math.max(1.6, avgW * 1.4) && gap > -avgW) {
        prev.str += c.str;
        prev.w = c.x + c.w - prev.x;
        // 置信度随合并传播取最小：一个单元格由多个词拼成时，整体可信度取决于最差的那个词
        if (c.conf != null) prev.conf = prev.conf == null ? c.conf : Math.min(prev.conf, c.conf);
      } else {
        cells.push({ str: c.str, x: c.x, w: c.w, conf: c.conf });
      }
    }
    return { y: r.y, cells };
  });
}

// —— 表头列区间：边界取相邻表头中心的中点 ——
function buildColumns(headerCells) {
  const cols = headerCells.map((c, i) => ({
    header: c.str.trim(),
    center: c.x + c.w / 2,
    left: c.x,
    right: c.x + c.w,
    index: i,
  }));
  cols.forEach((c, i) => {
    c.lo = i ? (cols[i - 1].center + c.center) / 2 : -Infinity;
    c.hi = i < cols.length - 1 ? (c.center + cols[i + 1].center) / 2 : Infinity;
  });
  return cols;
}

const NUMERIC_CELL = /^[\d,，.¥￥%()+\-]+$/;

function assignColumn(cols, cell) {
  const center = cell.x + cell.w / 2;
  let best = -1, bestD = Infinity;
  cols.forEach((c, i) => {
    if (center >= c.lo && center <= c.hi) {
      const d = Math.abs(center - c.center);
      if (d < bestD) { bestD = d; best = i; }
    }
  });
  if (best >= 0) return best;
  let nearest = 0, nd = Infinity;
  cols.forEach((c, i) => {
    const d = Math.abs(center - c.center);
    if (d < nd) { nd = d; nearest = i; }
  });
  // 界外的数字单元格（右对齐金额超出表头宽度）改按右边界就近归列
  if (NUMERIC_CELL.test(cell.str.replace(/\s/g, ''))) {
    const rightEdge = cell.x + cell.w;
    let rb = nearest, rd = nd;
    cols.forEach((c, i) => {
      const d = Math.abs(rightEdge - c.right);
      if (d < rd - 0.5) { rd = d; rb = i; }
    });
    return rb;
  }
  return nearest;
}

function to2D(pageRows, cols) {
  return pageRows.map(row => {
    const arr = new Array(cols.length).fill('');
    for (const c of row.cells) {
      const i = assignColumn(cols, c);
      const v = c.str.trim();
      if (!v) continue;
      arr[i] = arr[i] ? `${arr[i]} ${v}` : v;
    }
    return arr;
  });
}

function findHeaderRow(rows) {
  let best = null;
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const cells = rows[i].cells;
    if (cells.length < 3) continue;
    const fields = new Set(cells.map(c => bestField(c.str.trim())).filter(Boolean));
    const hints = cells.filter(c => HEADER_HINTS.test(c.str)).length;
    const hasCore = fields.has('date') && (fields.has('amount') || fields.has('incomeAmount') || fields.has('expenseAmount'));
    const score = hints + fields.size * 2 + (hasCore ? 12 : 0);
    if (!best || score > best.score) best = { index: i, score, cells };
  }
  return best && best.score >= 14 ? best : null;
}

// 「日期」+「时间」两列合成完整时间；余额列单独保留给余额链校验
function premerge(table, cols) {
  const dateCol = cols.findIndex(c => bestField(c.header) === 'date');
  let mergedTime = -1;
  if (dateCol >= 0) {
    for (let i = 0; i < cols.length; i++) {
      if (i === dateCol || !/时间|时刻/.test(cols[i].header)) continue;
      const sample = table.slice(0, 15).map(r => r[i]).filter(Boolean);
      if (sample.length && sample.every(v => /^\d{1,2}[:.]\d{2}([:.]\d{2})?$/.test(v))) {
        for (const r of table) if (r[i]) r[dateCol] = `${r[dateCol]} ${r[i]}`.trim();
        mergedTime = i;
        break;
      }
    }
  }
  const balanceCol = cols.findIndex(c => /余额/.test(c.header) || /balance/i.test(c.header));
  return { mergedTime, balanceCol };
}

// 余额链：prev ± 本笔金额 == 本笔余额。数字读错时它一定断，比任何自报分数可靠。
function verifyBalanceChain(rows) {
  const withBal = rows.filter(r => r.balance != null);
  if (withBal.length < 2) return { checked: 0, broken: 0, present: withBal.length };
  let checked = 0, broken = 0;
  withBal[0].balanceOk = null;
  for (let i = 1; i < withBal.length; i++) {
    const prev = withBal[i - 1], cur = withBal[i];
    const expect = cur.direction === 'income' ? cur.amount : cur.direction === 'expense' ? -cur.amount : null;
    if (expect == null) { cur.balanceOk = null; continue; }
    const ok = Math.abs((cur.balance - prev.balance) - expect) < 0.011;
    cur.balanceOk = ok;
    checked++;
    if (!ok) { broken++; cur.balanceExpected = +(prev.balance + expect).toFixed(2); }
  }
  return { checked, broken, present: withBal.length };
}

// —— 视觉通道 ——
// 引擎 worker 按会话缓存：一份账单一个 worker 太浪费（中文语言包加载就要数秒），
// 多份扫描件连着扫时全部复用同一个；失败不缓存，下一份文件可重试。
let ocrWorkerPromise = null;
function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = createOcrWorker({ langs: 'chi_sim+eng' }).catch(e => {
      ocrWorkerPromise = null;
      throw e;
    });
  }
  return ocrWorkerPromise;
}

// OCR 词 → 文本项：坐标从图像像素空间（y 向下）换算到 PDF 用户空间（y 向上），
// 换算系数按页各自计算，因此每页可以用不同的渲染分辨率而列区间仍然对得上。
// 两类 OCR 噪声必须在这里清洗：
// 1. 纯标点词（表格线/列间隙被幻读成引号）会把相邻两列桥接成一个单元格；
// 2. tesseract 的 bbox 是墨迹范围，宽度忽大忽小（一个「京」的框能盖住相邻四个字，
//    「有」只有半个字宽），聚行的间隙合并拿它当字距会又粘又裂——按字符类别折算出
//    「应有字宽」（全角≈字高、字母数字≈半个字高）替代实测宽。
function advanceWidth(text, h) {
  let w = 0;
  for (const ch of text) w += /[\u2E80-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u3000-\u303F\uFF00-\uFFEF]/.test(ch) ? h : h * 0.55;
  return w;
}

function ocrWordsToItems(words, imgW, imgH, unitW, unitH) {
  const pxX = unitW / imgW, pxY = unitH / imgH;
  return words
    .filter(w => w && typeof w.text === 'string' && /[\p{L}\p{N}]/u.test(w.text) && w.bbox)
    .map(w => {
      const str = w.text.trim();
      const h = (w.bbox.y1 - w.bbox.y0) * pxY;
      return {
        str,
        x: w.bbox.x0 * pxX,
        y: (imgH - w.bbox.y1) * pxY,
        w: advanceWidth(str, h),
        h,
        conf: w.confidence,
      };
    })
    // 孤立单字低置信多为列间隙幻读（真实单字极少低于 70）；多字词保守保留，交给行级复核
    .filter(it => !(it.str.length === 1 && it.conf < 70));
}

const OCR_TARGET_LONG_EDGE = 2600; // 渲染长边目标（约 216dpi），太低读不清小字，太高安卓 WebView 内存吃紧
const OCR_MAX_SCALE = 3;

function abortError() {
  const e = new Error('已取消');
  e.name = 'AbortError';
  return e;
}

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
