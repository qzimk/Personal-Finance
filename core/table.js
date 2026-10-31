// 「坐标项 → 行 → 二维表 → 交易行」的几何规则，三条来源共用一份：
// PDF 文本层、PDF 视觉通道（扫描件/图片页）、手机照片。
// 之所以抽在这里：同一份账单不管从文字还是从像素进来，聚行与定列必须是同一套判据，
// 否则同一条流水会因入口不同而切成不同的列，contentKey 也就对不上、去重会漏。
// 本文件不出现 pdf.js / 引擎 / DOM——内核要能原样跑在 WebView 里。
import { bestField } from './normalize.js';

const HEADER_HINTS = /(日期|时间|金额|交易|摘要|附言|对方|账户|余额|流水|序号|状态|币种|户名|记账)/;
const NOISE_ROW = /^(小计|合计|共计|总计|本页合计|累计|第\s*\d+\s*页|页\s*\d+|共\s*\d+\s*页|首页|客户名称|查询时间|打印时间|账号[:：]|币种[:：])/;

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

// OCR 词 → 文本项：坐标从图像像素空间（y 向下）换算到调用方的单位空间（y 向上），
// 换算系数按图各自计算，因此每页可以用不同的渲染分辨率而列区间仍然对得上。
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

export { HEADER_HINTS, NOISE_ROW, groupRows, buildColumns, to2D, findHeaderRow, premerge, verifyBalanceChain, ocrWordsToItems };
