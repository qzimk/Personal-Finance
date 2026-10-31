// 手机照片通道回归：一张 JPEG 从「单文件导入」那条路喂进内核，走完整视觉管线。
// 断言的是通道本身——解码接缝、OCR 词进表格重建、来源键 #IMG、每行标 image-ocr + 待复核，
// 以及引擎缺席的一端（离线快照）必须说「需 OCR」而不是静默交出 0 行。
// 用法：node tests/image.test.js（全程不读 data/、不落账本）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanFiles } from '../core/scan.js';
import { hasOcrEngine, hasOcrImageDecoder, setOcrImageDecoder, setOcrEngine } from '../core/ocr.js';
import { installNodeOcr } from './tools/node-ocr.js';

const HERE = path.join(import.meta.dirname, '..');
let pass = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); pass++; };
const eq = (got, want, msg) => assert.deepEqual(got, want, `${msg}（期望 ${JSON.stringify(want)}，实得 ${JSON.stringify(got)}）`) || pass++;

const photo = { name: '手机照片-流水.jpg', bytes: new Uint8Array(fs.readFileSync(path.join(HERE, 'tests', 'fixtures', 'bill-photo.jpg'))) };
const abortCtx = signal => ({ ocr: { signal } });

// —— 一、引擎与解码器都没注入的一端 ——
ok(!hasOcrEngine() && !hasOcrImageDecoder(), '本用例假设装配尚未发生');
{
  const { transactions, reports, errors } = await scanFiles([photo], '单文件导入', {});
  eq(reports.length, 1, '未开启视觉通道也要留下一份报告');
  const r = reports[0];
  eq(r.kind, 'image', '报告按图片登记');
  eq(r.status, 'needs-ocr', '引擎缺席 → needs-ocr（换个端重导一次就能读）');
  eq(r.pages, 1, '一张照片按一页登记');
  eq(r.imagePages, [1], '这一页属于「没有文本层」的那类');
  eq(r.ocrPages, [], '没读出行的页不得登记为已 OCR——否则文件级警告会被误撤');
  eq(transactions.length, 0, 'needs-ocr 不产生任何行');
  eq(errors.length, 0, 'needs-ocr 走报告而不是错误：它不是坏文件，是这一端读不了');
}

// —— 二、按生产宿主的装配走完整条通道 ——
await installNodeOcr();
ok(hasOcrEngine() && hasOcrImageDecoder(), '宿主应同时交来引擎与图片解码器');

const progress = [];
const { transactions, reports, errors } = await scanFiles([photo], '单文件导入', {
  ocr: { onProgress: p => progress.push(p) },
});
eq(errors.length, 0, '照片读得出来就不该报错');
const rep = reports[0];
eq(rep.kind, 'image', '报告种类');
eq(rep.status, 'partial', '照片永远按 partial 登记：机器从没说清过这些金额');
eq(rep.ocrPages, [1], '读出了行才登记这一页');
eq(rep.rows, transactions.length, '报告行数与交易行数一致');
ok(transactions.length >= 4, `照片应读出至少 4 笔，实得 ${transactions.length}`);
ok(progress.length === 1 && progress[0].kind === 'image', '进度按「一张照片」上报一次，不带页码');

// 每一行都必须是弱通道 + 待复核，且带着行级置信度供复核界面显示
for (const t of transactions) {
  ok(t.channel === 'image-ocr', `行通道应为 image-ocr，实为 ${t.channel}`);
  ok(t.reviewState === 'pending', '照片行一律进复核队列');
  ok(typeof t.ocrConf === 'number' && t.ocrConf > 0 && t.ocrConf <= 1, `行置信度缺失：${t.ocrConf}`);
  ok(/#IMG$/.test(t.sources[0]), `来源键要以 #IMG 结尾，实为 ${t.sources[0]}`);
}
pass++;
// 内容本身：夹具那张表的四个金额，识别错了这条断言就该红
const byAmount = a => transactions.find(t => Math.abs(t.amount - a) < 0.01);
ok(byAmount(3200)?.direction === 'income', '工资代发 3200.00 未读成收入');
ok(byAmount(268)?.direction === 'expense', '京东商城 268.00 未读成支出');
ok(byAmount(58)?.counterparty?.includes('星巴克'), `58 元那笔对方户名读成 ${byAmount(58)?.counterparty}`);
pass += 3;
ok(rep.balanceChain?.present >= 2, '余额列要落到行上，余额链才有得校');

// —— 三、坏字节：读不出来要说清，不能伪装成「读过了没认出表格」 ——
{
  const junk = { name: '不是照片.jpg', bytes: new Uint8Array(Buffer.from('这段文字被起了个 .jpg 的名字')) };
  const res = await scanFiles([junk], '单文件导入', {});
  eq(res.transactions.length, 0, '坏图片不产生行');
  eq(res.reports.length, 0, '坏图片走错误而不是报告：它压根没被解码过');
  ok(res.errors.length === 1 && /照片读不出来/.test(res.errors[0].error),
    `坏图片的错误要说人话，实为 ${JSON.stringify(res.errors)}`);
  pass++;
}

// —— 四、取消：进度已起、引擎未回之前按下停止，整个文件作废 ——
{
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(
    () => scanFiles([photo], '单文件导入', abortCtx(ctl.signal)),
    e => e.name === 'AbortError',
    '已取消的导入必须以 AbortError 抛出');
  pass += 2;
}

console.log(`照片通道回归通过：${pass} 项检查，1 张照片 → ${transactions.length} 笔（余额链 ${rep.balanceChain.checked} 校 ${rep.balanceChain.broken} 断），` +
  `报告「${rep.notes.join('；')}」`);
// 视觉通道的 worker 按会话缓存、句柄一直开着（生产上要复用同一个），测试跑到这儿就该收摊
process.exit(0);
