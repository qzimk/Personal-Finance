// 一次性生成「手机照片」夹具：与 bill-ocr.png 同一张表、坐标放大 3 倍（3000×1860），
// 视觉通道的长边上限 2600 会把它降采样回 2600×1612——正好是扫描件验证过的那个尺寸，
// 于是这条新通道坏在哪儿不会被「照片本来就读不清」掩盖。
// 用 JPEG 而不是 PNG：手机出来的就是 JPEG，解码器要认的是它。
// 生成的图提交进仓库，此后 tests/image.test.js 离线可跑、不依赖本脚本。
// 注意：这里没有透视、抖动与 EXIF 方向——那三样只有真设备能验（见 tests/tools/android-ui.mjs 的照片一节）。
import { launch } from './cdp.mjs';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'fixtures', 'bill-photo.jpg');
const S = 3; // bill-ocr.png 的 1000×620 版面放大到手机照片的尺寸

const b = await launch('about:blank');
try {
  const dataUrl = await b.eval(() => {
    const S = 3;
    const c = document.createElement('canvas');
    c.width = 1000 * S; c.height = 620 * S;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#000';
    g.font = `${30 * S}px "Microsoft YaHei", sans-serif`;
    g.fillText('招商银行交易流水', 40 * S, 60 * S);
    g.font = `${22 * S}px "Microsoft YaHei", sans-serif`;
    const right = (s, x, y) => g.fillText(s, x * S - g.measureText(s).width, y * S);
    const head = ['交易日期', '摘要', '对方户名', '支出', '收入', '余额'];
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
    return c.toDataURL('image/jpeg', 0.92);
  });
  writeFileSync(OUT, Buffer.from(dataUrl.split(',')[1], 'base64'));
  console.log(`照片夹具已生成：${OUT}（${1000 * S}×${620 * S}）`);
} finally { b.close(); }
