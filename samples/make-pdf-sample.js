// 生成 PDF 文本通道的回归样本：含表头、日期/时间分列、余额列、跨页重复表头、合计行与一页纯图片。
// 用途：验证 core/pdf.js 的行重建、余额链校验与图片页登记。产出的 PDF 不属于演示数据，验证后应删除。
// 用法：node samples/make-pdf-sample.js [输出目录]
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { PDFDocument } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

// 中文字体按当前系统现场取：Windows 用 %WINDIR%，macOS 用系统字体目录；PF_FONT 可覆盖
const FONT = process.env.PF_FONT || (process.platform === 'win32'
  ? path.join(process.env.WINDIR || process.env.SystemRoot || '', 'Fonts', 'simhei.ttf')
  : '/System/Library/Fonts/PingFang.ttc');
if (!fs.existsSync(FONT)) {
  console.error(`找不到中文字体：${FONT}（用 PF_FONT=<字体文件> 指定）`);
  process.exit(1);
}
// 1x1 PNG，铺满整页用来伪造「无文本层的扫描页」
const DOT_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// 列定义：x 为左边界、w 为列宽，align 决定该列文本的对齐方式
const COLS = [
  { head: '交易日期', x: 40, w: 70 },
  { head: '交易时间', x: 112, w: 55 },
  { head: '摘要', x: 170, w: 100 },
  { head: '交易对方', x: 272, w: 110 },
  { head: '收/付', x: 386, w: 34, align: 'center' },
  { head: '交易金额', x: 424, w: 60, align: 'right' },
  { head: '账户余额', x: 488, w: 68, align: 'right' },
];

// 第 4 行余额故意少写 1 元（7932.00 - 99.90 = 7832.10，这里写成 7831.10），
// 用来验证余额链能检出断裂；第 5 行按写错的余额继续推，所以只有 1 处断
const ROWS = [
  ['2026-05-02', '10:12:33', '餐饮', '星巴克咖啡', '付', '18.50', '5000.00'],
  ['2026-05-03', '09:00:00', '代发工资', '某某科技有限公司', '收', '3200.00', '8200.00'],
  ['2026-05-05', '20:15:08', '网络购物', '京东商城', '付', '268.00', '7932.00'],
  ['2026-05-08', '08:30:00', '水电燃气', '国家电网', '付', '99.90', '7831.10'],
  ['2026-05-09', '12:00:00', '行间转账', '本人账户', '付', '1000.00', '6831.10'],
];

const SIZE = 9;

function drawCells(page, font, texts, y) {
  COLS.forEach((c, i) => {
    const text = String(texts[i] == null ? '' : texts[i]);
    if (!text) return;
    const w = font.widthOfTextAtSize(text, SIZE);
    let x = c.x;
    if (c.align === 'right') x = c.x + c.w - w;
    if (c.align === 'center') x = c.x + (c.w - w) / 2;
    page.drawText(text, { x, y, size: SIZE, font });
  });
}

async function makePdf(outDir) {
  if (!fs.existsSync(FONT)) throw new Error(`未找到中文字体：${FONT}`);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(fs.readFileSync(FONT));

  const p1 = doc.addPage([595, 842]);
  p1.drawText('某 某 银 行 个 人 账 户 交 易 流 水', { x: 150, y: 790, size: 12, font });
  p1.drawText('账号：6222 0000 1234 5678    起始日期：2026-05-01    截止日期：2026-05-31', { x: 40, y: 772, size: SIZE, font });
  drawCells(p1, font, COLS.map(c => c.head), 740);
  let y = 722;
  ROWS.slice(0, 3).forEach(r => { drawCells(p1, font, r, y); y -= 16; });
  p1.drawText('本页合计', { x: 40, y: y - 10, size: SIZE, font });
  p1.drawText('收入合计 3200.00   支出合计 286.50', { x: 300, y: y - 10, size: SIZE, font });

  const p2 = doc.addPage([595, 842]);
  p2.drawText('某某银行个人客户交易明细清单', { x: 150, y: 800, size: 11, font });
  drawCells(p2, font, COLS.map(c => c.head), 770);
  let y2 = 752;
  ROWS.slice(3).forEach(r => { drawCells(p2, font, r, y2); y2 -= 16; });
  p2.drawText('小计 支出 1099.90', { x: 300, y: y2 - 10, size: SIZE, font });

  const p3 = doc.addPage([595, 842]);
  const img = await doc.embedPng(DOT_PNG);
  p3.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });

  const bytes = await doc.save();
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, '导入测试-流水.pdf');
  fs.writeFileSync(out, bytes);
  console.log(`已生成 ${out}（${(bytes.length / 1024).toFixed(0)} KB，${ROWS.length} 行数据 + 1 页图片）`);
  return out;
}

export { makePdf };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  makePdf(process.argv[2] || path.join(import.meta.dirname, '账单A')).catch(e => { console.error(e.message); process.exit(1); });
}
