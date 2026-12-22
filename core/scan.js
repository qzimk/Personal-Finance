// 账单摄取管线：宿主遍历目录交出「相对路径 + 字节」，这里负责压缩包展开（zip/rar，支持嵌套）
// 与表格 / OFX / QFX / XML / PDF 解析。本文件不出现 fs/path——那样内核才能原样跑在 WebView 里。
import * as XLSXns from 'xlsx';
// Node 拿到的是 CJS 的 module.exports（在 default 上），浏览器/Vite 命中 xlsx 的 ESM 构建（只有具名导出）
const XLSX = XLSXns.default ?? XLSXns;
import { unzipSync } from 'fflate';
import { toBytes } from './bytes.js';
import { hashBytes } from './hash.js';
import { detectHeader, rowsToTransactions, decodeText } from './normalize.js';
import { parseOfx } from './ofx.js';
import { parseXmlStatement } from './xmlstmt.js';
import { parsePdf, setCMapUrl } from './pdf.js';
import { parseImage } from './image.js';
import { abortError } from './ocr.js';

const SHEET_EXTS = ['.xlsx', '.xls', '.csv', '.tsv', '.xlsm', '.ods'];
const OFX_EXTS = ['.ofx', '.qfx'];
const XML_EXTS = ['.xml'];
const PDF_EXTS = ['.pdf'];
// 手机照片：只有「选一个文件导入」这条入口收，目录扫描与压缩包展开都不收——
// 一沓照片混在账单目录里会让每次重扫都跑一遍 OCR，而扫描本身是随手就按的按钮
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png'];
const DATA_EXTS = [...SHEET_EXTS, ...OFX_EXTS, ...XML_EXTS, ...PDF_EXTS];
const ARCHIVE_EXTS = ['.zip', '.rar'];
// 交给宿主的采集白名单：数据文件与压缩包都收，其余（图片、票据 pdf 之外的杂物）不读。
// 照片走的是比这一档更宽的 IMPORT_EXTS，只在单文件导入入口生效
const SCAN_EXTS = [...DATA_EXTS, ...ARCHIVE_EXTS];
// 单文件导入的白名单：比对照片宽一档，宿主的两处过滤器都读它（原生对话框 filters 与 input accept）
const IMPORT_EXTS = [...SCAN_EXTS, ...IMAGE_EXTS];
const MAX_FILE_SIZE = 200 * 1024 * 1024;
const MAX_DEPTH = 4;

// 压缩包内条目的显示名用 `父!子` 拼接，故取 ! 之后那段再取扩展名（不用 Node 的 path）
function extOf(name) {
  const leaf = name.split('!').pop();
  const dot = leaf.lastIndexOf('.');
  return dot < 0 ? '' : leaf.slice(dot).toLowerCase();
}

function bufferToWorkbook(name, buffer) {
  const ext = extOf(name);
  if (ext === '.csv' || ext === '.tsv') {
    const text = decodeText(buffer);
    return XLSX.read(text, { type: 'string', raw: true });
  }
  return XLSX.read(toBytes(buffer), { type: 'array', cellDates: true });
}

async function handleArchiveEntry(entryName, bytes, parentRel, out, errors, depth) {
  const ext = extOf(entryName);
  const vname = `${parentRel}!${entryName}`;
  if (bytes.length > MAX_FILE_SIZE) return;
  if (DATA_EXTS.includes(ext)) {
    out.push({ name: vname, buffer: bytes });
  } else if (ARCHIVE_EXTS.includes(ext) && depth < MAX_DEPTH) {
    await extractFromBuffer(bytes, vname, out, errors, depth + 1);
  }
}

// rar 的 wasm 由宿主注入：内核要跑在浏览器 / WebView 里，那边没有文件系统去读 node_modules
let unrarWasm = null;
function setUnrarWasm(bytes) { unrarWasm = toBytes(bytes); }

async function extractFromBuffer(buffer, relName, out, errors, depth) {
  const ext = extOf(relName);
  const bytes = toBytes(buffer);
  try {
    if (ext === '.zip') {
      // 目录项（以 / 结尾）无需解出内容；单个条目坏了不影响其余账单
      const entries = unzipSync(bytes, { filter: f => !f.name.endsWith('/') });
      for (const name of Object.keys(entries)) {
        try {
          await handleArchiveEntry(name, entries[name], relName, out, errors, depth);
        } catch (e) { errors.push({ file: `${relName}!${name}`, error: why(e) }); }
      }
    } else if (ext === '.rar') {
      if (!unrarWasm) throw new Error('缺少 unrar.wasm（由宿主注入）');
      const { createExtractorFromData } = await import('node-unrar-js');
      const extractor = await createExtractorFromData({
        wasmBinary: unrarWasm.buffer.slice(unrarWasm.byteOffset, unrarWasm.byteOffset + unrarWasm.byteLength),
        data: bytes,
      });
      const extracted = extractor.extract();
      for (const f of extracted.files) {
        if (f.fileHeader.flags.directory) continue;
        try {
          await handleArchiveEntry(f.fileHeader.name, toBytes(f.extraction), relName, out, errors, depth);
        } catch (e) { errors.push({ file: `${relName}!${f.fileHeader.name}`, error: why(e) }); }
      }
    }
  } catch (e) {
    errors.push({ file: relName, error: `压缩包解压失败: ${e.message}` });
  }
}

// 解析一个文件；ctx.ocr 携带进度回调与取消信号，供 PDF 与照片的视觉通道上报/中止
async function parseFile(name, buffer, errors, key, ctx) {
  const ext = extOf(name);
  try {
    if (OFX_EXTS.includes(ext)) return { rows: parseOfx(buffer, name, key), report: null };
    if (XML_EXTS.includes(ext)) return { rows: parseXmlStatement(buffer, name, key), report: null };
    if (PDF_EXTS.includes(ext)) {
      const { rows, report } = await parsePdf(buffer, name, key, ctx);
      if (!rows.length && report.status !== 'needs-ocr') {
        errors.push({ file: name, error: `PDF ${report.notes.join('；') || '未识别到交易记录'}` });
      }
      return { rows, report };
    }
    if (IMAGE_EXTS.includes(ext)) {
      const { rows, report } = await parseImage(buffer, name, key, ctx);
      if (!rows.length && report.status !== 'needs-ocr') {
        errors.push({ file: name, error: `照片 ${report.notes.join('；') || '未识别到交易记录'}` });
      }
      return { rows, report };
    }
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    errors.push({ file: name, error: `${ext} 解析失败: ${e.message}` });
    return { rows: [], report: null };
  }
  return { rows: parseSpreadsheet(name, buffer, errors, key), report: null };
}

// 解析一个表格文件，返回交易记录。key 为该文件字节的内容摘要，用于内容寻址 contentKey
function parseSpreadsheet(name, buffer, errors, key) {
  const txns = [];
  let wb;
  try {
    wb = bufferToWorkbook(name, buffer);
  } catch (e) {
    errors.push({ file: name, error: `表格解析失败: ${e.message}` });
    return txns;
  }
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
    if (!rows || rows.length < 2) continue;
    const header = detectHeader(rows);
    if (!header) continue;
    const sub = `#${sheetName}`;
    const found = rowsToTransactions(rows, header.mapping, header.headerRow, `${name}#${sheetName}`, {
      unitKey: `${key || name}${sub}`,
    });
    txns.push(...found);
  }
  return txns;
}

// 非 Error 的 reject（如 wasm、Tauri IPC）取不到 message，整包 JSON 落盘时键会被丢掉，所以统一走这里
const why = e => String((e && e.message) || e || '未知错误');

// 已取得的字节 → 交易行。入口无关：目录扫描、压缩包展开、手机分享导入都汇到这条路径，
// 因此同一份账单不管从哪儿进来，解析结果与 contentKey 都一致。
// 收哪些扩展名由入口决定（目录扫描走 SCAN_EXTS、单文件导入走 IMPORT_EXTS），这里只认字节。
// ctx.ocr：{ onProgress({ file, page, index, total, kind }), signal }——视觉通道的进度与取消
// ctx.onFile：({ file, index, total })——逐文件进度（大目录扫描时界面上唯一能看见动静的地方）
async function scanFiles(units, origin = '', ctx) {
  const errors = [];
  const files = [];
  for (const u of units) {
    const ext = extOf(u.name);
    // 照片只可能从单文件导入走到这里（目录遍历按 SCAN_EXTS 过滤、压缩包展开不收图片）
    if (DATA_EXTS.includes(ext) || IMAGE_EXTS.includes(ext)) files.push({ name: u.name, buffer: toBytes(u.bytes) });
    else if (ARCHIVE_EXTS.includes(ext)) await extractFromBuffer(u.bytes, u.name, files, errors, 1);
  }
  const allTxns = [];
  const reports = [];
  // 每个被解析文件的字节指纹：同一份文件既在扫描目录里、又被单独导入时，
  // 账本要能认出「这是同一份」，不把行数与文件数各算两遍（见 store.info 的 counts）
  const fileKeys = [];
  for (const [i, f] of files.entries()) {
    if (ctx && ctx.ocr && ctx.ocr.signal && ctx.ocr.signal.aborted) throw abortError();
    if (ctx && ctx.onFile) ctx.onFile({ file: f.name, index: i, total: files.length, origin });
    // 让出一次事件循环：解析是同步的 CPU 活，一个 macrotask 从头跑到尾的话，
    // 进度根本发不出去——界面上按钮在转，页面却是死的（Express 端连进度查询都排不上队）
    await new Promise(r => setTimeout(r, 0));
    // 内容寻址：同一份字节无论从哪个入口进来（目录扫描 / 压缩包内 / 手机分享导入）
    // 都得到同一个 key，因而得到同一批 contentKey——重复导入只会被去重，不会被重复计数
    const key = hashBytes(f.buffer, 12);
    fileKeys.push(key);
    const { rows, report } = await parseFile(f.name, f.buffer, errors, key, ctx);
    if (!rows.length && !SHEET_EXTS.includes(extOf(f.name)) && !PDF_EXTS.includes(extOf(f.name))
      && !IMAGE_EXTS.includes(extOf(f.name))) {
      errors.push({ file: f.name, error: '未识别到交易记录（请检查 OFX/XML 结构）' });
    }
    if (report) reports.push({ ...report, folder: origin });
    allTxns.push(...rows);
  }
  return { transactions: allTxns, files: files.length, fileKeys, errors, reports };
}

// 扫描多个文件夹：目录遍历由宿主完成（Node 用 fs，Android 用 SAF，iPadOS 用 Files 书签）
async function scanFolders(folders, host, ctx) {
  if (!host || typeof host.walkFiles !== 'function') throw new Error('缺少宿主文件适配器 host.walkFiles');
  const allTxns = [];
  const errors = [];
  const reports = [];
  const fileKeys = [];
  let fileCount = 0;
  for (const folder of folders) {
    if (ctx && ctx.ocr && ctx.ocr.signal && ctx.ocr.signal.aborted) throw abortError();
    // 目录遍历本身也要出声：这一步在大目录上同样耗时间，且总数要等遍历完才知道
    if (ctx && ctx.onWalk) ctx.onWalk({ folder });
    // isDirectory 允许是异步的（WebView/移动端要问原生桥），Node 与浏览器宿主返回同步布尔同样成立
    if (!await host.isDirectory(folder)) {
      errors.push({ file: folder, error: '文件夹不存在或不是目录' });
      continue;
    }
    const { files, errors: walkErrors } = await host.walkFiles(folder, { accepts: SCAN_EXTS, maxSize: MAX_FILE_SIZE });
    errors.push(...walkErrors);
    const res = await scanFiles(files, folder, ctx);
    errors.push(...res.errors);
    reports.push(...res.reports);
    allTxns.push(...res.transactions);
    fileKeys.push(...res.fileKeys);
    fileCount += res.files;
  }
  return { transactions: allTxns, files: fileCount, fileKeys, errors, reports };
}

export { scanFolders, scanFiles, parseSpreadsheet, parseFile, setUnrarWasm, setCMapUrl, SCAN_EXTS, IMPORT_EXTS, MAX_FILE_SIZE };
