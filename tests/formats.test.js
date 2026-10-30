// 格式覆盖回归测试：把没测过的摄取格式各喂一份真实结构的账单给内核，验证字段语义与错误路径。
// 夹具全部在内存里构造；PDF 写入系统临时目录（需要真实中文字体）。整个过程不读 data/、不碰 data/state.json。
// 用法：node tests/formats.test.js
import os from 'os';
import fs from 'fs';
import path from 'path';
import * as XLSXns from 'xlsx';
import { zipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { scanFiles, setUnrarWasm, setCMapUrl } from '../core/scan.js';
import { dedupMerge } from '../core/dedup.js';
import { makePdf } from '../samples/make-pdf-sample.js';
import { installNodeOcr } from './tools/node-ocr.js';
import * as F from './format-fixtures.js';

const XLSX = XLSXns.default ?? XLSXns;
const ROOT = path.join(import.meta.dirname, '..');

// 内核需要的二进制资源与 Node 宿主同源：rar 解压器 + pdf.js 的 CJK cmaps
setUnrarWasm(new Uint8Array(fs.readFileSync(path.join(ROOT, 'node_modules', 'node-unrar-js', 'dist', 'js', 'unrar.wasm'))));
setCMapUrl(path.join(ROOT, 'node_modules', 'pdfjs-dist', 'cmaps') + '/');
// 视觉通道引擎与渲染器：与生产宿主同源。注入后扫描件夹具走完整条 OCR 管线
await installNodeOcr(ROOT);

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}
function eq(name, got, want) { return ok(name, JSON.stringify(got) === JSON.stringify(want), { got, want }); }

// 按来源文件根名分组（#OFX / #camt / #XML / #PDF / #工作表 都归到同一个文件下）
function group(transactions) {
  const m = new Map();
  for (const t of transactions) {
    const root = t.sources[0].split('#')[0];
    if (!m.has(root)) m.set(root, []);
    m.get(root).push(t);
  }
  return m;
}
const key = list => list.map(t => `${t.day}|${t.amount}|${t.direction}|${t.counterparty}`).join(' ');

// —— 夹具 ——
const ofxBytes = F.gbk(F.ofxSgml(F.OFX_ROWS));
const ofxGrown = F.gbk(F.ofxSgml(F.OFX_ROWS_GROWN));
const gbkCsvBytes = F.gbk(F.gbkCsvText());
const sheetBuf = bt => F.u8(XLSX.write(F.sheetWorkbook({ cover: true }), { bookType: bt, type: 'buffer' }));

const units = [
  { name: 'bank.ofx', bytes: ofxBytes },
  { name: 'grown.ofx', bytes: ofxGrown },
  { name: 'card.qfx', bytes: F.utf8(F.qfxXml(F.QFX_ROWS)) },
  { name: 'eu.ofx', bytes: F.latin1(F.ofxLatin1()) },
  { name: 'camt053.xml', bytes: F.utf8(F.camt053()) },
  { name: 'custom.xml', bytes: F.utf8(F.genericXml()) },
  { name: 'manifest.xml', bytes: F.utf8(F.notAStatementXml()) },
  { name: 'ledger.tsv', bytes: F.utf8(F.tsvText()) },
  { name: 'ledger-gbk.csv', bytes: gbkCsvBytes },
  { name: 'bank.xls', bytes: sheetBuf('xls') },
  { name: 'bank.xlsm', bytes: sheetBuf('xlsm') },
  { name: 'bank.ods', bytes: sheetBuf('ods') },
  { name: 'fake.xls', bytes: F.utf8(F.HTML_FAKE_XLS) },
  { name: 'nested.zip', bytes: F.archiveOfxAndCsv(ofxBytes, gbkCsvBytes) },
  { name: 'broken.rar', bytes: F.fakeRar() },
  { name: 'garbage.ofx', bytes: F.utf8('这不是 OFX 文件') },
];

// PDF 样本依赖系统中文字体，缺字体时跳过而不是谎报通过
const pdfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-formats-'));
let pdfUnits = [];
try {
  const made = await makePdf(pdfDir);
  pdfUnits = [
    { name: '流水.pdf', bytes: new Uint8Array(fs.readFileSync(made)) },
    { name: '扫描件.pdf', bytes: F.u8(await imageOnlyPdf()) },
    { name: '账单扫描.pdf', bytes: F.u8(await scannedBillPdf()) },
  ];
} catch (e) {
  console.log(`跳过 PDF 用例（${e.message}）`);
}
units.push(...pdfUnits);

// 只有一张满页图片、没有文本层的 PDF：OCR 未注入时必须被登记为 needs-ocr 的那一类
async function imageOnlyPdf() {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 595, height: 842 });
  return await doc.save();
}

// 真实账单扫描件：把 OCR 位图夹具（tests/ocr.test.js 验证过引擎能读出它）整页嵌入 PDF。
// 余额链在夹具里是自洽的：9200 → -268 → +52.30 → -58 → 8926.30
async function scannedBillPdf() {
  const png = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'bill-ocr.png'));
  const doc = await PDFDocument.create();
  const page = doc.addPage([1000, 620]);
  page.drawImage(await doc.embedPng(png), { x: 0, y: 0, width: 1000, height: 620 });
  return await doc.save();
}

const res = await scanFiles(units, 'tests/formats');
const by = group(res.transactions);
const errFiles = res.errors.map(e => e.file);
const at = name => (by.get(name) || []);
const pick = (name, txid) => at(name).find(t => t.txid === txid);
const byParty = (name, party) => at(name).find(t => t.counterparty === party);

// —— 1. OFX（SGML 省略闭合标签 + GBK 中文）——
eq('OFX 行数（含 LEDGERBAL 也不该多出一行）', at('bank.ofx').length, 4);
const debit = pick('bank.ofx', 'OFX-001');
ok('OFX：TRNTYPE=DEBIT 且金额为正也判支出', debit && debit.direction === 'expense' && debit.amount === 18.5, debit && { dir: debit.direction, amt: debit.amount });
ok('OFX：CREDIT 判收入', pick('bank.ofx', 'OFX-002')?.direction === 'income');
ok('OFX：XFER 判不计（账户内转账）', pick('bank.ofx', 'OFX-003')?.direction === 'neutral');
const dd = pick('bank.ofx', 'OFX-004');
ok('OFX：负金额被取绝对值、方向仍由 TRNTYPE 决定', dd && dd.amount === 99.9 && dd.direction === 'expense');
ok('OFX：GBK 中文商户名解出来没乱码', debit?.counterparty === '星巴克咖啡' && !/[□\uFFFD]/.test(debit?.counterparty || ''), debit?.counterparty);
ok('OFX：MEMO 与 NAME 不同时才当描述', debit?.description === '餐饮' && pick('bank.ofx', 'OFX-003')?.description === '');
ok('OFX：账号进 account、开户行/币种/类型进 extra',
  debit?.account === '6222000012345678' && debit.extra.OFX开户行 === '0308' && debit.extra.OFX币种 === '156' && debit.extra.OFX类型 === 'DEBIT',
  debit && { acct: debit.account, extra: debit.extra });
ok('OFX：时间戳按墙上时间解析并保留时分秒', debit?.day === '2026-05-02' && debit.hasTime === true);
ok('OFX：来源标记 #OFX 且通道为无损', debit?.sources[0] === 'bank.ofx#OFX' && debit.channel === 'lossless');

// rawId 用 FITID 当行标识：银行把新交易插在顶部后，老交易的 rawId 不能变
// （编辑覆盖层与解去重都按 rawId 寻址，变了就等于用户手工的合并/编辑全丢）
const sameName = await scanFiles([{ name: 'bank.ofx', bytes: ofxGrown }], 'tests/formats');
const idsBefore = at('bank.ofx').map(t => t.rawId);
const idsAfter = sameName.transactions.map(t => t.rawId);
eq('OFX：文件顶部追加新交易后，老 rawId 全部保持不变',
  idsBefore.filter(id => idsAfter.includes(id)).length, idsBefore.length);
ok('OFX：新交易确实让文件多了一行', at('bank.ofx').length === 4 && sameName.transactions.length === 5);

// CP1252 的 0x80-0x9F：WHATWG 把 windows-1252 实现成 ISO-8859-1，内核自己补了表
const eu = at('eu.ofx')[0] || {};
ok('OFX：CHARSET:1252 的 €/’ 补表生效，不留 C1 控制字符',
  eu.counterparty === 'Café D’Ambrosio €12' && !/[\u0080-\u009f]/.test(eu.counterparty), eu.counterparty);

// —— 2. QFX（OFX 2.x 的 XML 写法 + 信用卡账户）——
eq('QFX 行数', at('card.qfx').length, 3);
ok('QFX：INT 判收入、FEE 判支出', pick('card.qfx', 'QFX-001')?.direction === 'income' && pick('card.qfx', 'QFX-002')?.direction === 'expense');
const qpos = pick('card.qfx', 'QFX-003');
ok('QFX：未知 TRNTYPE(POS) 回落到金额符号判方向', qpos && qpos.direction === 'expense' && qpos.amount === 268);
ok('QFX：CCACCTFROM 的卡号作为账户', qpos?.account === '4111111111111111');

// —— 3. camt.052/053 银行对账单报文 ——
eq('camt 行数（BtchNtry 只是汇总，不能再算一笔）', at('camt053.xml').length, 3);
const c1 = pick('camt053.xml', 'CAMT-001');
ok('camt：CdtDbtInd=DBIT 判支出', c1 && c1.direction === 'expense' && c1.amount === 268);
ok('camt：支出取收款人 Cdtr 作对方', c1?.counterparty === '京东商城');
ok('camt：收入取付款人 Dbtr 作对方', pick('camt053.xml', 'CAMT-002')?.counterparty === '某某科技有限公司');
ok('camt：Ccy 记入 extra 币种', c1?.extra.币种 === 'CNY');
ok('camt：Acct/Id/Othr/Id 作为账号', c1?.account === 'DE44123456780001950050');
ok('camt：NtryRef/AcctSvcrRef 作为交易号', c1?.txid === 'CAMT-001' && pick('camt053.xml', 'CAMT-003')?.txid === 'CAMT-003');
const c3 = pick('camt053.xml', 'CAMT-003');
ok('camt：缺 CdtDbtInd 时按金额符号判方向', c3 && c3.direction === 'expense' && c3.amount === 18.5);
ok('camt：BookgDt 里的日期被深度取出', c1?.day === '2026-05-05');

// —— 4. 通用 XML（各记账软件自定义导出）——
// 这套导出没有交易号标签，自定义主键「自定义编码」落在 extra 里，所以按商户定位
eq('通用 XML 行数', at('custom.xml').length, 4);
const g1 = byParty('custom.xml', '星巴克咖啡');
ok('通用 XML：中文标签映射到标准字段', g1 && g1.direction === 'expense' && g1.category === '餐饮' && g1.amount === 18.5, g1);
ok('通用 XML：只有收入金额列也能定方向', byParty('custom.xml', '某某科技有限公司')?.direction === 'income');
ok('通用 XML：无方向列时按金额符号回落', byParty('custom.xml', '全家便利店')?.direction === 'expense');
ok('通用 XML：未识别的标签留在 extra 供自定义去重', g1?.extra.自定义编码 === 'GEN-001' && g1.extra.acct === '6222000012345678', g1 && g1.extra);
ok('通用 XML：状态含「关闭」被标记为排除', byParty('custom.xml', '已取消的订单')?.excluded === true);

// —— 5. 表格族 ——
// 说明：.xls 由 SheetJS 写出真实 BIFF8（复合文档头 d0cf11e0）、.ods/.xlsm 同理，
// 属于「自己写自己读」的往返验证；真机 LibreOffice/Excel 产物仍需人工抽查。
for (const [file, want] of [['ledger.tsv', 3], ['bank.xls', 3], ['bank.xlsm', 3], ['bank.ods', 3]]) {
  eq(`${file} 行数`, at(file).length, want);
}
ok('TSV 用制表符自动分列并按表头映射', key(at('ledger.tsv')) === key(at('bank.xls')));
ok('XLS/XLSM/ODS 三种容器解析结果一致',
  key(at('bank.xls')) === key(at('bank.xlsm')) && key(at('bank.xlsm')) === key(at('bank.ods')),
  [key(at('bank.xls')), key(at('bank.xlsm')), key(at('bank.ods'))]);
ok('工作簿里的封面页（无日期金额表头）被跳过', at('bank.xls').every(t => t.sources[0].endsWith('#明细')));
ok('表格：负金额配「支」字方向列，取绝对值后仍是支出',
  byParty('ledger.tsv', '全家便利店')?.amount === 45 && byParty('bank.ods', '全家便利店')?.direction === 'expense');
ok('GBK 编码的 CSV 落到 GBK 兜底解码', at('ledger-gbk.csv').length === 2 && at('ledger-gbk.csv')[0].counterparty === '星巴克咖啡', at('ledger-gbk.csv')[0]?.counterparty);
ok('扩展名骗人的 HTML「xls」被嗅探出来', at('fake.xls').length === 2 && at('fake.xls')[1].amount === 3200);

// —— 6. 压缩包里的非表格格式 ——
eq('外层 zip 里的 OFX 行数', at('nested.zip!bank.ofx').length, 4);
eq('嵌套 zip 里的 CSV 行数', at('nested.zip!backup-2026.zip!legacy-bank.csv').length, 2);
ok('压缩包条目名用 父!子 逐级拼接', at('nested.zip!bank.ofx')[0].sources[0] === 'nested.zip!bank.ofx#OFX');

// 同一份字节从两个入口进来必须得到同一批 contentKey——否则重复导入会被算两次
const dup = await scanFiles([
  { name: 'bank.ofx', bytes: ofxBytes },
  { name: 'backup.zip', bytes: F.u8(zipSync({ 'bank.ofx': ofxBytes })) },
], 'tests/formats');
const dupKeys = [...new Set(dup.transactions.map(t => t.contentKey))];
eq('目录与压缩包两个入口的 contentKey 数量', dupKeys.length, 4);
eq('按内置键去重后合并成 4 笔视图', dedupMerge(dup.transactions, { useBuiltin: true, rules: [], unmerged: [] }).length, 4);

// —— 7. 错误路径：坏文件只登记，不许让整次扫描崩掉 ——
ok('坏 OFX 报「未找到 <OFX> 正文」', res.errors.some(e => e.file === 'garbage.ofx' && /未找到 <OFX> 正文/.test(e.error)), res.errors);
ok('非账单 XML 报「未识别到交易记录」', res.errors.some(e => e.file === 'manifest.xml' && /未识别到交易记录/.test(e.error)));
ok('假 RAR 报解压失败而不是抛异常', res.errors.some(e => e.file === 'broken.rar' && /压缩包解压失败/.test(e.error)));
ok('坏文件不影响其余格式被解析', at('bank.ofx').length === 4 && at('camt053.xml').length === 3);

// —— 8. PDF 文本层与视觉通道 ——
if (pdfUnits.length) {
  const rep = res.reports.find(r => r.file === '流水.pdf');
  eq('PDF 行数', at('流水.pdf').length, 5);
  ok('PDF：跨页重复表头与合计行被剔除', rep && rep.noiseRows >= 2 && rep.rows === 5, rep && { noiseRows: rep.noiseRows, rows: rep.rows });
  ok('PDF：日期列与时间列合并后仍保留时分秒', at('流水.pdf').every(t => t.hasTime) && at('流水.pdf')[0].day === '2026-05-02');
  ok('PDF：文本行走 pdf-text 通道', at('流水.pdf').filter(t => t.channel === 'pdf-text').length, 5);
  ok('PDF：收/付列决定收支方向、摘要与对方分列',
    byParty('流水.pdf', '某某科技有限公司')?.direction === 'income'
    && byParty('流水.pdf', '京东商城')?.direction === 'expense'
    && byParty('流水.pdf', '京东商城')?.description === '网络购物');
  eq('PDF：报告状态 partial（两页文本 + 一页图片）', rep?.status, 'partial');
  eq('PDF：图片页页号被登记', rep?.imagePages, [3]);
  eq('PDF：图片页也走了视觉通道', rep?.ocrPages, [3]);
  eq('PDF：余额链检出 1 处断裂', rep?.balanceChain, { checked: 4, broken: 1, present: 5 });
  const broken = at('流水.pdf').find(t => t.balanceOk === false);
  ok('PDF：断裂行给出应有余额', broken && broken.balance === 7831.1 && broken.balanceExpected === 7832.1, broken && { bal: broken.balance, exp: broken.balanceExpected });
  ok('PDF：备注写明图片页与余额链校验', (rep?.notes || []).some(n => /页无文本层/.test(n)) && (rep?.notes || []).some(n => /余额链/.test(n)));
  eq('PDF：非表格来源也进 report 的 notes 汇总', res.reports.filter(r => r.kind === 'pdf').length, 3);

  // —— 8b. 整页扫描件走视觉通道 ——
  const ocrRep = res.reports.find(r => r.file === '账单扫描.pdf');
  eq('OCR：整页扫描件解析出行数', at('账单扫描.pdf').length, 4);
  ok('OCR：全部行标记 pdf-ocr + 待复核 + 带置信度',
    at('账单扫描.pdf').every(t => t.channel === 'pdf-ocr' && t.reviewState === 'pending' && t.ocrConf > 0.5 && t.ocrConf <= 1),
    at('账单扫描.pdf').map(t => ({ ch: t.channel, rev: t.reviewState, conf: t.ocrConf })));
  ok('OCR：收入行读对（工资 3200 入账）', byParty('账单扫描.pdf', '某某科技有限公司')?.direction === 'income' && byParty('账单扫描.pdf', '某某科技有限公司')?.amount === 3200);
  ok('OCR：支出行读对（京东 268 / 摘要分列）', byParty('账单扫描.pdf', '京东商城')?.direction === 'expense' && byParty('账单扫描.pdf', '京东商城')?.description === '网络购物');
  ok('OCR：无对方的结息行读对', at('账单扫描.pdf').some(t => t.description === '结息' && t.amount === 52.3 && t.direction === 'income'));
  eq('OCR：余额链三处校验全部通过', ocrRep?.balanceChain, { checked: 3, broken: 0, present: 4 });
  eq('OCR：状态 partial 且 OCR 页号登记', [ocrRep?.status, ocrRep?.ocrPages], ['partial', [1]]);

  // —— 8c. 空白图片页：OCR 跑了但认不出表格 ——
  const scan = res.reports.find(r => r.file === '扫描件.pdf');
  eq('空白图片页 OCR 后状态为 unrecognized', scan?.status, 'unrecognized');
  eq('空白图片页不产生交易行', at('扫描件.pdf').length, 0);
  ok('OCR 认不出表格时登记错误', errFiles.includes('扫描件.pdf'), errFiles);
  ok('只有 PDF 才有解析报告', res.reports.every(r => r.kind === 'pdf'));
}

fs.rmSync(pdfDir, { recursive: true, force: true });

const total = res.transactions.length;
if (fails.length) {
  console.error(`格式覆盖失败 ${fails.length} 项（共 ${pass + fails.length} 项检查，${total} 笔交易 / ${res.files} 个文件 / ${res.errors.length} 条错误登记）:`);
  for (const f of fails) console.error(' -', f);
  process.exit(1);
}
console.log(`格式覆盖通过：${pass} 项检查，${res.files} 个文件 → ${total} 笔原始交易，` +
  `覆盖 OFX/QFX/camt XML/通用 XML/TSV/XLS/XLSM/ODS/GBK CSV/HTML 伪装/嵌套压缩包/PDF（文本层 + OCR 视觉通道）与坏文件错误路径。`);
// 显式退出：OCR worker（worker_threads）不会自己退，不 exit 会吊住 npm test
process.exit(fails.length ? 1 : 0);
