// 一次性生成 OCR 冒烟夹具：Node 侧没有 canvas，画图只能在浏览器里做。
// 生成的 PNG 提交进仓库，此后 tests/ocr.test.js 离线可跑、不依赖本脚本。
// 分辨率对齐视觉通道的渲染尺寸（页 1000×620 × 渲染 scale 2.6 = 2600×1612），
// 这样 PDF 渲染时位图 1:1 落到 canvas，不经过插值模糊。
import { launch } from './cdp.mjs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'fixtures', 'bill-ocr.png');

const b = await launch('about:blank');
try {
  const dataUrl = await b.eval(() => {
    const S = 2.6;
    const c = document.createElement('canvas');
    c.width = 1000 * S; c.height = 620 * S;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#000';
    g.font = `${30 * S}px "Microsoft YaHei", sans-serif`;
    g.fillText('招商银行交易流水', 40 * S, 60 * S);
    g.font = `${22 * S}px "Microsoft YaHei", sans-serif`;
    // 金额列右对齐（真实账单的样子），文字列左对齐
    const right = (s, x, y) => g.fillText(s, x * S - g.measureText(s).width, y * S);
    const head = ['交易日期', '摘要', '对方户名', '支出', '收入', '余额'];
    // 列间隙要给足：对方户名若贴着摘要，OCR 的墨迹框会把两列桥接成一个单元格
    const xs = { date: 40, memo: 230, party: 380 };
    const rights = { expense: 700, income: 830, balance: 980 };
    head.forEach((h, i) => {
      const key = ['date', 'memo', 'party', 'expense', 'income', 'balance'][i];
      if (xs[key] != null) g.fillText(h, xs[key] * S, 130 * S);
      else right(h, rights[key], 130);
    });
    const rows = [
      ['2026-05-03', '工资代发', '某某科技有限公司', '', '3,200.00', '9,200.00'],
      ['2026-05-05', '网络购物', '京东商城', '268.00', '', '8,932.00'],
      ['2026-05-20', '结息', '', '', '52.30', '8,984.30'],
      ['2026-05-26', '消费', '星巴克咖啡', '58.00', '', '8,926.30'],
    ];
    rows.forEach((r, i) => {
      const y = 180 + i * 42;
      g.fillText(r[0], xs.date * S, y * S);
      g.fillText(r[1], xs.memo * S, y * S);
      g.fillText(r[2], xs.party * S, y * S);
      if (r[3]) right(r[3], rights.expense, y);
      if (r[4]) right(r[4], rights.income, y);
      right(r[5], rights.balance, y);
    });
    return c.toDataURL('image/png');
  });
  writeFileSync(OUT, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log(`OCR 夹具已生成：${OUT}（2600×1612）`);
} finally { b.close(); }
