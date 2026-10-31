// 复核队列回归（OCR 阶段 2）：机器的把握与人的确认分两层存，界面才既不会骗人也不会失忆。
// 六条不变量：
//   1) pending 只在原始行上，人的确认按 rawId 另存（state.reviews），重开账本仍在；
//   2) 确认/退回是整组可撤销的一次操作，撤销精确回到该操作前的状态；
//   3) 弱通道限制随确认解除——识别错误的两行内容撞在一起时，未确认不许静默合并，确认后按正常规则合并；
//   4) 编辑一条待复核记录 = 人看过它，同样出队；
//   5) 人工确认只落在「机器没把握」的成员上，无损成员既不拦出队也不接收确认；
//   6) 文件级提醒跟着队列走——OCR 行全部核对完警告才撤，退回或撤销立刻回来；
//      而警告的说法由同一份判据决定：行都读出来了只差人看的是「待复核」，压根没读出行来的才是「未解析」；
//   7) 手机照片与扫描件 PDF 读同一份判据（照片把「这张图」当成一页登记），但措辞各说各的：页与张不混。
// 用法：node tests/review.test.js
import { createStore } from '../core/store.js';
import { makeTransaction } from '../core/normalize.js';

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

// 扫描件里的一行：视觉通道 + 余额链断掉 + 未经人工确认
function ocrRow(index, amount) {
  const t = makeTransaction({
    source: '招商银行交易流水-扫描件.pdf', unitKey: 'scan-1', index,
    date: new Date('2026-03-01T10:00:00'), amount, direction: 'expense',
    counterparty: '灰底商户', description: '扫码付款', account: '招行储蓄卡',
    channel: 'pdf-ocr', balance: 1000, ocrConf: 0.73, reviewState: 'pending',
  });
  t.balanceOk = false;
  t.balanceExpected = +(1000 - amount).toFixed(2);
  return t;
}

function fresh(rows, extra) {
  const seed = Object.assign({ folders: [], scanned: rows, rawCount: rows.length, files: 1,
    scannedAt: '2026-03-02T00:00:00.000Z' }, extra);
  let saved = null;
  return createStore({ persist: { load: () => structuredClone(seed), save: s => { saved = structuredClone(s); } } })
    .then(store => ({ store, snap: () => saved }));
}

// 扫描件那一份的文件报告：1 页无文本层，OCR 认出了行，机器自己没说清过金额
function scanReport(over = {}) {
  return { kind: 'pdf', file: '招商银行交易流水-扫描件.pdf', status: 'partial', pages: 1, textPages: 0,
    imagePages: [1], garbledPages: [], ocrPages: [1], rows: 2, notes: [], ...over };
}
function csvReport(over = {}) {
  return { kind: 'csv', file: '招商银行交易流水.csv', status: 'full', pages: 0, textPages: 0,
    imagePages: [], garbledPages: [], ocrPages: [], rows: 1, notes: [], ...over };
}

// 手机照片里的一行：来源键带 #IMG，通道是 image-ocr（判据与扫描件共用同一份）
function photoRow(index, amount) {
  const t = makeTransaction({
    source: '账单照片.jpg#IMG', unitKey: 'photo-1', index,
    date: new Date('2026-05-26T10:00:00'), amount, direction: 'expense',
    counterparty: '灰底商户', description: '扫码付款', account: '招行储蓄卡',
    channel: 'image-ocr', balance: 1000, ocrConf: 0.68, reviewState: 'pending',
  });
  t.balanceOk = false;
  t.balanceExpected = +(1000 - amount).toFixed(2);
  return t;
}

// 照片的页词汇是「一页 = 这张照片本身」，所以 imagePages/ocrPages 各填一个 1，判据不必为图片另开分支
function photoReport(over = {}) {
  return { kind: 'image', file: '账单照片.jpg', status: 'partial', pages: 1, textPages: 0,
    imagePages: [1], garbledPages: [], ocrPages: [1], rows: 2, notes: [], ...over };
}

/* ---------- 1. 待复核可见、确认落盘、重开不丢 ---------- */
{
  const rows = [ocrRow(1, 52.30), ocrRow(9, 8926.30)];
  const { store, snap } = await fresh(rows);
  const view = store.getView();
  ok('扫描件行进入待复核', view.length === 2 && view.every(t => t.reviewState === 'pending'), view.map(t => t.reviewState));
  ok('置信度与余额链结论随行走到大面', view.every(t => t.ocrConf === 0.73 && t.balanceOk === false),
    view.map(t => ({ c: t.ocrConf, b: t.balanceOk })));

  const first = view.find(t => t.amount === 52.30);
  const r = await store.setReview({ ids: [first.id], reviewState: 'confirmed' });
  ok('确认返回影响笔数与撤销凭据', r.ok && r.count === 1 && !!r.opId, r);
  const after = store.getView();
  const confirmed = after.find(t => t.amount === 52.30);
  ok('确认的记录出队', confirmed.reviewState === 'confirmed', confirmed && confirmed.reviewState);
  ok('未确认的记录留在队列', after.find(t => t.amount === 8926.30).reviewState === 'pending');
  ok('人的决定按 rawId 存，不覆盖机器原判',
    snap().reviews[first.rawId] === 'confirmed'
    && snap().scanned.find(t => t.rawId === first.rawId).reviewState === 'pending',
    { reviews: snap().reviews, raw: snap().scanned.map(t => t.reviewState) });

  const reloaded = await createStore({ persist: { load: () => snap(), save: () => {} } });
  const rv = reloaded.getView();
  ok('重开账本仍记得已确认', rv.find(t => t.amount === 52.30).reviewState === 'confirmed'
    && rv.find(t => t.amount === 8926.30).reviewState === 'pending', rv.map(t => [t.amount, t.reviewState]));

  const again = await err(() => store.setReview({ ids: [first.id], reviewState: 'confirmed' }));
  ok('重复确认不静默产出空操作组', again && again.message.includes('没有变化'), again && again.message);
}

/* ---------- 2. 整组撤销精确回滚 ---------- */
{
  const rows = [ocrRow(1, 52.30), ocrRow(2, 52.30)];
  const { store, snap } = await fresh(rows);
  ok('未确认时弱通道不静默合并', store.getView().length === 2, store.getView().map(t => t.duplicates));
  const ids = store.getView().map(t => t.id);
  const r = await store.setReview({ ids, reviewState: 'confirmed' });
  ok('一次确认整组生效', r.count === 2 && r.changed === 2, r);
  ok('确认后按正常规则合并为一笔', store.getView().length === 1 && store.getView()[0].duplicates === 2,
    store.getView().map(t => t.duplicates));
  ok('合并组仍带着最差的复核线索', store.getView()[0].channel === 'pdf-ocr' && store.getView()[0].balanceOk === false,
    { channel: store.getView()[0].channel, balanceOk: store.getView()[0].balanceOk });
  const undone = await store.undo(r.opId);
  ok('撤销后回到待复核', undone.ok && store.getView().length === 2
    && store.getView().every(t => t.reviewState === 'pending'), store.getView().map(t => t.reviewState));
  ok('撤销把 rawId 层的决定一并清掉', Object.keys(snap().reviews).length === 0, snap().reviews);
}

/* ---------- 3. 退回待复核 + 编辑算人看过 ---------- */
{
  const rows = [ocrRow(1, 52.30), ocrRow(9, 8926.30)];
  const { store, snap } = await fresh(rows);
  const v0 = store.getView();
  await store.setReview({ ids: v0.map(t => t.id), reviewState: 'confirmed' });
  const back = await store.setReview({ ids: [v0[0].id], reviewState: 'pending' });
  const v1 = store.getView();
  ok('退回让记录重新入队', back.count === 1 && v1.find(t => t.amount === v0[0].amount).reviewState === 'pending',
    v1.map(t => [t.amount, t.reviewState]));
  const rawOf = id => v0.find(t => t.id === id).rawId;
  const other = v0.find(t => t.id !== v0[0].id);
  ok('退回只删自己那条 rawId 的确认', snap().reviews[rawOf(v0[0].id)] === undefined
    && snap().reviews[rawOf(other.id)] === 'confirmed', snap().reviews);

  const target = v1.find(t => t.reviewState === 'pending');
  await store.editRecord(target.id, { date: target.date, amount: target.amount, direction: target.direction,
    counterparty: '改名后的商户' });
  const edited = store.getView().find(t => t.counterparty === '改名后的商户');
  ok('编辑一条待复核记录即出队', !!edited && edited.reviewState === 'confirmed',
    store.getView().map(t => [t.counterparty, t.reviewState]));
  ok('编辑不写 rawId 层，队列判据仍只有人工确认',
    Object.keys(snap().reviews).length === 1, snap().reviews);
}

/* ---------- 4. 手动条目不参与复核 ---------- */
{
  const rows = [ocrRow(1, 52.30)];
  const { store } = await fresh(rows);
  await store.addEntry({ date: '2026-03-02', amount: 12, direction: 'income', counterparty: '手动条目' });
  const manual = store.getView().find(t => t.manualId);
  ok('手动条目没有复核状态', manual && manual.reviewState == null, manual && manual.reviewState);
  const e = await err(() => store.setReview({ ids: [manual.id], reviewState: 'confirmed' }));
  ok('对手动条目做复核明确报错', e && e.message.includes('没有变化'), e && e.message);
  const empty = await err(() => store.setReview({ ids: [], reviewState: 'confirmed' }));
  ok('空选择明确报错', empty && empty.message.includes('未选择'), empty && empty.message);
  const bad = await err(() => store.setReview({ ids: rows.map(t => t.rawId), reviewState: 'whatever' }));
  ok('非法状态明确报错', bad && bad.message.includes('无效'), bad && bad.message);
}

/* ---------- 5. 混合通道合并组：无损成员不拦出队，也不接收人工确认 ---------- */
{
  const lossless = makeTransaction({
    source: '招商银行交易流水.csv', unitKey: 'csv-1', index: 3,
    date: new Date('2026-03-01T10:00:00'), amount: 52.30, direction: 'expense',
    counterparty: '灰底商户', txid: 'T1',
  });
  const rows = [lossless, Object.assign(ocrRow(1, 52.30), { txid: 'T1' })];
  const { store, snap } = await fresh(rows);
  const v = store.getView();
  ok('交易号一致时识别行与无损行合并', v.length === 1 && v[0].duplicates === 2, v.map(t => t.duplicates));
  ok('合并组里有一行没把握就整组待复核', v[0].reviewState === 'pending', v[0].reviewState);
  const r = await store.setReview({ ids: [v[0].id], reviewState: 'confirmed' });
  const machine = rows.filter(t => t.reviewState === 'pending').map(t => t.rawId);
  ok('确认只落在机器没把握的成员上', r.changed === 1 && Object.keys(snap().reviews).join() === machine.join(''),
    { changed: r.changed, reviews: snap().reviews, machine });
  ok('无损成员不拦出队', store.getView()[0].reviewState === 'confirmed', store.getView()[0].reviewState);
  const again = await err(() => store.setReview({ ids: [v[0].id], reviewState: 'confirmed' }));
  ok('混合组确认后同样不许重复确认', again && again.message.includes('没有变化'), again && again.message);
}

/* ---------- 6. 文件级提醒跟着队列走，行都读出来时只说「待复核」 ---------- */
{
  const rows = [ocrRow(1, 52.30), ocrRow(9, 8926.30)];
  const { store } = await fresh(rows, { fileReports: [scanReport()] });
  const rep = () => store.info().fileReports[0];
  const note = () => store.exportCsv().replace(/^\uFEFF/, '').split('\n')[0];
  const warned = () => note().startsWith('# 注意');

  ok('识别出的行按原始行上的文件归到报告里', rep().pendingReview === 2 && rep().reviewed === false
    && rep().unparsed === false, rep());
  ok('队列没清空时导出仍标注，但说的是待复核不是未解析', warned() && /待复核/.test(note())
    && !/未完全解析/.test(note()), note());

  const v = store.getView();
  await store.setReview({ ids: [v.find(t => t.amount === 52.30).id], reviewState: 'confirmed' });
  ok('核对一半时计数往下走但警告不提前撤', rep().pendingReview === 1 && !rep().reviewed && warned(), rep());

  const all = await store.setReview({ ids: [store.getView().find(t => t.amount === 8926.30).id], reviewState: 'confirmed' });
  ok('OCR 行全部人工核对后文件出警告名单', rep().pendingReview === 0 && rep().reviewed === true, rep());
  ok('导出头不再挂「本导出基于不完整数据」', !warned(), note());

  await store.setReview({ ids: store.getView().map(t => t.id), reviewState: 'pending' });
  ok('退回一笔把警告带回来', rep().pendingReview === 2 && !rep().reviewed && warned(), rep());
  await store.setReview({ ids: store.getView().map(t => t.id), reviewState: 'confirmed' });
  const undone = await store.undo(all.opId);
  ok('撤销同样把警告带回来', undone.ok && rep().pendingReview === 1 && !rep().reviewed && warned(), rep());
}

/* ---------- 7. 警告撤不掉的那几种：页没认出行、压根没读出来、无损文件 ---------- */
{
  const rows = [ocrRow(1, 52.30), ocrRow(9, 8926.30)];
  const { store } = await fresh(rows, { fileReports: [scanReport({ pages: 2, imagePages: [1, 2], ocrPages: [1] })] });
  const rep = () => store.info().fileReports[0];
  await store.setReview({ ids: store.getView().map(t => t.id), reviewState: 'confirmed' });
  ok('还有一页压根没认出行时看完已认出的也不算核对完', rep().pendingReview === 0 && !rep().reviewed
    && rep().unparsed === true, rep());
  // 这种文件两种问题都有：没读出来的页要按「未完全解析」说，同时把还剩几笔没看也带上
  const mixed = await fresh([ocrRow(1, 52.30), ocrRow(9, 8926.30)],
    { fileReports: [scanReport({ pages: 2, imagePages: [1, 2], ocrPages: [1] })] });
  ok('没读全又有人没看完时两笔账都记上',
    /未完全解析/.test(mixed.store.exportCsv()) && /2 笔待复核/.test(mixed.store.exportCsv()),
    mixed.store.exportCsv().replace(/^\uFEFF/, '').split('\n')[0]);

  const lossless = makeTransaction({
    source: '招商银行交易流水.csv', unitKey: 'csv-1', index: 1,
    date: new Date('2026-03-01T09:00:00'), amount: 10, direction: 'expense', counterparty: '无损商户',
  });
  const s2 = await fresh([lossless], { files: 2, fileReports: [
    csvReport(), scanReport({ status: 'needs-ocr', rows: 0, ocrPages: [], notes: ['无文本层，未解析'] }),
  ] });
  const note = s2.store.exportCsv().split('\n')[0];
  ok('没引擎读不出的文件不看复核队列，警告常驻', s2.store.info().fileReports[1].reviewed === false
    && s2.store.info().fileReports[1].unparsed === true && note.includes('招商银行交易流水-扫描件.pdf'), note);
  ok('压根没读出行的文件说的是未解析，不是待复核', !/待复核/.test(note), note);
  ok('无损文件从不进警告名单', !note.includes('招商银行交易流水.csv'), note);
}

/* ---------- 8. 混合通道：无损成员不替别的文件喊「未解析」 ---------- */
{
  const lossless = makeTransaction({
    source: '招商银行交易流水.csv', unitKey: 'csv-1', index: 3,
    date: new Date('2026-03-01T10:00:00'), amount: 52.30, direction: 'expense',
    counterparty: '灰底商户', txid: 'T1',
  });
  const rows = [lossless, Object.assign(ocrRow(1, 52.30), { txid: 'T1' })];
  const { store } = await fresh(rows, { files: 2, fileReports: [csvReport(), scanReport({ rows: 1 })] });
  let [csv, scan] = store.info().fileReports;
  ok('待复核的合并组只给机器没把握的那个文件记账', csv.pendingReview === 0 && scan.pendingReview === 1,
    { csv: csv.pendingReview, scan: scan.pendingReview });
  await store.setReview({ ids: store.getView().map(t => t.id), reviewState: 'confirmed' });
  [csv, scan] = store.info().fileReports;
  ok('确认后扫描件文件出警告名单、无损文件本就不在', scan.reviewed === true
    && !store.exportCsv().replace(/^\uFEFF/, '').startsWith('# 注意'),
    { reviewed: scan.reviewed, head: store.exportCsv().split('\n')[0] });
}

/* ---------- 9. 撤销警告要有正面证据：没人核对过的行不会因「看不见」而消失 ---------- */
{
  // 1.2.0 之前的账本形状：报告只写了 partial 与页数，没有任何 OCR 行，队列天生是空的
  const lossless = makeTransaction({
    source: '支付宝对账单.csv', unitKey: 'ali-1', index: 1,
    date: new Date('2026-03-01T10:00:00'), amount: 88.5, direction: 'expense', counterparty: '工资代发',
  });
  const legacy = await fresh([lossless], { fileReports: [
    { kind: 'pdf', file: '支付宝对账单.csv', status: 'partial', pages: 12, textPages: 9, notes: ['第 3 页是图片'] },
  ] });
  const lr = legacy.store.info().fileReports[0];
  ok('一行 OCR 都没读出来的 partial 报告不许被当成核对完',
    lr.pendingReview === 0 && lr.reviewed === false && lr.unparsed === true
    && /未完全解析/.test(legacy.store.exportCsv().split('\n')[0]), lr);

  // 把没核对的行隐藏起来 ≠ 看过它：行不在视图里，文件级警告也不能跟着消失
  const s2 = await fresh([ocrRow(1, 52.30)], { fileReports: [scanReport({ rows: 1 })] });
  await s2.store.removeEntry(s2.store.getView()[0].id);
  const hid = s2.store.info().fileReports[0];
  ok('隐藏未核对的 OCR 行不算核对完', hid.pendingReview === 1 && hid.reviewed === false
    && /待复核/.test(s2.store.exportCsv().split('\n')[0]), hid);
}

/* ---------- 10. 照片报告走同一份判据，但措辞按「张」不按「页」 ---------- */
{
  const rows = [photoRow(1, 268.00), photoRow(9, 58.00)];
  const { store } = await fresh(rows, { fileReports: [photoReport()] });
  const rep = () => store.info().fileReports[0];
  ok('照片的待复核按 #IMG 归到同一个文件上', rep().pendingReview === 2 && !rep().reviewed
    && rep().unparsed === false, rep());
  const head = store.exportCsv().split('\n')[0];
  ok('照片进 CSV 注意行时说照片，不说「1页中0页文本层」',
    head.includes('账单照片.jpg（照片') && !/页中\d+页文本层/.test(head) && /2 笔待复核/.test(head), head);
  const all = await store.setReview({ ids: store.getView().map(t => t.id), reviewState: 'confirmed' });
  ok('照片行全部核对后文件级警告撤掉', all.ok && rep().reviewed === true
    && rep().pendingReview === 0 && !store.exportCsv().replace(/^\uFEFF/, '').startsWith('# 注意'), rep());

  // 一张压根没认出字的照片：内核不会给它任何行，判据落在未解析，与「等你看」是两件事
  const s2 = await fresh([], { fileReports: [photoReport({ status: 'unrecognized', ocrPages: [], rows: 0, notes: ['照片上没认出任何文字'] })] });
  const nr = s2.store.info().fileReports[0];
  const nHead = s2.store.exportCsv().split('\n')[0];
  ok('没认出字的照片算未解析而不是待复核', nr.pendingReview === 0 && nr.reviewed === false
    && nr.unparsed === true && nHead.includes('未完全解析') && !/待复核/.test(nHead), { nr, nHead });

  // 换到没有视觉通道的一端打开同一本账：照片留在名单里，且不会被误报成「已核对」
  const s3 = await fresh([], { fileReports: [photoReport({ status: 'needs-ocr', ocrPages: [], rows: 0 })] });
  const gr = s3.store.info().fileReports[0];
  const gHead = s3.store.exportCsv().split('\n')[0];
  ok('未注入视觉通道的端仍挂着照片警告', gr.reviewed === false && gr.unparsed === true
    && gHead.includes('账单照片.jpg（照片）') && !/待复核/.test(gHead), { gr, gHead });

  // 把没核对的照片行隐藏起来 ≠ 看过它：#IMG 归因走的也是 rawId，不该因「看不见」而消失
  const s4 = await fresh([photoRow(1, 268.00)], { fileReports: [photoReport({ rows: 1 })] });
  await s4.store.removeEntry(s4.store.getView()[0].id);
  const hid = s4.store.info().fileReports[0];
  ok('隐藏未核对的照片行不算核对完', hid.pendingReview === 1 && hid.reviewed === false
    && /待复核/.test(s4.store.exportCsv().split('\n')[0]), hid);
}

console.log(fails.length ? `复核队列回归失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `复核队列回归通过：${pass} 项检查——两层真相、整组撤销、弱通道随确认解除、编辑即出队、手动条目不参与、文件级警告跟着队列走。`);
process.exit(fails.length ? 1 : 0);
