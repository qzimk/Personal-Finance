// 内核 id 契约测试：跑真实样本目录，把 rawId / contentKey / 视图 id 三组指纹与金标准逐字节比对。
// 这三组值是数据契约的一部分（编辑覆盖层与解去重都按它们寻址），任何解析或哈希改动都必须先在这里露馅。
// 用法：node tests/contract.test.js            比对
//       node tests/contract.test.js --write    重新生成金标准（仅在确认改动是有意的之后使用）
import fs from 'fs';
import path from 'path';
import * as host from '../hosts/node.js';
import { scanFolders, setUnrarWasm, setCMapUrl } from '../core/scan.js';
import { dedupMerge } from '../core/dedup.js';

// 宿主注入内核需要的二进制资源（unrar.wasm 与 pdf.js 的 CJK cmaps）
host.install({ setUnrarWasm, setCMapUrl });

const ROOT = path.join(import.meta.dirname, '..');
const GOLDEN = path.join(ROOT, 'tests', 'golden.json');
const FOLDERS = [path.join(ROOT, 'samples', '账单A'), path.join(ROOT, 'samples', '账单B')];

// 与 server/index.js 的 getView 同口径：无编辑覆盖层、无隐藏、只用内置去重键
function editKey(t) { return (t.rawIds || []).slice().sort().join(','); }

async function snapshot() {
  const { transactions, files, errors } = await scanFolders(FOLDERS, host);
  const merged = dedupMerge(transactions, { useBuiltin: true, rules: [], unmerged: [] });
  const sum = dir => +merged.filter(t => t.direction === dir).reduce((s, t) => s + t.amount, 0).toFixed(2);
  return {
    files,
    errors,
    rawCount: transactions.length,
    mergedCount: merged.length,
    rawIds: transactions.map(t => t.rawId).sort(),
    contentKeys: [...new Set(transactions.map(t => t.contentKey))].sort(),
    viewIds: merged.map(t => t.id).sort(),
    editKeys: merged.map(editKey).sort(),
    totals: { expense: sum('expense'), income: sum('income'), neutral: sum('neutral') },
  };
}

function diff(gold, now, prefix = '', out = []) {
  for (const k of new Set([...Object.keys(gold || {}), ...Object.keys(now || {})])) {
    const a = gold?.[k], b = now?.[k];
    const label = prefix ? `${prefix}.${k}` : k;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      const sa = new Set(a || []), sb = new Set(b || []);
      out.push(`${label}: 新增 [${b.filter(x => !sa.has(x)).join(', ')}] 丢失 [${a.filter(x => !sb.has(x)).join(', ')}]`);
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push(`${label}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
    }
  }
  return out;
}

const WRITE = process.argv.includes('--write');
const now = await snapshot();

if (WRITE || !fs.existsSync(GOLDEN)) {
  fs.writeFileSync(GOLDEN, JSON.stringify(now, null, 1));
  console.log(`金标准已写入 ${path.relative(ROOT, GOLDEN)}（原始 ${now.rawCount} 笔 / 合并 ${now.mergedCount} 笔 / 文件 ${now.files}）`);
  process.exit(0);
}

const gold = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
const bad = diff(gold, now);
if (bad.length) {
  console.error(`契约不一致（${bad.length} 处）:`);
  for (const line of bad) console.error(' -', line);
  process.exit(1);
}
console.log(`契约通过：${now.files} 个文件 → 原始 ${now.rawCount} 笔 → 合并 ${now.mergedCount} 笔，` +
  `支出 ${now.totals.expense} / 收入 ${now.totals.income} / 不计 ${now.totals.neutral}，id 指纹全部一致。`);
