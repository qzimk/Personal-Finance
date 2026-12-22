// 语义去重与互补合并：
// 同一笔交易可能出现在多个账单导出中（支付宝/微信/银行流水），
// 内置键：交易号；交易号为空时，其余列内容（含精确时间与未映射原始列）必须逐字一致。
// 自定义规则（opts.rules）：所选字段（含表格额外列）全部相同即判定同一笔，
// 解去重（opts.unmerged）：命中过的原始记录可按 rawId 拆回单独条目，不再参与任何合并，
// 合并时各字段取最完整值，实现"相互补充"。
import { hashHex } from './hash.js';

function normText(s) {
  return String(s || '').toLowerCase().replace(/[\s　,，.。:：\-—_*#()（）\[\]【】]/g, '');
}

function keysOf(t) {
  const keys = [];
  // 内容标识：同一份字节的重复导入是"同一笔"而非"模糊相似"，OCR 等弱通道也可安全命中
  if (t.contentKey) keys.push(`ck:${t.contentKey}`);
  if (t.txid) keys.push(`tx:${t.txid}`);
  // 没有交易号时不做任何模糊匹配：账单的时间精度从秒到日不等，日期+金额+对方这类键
  // 必然会把两笔真实交易碰成一笔、静默减少总额。这里要求其余列逐字一致——
  // 宁可漏合并（用户可用自定义规则显式放宽），不误合并。
  else keys.push(`eq:${hashHex(sameContent(t), 16)}`);
  return keys;
}

// 除来源身份（rawId / contentKey / txid / sources）之外的全部列内容
function sameContent(t) {
  const parts = [
    t.date, Math.round(t.amount * 100), t.direction,
    t.counterparty, t.description, t.category, t.account, t.status,
    t.balance == null ? '' : t.balance,
  ];
  const extra = t.extra || {};
  for (const k of Object.keys(extra).sort()) parts.push(`${k}\u0002${extra[k]}`);
  return parts.join('\u0001');
}

class UnionFind {
  constructor() { this.p = new Map(); }
  find(x) {
    let r = x;
    while (this.p.get(r) !== r) r = this.p.get(r);
    while (this.p.get(x) !== r) { const n = this.p.get(x); this.p.set(x, r); x = n; }
    return r;
  }
  union(a, b) {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.p.set(ra, rb);
  }
  add(x) { if (!this.p.has(x)) this.p.set(x, x); }
}

function pickStr(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return b.length > a.length ? b : a;
}

function pickDate(a, b) {
  // 优先保留带时间的日期
  if (a.hasTime && !b.hasTime) return { date: a.date, day: a.day, hasTime: true };
  if (b.hasTime && !a.hasTime) return { date: b.date, day: b.day, hasTime: true };
  return { date: a.date < b.date ? a.date : b.date, day: a.day < b.day ? a.day : b.day, hasTime: a.hasTime || b.hasTime };
}

const SUCCESS_STATUS = /成功|已完成|success|done/i;

// 解析通道可信度由低到高；合并结果取最差的一档（OCR 过的行不能被无损行"洗白"）
const CHANNEL_RANK = { 'lossless': 0, 'pdf-text': 1, 'pdf-ocr': 2, 'image-ocr': 2 };
function worseChannel(a, b) {
  const ra = CHANNEL_RANK[a] == null ? 0 : CHANNEL_RANK[a];
  const rb = CHANNEL_RANK[b] == null ? 0 : CHANNEL_RANK[b];
  return ra >= rb ? (a || 'lossless') : b;
}

const WEAK_CHANNELS = new Set(['pdf-ocr', 'image-ocr']);

// 合并组取「最差」的复核线索：组里只要有一行机器没把握，整组都还该回到队列里
function worseReview(a, b) {
  const rank = r => (r === 'pending' ? 2 : r === 'confirmed' ? 1 : 0);
  return rank(a) >= rank(b) ? (a || null) : (b || null);
}
function worseConf(a, b) { return a == null ? b : b == null ? a : Math.min(a, b); }
function worseBalanceOk(a, b) {
  if (a === false || b === false) return false;
  if (a === true || b === true) return true;
  return null;
}

// 原始记录稳定 id：扫描/录入时生成；历史数据缺失时用内容哈希兜底（同内容必同簇，不影响拆合语义）
function rawIdOf(t) {
  if (t.rawId) return t.rawId;
  return hashHex(`${(t.sources || []).join(',')}|${t.date}|${t.amount}|${t.direction}|${t.counterparty}|${t.txid}`, 16);
}

// 自定义规则字段取值：标准列优先，未命中则查 extra（表格原始列名）
function ruleValue(t, f) {
  if (f === 'amount') return t.amount == null ? '' : String(Math.round(t.amount * 100));
  let v = t[f];
  if (v == null || v === '') v = t.extra && t.extra[f];
  return normText(v == null ? '' : v);
}

function ruleKeys(t, rules) {
  const keys = [];
  rules.forEach((r, ri) => {
    if (!Array.isArray(r.fields) || !r.fields.length) return;
    const vals = r.fields.map(f => ruleValue(t, f));
    if (vals.every(v => v)) keys.push(`cr${ri}:${vals.join('\u0001')}`);
  });
  return keys;
}

// 未映射的原始列（extra）与 contentKey 在合并时一并带过来：
// 丢了它们，明细里就看不到「账单ID / recipe_id」这类原始列，重复导入的「同内容」线索也断在这里。
// 同名列取更长的那个值（与其它文本列的互补合并同一规则）。
function mergeExtra(a, b) {
  const ea = a.extra || {}, eb = b.extra || {};
  const out = {};
  for (const k of new Set([...Object.keys(ea), ...Object.keys(eb)])) {
    out[k] = pickStr(ea[k] == null ? '' : String(ea[k]), eb[k] == null ? '' : String(eb[k]));
  }
  return out;
}

function mergeTwo(a, b) {
  const d = pickDate(a, b);
  const status = pickStr(a.status, b.status);
  // 任一副本显式成功则视为有效；否则只要有一方被标记排除就排除
  const excluded = SUCCESS_STATUS.test(status) ? false : (a.excluded || b.excluded);
  return {
    date: d.date, day: d.day, hasTime: d.hasTime,
    amount: a.amount || b.amount,
    direction: a.direction !== 'neutral' ? a.direction : b.direction,
    counterparty: pickStr(a.counterparty, b.counterparty),
    description: pickStr(a.description, b.description),
    category: pickStr(a.category, b.category),
    account: pickStr(a.account, b.account),
    status,
    txid: a.txid || b.txid,
    contentKey: a.contentKey || b.contentKey || null,
    extra: mergeExtra(a, b),
    excluded,
    manual: a.manual || b.manual || false,
    manualId: a.manualId || b.manualId || null,
    channel: worseChannel(a.channel, b.channel),
    balance: a.balance != null ? a.balance : b.balance,
    reviewState: worseReview(a.reviewState, b.reviewState),
    ocrConf: worseConf(a.ocrConf, b.ocrConf),
    balanceOk: worseBalanceOk(a.balanceOk, b.balanceOk),
    sources: [...new Set([...a.sources, ...b.sources])],
  };
}

function dedupMerge(transactions, opts = {}) {
  const useBuiltin = opts.useBuiltin !== false;
  const rules = Array.isArray(opts.rules) ? opts.rules : [];
  const detached = new Set(Array.isArray(opts.unmerged) ? opts.unmerged : (opts.unmerged || []));
  // 人工已确认的原始行（rawId → true）：确认过 = 人看过这一行，弱通道限制随之解除
  const confirmed = opts.confirmed instanceof Set ? opts.confirmed : new Set(Array.isArray(opts.confirmed) ? opts.confirmed : []);
  const uf = new UnionFind();
  const keyOwner = new Map();
  transactions.forEach((t, i) => {
    uf.add(i);
    if (!t.rawId) t.rawId = rawIdOf(t);
    // 已解去重的条目不参与任何合并（既不主动合并他人，也不被他人合并）
    if (detached.has(t.rawId)) return;
    // 来自 OCR、或余额链校验失败的行：只允许交易号与内容标识这类精确键合并。
    // 「其余列一致」键对弱通道同样危险：识别错误会让两笔不同的交易变成逐字相同的两行，
    // 于是被静默合并、少算一笔（复核确认后恢复参与）
    const weak = (WEAK_CHANNELS.has(t.channel) || t.balanceOk === false)
      && t.reviewState !== 'confirmed' && !confirmed.has(t.rawId);
    const keys = useBuiltin ? keysOf(t).filter(k => !weak || k.startsWith('tx:') || k.startsWith('ck:')) : [];
    keys.push(...ruleKeys(t, rules));
    for (const k of keys) {
      if (keyOwner.has(k)) uf.union(i, keyOwner.get(k));
      else keyOwner.set(k, i);
    }
  });
  const clusters = new Map();
  transactions.forEach((t, i) => {
    const r = uf.find(i);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(t);
  });
  const merged = [];
  for (const group of clusters.values()) {
    let acc = group[0];
    for (let i = 1; i < group.length; i++) acc = mergeTwo(acc, group[i]);
    acc.duplicates = group.length;
    acc.rawIds = [...new Set(group.map(rawIdOf))];
    acc.detached = group.length === 1 && detached.has(acc.rawIds[0]);
    merged.push(acc);
  }
  merged.sort((a, b) => (a.date < b.date ? 1 : -1));
  merged.forEach(t => {
    // 手动录入的条目保留其稳定 id；其余用内容+成员哈希（跨扫描稳定，且拆分出的相同内容单笔也各有唯一 id）
    if (t.manualId) {
      t.id = t.manualId;
    } else {
      t.id = hashHex(`${t.date}|${t.amount}|${t.direction}|${t.counterparty}|${t.txid}|${(t.rawIds || []).slice().sort().join(',')}`, 12);
    }
  });
  return merged;
}

export { dedupMerge };
