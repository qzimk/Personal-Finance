// 安卓端真实页面回归（专治「装了才暴露」那一类）：
// 装 debug APK → 冷启动 → adb 把 WebView 的 devtools 套接字转发到本机 → 用与桌面同一批探针判布局。
// 与 tier-ui 的分工：几何规则两端共用 layout-probe.mjs，本套件只管只有在设备上才成立的事——
//  页面来自打进 APK 的资产协议（不是 dev server）、触屏长按能不能开出菜单、记一笔真的落进应用沙盒、
//  明细窗口在触屏下仍只认「关闭」、扫描件 PDF 在 WebView 里真跑得动 OCR（wasm + CSP + 随包语言库）。
// 前置：一台在线设备（模拟器：emulator -avd pf-mobile -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect）
//       和已打好的 debug APK（npx tauri android build --apk --debug）。用法：node tests/tools/android-ui.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import { execFileSync } from 'node:child_process';
import { resolveDevice, install, startApp, stopApp, clearApp, clearLogcat, forwardWebview, shell, tryShell, sleepSync, screencap, fatalLines, PKG } from './android.mjs';
import { connect } from './cdp.mjs';
import { TIERS, probe, setViewport } from './layout-probe.mjs';

const ROOT = path.join(import.meta.dirname, '..', '..');
const OUT = path.join(import.meta.dirname, 'out');
const ADB = process.env.PF_ADB || '<ANDROID_SDK>/platform-tools/adb.exe';
const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8')).version;
const seedSrc = path.join(ROOT, 'data', 'state.json');
const baseBefore = fs.statSync(seedSrc);

const fail = [];
const check = (name, cond, detail) => { if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail))); };
// 设备中途断线、页面抛异常都不该把已经跑出来的结论一起带走：把已收集的未过项照样打出来再退出
const bail = why => {
  for (const f of fail) console.error('  FAIL ' + f);
  console.error('  中断：' + why);
  process.exit(1);
};
process.on('uncaughtException', e => bail(e.message));
process.on('unhandledRejection', e => bail((e && e.message) || String(e)));
const wait = ms => new Promise(r => setTimeout(r, ms));
const say = (...a) => console.log(...a);

// 跑的是「刚打出来那个包」：优先 PF_APK 指的那个，再收拢后的产物，退回构建树；两处都没有就直接停——
// 拿旧 APK 跑出来的绿色等于没跑
const apkOf = () => {
  const forced = process.env.PF_APK;
  if (forced) {
    if (!fs.existsSync(forced)) throw new Error(`PF_APK 指向的包不存在：${forced}`);
    return forced;
  }
  const cands = [
    path.join(ROOT, 'artifacts', version, 'app-universal-debug.apk'),
    path.join(ROOT, 'src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk'),
  ];
  const hit = cands.find(p => fs.existsSync(p));
  if (!hit) throw new Error(`找不到 debug APK：${cands.join(' 或 ')}\n  先 npx tauri android build --apk --debug`);
  return hit;
};

let serial;
try { serial = resolveDevice(); } catch (e) { console.error(e.message); process.exit(1); }
const apk = apkOf();
say(`设备 ${serial} · APK ${path.basename(apk)} (${(fs.statSync(apk).size / 1048576).toFixed(0)} MB)`);

// 每次冷启动进程号都变，所以附着动作要能反复调。
// 连上调试端口不等于页面就绪：WebView 的目标在 app.js 跑完之前就挂上来了，
// 那一刻读到的是 0 张卡片、连档位标记都没有——拿它去断言等于什么都没验，所以等到看板真的画出来
const attach = async () => {
  const c = await connect(forwardWebview(serial, 9337));
  await c.waitFor(() => document.querySelectorAll('.panel').length >= 2
    && !!document.documentElement.dataset.tier, 30000);
  return c;
};

// 真实触摸走 CDP 的 Input 域，让 WebView 自己派发 pointer/touch/contextmenu。
// 在页面里手搓 new MouseEvent('contextmenu') 等于什么都没验：长按合成 contextmenu 是内核行为，只有设备上才知道有没有
const touch = (b, type, points) => b.send('Input.dispatchTouchEvent', { type, touchPoints: points });

// 触屏只点得到视口里的东西：卡片在长页面下方、明细表体还会横向滚走，
// 所以先把目标滚进来、再取「目标与它所在滚动容器、并与视口」三者的可见交集」中间那点；
// 纵向同样要夹进容器里——只夹横向会选中一根「在视口内、却滚出表体」的行，
// 一点它浏览器就替你把它挪进可见区，后面再断言「滚动位置没动」就成了自己造的假红。
// 交集太小就返回 null，让用例如实报「点不到」，而不是对着屏幕外发一串永远落空的触摸
const spotOnce = sel => b.eval(`() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return { miss: '页面里没有 ' + ${JSON.stringify(sel)} };
  // block:'nearest' 只在真看不见时才挪动一点；用 'center' 会把已经好好在屏幕上的行重新居中，
  // 那就等于我们先改了滚动位置、再断言应用没改它
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const r = el.getBoundingClientRect();
  const box = el.closest('.table-wrap, .drill-list');
  let left = r.left, right = r.right, top = r.top, bottom = r.bottom;
  if (box) {
    const br = box.getBoundingClientRect();
    left = Math.max(left, br.left + 2); right = Math.min(right, br.right - 2);
    top = Math.max(top, br.top + 2); bottom = Math.min(bottom, br.bottom - 2);
  }
  top = Math.max(top, 2); bottom = Math.min(bottom, innerHeight - 2);
  if (right - left < 10 || bottom - top < 6) return { miss: '可见交集只有 ' + Math.round(right - left) + '×' + Math.round(bottom - top) };
  const x = Math.round((left + right) / 2), y = Math.round((top + bottom) / 2);
  // 落点真的落在它身上才算点得到：被别的层盖住时 elementFromPoint 给的是别人
  const hit = document.elementFromPoint(x, y);
  if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) {
    return { miss: '(' + x + ',' + y + ') 上盖着 ' + (hit ? hit.tagName + '.' + hit.className : '什么都没有') };
  }
  return { x, y };
}`);
// 重渲染刚起手时行会短暂量不出尺寸（两阶段渲染、布局稳定后还要 resize 一次），
// 那不是「点不到」，所以有界地再等几拍；到尽头仍点不到才如实报 miss
let spotMiss = null;
const spot = async (sel, tries = 8) => {
  let r = null;
  for (let i = 0; i < tries; i++) {
    r = await spotOnce(sel);
    if (r && r.x != null) { spotMiss = null; return r; }
    await wait(300);
  }
  spotMiss = (r && r.miss) || '探针没有返回';
  return null;
};
const tap = async sel => {
  const p = await spot(sel);
  if (!p) return false;
  await touch(b, 'touchStart', [p]);
  await wait(80);
  await touch(b, 'touchEnd', []);
  await wait(450);
  return true;
};
// 按住不放超过 Chromium 的长按阈值（约 500ms），等价于桌面上那一次右键
const hold = async sel => {
  const p = await spot(sel);
  if (!p) return false;
  await touch(b, 'touchStart', [p]);
  await wait(900);
  await touch(b, 'touchEnd', []);
  await wait(400);
  return true;
};

// tesseract 的 worker 会把旧版参数名（LSTM 引擎里根本没有这些键）按 console.error 抛出来，
// 那是引擎厂商的噪音、不是页面的错：数量照实打出来给人看，除此之外一条都不许多。
// OCR 一节和照片一节用的是同一个引擎，判据也只能有一份。
const paramNoise = /^Warning: Parameter not found:/;

// 走真实控件记一笔：打开表单 → 填 → 点保存 → 等窗口自己收起（保存失败会留在原地弹 toast）
const addEntry = async (n) => {
  await tap('#btnAddEntry');
  await b.waitFor(() => !document.querySelector('#entryModal').classList.contains('hidden'), 8000);
  await b.eval(`() => {
    const set = (id, v) => {
      const el = document.querySelector('#' + id);
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('eAmount', '12.34');
    set('eDate', '2026-01-15T10:30');
    set('eCounterparty', '设备回归商户 ${n}');
    set('eDescription', 'android-ui 写入的一笔');
    document.querySelector('#btnEntrySave').click();
    return true;
  }`);
  return b.waitFor(() => document.querySelector('#entryModal').classList.contains('hidden'), 8000)
    .then(() => true).catch(() => false);
};

let b;
// ---------- 1) 装机与冷启动 ----------
install(serial, apk);
// 上一轮留在沙盒里的账本会让「空账本首屏」这句话变成假话：先清成一台新机的样子
clearApp(serial);
stopApp(serial);
// 擦缓冲放在启动之前：这一次冷启动之后读到的致命行，只可能是这一次冷启动产生的
clearLogcat(serial);
startApp(serial);
b = await attach();
const home = await b.eval(() => ({
  href: location.href, touch: 'ontouchstart' in window,
  panels: document.querySelectorAll('.panel').length,
  rows: document.querySelectorAll('.table-panel tbody tr').length,
  tier: document.documentElement.dataset.tier,
}));
say('首屏', JSON.stringify(home));
// 页面必须来自打进 APK 的资产协议：跑成 dev server 的话，这套回归验的就不是发布物
check('冷启动读的是打包资产（tauri.localhost，不是 dev server）', /tauri\.localhost/.test(home.href), home.href);
check('看板外壳画出来了（含总览与明细两张常驻卡）', home.panels >= 2, home);
check('空账本首屏就是手机竖档', home.tier === 'phone', home.tier);
const intake = await b.eval(() => ({
  folderDisabled: document.querySelector('#folderImportControls').disabled,
  pathDisabled: document.querySelector('#folderInput').matches(':disabled'),
  browseVisible: !document.querySelector('#btnBrowse').classList.contains('hidden'),
  fileEnabled: !document.querySelector('#btnImportFile').disabled,
}));
check('安卓单文件入口可用，文件夹区块保留置灰', intake.folderDisabled && intake.pathDisabled && intake.browseVisible && intake.fileEnabled, intake);
// 页面级 JS 错误由 CDP 事件收，原生 panic 只有 logcat 看得见
const jsErrors = b.events
  .filter(e => e.method === 'Log.entryAdded' && e.params.entry.level === 'error')
  .map(e => e.params.entry.text.slice(0, 160));
check('首屏没有页面级报错', jsErrors.length === 0, jsErrors);
check('冷启动没有原生崩溃', fatalLines(serial).length === 0, fatalLines(serial).slice(0, 3));
// 安卓 15 起 WebView 强制铺满整屏（edge-to-edge），状态栏那条带子是盖在页面之上的：
// 头栏不按 safe-area 让开，「⚙ 账户设置」就和时钟叠在一起（截图里看得见，几何探针量不出来）
const safe = await b.eval(() => {
  const p = document.createElement('div');
  p.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;padding-top:env(safe-area-inset-top);visibility:hidden';
  document.body.appendChild(p);
  const inset = parseFloat(getComputedStyle(p).paddingTop) || 0;
  p.remove();
  const bar = document.querySelector('#appbar');
  const title = bar && bar.querySelector('.ab-title');
  return {
    inset,
    barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
    titleTop: title ? Math.round(title.getBoundingClientRect().top) : -1,
  };
});
say('安全区', JSON.stringify(safe));
check(`状态栏没有压住头栏（让开 ${safe.inset}px 安全区）`, safe.inset === 0 || safe.titleTop >= safe.inset, safe);
b.close();

// ---------- 2) 记一笔真的写进应用沙盒 ----------
b = await attach();
const closed = await addEntry(1);
// 保存失败会弹 toast 并且不关窗：先问应用自己承认没承认失败，再去翻文件——
// 否则「没落盘」会被读成宿主的持久化坏了，其实只是这一笔没提交成功
check('记一笔保存后窗口自己收起（没有报错 toast）', closed,
  await b.eval(() => (document.querySelector('#toasts') || {}).textContent || ''));
// 让应用自己把账本写出来，再问它写到哪：路径由宿主决定，不写死在脚本里。
// 落盘是异步的，早一步 find 里什么都没有，所以轮询到看见为止
let rel = '';
for (let i = 0; i < 24 && !rel; i++) {
  const out = tryShell(serial, `run-as ${PKG} sh -c 'find . -name state.json'`).trim();
  rel = (out.split('\n').filter(Boolean)[0] || '').replace(/^\.\//, '');
  if (!rel) sleepSync(500);
}
say('账本落在', rel ? `${PKG} 沙盒 /${rel}` : '(没找到)');
check('记一笔写出沙盒内的 state.json', !!rel && !rel.includes('..'), { rel });
let txt = '';
for (let i = 0; i < 24 && !/设备回归商户/.test(txt); i++) {
  txt = tryShell(serial, `run-as ${PKG} cat ${rel}`);
  if (!/设备回归商户/.test(txt)) sleepSync(500);
}
check('写进去的就是刚才那一笔', /设备回归商户/.test(txt), txt.slice(-200));

// ---------- 3) 铺进与桌面同一份种子账本 ----------
if (!rel) bail('找不到沙盒账本，后续铺种子与布局用例无法进行');
if (fs.existsSync(seedSrc)) {
  const s = JSON.parse(fs.readFileSync(seedSrc, 'utf8'));
  delete s.ui;                      // 种子只提供样本扫描结果，布局不进种子（与各桌面套件同口径）
  const tmpLocal = path.join(os.tmpdir(), 'pf-device-state.json');
  fs.writeFileSync(tmpLocal, JSON.stringify(s));
  b.close();
  execFileSync(ADB, ['-s', serial, 'push', tmpLocal, '/data/local/tmp/state.json'], { encoding: 'utf8' });
  shell(serial, 'chmod 644 /data/local/tmp/state.json');
  stopApp(serial);
  shell(serial, `run-as ${PKG} sh -c 'cp /data/local/tmp/state.json ${rel.replace(/[^/]*$/, '')}state.json'`);
  startApp(serial);
  b = await attach();
  await b.waitFor(() => document.querySelectorAll('.table-panel tbody tr').length > 0, 20000);

  const seeded = await b.eval(() => ({
    rows: document.querySelectorAll('.table-panel tbody tr').length,
    pager: (document.querySelector('.table-panel .pager') || {}).textContent || '',
  }));
  say('种子账本', JSON.stringify(seeded));
  check('沙盒账本喂进来了（明细表有行、分页条报总笔数）',
    seeded.rows > 0 && /共 \d+ 笔/.test(seeded.pager.replace(/\s+/g, ' ')), seeded);

  // 一页 20 笔，种子只有 19 笔：翻页与「跳页该回顶部」这类用例没第二页可跳就成了空跑。
  // 补齐几笔走的是真实记一笔通道（设备上没有 HTTP 可抄），顺带再验一次写盘
  const extra = [];
  for (let n = 2; n <= 4; n++) extra.push(await addEntry(n));
  const paged = await b.eval(() => ({
    pages: +((/\/ (\d+)/.exec(document.querySelector('.table-panel .pager').textContent.replace(/\s+/g, ' ')) || [])[1] || 1),
    total: +((/共 (\d+) 笔/.exec(document.querySelector('.table-panel .pager').textContent) || [])[1] || 0),
  }));
  say('补笔后', JSON.stringify(paged));
  check('补进去的几笔都保存成功', extra.every(Boolean), extra);
  check('明细表有两页可供翻页', paged.pages >= 2, paged);
} else {
  check('仓库里有可铺的种子账本', false, seedSrc);
}

// ---------- 4) 五档视口：与桌面共用同一批探针 ----------
for (const t of TIERS) {
  await setViewport(b, t.w, t.h);
  const p = await b.eval(probe);
  const over = p.cards.filter(c => c.bodyOver > 0).map(c => `${c.title}=+${c.bodyOver}`);
  const wider = p.cards.filter(c => c.w > p.gridW + 1).map(c => `${c.title} ${c.w}>${p.gridW}`);
  const bad = p.cards.filter(c => c.bad);
  const wrap = p.stats.filter(v => v.lines > 1 || v.overflow);
  check(`档位判对：${t.label}`, p.tier === t.id, { iw: p.iw, ih: p.ih, got: p.tier, want: t.id });
  check(`横向不溢出看板：${t.label}`, p.docOverflowX <= 1, p.docOverflowX);
  check(`卡片不宽过看板：${t.label}`, wider.length === 0, wider);
  check(`内容不顶出卡片：${t.label}`, over.length === 0, over);
  check(`图表不压字不裁切：${t.label}`, bad.length === 0, bad.map(c => c.title + '=' + c.bad));
  check(`总览金额不拆行：${t.label}`, wrap.length === 0, wrap);
  if (t.id === 'phone') {
    // 移动端默认给「中」：判的是从没明确选过档位的宿主。模拟器上要是手动换过档，
    // 账本里那份会赢——这条会如实报错，那不是测试坏了，是「默认」这两个字不再成立
    check(`移动端默认显示大小是「中」：${t.label}`, p.scale === 'md', { scale: p.scale, dpr: p.dpr });
  }
  if (t.narrow) {
    // 窄高视口把三档收敛成一档：生效值必须是占整行，另两档变灰但仍在（强制的是生效值，不许抹掉存的偏好）
    const modes = p.cards.map(c => c.sel && c.sel.value).filter(Boolean);
    check(`窄档生效值全为占整行：${t.label}`, modes.length > 0 && modes.every(v => v === 'full'), modes);
    const greyed = p.cards.filter(c => c.sel && c.sel.opts.includes('compact(灰)') && c.sel.opts.includes('wide(灰)'));
    check(`窄档另两档变灰而非消失：${t.label}`, greyed.length === modes.length,
      p.cards.map(c => c.sel && c.sel.opts));
  }
  screencap(serial, path.join(OUT, `android-${t.id}.png`));
}
await setViewport(b, 390, 844);

// ---------- 5) 触屏长按与明细窗口（桌面右键的移动端对应） ----------
// 先收干净上一阶段的残留：菜单或窗口开着会挡住后面的命中
await b.eval(() => {
  document.querySelectorAll('.row-menu').forEach(m => m.remove());
  document.querySelectorAll('.modal:not(.hidden)').forEach(m => m.classList.add('hidden'));
  return true;
});
await wait(200);
// 记下这次长按期间页面里到底出现过几个 contextmenu：原生发没发是内核行为，
// 应用只能自己补位（app.js 的 attachLongPress），断言要能区分「补位生效」和「原生本来就有」
await b.eval(() => {
  window.__ctx = [];
  document.addEventListener('contextmenu', e => window.__ctx.push(`${e.isTrusted}|${e.target.className}`), true);
  return true;
});
check('明细行看得见（长按落得上去）', await hold('.table-panel tbody tr'));
const menu = await b.eval(() => [...document.querySelectorAll('.row-menu button')].map(x => x.textContent.trim()));
say('长按菜单', JSON.stringify(menu), '· contextmenu 事件', JSON.stringify(await b.eval(() => window.__ctx)));
check('长按明细行开出操作菜单', menu.length > 0, menu);
// 行菜单第一项是「✎ 编辑」，卡片菜单第一项是「✎ 编辑卡片」——两个都叫「编辑」，
// 只看正则就会把「长按给了卡片菜单」这个真 bug 读成通过
check('长按给出的是行菜单而不是卡片菜单', menu[0] === '✎ 编辑', menu);
// 长按之后不点它，得能靠点别处收起来
const away = await b.eval(() => {
  for (const [x, y] of [[8, innerHeight - 8], [innerWidth - 8, 8], [Math.round(innerWidth / 2), innerHeight - 8]]) {
    const el = document.elementFromPoint(x, y);
    if (el && !el.closest('.row-menu') && !el.closest('button, a, input, select')) return { x, y };
  }
  return null;
});
if (away) {
  await touch(b, 'touchStart', [away]);
  await touch(b, 'touchEnd', []);
  await wait(300);
}
check('点别处能把行菜单收起', away && !(await b.eval(() => !!document.querySelector('.row-menu'))), away);

// 明细窗口：走卡片工具条上那颗常驻的「≡ 明细窗口」。
// 换到平板横档再看它——手机竖档下窗口铺满整屏，「点窗口外面不该关」这一条根本没有外面可点
await setViewport(b, 1200, 900);
check('明细卡片上有常驻的「≡ 明细窗口」按钮', await tap('.table-panel [data-act="drill"]'));
const opened = await b.waitFor(() => !document.querySelector('#drillModal').classList.contains('hidden'), 8000)
  .then(() => true).catch(() => false);
check('触屏点「≡ 明细窗口」真能把窗口点开', opened);
if (opened) {
  const d0 = await b.eval(() => ({
    page: +document.querySelector('#drillModal .pg-jump').value,
    rows: document.querySelectorAll('#drillList tbody tr').length,
    selAll: document.querySelector('#drillList .sel-all').checked,
    pager: !!document.querySelector('#drillModal .pager'),
    pages: +((/\/ (\d+)/.exec(document.querySelector('#drillModal .pager').textContent.replace(/\s+/g, ' ')) || [])[1] || 1),
  }));
  check('窗口打开即默认全选、分页条与卡片同款、回到第 1 页',
    d0.selAll && d0.pager && d0.page === 1 && d0.rows > 0, d0);
  check('窗口里也有两页可翻', d0.pages >= 2, d0);

  // 保持滚动位置这条只能在「行多到要滚」的那一页验：第 2 页只剩 2 行，压根滚不动，
  // 拿它当舞台测出来的是 0==0 的假绿
  const scrolled = await b.eval(() => {
    const w = document.querySelector('#drillList');
    w.scrollLeft = 0;                 // 表体横向滚着的话勾选框在屏幕外，先归位
    w.scrollTop = 90;
    return { set: w.scrollTop, max: w.scrollHeight - w.clientHeight };
  });
  check('第 1 页的窗口滚得起来（滚动位置这条用例有得可验）', scrolled.set >= 78, scrolled);
  // 勾的是「整行都在表体可见带里的那一行」：挑一根需要浏览器替你挪动才能点到的行，
  // 挪动本身就发生在重渲染之前，位置保没保住这条就验不出真话
  const vis = await b.eval(() => {
    const w = document.querySelector('#drillList');
    const box = w.getBoundingClientRect();
    let n = 0;
    w.querySelectorAll('tbody tr').forEach((tr, i) => {
      const r = tr.getBoundingClientRect();
      if (n || r.top < box.top + 2 || r.bottom > box.bottom - 2) return;
      if (r.top < 2 || r.bottom > innerHeight - 2) return;
      n = i + 1;
    });
    return { n, top: Math.round(w.scrollTop) };
  });
  check(`第 1 页里有整行落在可见带里的行（勾前scrollTop=${vis.top}）`, vis.n > 0 && await tap(`#drillList tbody tr:nth-child(${vis.n}) input`), vis);
  await wait(600);
  const d1 = await b.eval(() => ({
    page: +document.querySelector('#drillModal .pg-jump').value,
    top: Math.round(document.querySelector('#drillList').scrollTop),
  }));
  check(`触屏勾选仍保住第 1 页与滚动位置（勾前 ${vis.top}）`, d1.page === 1 && Math.abs(d1.top - vis.top) <= 12, { want: vis, got: d1 });

  check('触屏点「下一页」', d0.pages >= 2 && await tap('#drillModal button[data-pg="next"]'));
  await wait(600);
  const d2 = await b.eval(() => ({
    page: +document.querySelector('#drillModal .pg-jump').value,
    top: Math.round(document.querySelector('#drillList').scrollTop),
  }));
  check('触屏翻页跳到第 2 页并回到顶部', d2.page === 2 && d2.top === 0, d2);
  // 第 2 页行少，只验页码不被一次勾选甩回第 1 页
  await tap('#drillList tbody tr:nth-child(1) input');
  await wait(600);
  check('第 2 页上勾选不跳回第 1 页', await b.eval(() =>
    +document.querySelector('#drillModal .pg-jump').value === 2));
  // 窗口里的行与卡片里的行该有同样的长按（长按的是数据项，不是这张表的容器）
  await b.eval(() => { document.querySelectorAll('.row-menu').forEach(m => m.remove()); return true; });
  check('窗口里的明细行长按也开出行菜单',
    await hold('#drillList tbody tr') && await b.eval(() =>
      [...document.querySelectorAll('.row-menu button')].map(x => x.textContent.trim())[0] === '✎ 编辑'));
  await b.eval(() => { document.querySelectorAll('.row-menu').forEach(m => m.remove()); return true; });

  // 无遮罩浮动窗口：点外部不该关，唯一入口是「关闭」
  const outside = await b.eval(() => {
    for (let x = 6; x < innerWidth; x += 6) {
      const el = document.elementFromPoint(x, 12);
      if (el && !el.closest('.modal') && !el.closest('button, a, input, select')) return { x, y: 12 };
    }
    return null;
  });
  check('平板横档下窗口外面有点得到的地方', !!outside);
  if (outside) {
    await touch(b, 'touchStart', [outside]);
    await touch(b, 'touchEnd', []);
    await wait(300);
    check('触屏点窗口外部不关明细窗口', await b.eval(() =>
      !document.querySelector('#drillModal').classList.contains('hidden')));
  }
  check('「关闭」点得动', await tap('#btnDrillClose'));
  check('「关闭」是触屏下唯一有效的关窗入口', await b.eval(() =>
    document.querySelector('#drillModal').classList.contains('hidden')));
}

// ---------- 6) OCR 通道：扫描件 PDF 在设备上真读得出来 ----------
// 这一段管的是「浏览器里好、装完就坏」那一类：打进 APK 的 wasm 在 CSP 下跑不跑得起来、
// 语言包从资产协议里取不取得到、pdf.js 在 WebView 的 canvas 上渲染出来的图 tesseract 认不认。
// 解析规则与出队逻辑分别由 tests/ocr.test.js、tests/review.test.js、tests/tools/review-ui.mjs 钉住，这里不重抄一遍。
// 样本递给应用自己的 <input type=file>：原生 SAF 弹窗在 adb 这边点不动，而从 onchange 往后走的是产品里同一条 importBill。
const scanPdf = path.join(ROOT, 'samples', '账单C-扫描件', '招商银行交易流水-扫描件.pdf');
if (!fs.existsSync(scanPdf)) {
  check('仓库里有扫描件样本', false, scanPdf);
} else {
  await setViewport(b, 390, 844);
  b.close();
  // WebView 的渲染进程就是应用进程，样本必须落在应用自己的数据目录里，SELinux 标签才对得上；
  // 直接给 /data/local/tmp 的路径会被 shell_data_file 挡下——点了文件却什么都不导入，看起来像应用的锅
  execFileSync(ADB, ['-s', serial, 'push', scanPdf, '/data/local/tmp/scan-sample.pdf'], { encoding: 'utf8' });
  shell(serial, 'chmod 644 /data/local/tmp/scan-sample.pdf');
  shell(serial, `run-as ${PKG} sh -c 'cp /data/local/tmp/scan-sample.pdf scan-sample.pdf'`);
  b = await attach();
  const qBefore = await b.eval(() => +document.querySelector('#reviewPendingCount').textContent);
  await b.eval(() => {
    document.querySelectorAll('.toast').forEach(t => t.remove());
    window.__ocr = { seen: 0, text: '' };
    const box = document.querySelector('#ocrProgress');
    new MutationObserver(() => {
      if (box.classList.contains('hidden')) return;
      window.__ocr.seen++;
      const t = (document.querySelector('#ocrProgressText') || {}).textContent || '';
      if (t) window.__ocr.text = t;
    }).observe(box, { attributes: true, attributeFilter: ['class'] });
    return true;
  });
  const evMark = b.events.length;
  const { root } = await b.send('DOM.getDocument');
  const { nodeId } = await b.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#billFileInput' });
  await b.send('DOM.setFileInputFiles', { nodeId, files: [`/data/data/${PKG}/scan-sample.pdf`] });
  // 模拟器上 OCR 比桌面慢一个量级（软件渲染 + 无 SIMD 加速），给足时间，别把慢判成坏
  const receipt = await b.waitFor(
    () => [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ') || false, 240000, 1000
  ).catch(() => '');
  say('导入回执', String(receipt).slice(0, 260));
  check('扫描件在设备上导入完成', /导入完成/.test(String(receipt)), receipt);
  check('没有把扫描件判成失败', !/解析失败|不支持的账单|OCR 失败|账本读取失败/.test(String(receipt)), receipt);
  check('完成话术里带上「还有几笔要人看」', /笔待复核/.test(String(receipt)), receipt);
  const prog = await b.eval(() => window.__ocr);
  check('OCR 期间进度条真的亮过并报了页码', prog.seen > 0 && /OCR 第 \d+\/\d+ 页/.test(prog.text), prog);
  // tesseract 的 worker 会把旧版参数名（LSTM 引擎里根本没有这些键）按 console.error 抛出来，
  // 那是引擎厂商的噪音、不是页面的错：数量照实打出来给人看，除此之外一条都不许多
  const allErr = b.events.slice(evMark)
    .filter(e => e.method === 'Log.entryAdded' && e.params.entry.level === 'error')
    .map(e => e.params.entry.text.slice(0, 200));
  const jsErr = allErr.filter(l => !paramNoise.test(l));
  say('OCR 期间日志', JSON.stringify({ 引擎噪音: allErr.length - jsErr.length, 页面报错: jsErr }));
  check('OCR 全程没有页面级报错', jsErr.length === 0, jsErr);
  check('OCR 之后没有原生崩溃', fatalLines(serial).length === 0, fatalLines(serial).slice(0, 3));

  const q = await b.eval(() => ({
    bar: !document.querySelector('#reviewBar').classList.contains('hidden'),
    count: +document.querySelector('#reviewPendingCount').textContent,
    badge: document.querySelectorAll('.badge.review').length,
    tip: (document.querySelector('.badge.review') || {}).title || '',
  }));
  check('队列建起来了：侧栏条亮、计数比导入前多', q.bar && q.count > qBefore, { before: qBefore, got: q });
  check('角标挂进行里并说清机器把握', q.badge > 0 && /余额链|视觉通道/.test(q.tip), q);
  screencap(serial, path.join(OUT, 'android-ocr-queue.png'));

  // 手机上要在一屏十几行里挑出待复核那一笔，筛选必须真能把队列单独端出来。
  // 走 change：安卓 WebView / iOS WKWebView 对 <select> 只保证发 change，
  // 用例要是替页面补一条 input，设备上的档位点了没反应也照样绿
  await b.eval(() => {
    const s = document.querySelector('#fReview');
    s.value = 'pending';
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  });
  const onlyPending = await b.waitFor(() => {
    const rows = [...document.querySelectorAll('.table-panel tbody tr')];
    return rows.length > 0 && rows.every(r => r.querySelector('.badge.review'));
  }, 20000).catch(() => false);
  check('「仅待复核」在设备上只剩队列里的行', onlyPending === true,
    await b.eval(() => [...document.querySelectorAll('.table-panel tbody tr')].map(r => !!r.querySelector('.badge.review'))));

  await b.eval(() => { document.querySelectorAll('.row-menu').forEach(m => m.remove()); return true; });
  const landed = await hold('.table-panel tbody tr');
  // hold 只证明触摸发得出去；长按菜单是内核合成的，设备上弹不弹得出来要自己等一次
  const opened = landed && await b.waitFor(() => !!document.querySelector('.row-menu'), 4000).then(() => true).catch(() => false);
  check('长按队列里的行落得上去并弹出行菜单', !!opened,
    landed ? '触摸落点了，但等 4 秒也没弹出菜单' : `点不到：${spotMiss}`);
  const menu = await b.eval(() => [...document.querySelectorAll('.row-menu button')].map(x => x.textContent.trim()));
  const idx = menu.findIndex(x => /标记已复核/.test(x));
  say('复核行菜单', JSON.stringify(menu));
  check('待复核行的行菜单里有「标记已复核」', idx >= 0, menu);
  let qAfter = null;
  if (idx >= 0) {
    await b.eval(() => { document.querySelectorAll('.toast').forEach(t => t.remove()); return true; });
    check('点得到那颗「标记已复核」', await tap(`.row-menu button:nth-child(${idx + 1})`));
    const ok = await b.waitFor(() => [...document.querySelectorAll('.toast')]
      .some(t => /已确认复核/.test(t.textContent)), 20000).then(() => true).catch(() => false);
    check('触屏确认后弹出可撤销的提示', ok, await b.eval(() => (document.querySelector('#toasts') || {}).textContent || ''));
    qAfter = await b.eval(() => ({
      count: +document.querySelector('#reviewPendingCount').textContent,
      opt: document.querySelector('#fReview option[value="pending"]').textContent,
    }));
    check('确认一笔后队列少一笔、档位名上的计数跟着走',
      qAfter.count === q.count - 1 && qAfter.opt.includes(`（${qAfter.count}）`), { before: q.count, got: qAfter });
  }

  // 人的决定得活过进程被杀：冷启动后再读一次沙盒账本
  b.close();
  stopApp(serial);
  startApp(serial);
  b = await attach();
  const kept = await b.eval(() => ({
    bar: !document.querySelector('#reviewBar').classList.contains('hidden'),
    count: +document.querySelector('#reviewPendingCount').textContent,
  }));
  check('冷启动后仍记得刚才那一笔的确认', qAfter ? kept.count === qAfter.count && kept.bar : kept.count === q.count,
    { afterConfirm: qAfter, coldStart: kept });
  const disk = tryShell(serial, `run-as ${PKG} cat ${rel}`);
  check('沙盒账本里躺着 pdf-ocr 的原始行与机器原判',
    /"channel":"pdf-ocr"/.test(disk) && /"reviewState":"pending"/.test(disk), disk.slice(0, 120));
  check('人的决定按 rawId 另存一层', /"reviews":\{[^}]*confirmed/.test(disk), (disk.match(/"reviews":\{[^}]*\}/) || [''])[0].slice(0, 120));
}

// ---------- 7) 手机照片：横躺的 EXIF 竖图在 WebView 里要被转回来才读得出 ----------
// 与扫描件一节的分工：那边验 pdf.js + canvas 的 OCR 管线，这边验照片通道独有的一段——
// host-ocr 的解码器依赖 createImageBitmap 的 EXIF 方向修正，照片横躺/竖躺只有装到设备上才验得了。
// 夹具是同一张账单表竖放后手工带上 Orientation=6（tests/tools/make-exif-photo.mjs 生成时已在桌面浏览器自验过）；
// 方向错了 OCR 就读不出可用的行，所以「队列多出 4 笔」本身就是 EXIF 被尊重的证据。
const exifPhoto = path.join(ROOT, 'tests', 'fixtures', 'bill-photo-exif.jpg');
if (!fs.existsSync(exifPhoto)) {
  check('仓库里有 EXIF 照片夹具', false, exifPhoto);
} else {
  await setViewport(b, 390, 844);
  b.close();
  execFileSync(ADB, ['-s', serial, 'push', exifPhoto, '/data/local/tmp/bill-photo-exif.jpg'], { encoding: 'utf8' });
  shell(serial, 'chmod 644 /data/local/tmp/bill-photo-exif.jpg');
  shell(serial, `run-as ${PKG} sh -c 'cp /data/local/tmp/bill-photo-exif.jpg bill-photo-exif.jpg'`);
  b = await attach();
  const qBefore = await b.eval(() => +document.querySelector('#reviewPendingCount').textContent);
  await b.eval(() => {
    document.querySelectorAll('.toast').forEach(t => t.remove());
    window.__img = { seen: 0, text: '' };
    const box = document.querySelector('#ocrProgress');
    new MutationObserver(() => {
      if (box.classList.contains('hidden')) return;
      window.__img.seen++;
      const t = (document.querySelector('#ocrProgressText') || {}).textContent || '';
      if (t) window.__img.text = t;
    }).observe(box, { attributes: true, attributeFilter: ['class'] });
    return true;
  });
  const evMark2 = b.events.length;
  const { root } = await b.send('DOM.getDocument');
  const { nodeId } = await b.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#billFileInput' });
  await b.send('DOM.setFileInputFiles', { nodeId, files: [`/data/data/${PKG}/bill-photo-exif.jpg`] });
  const receipt = await b.waitFor(
    () => [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ') || false, 240000, 1000
  ).catch(() => '');
  say('照片导入回执', String(receipt).slice(0, 260));
  check('EXIF 竖图在设备上导入完成', /导入完成/.test(String(receipt)) && /笔待复核/.test(String(receipt)), receipt);
  check('没把照片判成失败或未识别', !/解析失败|不支持的账单|未识别|读不出来/.test(String(receipt)), receipt);
  const prog = await b.eval(() => window.__img);
  check('照片的进度说法是「识别照片」，不假装有页码',
    prog.seen > 0 && /OCR 识别照片/.test(prog.text) && !/第 \d+\/\d+ 页/.test(prog.text), prog);
  const q2 = await b.eval(() => ({
    count: +document.querySelector('#reviewPendingCount').textContent,
    tip: (document.querySelector('.badge.review') || {}).title || '',
  }));
  check('照片读出 4 笔进队列', q2.count === qBefore + 4, { before: qBefore, got: q2.count });
  check('行级角标说清视觉通道来源', /视觉通道|余额链/.test(q2.tip), q2);
  screencap(serial, path.join(OUT, 'android-photo-queue.png'));
  const disk2 = tryShell(serial, `run-as ${PKG} cat ${rel}`);
  check('沙盒账本里躺着 image-ocr 的原始行与待复核标记',
    /"channel":"image-ocr"/.test(disk2) && /"reviewState":"pending"/.test(disk2), (disk2.match(/"channel":"image-ocr"/g) || []).length);
  const imgErr = b.events.slice(evMark2)
    .filter(e => e.method === 'Log.entryAdded' && e.params.entry.level === 'error')
    .map(e => e.params.entry.text.slice(0, 200))
    .filter(l => !paramNoise.test(l));
  say('照片期间日志', JSON.stringify({ 页面报错: imgErr }));
  check('照片通道全程没有页面级报错', imgErr.length === 0, imgErr);
  check('照片之后没有原生崩溃', fatalLines(serial).length === 0, fatalLines(serial).slice(0, 3));
}

// ---------- 8) 收尾：设备回到默认视口，仓库账本基线没被碰 ----------
b.close();
shell(serial, 'wm size reset');
shell(serial, 'wm density reset');
execFileSync(ADB, ['-s', serial, 'forward', '--remove-all'], { encoding: 'utf8' });
const baseAfter = fs.statSync(seedSrc);
check('仓库账本基线没被设备套件写坏',
  baseAfter.size === baseBefore.size && baseAfter.mtimeMs === baseBefore.mtimeMs,
  { before: [baseBefore.size, baseBefore.mtimeMs], after: [baseAfter.size, baseAfter.mtimeMs] });

if (fail.length) {
  console.error(`\n安卓端回归 ${fail.length} 项未过：`);
  for (const f of fail) console.error('  FAIL ' + f);
  process.exit(1);
}
say('\n✓ 安卓端回归通过：打包资产冷启动无崩溃、记一笔落进沙盒、五档视口与桌面共用同一批探针全绿、长按与明细窗口在触屏上成立、扫描件 PDF 与 EXIF 竖放的手机照片都在 WebView 里出得来待复核队列且冷启动仍记得确认。');
