// 账单文本转义回归：把带 payload 的账单喂进真实页面，全程不带 CSP。
// 之所以要「关掉 CSP 再验」：转义是第一层防线，而「网页快照 .html」是发给别人双击的自包含文件，
// 它没有任何 CSP 头兜底——payload 若有一处没转义，在朋友电脑上就是真的执行了。
// 覆盖面：明细表正文与 title 属性、卡片 ⋯ 菜单的桶键、下钻窗口、来源明细、批量预览、
//         未解析文件与撤销记录、ECharts 四种视图的 tooltip（Chart.js/D3 的提示画在画布与 SVG 里，
//         不进 HTML，另由 hover 检查确认没被注入）、离线快照本身、导出 CSV。
// 前置：npm run build（跑的是 dist 出货形态）。用法：node tests/tools/xss.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8341;
const ORIGIN = `http://localhost:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// MARK：注入成功的证据（转义到位就是纯文本，不会变成元素）
// EXEC：img.onerror / svg.onload 走 innerHTML 时会真跑（<script> 反而不执行，所以拿它当探针元素）
const MARK = '<b class="xss-probe">P</b>';
const EXEC = '<img src="/nope.png" onerror="window.__xss=(window.__xss||0)+1"><svg onload="window.__xss=(window.__xss||0)+1"></svg>';
const P = `${MARK}${EXEC}`;
// 快照里额外的截断 payload：JSON 内联进 <script> 时 </script> 能把脚本块提前关掉
const CUT = '</script><img src="/nope.png" onerror="window.__xss2=(window.__xss2||0)+1">';
// CSV 通道的 payload：Excel/WPS 把 = 开头的单元格当公式（DDE 能拉起外部程序）
const FORMULA = "=cmd|'/C calc'!A0";

// 看板布局：图卡的维度都落在「桶键取自账单原文」的字段上。
// 布局的权威副本在账本里，所以这份直接写进账本（不再往 localStorage 里塞）
const LAYOUT = [
  { id: 'p-stats', type: 'stats', title: '总览', wmode: 'full', skeleton: true },
  { id: 'p-bar', type: 'bar', title: '对方排行', dimension: 'counterparty', metric: 'expense', wmode: 'wide' },
  { id: 'p-pie', type: 'pie', title: '分类占比', dimension: 'category', metric: 'expense', wmode: 'wide' },
  { id: 'p-tree', type: 'treemap', title: '分类矩形', dimension: 'category', metric: 'expense', wmode: 'wide' },
  { id: 'p-scatter', type: 'scatter', title: '现金散点', dimension: 'day', metric: 'expense', wmode: 'wide' },
  { id: 'p-table', type: 'table', title: '交易明细', wmode: 'full', skeleton: true },
];

const FILE1 = `支付宝对账单${MARK}.csv`;
const FILE2 = `微信账单${MARK}.xlsx`;
const pad16 = s => String(s).padEnd(16, '0').slice(0, 16);
const seed = {
  folders: [], errors: [], files: 2, rawCount: 3,
  scannedAt: '2026-09-30T12:00:00.000Z',
  rules: { useBuiltin: true, custom: [] }, unmerged: [], edits: {}, hidden: [],
  ops: [{ id: 'op-payload', at: '2026-09-30T12:00:00.000Z', label: `批量改分类 ${P} 1 笔`, count: 1, changes: [] }],
  fileReports: [{
    file: FILE1, folder: `C:/账单/${MARK}`, status: 'partial', format: 'pdf',
    pages: 12, textPages: 9, notes: [`第 ${MARK} 页是图片`],
  }],
  // 同一交易号的两行 → 合并成一笔：来源列与「来源明细」都会显示带 payload 的文件名
  scanned: [
    {
      rawId: pad16('a1'), contentKey: pad16('c1'), date: '2026-09-30T10:00:00.000Z', day: '2026-09-30', hasTime: true,
      amount: 88.5, direction: 'expense', category: P, counterparty: P, description: P, account: P,
      status: P, txid: `TX${MARK}`, excluded: false, channel: 'lossless', balance: null,
      extra: { [`商户单号${MARK}`]: `S${MARK}` }, sources: [`${FILE1}#sheet1`],
    },
    {
      rawId: pad16('a2'), contentKey: pad16('c2'), date: '2026-09-30T10:00:00.000Z', day: '2026-09-30', hasTime: false,
      amount: 88.5, direction: 'expense', category: '', counterparty: '', description: '', account: '',
      status: '', txid: `TX${MARK}`, excluded: false, channel: 'lossless', balance: null,
      extra: {}, sources: [`${FILE2}#账单明细`],
    },
    // 「选数据项」子菜单只在桶数 >1 时出现：再给一笔不同对方的支出
    {
      rawId: pad16('a3'), contentKey: pad16('c3'), date: '2026-09-29T09:00:00.000Z', day: '2026-09-29', hasTime: true,
      amount: 12, direction: 'expense', category: `超市${MARK}`, counterparty: `超市${MARK}`,
      description: `买菜${MARK}`, account: `银行卡${MARK}`, status: '支付成功', txid: 'TX2',
      excluded: false, channel: 'lossless', balance: null, extra: {}, sources: [`${FILE2}#账单明细`],
    },
  ],
  manual: [{
    id: 'm-payload', manualId: 'm-payload', rawId: 'm-payload', manual: true,
    date: '2026-09-30T11:30:00.000Z', day: '2026-09-30', hasTime: true, amount: 66, direction: 'income',
    category: P, counterparty: `现金${MARK}`, description: CUT, account: FORMULA,
    status: '手动记账', txid: '', excluded: false, sources: ['手动录入'], duplicates: 1,
  }],
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-xss-'));
fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify(seed));
// 关键：这里不设 PF_CSP——本脚本要证明的是「没有 CSP 兜底时，转义自己就挡得住」
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp, PF_STATIC_DIR: path.join(ROOT, 'dist') },
  stdio: 'ignore',
});

const fail = [];
const passed = [];
const check = (name, cond, detail) => (cond ? passed : fail).push(name + (cond || detail == null ? '' : ` :: ${JSON.stringify(detail)}`));

let b;
// 页面侧一次性取回三类证据：执行计数、注入出的探针元素、页面是否把 payload 当文本显示。
// 探针元素用 img[src*=/nope.png]：转义到位时它只是单元格里的一串字符，不会真的建出节点。
const PROBE_SRC = `(() => ({
  xss: (window.__xss || 0) + (window.__xss2 || 0),
  nodes: document.querySelectorAll('.xss-probe').length,
  injected: [...document.querySelectorAll('img')].filter(i => /nope/.test(i.getAttribute('src') || '')).length,
  literal: document.body.innerText.includes('<b class="xss-probe">P</b>'),
}))`;
const probe = () => b.eval(PROBE_SRC);
async function clean(where) {
  const p = await probe();
  check(`${where}：payload 未执行`, p.xss === 0, p);
  check(`${where}：payload 未成为元素`, p.nodes === 0 && p.injected === 0, p);
  return p;
}

try {
  let res = null;
  for (let i = 0; i < 60 && !res; i++) {
    try { res = await fetch(`${ORIGIN}/`); } catch { await sleep(200); }
  }
  check('壳已就绪', !!res);
  check('本回归确实不带 CSP', res && !res.headers.get('content-security-policy'), res && res.headers.get('content-security-policy'));

  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await sleep(1500);

  // ---------- 1) 默认看板：明细表正文 + title 属性 + 未解析文件 + 撤销记录 ----------
  await clean('看板首屏');
  check('看板把 payload 当文本显示', (await probe()).literal);
  check('交易对方列按原文显示', await b.eval(() =>
    [...document.querySelectorAll('.panel-body td')].some(td => td.textContent.includes('<b class="xss-probe">P</b>'))));
  check('title 属性里的引号没破出去', await b.eval(() => {
    const td = [...document.querySelectorAll('.panel-body td[title]')].find(x => x.title.includes('xss-probe'));
    return !!td && td.querySelectorAll('b').length === 0;
  }));
  check('未解析文件列表按原文显示文件名', await b.eval(() =>
    [...document.querySelectorAll('#importStatus .fname')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));
  check('未解析徽标 title 未破出', await b.eval(() =>
    document.querySelector('#parseWarn').title.includes('<b class="xss-probe">P</b>')
    && !document.querySelector('#parseWarn b')));
  check('撤销记录按原文显示', await b.eval(() =>
    [...document.querySelectorAll('#opsList .ops-label')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));

  // ---------- 2) 换成含图卡的布局后重进页面 ----------
  // 布局写进账本，页面重进时从账本取回它
  const putLayout = await fetch(`${ORIGIN}/api/ui`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ layout: LAYOUT }),
  });
  check('布局已写进账本', putLayout.status === 200, putLayout.status);
  await b.goto(`${ORIGIN}/`);
  // 等「新布局真的画出来了」，不能只等画布数：导航还没落地时旧文档还是默认布局，
  // 而默认布局本来就有 4 张画布，只等画布数会立刻通过，后面按标题找卡片就找不到
  await b.waitFor(`(() => [...document.querySelectorAll('.panel h3')].some(h => h.textContent === '对方排行'))`, 30000);
  await b.waitFor('document.querySelectorAll(".panel canvas").length >= 4', 30000);
  await sleep(1500);
  await clean('图表看板');

  // ---------- 3) 卡片 ⋯ 菜单 →「选数据项」子菜单（桶键 = 账单原文） ----------
  const menuLabel = await b.eval(`(() => {
    const panel = [...document.querySelectorAll('.panel')].find(p => p.querySelector('h3').textContent === '对方排行');
    panel.querySelector('.panel-menu-btn').click();
    const item = [...document.querySelectorAll('.row-menu button')].find(x => x.textContent.includes('选数据项'));
    if (!item) return 'no-item';
    item.click();
    return item.textContent;
  })`);
  const sub = await b.eval(() => {
    const items = [...document.querySelectorAll('.row-menu button')].map(x => x.textContent);
    return { payload: items.filter(t => t.includes('<b class="xss-probe">P</b>')).length, total: items.length };
  });
  check('桶键子菜单按原文列出账单对方', sub.payload >= 1, { menuLabel, ...sub });
  await clean('桶键子菜单');

  // ---------- 4) 下钻窗口（点第一个桶）+ 批量修改预览 ----------
  await b.eval(`(() => {
    [...document.querySelectorAll('.row-menu button')].find(x => x.textContent.includes('xss-probe')).click();
    return true;
  })`);
  await b.waitFor('!document.querySelector("#drillModal").classList.contains("hidden")', 10000);
  await sleep(600);
  check('下钻副标题按原文显示', await b.eval(() =>
    document.querySelector('#drillSub').textContent.includes('<b class="xss-probe">P</b>')));
  check('下钻列表按原文显示', await b.eval(() =>
    [...document.querySelectorAll('#drillList td')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));
  await clean('下钻明细窗口');

  await b.eval(`(() => { document.querySelector('#btnDrillBatch').click(); return true; })`);
  await b.waitFor('!document.querySelector("#batchModal").classList.contains("hidden")', 10000);
  await sleep(300);
  check('批量候选项 value 未破出', await b.eval(() =>
    [...document.querySelectorAll('#catBatchList option')].some(o => o.value.includes('<b class="xss-probe">P</b>'))
    && !document.querySelector('#catBatchList b')));
  // 勾选「分类」并替换：预览里的旧值就是带 payload 的原文
  await b.eval(`(() => {
    const row = [...document.querySelectorAll('#batchFields .batch-row')].find(r => r.dataset.k === 'category');
    const on = row.querySelector('.bf-on');
    on.checked = true;
    on.dispatchEvent(new Event('change'));
    const val = row.querySelector('.bf-val');
    val.value = '换了个分类';
    val.dispatchEvent(new Event('input'));
    return true;
  })`);
  await b.waitFor('document.querySelector("#batchPreview .prev-diff")', 10000);
  await sleep(400);
  check('批量预览按原文显示旧值', await b.eval(() =>
    [...document.querySelectorAll('#batchPreview .prev-diff s')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));
  check('批量预览的定位行按原文显示', await b.eval(() =>
    [...document.querySelectorAll('#batchPreview .prev-at')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));
  await clean('批量修改预览');
  await b.eval(`(() => {
    document.querySelector('#btnBatchCancel').click();
    document.querySelector('#btnDrillClose').click();
    return true;
  })`);

  // ---------- 5) 来源明细（合并自两个带 payload 的文件名 + 带 payload 的原始列） ----------
  await b.eval(`(() => {
    const tr = document.querySelector('.panel-body tbody tr.has-dup');
    tr.querySelector('.row-menu-btn').click();
    [...document.querySelectorAll('.row-menu button')].find(x => x.textContent.includes('编辑')).click();
    return true;
  })`);
  await b.waitFor('!document.querySelector("#editModal").classList.contains("hidden")', 10000);
  await b.waitFor('document.querySelectorAll("#partsList .part-card").length > 0', 10000);
  await sleep(500);
  check('来源徽标按原文显示文件名', await b.eval(() =>
    [...document.querySelectorAll('#partsList .badge')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));
  check('原始列名与值按原文显示', await b.eval(() =>
    [...document.querySelectorAll('#partsList .part-extra span')].some(x => x.textContent.includes('<b class="xss-probe">P</b>'))));
  check('字段值 title 未破出', await b.eval(() => !document.querySelector('#partsList .pv b')));
  await clean('来源明细');
  await b.eval(`(() => { document.querySelector('#btnEditCancel').click(); return true; })`);

  // ---------- 6) 三个图表库的 tooltip ----------
  for (const title of ['对方排行', '分类占比', '分类矩形', '现金散点']) {
    const rect = await b.eval(`(() => {
      const panel = [...document.querySelectorAll('.panel')].find(p => p.querySelector('h3').textContent === '${title}');
      const c = panel && panel.querySelector('canvas');
      if (!c) return null;
      c.scrollIntoView({ block: 'center' });
      const r = c.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    })`);
    if (!rect) { check(`${title} 有画布`, false, rect); continue; }
    let literalTip = false;
    for (let i = 1; i <= 12 && !literalTip; i++) {
      for (let j = 1; j <= 8; j++) {
        await b.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: Math.round(rect.x + rect.w * i / 13),
          y: Math.round(rect.y + rect.h * j / 9),
        });
        await sleep(50);
        const got = await b.eval(`(() => {
          const t = [...document.querySelectorAll('div')].filter(d => d.style.position === 'absolute' && /xss-probe/.test(d.textContent));
          return t.some(d => d.textContent.includes('<b class="xss-probe">P</b>')) ? 1 : (t.length ? -1 : 0);
        })`);
        if (got) { literalTip = got === 1; break; }
      }
    }
    const p = await probe();
    check(`${title}：tooltip 未执行 payload`, p.xss === 0, p);
    check(`${title}：tooltip 未注入元素`, p.nodes === 0, p);
    check(`${title}：tooltip 出现过且按原文显示`, literalTip, p);
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    await sleep(150);
  }

  // ---------- 7) 导出 CSV：Excel 会把 = 开头的单元格当公式 ----------
  const csv = await b.eval(`(async () => (await fetch('/api/export.csv')).text())`);
  check('CSV 把公式开头的账户降为文本', csv.includes(`'${FORMULA}`), csv.split('\n').slice(-1));
  check('CSV 金额列没被加前缀', /\b66\.00\b/.test(csv) && !csv.includes(`'66.00`));
  // 未完全解析的文件会在开头加一行 # 注释（这份没经视觉通道读出行，属于「未解析」而不是「待复核」），
  // 于是 注释 + 表头 + 3 笔 = 5 行
  const lines = csv.replace(/^\uFEFF/, '').trim().split('\n');
  check('CSV 行数正常（含未解析提示行）', lines.length === 5 && lines[0].startsWith('# '), lines.length);

  // ---------- 8) 网页快照：发给别人双击的文件，没有 CSP 头，只能靠转义 ----------
  const snapHtml = await b.eval(`(async () => {
    const r = await fetch('/api/snapshot', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ layout: (await (await fetch('/api/ui')).json()).layout, theme: 'light' }),
    });
    return r.text();
  })`);
  check('快照已生成', /__SNAPSHOT__/.test(snapHtml), snapHtml.slice(0, 120));
  check('快照里没有裸的 </script> 截断', !/<\/script><img/i.test(snapHtml));
  const snapFile = path.join(tmp, 'snapshot.html');
  fs.writeFileSync(snapFile, snapHtml);
  await b.goto(`file:///${snapFile.replace(/\\/g, '/')}`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await sleep(1500);
  const sp = await clean('离线快照');
  check('快照里 payload 仍按原文显示', sp.literal);
  check('快照标为只读', await b.eval(() => document.querySelectorAll('.snapshot-badge').length === 1));
} catch (e) {
  check('脚本执行', false, String(e.message || e));
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fail.length
  ? `转义界面回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}`
  : `转义界面回归通过：${passed.length} 项——无 CSP 的真实页面里，账单原文在表格、菜单、下钻、来源、预览、三库 tooltip、离线快照与导出 CSV 上全部按文本呈现，没有一个 payload 执行或成为元素。`);
process.exit(fail.length ? 1 : 0);
