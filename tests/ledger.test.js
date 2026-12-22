// 账本安全回归：这是记账软件最不能出错的一条——读不到账本时必须出声，绝不能按空账本继续跑，
// 因为用户随手一次编辑就会把磁盘上的真实数据覆盖掉。三条不变量：
//   1) persist.load 抛错 → 内核进入只读模式，所有写操作报错且一次都不落盘；
//   2) persist.save 抛错 → 错误原样抛回调用方（界面显示），且不会卡死后续写入；
//   3) 写串行化 → 异步宿主上并发写不会交叉产出半个 JSON。
// 用法：node tests/ledger.test.js
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { createStore } from '../core/store.js';

const ROOT = path.join(import.meta.dirname, '..');
const PORT = 8422;

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

// 断言拒绝（reject），返回错误对象而不是结果
async function err(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}

/* ---------- 1. 账本读坏：只读，且一次都不写 ---------- */
{
  const writes = [];
  const store = await createStore({
    persist: {
      load: () => { throw new Error('Unexpected token < in JSON at position 0'); },
      save: async s => { writes.push(JSON.stringify(s).length); },
    },
  });
  const info = store.info();
  ok('读坏时 loadError 带原因', typeof info.loadError === 'string' && info.loadError.includes('Unexpected token'), info.loadError);
  ok('读坏时提示已停止写入', (info.loadError || '').includes('停止一切写入'), info.loadError);
  ok('读坏时看板仍能打开', Array.isArray(info.transactions) && info.transactions.length === 0);
  const readOnlyHost = { isDirectory: () => true, walkFiles: async () => ({ files: [], errors: [] }) };
  for (const call of [
    () => store.addFolder('C:/x'),
    () => store.addEntry({ date: '2026-01-01', amount: 1, direction: 'expense' }),
    () => store.setRules({ useBuiltin: false, custom: [] }),
    () => store.clearHidden(),
    () => store.scan(readOnlyHost),
  ]) {
    const e = await err(call);
    ok('只读模式下写操作被拒', e && e.status === 500, e && { status: e.status, message: e.message });
  }
  ok('只读模式下零落盘（真实数据没被覆盖）', writes.length === 0, writes);
}

/* ---------- 2. 首次启动：没有账本文件不算错误 ---------- */
{
  const writes = [];
  const store = await createStore({ persist: { load: () => null, save: s => writes.push(s) } });
  ok('无账本时正常启动', store.info().loadError === null, store.info().loadError);
  await store.addFolder('C:/x');
  ok('无账本时可正常写入', writes.length === 1 && writes[0].folders[0] === 'C:/x', writes);
}

/* ---------- 3. 落盘失败：抛回调用方，且不毒害后续写入 ---------- */
{
  let diskOk = false;
  const store = await createStore({
    persist: {
      load: () => null,
      save: async () => { if (!diskOk) throw new Error('ENOSPC: no space left on device'); },
    },
  });
  const e1 = await err(() => store.addFolder('C:/full'));
  ok('写失败要报错而不是静默', e1 && e1.status === 500 && e1.message.includes('账本未能写入'), e1 && e1.message);
  ok('写失败的原因带进消息', (e1 && e1.message || '').includes('ENOSPC'), e1 && e1.message);
  diskOk = true;
  const r = await store.addFolder('C:/ok');
  ok('写失败后仍可继续写入', r.folders.includes('C:/ok'), r.folders);
}

/* ---------- 4. 并发写串行化，且最后一次落盘是最新内容 ---------- */
{
  const seq = [];
  let inflight = 0, maxInflight = 0, last = null;
  const store = await createStore({
    persist: {
      load: () => null,
      save: async s => {
        inflight++; maxInflight = Math.max(maxInflight, inflight);
        seq.push(inflight);
        await new Promise(r => setTimeout(r, 5));
        inflight--; last = JSON.parse(JSON.stringify(s));
      },
    },
  });
  await Promise.all([
    store.addFolder('C:/a'), store.addFolder('C:/b'), store.addFolder('C:/c'),
    store.addEntry({ date: '2026-01-01', amount: 3.5, direction: 'income' }),
    store.setRules({ useBuiltin: false, custom: [] }),
  ]);
  ok('并发写串行（同一次只有一个在写）', maxInflight === 1, { seq, maxInflight });
  ok('每次写请求都落盘', seq.length === 5, seq.length);
  ok('最后一次落盘包含全部改动', ['C:/a', 'C:/b', 'C:/c'].every(p => last.folders.includes(p))
    && last.manual.length === 1 && last.rules.useBuiltin === false, last && { folders: last.folders, manual: last.manual.length, rules: last.rules });
}

/* ---------- 5. 端到端：真实损坏的 state.json 经 Express 壳 ---------- */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-'));
  const STATE = path.join(tmp, 'state.json');
  fs.writeFileSync(STATE, '{"folders":["C:/真实账单"],"scanned":[],"rawCount":42}坏文件');
  const before = fs.readFileSync(STATE, 'utf8');
  const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp },
    stdio: 'ignore',
  });
  const stop = () => { srv.kill(); fs.rmSync(tmp, { recursive: true, force: true }); };
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`http://localhost:${PORT}/api/state`)).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    const s = await (await fetch(`http://localhost:${PORT}/api/state`)).json();
    ok('壳端把损坏原因报给前端', typeof s.loadError === 'string' && s.loadError.includes('合法 JSON'), s.loadError);
    const res = await fetch(`http://localhost:${PORT}/api/folders`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: ROOT }),
    });
    ok('壳端拒绝写入并返回 500', res.status === 500, { status: res.status, body: await res.text() });
    ok('损坏账本原文一字未动', fs.readFileSync(STATE, 'utf8') === before);
    // 文件不存在（首次启动）不能报成损坏
    fs.rmSync(STATE);
    const srv2 = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      env: { ...process.env, PORT: String(PORT + 1), PF_DATA_DIR: tmp },
      stdio: 'ignore',
    });
    try {
      for (let i = 0; i < 60; i++) {
        try { if ((await fetch(`http://localhost:${PORT + 1}/api/state`)).ok) break; } catch {}
        await new Promise(r => setTimeout(r, 200));
      }
      const fresh = await (await fetch(`http://localhost:${PORT + 1}/api/state`)).json();
      ok('没有账本文件时不算损坏', fresh.loadError === null, fresh.loadError);
      const added = await fetch(`http://localhost:${PORT + 1}/api/folders`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: ROOT }),
      });
      ok('没有账本时可正常写入', added.ok, added.status);
      // 原子写：目标文件始终是完整 JSON，不留 .tmp 垃圾
      ok('落盘用临时文件改名，目录里不留 .tmp', !fs.readdirSync(tmp).some(n => n.endsWith('.tmp')), fs.readdirSync(tmp));
      ok('落盘内容是合法 JSON', !!JSON.parse(fs.readFileSync(STATE, 'utf8')));
    } finally { srv2.kill(); }
  } finally { stop(); }
}

{
  const unit = { name: '手机账单.csv', bytes: new TextEncoder().encode('日期,金额,收支,交易对方,自定义标记\n2026-10-01,12.34,支出,手机导入商户,phone-1\n') };
  let saved;
  const store = await createStore({ persist: { load: () => null, save: s => { saved = structuredClone(s); } } });
  const result = await store.importFile(unit);
  ok('单文件通过账单解析器摄取', result.rawCount === 1 && store.info().transactions[0].counterparty === '手机导入商户', result);
  ok('单文件原始列可用于自定义去重', store.customExtraFields().includes('自定义标记'));
  const id = store.getView()[0].id;
  ok('导入文件明细保留原始来源', store.parts(id).parts.length === 1 && !store.parts(id).parts[0].manual);
  await store.editRecord(id, { date: '2026-10-01', amount: 22.34, direction: 'expense', counterparty: '导入后编辑' });
  const second = await store.importFile({ ...unit, name: '改名账单.csv' });
  ok('重复选取同内容文件不重复添加', second.duplicate && store.info().rawCount === 1 && store.info().files === 1);
  await store.scan({ isDirectory: () => true, walkFiles: async () => ({ files: [], errors: [] }) });
  ok('重新扫描不清空单文件导入与编辑', store.getView().length === 1 && store.getView()[0].counterparty === '导入后编辑');
  const reloaded = await createStore({ persist: { load: () => saved, save: () => {} } });
  ok('重新打开账本保留单文件导入', reloaded.info().rawCount === 1 && reloaded.info().files === 1 && reloaded.exportCsv().includes('导入后编辑'));
  const invalid = await err(() => store.importFile({ name: '照片.heic', bytes: unit.bytes }));
  ok('不支持的单文件格式明确报错', invalid && invalid.message.includes('不支持'));
  const empty = await err(() => store.importFile({ name: 'empty.csv', bytes: new TextEncoder().encode('hello') }));
  ok('未识别到记录明确报错', empty && empty.message.includes('未识别'));
  ok('失败导入不改变已存账本', store.info().rawCount === 1 && store.info().files === 1);
  // 照片只走单文件导入这道宽一档的门：没有视觉通道的一端不报错，只留一张「本端未开启视觉通道」的报告
  const photoStore = await createStore({ persist: { load: () => null, save: () => {} } });
  const photo = await photoStore.importFile({ name: '账单照片.png', bytes: new Uint8Array([137, 80, 78, 71]) });
  ok('照片在单文件入口放行并挂上待 OCR 的报告', photo.files === 1 && photo.rawCount === 0
    && photo.fileReports.some(r => r.kind === 'image' && r.status === 'needs-ocr'), photo);
  const locked = await createStore({ persist: { load: () => { throw new Error('坏账本'); }, save: () => { throw new Error('不应写入'); } } });
  const readonly = await err(() => locked.importFile(unit));
  ok('只读模式拒绝单文件导入且不改变内存', readonly && readonly.status === 500 && locked.getView().length === 0);
  const fullDisk = await createStore({ persist: { load: () => null, save: () => { throw new Error('ENOSPC'); } } });
  const unsaved = await err(() => fullDisk.importFile(unit));
  ok('导入落盘失败明确报错并回退数据', unsaved && unsaved.message.includes('ENOSPC') && fullDisk.getView().length === 0 && fullDisk.info().scannedAt === null);
}

/* ---------- 6. Express 端单文件导入：字节进得来，来源文件一字不动 ---------- */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-import-'));
  const DATA = path.join(tmp, 'data');
  fs.mkdirSync(DATA);
  // 来源文件放在数据目录之外：这一条要证明「服务端只读来源、只写自己的数据目录」
  const SRC = path.join(tmp, '来源账单.csv');
  fs.writeFileSync(SRC, '日期,金额,收支,交易对方\n2026-10-02,66.60,支出,HTTP 导入商户\n');
  const before = fs.readFileSync(SRC);
  const PORT6 = 8424;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT6), PF_DATA_DIR: DATA },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`http://localhost:${PORT6}/api/state`)).ok) break; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    const caps = await (await fetch(`http://localhost:${PORT6}/api/state`)).json();
    ok('Express 端声明自己能选单个账单文件', caps.caps && caps.caps.filePick === true, caps.caps);
    const post = body => fetch(`http://localhost:${PORT6}/api/imports?name=${encodeURIComponent('来源账单.csv')}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body,
    });
    const res = await post(fs.readFileSync(SRC));
    const r = await res.json();
    ok('Express 端收到单文件导入并解析出行', res.ok && r.rawCount === 1 && r.duplicate === false, { status: res.status, r });
    const st = await (await fetch(`http://localhost:${PORT6}/api/state`)).json();
    ok('导入结果落在 state.imports（与桌面壳同一份）',
      st.imports.length === 1 && st.transactions.some(t => t.counterparty === 'HTTP 导入商户'),
      { imports: st.imports, n: st.transactions.length });
    const again = await (await post(fs.readFileSync(SRC))).json();
    ok('同内容再导一次判定为重复', again.duplicate === true, again);
    const badName = await fetch(`http://localhost:${PORT6}/api/imports?name=${encodeURIComponent('账单.heic')}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: fs.readFileSync(SRC),
    });
    ok('不支持的格式明确报错', badName.status === 400, badName.status);
    ok('导入来源文件一字未动', fs.readFileSync(SRC).equals(before));
    ok('服务端没把任何账本文件写回来源目录', fs.readdirSync(tmp).sort().join(',') === 'data,来源账单.csv', fs.readdirSync(tmp));
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(fails.length ? `账本安全回归失败 ${fails.length} 项：\n  ${fails.join('\n  ')}` : `账本安全回归通过：${pass} 项检查——读坏只读、写失败必报、并发写串行、损坏账本原文未被覆盖、单文件导入与重扫隔离、Express 单文件导入不回写来源。`);
process.exit(fails.length ? 1 : 0);
