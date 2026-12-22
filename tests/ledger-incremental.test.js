// 增量账本的回归：这是「一次改动只写它真正改了的那部分」的护栏，也是「中途失败不留半本账」的护栏。
// 六条不变量：
//   1) 老账本（整包 state.json）第一次读到时：先备份原文，再拆成 提交文件 + 大对象，读出来的数据一行不少；
//   2) 改一笔只写 KB 级的提交文件，大对象一个字节都不重写；
//   3) 写入中途失败（磁盘满 / 改名失败）→ 磁盘上仍是上一份完整账本，重新打开读得出来；
//   4) 迁移前的备份失败 → 不迁移、抛错（内核转只读），原账本一字未动；
//   5) 提交文件指向的大对象缺失 → 抛错，绝不按空账本继续跑；
//   6) 老字段（transactions）与内容寻址去重、旧大对象回收都按设计走。
// 用法：node tests/ledger-incremental.test.js
import { createFileLedger, LEDGER_FORMAT } from '../core/ledger.js';
import { createStore } from '../core/store.js';

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

// 内存文件系统：语义与宿主注入的那份一致（读不到返回 null、改名原子、可注入失败），
// 这样「写到一半崩掉」能在测试里精确复现，而不用赌真实磁盘什么时候满
function memoryIo() {
  const files = new Map();
  const io = {
    files,
    written: 0,     // 累计写入字节数：用来算「一次改动到底搬了多少字节」
    failWrite: null, // (path) => true 时写失败
    failRename: null,
    async readText(p) { return files.has(p) ? files.get(p) : null; },
    async writeText(p, text) {
      if (io.failWrite && io.failWrite(p)) throw new Error('ENOSPC: no space left on device');
      io.written += text.length;
      files.set(p, text);
    },
    async rename(from, to) {
      if (!files.has(from)) throw new Error(`ENOENT: ${from}`);
      if (io.failRename && io.failRename(from, to)) throw new Error('EPERM: operation not permitted');
      files.set(to, files.get(from));
      files.delete(from);
    },
    async exists(p) { return files.has(p); },
    async remove(p) { files.delete(p); },
    async list(dir) {
      const pre = dir.endsWith('/') ? dir : `${dir}/`;
      return [...files.keys()]
        .filter(k => k.startsWith(pre) && !k.slice(pre.length).includes('/'))
        .map(k => k.slice(pre.length));
    },
    async mkdir() {},
  };
  return io;
}

const blobNames = io => [...io.files.keys()]
  .filter(k => k.startsWith('data/ledger/') && !k.slice('data/ledger/'.length).includes('/') && k.endsWith('.json'))
  .sort();
const backups = io => [...io.files.keys()].filter(k => k.startsWith('data/ledger/backup/')).sort();

// 一份「像真账本那么大」的老账本：2 万行，整包 5MB 级（这是整包重写代价的来源）
function legacyLedger(rows = 20000) {
  const scanned = Array.from({ length: rows }, (_, i) => ({
    rawId: `r${i.toString(16).padStart(8, '0')}`,
    contentKey: `c${i}`,
    date: `2026-0${(i % 9) + 1}-1${i % 9}T10:00:00.000Z`,
    day: `2026-0${(i % 9) + 1}-1${i % 9}`,
    amount: 10 + (i % 900),
    direction: i % 3 === 0 ? 'income' : 'expense',
    counterparty: `商户${i % 500}`,
    description: '扫码付款（测试夹具）',
    account: '招行储蓄卡',
    category: `分类${i % 30}`,
    status: '成功',
    channel: 'csv',
    extraKey: 'k'.repeat(40),
  }));
  return {
    folders: ['C:/我的账单'], scanned, rawCount: rows, files: 12, fileKeys: ['a'.repeat(32)],
    manual: [], hidden: [], errors: [], scannedAt: '2026-10-24T16:15:40.301Z',
    rules: { useBuiltin: true, custom: [] }, unmerged: [], edits: {}, reviews: {}, fileReports: [], ops: [],
    ui: { layout: [{ id: 'p1', type: 'stats', title: '总览', wmode: 'full' }], theme: 'dark', scale: 'md' },
  };
}

/* ---------- 1. 老账本：备份 → 迁移 → 一行不少 ---------- */
{
  const io = memoryIo();
  const legacy = legacyLedger();
  const text = JSON.stringify(legacy);
  io.files.set('data/state.json', text);
  const ledger = createFileLedger({ dir: 'data', io });
  const loaded = await ledger.load();
  ok('迁移后读回来的行数不变', loaded.scanned.length === legacy.scanned.length && loaded.scanned.length === 20000, loaded.scanned.length);
  ok('迁移后元数据与偏好不变',
    loaded.files === 12 && loaded.ui.theme === 'dark' && loaded.folders[0] === 'C:/我的账单', loaded.ui);
  const commit = JSON.parse(io.files.get('data/state.json'));
  ok('提交文件带格式标记', commit.format === LEDGER_FORMAT, commit.format);
  ok('大对象里放着扫描行', blobNames(io).includes(`data/ledger/${commit.scanned}.json`), blobNames(io));
  ok('迁移前自动备份了一份原文', backups(io).length === 1, backups(io));
  ok('备份与迁移前逐字节一致', io.files.get(backups(io)[0]) === text);
  ok('提交文件只有整本账的千分之一量级',
    io.files.get('data/state.json').length * 100 < text.length,
    { commit: io.files.get('data/state.json').length, ledger: text.length });
  ok('迁移后没有回写来源（folders 仍是用户给的路径）', loaded.folders[0] === 'C:/我的账单');
}

/* ---------- 2. 改一笔只写提交文件 ---------- */
{
  const io = memoryIo();
  const legacy = legacyLedger();
  const text = JSON.stringify(legacy);
  io.files.set('data/state.json', text);
  const ledger = createFileLedger({ dir: 'data', io });
  const loaded = await ledger.load();
  const before = new Map(blobNames(io).map(k => [k, io.files.get(k)]));
  io.written = 0;
  // 隐藏一笔：内核这条路上改的只有 hidden 数组，扫描行一个字节都没动
  await ledger.save({ ...loaded, hidden: ['0123456789ab'] });
  const after = new Map(blobNames(io).map(k => [k, io.files.get(k)]));
  ok('大对象没有被重写', [...before.keys()].every(k => after.get(k) === before.get(k)) && before.size === after.size, [...after.keys()]);
  ok('这一次改动的写入量不到整本账的 1%', io.written * 100 < text.length, { written: io.written, ledger: text.length });
  ok('隐藏状态确实落进了提交文件', JSON.parse(io.files.get('data/state.json')).meta.hidden.length === 1);
  const again = await createFileLedger({ dir: 'data', io }).load();
  ok('重新打开账本读得到这次改动', again.hidden.length === 1 && again.scanned.length === legacy.scanned.length, again.hidden);
}

/* ---------- 3. 中途失败不留半本账 ---------- */
{
  const io = memoryIo();
  const legacy = legacyLedger(200);
  io.files.set('data/state.json', JSON.stringify(legacy));
  const ledger = createFileLedger({ dir: 'data', io });
  const loaded = await ledger.load();
  // 提交文件改名失败：大对象已经写了，但这次改动不该生效
  io.failRename = (from, to) => to === 'data/state.json';
  let threw = null;
  try {
    await ledger.save({ ...loaded, hidden: ['deadbeef0001'] });
  } catch (e) { threw = e; }
  io.failRename = null;
  ok('提交失败要抛回调用方', !!threw && /EPERM/.test(threw.message), threw && threw.message);
  const reopened = await createFileLedger({ dir: 'data', io }).load();
  ok('提交失败后盘上仍是上一份完整账本', reopened.hidden.length === 0 && reopened.scanned.length === 200, reopened.hidden);
  ok('没有留下 .tmp 垃圾', ![...io.files.keys()].some(k => k.endsWith('.tmp')), [...io.files.keys()]);
  // 大对象写失败（磁盘满）：拿一份新数据逼出一次大对象写入，失败后现状仍不该动
  io.failWrite = p => p.startsWith('data/ledger/') && p.endsWith('.json.tmp');
  threw = null;
  const changedRows = loaded.scanned.slice(0, 100);
  try { await ledger.save({ ...loaded, hidden: ['deadbeef0002'], scanned: changedRows }); } catch (e) { threw = e; }
  io.failWrite = null;
  ok('大对象写失败要抛回调用方', !!threw && /ENOSPC/.test(threw.message), threw && threw.message);
  const again = await createFileLedger({ dir: 'data', io }).load();
  ok('大对象写失败后账本仍读得出来且没有半截改动', again.hidden.length === 0 && again.scanned.length === 200, again.scanned.length);
}

/* ---------- 4. 备份失败就不迁移 ---------- */
{
  const io = memoryIo();
  const text = JSON.stringify(legacyLedger(50));
  io.files.set('data/state.json', text);
  io.failWrite = p => p.startsWith('data/ledger/backup/');
  let threw = null;
  try { await createFileLedger({ dir: 'data', io }).load(); } catch (e) { threw = e; }
  io.failWrite = null;
  ok('备份失败必须抛错（内核据此转只读）', !!threw && /备份失败/.test(threw.message), threw && threw.message);
  ok('备份失败后原账本一字未动', io.files.get('data/state.json') === text);
  ok('备份失败后没有写出任何大对象', blobNames(io).length === 0, blobNames(io));
}

/* ---------- 5. 大对象缺失不能当空账本 ---------- */
{
  const io = memoryIo();
  io.files.set('data/state.json', JSON.stringify(legacyLedger(10)));
  await createFileLedger({ dir: 'data', io }).load();
  const commit = JSON.parse(io.files.get('data/state.json'));
  io.files.delete(`data/ledger/${commit.scanned}.json`);
  let threw = null;
  try { await createFileLedger({ dir: 'data', io }).load(); } catch (e) { threw = e; }
  ok('大对象缺失要抛错而不是给出空账本', !!threw && /片段缺失/.test(threw.message), threw && threw.message);
}

/* ---------- 6. 老字段兼容、内容寻址去重、旧大对象回收 ---------- */
{
  const io = memoryIo();
  // 更老的账本：行放在 transactions 里（内核 normalizeState 至今仍认这个键）
  io.files.set('data/state.json', JSON.stringify({ folders: ['C:/老账本'], transactions: legacyLedger(3).scanned, rawCount: 3 }));
  const ledger = createFileLedger({ dir: 'data', io });
  const loaded = await ledger.load();
  const store = await createStore({ persist: { load: () => loaded, save: () => {} } });
  ok('老字段 transactions 迁移后内核仍读得到行', store.info().transactions.length === 3, store.info().transactions.length);

  // 同样的内容再存一次：内容寻址，不该多写一份大对象
  const first = blobNames(io).length;
  io.written = 0;
  await ledger.save(loaded);
  ok('内容没变时大对象不重写', blobNames(io).length === first && io.written < 2000, { blobs: blobNames(io).length, written: io.written });
  // 换成另一批行：旧大对象要被回收，不留垃圾
  await ledger.save({ ...loaded, scanned: legacyLedger(5).scanned });
  const commit = JSON.parse(io.files.get('data/state.json'));
  ok('旧大对象在提交后被清理', blobNames(io).length === 1 && blobNames(io)[0].endsWith(`${commit.scanned}.json`), blobNames(io));
}

console.log(fails.length
  ? `增量账本回归失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `增量账本回归通过：${pass} 项——老账本先备份后迁移、改一笔只写 KB 级提交文件、中途失败不留半本账、片段缺失不冒充空账本、旧大对象回收。`);
process.exit(fails.length ? 1 : 0);
