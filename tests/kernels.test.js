// 双内核等价测试：同一串操作分别走 httpKernel（独立进程 + 一次性数据目录）与 localKernel（内存持久化），
// 逐步比对响应。目的是保证「前端直连内核」以后不会和 HTTP 宿主算出不同结果。
// 用法：node tests/kernels.test.js
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { setUnrarWasm, setCMapUrl } from '../core/scan.js';
import { createStore } from '../core/store.js';
import { hashHex } from '../core/hash.js';
import * as host from '../hosts/node.js';
import { httpKernel, localKernel } from '../public/src/kernel.js';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8411;
host.install({ setUnrarWasm, setCMapUrl });

// 两边用同一份起始状态（真实账本的只读快照）。
// folders 换成仓库里真实存在的样本目录：账本里记的是导出时那台机器的工作目录（.../samples），
// 在这台机器上扫描只会报「文件夹不存在」并把扫描结果清空，后面的取 id / 下钻全都会 404——
// 那样这个等价测试只剩三步，「几十次写操作之后两端是否仍然逐字一致」根本没被验到
const seed = (() => {
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'state.json'), 'utf8'));
  j.folders = [path.join(ROOT, 'samples', '账单A'), path.join(ROOT, 'samples', '账单B')];
  return JSON.stringify(j);
})();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-kernels-'));
fs.writeFileSync(path.join(tmp, 'state.json'), seed);

// 静态资源由宿主给出（hosts/node.js 的 assets 读 public/ 与 node_modules/），两端同源

const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp },
  stdio: 'ignore',
});
const stop = () => { srv.kill(); fs.rmSync(tmp, { recursive: true, force: true }); };

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://localhost:${PORT}/api/state`); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('http 壳未在 12 秒内就绪');
}

const MASK = [
  [/"(scannedAt|at)":"[^"]*"/g, '"$1":"<T>"'],
  [/20\d\d-\d\d-\d\d[ T]\d\d:\d\d(:\d\d)?/g, '<TS>'],
  [/\b(op|m)-[0-9a-f]{4,16}\b/g, '<ID>'],
  [/"port":\d+/g, '"port":"<PORT>"'],
  [/"id":"[0-9a-f]{12}"/g, '"id":"<V>"'],
  // 账本路径本来就该两端不同（HTTP 壳在临时目录，直连内核在仓库 data 目录），只比它是不是都报了出来
  [/"stateFile":"[^"]*"/g, '"stateFile":"<PATH>"'],
];
const mask = s => MASK.reduce((t, [re, rep]) => t.replace(re, rep), s);
const canon = v => Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]))
  : v;

function tracked(label, store) {
  const log = [];
  const wrap = (name, fn) => async (...args) => {
    try {
      const r = await fn(...args);
      const text = typeof r === 'string'
        ? `text(${r.length}) h=${hashHex(mask(r), 10)}`
        : JSON.stringify(canon(r));
      log.push(mask(`${label}.${name} -> ${text}`));
      return r;
    } catch (e) {
      log.push(`${label}.${name} !! ${e.status || ''} ${mask(String(e.message))}`);
      throw e;
    }
  };
  const k = store;
  for (const name of Object.keys(k)) {
    if (typeof k[name] !== 'function') continue;
    const orig = k[name].bind(k);
    k[name] = wrap(name, orig);
  }
  return { kernel: k, log };
}

// 预期失败的调用：让序列继续走，两侧各记录同一份错误语义
async function q(fn) {
  try { return await fn(); } catch (e) { return { error: e.message, status: e.status }; }
}

// 一条操作序列；返回值用来给下一步取 id（两个内核各取自己的，序列形状保持一致）
async function run(kernel) {
  const grab = () => kernel.getState().then(s => s.transactions.find(t => !t.manual && t.duplicates > 1)?.id
    ?? s.transactions.find(t => !t.manual)?.id);
  const id = await grab();
  await kernel.scan();
  await kernel.getParts(id);
  await kernel.editTransaction(id, { date: '2026-03-05 10:20:30', amount: 88.88, direction: 'expense', category: '测试分类', counterparty: '测试对方', account: '测试账户', description: '测试摘要', status: '成功' });
  const s1 = await kernel.getState();
  const ids = s1.transactions.map(t => t.id);
  await kernel.batchEdit({ ids, patch: { category: { op: 'set', value: '批量后分类' } }, dryRun: true });
  const be = await kernel.batchEdit({ ids, patch: { amount: { op: 'delta', value: 1.5 } } });
  await kernel.undo(be.opId);
  const bh = await kernel.batchHide(ids.slice(0, 2));
  await kernel.undo(bh.opId);
  // 复核出队：真实账本里没有待复核行，两侧都必须给出同一句「没有变化」；
  // 成功路径由 tests/review.test.js 用合成扫描件覆盖
  await q(() => kernel.batchReview({ ids: ids.slice(0, 2), reviewState: 'confirmed' }));
  await q(() => kernel.batchReview({ ids, reviewState: '不是状态' }));
  await q(() => kernel.batchReview({ ids: [], reviewState: 'pending' }));
  const man = await kernel.createTransaction({ date: '2026-04-01', amount: 12.34, direction: 'income', counterparty: '手动测试' });
  await kernel.updateTransaction(man.id, { date: '2026-04-02', amount: 23.45, direction: 'expense', counterparty: '手动改' });
  await kernel.deleteTransaction(man.id);
  await kernel.setRules({ useBuiltin: false, custom: [] });
  await kernel.setRules({ useBuiltin: true, custom: [] });
  // 界面偏好（看板布局 + 主题 + 显示大小）也在账本里，两个内核必须给出同一份东西
  await kernel.getUi();
  await kernel.setUi({ theme: 'dark' });
  await kernel.setUi({ scale: 'lg' });
  await kernel.setUi({ layout: [{ id: 'a', type: 'stats', title: '总览', wmode: 'full' }] });
  await kernel.getUi();
  await q(() => kernel.setUi({ theme: '不是主题' }));
  await q(() => kernel.setUi({ scale: '不是档位' }));
  await q(() => kernel.setUi({ layout: '不是布局' }));
  // 编辑后记录 id 会按新内容重算，重新取一次才能命中同一条
  const s2 = await kernel.getState();
  const id2 = s2.transactions.find(t => !t.manual && t.duplicates > 1)?.id ?? s2.transactions.find(t => !t.manual)?.id;
  await q(() => kernel.split(id2));
  await q(() => kernel.unsplit(id2));
  await kernel.clearHidden();
  await kernel.clearUnmerged();
  await kernel.getState();
  const csv = await kernel.exportCsv();
  const snap = await kernel.snapshot({ layout: [{ id: 'a', type: 'stats', span: 3 }], theme: 'light' });
  console.log(`  快照一致：csv ${csv.length} 字符 / html ${snap.length} 字符`);
  await q(() => kernel.addFolder(''));
  await q(() => kernel.addFolder(path.join(ROOT, 'samples', '不存在')));
  await kernel.addFolder(path.join(ROOT, 'samples', '账单A'));
  await kernel.removeFolder(path.join(ROOT, 'samples', '账单A'));
  await q(() => kernel.getParts('nonexist'));
  await q(() => kernel.undo('nonexist'));
  await q(() => kernel.batchEdit({ ids: [], patch: {} }));
  await q(() => kernel.createTransaction({ date: 'xxx', amount: 0 }));
  await q(() => kernel.updateTransaction('nonexist', { date: '2026-01-01', amount: 1, direction: 'income' }));
  return kernel.getState();
}

await waitReady();
const httpSide = tracked('http', httpKernel({ base: `http://localhost:${PORT}` }));
const localSide = tracked('local', localKernel({ store: await createStore({
  persist: { load: () => JSON.parse(seed), save: () => {} },
}), host }));

const [ha, hb] = await Promise.all([run(httpSide.kernel).catch(e => `THROW ${e.message}`), run(localSide.kernel).catch(e => `THROW ${e.message}`)]);
stop();

const n = Math.max(httpSide.log.length, localSide.log.length);
let bad = 0;
for (let i = 0; i < n; i++) {
  const a = (httpSide.log[i] || '').replace(/^http\./, '');
  const b = (localSide.log[i] || '').replace(/^local\./, '');
  if (a === b) { console.log('= ', String(a).slice(0, 100)); continue; }
  bad++;
  let k = 0;
  while (k < (a || '').length && k < (b || '').length && (a || '')[k] === (b || '')[k]) k++;
  console.log(`≠  ${a.slice(0, 24)} 第 ${k} 字符起不同:`);
  console.log('   http  …', a.slice(Math.max(0, k - 160), k + 160), '…');
  console.log('   local …', b.slice(Math.max(0, k - 160), k + 160), '…');
}
const finalA = mask(JSON.stringify(canon(ha)));
const finalB = mask(JSON.stringify(canon(hb)));
if (finalA !== finalB) {
  bad++;
  let k = 0;
  while (k < finalA.length && k < finalB.length && finalA[k] === finalB[k]) k++;
  console.log('≠ 终态 /api/state 与本地内核结果不同');
  console.log('   http  …', finalA.slice(Math.max(0, k - 200), k + 200), '…');
  console.log('   local …', finalB.slice(Math.max(0, k - 200), k + 200), '…');
}
console.log(bad ? `\n差异 ${bad} 处 / ${n} 步` : `\n双内核等价：${n} 步调用与终态逐字一致（已遮蔽随机 id、时间戳与端口）`);
process.exit(bad ? 1 : 0);
