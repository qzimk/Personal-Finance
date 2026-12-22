// 复核队列的界面回归（自起自停，用一次性数据目录，绝不碰 data/state.json）：
// 扫描件那批「机器读出来的行」在真实页面里要能被看见、被确认、被撤销、被记住——
// 内核层的判据（tests/review.test.js）之外，这里钉的是「人确实点得动」。
// 用法：node tests/tools/review-ui.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';
import { makeTransaction } from '../../core/normalize.js';
// 盘上到底存了什么：走宿主同一份增量账本拼装规则（见 core/ledger.js），不在测试里另写一套解析
import { readLedgerSync } from '../../hosts/node.js';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8337;
const ORIGIN = `http://localhost:${PORT}`;

// 三行扫描件（一行余额链断 + 两行内容撞车）+ 一行无损账单，凑成一个真实的混合账本
const ocrRow = (index, amount, over = {}) => Object.assign(makeTransaction({
  source: '招商银行交易流水-扫描件.pdf', unitKey: 'scan-1', index,
  date: new Date('2026-03-01T10:00:00'), amount, direction: 'expense',
  counterparty: '灰底商户', description: '扫码付款', account: '招行储蓄卡',
  balance: 9000, ocrConf: 0.73, reviewState: 'pending', channel: 'pdf-ocr',
}), { balanceOk: true }, over);

const rows = [
  ocrRow(1, 52.30, { balanceOk: false }),
  ocrRow(2, 8926.30),
  ocrRow(3, 8926.30),
  makeTransaction({
    source: '支付宝交易明细.csv', unitKey: 'csv-1', index: 4,
    date: new Date('2026-03-02T09:00:00'), amount: 120, direction: 'income',
    counterparty: '工资代发', txid: 'PAY-1',
  }),
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-review-ui-'));
fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify({
  folders: [], scanned: rows, rawCount: rows.length, files: 2,
  // 视觉通道那份文件：机器认出了行，所以报告是 partial——它挂在警告名单里与否，由队列说了算
  fileReports: [
    { kind: 'pdf', file: '招商银行交易流水-扫描件.pdf', pages: 1, textPages: 0, imagePages: [1],
      garbledPages: [], ocrPages: [1], rows: 3, status: 'partial', notes: ['3 页经 OCR 视觉通道识别（金额请复核）'] },
    { kind: 'csv', file: '支付宝交易明细.csv', pages: 0, textPages: 0, imagePages: [],
      garbledPages: [], ocrPages: [], rows: 1, status: 'full', notes: [] },
  ],
  scannedAt: '2026-03-03T00:00:00.000Z',
}));
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };
const readState = () => readLedgerSync(tmp);
const csv = () => fetch(`${ORIGIN}/api/export.csv`).then(r => r.text());
// 文件级提醒的三个表面：顶栏角标、账户设置名单、导出首行——它们该读同一份队列
const warnSurface = () => ({
  hidden: document.querySelector('#parseWarn').classList.contains('hidden'),
  badge: document.querySelector('#parseWarn').textContent,
  head: (document.querySelector('#importStatus .import-status-head') || {}).textContent || '',
  items: [...document.querySelectorAll('#importStatus .import-item')]
    .map(el => `${el.querySelector('.fname').textContent}=${el.querySelector('em').textContent}`),
});
const ui = () => ({
  rows: document.querySelectorAll('#grid table.data tbody tr').length,
  badges: document.querySelectorAll('#grid .badge.review').length,
  bar: !document.querySelector('#reviewBar').classList.contains('hidden'),
  count: document.querySelector('#reviewPendingCount').textContent,
  opt: document.querySelector('#fReview option[value="pending"]').textContent,
});
// 换档走 change：内核（iOS WKWebView / Safari 一类）对 <select> 只发 change 不发 input，
// 用例要是只发 input，就等于替被测页面把这条路补上了——真实用户点了没反应也照样绿。
// 装进页面里当助手：b.eval 取的是函数源码，闭包里的 Node 变量到页面里就不存在了
const PICKER = () => {
  window.__pick = (id, value) => {
    const sel = document.querySelector('#' + id);
    sel.value = value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value;
  };
  return true;
};

let b;
let at = "启动";
const step = m => { at = m; };
try {
  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);

  step("1. 队列看得见");
  /* ---------- 1. 队列看得见 ---------- */
  const s1 = await b.eval(ui);
  check('四笔全部上表', s1.rows === 4, s1);
  check('待复核行带角标', s1.badges === 3, s1);
  check('侧栏亮出待复核条数', s1.bar && s1.count === '3', s1);
  check('筛选下拉的档位名跟着条数走', s1.opt.includes('（3）'), s1.opt);
  check('余额链断掉的角标用风险色', await b.eval(() => {
    const risk = document.querySelector('#grid .badge.review.risk');
    return !!risk && /余额链/.test(risk.title) && /置信/.test(risk.title);
  }));
  check('未确认时内容撞车的两行不静默合并', await b.eval(() =>
    [...document.querySelectorAll('#grid table.data tbody tr')]
      .filter(tr => /8,?926/.test(tr.children[4].textContent)).length === 2));

  // 文件级提醒与队列读同一份数：此刻队列非空，⚠、账户设置名单与导出首行在喊同一件事。
  // 而这一份文件是「行都读出来了只差人看」，所以三处都该说待复核——金额其实已经在看板里了
  const w1 = await b.eval(warnSurface);
  const csv1 = await csv();
  check('队列非空时顶栏挂着「1 个文件待复核」', !w1.hidden && w1.badge === '⚠ 1 个文件待复核', w1);
  check('账户设置只列没核对过的文件，无损那份不进名单',
    w1.items.join() === '招商银行交易流水-扫描件.pdf=待复核（3 笔）' && !/已全部人工核对/.test(w1.head), w1);
  check('导出首行标注还等人工复核，不谎称数据不完整',
    /待复核/.test(csv1) && !/未完全解析/.test(csv1), csv1.split('\n')[0]);

  step("2. 只看队列：断链的排最前，其余保持用户自己的排序");
  /* ---------- 2. 只看队列：断链的排最前，其余保持用户自己的排序 ---------- */
  await b.eval(PICKER);
  await b.eval(() => window.__pick('fReview', 'pending'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 3, 10000);
  const s2 = await b.eval(() => ({
    rows: document.querySelectorAll('#grid table.data tbody tr').length,
    first: document.querySelector('#grid table.data tbody tr').children[4].textContent,
    btn: document.querySelector('#btnOnlyPending').disabled,
    val: document.querySelector('#fReview').value,
  }));
  check('筛选后只剩队列里的 3 笔（下拉显示哪档，表里就是哪档）', s2.val === 'pending' && s2.rows === 3, s2);
  check('余额链断掉那笔排在最前', /52/.test(s2.first), s2);
  check('已在该档时「只看这些」置灰', s2.btn === true, s2);
  await b.eval(() => { document.querySelector('#btnOnlyPending').click(); return true; });

  step("3. 整队确认：一次点完，撞车的两行这才允许合并");
  /* ---------- 3. 整队确认：一次点完，撞车的两行这才允许合并 ---------- */
  await b.eval(() => { document.querySelector('#grid .sel-all').click(); return true; });
  await b.waitFor(() => /已选\s*3/.test(document.querySelector('#grid .table-bar').textContent), 10000);
  await b.eval(() => { document.querySelector('#grid [data-act="review"]').click(); return true; });
  await b.waitFor(() => document.querySelector('#reviewPendingCount').textContent === '0', 10000);
  // 队列筛选下确认完是空的，切回「全部」才看得见合并结果
  await b.eval(() => window.__pick('fReview', 'all'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 3, 10000);
  const s3 = await b.eval(ui);
  check('队列清空后侧栏收起', !s3.bar && s3.count === '0' && !s3.opt.includes('（'), s3);
  check('确认后没有角标', s3.badges === 0, s3);
  check('确认后撞车的两行并成一笔', s3.rows === 3, s3);
  const disk3 = readState();
  check('人的决定按 rawId 落盘', Object.keys(disk3.reviews).length === 3, disk3.reviews);
  check('机器原判留在原始行上', disk3.scanned.filter(t => t.channel === 'pdf-ocr').every(t => t.reviewState === 'pending')
    && disk3.reviews[rows[3].rawId] === undefined, { scanned: disk3.scanned.map(t => [t.channel, t.reviewState]) });
  check('撤销凭据进了操作记录', (disk3.ops || []).some(o => o.label === '确认复核 3 笔'));

  // 队列空了，文件级警告必须跟着退——否则两个表面为同一件事各喊各的
  const w3 = await b.eval(warnSurface);
  const csv3 = await csv();
  check('OCR 行全部核对后顶栏角标收起', w3.hidden === true, w3);
  check('账户设置改口：那份文件已全部人工核对',
    w3.items.join() === '招商银行交易流水-扫描件.pdf=OCR 视觉通道 · 已全部人工核对'
    && /1 个文件经 OCR 识别，金额已全部人工核对/.test(w3.head), w3);
  check('导出头不再挂不完整数据', !/注意：以下/.test(csv3), csv3.split('\n')[0]);

  step("4. 重开页面仍记得（走真实落盘与读盘）");
  /* ---------- 4. 重开页面仍记得（走真实落盘与读盘） ---------- */
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  const s4 = await b.eval(ui);
  check('重开后队列仍是空的', !s4.bar && s4.rows === 3 && s4.badges === 0, s4);
  check('重开后文件级警告仍是收起的', (await b.eval(warnSurface)).hidden === true);

  step("5. 行菜单退回一笔，队列重新有内容");
  /* ---------- 5. 行菜单退回一笔，队列重新有内容 ---------- */
  await b.eval(PICKER);
  await b.eval(() => window.__pick('fReview', 'all'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 3, 10000);
  const back = await b.eval(() => {
    const tr = [...document.querySelectorAll('#grid table.data tbody tr')]
      .find(r => /8,?926/.test(r.children[4].textContent));
    tr.querySelector('.row-menu-btn').click();
    const item = [...document.querySelectorAll('.row-menu button')].find(x => /退回待复核/.test(x.textContent));
    if (!item) return { error: '行菜单里没有退回项', menu: [...document.querySelectorAll('.row-menu button')].map(x => x.textContent) };
    item.click();
    return { ok: true };
  });
  check('已确认的记录行菜单给的是退回', back.ok === true, back);
  await b.waitFor(() => document.querySelector('#reviewPendingCount').textContent === '2', 10000);
  const s5 = await b.eval(() => ({
    bar: !document.querySelector('#reviewBar').classList.contains('hidden'),
    rows: document.querySelectorAll('#grid table.data tbody tr').length,
    badge: document.querySelectorAll('#grid .badge.review').length,
    opt: document.querySelector('#fReview option[value="pending"]').textContent,
  }));
  check('退回让整组重新入队', s5.bar && s5.badge === 2 && s5.opt.includes('（2）'), s5);
  check('退回让弱通道限制重新生效，合并组拆回两行', s5.rows === 4, s5);
  const w5 = await b.eval(warnSurface);
  const csv5 = await csv();
  check('退回一笔把文件级警告带回来', !w5.hidden && w5.badge === '⚠ 1 个文件待复核'
    && w5.items.join() === '招商银行交易流水-扫描件.pdf=待复核（2 笔）' && /待复核/.test(csv5),
    { w5, head: csv5.split('\n')[0] });

  step("6. 提示条上的撤销能整组回滚");
  /* ---------- 6. 提示条上的撤销能整组回滚 ---------- */
  const undo = await b.eval(() => {
    const toasts = [...document.querySelectorAll('.toast')];
    const last = toasts[toasts.length - 1];
    const btn = last && [...last.querySelectorAll('button')].find(x => x.textContent === '撤销');
    if (!btn) return { error: '没有可撤销提示', toasts: toasts.map(t => t.textContent) };
    const label = last.textContent;
    btn.click();
    return { ok: /退回待复核 1 笔/.test(label), label };
  });
  check('撤销提示写明了这次的影响面', undo.ok === true, undo);
  await b.waitFor(() => !document.querySelector('#confirmModal').classList.contains('hidden')
    && /撤销这一组/.test(document.querySelector('#confirmText').textContent), 10000);
  await b.eval(() => { document.querySelector('#btnConfirmOk').click(); return true; });
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 3, 10000);
  const s6 = await b.eval(ui);
  check('撤销把退回的那组一起带回已确认', s6.count === '0' && !s6.bar && s6.rows === 3, s6);
  check('撤销之后文件级警告同样收起', (await b.eval(warnSurface)).hidden === true);

  step("7. 明细窗口里的批量入口与只读口径");
  /* ---------- 7. 明细窗口里的批量入口与只读口径 ---------- */
  await b.eval(() => { document.querySelector('#grid [data-act="drill"]').click(); return true; });
  await b.waitFor(() => !document.querySelector('#drillModal').classList.contains('hidden'), 10000);
  const s7 = await b.eval(() => {
    const btn = document.querySelector('#btnDrillReview');
    return {
      exists: !!btn, batch: !!btn && btn.classList.contains('batch-only'),
      label: btn ? btn.textContent : '', disabled: btn ? btn.disabled : null,
      info: document.querySelector('#drillInfo').textContent,
    };
  });
  check('明细窗口里有同一颗复核按钮（右键进来默认全选，按钮随选区可用）',
    s7.exists && s7.batch && /标记已复核/.test(s7.label) && s7.disabled === false, s7);
  await b.eval(() => { document.querySelector('#btnDrillClose').click(); return true; });

  step("8. 去重轴：合并过的与解去重的各是各的");
  /* ---------- 8. 去重轴：合并过的与解去重的各是各的 ---------- */
  const dedupOpts = () => ({
    merged: document.querySelector('#fDedup option[value="merged"]').textContent,
    detached: document.querySelector('#fDedup option[value="detached"]').textContent,
  });
  const d0 = await b.eval(dedupOpts);
  check('去重档位名带条数：确认过才合并的那一笔写着（1），没拆过的那档不带数',
    d0.merged === '仅合并过的（1）' && d0.detached === '仅解去重的', d0);
  await b.eval(() => window.__pick('fDedup', 'merged'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 1, 10000);
  check('「仅合并过的」只留下那一笔，且它的来源列写着 2 来源', await b.eval(() => {
    const trs = [...document.querySelectorAll('#grid table.data tbody tr')];
    // 卡片版明细只有 6 列：来源徽标与「已解去重」都并进对方列下面那句小字里，
    // 所以按整行文字找，不再按下标点第 10 列（那个下标从卡片版改窄之后就不存在了）
    return trs.length === 1 && /8,?926/.test(trs[0].children[4].textContent) && /2 来源/.test(trs[0].textContent);
  }));
  await b.eval(() => window.__pick('fDedup', 'detached'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 0, 10000);
  check('没拆过就一笔也不许冒充「仅解去重的」', await b.eval(() =>
    document.querySelectorAll('#grid table.data tbody tr').length === 0));

  // 拆开这一笔，两档的内容应当当场互换
  await b.eval(() => window.__pick('fDedup', 'merged'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 1, 10000);
  const split = await b.eval(() => {
    document.querySelector('#grid table.data tbody tr .row-menu-btn').click();
    const item = [...document.querySelectorAll('.row-menu button')].find(x => /解去重/.test(x.textContent));
    if (!item) return { error: '行菜单里没有解去重', menu: [...document.querySelectorAll('.row-menu button')].map(x => x.textContent) };
    const label = item.textContent;
    item.click();
    return { ok: true, label };
  });
  check('合并过的那笔行菜单给的是「拆为 2 笔」', split.ok === true && /拆为 2 笔/.test(split.label), split);
  // 拆回是不可逆的操作，得先经确认弹窗
  await b.waitFor(() => !document.querySelector('#confirmModal').classList.contains('hidden')
    && /拆回/.test(document.querySelector('#confirmText').textContent), 10000);
  await b.eval(() => { document.querySelector('#btnConfirmOk').click(); return true; });
  // 还停在「仅合并过的」这一档：拆完之后这一档就该是空的（不是「筛选没生效」，而是真没有合并记录了）
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 0, 10000);
  check('拆完那一笔后「仅合并过的」自然空掉', await b.eval(() =>
    document.querySelectorAll('#grid table.data tbody tr').length === 0));
  await b.eval(() => window.__pick('fDedup', 'all'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 4, 10000);
  await b.eval(() => window.__pick('fDedup', 'detached'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 2, 10000);
  check('拆开的两笔各挂「已解去重」徽标', await b.eval(() =>
    [...document.querySelectorAll('#grid table.data tbody tr')]
      .every(tr => /已解去重/.test(tr.textContent))));
  const d1 = await b.eval(dedupOpts);
  check('拆开后两档的条数互换：合并过的空了、解去重的有 2', d1.merged === '仅合并过的' && d1.detached === '仅解去重的（2）', d1);

  // 「重新并入」只放这一条：拆开出来的两笔各在名单上，得都并回去它们才会重新合成一笔
  const REJOIN = () => {
    const tr = [...document.querySelectorAll('#grid table.data tbody tr')]
      .find(r => /已解去重/.test(r.textContent));
    if (!tr) return { error: '没有挂着「已解去重」的行可并' };
    tr.querySelector('.row-menu-btn').click();
    const item = [...document.querySelectorAll('.row-menu button')].find(x => /重新并入/.test(x.textContent));
    if (!item) return { error: '行菜单里没有重新并入', menu: [...document.querySelectorAll('.row-menu button')].map(x => x.textContent) };
    item.click();
    return { ok: true };
  };
  await b.eval(() => window.__pick('fDedup', 'all'));
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 4, 10000);
  const r1 = await b.eval(REJOIN);
  check('拆开的行行菜单给的是「重新并入」', r1.ok === true, r1);
  await b.waitFor(() => document.querySelector('#fDedup option[value="detached"]').textContent === '仅解去重的（1）', 10000);
  await b.eval(REJOIN);
  await b.waitFor(() => document.querySelector('#fDedup option[value="detached"]').textContent === '仅解去重的', 10000);
  // 两笔都并回去，档位计数跟着回到「合并过的（1）」——两轴读的是同一份判据，不是各算各的
  await b.waitFor(() => document.querySelector('#fDedup option[value="merged"]').textContent === '仅合并过的（1）', 10000);
  await b.eval(() => { window.__pick('fDedup', 'all'); return window.__pick('fReview', 'all'); });
  await b.waitFor(() => document.querySelectorAll('#grid table.data tbody tr').length === 3, 10000);
  const d2 = await b.eval(() => ({
    rows: document.querySelectorAll('#grid table.data tbody tr').length,
    merged: document.querySelector('#fDedup option[value="merged"]').textContent,
    detached: document.querySelector('#fDedup option[value="detached"]').textContent,
  }));
  check('两档都收回「全部」后账本回到 3 笔，合并那档重新数出 1', d2.rows === 3 && d2.merged === '仅合并过的（1）', d2);
} catch (e) {
  // 失败时把页面当下的样子一并带出来，不必再跑第二遍找停在哪
  let dump = null;
  if (b) {
    try {
      dump = await b.eval(() => ({
        rows: [...document.querySelectorAll('#grid table.data tbody tr')].map(tr => tr.children[4].textContent),
        badges: document.querySelectorAll('#grid .badge.review').length,
        count: document.querySelector('#reviewPendingCount').textContent,
        filter: document.querySelector('#fReview').value,
        dedup: document.querySelector('#fDedup').value,
        tiers: [...document.querySelectorAll('#fReview option, #fDedup option')].map(o => o.textContent),
        summary: document.querySelector('#scanSummary').textContent,
        toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent),
      }));
    } catch { /* 页面自身也读不出了 */ }
  }
  check(`页面回归跑通（停在「${at}」）`, false, { err: String(e.message || e), dump });
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fail.length ? `复核队列界面回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}`
  : '复核队列界面回归通过：角标与侧栏条数同步、断链优先、整队确认后弱通道才合并、落盘与重开一致、行菜单退回、提示条撤销整组回滚、文件级警告跟着队列走、去重轴（仅合并过的 / 仅解去重的）与档位条数互换。');
process.exit(fail.length ? 1 : 0);
