// 界面偏好落盘隔离测试：证明「改视图（布局/主题）」只写 KB 级的 ui 通道，
// 绝不重写整个账本（data/state.json）。这条隔离是性能关键——
// 账本动辄 5MB 级，每拖一次卡片就整包重写会卡。
// 用法：node tests/ui-separate.test.js
import { createStore } from '../core/store.js';

// 两个独立落盘通道：ledger 是整包账本，ui 是看板布局 + 主题的小文件。
// 各自计数，断言互不串门。
function channels() {
  let ledgerWrites = 0;
  let uiWrites = 0;
  let lastUi = null;
  const persist = {
    load: () => null,                 // 首次启动：账本不存在
    save: () => { ledgerWrites++; },  // 整包写入（重）
  };
  const persistUi = {
    load: () => null,                 // 没有独立偏好文件
    save: (u) => { uiWrites++; lastUi = u; }, // 只写布局 + 主题（轻）
  };
  return { persist, persistUi, get: () => ({ ledgerWrites, uiWrites, lastUi }) };
}

function assert(cond, msg) {
  if (!cond) { console.error('✗', msg); process.exit(1); }
  console.log('✓', msg);
}

const c = channels();
const store = await createStore({ persist: c.persist, persistUi: c.persistUi });
const s0 = c.get();
assert(s0.ledgerWrites === 0 && s0.uiWrites === 0, '首次启动不写任何文件（账本与偏好都按空启动）');

// 改主题：高频操作，必须只走 ui 通道
await store.setUi({ theme: 'dark' });
const s1 = c.get();
assert(s1.uiWrites === 1 && s1.ledgerWrites === 0, '改主题只写 ui 通道，不碰账本');
assert(s1.lastUi && s1.lastUi.theme === 'dark' && !('scanned' in (s1.lastUi || {})),
  'ui 文件内容只有 {layout, theme, scale}，不含任何记账数据');

// 改显示大小（小/中/大）：同一套隔离约定，顺带钉住内核认哪几个值
assert(await store.setUi({ scale: 'lg' }).then(u => u.scale === 'lg'), '显示大小写入并回读');
await store.setUi({ scale: 'md' });
let threw = false;
try { await store.setUi({ scale: '巨大' }); } catch { threw = true; }
assert(threw, '不认识的显示大小按脏数据拒绝（400）');

// 拖卡片改布局：同样只走 ui 通道
const layout = [{ id: 'stats', type: 'stats' }, { id: 'table', type: 'table' }];
await store.setUi({ layout });
const s2 = c.get();
assert(s2.uiWrites === 4 && s2.ledgerWrites === 0, '改布局只写 ui 通道，不碰账本');

// 数据操作：写账本，但不应触发 ui 通道（ui 是视图状态，不是账本状态）
await store.addEntry({ date: '2026-10-26', amount: 12.5, direction: 'expense', category: '测试' });
const s3 = c.get();
assert(s3.ledgerWrites === 1 && s3.uiWrites === 4, '记一笔只写账本，不串到 ui 通道');

// 回归护栏：若某宿主漏接 persistUi，setUi 会退化为整包重写账本——这里显式标出风险
const c2 = channels();
const store2 = await createStore({ persist: c2.persist }); // 故意不传 persistUi
await store2.setUi({ theme: 'neon' });
const s4 = c2.get();
assert(s4.ledgerWrites === 1, '护栏确认：缺 persistUi 时 setUi 会退化为重写账本（宿主必须提供 persistUi）');

console.log('\n界面偏好落盘隔离：全部通过。改视图只碰 ui 文件，账本纹丝不动。');
