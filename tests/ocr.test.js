// OCR 引擎冒烟：注入真实 tesseract.js（Node 端 npm 构建，语言包用仓库内 vendored 目录，离线可跑），
// 识别账单夹具图，断言关键单元格文字与词级置信度/坐标存在——后者是阶段 1 表格重建的原料。
// 引擎接线走 core/ocr.js 的注入接缝，不绕过内核。
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { createWorker } from 'tesseract.js';
import { setOcrEngine, createOcrWorker, hasOcrEngine } from '../core/ocr.js';
import { parseAmount } from '../core/normalize.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const LANG_DIR = join(HERE, '..', 'public', 'vendor', 'tesseract', 'tessdata');

setOcrEngine(async ({ langs = 'chi_sim+eng' } = {}) => createWorker(langs, 1, {
  langPath: LANG_DIR,
  cachePath: join(HERE, '..', 'node_modules', '.cache', 'tesseract'),
}));

const flattenWords = data => (data.blocks || []).flatMap(b => b.paragraphs)
  .flatMap(p => p.lines).flatMap(l => l.words);

const t0 = Date.now();
assert.ok(hasOcrEngine(), '注入后引擎工厂应当存在');
const worker = await createOcrWorker({});
let pass = 0;
try {
  const png = readFileSync(join(HERE, 'fixtures', 'bill-ocr.png'));
  const { data } = await worker.recognize(png, {}, { blocks: true });
  const words = flattenWords(data);
  const flat = (data.text || '').replace(/\s+/g, '');

  const mustHave = ['京东商城', '星巴克咖啡', '工资代发', '8926.30'];
  const missing = mustHave.filter(s => !flat.replace(/,/g, '').includes(s) && !flat.includes(s));
  assert.equal(missing.length, 0, `识别结果缺少关键内容：${missing.join(' / ')}\n---\n${data.text}`);
  pass++;
  assert.ok(words.length >= 30, `词数量异常：${words.length}`);
  pass++;
  assert.ok(words.every(w => typeof w.confidence === 'number' && w.confidence >= 0 && w.confidence <= 100
    && w.bbox && w.bbox.x0 < w.bbox.x1 && w.bbox.y0 < w.bbox.y1), '词级置信度/坐标不完整');
  pass++;
  const avg = words.reduce((n, w) => n + w.confidence, 0) / words.length;
  assert.ok(avg >= 60, `平均置信度过低：${avg.toFixed(1)}`);
  pass++;
  // 视觉通道里「¥」常被读成 # ~ ¬ 之类杂字符，卡在数字前不能把整行金额判死：
  // 微信/支付宝那种符号金额表的扫描件几乎必踩
  assert.equal(parseAmount('#26.50'), 26.5);
  assert.equal(parseAmount('~3,200.00'), 3200);
  assert.equal(parseAmount('-188.00'), -188);
  assert.equal(parseAmount('#'), null);
  pass++;
  console.log(`OCR 冒烟通过：${words.length} 个词，平均置信度 ${avg.toFixed(1)}，` +
    `耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
} finally {
  await worker.terminate();
}
console.log(`OCR 引擎冒烟通过（${pass}/5 项）。`);
