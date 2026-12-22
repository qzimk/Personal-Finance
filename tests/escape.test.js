// 导出与内联的转义回归（不依赖浏览器）：账单文本会流进两个「下游会解释执行」的地方——
//   1) CSV：Excel/WPS 把以 = + - @ 或制表符开头的单元格当公式执行（DDE 载荷能拉起外部程序）；
//   2) 网页快照：账单原文 JSON.stringify 后内联进 <script>，含 </script> 的文本能把脚本块提前关掉。
// 转义只做「让它不被解释」，不能改内容：普通文本与金额列必须逐字不变。
// 用法：node tests/escape.test.js
import { createStore } from '../core/store.js';
import { renderSnapshot } from '../public/src/kernel.js';
import * as host from '../hosts/node.js';

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

// 按顶层逗号切开一行，保留单元格的原始引号写法（要验的就是原文）
function cellsOf(csv, col) {
  const lines = csv.replace(/^\uFEFF/, '').split('\n');
  const header = lines[0].split(',');
  const line = lines[1];
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '""'; i++; }
      else if (ch === '"') { cur += '"'; quoted = false; }
      else cur += ch;
    } else if (ch === '"') { cur += '"'; quoted = true; }
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out[header.indexOf(col)];
}

/* ---------- 1. CSV 公式注入 ---------- */
{
  // 直接播种账本状态：手动条目表单会 trim 与取绝对值，测不到「前导制表符」「负号开头」这两类真实账单文本
  const row = extra => ({
    id: 'm-1', manualId: 'm-1', rawId: 'm-1', manual: true,
    date: '2026-09-30T10:00:00.000Z', day: '2026-09-30', hasTime: true,
    amount: -12.5, direction: 'expense', status: '手动记账', txid: '-2+3',
    sources: ['手动录入'], duplicates: 1, ...extra,
  });
  const store = await createStore({
    persist: {
      load: () => ({
        manual: [row({
          category: '\tSUM(A1)', counterparty: "=cmd|'/C calc'!A0",
          description: '+1+1', account: '@SUM(A1)',
        })],
      }),
      save: () => {},
    },
  });
  const csv = await store.exportCsv();
  const cp = cellsOf(csv, '交易对方');
  ok('公式开头的对方降为文本', cp === `'=cmd|'/C calc'!A0`, cp);
  ok('@ 开头的账户降为文本', cellsOf(csv, '账户') === "'@SUM(A1)", cellsOf(csv, '账户'));
  ok('+ 开头的摘要降为文本', cellsOf(csv, '摘要') === "'+1+1", cellsOf(csv, '摘要'));
  ok('- 开头的交易号降为文本', cellsOf(csv, '交易号') === "'-2+3", cellsOf(csv, '交易号'));
  ok('制表符开头的分类降为文本', cellsOf(csv, '分类') === "'\tSUM(A1)", JSON.stringify(cellsOf(csv, '分类')));
  ok('金额列不加前缀（导出后仍能直接求和）', cellsOf(csv, '金额') === '-12.50', cellsOf(csv, '金额'));
  ok('导出不多塞行', csv.replace(/^\uFEFF/, '').trim().split('\n').length === 2, csv);

  // 普通文本必须逐字不变，否则用户拿到的账本被无故污染
  const clean = await createStore({
    persist: {
      load: () => ({
        manual: [row({ amount: 12.5, category: '餐饮', counterparty: '星巴克,咖啡', description: '含"引号"', txid: '' })],
      }),
      save: () => {},
    },
  });
  const c2 = await clean.exportCsv();
  ok('含逗号仍按 CSV 规则加引号', cellsOf(c2, '交易对方') === '"星巴克,咖啡"', cellsOf(c2, '交易对方'));
  ok('含引号仍按 CSV 规则双写', cellsOf(c2, '摘要') === '"含""引号"""', cellsOf(c2, '摘要'));
  ok('普通分类不带前缀', cellsOf(c2, '分类') === '餐饮', cellsOf(c2, '分类'));
}

/* ---------- 2. 快照内联的 </script> 截断 ---------- */
{
  const store = await createStore({});
  const payload = '</script><img src="/nope.png" onerror="window.__xss=1">';
  await store.addEntry({ date: '2026-09-30T10:00', amount: '1', direction: 'expense', counterparty: payload, description: payload });
  const html = await renderSnapshot(host.assets, store.snapshotData({ theme: 'light' }));
  ok('快照里没有裸的 </script> 截断', !/<\/script><img/i.test(html));
  ok('payload 转成 JS 安全的 <\\/script', html.includes('<\\/script><img'));
  // 应用脚本现在是打包产物，里面也含有 '__SNAPSHOT__' 这段文字（快照渲染函数自己的模板），
  // 所以这里数的是「数据赋值」这一种写法：window.__SNAPSHOT__={…}
  ok('数据块仍只有一个 __SNAPSHOT__ 赋值', (html.match(/window\.__SNAPSHOT__=\{/g) || []).length === 1);
  ok('快照标题带时间戳（不再沿用页面标题）',
    /<title>个人记账财报看板 · 快照 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}<\/title>/.test(html),
    (html.match(/<title>[\s\S]*?<\/title>/) || [''])[0]);
  ok('app.js 原文完整内联', html.includes('function esc(s)'));
}

console.log(fails.length ? `转义回归失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `转义回归通过：${pass} 项——CSV 公式前缀只作用于会被解释的文本列（金额与引号规则原样不变），快照内联的 </script> 已被中和。`);
process.exit(fails.length ? 1 : 0);
