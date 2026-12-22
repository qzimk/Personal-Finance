// 账本损坏时的界面回归（自起自停，用一次性数据目录，绝不碰 data/state.json）：
// 校验「读坏 → 看板长期显示原因 + 写入口整组置灰 + 内核真的拒写」这条链路在真实页面里成立。
// 前置：无需 npm start（本脚本自己起壳）。用法：node tests/tools/ledger-ui.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { launch } from './cdp.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const PORT = 8331;
const ORIGIN = `http://localhost:${PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-ledger-ui-'));
fs.writeFileSync(path.join(tmp, 'state.json'), '{"folders":["C:/我的账单"],"rawCount":88}这是坏文件');
const before = fs.readFileSync(path.join(tmp, 'state.json'), 'utf8');
const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), PF_DATA_DIR: tmp }, stdio: 'ignore',
});

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };

let b;
try {
  b = await launch('about:blank');
  await b.goto(`${ORIGIN}/`);
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);

  const banner = await b.eval(() => document.querySelector('#scanSummary').textContent);
  check('看板显示账本损坏原因', /账本不是合法 JSON/.test(banner), banner);
  // 警示色这条按「渲染出来的颜色」验，而不是按源码里有没有 var(--expense)：
  // 颜色改成走 .fatal-msg 这个类之后，字符串断言既抓得到旧写法也抓不到新写法，等于在验实现细节
  const warned = await b.eval(() => {
    const el = document.querySelector('#scanSummary .fatal-msg');
    if (!el) return null;
    const probe = document.createElement('span');
    probe.style.color = 'var(--expense)';
    document.body.appendChild(probe);
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { got: getComputedStyle(el).color, want, weight: getComputedStyle(el).fontWeight };
  });
  check('损坏提示用警示色', !!warned && warned.got === warned.want, warned);
  check('不再伪装成空账本提示', !/尚未导入/.test(banner), banner);

  // 账本读坏时界面把写入口整组置灰，并把原因写在能力提示里：
  // 「点了报错」是退一步的方案——能点就说明还可能点错，直接不给点更省心
  const gated = await b.eval(() => ({
    folder: document.querySelector('#btnAddFolder').disabled,
    group: document.querySelector('#folderImportControls').disabled,
    input: document.querySelector('#folderInput').disabled,
    hint: document.querySelector('#importCapabilityHint').textContent,
  }));
  check('写入口整组置灰', gated.folder && gated.group && gated.input, gated);
  check('置灰原因写在能力提示里', /只读/.test(gated.hint), gated.hint);

  // 但界面置灰只是挡手，内核必须真的拒写：绕过界面直接打接口也要被挡下
  const refused = await b.eval(async () => {
    const r = await fetch('/api/folders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/' }),
    });
    return { status: r.status, body: (await r.json().catch(() => ({}))).error || '' };
  });
  check('绕过界面直接写仍被拒', refused.status >= 400 && /停止一切写入|账本读取失败/.test(refused.body), refused);

  check('坏账本原文一字未动', fs.readFileSync(path.join(tmp, 'state.json'), 'utf8') === before);
  check('目录里没有半成品临时文件', !fs.readdirSync(tmp).some(n => n.endsWith('.tmp')), fs.readdirSync(tmp));

  // 对照：账本正常时不该出现任何损坏提示
  fs.rmSync(path.join(tmp, 'state.json'));
  const srv2 = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT + 1), PF_DATA_DIR: tmp }, stdio: 'ignore',
  });
  try {
    await b.goto(`http://localhost:${PORT + 1}/`);
    await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
    const clean = await b.eval(() => document.querySelector('#scanSummary').textContent);
    check('无账本时按首次启动提示', /尚未导入账单/.test(clean) && !/账本/.test(clean), clean);
    // 全局兜底提示（unhandledrejection）不能变成噪音：正常启动一个错误气泡都不该有
    check('正常启动没有误报气泡', await b.eval(() => document.querySelectorAll('.toast.error').length === 0),
      await b.eval(() => [...document.querySelectorAll('.toast.error')].map(t => t.textContent)));
    check('无账本时可正常添加文件夹', (await b.eval(async () => {
      const r = await fetch('/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: '/' }) });
      return r.status;
    })) === 200);
    check('正常落盘不留临时文件', !fs.readdirSync(tmp).some(n => n.endsWith('.tmp')), fs.readdirSync(tmp));
    srv2.kill();
  } catch (e) {
    check('对照场景跑通', false, String(e.message || e));
    srv2.kill();
  }
} catch (e) {
  check('页面加载', false, String(e.message || e));
} finally {
  if (b) b.close();
  srv.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fail.length ? `账本界面回归失败 ${fail.length} 项：\n  ${fail.join('\n  ')}` : '账本界面回归通过：损坏账本在看板上长期可见、写入口置灰并说明原因、绕开界面直接写也被内核拒掉、原文不被覆盖；正常启动无提示。');
process.exit(fail.length ? 1 : 0);
