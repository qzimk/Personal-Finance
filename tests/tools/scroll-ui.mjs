// 明细表（卡片）与明细窗口（下钻）的位置回归（自起自停，用一次性数据目录，绝不碰 data/state.json）：
// 钉住三件事——① 操作后的整盘重渲染不许把用户正在看的那几行、正在看的那一页甩回顶部/第一页；
// ② 翻页与跳页是明确换了内容，就该回到顶部；③ 两处分页条由同一个函数生成，形象与行为都得对得上。
// 前置：无需 npm start（本脚本自己起壳）。用法：node tests/tools/scroll-ui.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8333;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-scroll-ui-'));
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };
const wait = ms => new Promise(r => setTimeout(r, ms));

// 页面侧只负责真实点击与读数，断言留在 node 端。
// 读数函数只写一份，卡片与窗口各带一组选择器调它：两处口径不同就说明「形象一致」没成立。
const readOut = (pagerSel, scrollSel, trSel) => `() => {
  const pager = document.querySelector(${JSON.stringify(pagerSel)});
  const w = document.querySelector(${JSON.stringify(scrollSel)});
  const num = pager.querySelector('.pg-jump');
  const btns = [...pager.querySelectorAll('button[data-pg]')];
  const tops = [...pager.querySelectorAll('.pg-total, .pg-now, button[data-pg]')]
    .map(n => n.getBoundingClientRect().top);
  const box = num.getBoundingClientRect();
  return {
    top: w ? Math.round(w.scrollTop) : -1,
    maxTop: w ? Math.round(w.scrollHeight - w.clientHeight) : -1,
    rows: document.querySelectorAll(${JSON.stringify(trSel)}).length,
    total: +(/共 (\\d+) 笔/.exec(pager.textContent) || [])[1] || -1,
    pages: +(/\\/ (\\d+)/.exec(pager.textContent) || [])[1] || -1,
    page: +num.value || 1,
    order: btns.map(n => n.dataset.pg).join(','),
    labels: btns.map(n => n.textContent.trim()).join(','),
    nextDisabled: !!pager.querySelector('button[data-pg="next"]').disabled,
    jumpW: Math.round(box.width),
    jumpH: Math.round(box.height),
    spread: Math.round(Math.max(...tops) - Math.min(...tops)),
    board: document.querySelector('main').scrollTop,
  };
}`;
const cardSrc = readOut('.table-panel .pager', '.table-panel .table-wrap', '.table-panel tbody tr');
const drillSrc = readOut('#drillModal .pager', '#drillList', '#drillList tbody tr');

let b;
try {
  // 先等壳起来，再动 API
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${ORIGIN}/api/state`);
      if (r.ok) break;
    } catch { /* 还没监听 */ }
    await wait(250);
  }
  // 先用 API 把样本账本建好，再让页面带数据加载
  const add = async p => (await fetch(`${ORIGIN}/api/folders`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }),
  })).status;
  check('样本目录 A 已加入', (await add(path.join(ROOT, 'samples', '账单A'))) === 200);
  check('样本目录 B 已加入', (await add(path.join(ROOT, 'samples', '账单B'))) === 200);
  check('扫描完成', (await fetch(`${ORIGIN}/api/scan`, { method: 'POST' })).status === 200);
  // 样本只有十几笔，凑不满「一整页还能滚」的场景：补一批手动记账，保证第二页也有满屏行数。
  // 日期故意放到很久以前——它们排在时间倒序的末尾，第一页仍是样本里那些可解去重的合并记录。
  const seed = async n => (await fetch(`${ORIGIN}/api/transactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      date: `2015-01-${String(n).padStart(2, '0')}`, amount: 10 + n, direction: 'expense',
      category: '分页样本', counterparty: `样本商户${n}`, description: `第 ${n} 笔`,
    }),
  })).status;
  const seeded = [];
  for (let i = 1; i <= 26; i++) seeded.push(await seed(i));
  check('手动样本已写入', seeded.every(s => s === 200), seeded.slice(0, 3));

  b = await launch('about:blank');
  const card = () => b.eval(cardSrc);
  const drill = () => b.eval(drillSrc);
  const jump = (scope, n) => `{ const i = document.querySelector(${JSON.stringify(scope)} + ' .pg-jump');
    i.value = '${n}'; i.dispatchEvent(new Event('change')); }`;
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".table-panel tbody tr").length > 0', 30000);
  await b.eval(() => { window.confirm = () => true; return true; });

  // 明细表滚到中间
  await b.eval(() => { document.querySelector('.table-panel .table-wrap').scrollTop = 140; return true; });
  await wait(150);
  const p0 = await card();
  check('表体确实进入了可滚动状态', p0.maxTop > 60, p0);
  check('样本 + 手动条目够出两页', p0.total >= 40, p0);

  // 1) 勾选一行：同一批行的重画，位置必须原地不动
  await b.eval(() => { document.querySelector('.table-panel tbody tr input[type=checkbox]').click(); return true; });
  await wait(250);
  const p1 = await card();
  check('勾选复选框后表体不跳回顶部', Math.abs(p1.top - p0.top) <= 2, { before: p0.top, after: p1.top });

  // 2) 解去重：整盘重建 + 总笔数变多，位置同样必须原地不动，看板滚动位置也不能丢
  await b.eval(() => { document.querySelector('main').scrollTop = 60; return true; });
  await wait(150);
  const boardBefore = (await card()).board;
  check('看板本身可滚动（否则这条断言没有意义）', boardBefore > 0, boardBefore);
  const splitOnce = () => {
    // 已解去重的行也带 has-dup，但它给的是「重新并入」，要挑真正由多来源合并成的那一行
    const tr = [...document.querySelectorAll('.table-panel tbody tr')]
      .find(r => r.classList.contains('has-dup') && !r.querySelector('.badge.detached'));
    if (!tr) return 'no-dup-row';
    tr.querySelector('.row-menu-btn').click();
    const item = [...document.querySelectorAll('.row-menu button')].find(x => /解去重/.test(x.textContent));
    if (!item) return 'no-split-item';
    item.click();
    // 拆之前要过应用内确认框：点确定才真的拆
    const ok = document.getElementById('btnConfirmOk');
    if (ok) ok.click();
    return item.textContent.trim();
  };
  let prev = p1, lastLabel = '';
  for (let i = 0; i < 6; i++) {
    lastLabel = await b.eval(splitOnce);
    check(`第 ${i + 1} 次命中已合并记录的操作菜单`, /解去重/.test(String(lastLabel)), lastLabel);
    await b.waitFor(() => document.querySelectorAll('.table-panel .badge.detached').length > 0 ? true : false, 20000)
      .catch(() => check(`第 ${i + 1} 次解去重后出现「已解去重」标记`, false, '等 20s 未见标记'));
    await wait(400);
    const now = await card();
    check(`第 ${i + 1} 次解去重后总笔数变多`, now.total > prev.total, { before: prev.total, after: now.total });
    check(`第 ${i + 1} 次解去重后表体不跳回顶部`, Math.abs(now.top - p0.top) <= 2, { expect: p0.top, after: now.top });
    check(`第 ${i + 1} 次解去重后看板滚动位置不丢`, Math.abs(now.board - boardBefore) <= 2, { before: boardBefore, after: now.board });
    prev = now;
    if (prev.pages > 1) break;
  }

  // 3) 卡片分页条的形象：四个按钮 + 总笔数 + 跳页框排成一行，跳页框是行内小控件而非整行
  check('卡片分页条按钮顺序为首页/上一页/下一页/末页', prev.order === 'first,prev,next,last', prev.order);
  check('卡片分页条按钮文案', prev.labels === '首页,上一页,下一页,末页', prev.labels);
  check('卡片分页条排成一行', prev.spread < 6, prev);
  check('卡片跳页框是行内小框', prev.jumpW > 24 && prev.jumpW < 100 && prev.jumpH < 40, prev);

  // 4) 翻页是「看到的不再是同一批行」：明确回顶部
  check('解去重后出现第二页（翻页断言的前提）', prev.pages > 1 && !prev.nextDisabled, prev);
  await b.eval(() => { document.querySelector('.table-panel .pager button[data-pg="next"]').click(); return true; });
  await wait(250);
  const p3 = await card();
  check('翻页后到了第 2 页且表体回到顶部', p3.page === 2 && p3.top === 0, p3);
  check('第 2 页表体可滚动（否则下面的位置断言没有意义）', p3.maxTop > 60, p3);

  // 5) 在第 2 页上勾一格：页码与滚动位置都不许被动
  await b.eval(() => {
    document.querySelector('.table-panel .table-wrap').scrollTop = 90;
    document.querySelector('.table-panel tbody tr input[type=checkbox]').click();
    return true;
  });
  await wait(300);
  const p4 = await card();
  check('第 2 页上勾选后仍在第 2 页', p4.page === 2, p4);
  check('第 2 页上勾选后表体不跳回顶部', Math.abs(p4.top - 90) <= 2, p4);

  // 6) 批量隐藏：落盘 + 整盘重渲染，页码是用户自己站的位置，得原地留住
  await b.eval(() => {
    document.querySelector('.table-panel [data-act="hide"]').click();
    const ok = document.getElementById('btnConfirmOk');
    if (ok) ok.click();
    return true;
  });
  await b.waitFor(`+(/共 (\\d+) 笔/.exec(document.querySelector('.table-panel .pager').textContent) || [])[1] === ${p4.total - 1}`, 20000)
    .catch(() => check('隐藏一笔后总笔数变少', false, { before: p4.total }));
  await wait(200);
  const p5 = await card();
  check('隐藏一笔后总笔数变少', p5.total === p4.total - 1, { before: p4.total, after: p5.total });
  check('隐藏一笔后仍在第 2 页', p5.page === 2, p5);
  check('隐藏一笔后表体不跳回顶部', Math.abs(p5.top - p4.top) <= 2, { before: p4.top, after: p5.top });
  check('隐藏一笔后看板滚动位置不丢', Math.abs(p5.board - boardBefore) <= 2, { before: boardBefore, after: p5.board });

  // 7) 跳页：输入页码即到位，同样算「换了内容」所以回顶部
  await b.eval(jump('.table-panel', 1));
  await wait(250);
  const p6 = await card();
  check('跳页回到第 1 页', p6.page === 1, p6);
  check('跳页后表体回到顶部', p6.top === 0, p6);
  await b.eval(jump('.table-panel', 999));
  await wait(250);
  const p7 = await card();
  check('越界跳页夹到末页并把框里数字改准', p7.page === p7.pages && p7.page > 1, p7);
  // 已经站在末页时再跳一个越界页：页没换，但框里不能留一个不存在的页码
  await b.eval(jump('.table-panel', 999));
  await wait(250);
  check('末页上越界跳页仍停在末页', (await card()).page === p7.pages, p7);

  // 8) 明细窗口：分页条与卡片同一份形象、同一份账、同一副行样子
  await b.eval(jump('.table-panel', 1));
  await wait(200);
  await b.eval(() => { document.querySelector('.table-panel [data-act="drill"]').click(); return true; });
  await b.waitFor('!document.getElementById("drillModal").classList.contains("hidden")', 20000);
  await wait(200);
  const d1 = await drill();
  const c1 = await card();
  check('窗口分页条与卡片同一套按钮', d1.order === c1.order && d1.labels === c1.labels, { win: d1.order, card: c1.order });
  check('窗口与卡片读到同一个总笔数与页数', d1.total === c1.total && d1.pages === c1.pages, { win: d1, card: c1 });
  check('窗口分页条排成一行', d1.spread < 6, d1);
  check('窗口跳页框没被 .modal-box input 顶成整行', d1.jumpW > 24 && d1.jumpW < 100, d1);
  check('新下钻从第 1 页开始', d1.page === 1, d1);
  // 同一页在两处应是同一批行：卡片版把摘要/账户并成了一句小字（6 列），窗口版仍是完整 10 列。
  // 所以「逐列同形」要比的是内容而不是列数：前四列（日期/方向/金额/分类/对方）逐字相同，
  // 卡片那句小字里的摘要与账户必须真的来自窗口版的对应列，来源徽章与提示两边一致
  const shape = await b.eval(`() => {
    const rows = sel => [...document.querySelectorAll(sel)].slice(0, 3).map(tr => {
      const tds = [...tr.children];
      const text = td => (td.textContent || '').trim();
      const badge = tr.querySelector('.badge[title]');
      return {
        head: tds.slice(2, 6).map(text).join('|'),
        meta: (tr.querySelector('.row-meta') || {}).textContent || '',
        all: tds.map(text).join('|'),
        badge: badge ? badge.getAttribute('title') : '',
        badgeText: badge ? badge.textContent.trim() : '',
      };
    });
    return { card: rows('.table-panel tbody tr'), drill: rows('#drillList tbody tr') };
  }`);
  const sameHead = shape.card.length > 0 && shape.card.every((r, i) => shape.drill[i] && r.head === shape.drill[i].head);
  const metaCarried = shape.card.every((r, i) => {
    const d = shape.drill[i] ? shape.drill[i].all : '';
    const m = /摘要 ([^·]*)/.exec(r.meta);
    const a = /账户 ([^·]*)/.exec(r.meta);
    return (!m || d.includes(m[1].trim())) && (!a || d.includes(a[1].trim()));
  });
  const sameBadge = shape.card.every((r, i) => shape.drill[i]
    && r.badge === shape.drill[i].badge && r.badgeText === shape.drill[i].badgeText);
  check('卡片与窗口是同一批行、前四列逐字相同', sameHead, shape);
  check('卡片那句摘要/账户小字来自窗口版的对应列', metaCarried, shape);
  check('卡片与窗口的来源徽章与提示一致（徽章与来源提示都在）', sameBadge, shape);

  // 9) 窗口里翻页 → 回顶部；勾一格 → 页码与位置都留住
  await b.eval(() => { document.querySelector('#drillPager button[data-pg="next"]').click(); return true; });
  await wait(250);
  const d2 = await drill();
  check('窗口翻页后到了第 2 页且列表回到顶部', d2.page === 2 && d2.top === 0, d2);
  check('窗口列表可滚动（否则下面的位置断言没有意义）', d2.maxTop > 40, d2);
  await b.eval(() => {
    const list = document.getElementById('drillList');
    list.scrollTop = 80;
    list.querySelector('tbody input[type=checkbox]').click();
    return true;
  });
  await wait(300);
  const d3 = await drill();
  check('窗口里勾一格仍在第 2 页', d3.page === 2, d3);
  check('窗口里勾一格不跳回顶部', Math.abs(d3.top - 80) <= 2, d3);

  // 10) 窗口跳页，与关窗重开：重开是换了一批数据，页码与位置都从头
  await b.eval(jump('#drillPager', 1));
  await wait(250);
  const d4 = await drill();
  check('窗口跳回第 1 页并回到顶部', d4.page === 1 && d4.top === 0, d4);
  await b.eval(() => {
    document.querySelector('#drillPager button[data-pg="last"]').click();
    document.getElementById('btnDrillClose').click();
    document.querySelector('.table-panel [data-act="drill"]').click();
    return true;
  });
  await wait(300);
  const d5 = await drill();
  check('重新下钻回到第 1 页', d5.page === 1, d5);
  check('重新下钻从列表顶部看起', d5.top === 0, d5);

  // 账本现在是「提交文件 state.json + ledger/ 里的大对象」（见 core/ledger.js）
  const files = fs.readdirSync(tmp).filter(f => f !== 'ledger');
  check('临时数据目录里只有账本', files.length === 1 && files[0] === 'state.json', fs.readdirSync(tmp));
} catch (e) {
  check('页面加载与操作', false, String(e.message || e));
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fail.length ? `明细位置回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}`
  : '明细位置回归通过：卡片与窗口共用同一分页条、勾选与整盘重渲染都保住页码和位置、翻页与跳页两处一致。');
process.exit(fail.length ? 1 : 0);
