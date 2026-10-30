// 通用 XML 账单解析：
// 1) ISO20022 camt.052/053（银行对账单报文，Ntry/BtchNtry 即一笔分录）；
// 2) 其余 XML 走「重复记录标签 + 标签名关键词映射」的通用路径（各记账软件自定义导出）。
// 输出与表格解析完全相同的原始行结构，去重、拆合、编辑覆盖层因此无需改动。
import { parseXml, child, findAll, findDesc } from './xmlread.js';
import { parseDate, parseAmount, parseDirection, bestField, makeTransaction, decodeText } from './normalize.js';

const CD_INCOME = /^(cd|crdt|credit|c)$/i;
const CD_EXPENSE = /^(db|dbit|debit|d)$/i;

function leafText(node) {
  if (node.text.trim()) return node.text.trim();
  for (const c of node.children) {
    const t = leafText(c);
    if (t) return t;
  }
  return '';
}

// 深度优先收集指定本地名节点，返回第一个有文本的（含 <Dt><Date>…</Date></Dt> 这类包装）
function firstTextDeep(node, names, maxDepth = 8) {
  const hits = [];
  const collect = (n, d) => {
    if (d > maxDepth) return;
    for (const c of n.children) {
      if (names.includes(c.name)) hits.push(c);
      collect(c, d + 1);
    }
  };
  collect(node, 0);
  for (const n of hits) {
    const t = n.text.trim() || leafText(n);
    if (t) return t;
  }
  return '';
}

function camtAmount(ntry) {
  const node = child(ntry, 'amt') || findDesc(ntry, ['amt', 'trsamnt', 'entryamt'], 4);
  if (!node) return { amount: null, signed: NaN, ccy: '' };
  const text = node.text.trim() || leafText(node);
  const signedRaw = parseFloat(String(text).replace(/[^0-9+\-.]/g, ''));
  return { amount: parseAmount(text), signed: isNaN(signedRaw) ? NaN : signedRaw, ccy: node.attrs.ccy || '' };
}

function ownAccount(node) {
  for (let p = node.parent; p; p = p.parent) {
    const acct = child(p, 'acct');
    if (!acct) continue;
    const id = firstTextDeep(acct, ['id', 'othid', 'iban', 'acct', 'acctid', 'nmb'], 4);
    const name = firstTextDeep(acct, ['nm', 'ownr', 'acctnm', 'label'], 3);
    if (id || name) return { id, name };
  }
  return { id: '', name: '' };
}

function partyOf(ntry, direction) {
  const parties = findDesc(ntry, ['rltdpties', 'pties', 'rltdagts'], 6);
  if (!parties) return '';
  // 支出：对方是收款人 Cdtr；收入：对方是付款人 Dbtr
  const wanted = direction === 'income' ? ['dbtr', 'dbtracct', 'pyer'] : ['cdtr', 'cdtracct', 'pyee'];
  for (const name of wanted) {
    const p = child(parties, name) || findDesc(parties, [name], 2);
    if (!p) continue;
    const nm = firstTextDeep(p, ['nm', 'orgnm', 'prty', 'prtynm', 'name', 'fullnm'], 3);
    if (nm) return nm;
  }
  return '';
}

function camtRows(ntries, source, unitKey) {
  const out = [];
  for (const ntry of ntries) {
    const dirText = firstTextDeep(ntry, ['cdtdbtind', 'cdtdbt', 'crdtcdtr'], 3);
    const { amount, signed, ccy } = camtAmount(ntry);
    const date = parseDate(firstTextDeep(ntry, ['entrydt', 'bookgdt', 'valdt', 'dt'], 4));
    if (!date || amount == null || amount === 0) continue;
    let direction = CD_INCOME.test(dirText) ? 'income' : CD_EXPENSE.test(dirText) ? 'expense' : null;
    if (!direction) direction = (isNaN(signed) ? amount : signed) < 0 ? 'expense' : 'income';
    const acct = ownAccount(ntry);
    const txid = firstTextDeep(ntry, ['ntryref', 'acctsvcrref', 'endtoendid', 'msgid', 'prtry', 'ref', 'id'], 6);
    const extra = {};
    if (ccy) extra.币种 = ccy;
    const btm = firstTextDeep(ntry, ['btmctry', 'banktrancode', 'cfcycode'], 6);
    if (btm) extra.银行交易码 = btm;
    out.push(makeTransaction({
      source, unitKey, index: txid || `n${out.length}`, date, amount: Math.abs(amount), direction,
      counterparty: partyOf(ntry, direction),
      description: firstTextDeep(ntry, ['addtlntryinf', 'addtltxinf', 'ustrd', 'addtlinf', 'rmtinf', 'ntryinf'], 6),
      category: firstTextDeep(ntry, ['cgy', 'category', 'mcd'], 6),
      account: acct.id || acct.name,
      txid,
      status: firstTextDeep(ntry, ['sts', 'status'], 4),
      extra,
    }));
  }
  return out;
}

function collectCamt(tree) {
  const ntries = findAll(tree, 'ntry');
  const batches = findAll(tree, 'btchntry').filter(b => !isUnder(b, ntries));
  return [...ntries, ...batches];
}

function isUnder(node, list) {
  for (let p = node.parent; p; p = p.parent) if (list.includes(p)) return true;
  return false;
}

// camt 判据：存在分录节点，且分录内含借货标志 CdtDbtInd
function isCamt(tree) {
  const list = collectCamt(tree);
  return list.length > 0 && !!findDesc(list[0], ['cdtdbtind'], 6);
}

// —— 通用 XML ——
// 记录节点的属性与叶子元素都视为一个可映射字段
function leaves(node, maxDepth = 4) {
  const out = [];
  for (const [k, v] of Object.entries(node.attrs || {})) {
    if (v && !/^xmlns/i.test(k) && k !== 'ccy') out.push({ name: k.toLowerCase(), tag: k, text: String(v).trim() });
  }
  const walk = (n, d) => {
    for (const c of n.children) {
      const t = c.text.trim();
      if (t) out.push({ name: c.name, tag: c.tag, text: t });
      else if (d < maxDepth) walk(c, d + 1);
      else {
        const deep = leafText(c);
        if (deep) out.push({ name: c.name, tag: c.tag, text: deep });
      }
    }
  };
  walk(node, 0);
  return out;
}

function groupElements(tree) {
  const groups = new Map();
  const walk = n => {
    for (const c of n.children) {
      if (c.children.length || Object.keys(c.attrs).length) {
        if (!groups.has(c.name)) groups.set(c.name, []);
        groups.get(c.name).push(c);
        walk(c);
      }
    }
  };
  walk(tree);
  return groups;
}

const RECORD_HINT = /(trn|tx|trans|record|item|entry|row|detail|jy|payment|operation|trade)/i;

function pickRecordGroup(groups) {
  const candidates = [];
  for (const [name, list] of groups) {
    if (list.length < 2) continue;
    const sample = leaves(list[0]);
    const hasDate = sample.some(l => /\d{4}/.test(l.text) && !!parseDate(l.text));
    const hasAmount = sample.some(l => {
      const v = parseAmount(l.text);
      return v != null && v !== 0 && !parseDate(l.text);
    });
    if (hasDate && hasAmount) candidates.push({ name, list, hint: RECORD_HINT.test(name) ? 1 : 0, count: list.length });
  }
  candidates.sort((a, b) => b.hint - a.hint || b.count - a.count);
  return candidates[0] || null;
}

const SKIP_FIELDS = new Set(['date', 'amount', 'incomeAmount', 'expenseAmount', 'txid', 'status']);

function genericRows(tree, source, unitKey) {
  const group = pickRecordGroup(groupElements(tree));
  if (!group) return [];
  const out = [];
  for (const rec of group.list) {
    const items = leaves(rec);
    const fields = {};
    const extra = {};
    for (const l of items) {
      const f = bestField(l.tag);
      if (f && fields[f] == null) fields[f] = l.text;
      else if (!f) {
        const key = l.tag.replace(/[^\w\u4e00-\u9fa5-]/g, '').slice(0, 30);
        if (key && extra[key] == null) extra[key] = l.text.slice(0, 100);
      }
    }
    const date = parseDate(fields.date);
    let amount = parseAmount(fields.amount);
    const inc = parseAmount(fields.incomeAmount);
    const exp = parseAmount(fields.expenseAmount);
    let direction = parseDirection(fields.direction);
    if (!direction) {
      // 未映射到方向列时，从其它字段（如分类/类型）的文本里找收支线索
      for (const l of items) {
        const f = bestField(l.tag);
        if (f && SKIP_FIELDS.has(f)) continue;
        const d = parseDirection(l.text);
        if (d) { direction = d; break; }
      }
    }
    if (direction == null && inc != null && inc !== 0) direction = 'income';
    if (direction == null && exp != null && exp !== 0) direction = 'expense';
    if (amount == null && inc != null && inc !== 0) amount = inc;
    if (amount == null && exp != null && exp !== 0) amount = exp;
    if (direction == null && amount != null) direction = amount < 0 ? 'expense' : 'income';
    if (!date || amount == null || !direction || amount === 0) continue;
    const txid = fields.txid || '';
    out.push(makeTransaction({
      source, unitKey, index: txid || `r${out.length}`, date, amount: Math.abs(amount), direction,
      counterparty: fields.counterparty, description: fields.description, category: fields.category,
      account: fields.account, status: fields.status, txid, extra,
    }));
  }
  return out;
}

function parseXmlStatement(buffer, source, unitKey) {
  const text = decodeText(buffer);
  const tree = parseXml(text, { sgml: false });
  const base = unitKey || source;
  if (isCamt(tree)) {
    const rows = camtRows(collectCamt(tree), `${source}#camt`, `${base}#camt`);
    if (rows.length) return rows;
  }
  return genericRows(tree, `${source}#XML`, `${base}#XML`);
}

export { parseXmlStatement, camtRows, genericRows, isCamt };
