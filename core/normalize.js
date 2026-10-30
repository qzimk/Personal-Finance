// 行解析与规范化：把任意账单的表头映射到统一字段，并解析日期/金额/收支方向
import * as XLSXns from 'xlsx';
// 与 scan.js 同一处理：Node 走 CJS 的 default，浏览器/Vite 命中只有具名导出的 ESM 构建
const XLSX = XLSXns.default ?? XLSXns;
import { hashHex } from './hash.js';
import { toBytes } from './bytes.js';

// 文本解码：只用原生 TextDecoder（WHATWG Encoding 标准，Node 与浏览器同一套标签表），
// 不再依赖 iconv-lite——内核要跑在手机 WebView 里，纯 Node 依赖带不过去。
const decoderCache = new Map();
function getDecoder(enc, fatal) {
  const k = `${enc || 'utf-8'}\u0000${fatal ? 1 : 0}`;
  if (decoderCache.has(k)) return decoderCache.get(k);
  let d = null;
  try { d = new TextDecoder(enc || 'utf-8', { fatal }); } catch { /* 标签不被支持 */ }
  decoderCache.set(k, d);
  return d;
}

// 声明的编码是否可用；不猜，直接构造一次探针
function encodingExists(enc) {
  return !!getDecoder(enc, true);
}

// WHATWG 把 windows-1252 标签实现成了 ISO-8859-1（1252 的映射在规范里只用于 fetch 嗅探），
// 于是 0x80-0x9F 解出 C1 控制字符而不是 € ‘ ’ ” — 这些符号，欧美账单里很常见，必须补表。
const CP1252_EXTRA = [0x20AC, null, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030,
  0x0160, 0x2039, 0x0152, null, 0x017D, null, null, 0x2018, 0x2019, 0x201C,
  0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, null,
  0x017E, 0x0178];
function fixWindows1252(s) {
  return /[\u0080-\u009f]/.test(s)
    ? s.replace(/[\u0080-\u009f]/g, ch => {
      const m = CP1252_EXTRA[ch.charCodeAt(0) - 0x80];
      return m ? String.fromCharCode(m) : ch;
    })
    : s;
}

// 字节流 → 文本：显式编码优先 → UTF-8 严格校验 → GBK（支付宝/微信 CSV 常见）→ UTF-8 宽松兜底。
// 落到 GBK 或宽松档说明文件并非合法 UTF-8，解码结果需按文件级降级提示看待。
function decodeBytes(buffer, enc) {
  const bytes = toBytes(buffer);
  if (enc && enc !== 'utf-8') {
    const d = getDecoder(enc, false);
    if (d) { const s = d.decode(bytes); return enc === 'windows-1252' ? fixWindows1252(s) : s; }
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch {}
  const gbk = getDecoder('gbk', false);
  if (gbk) return gbk.decode(bytes);
  return getDecoder('utf-8', false).decode(bytes);
}

function decodeText(buffer) {
  return decodeBytes(buffer, null);
}

const FIELD_KEYWORDS = {
  date: ['交易时间', '交易日期', '记账日期', '日期', '时间', '交易日', '入账日期', '交易发生时间', 'date', 'time',
    'postingdate', 'valuedate', 'bookingdate', 'transactiondate', 'effectivedate'],
  amount: ['交易金额', '金额', '发生额', '总金额', 'amount', 'amt', 'txamount', 'transactionamount'],
  incomeAmount: ['收入金额', '收入', '贷方发生额', '贷方金额', '贷方', '入账金额', '存入', 'credit', 'creditamount', 'inflow', 'deposit'],
  expenseAmount: ['支出金额', '支出', '借方发生额', '借方金额', '借方', '出账金额', '取出', 'debit', 'debitamount', 'outflow', 'withdrawal'],
  direction: ['收/支', '收支', '收支类型', '收付类型', '借贷标志', '方向', 'direction', 'crdtdbt', 'cdtdbt', 'signdebitcredit'],
  counterparty: ['交易对方', '对方户名', '对方名称', '对手方', '商户名称', '商户', '收款方', '付款方', '对方', 'counterparty', 'payee',
    'merchant', 'name', 'party', 'recipient', 'sender', 'payee_name'],
  description: ['商品说明', '商品名称', '交易摘要', '摘要', '用途', '附言', '备注', '交易备注', '商品', '说明', 'description', 'memo',
    'details', 'note', 'notes', 'remark', 'narrative', 'remittanceinfo'],
  category: ['交易分类', '交易类型', '分类', '类别', 'category', 'kind', 'transactioncode', 'banktransactioncode', 'merchantcategory'],
  account: ['支付方式', '收/付款方式', '收付款方式', '付款方式', '收款方式', '资金账户', '账户', '账号', '卡号', 'account', 'accountid'],
  status: ['交易状态', '当前状态', '状态', 'status'],
  txid: ['交易订单号', '交易单号', '交易号', '订单号', '流水号', '交易流水号', '凭证号', '订单编号', 'transaction', '订单',
    'fitid', 'reference', 'ref', 'id', 'serialnumber', 'transactionid'],
};

const EXCLUDED_STATUS = /关闭|失败|撤销|已取消|cancel|fail|void/i;

function normCell(c) {
  return String(c == null ? '' : c).toLowerCase().replace(/[\s()（）\/\\\-_：:【】\[\]]/g, '');
}

// 为每个表头单元格打分候选字段
function scoreCell(cell) {
  const res = [];
  const c = normCell(cell);
  if (!c) return res;
  for (const [field, kws] of Object.entries(FIELD_KEYWORDS)) {
    for (const kw of kws) {
      const k = normCell(kw);
      if (!k) continue;
      if (c === k) res.push({ field, w: 100 + k.length });
      else if (c.includes(k)) res.push({ field, w: 50 + k.length });
      else if (c.length >= 2 && k.includes(c)) res.push({ field, w: 10 + c.length });
    }
  }
  return res;
}

// 冲突消解：全局按权重贪心分配，列与字段都只能用一次
function mapColumns(cells) {
  const candidates = [];
  cells.forEach((cell, col) => {
    for (const s of scoreCell(cell)) candidates.push({ col, field: s.field, w: s.w });
  });
  candidates.sort((a, b) => b.w - a.w);
  const usedCol = new Set(), usedField = new Set(), mapping = {};
  for (const cand of candidates) {
    if (usedCol.has(cand.col) || usedField.has(cand.field)) continue;
    usedCol.add(cand.col); usedField.add(cand.field);
    mapping[cand.field] = cand.col;
  }
  return mapping;
}

// 在前 40 行里找表头行：必须同时含日期与金额类字段
function detectHeader(rows) {
  let best = null;
  for (let i = 0; i < Math.min(rows.length, 40); i++) {
    const cells = (rows[i] || []).map(c => String(c == null ? '' : c).trim());
    if (cells.every(c => !c)) continue;
    const mapping = mapColumns(cells);
    const hasDate = 'date' in mapping;
    const hasAmount = 'amount' in mapping || 'incomeAmount' in mapping || 'expenseAmount' in mapping;
    if (!hasDate || !hasAmount) continue;
    const score = Object.keys(mapping).length * 2 + (mapping.direction != null ? 1 : 0) + (mapping.txid != null ? 1 : 0);
    if (!best || score > best.score) best = { headerRow: i, mapping, score };
  }
  return best;
}

function parseDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date && !isNaN(v)) return v;
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) {
      const d = XLSX.SSF.parse_date_code(v);
      if (d) return new Date(d.y, d.m - 1, d.d, d.H || 0, d.M || 0, Math.floor(d.S || 0));
    }
    return null;
  }
  let s = String(v).trim();
  if (!s) return null;
  s = s.replace(/[年月]/g, '-').replace(/[日号]/g, ' ').replace(/\./g, '-').replace(/\//g, '-');
  const m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  const d2 = new Date(s);
  return isNaN(d2) ? null : d2;
}

function parseAmount(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  let s = String(v).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[¥￥,，元\s]/g, '');
  // 扫描件里的「¥」常被视觉通道读成 # ~ ¬ 之类杂字符，卡在数字前会让整笔金额作废；
  // 金额列本应以数字或正负号起头，起头这段非数值杂字符直接丢掉
  s = s.replace(/^[^\d+\-.]+/, '');
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  const n = parseFloat(s);
  if (isNaN(n)) return null;
  return Math.round((neg ? -n : n) * 100) / 100;
}

function parseDirection(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (/不计|neutral|转账转入|转账转出/i.test(s)) return 'neutral';
  if (/^[支付]$|支出|付出|出账|借方|debit|支取/i.test(s)) return 'expense';
  if (/^收$|收入|收款|入账|贷方|credit|存入/i.test(s)) return 'income';
  return null;
}

function str(v) {
  const s = String(v == null ? '' : v).trim();
  return s || '';
}

function pad(n) { return String(n).padStart(2, '0'); }

// 所有解析器（表格 / OFX / XML / PDF）统一产出的原始交易行结构。
// index 建议用文件内稳定唯一值（行号 / FITID / NtryRef），保证重新扫描后 rawId 不变，
// 已解去重与编辑覆盖层才能继续命中。
// source 是人类可读来源（用于展示与「按来源文件」维度）。
// 两个 id 各有分工，不可合并：
//   rawId      —— 出现位标识，按来源路径唯一。同一份文件被放在两个入口（目录里一份、
//                 压缩包内一份）时是两个不同副本，解去重/编辑/部件展示要能分别操作它们。
//   contentKey —— 内容标识，按被解析单元字节（unitKey）寻址。同一份字节从目录扫描、
//                 压缩包、手机分享导入等任意入口进来都得到同一个值，去重据此合并，
//                 重复导入只会被去重、不会重复计数。
function makeTransaction({ source, unitKey, index, date, amount, direction, counterparty = '', description = '', category = '', account = '', status = '', txid = '', excluded = false, extra = {}, channel = 'lossless', balance = null, ocrConf = null, reviewState = null }) {
  const st = str(status);
  const tail = `|${index}|${date.toISOString()}|${amount}|${direction}`;
  return {
    rawId: hashHex(`${source}${tail}`, 16),
    contentKey: hashHex(`${unitKey || source}${tail}`, 16),
    date: date.toISOString(),
    day: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    hasTime: date.getHours() !== 0 || date.getMinutes() !== 0 || date.getSeconds() !== 0,
    amount,
    direction,
    counterparty: str(counterparty),
    description: str(description),
    category: str(category),
    account: str(account),
    status: st,
    txid: str(txid).replace(/[\s　]/g, ''),
    excluded: excluded || EXCLUDED_STATUS.test(st),
    extra,
    channel,
    balance,
    ocrConf,
    reviewState,
    sources: [source],
  };
}

// 按字段关键词给任意列名（表头 / XML 标签）打分，返回权重最高的标准字段
function bestField(label) {
  const scored = scoreCell(label);
  if (!scored.length) return null;
  scored.sort((a, b) => b.w - a.w);
  return scored[0].field;
}

// 把一个工作表的数据行规范化为交易记录
// opts.balanceCol：余额列号（PDF 银行流水用，余额不参与字段映射，单独保留给余额链校验）
// opts.rowMeta：与数据行一一对应的逐行元数据 [{ channel, conf }]，混合通道文件按行给
// （如 PDF 文本页 + OCR 页混排）；不给时全部行用 opts.channel
function rowsToTransactions(rows, mapping, headerRow, source, opts = {}) {
  const channel = opts.channel || 'lossless';
  const balanceCol = opts.balanceCol;
  const out = [];
  const headerCells = (rows[headerRow] || []).map(c => String(c == null ? '' : c).trim());
  const usedCols = new Set(Object.values(mapping));
  for (let i = headerRow + 1; i < rows.length; i++) {
    const r = rows[i] || [];
    const meta = Array.isArray(opts.rowMeta) ? opts.rowMeta[i - headerRow - 1] : null;
    const get = f => mapping[f] != null ? r[mapping[f]] : undefined;
    const date = parseDate(get('date'));
    let amount = parseAmount(get('amount'));
    const inc = parseAmount(get('incomeAmount'));
    const exp = parseAmount(get('expenseAmount'));
    let direction = parseDirection(get('direction'));
    if (direction == null) {
      if (inc != null && inc !== 0) { direction = 'income'; amount = amount != null ? Math.abs(amount) : Math.abs(inc); }
      else if (exp != null && exp !== 0) { direction = 'expense'; amount = amount != null ? Math.abs(amount) : Math.abs(exp); }
    }
    if (amount == null && inc != null && inc !== 0) amount = Math.abs(inc);
    if (amount == null && exp != null && exp !== 0) amount = Math.abs(exp);
    if (direction == null && amount != null) direction = amount < 0 ? 'expense' : 'income';
    if (!date || amount == null || !direction) continue;
    amount = Math.abs(amount);
    if (amount === 0) continue;
    const status = str(get('status'));
    // 未映射的列（如 账单ID / recipe_id 等自定义主键）保留在 extra 中，供自定义去重规则使用
    const extra = {};
    for (let c = 0; c < headerCells.length; c++) {
      if (usedCols.has(c)) continue;
      const name = headerCells[c];
      const v = r[c];
      if (!name || name.length > 30 || v == null || v === '' || v instanceof Date) continue;
      extra[name] = String(v).trim().slice(0, 100);
      if (!extra[name]) delete extra[name];
    }
    out.push(makeTransaction({
      source,
      unitKey: opts.unitKey,
      index: i,
      date, amount, direction,
      counterparty: get('counterparty'),
      description: get('description'),
      category: get('category'),
      account: get('account'),
      status,
      txid: get('txid'),
      extra,
      channel: meta && meta.channel ? meta.channel : channel,
      balance: balanceCol != null ? parseAmount(r[balanceCol]) : null,
      ocrConf: meta && meta.conf != null ? meta.conf : null,
      reviewState: (meta && meta.reviewState) || null,
    }));
  }
  return out;
}

export { detectHeader, rowsToTransactions, makeTransaction, bestField, mapColumns, parseDate, parseAmount, parseDirection, decodeText, decodeBytes, encodingExists, EXCLUDED_STATUS };
