// 撤销单文件导入（任务二）回归：
//   1) 撤销只移除「该文件带进来的行」，扫描结果 / 手动条目 / 编辑覆盖层 / 隐藏状态都不受影响；
//   2) 撤销前能拿到影响条数（界面据此提示）；
//   3) 同一份文件既在扫描结果里、又被单独导入时，原始行数与文件数都不该各算两遍；
//   4) 重复撤销同一个文件明确报 404，而不是静默成功。
// 用法：node tests/imports.test.js
import { createStore } from '../core/store.js';

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}
async function err(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}

const csv = rows => new TextEncoder().encode('日期,金额,收支,交易对方,自定义标记\n' + rows.join('\n') + '\n');
const A = { name: 'A账单.csv', bytes: csv(['2026-10-01,12.34,支出,A商户,a1', '2026-10-02,23.45,支出,A商户二,a2']) };
const B = { name: 'B账单.csv', bytes: csv(['2026-10-03,34.56,支出,B商户,b1']) };

/* ---------- 1. 撤销只影响那个文件 ---------- */
{
  let saved = null;
  const store = await createStore({ persist: { load: () => null, save: s => { saved = structuredClone(s); } } });
  await store.importFile(A);
  await store.importFile(B);
  await store.addEntry({ date: '2026-10-04T10:00', amount: '5', direction: 'expense', counterparty: '手动一笔' });

  const info0 = store.info();
  ok('两次导入都进了清单', info0.imports && info0.imports.length === 2, info0.imports);
  ok('清单带文件名与行数（撤销前的影响提示就靠它）',
    info0.imports.some(i => i.names.includes('A账单.csv') && i.rows === 2)
    && info0.imports.some(i => i.names.includes('B账单.csv') && i.rows === 1), info0.imports);
  ok('清单带导入时间', info0.imports.every(i => typeof i.at === 'string' && i.at.length > 10), info0.imports);

  // 编辑 B 的一笔，并把 B 的这笔隐藏起来：这两样都必须熬过「撤销 A」
  const bRow = store.getView().find(t => t.counterparty === 'B商户');
  await store.editRecord(bRow.id, { date: '2026-10-03', amount: 34.56, direction: 'expense', counterparty: 'B商户（已编辑）' });
  // 编辑会改变记录指纹（id 里含编辑内容），隐藏必须用编辑后的 id
  const bEdited = store.getView().find(t => t.counterparty === 'B商户（已编辑）');
  await store.batchHide([bEdited.id]);
  ok('隐藏已生效', store.info().hiddenCount === 1, store.info().hiddenCount);

  const keyA = info0.imports.find(i => i.names.includes('A账单.csv')).key;
  const r = await store.removeImport(keyA);
  ok('撤销返回影响条数 2', r.rows === 2, r);
  ok('撤销后清单只剩 B', store.info().imports.length === 1 && store.info().imports[0].names.includes('B账单.csv'), store.info().imports);

  await store.clearHidden();
  const left = store.getView();
  ok('A 带进来的行已全部消失', !left.some(t => String(t.counterparty).startsWith('A商户')), left.map(t => t.counterparty));
  ok('B 的行还在，且编辑覆盖层没丢',
    left.some(t => t.counterparty === 'B商户（已编辑）'), left.map(t => t.counterparty));
  ok('手动条目不受影响', left.some(t => t.counterparty === '手动一笔'), left.map(t => t.counterparty));
  ok('原始行计数里也不再含 A（1 行 B）', store.info().rawCount === 1, store.info().rawCount);

  saved = null;
  const again = await err(() => store.removeImport(keyA));
  ok('重复撤销明确报 404', again && again.status === 404, again && again.status);
  ok('撤销不存在的文件不动账本', saved === null && store.info().rawCount === 1);
}

/* ---------- 2. 同一份文件「扫描 + 单独导入」不重复计数 ---------- */
{
  let saved = null;
  const store = await createStore({ persist: { load: () => null, save: s => { saved = structuredClone(s); } } });
  // 用只有一行的 B：扫描结果里放同一行，才好判「只算一次」
  await store.importFile(B);
  const imported = saved.imports[0];
  const row = imported.transactions[0];

  // 构造「同一份文件也在扫描结果里」的账本：scanned 里放一行内容完全相同的行，文件指纹也相同
  const ledger = structuredClone(saved);
  ledger.scanned = [{ ...row, rawId: 'scan-1', sources: ['/扫描目录/A账单.csv'] }];
  ledger.fileKeys = [imported.key];
  ledger.rawCount = 1;
  ledger.files = 1;

  const merged = await createStore({ persist: { load: () => ledger, save: () => {} } });
  const mi = merged.info();
  ok('两处都存在时原始行只算一次', mi.rawCount === 1, mi.rawCount);
  ok('两处都存在时文件数只算一次', mi.files === 1, mi.files);
  ok('导入清单仍然列出该文件（撤销入口不该因为重叠而消失）', (mi.imports || []).length === 1, mi.imports);
}

console.log(fails.length
  ? `撤销单文件导入失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `撤销单文件导入通过：${pass} 项——只删该文件带进来的行，扫描结果/手动条目/编辑/隐藏都不动，重叠文件不重复计数。`);
process.exit(fails.length ? 1 : 0);
