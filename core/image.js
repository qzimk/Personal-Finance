// 手机照片 → 交易行：宿主把照片解码成正立、限幅的位图，OCR 引擎读出带坐标的词，
// 之后与扫描件 PDF 走同一条「聚行 → 表头定列 → 二维表 → 交易行」管线（core/table.js）。
// 与 PDF 通道的差别只有两点：一张照片就是一个「页」单位，以及没有文本层可以退回——
// 所以照片永远登记成 partial（机器从没说清过这些金额），是否撤销警告交给复核队列判。
import { toBytes } from './bytes.js';
import { mapColumns, rowsToTransactions } from './normalize.js';
import { getOcrWorker, hasOcrEngine, hasOcrImageDecoder, decodeImage, OCR_TARGET_LONG_EDGE, abortError } from './ocr.js';
import { NOISE_ROW, groupRows, buildColumns, to2D, findHeaderRow, premerge, verifyBalanceChain, ocrWordsToItems } from './table.js';

// 解码失败（不是图片、图坏了）直接抛：那属于「这个文件读不了」，走 parseFile 的错误路径报给用户。
// 不能伪装成 needs-ocr——那句话的意思是「换一端重导一次就能读」，而坏文件换哪儿都读不出来。
async function decodePhoto(bytes) {
  try {
    return await decodeImage(bytes, { maxLongEdge: OCR_TARGET_LONG_EDGE });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new Error(`这张照片读不出来（格式不支持或文件已损坏）：${e && e.message ? e.message : String(e)}`);
  }
}

async function recognizePhoto(img, worker) {
  const { data } = await worker.recognize(img.image, {}, { blocks: true });
  const words = (data.blocks || []).flatMap(b => b.paragraphs || []).flatMap(p => p.lines || []).flatMap(l => l.words || []);
  // 照片没有「页面单位」要换算：像素空间就是几何空间，只把 y 从「向下」翻成「向上」以对齐行序
  return groupRows(ocrWordsToItems(words, img.width, img.height, img.width, img.height));
}

async function parseImage(buffer, sourceFile, unitKey, ctx = {}) {
  const source = `${sourceFile}#IMG`;
  const key = `${unitKey || sourceFile}#IMG`;
  const { onProgress, signal } = (ctx && ctx.ocr) || {};
  // 按「一页」登记，为的是让文件级判据原样成立：它数的是「还有几页没读出行」，
  // 照片只有一个单位，判据不必为图片另写一份
  const base = { kind: 'image', file: sourceFile, pages: 1, textPages: 0, imagePages: [1], garbledPages: [], noiseRows: 0 };

  // 引擎或解码器没注入的一端（离线快照）保持 needs-ocr 语义：换个端重导一次就能读
  if (!hasOcrEngine() || !hasOcrImageDecoder()) {
    return { rows: [], report: { ...base, ocrPages: [], rows: 0, status: 'needs-ocr', notes: ['本端未开启视觉通道'] } };
  }
  if (signal && signal.aborted) throw abortError();
  // 解码排在 try 之外：坏字节是「这个文件读不了」，要原样抛给 parseFile 的错误路径
  const img = await decodePhoto(toBytes(buffer));

  let pageRows = null;
  let ocrFailed = null;
  try {
    if (onProgress) onProgress({ file: sourceFile, kind: 'image', page: 1, index: 0, total: 1 });
    pageRows = await recognizePhoto(img, await getOcrWorker());
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    ocrFailed = `OCR 视觉通道失败：${e.message}`;
  } finally {
    // 位图必须在任何出口都释放：引擎起不来时也走过这条路，安卓 WebView 的堆不留余地
    if (img.release) img.release();
  }

  const notes = [];
  if (ocrFailed) notes.push(ocrFailed);
  const fail = status => ({ rows: [], report: { ...base, ocrPages: [], rows: 0, status, notes } });
  if (ocrFailed) return fail('needs-ocr');

  pageRows.forEach(r => { if (NOISE_ROW.test(r.cells.map(c => c.str).join(' ').trim())) base.noiseRows++; });
  if (!pageRows.length) {
    notes.push('照片上没认出任何文字（光线、抖动或角度）');
    return fail('unrecognized');
  }

  const header = findHeaderRow(pageRows);
  if (!header) {
    notes.push('未能在照片中定位表头行');
    return fail('unrecognized');
  }
  const cols = buildColumns(header.cells);

  const dataRows = [];
  const rowMeta = [];
  pageRows.forEach((r, ri) => {
    if (ri <= header.index) return;
    const line = r.cells.map(c => c.str).join(' ').trim();
    if (!line) return;
    if (NOISE_ROW.test(line)) return;
    dataRows.push(r);
    const confs = r.cells.map(c => c.conf).filter(v => v != null);
    rowMeta.push({
      channel: 'image-ocr',
      conf: confs.length ? Math.round(Math.min(...confs)) / 100 : null,
      reviewState: 'pending',
    });
  });

  const table = to2D(dataRows, cols);
  const { mergedTime, balanceCol } = premerge(table, cols);
  const head = cols.map(c => c.header);
  if (mergedTime >= 0) {
    head[mergedTime] = '';
    for (const r of table) r[mergedTime] = '';
    notes.push('日期与时间列已合并');
  }
  if (balanceCol >= 0) head[balanceCol] = '';

  const mapping = mapColumns(head);
  const rows = rowsToTransactions([head, ...table], mapping, 0, source, { channel: 'image-ocr', balanceCol, unitKey: key, rowMeta });
  if (!rows.length) {
    notes.push('照片可读但未解析出交易行');
    return fail('unrecognized');
  }
  const chain = verifyBalanceChain(rows);
  notes.push('照片经 OCR 视觉通道识别（金额请复核）');
  if (base.noiseRows) notes.push(`已剔除 ${base.noiseRows} 行页眉/合计`);
  if (chain.present >= 2 && chain.broken) notes.push(`余额链 ${chain.checked} 处校验中 ${chain.broken} 处断裂`);

  // ocrPages 只在真的读出行时登记——读出行的照片才可能被人核对完，判据才允许撤警告
  return {
    rows,
    report: { ...base, ocrPages: [1], rows: rows.length, tableRows: table.length, balanceChain: chain, status: 'partial', notes },
  };
}

export { parseImage };
