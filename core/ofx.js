// OFX / QFX（Intuit、Quicken、多数欧美银行与部分国内银行导出）解析。
// 结构：ASCII 头（含 CHARSET）+ 空行 + SGML/XML 正文；正文里的 <STMTTRN> 即一笔交易。
// SGML 常省略数据元素的闭合标签，交给 xmlread 的 sgml 模式隐式闭合。
import { parseXml, child, firstText, findAll } from './xmlread.js';
import { toBytes } from './bytes.js';
import { parseAmount, makeTransaction, decodeBytes, encodingExists } from './normalize.js';

const NEUTRAL_TYPES = new Set(['xfer', 'transfer', 'pmt', 'payment', 'repayment', 'ccredpayment', 'creditcardpayment', 'billpay', 'onlinesbillpayment']);
const INCOME_TYPES = new Set(['credit', 'directcredit', 'int', 'interest', 'div', 'dividend', 'rebate', 'bonus', 'income', 'paymentreceived', 'deposit']);
const EXPENSE_TYPES = new Set(['debit', 'directdebit', 'fee', 'srvchg', 'servicecharge', 'bankcharge', 'odft', 'cashadvance']);

// OFX 头里的 CHARSET 数字代号 → WHATWG TextDecoder 标签（Node 与浏览器共用同一张表）
const CHARSET_LABELS = {
  '936': 'gbk', '20936': 'gbk', '10021': 'gbk', 'gbk': 'gbk', 'gb2312': 'gbk', 'gb18030': 'gb18030', 'ucs2': 'utf-16le', 'utf8': 'utf-8', '65001': 'utf-8',
  '1252': 'windows-1252', 'latin1': 'windows-1252', 'iso88591': 'windows-1252', 'ascii': 'windows-1252', 'usascii': 'windows-1252',
  '932': 'shift_jis', 'sjis': 'shift_jis', 'shiftjis': 'shift_jis',
  '949': 'euc-kr', 'ks_c_5601': 'euc-kr', 'euckr': 'euc-kr', 'ksc5601': 'euc-kr',
  '950': 'big5', 'big5': 'big5',
};
function charsetOf(v) {
  const s = String(v || '').trim().toLowerCase().replace(/[\s_-]/g, '');
  if (!s || s === 'none') return null;
  if (/^(utf|utf-8|65001)$/.test(s)) return 'utf-8';
  const label = CHARSET_LABELS[s] || s;
  return encodingExists(label) ? label : null;
}

function decodeBody(buffer, start, header) {
  const enc = charsetOf(header.get('charset')) || charsetOf(header.get('encoding'));
  return decodeBytes(toBytes(buffer).subarray(start), enc);
}

// 头部是 ASCII，正文编码未知，因此按字节找正文起点（字节偏移即切片下标，不能用解码后的字符串下标）
function bodyStart(bytes) {
  const isSpace = c => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 0x3c) continue;
    let j = i + 1;
    while (j < bytes.length && isSpace(bytes[j])) j++;
    const tail = String.fromCharCode(bytes[j], bytes[j + 1], bytes[j + 2], bytes[j + 3], bytes[j + 4]).toLowerCase();
    if (tail.startsWith('ofx') || tail.startsWith('?xml')) return i;
  }
  return -1;
}

// OFX 时间戳：YYYYMMDD[HHMMSS[.sss]][时区]，如 20260105143020.000[-8:PST]
// 与本项目其它来源一致，取墙上时间按本地时区理解，不做时区换算。
function parseOfxDate(s) {
  const str = String(s || '').trim();
  const digits = str.match(/^\d{8,14}/);
  if (digits) {
    const d = digits[0];
    return new Date(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8),
      +(d.slice(8, 10) || 0), +(d.slice(10, 12) || 0), +(d.slice(12, 14) || 0));
  }
  const iso = str.match(/^(\d{4})-?(\d{2})-?(\d{2})(?:[ T](\d{2}):?(\d{2})?:?(\d{2})?)?/);
  if (iso) return new Date(+iso[1], +iso[2] - 1, +iso[3], +(iso[4] || 0), +(iso[5] || 0), +(iso[6] || 0));
  return null;
}

function signed(v) {
  const s = String(v == null ? '' : v).replace(/[^0-9+\-.]/g, '');
  return s ? parseFloat(s) : NaN;
}

function ofxDirection(trntype, amountSigned) {
  const t = String(trntype || '').trim().toLowerCase().replace(/[\s_]/g, '');
  if (NEUTRAL_TYPES.has(t)) return 'neutral';
  if (INCOME_TYPES.has(t)) return 'income';
  if (EXPENSE_TYPES.has(t)) return 'expense';
  return amountSigned < 0 ? 'expense' : 'income';
}

function accountContext(trn) {
  for (let p = trn.parent; p; p = p.parent) {
    const from = child(p, 'bankacctfrom') || child(p, 'ccacctfrom') || child(p, 'invacctfrom') || child(p, 'broacctfrom');
    if (!from) continue;
    return {
      acctId: firstText(from, 'acctid', 'acct'),
      bankId: firstText(from, 'bankid', 'serverid'),
      acctType: firstText(from, 'accttype'),
      currency: firstText(p, 'curdef'),
    };
  }
  return { acctId: '', bankId: '', acctType: '', currency: '' };
}

function parseOfx(buffer, sourceFile, unitKey) {
  const source = `${sourceFile}#OFX`;
  const key = `${unitKey || sourceFile}#OFX`;
  const bytes = toBytes(buffer);
  const bodyLt = bodyStart(bytes);
  if (bodyLt < 0) throw new Error('未找到 <OFX> 正文');
  const headText = decodeBytes(bytes.subarray(0, bodyLt), 'windows-1252');
  const header = new Map();
  for (const line of headText.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z][\w-]*)\s*[:=]\s*(.*)$/);
    if (m) header.set(m[1].toLowerCase(), m[2].trim());
  }
  const sgml = !/^\s*<\?xml/i.test(decodeBytes(bytes.subarray(bodyLt, Math.min(bytes.length, bodyLt + 32)), 'windows-1252'));
  const text = decodeBody(buffer, bodyLt, header);
  const tree = parseXml(text, { sgml });

  const trns = findAll(tree, 'stmttrn');
  const out = [];
  trns.forEach((trn, i) => {
    const acct = accountContext(trn);
    const date = parseOfxDate(firstText(trn, 'dtposted', 'dtuser', 'dttrade', 'date', 'txdate'));
    const rawAmount = firstText(trn, 'trnamt', 'amt', 'amount');
    const amount = parseAmount(rawAmount);
    if (!date || amount == null || amount === 0) return;
    const trntype = firstText(trn, 'trntype', 'txntype');
    const direction = ofxDirection(trntype, signed(rawAmount));
    const fitid = firstText(trn, 'fitid', 'id', 'acctsrvref', 'ref');
    const name = firstText(trn, 'name', 'payee', 'partyname', 'desc');
    const memo = firstText(trn, 'memo', 'txndesc');
    const check = firstText(trn, 'checknumid', 'wchktnumid', 'checknum');
    const extra = {};
    if (trntype) extra.OFX类型 = trntype;
    if (acct.acctId) extra.OFX账户 = acct.acctId;
    if (acct.bankId) extra.OFX开户行 = acct.bankId;
    if (acct.currency) extra.OFX币种 = acct.currency;
    if (check) extra.支票号 = check;
    out.push(makeTransaction({
      // 行号换成 FITID：OFX 文件常在顶部追加新交易，用 FITID 才能让 rawId 跨扫描保持稳定
      source, unitKey: key, index: fitid || `t${i}`, date, amount: Math.abs(amount), direction,
      counterparty: name,
      description: memo && memo !== name ? memo : '',
      account: acct.acctId || acct.bankId,
      txid: fitid,
      status: firstText(trn, 'txstatus', 'statuscd'),
      extra,
    }));
  });
  return out;
}

export { parseOfx, parseOfxDate };
