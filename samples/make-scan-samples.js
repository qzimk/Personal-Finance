// 生成「扫描件」案例：真实账单的脏法各不相同——打印表格线、平板扫描的噪点、
// 微信账单邮件那种没有余额列的表、支付宝那种金额自带正负的表——照版式各画一份，
// 包成只有图片、没有文本层的 PDF，这正是视觉通道要啃的那一类。
// 位图按 A4 在 216dpi 下的尺寸（1785×2526）绘制并嵌入：视觉通道的渲染倍率上限是 3，
// 于是渲染时 1:1 落在 canvas 上，不经过插值模糊，测出来的是引擎本身的水位。
// 已知水位线：进纸倾斜只做 0°——实测 −0.2° 就足以让「灰底 + 上下表格线」夹住的表头行
// 整行糊成一团乱码（数据行不受影响），管线没有 deskew，微斜留作后续课题，不做进案例。
// 用法：node samples/make-scan-samples.js（要本机 Chrome + 中文字体；产物提交进仓库）
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import { launch } from '../tests/tools/cdp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '账单C-扫描件');
const PXW = 1785, PXH = 2526, PT = 3; // A4 = 595×842pt，216dpi

// 页内绘制工具：坐标一律用 pt（与真实打印件一致），由 PT 换算成位图像素
const COMMON = `
const W = ${PXW}, H = ${PXH}, PT = ${PT};
const L = 'px "Microsoft YaHei", sans-serif';
function paper(fill) {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = fill || '#fff'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#000'; g.textBaseline = 'alphabetic';
  return c;
}
// cols: [{ t, x }] 左对齐（x 为左边界）或 [{ t, x, r: true }] 右对齐（x 为右边界）
// 版式坐标一律用 pt（照真实打印件），只有落到 fillText 时才乘 PT 换成位图像素
function table(g, o) {
  const px = v => v * PT, size = o.size || 9.5;
  const setFont = (bold, scale) => { g.font = (bold ? 'bold ' : '') + px(size * (scale || 1)) + L; };
  const put = (t, c, basePt, bold) => {
    setFont(!!bold); g.fillStyle = o.color || '#000';
    const s = t == null ? '' : String(t);
    g.fillText(s, c.r ? px(c.x) - g.measureText(s).width : px(c.x), px(basePt));
  };
  let y = o.top || 80;                                     // 下一个基线（pt）
  if (o.title) {
    setFont(true, 1.75); g.fillStyle = o.color || '#000';
    const w = g.measureText(o.title).width;
    g.fillText(o.title, px((595 - w / PT) / 2), px(y)); y += 26;
  }
  if (o.meta) { for (const m of o.meta) { setFont(false, .95); g.fillStyle = o.color || '#000'; g.fillText(m, px(40), px(y)); y += 14; } y += 6; }
  const rowH = o.rowH || 19, left = px(40), right = px(557);
  const top = y - 11, n = o.rows.length + (o.foot ? 1 : 0);
  if (o.band) { g.fillStyle = o.bandColor || '#e9e9e9'; g.fillRect(left, px(top), right - left, px(13)); }
  const rowBase = i => top + 12 + i * rowH + rowH * .65;   // 第 i 格行的基线（pt）
  for (const c of o.cols) put(c.t, { x: c.x, r: c.r }, top + 10, true);
  o.rows.forEach((r, i) => r.forEach((v, ci) => put(v, o.cols[ci], rowBase(i))));
  if (o.foot) o.foot.forEach((v, ci) => put(v, o.cols[ci], rowBase(o.rows.length) + 1));
  if (o.grid) {
    g.strokeStyle = o.gridColor || '#6f6f6f'; g.lineWidth = Math.max(1, PT * .4);
    const bottomPt = top + 12 + n * rowH;
    g.strokeRect(left, px(top), right - left, px(bottomPt - top));
    g.beginPath();
    for (const vx of o.vlines || []) { g.moveTo(px(vx), px(top)); g.lineTo(px(vx), px(bottomPt)); }
    for (let i = 0; i <= n; i++) { const gy = px(top + 12 + i * rowH); g.moveTo(left, gy); g.lineTo(right, gy); }
    g.stroke();
  }
}
// 平板扫描的脏法：纸色底 + 随机颗粒 + 稀疏斑痕（噪点压到 4 级量化，PNG 才不至于膨胀到几十倍）
function dirty(c, { speck = 1200, grain = 5 } = {}) {
  const g = c.getContext('2d');
  const img = g.getImageData(0, 0, W, H), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = Math.round((Math.random() * 2 - 1) * grain / 4) * 4;
    d[i] += n; d[i + 1] += n; d[i + 2] += n;
  }
  for (let k = 0; k < speck; k++) {
    const p = ((Math.random() * W * H) | 0) * 4, v = Math.random() < .5 ? -48 : 64;
    d[p] += v; d[p + 1] += v; d[p + 2] += v;
  }
  g.putImageData(img, 0, 0);
  for (let i = 0; i < 3; i++) { // 进纸拖痕
    g.fillStyle = 'rgba(120,120,120,.10)';
    g.fillRect(0, (Math.random() * H) | 0, W, 2 + (Math.random() * 3 | 0));
  }
}
const dataUrls = [];
const push = c => dataUrls.push(c.toDataURL('image/png'));
`;

const b = await launch('about:blank');

// —— 案例 1：招商银行流水，打印全网格，两页且第二页重复表头 + 合计行（余额链跨页连续）——
const CMB_COLS = `[
  { t: '交易日期', x: 44 }, { t: '摘要', x: 122 }, { t: '对方户名', x: 190 },
  { t: '支出', x: 392, r: true }, { t: '收入', x: 470, r: true }, { t: '余额', x: 553, r: true },
]`;
const cmb = await (async () => {
  const src = `${COMMON}
{
  const c = paper(); const g = c.getContext('2d');
  table(g, {
    title: '招商银行交易流水', top: 86,
    meta: ['账号：6222 **** **** 5678    户名：张*明    币种：CNY', '查询期间：2026-05-01 至 2026-05-31    打印时间：2026-06-01 09:41:22'],
    cols: ${CMB_COLS}, vlines: [118, 186, 300, 396, 474, 557], band: true, grid: true,
    rows: [
      ['2026-05-04', '代发工资', '某某科技有限公司', '', '3,200.00', '15,680.00'],
      ['2026-05-05', '网上支付', '京东商城', '268.00', '', '15,412.00'],
      ['2026-05-06', '跨行转出', '李*华', '500.00', '', '14,912.00'],
      ['2026-05-08', 'POS消费', '星巴克咖啡', '58.00', '', '14,854.00'],
      ['2026-05-12', '信用卡还款', '招行信用卡中心', '1,200.00', '', '13,654.00'],
      ['2026-05-15', '账户结息', '', '', '52.30', '13,706.30'],
    ],
  });
  push(c);
}
{
  const c = paper(); const g = c.getContext('2d');
  table(g, {
    top: 70, meta: ['招商银行交易流水（续）    第 2 页 共 2 页'],
    cols: ${CMB_COLS}, vlines: [118, 186, 300, 396, 474, 557], band: true, grid: true, foot: [null, '合计', null, '2,841.95', '4,752.30', '14,390.35'],
    rows: [
      ['2026-05-18', '网上支付', '淘宝商城', '89.90', '', '13,616.40'],
      ['2026-05-20', '代扣水电', '国网电力公司', '216.45', '', '13,399.95'],
      ['2026-05-22', '奖金发放', '某某科技有限公司', '', '1,500.00', '14,899.95'],
      ['2026-05-25', 'POS消费', '中国石化', '300.00', '', '14,599.95'],
      ['2026-05-28', '网上支付', '永辉超市', '143.60', '', '14,456.35'],
      ['2026-05-31', '外卖订单', '美团配送', '66.00', '', '14,390.35'],
    ],
  });
  push(c);
}
return dataUrls;`;
  // cdp 的 eval 看到以 ( 开头的源码会自己包一层并调用，所以这里只给箭头函数本体
  return b.eval('() => {' + src + '}');
})();

// —— 案例 2：工行历史明细，纸色底 + 噪点 + 表格线，日期与时间分列（该被合成一列）——
// 字号给到 10pt：8.5pt 在 216dpi 渲染下 OCR 把「交易时间」整格读成乱码，表头定不住
const icbc = await (async () => {
  const src = `${COMMON}
{
  const c = paper('#f5f4f1');
  const g = c.getContext('2d');
  table(g, {
    title: '中国工商银行借记卡账户历史明细', top: 84, size: 10, color: '#111',
    meta: ['卡号：6212 **** **** 3390    账户：张*明    起止：2026-05-01 ~ 2026-05-31'],
    cols: [
      { t: '交易日期', x: 44 }, { t: '交易时间', x: 136 }, { t: '摘要', x: 216 },
      { t: '收/付', x: 340 }, { t: '金额', x: 440, r: true }, { t: '余额', x: 553, r: true },
    ],
    grid: true, gridColor: '#7a7a7a', band: true, bandColor: '#eaeaea', rowH: 19,
    rows: [
      ['2026/05/03', '09:12:33', '工资入账', '收', '3,200.00', '17,680.00'],
      ['2026/05/05', '20:41:07', '网上购物', '付', '268.00', '17,412.00'],
      ['2026/05/09', '12:05:44', '银联快捷支付', '付', '45.00', '17,367.00'],
      ['2026/05/14', '08:30:19', '柜面转账', '付', '1,000.00', '16,367.00'],
      ['2026/05/21', '18:22:56', '扫码收款', '收', '120.00', '16,487.00'],
      ['2026/05/26', '10:00:02', '利息税返', '收', '52.30', '16,539.30'],
    ],
  });
  dirty(c, { speck: 1400, grain: 5 });
  push(c);
}
return dataUrls;`;
  // cdp 的 eval 看到以 ( 开头的源码会自己包一层并调用，所以这里只给箭头函数本体
  return b.eval('() => {' + src + '}');
})();

// —— 案例 3：微信支付账单明细（邮件正文那种表）：没有余额列，方向靠「收/支」两个字 ——
const wx = await (async () => {
  const src = `${COMMON}
{
  const c = paper(); const g = c.getContext('2d');
  table(g, {
    title: '微信支付账单明细', top: 84,
    meta: ['微信昵称：小*    起始：2026-05-01 00:00:00 终止：2026-05-31 23:59:59', '收入笔数：3    支出笔数：5    金额：收入 3,320.00 / 支出 258.60'],
    cols: [
      { t: '交易时间', x: 44 }, { t: '交易对方', x: 172 }, { t: '商品', x: 288 },
      { t: '收/支', x: 402 }, { t: '金额(元)', x: 553, r: true },
    ],
    grid: false, band: false, rowH: 22, size: 10,
    rows: [
      ['2026-05-02 12:14:07', '美团外卖', '外卖订单', '支出', '¥26.50'],
      ['2026-05-03 09:30:11', '某某科技有限公司', '工资', '收入', '¥3,200.00'],
      ['2026-05-07 19:02:45', '京东商城', '数码配件', '支出', '¥128.00'],
      ['2026-05-11 08:15:33', '滴滴出行', '快车费用', '支出', '¥23.10'],
      ['2026-05-16 21:47:02', '张*华', '群收款', '支出', '¥58.00'],
      ['2026-05-19 11:20:58', '永辉超市', '线下门店', '支出', '¥23.00'],
      ['2026-05-24 15:08:40', '李*明', '收到转账', '收入', '¥100.00'],
      ['2026-05-29 20:33:19', '微信红包', '节日红包', '收入', '¥20.00'],
    ],
  });
  push(c);
}
return dataUrls;`;
  // cdp 的 eval 看到以 ( 开头的源码会自己包一层并调用，所以这里只给箭头函数本体
  return b.eval('() => {' + src + '}');
})();

// —— 案例 4：支付宝交易明细：金额自带正负（方向只能按符号判），状态列「交易关闭」该被排除 ——
const ali = await (async () => {
  const src = `${COMMON}
{
  const c = paper(); const g = c.getContext('2d');
  table(g, {
    title: '支付宝交易明细', top: 84,
    meta: ['账号：138****4426    查询区间：2026-05-01 至 2026-05-31    导出时间：2026-06-02'],
    cols: [
      { t: '交易时间', x: 44 }, { t: '交易对方', x: 176 }, { t: '商品说明', x: 300 },
      { t: '金额', x: 452, r: true }, { t: '状态', x: 500 },
    ],
    grid: true, gridColor: '#808080', band: true, rowH: 20, size: 9.5,
    rows: [
      ['2026/05/03 10:22:41', '某某科技有限公司', '工资代发', '+3,200.00', '交易成功'],
      ['2026/05/06 13:05:12', '淘宝网', '数码配件', '-188.00', '交易成功'],
      ['2026/05/09 07:44:03', '菜鸟驿站', '寄件费', '-12.00', '交易成功'],
      ['2026/05/13 18:31:27', '肯德基', '到店消费', '-39.50', '交易成功'],
      ['2026/05/17 22:10:06', '某视频平台', '会员续费', '-25.00', '交易关闭'],
      ['2026/05/23 09:16:44', '王*芳', '转账收款', '+660.00', '交易成功'],
      ['2026/05/27 14:52:38', '大众点评', '团购券', '-96.00', '交易成功'],
      ['2026/05/30 19:40:55', '水电气缴费', '燃气费', '-142.60', '交易成功'],
    ],
  });
  push(c);
}
return dataUrls;`;
  // cdp 的 eval 看到以 ( 开头的源码会自己包一层并调用，所以这里只给箭头函数本体
  return b.eval('() => {' + src + '}');
})();

// —— 打包成图片型 PDF：页尺寸 A4（595×842pt），整页只放一张位图，不留文本层 ——
mkdirSync(OUT, { recursive: true });
const files = [
  ['招商银行交易流水-扫描件.pdf', cmb],
  ['工商银行历史明细-噪点.pdf', icbc],
  ['微信支付账单明细-图片.pdf', wx],
  ['支付宝交易明细-符号金额.pdf', ali],
];
for (const [name, urls] of files) {
  const doc = await PDFDocument.create();
  for (const u of urls) {
    const page = doc.addPage([595, 842]);
    page.drawImage(await doc.embedPng(Buffer.from(u.split(',')[1], 'base64')), { x: 0, y: 0, width: 595, height: 842 });
  }
  writeFileSync(join(OUT, name), await doc.save());
  console.log(`${name}：${urls.length} 页`);
}
b.close();
console.log(`扫描件案例已生成：${OUT}`);
