// 手机照片导入的界面回归（自起自停，一次性数据目录，绝不碰 data/state.json）：
// 照片在真实页面里要被说成「一张照片」而不是「1 页，其中文本层 0 页」——
// 措辞表面（入口、警告名单、徽标提示、导出首行）全部按 kind 分流，判据仍在内核那份 reportViews 里。
// 用法：node tests/tools/photo-ui.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';
import { makeTransaction } from '../../core/normalize.js';
// 盘上到底存了什么：走宿主同一份增量账本拼装规则（见 core/ledger.js）
import { readLedgerSync } from '../../hosts/node.js';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8339;
const ORIGIN = `http://localhost:${PORT}`;

// 一张照片读出的两行（一行余额链断）+ 一行无损账单
const photoRow = (index, amount, over = {}) => Object.assign(makeTransaction({
  source: '账单照片.jpg#IMG', unitKey: 'photo-1', index,
  date: new Date('2026-05-26T10:00:00'), amount, direction: 'expense',
  counterparty: '灰底商户', description: '扫码付款', account: '招行储蓄卡',
  balance: 9000, ocrConf: 0.68, reviewState: 'pending', channel: 'image-ocr',
}), { balanceOk: true }, over);

const rows = [
  photoRow(1, 268.00, { balanceOk: false }),
  photoRow(9, 58.00),
  makeTransaction({
    source: '支付宝交易明细.csv', unitKey: 'csv-1', index: 4,
    date: new Date('2026-05-27T09:00:00'), amount: 120, direction: 'income',
    counterparty: '工资代发', txid: 'PAY-1',
  }),
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-photo-ui-'));
fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify({
  folders: [], scanned: rows, rawCount: rows.length, files: 2,
  fileReports: [
    { kind: 'image', file: '账单照片.jpg', pages: 1, textPages: 0, imagePages: [1],
      garbledPages: [], ocrPages: [1], rows: 2, status: 'partial',
      notes: ['照片经 OCR 视觉通道识别（金额请复核）'] },
    { kind: 'csv', file: '支付宝交易明细.csv', pages: 0, textPages: 0, imagePages: [],
      garbledPages: [], ocrPages: [], rows: 1, status: 'full', notes: [] },
  ],
  scannedAt: '2026-05-28T00:00:00.000Z',
}));
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };
const readState = () => readLedgerSync(tmp);

// 与 review-ui 同一组的三个表面 + 照片特有的那一行 meta
const warnSurface = () => ({
  hidden: document.querySelector('#parseWarn').classList.contains('hidden'),
  badge: document.querySelector('#parseWarn').textContent,
  title: document.querySelector('#parseWarn').title,
  head: (document.querySelector('#importStatus .import-status-head') || {}).textContent || '',
  foot: (document.querySelector('#importStatus .import-status-foot') || {}).textContent || '',
  items: [...document.querySelectorAll('#importStatus .import-item')].map(el => ({
    name: el.querySelector('.fname').textContent,
    label: el.querySelector('em').textContent,
    meta: (el.querySelector('.import-item-meta') || {}).textContent || '',
    notes: [...el.querySelectorAll('.import-item-note')].map(n => n.textContent),
  })),
});
const entry = () => ({
  btn: document.querySelector('#btnImportFile').textContent,
  accept: (document.querySelector('#billFileInput').getAttribute('accept') || ''),
  hint: document.querySelector('#importCapabilityHint').textContent,
});

let b;
let at = '启动';
const step = m => { at = m; };
try {
  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);

  step('1. 入口把照片说在明面上');
  const e1 = await b.eval(entry);
  check('导入按钮写明「或照片」', e1.btn === '选择账单文件或照片…', e1.btn);
  check('网页选择器的 accept 收三种图片扩展名',
    ['jpg', 'jpeg', 'png'].every(x => e1.accept.split(',').includes('.' + x)), e1.accept);
  check('能力提示只在带文件选择器的一端提照片，别处不说空话',
    (await b.eval(() => document.querySelector('#btnImportFile').disabled))
      ? !/照片/.test(e1.hint)
      : /照片走单个导入/.test(e1.hint) && /文件夹扫描不收/.test(e1.hint), e1.hint);

  step('2. 警告名单按「张」说这张照片');
  const w1 = await b.eval(warnSurface);
  check('队列非空时顶栏挂着「1 个文件待复核」', !w1.hidden && w1.badge === '⚠ 1 个文件待复核', w1);
  check('名单里只有照片那份，无损 CSV 不进', w1.items.length === 1 && w1.items[0].name === '账单照片.jpg', w1.items);
  check('照片的措辞是「照片 1 张」，不套页词汇',
    w1.items[0].meta === '照片 1 张，已由本机 OCR 读出' && !/页/.test(w1.items[0].meta), w1.items[0].meta);
  check('照片的标签说待复核几笔', w1.items[0].label === '待复核（2 笔）', w1.items[0].label);
  check('内核备注原样透出', w1.items[0].notes.join().includes('照片经 OCR 视觉通道识别'), w1.items[0].notes);
  check('徽标悬停列出照片文件', w1.title.includes('账单照片.jpg'), w1.title);
  check('foot 提示逐笔核对，不说「图片页」',
    /请在明细中逐笔核对/.test(w1.foot) && !/图片页/.test(w1.foot), w1.foot);

  step('3. CSV 注意行说「照片」，不说页');
  const csv1 = await fetch(`${ORIGIN}/api/export.csv`).then(r => r.text());
  check('导出首行：照片按张标注还等复核',
    /账单照片\.jpg（照片，2 笔待复核）/.test(csv1) && !/页中\d+页文本层/.test(csv1), csv1.split('\n')[0]);

  step('4. 逐笔核对完，警告要有正面证据才退场');
  await b.eval(() => { document.querySelector('#grid .sel-all').click(); return true; });
  // 全选把无损 CSV 行也带上，确认动作只落在机器没把握的两行照片上
  await b.waitFor(() => /已选\s*3/.test(document.querySelector('#grid .table-bar').textContent), 10000);
  await b.eval(() => { document.querySelector('#grid [data-act="review"]').click(); return true; });
  await b.waitFor(() => document.querySelector('#reviewPendingCount').textContent === '0', 10000);
  const w2 = await b.eval(warnSurface);
  check('照片行全部核对后角标收起', w2.hidden === true, w2);
  check('账户设置改口：那张照片已全部人工核对', w2.items.length === 0
    || (w2.items[0].label === 'OCR 视觉通道 · 已全部人工核对'), w2.items);
  const csv2 = await fetch(`${ORIGIN}/api/export.csv`).then(r => r.text());
  check('导出头不再挂不完整数据', !/注意：以下/.test(csv2), csv2.split('\n')[0]);
  const disk = readState();
  check('照片行的确认按 rawId 落盘', Object.keys(disk.reviews).length === 2
    && disk.scanned.filter(t => t.channel === 'image-ocr').every(t => t.reviewState === 'pending'), disk.reviews);
  step('5. Express 端：选一个文件就真的导进来了');
  // 这一端以前 caps.filePick=false，按钮整个禁用、服务端也没有导入接口。现在两端同一条路：
  // 浏览器给文件选择器，字节走 POST /api/imports，解析在内核里做，结果落 state.imports。
  // 这里用 CDP 直接把文件塞进 <input type=file>，走的就是用户选文件之后那条真实的 onchange 路
  const entryNow = await b.eval(() => ({
    disabled: document.querySelector('#btnImportFile').disabled,
    accept: document.querySelector('#billFileInput').getAttribute('accept'),
  }));
  check('Express 端导入按钮可用（caps.filePick 已打开）', entryNow.disabled === false, entryNow);
  const csvPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-src-')), '网页导入.csv');
  fs.writeFileSync(csvPath, '日期,金额,收支,交易对方\n2026-06-01,88.80,支出,网页导入商户\n');
  const beforeBytes = fs.readFileSync(csvPath);
  const doc = await b.send('DOM.getDocument');
  const input = await b.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#billFileInput' });
  await b.send('DOM.setFileInputFiles', { files: [csvPath], nodeId: input.nodeId });
  const imported = await b
    .waitFor(`() => {
      const box = document.querySelector('#importStatus');
      return /网页导入\\.csv/.test(box.textContent) && {
        list: box.textContent,
        revoke: !!box.querySelector('[data-revoke]'),
      };
    }`, 30000)
    .catch(e => ({ err: e.message }));
  check('导入后清单里有这一次导入，并带撤销入口',
    !imported.err && /已单独导入的文件/.test(imported.list) && imported.revoke === true, imported);
  const disk5 = readState();
  check('导入结果落在 state.imports 里（与桌面壳同一份）',
    (disk5.imports || []).length === 1 && (disk5.imports[0].names || []).includes('网页导入.csv'), disk5.imports);
  check('导入的原始文件只读：内容一个字节都没变', fs.readFileSync(csvPath).equals(beforeBytes));
} catch (e) {
  let dump = null;
  if (b) {
    try {
      dump = await b.eval(() => ({
        entry: {
          btn: document.querySelector('#btnImportFile')?.textContent,
          hint: document.querySelector('#importCapabilityHint')?.textContent,
        },
        warn: {
          hidden: document.querySelector('#parseWarn')?.classList.contains('hidden'),
          badge: document.querySelector('#parseWarn')?.textContent,
          items: [...document.querySelectorAll('#importStatus .import-item')].map(el => el.textContent),
        },
        toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent),
      }));
    } catch { /* 页面自身也读不出了 */ }
  }
  check(`页面回归跑通（停在「${at}」）`, false, { err: String(e.message || e), dump });
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fail.length ? `照片导入界面回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}`
  : '照片导入界面回归通过：入口写明照片、警告名单与 CSV 注意行按「张」说、逐笔核对后凭正面证据退场。');
process.exit(fail.length ? 1 : 0);
