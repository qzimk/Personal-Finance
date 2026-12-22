// 窗口梯度回归（自起自停，用一次性数据目录，绝不碰 data/state.json）：
// 钉住五档梯度（PC横 / 平板横 / 近似正方形 / 平板竖 / 手机竖）× 三档显示大小（小/中/大）两条轴，
// 梯度由窗口比例唯一决定、显示大小只改字与控件多大不改卡片怎么排，
// 卡片内部布局与实测最小宽度同档（不再出现「按竖排量宽、实按横排画」这种错位），
// 窄档强制占整行且另两档写不进去、转回宽档各自复原，
// 以及每一格里所有视图都不压字不裁切、画布高度不受同行卡片影响、
// 行高规则对每张卡都成立（同一行等高、明细表不被自己的 mh 钉死、内容不顶出卡片）、
// 卡片永远宽不过看板（占整行的卡片左右留空相等）、明细表「收缩」不顶探测上限也不超出窗口，
// 默认显示大小按「窗口梯度 + 设备像素比」挑（高分小屏不再一屏芝麻字）。
// 前置：无需 npm start（本脚本自己起壳）。用法：node tests/tools/tier-ui.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';
import { TIERS, BOUNDARIES, SCALES, probe, tableProbe, probeLayout, cacheKeys, setViewport, setScale } from './layout-probe.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8334;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-tier-'));
// 种子是仓库账本的只读副本（样本扫描结果都在里面），副本随便写
const seed = path.join(ROOT, 'data', 'state.json');
if (fs.existsSync(seed)) {
  // 种子只提供样本扫描结果：布局不进种子（见 verify.mjs 同样的理由）
  const s = JSON.parse(fs.readFileSync(seed, 'utf8'));
  delete s.ui;
  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify(s));
}
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };
const wait = ms => new Promise(r => setTimeout(r, ms));

// 看板布局的权威副本已独立到 ui.json（改视图只写它、不再重写整个账本）；账本 state.json 里的
// state.ui 只是数据落盘时顺带带上的备份副本。这里读临时目录里的 ui.json、并回落账本副本，
// 验的是「真的落盘了」，而不是页面上那份内存状态
const readLedger = () => {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8')); } catch { /* 读不到就当空 */ }
  let u = null;
  try { u = JSON.parse(fs.readFileSync(path.join(tmp, 'ui.json'), 'utf8')); } catch { /* 没有 ui.json 就用账本里的备份 */ }
  if (u && typeof u === 'object') s = Object.assign({}, s, { ui: Object.assign({}, (s && s.ui) || {}, u) });
  return s;
};
const ledgerModes = () => {
  const s = readLedger();
  const l = (s && s.ui && Array.isArray(s.ui.layout)) ? s.ui.layout : [];
  return l.map(p => `${p.id}=${p.wmode}`).join(',');
};
// ledgerModes() 给的是「id=wmode,…」整串——比较时要用整串（别家卡片被顺带改写才看得见），
// 只取某一张的档位时再拆回表
const storedMap = s => Object.fromEntries(String(s).split(',').filter(Boolean).map(kv => kv.split('=')));
// 布局写盘是合并写的（有几百毫秒的合并窗），断言前先等它落到磁盘上
async function waitLedger(pred, ms = 6000) {
  const t0 = Date.now();
  for (;;) {
    const s = readLedger();
    if (s && pred(s)) return s;
    if (Date.now() - t0 > ms) return s;
    await wait(100);
  }
}

let b;
try {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${ORIGIN}/api/state`)).ok) break; } catch { /* 还没监听 */ }
    await wait(250);
  }
  // 仓库里没有账本就现扫一遍样本目录，保证用例总拿得到数据
  if (!fs.existsSync(path.join(tmp, 'state.json'))) {
    for (const d of ['账单A', '账单B']) {
      await fetch(`${ORIGIN}/api/folders`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: path.join(ROOT, 'samples', d) }),
      });
    }
    await fetch(`${ORIGIN}/api/scan`, { method: 'POST' });
  }
  // 样本里的对手方都很短，测不出「表体省略号 + 横向滚动」这条紧凑画法（用例会空跑）：
  // 补一条长对手方/长摘要的手动条目，只写进这个一次性目录
  await fetch(`${ORIGIN}/api/transactions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      date: '2026-01-31', amount: '1234.56', direction: 'expense', category: '餐饮美食',
      counterparty: '金宗咖喱（肇庆雅豪庭园店）外送订单编号 KFC_PREAF100128374920',
      description: '会员日双人套餐加芝士鸡块与柠檬茶两杯（备注：不要辣，餐具一份）',
      account: '支付宝',
    }),
  });

  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll("#grid .panel").length >= 4', 30000);
  await wait(1200);

  // 默认档的 DPI 判据：dpr 各端含义不同（安卓=屏幕密度，桌面=系统缩放），测试里只认
  // 能确定的那一层意思——CSS 视口很大而 dpr 仍是 1（高分屏没做过任何放大）才升「中」，
  // dpr 已 >1（系统放大过了）就不再叠一层。视口与 dpr 都由 CDP 覆盖给足。
  const DPR_CASES = [
    { w: 1600, h: 1000, d: 1,    want: 'sm', why: '普通桌面' },
    { w: 1366, h: 768,  d: 1,    want: 'sm', why: '低分屏' },
    { w: 2560, h: 1400, d: 1,    want: 'md', why: '高分小屏未放大' },
    { w: 3840, h: 2000, d: 1,    want: 'md', why: '4K 未放大' },
    { w: 3840, h: 2000, d: 2,    want: 'sm', why: '4K 但系统已放大' },
    { w: 412,  h: 915,  d: 2.6,  want: 'md', why: '手机竖' },
  ];

  // ---------- 1) 五档梯度 × 三档显示大小：每一格都跑得通、都不破版 ----------
  for (const t of TIERS) {
    await setViewport(b, t.w, t.h);
    // 同一梯度里换显示大小，只该改「字与控件多大」，不该改卡片内部怎么排
    const mult = {}, mhStats = {}, mhTable = {}, font = {}, mhCard = {};
    let keys = [];
    for (const s of SCALES) {
      await setScale(b, s.id);
      const p = await b.eval(probe);
      const tag = `${t.label}·${s.label}`;
      check(`梯度：${tag} 对应 ${t.id}`, p.tier === t.id, { tier: p.tier, iw: p.iw, ih: p.ih });
      check(`梯度名写进卡片头提示：${tag}`, p.tierLabel === t.label, p.tierLabel);
      check(`卡片头提示里带着当前梯度：${tag}`, p.cards.every(c => c.sel && c.sel.title.includes(`｜窗口梯度：${t.label}`)),
        p.cards.map(c => c.sel && c.sel.title));

      // ---------- 显示大小这一轴自己也要成立：档位落到 html、下拉看得见、提示带着 dpr ----------
      check(`显示大小生效：${tag}`, p.scale === s.id && p.scaleSel && p.scaleSel.value === s.id,
        { scale: p.scale, sel: p.scaleSel && p.scaleSel.value });
      check(`显示大小提示带着设备像素比：${tag}`, !!p.scaleSel && p.scaleSel.title.includes('设备像素比：'),
        p.scaleSel && p.scaleSel.title);
      mult[s.id] = p.uiScale; mhStats[s.id] = p.mhStats; mhTable[s.id] = p.mhTable;
      font[s.id] = p.stats.length ? parseFloat(p.stats[0].font) : 0;
      mhCard[s.id] = Object.fromEntries(p.cards.map(c => [c.id, c.mh]));

      // ---------- 2) 总览卡片内部只由梯度定：列数与卡片宽窄、字号档位都无关 ----------
      check(`总览列数由梯度定：${tag}`, p.statCols === t.cols, { want: t.cols, got: p.statCols });
      check(`总览内容不溢出卡片：${tag}`, !p.statOverflow, { overflow: p.statOverflow });

      // 实测量到的布局 = 实际渲染出来的布局
      const pl = await b.eval(probeLayout);
      check(`实测量到的布局=实渲染的布局：${tag}`, pl.cols === p.statCols, { probe: pl.cols, real: p.statCols, w: pl.w });
      check(`实测宽度处总览不溢出：${tag}`, !pl.over, { w: pl.w });

      // ---------- 3) 每一格里所有视图都不压字不裁切 ----------
      const bad = p.cards.filter(c => c.bad);
      check(`每张卡片都不压字不裁切：${tag}`, bad.length === 0, bad.map(c => c.title + '=' + c.bad));
      const domBad = p.cards.filter(c => c.domOver);
      check(`内容不超出卡片：${tag}`, domBad.length === 0, domBad.map(c => c.title));
      check(`没有横向溢出：${tag}`, p.docOverflowX <= 0, { docOverflowX: p.docOverflowX, iw: p.iw });
      // 大档最容易出事的两处：窄屏一行的总览金额、明细表的工具条与分页条
      check(`总览金额排在一行：${tag}`, p.stats.length > 0 && p.stats.every(x => x.lines === 1 && !x.overflow), p.stats);

      // ---------- 4) 画布高度只由视图类型决定，不被同行卡片撑高 ----------
      const chartCards = p.cards.filter(c => c.canvasH > 0);
      check(`画布高度=卡片高度减卡片头：${tag}`, chartCards.every(c => Math.abs(c.bodyH - c.canvasH) <= 1),
        chartCards.map(c => c.title + ' body=' + c.bodyH + ' canvas=' + c.canvasH));

      // ---------- 5) 行高规则：同一行里所有卡片等高，行高由本行最高那张卡定 ----------
      check(`同一行里所有卡片等高：${tag}`, p.rows.every(r => r.same),
        p.rows.filter(r => !r.same).map(r => r.titles.join('|') + '=' + r.hs.join('/')));
      // 换行规则：这一行右边还剩的宽度放不下下一张卡的最小宽，它就该换到下一行；
      // 于是每行放几张卡，是窗口宽度动态定的
      const wrapBad = [];
      for (let i = 0; i < p.rows.length - 1; i++) {
        const r = p.rows[i];
        const rowCards = p.cards.filter(c => Math.abs(c.top - r.top) < 2).sort((a, b) => a.left - b.left);
        const nextRow = p.rows[i + 1];
        const nextFirst = p.cards.filter(c => Math.abs(c.top - nextRow.top) < 2).sort((a, b) => a.left - b.left)[0];
        if (!rowCards.length || !nextFirst) continue;
        const rest = p.gridR - rowCards[rowCards.length - 1].right;   // 这一行右边还剩多少
        if (rest >= nextFirst.mw - 1) {
          wrapBad.push({ row: i, rest, nextMw: nextFirst.mw, titles: r.titles, next: nextFirst.title });
        }
      }
      check(`放不下的卡片换到下一行（剩余宽度 < 下一张卡的最小宽）：${tag}`, wrapBad.length === 0, wrapBad);
      // 明细表跟别的卡片一个算式：外框 = mh + 内边距 + 边框（原来被 height:var(--mh) 钉死，少一截）
      const tbl = p.cards.find(c => c.title.includes('交易明细'));
      check(`明细表的外框按行规则算（mh + 内边距 + 边框）：${tag}`,
        !!tbl && Math.abs(tbl.h - (tbl.mh + tbl.padV)) <= 1,
        tbl ? { h: tbl.h, mh: tbl.mh, padV: tbl.padV, want: tbl.mh + tbl.padV } : null);
      // 内容不许顶出卡片（明细表的分页条掉到卡片底下就是这么来的）
      const over = p.cards.filter(c => c.bodyOver > 0);
      check(`内容不顶出卡片：${tag}`, over.length === 0,
        over.map(c => c.title + ' 超出 ' + c.bodyOver + 'px'));

      // ---------- 5b) 卡片宽不过看板：--mw 是在「看板刚清空、纵向滚动条还没出现」的那一刻量的，
      // 比真实可用宽度多一个滚动条；CSS 没有 min(--mw,100%) 兜底时占整行的卡片会把右边距顶掉，
      // 用户看到的就是「总览左边留 22、右边只剩 14」
      const outCards = p.cards.filter(c => c.right > p.gridR + 1);
      check(`没有卡片顶穿看板右边界：${tag}`, outCards.length === 0,
        outCards.map(c => c.title + ' 出界 ' + (c.right - p.gridR) + 'px'));
      const asym = p.cards.filter(c => c.full)
        .map(c => ({ title: c.title, l: c.left - p.gridL, r: p.gridR - c.right }))
        .filter(x => Math.abs(x.l - x.r) > 1);
      check(`占整行的卡片左右留空相等：${tag}`, asym.length === 0, asym);

      // ---------- 5c) 明细表的「收缩」：表体省略号 + 横向滚动是设计内的紧凑画法，
      // 判据若把它当「裁切」，这张卡会被一路顶到探测上限——收缩反而最宽、宽到超出窗口
      const tb = await b.eval(tableProbe);
      check(`明细表实测宽度不顶到探测上限：${tag}`, tb.w < tb.max, { w: tb.w, max: tb.max });
      check(`明细表收缩后主列（金额）不滚就看得见：${tag}`, tb.amountVisible, tb);
      check(`明细表表体确实在省略号（用例不是空跑）：${tag}`, tb.clippedCells > 0, tb);

      // ---------- 6) 实测宽度的缓存按「梯度 + 档位」分键：只第一段的话，档位漏进键里也看不出来
      keys = await b.eval(cacheKeys);
      check(`实测缓存只留当前梯度：${tag}`, keys.length === 0 || keys.every(k => k.startsWith(t.id + '|')), keys.slice(0, 5));
    }

    // 三格跑完才判得动的：这一轴的乘数、字号、卡片高是不是真的同向长，且缓存把两档都分开了
    check(`小档的乘数就是 1：${t.label}`, mult.sm === 1, mult);
    check(`乘数严格递增：${t.label}`, mult.md > mult.sm && mult.lg > mult.md, mult);
    check(`总览字号跟着档位长：${t.label}`, font.md > font.sm && font.lg > font.md, font);
    // --mh 在 JS 里乘（CSS 里乘的话探针 parseFloat 会拿到 NaN），所以直接对 panelMh 的结果算
    check(`卡片内容高按同一个乘数长：${t.label}`,
      ['md', 'lg'].every(k => Math.abs(mhStats[k] - Math.round(mhStats.sm * mult[k])) <= 1
        && Math.abs(mhTable[k] - Math.round(mhTable.sm * mult[k])) <= 1),
      { mult, stats: mhStats, table: mhTable });
    // 画布/日历这类由内容定高的卡片不套上面的算式，只要求它别越换越小
    check(`渲染出来的卡片高度不随档位缩水：${t.label}`,
      Object.keys(mhCard.sm).every(id => mhCard.lg[id] >= mhCard.sm[id]),
      Object.keys(mhCard.sm).map(id => `${id}: ${mhCard.sm[id]}→${mhCard.lg[id]}`));
    check(`实测缓存把三档分开存：${t.label}`,
      SCALES.every(s => keys.includes(`${t.id}|${s.id}`)), keys);
  }

  // ---------- 1b) 默认档看「窗口梯度 + 设备像素比」：高分小屏不该停在「小」 ----------
  for (const c of DPR_CASES) {
    await setViewport(b, c.w, c.h, c.d);
    const got = await b.eval(() => ({
      want: (window.__pfProbe || { defaultScale }).defaultScale(),
      dpr: window.devicePixelRatio, iw: innerWidth,
      sel: (window.__pfProbe || { SCALE_MODES }).SCALE_MODES.length,
    }));
    check(`默认档：${c.why}（${c.w}×${c.h}@${c.d}）给 ${c.want}`, got.want === c.want, got);
    // 覆盖没生效的话这一条判据就是在验一个浏览器根本没给的 dpr，结论不作数
    check(`设备像素比覆盖生效：${c.w}×${c.h}@${c.d}`, Math.abs(got.dpr - c.d) < 0.01, got);
  }

  // ---------- 1c) 档位边界：每一条都对着一个真机视口（见 layout-probe.mjs 的 BOUNDARIES） ----------
  // 五档必须闭合、无缝隙、无重叠：这张表里既有正好落在 1.5 / 1.25 / 0.83 / 0.667 上的点，
  // 也有 iPad 各型号横竖、笔电、手机横竖这些真实视口，判据一偏就直接红
  for (const c of BOUNDARIES) {
    await setViewport(b, c.w, c.h);
    const got = await b.eval(() => ({
      tier: document.documentElement.dataset.tier,
      iw: innerWidth, ih: innerHeight,
    }));
    check(`档位边界：${c.w}×${c.h} → ${c.want}（${c.why}）`, got.tier === c.want, got);
    // 覆盖没生效的话这一条就是在验一个浏览器根本没给的视口，结论不作数
    check(`边界视口覆盖生效：${c.w}×${c.h}`,
      Math.abs(got.iw - c.w) <= 1 && Math.abs(got.ih - c.h) <= 1, got);
  }

  // ---------- 7) 窄档：强制占整行、另两档变灰且写不进去、偏好不被改写 ----------
  await setViewport(b, 1600, 1000);
  await b.eval(() => {
    const card = [...document.querySelectorAll('#grid .panel')].find(c => !c.classList.contains('full'));
    const sel = card.querySelector('.width-select');
    sel.value = 'compact';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  });
  await wait(600);
  const land0 = await b.eval(probe);
  check('起始视口是宽档', land0.tier === 'pc', land0.tier);
  check('宽档里普通卡片三档都可选', land0.cards.filter(c => !c.skel).every(c => !c.sel.opts.includes('(灰)') && /compact,wide,full/.test(c.sel.opts)),
    land0.cards.filter(c => !c.skel).map(c => [c.title, c.sel.opts]));
  check('宽档里骨架卡片固定占整行、另两档变灰', land0.cards.filter(c => c.skel).every(c => c.sel.value === 'full' && c.sel.opts === 'compact(灰),wide(灰),full'),
    land0.cards.filter(c => c.skel).map(c => [c.title, c.sel.value, c.sel.opts]));
  const compactCard = land0.cards.find(c => c.sel.value === 'compact');
  check('收缩档位生效', compactCard && !compactCard.full, land0.cards.map(c => [c.id, c.full, c.sel.value]));
  await waitLedger(s => (s.ui && s.ui.layout || []).some(p => p.id === compactCard.id && p.wmode === 'compact'));
  const storedLand = ledgerModes();
  check('布局已落进账本', storedMap(storedLand)[compactCard.id] === 'compact', storedLand);

  for (const t of TIERS.filter(x => x.narrow)) {
    await setViewport(b, t.w, t.h);
    const p = await b.eval(probe);
    check(`窄档里全部卡片占整行：${t.label}`, p.cards.every(c => c.full), p.cards.map(c => [c.id, c.full]));
    check(`窄档里卡片不超出视口：${t.label}`, p.cards.every(c => c.w <= p.iw), p.cards.map(c => [c.id, c.w]));
    check(`窄档里下拉全部显示占整行：${t.label}`, p.cards.every(c => c.sel.value === 'full'), p.cards.map(c => c.sel.value));
    check(`窄档里另两档变灰：${t.label}`, p.cards.every(c => c.sel.opts === 'compact(灰),wide(灰),full'), p.cards.map(c => c.sel.opts));
    check(`窄档里提示写明强制：${t.label}`, p.cards.every(c => c.sel.title.includes('窄屏档强制占整行')), p.cards[0].sel.title);
    check(`窄档不改写存下来的档位：${t.label}`, ledgerModes() === storedLand, { before: storedLand, after: ledgerModes() });
    check(`窄档里金额排在一行（¥ 不换行）：${t.label}`, p.stats.length > 0
      && p.stats.every(s => s.lines === 1 && !s.overflow), p.stats);
  }

  // 变灰的档位不该被任何来路写进去：直接对下拉派 change
  await b.eval(`() => {
    const sel = document.querySelector('#grid [data-id="${compactCard.id}"] .width-select');
    sel.value = 'compact';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }`);
  await wait(600);
  const afterWrite = await b.eval(probe);
  const that = afterWrite.cards.find(c => c.id === compactCard.id);
  check('窄档里强写收缩被挡回', that.sel.value === 'full' && that.full, that);
  await wait(600);
  check('被挡回后偏好仍是收缩', storedMap(ledgerModes())[compactCard.id] === 'compact', ledgerModes());

  // 转回宽档：每张卡片回到自己存下来的档位
  await setViewport(b, 1600, 1000);
  const land1 = await b.eval(probe);
  check('回到宽档后档位各自复原', ledgerModes() === storedLand, { want: storedLand, got: ledgerModes() });
  check('回到宽档后收缩真的生效', land1.cards.some(c => c.id === compactCard.id && !c.full && c.sel.value === 'compact'),
    land1.cards.map(c => [c.id, c.full, c.sel.value]));
  check('回到宽档后普通卡片选项全部解禁', land1.cards.filter(c => !c.skel).every(c => !c.sel.opts.includes('(灰)')), land1.cards.filter(c => !c.skel).map(c => c.sel.opts));
  check('骨架卡片始终固定占整行、另两档变灰', land1.cards.filter(c => c.skel).every(c => c.sel.value === 'full' && c.sel.opts === 'compact(灰),wide(灰),full'), land1.cards.filter(c => c.skel).map(c => [c.title, c.sel.value, c.sel.opts]));
  check('回到宽档后提示不再写强制', land1.cards.every(c => !c.sel.title.includes('强制')), land1.cards[0].sel.title);

  // ---------- 8) 明细表的高度跟着行规则走：行里别的卡片长高，它也得长高 ----------
  // 明细表被钉在自己的 mh 上时，这一行有多高它都不动（行规则对它是失效的）。
  // 这里把它的 mh 改小并让它跟总览同排：它必须长到行高，而不是守着自己那个 mh。
  // 视口要自己定：上一节停在窄档，两张卡并排会被挤成一列、工具条换行吃掉表格区的高度，量出来的就不是行规则
  await setViewport(b, 1600, 1000);
  const rowRule = await b.eval(() => {
    const grid = document.querySelector('#grid');
    const table = grid.querySelector('.table-panel');
    const stats = grid.querySelector('.stats-panel');
    table.classList.remove('full'); table.classList.add('wide');
    stats.classList.remove('full'); stats.classList.add('wide');
    const measure = () => {
      void grid.offsetHeight;
      const bar = table.querySelector('.table-bar');
      const pager = table.querySelector('.pager');
      const tr = table.getBoundingClientRect(), sr = stats.getBoundingClientRect();
      return {
        sameRow: Math.abs(tr.top - sr.top) < 2,
        tableH: Math.round(tr.height),
        statsH: Math.round(sr.height),
        bodyH: Math.round(table.querySelector('.panel-body').getBoundingClientRect().height),
        wrapH: Math.round(table.querySelector('.table-wrap').getBoundingClientRect().height),
        // 分页条底边到卡片底边的空隙：拉伸的行高若留在下面当空白，这里就会变大
        below: pager ? Math.round(tr.bottom - pager.getBoundingClientRect().bottom) : null,
        barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
        pagerH: pager ? Math.round(pager.getBoundingClientRect().height) : 0,
      };
    };
    // 两个 mh 各量一次：行高差要全数落到表体上（多看几行），工具条与分页条不参与拉伸
    table.style.setProperty('--mh', '120px');
    const lo = measure();
    table.style.setProperty('--mh', '400px');
    const hi = measure();
    table.style.removeProperty('--mh');
    return { lo, hi, gap: hi.wrapH - lo.wrapH };
  });
  check('明细表与总览同排', rowRule.lo.sameRow, rowRule.lo);
  check('明细表的高度跟着行高走（不守着自己的 mh）',
    rowRule.lo.tableH === rowRule.lo.statsH && rowRule.hi.tableH === rowRule.hi.statsH, rowRule);
  check('明细表多出来的高度给了表格区（行更高就能多看几行）',
    rowRule.gap === rowRule.hi.tableH - rowRule.lo.tableH && rowRule.hi.below === rowRule.lo.below,
    rowRule);

  // 清理：临时目录只剩账本（提交文件 state.json + ledger/ 里的大对象）与偏好文件
  const leftovers = fs.readdirSync(tmp).filter(f => !['state.json', 'ui.json', 'ledger'].includes(f));
  check('临时数据目录只剩账本与偏好文件', leftovers.length === 0, leftovers);
} catch (e) {
  fail.push('异常：' + e.message);
} finally {
  try { b && b.close(); } catch {}
  try { srv.kill(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (fail.length) {
  console.error('✗ 窗口梯度回归失败：\n  ' + fail.join('\n  '));
  process.exit(1);
}
console.log('✓ 窗口梯度回归通过（五档梯度×三档显示大小 / 量到的布局=画出来的布局 / 每格不压字不裁切 / 行高规则对每张卡都成立 / 卡片宽不过看板 / 明细表收缩不超窗 / 窄档强制占整行且不抹偏好 / 默认档看梯度与设备像素比）');
