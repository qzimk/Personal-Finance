// 预览窗口：开一个**看得见**的浏览器，按窗口梯度的某一档摆好真实视口，连着 dev server 或 dist。
// 为什么非得是真窗口、而不是页面里塞一个缩放框：档位是 innerWidth/innerHeight 算出来的，
// 假的视口验不出五档梯度；而设备套件跑的是打进 APK 的资产，改一行 CSS 要重装一次，不适合边改边看。
// 窗口的实际尺寸靠 CDP 摆（--window-size 会被会话恢复带偏，见下面那两轮），不是靠 Emulation 假装视口。
// 用法：node tests/tools/preview.mjs [档位] [--scale=小|中|大] [--dpr=2] [--dist] [--list]
//   档位：pc | tablet-l | square | tablet-p | phone | android（=phone + 安卓 UA 与触屏）
//   --dpr：设备像素比覆盖（CDP），验「高分小屏默认给中」这类 DPI 判据时用；
//   不给就维持强制 dpr=1，否则 Windows 显示缩放会让窗口像素和 CSS 像素两套数对不上。
// 边改边看：默认连 vite dev server（HMR），Ctrl-C 一起收掉。
// 两端都带 ?kernel=local 直连本端内核：vite 没配 /api，HTTP 内核拿不到账本——refresh 的失败
// 只会在 #scanSummary 里留一句话，renderAll 不跑，看板永远是空的（这次实测踩到的就是它）。
// 本端内核的账本在临时 profile 的 IndexedDB 里，谁的真实账本都碰不到；第一次启动是空账本，
// dev 形态下顺带铺一份确定性的示例数据（走应用自己的记账通道），dist 出货形态是 IIFE 拿不到通道，如实说明。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connect } from './cdp.mjs';

// 五档的判据在 web/layout.ts 的 tierOf()（宽高比 1.5 / 1.25 / 0.83 / 2:3，外加短边 520 与宽度 1280 两条护栏）。
// 这里的尺寸是按判据反推出来的，注释里写清落在哪一档，别改了判据却没人回头动这张表。
const PRESETS = {
  'pc':       { w: 1600, h: 900,  touch: false, label: 'PC横（ar 1.78 · w≥1280）' },
  'tablet-l': { w: 1180, h: 820,  touch: true,  label: '平板横（ar 1.44 · w<1280）' },
  'square':   { w: 1000, h: 1000, touch: false, label: '近似正方形（ar 1.0）' },
  'tablet-p': { w: 820,  h: 1180, touch: true,  label: '平板竖（ar 0.69）' },
  'phone':    { w: 412,  h: 915,  touch: true,  label: '手机竖（ar 0.45 · 短边<520）' },
  'android':  { w: 412,  h: 915,  touch: true,  label: '手机竖 · 安卓 UA', ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36' },
};
const SCALES = { '小': 'sm', '中': 'md', '大': 'lg', sm: 'sm', md: 'md', lg: 'lg', small: 'sm', mid: 'md', large: 'lg' };

const argv = process.argv.slice(2);
const opt = name => {
  const a = argv.find(s => s.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
if (argv.includes('--list')) {
  for (const [k, v] of Object.entries(PRESETS)) console.log(`${k.padEnd(9)} ${v.w}×${v.h} 触屏:${v.touch ? '是' : '否'}  ${v.label}`);
  process.exit(0);
}
const named = argv.find(a => !a.startsWith('--'));
const presetKey = named || 'android';
const preset = PRESETS[presetKey];
if (!preset) {
  console.error(`没有「${presetKey}」这一档；可选：${Object.keys(PRESETS).join(' / ')}`);
  process.exit(1);
}
const scaleArg = opt('scale');
const scale = scaleArg ? SCALES[scaleArg] : null;
if (scaleArg && !scale) {
  console.error(`--scale 只认 小/中/大（给了「${scaleArg}」）`);
  process.exit(1);
}
const dprArg = opt('dpr');
const dpr = dprArg ? Number(dprArg) : null;
if (dprArg && !(dpr > 0)) {
  console.error(`--dpr 要一个正数（给了「${dprArg}」）`);
  process.exit(1);
}

// Chrome 优先，退到 Edge：这台机器上有 Chrome，但预览工具不该假设用户名
const BIN = [
  '<PROGRAMFILES>/Google/Chrome/Application/chrome.exe',
  '<PROGRAMFILES_X86>/Google/Chrome/Application/chrome.exe',
  `${os.homedir()}/AppData/Local/Google/Chrome/Application/chrome.exe`,
  '<PROGRAMFILES_X86>/Microsoft/Edge/Application/msedge.exe',
  '<PROGRAMFILES>/Microsoft/Edge/Application/msedge.exe',
].find(p => fs.existsSync(p));
if (!BIN) { console.error('没找到 Chrome / Edge，开不了预览窗口'); process.exit(1); }

const children = [];
const killAll = () => { for (const c of children) { try { c.kill(); } catch {} } };
process.on('SIGINT', () => { killAll(); process.exit(0); });
process.on('SIGTERM', () => { killAll(); process.exit(0); });

const waitHttp = async url => {
  for (let i = 0; i < 240; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
};

// 默认 vite dev server（改了 CSS 立刻反映到窗口里）；--dist 走 Express 壳 + 出货形态
let target;
if (argv.includes('--dist')) {
  const port = Number(opt('port') || 8321);
  target = { url: `http://127.0.0.1:${port}/index.html`, probe: `http://127.0.0.1:${port}/index.html` };
  children.push(spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: String(port), PF_STATIC_DIR: path.resolve('dist') }, stdio: 'ignore',
  }));
} else {
  const port = Number(opt('port') || 5273);
  target = { url: `http://127.0.0.1:${port}/public/index.html`, probe: `http://127.0.0.1:${port}/public/` };
  children.push(spawn(process.execPath, [path.resolve('node_modules/vite/bin/vite.js'),
    '--port', String(port), '--strictPort'], { stdio: 'ignore' }));
}
console.log(`页面：${target.url}（${argv.includes('--dist') ? 'dist 出货形态' : 'dev server，改完自动刷新'}）`);
if (!await waitHttp(target.probe)) {
  console.error(`服务起不来：${target.probe}`);
  killAll();
  process.exit(1);
}
const q = new URLSearchParams();
if (scale) q.set('scale', scale);
q.set('kernel', 'local');   // 两端都直连本端内核：vite 没有 /api，Express 壳在这里只当静态文件宿主
const url = `${target.url}${q.size ? '?' + q : ''}`;

// OCR 与 pdf.js 的三方资产在出货形态是真实文件，在 dev 靠 vite 中间件代理。中间件的挂载前缀
// 会被 connect 剥掉，拼路径时多补一层目录就会恒 404——而页面不报错，只是扫描件导入 0 行，
// 对着空看板猜不出原因（2026-10-29 实测到的就是这个）。开工前先探一次，坏在明处。
if (!argv.includes('--dist')) {
  const origin = new URL(target.url).origin;
  const assets = ['/vendor/tesseract/tesseract.min.js', '/vendor/tesseract/worker.min.js',
    '/vendor/tesseract/tesseract-core-simd-lstm.wasm.js', '/vendor/tesseract/tessdata/chi_sim.traineddata.gz',
    '/vendor/pdf.worker.mjs', '/vendor/cmaps/UniGB-UCS2-H.bcmap', '/vendor/unrar.wasm'];
  const bad = [];
  for (const a of assets) {
    const s = await fetch(origin + a).then(r => r.status).catch(() => 0);
    if (s !== 200) bad.push(`${a} → ${s}`);
  }
  console.log(bad.length
    ? `!! 本端解析要用的资源在 dev 取不到：${bad.join('；')}——扫描件会导入 0 行、压缩包里的 .rar 跳过，页面不会报错`
    : `资源探测：${assets.length} 项全部 200（OCR / pdf.js / unrar 在本端可用）`);
}

// 独立临时 profile：不带插件、不动用户自己的 Chrome 配置，也才敢开着调试端口
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-preview-'));
const PORT = 9340;
const flags = [
  `--app=${url}`,
  // 只是起始尺寸：真正对齐档位靠下面那两轮 Browser.setWindowBounds
  `--window-size=${preset.w},${preset.h}`,
  `--window-position=${opt('x') || 60},${opt('y') || 40}`,
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  // 强制 dpr=1：否则 Windows 的显示缩放会让「窗口像素」和「CSS 像素」两套数对不上
  '--force-device-scale-factor=1',
  '--no-first-run', '--no-default-browser-check',
];
if (preset.ua) flags.push(`--user-agent=${preset.ua}`);
const browser = spawn(BIN, flags, { stdio: 'ignore' });
children.push(browser);

let b;
// 冷启动的 vite 第一次要把整棵模块图现场转译，可能比 40 秒慢；等不到就重载一次再等，
// 还不行才认输——别把「第一次慢」误报成「页面坏了」。
const READY = () => document.querySelectorAll('.panel').length >= 2
  && !!document.documentElement.dataset.tier;
async function waitReady(ms = 90000) {
  try { return await b.waitFor(READY, ms); }
  catch {
    await b.send('Page.reload', { ignoreCache: true }).catch(() => {});
    return b.waitFor(READY, ms);
  }
}
try {
  b = await connect(PORT, { tries: 160 });
} catch (e) {
  console.error(`连不上预览窗口的调试端口（${PORT}）：${e.message}`);
  killAll();
  process.exit(1);
}
try {
  await waitReady();
} catch (e) {
  console.error(`预览页面没就绪（${e.message}）：看板一直没渲染出来，多半是页面自身报错了`);
  killAll();
  process.exit(1);
}

// 视口用 CDP 摆，不靠 --window-size：那条开关会被会话恢复与外框装饰带偏（实测请求 412×915 却得到 1058×876）。
// 先按「外框=请求尺寸」摆一次，量出内外之差，再补一次，让 innerWidth/innerHeight 正好等于档位想要的那对数。
const inner = () => b.eval(() => ({ w: innerWidth, h: innerHeight }));
async function setSize(w, h) {
  const { windowId } = await b.send('Browser.getWindowForTarget');
  await b.send('Browser.setWindowBounds', { windowId, bounds: { width: w, height: h, windowState: 'normal' } });
  await new Promise(r => setTimeout(r, 350));
  return inner();
}

// 触屏同样走 CDP：--blink-settings 那串在这台 Chrome 上没生效（ontouchstart 仍是 false）。
// 装成触屏不是为了好看——attachLongPress 对 pointerType==='mouse' 直接放行，
// 不装就永远走不到长按那条分支，预览里点出来的和设备上跑的不是一回事。
if (preset.touch) {
  await b.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }).catch(() => {});
  await b.send('Emulation.setEmitTouchEventsForMouse', { enabled: true, configuration: 'mobile' }).catch(() => {});
  // ontouchstart 是页面上下文创建时就装好的全局属性：装完触屏不重载，页面看到的还是鼠标
  await b.send('Page.reload', { ignoreCache: true });
  await waitReady();
}
// DPI 覆盖放最后：width/height 给 0 表示不动视口，只换像素比
if (dpr) {
  await b.send('Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: dpr, mobile: false }).catch(() => {});
  await new Promise(r => setTimeout(r, 400));
}

// 空账本铺一份示例数据，看板才有图表可看。dev 的 app.js 被 vite 当模块加载，页面全局里没有
// api/refresh，所以在页面里动态 import 同一套本端内核来记账；铺完重载，让应用自己读到这批数据。
// 出货形态（IIFE）没有可 import 的内核源文件，import 失败就如实说明。数据是确定性伪随机：
// 同一次会话反复跑铺出来都一样；只落在本窗口临时 profile 的 IndexedDB，谁的真实账本都碰不到。
let seeded;
try {
  seeded = await b.eval(async () => {
    const { localKernel } = await import('./src/kernel.js');
    const { browserHost } = await import('./src/host-browser.js');
    const { createStore } = await import('../core/store.js');
    const host = await browserHost();
    const k = localKernel({ store: await createStore({ persist: host.persist, persistUi: host.persistUi }), host });
    const s = await k.getState();
    if ((s.transactions || []).length) return { skip: '账本里已有数据，不重复铺' };
    let seed = 20261027;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = a => a[Math.floor(rnd() * a.length)];
    const CATS = [
      ['餐饮', ['楼下快餐', '外卖平台', '火锅店', '面包房']],
      ['交通', ['地铁', '网约车', '加油站', '共享单车']],
      ['日用', ['连锁超市', '电商购物', '药店', '五金店']],
      ['娱乐', ['电影院', '视频会员', '健身房', '桌游吧']],
      ['通讯', ['话费充值', '宽带续费']],
    ];
    const ACCOUNTS = ['微信支付', '支付宝', '银行卡'];
    const dstr = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const now = new Date();
    let n = 0;
    for (let m = 7; m >= 0; m--) {
      const base = new Date(now.getFullYear(), now.getMonth() - m, 1);
      const days = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
      await k.createTransaction({ date: dstr(new Date(base.getFullYear(), base.getMonth(), 10)), direction: 'income',
        amount: 12000 + Math.round(rnd() * 1800), category: '工资', counterparty: '公司发薪', account: '银行卡', description: '月薪' });
      await k.createTransaction({ date: dstr(new Date(base.getFullYear(), base.getMonth(), 2)), direction: 'expense',
        amount: 2600, category: '房租', counterparty: '房东', account: '银行卡', description: '月租' });
      n += 2;
      const cnt = 12 + Math.floor(rnd() * 8);
      for (let i = 0; i < cnt; i++) {
        const [category, cps] = pick(CATS);
        await k.createTransaction({ date: dstr(new Date(base.getFullYear(), base.getMonth(), 1 + Math.floor(rnd() * days))),
          direction: 'expense', amount: Math.round((5 + rnd() * 245) * 10) / 10,
          category, counterparty: pick(cps), account: pick(ACCOUNTS), description: '' });
        n++;
      }
    }
    const s2 = await k.getState();
    return { added: n, total: (s2.transactions || []).length };
  });
} catch (e) {
  seeded = { skip: `铺不了示例数据（${String(e.message).slice(0, 80)}），账本保持为空` };
}
console.log(`示例数据：${seeded.skip || `铺了 ${seeded.added} 笔（账本现共 ${seeded.total} 笔，只在本窗口的 IndexedDB）`}`);
if (seeded.added) {
  await b.send('Page.reload', { ignoreCache: true });
  await waitReady();
}
// 尺寸摆在最后：触屏重载、铺数据都要时间，窗口动画与人手也可能中途动过它——
// 落定前再摆正并循环校正到精确值，报告里量到的才是这一档真实的几何。
// 直接量到请求值立刻收手；差一轮补一轮，三轮还不到就如实带着误差进报告。
async function alignSize(w, h) {
  let got = await setSize(w, h);
  for (let i = 0; i < 3 && (got.w !== w || got.h !== h); i++) {
    got = await setSize(w + (w - got.w), h + (h - got.h));
  }
  return got;
}
const landed = await alignSize(preset.w, preset.h);

const SCALE_LABEL = { sm: '小', md: '中', lg: '大' };
const env = await b.eval(() => ({
  tier: document.documentElement.dataset.tier,
  scale: document.documentElement.dataset.scale || '(未实现)',
  w: innerWidth, h: innerHeight, dpr: devicePixelRatio,
  touch: 'ontouchstart' in window, coarse: matchMedia('(pointer: coarse)').matches,
  ua: navigator.userAgent.slice(0, 40),
}));
console.log(`请求 ${preset.w}×${preset.h}${dpr ? `@${dpr}` : ''}（${preset.label}）→ 实测视口 ${env.w}×${env.h} · 档位 ${env.tier} · 显示大小 ${env.scale}${SCALE_LABEL[env.scale] ? `(${SCALE_LABEL[env.scale]})` : ''} · dpr=${env.dpr}`);
console.log(`触屏：ontouchstart=${env.touch} · pointer:coarse=${env.coarse} · dpr=${env.dpr} · UA ${env.ua}`);
const wantTier = presetKey === 'android' ? 'phone' : presetKey;
if (env.tier !== wantTier) console.log(`!! 实测档位是 ${env.tier}，不是 ${wantTier}——这一档没预览成`);
if (env.w !== preset.w || env.h !== preset.h) console.log(`!! 视口没对准：要 ${preset.w}×${preset.h}，实测 ${env.w}×${env.h}（校正值 ${landed.w}×${landed.h}）——窗口被动画或人手动过，这组的档位与显示大小不可作数`);
if (preset.touch && !env.touch) console.log('!! 触屏没装上（ontouchstart=false）：长按路径在窗口里点不出来，别按「设备上也是这样」判断');
if (preset.touch && env.touch) console.log('  触屏档下鼠标即手指：右键不弹菜单，长按才弹——这就是设备上的行为，不是窗口坏了');
if (scale && env.scale !== scale) console.log(`!! ?scale=${scale} 没生效（页面当前 ${env.scale}）——这一档没预览成，别说成「看到了${scaleArg}档」`);
if (dpr && Math.abs(env.dpr - dpr) > 0.01) console.log(`!! dpr 覆盖没生效（要 ${dpr}，实测 ${env.dpr}）——DPI 判据验不了，别按覆盖后的结论判断`);
console.log('窗口开着，Ctrl-C 收掉（服务与浏览器一起退）。');
await new Promise(() => {});
