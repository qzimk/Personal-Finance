// 打包配置回归（不启动浏览器）：有几条设置只在「装完的应用」里生效，无头 Chrome 跑的是浏览器内核，
// 永远测不到它们——CSP 那条靠 tests/tools/csp.mjs 在真实页面里补，这里补另一类：拖拽。
//
// 用户 2026-10-27 报的 P2：浏览器里卡片能拖，安装之后的应用里拖不动。
// 原因是 Tauri 的窗口默认 dragDropEnabled: true——为把「文件拖进窗口」的事件交给 Rust，
// 它替换掉了 WebView2 自己的拖放处理，代价是 DOM 的 HTML5 拖拽（draggable / dragstart / drop）整个失效。
// 卡片排序与「整理卡片」用的正是 HTML5 拖拽，所以必须显式关掉这一位。
// 用法：node tests/packaging.test.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const windows = conf?.app?.windows || [];
const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

// 1) 前端确实靠 HTML5 拖拽排卡片——这条配置是有承重作用的，不是随手加的
ok('卡片用的是 HTML5 拖拽（draggable + dragstart/drop）',
  // 断言行为而不是引号风格：public/app.js 现在是打包产物，bundler 统一输出双引号
  /div\.draggable = true/.test(appJs)
  && /addEventListener\(['"]dragstart['"]/.test(appJs)
  && /addEventListener\(['"]drop['"]/.test(appJs));

// 2) 每个窗口的 dragDropEnabled 都要显式写 false（缺字段=按 true 读，等于没修）
ok('打包配置里存在窗口定义', windows.length > 0, windows.length);
for (const w of windows) {
  ok(`窗口 ${w.label} 关掉了 Tauri 的拖放接管（dragDropEnabled: false）`,
    w.dragDropEnabled === false, { label: w.label, dragDropEnabled: w.dragDropEnabled });
}

// 3) 没走 Tauri 的文件拖入事件——哪天要用它，得另开一个窗口或改用别的入口，别把这一位打开
const src = ['public', 'core', 'server', 'hosts'].flatMap(d =>
  fs.readdirSync(path.join(ROOT, d), { recursive: true })
    .filter(f => /\.(js|mjs)$/.test(String(f)))
    .map(f => path.join(ROOT, d, String(f))));
const users = src.filter(f => /onDragDropEvent|drag-drop/.test(fs.readFileSync(f, 'utf8')));
ok('没有代码依赖 Tauri 的 drag-drop 事件（关掉它不丢功能）', users.length === 0, users);

// 4) 别用编程方式建窗口：那样窗口配置里的这一位不生效（Tauri issue #13761）
const rust = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8');
ok('窗口由配置声明而不是代码 WebviewWindowBuilder（否则 flag 不生效）',
  !/WebviewWindowBuilder/.test(rust));

// 5) OCR vendor 资产随包分发：缺一个，扫描件/照片导入就是坏的；引擎必须保持懒加载，
//    index.html 静态引入会让快照导出带上一个打不开的 <script src>
const ocrVendor = path.join(ROOT, 'public', 'vendor', 'tesseract');
for (const f of ['tesseract.min.js', 'worker.min.js',
  'tesseract-core-relaxedsimd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm',
  'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm',
  'tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm',
  'tessdata/chi_sim.traineddata.gz', 'tessdata/eng.traineddata.gz']) {
  ok(`OCR vendor 资产存在：${f}`, fs.existsSync(path.join(ocrVendor, ...f.split('/'))));
}
const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
ok('index.html 不静态引入 OCR 引擎（host-ocr.js 懒加载，快照不受影响）', !/tesseract/i.test(indexHtml));
ok('vite distMirror 镜像 OCR 资产目录', /vendor', 'tesseract/.test(fs.readFileSync(path.join(ROOT, 'vite.config.js'), 'utf8')));

// 5b) 上面数的是「文件在不在」，这一组数的是「这一端取不取得到」。dev 形态（npm run dev / 预览窗口）
//     没有真实 vendor 目录，靠 vite 中间件按 URL 代理——挂载前缀会被 connect 剥掉，拼路径时多补一层
//     就一直 404。2026-10-29 用户报「示例文件解析不出来」正是这条：/vendor/tesseract/* 取不到，
//     OCR 引擎起不来，四份扫描件导入 0 行，而页面不报错。按前端写死的每个 URL 走一遍解析规则。
const { vendorFile } = await import('../vite.config.js');
const vendorUrls = [...new Set(['public/index.html', 'public/src/host-browser.js', 'public/src/host-ocr.js',
  'public/src/host-tauri.js', 'public/src/kernel.js']
  .flatMap(f => [...fs.readFileSync(path.join(ROOT, f), 'utf8')
    .matchAll(/\/vendor\/([A-Za-z0-9._/-]+)/g)].map(m => m[1])))];
ok('前端确实按字面写出了 /vendor 资源（这条检查有承重对象）', vendorUrls.length >= 7, vendorUrls);
for (const u of vendorUrls) {
  if (u.endsWith('/')) {
    // cmaps/ 与 corePath、langPath 交给三方库自己拼文件名：用目录里一个真文件当探针
    const probe = u === 'cmaps/' ? 'cmaps/UniGB-UCS2-H.bcmap'
      : u.endsWith('tessdata/') ? `${u}chi_sim.traineddata.gz` : `${u}worker.min.js`;
    ok(`dev 端 /vendor/${u} 目录可达（探针 ${probe}）`, !!vendorFile(probe), probe);
    continue;
  }
  ok(`dev 端 /vendor/${u} 解析到真实文件`, !!vendorFile(u), u);
}
ok('dev 端 /vendor 拒绝路径穿越', !vendorFile('../package.json'));

// 6) 版本号有四处抄写（tauri.conf.json / package.json / Cargo.toml / 账户设置里那行人读的话），
//    抄错的那一处正是用户会拿来问「我装的到底是不是新版」的地方，所以逐字对齐
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const cargo = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
const appLine = (indexHtml.match(/id="appVersion">([^<]*)/) || [])[1] || '';
const shown = (appLine.match(/^版本 ([\d.]+)/) || [])[1];
ok('账户设置里的版本号与打包配置逐字一致',
  shown === conf.version && shown === pkg.version
  && new RegExp(`^version = "${conf.version}"$`, 'm').test(cargo),
  { shown, conf: conf.version, pkg: pkg.version, cargo: (cargo.match(/^version = "([\d.]+)"/m) || [])[1] });
// 「OCR 版」是这一轮的发版主题（不是平行独立版本：identifier 与数据目录都跟着包名走，改不得）
ok('发版主题标在窗口标题、标签页与账户设置里',
  windows[0].title === '个人记账财报看板 · OCR 版'
  && /<title>个人记账财报看板 · OCR 版<\/title>/.test(indexHtml)
  && /OCR 版/.test(appLine) && conf.productName === '个人记账财报看板',
  { title: windows[0].title, productName: conf.productName, appLine });

// 7) 照片入口的三处过滤器必须读同一份表：内核闸门（IMPORT_EXTS）、网页 <input accept>、
//    Tauri 原生对话框 filters。对不齐的表现是：对话框里选得到的文件在内核那儿被拒；
//    反方向更糟——文件夹扫描若也收照片，一次重扫就会静默烧掉几分钟 OCR
const { SCAN_EXTS, IMPORT_EXTS } = await import('../core/scan.js');
const accept = (indexHtml.match(/id="billFileInput"[^>]*accept="([^"]*)"/) || [])[1] || '';
const acceptList = accept.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
ok('网页文件选择器的 accept 与内核导入白名单逐项一致',
  acceptList.length === IMPORT_EXTS.length && IMPORT_EXTS.every(e => acceptList.includes(e.toLowerCase())),
  { acceptList, IMPORT_EXTS });
const photoExts = ['.jpg', '.jpeg', '.png'];
ok('照片在单文件导入白名单里，但不在文件夹扫描里',
  photoExts.every(e => IMPORT_EXTS.includes(e)) && photoExts.every(e => !SCAN_EXTS.includes(e)),
  { SCAN_EXTS, IMPORT_EXTS });
const tauriSrc = fs.readFileSync(path.join(ROOT, 'public', 'src', 'host-tauri.js'), 'utf8');
ok('Tauri 原生对话框的过滤器引用同一份 IMPORT_EXTS（不许抄一份走）',
  /import\s*\{[^}]*IMPORT_EXTS[^}]*\}\s*from\s*'[^']*core\/scan\.js'/.test(tauriSrc)
    && /filters:\s*\[\{\s*name:[^}]*extensions:\s*IMPORT_EXTS\.map/.test(tauriSrc),
  tauriSrc.match(/filters:[^\n]*/)?.[0]);
const dialogTitle = tauriSrc.match(/title:\s*'选择账单文件或照片'/) ? '选择账单文件或照片' : '';
const btnLabel = (indexHtml.match(/id="btnImportFile"[^>]*>([^<]*)/) || [])[1] || '';
ok('两个文件入口（按钮与原生对话框）说的是同一句话', dialogTitle === '选择账单文件或照片'
  && btnLabel.startsWith('选择账单文件或照片'), { dialogTitle, btnLabel });

// 8) 应用图标有两棵树，只有一棵真的进 APK——2026-11-01 那次「桌面是新图、手机还是 Tauri 默认图」就是这么来的：
//    · src-tauri/icons/android/**  入库，是图标的版本源；
//    · src-tauri/gen/android/app/src/main/res/mipmap-*  不入库（gen/ 整个 ignore），gradle 实际打的是这份。
//    两棵树谁也不自动跟谁走：`tauri icon` 在有移动工程时把安卓图写进 gen 那侧（icons/android 原地不动），
//    而 `tauri android init` 建工程时往 gen 里放的是框架默认图，不读 icons/android。
//    所以换完图标必须两处对齐，判据也只能是逐字节比：不一致的那天，手机上就是上一版图。
//    gen/ 不存在（没跑过 android init 的机器）就跳过，别把桌面端的测试卡在这儿。
const genRes = path.join(ROOT, 'src-tauri', 'gen', 'android', 'app', 'src', 'main', 'res');
if (fs.existsSync(genRes)) {
  const drift = [];
  // 两棵树里同名同路径的文件一律逐字节比：mipmap-* 的 PNG、anydpi 的 xml、values 里那个底色，一个都不放过
  for (const dir of fs.readdirSync(path.join(ROOT, 'src-tauri', 'icons', 'android'))) {
    for (const name of fs.readdirSync(path.join(ROOT, 'src-tauri', 'icons', 'android', dir))) {
      const a = path.join(ROOT, 'src-tauri', 'icons', 'android', dir, name);
      const b = path.join(genRes, dir, name);
      if (!fs.statSync(a).isFile() || !fs.existsSync(b)) continue;
      if (!fs.readFileSync(a).equals(fs.readFileSync(b))) drift.push(`${dir}/${name}`);
    }
  }
  ok('安卓真正打进 APK 的图标与 icons/android 逐字节一致', drift.length === 0, drift);
} else {
  console.log('（跳过 gen/android 图标比对：这台机器还没跑过 tauri android init）');
}

console.log(`\n打包配置回归${fails.length ? '失败' : '通过'}：${pass} 项${fails.length ? `，失败 ${fails.length} 项` : ''}。`);
console.log('装完才生效的坑已钉住：Tauri 接管拖放会让 HTML5 拖拽失效，卡片就拖不动；换图标要连 gen/android 那份 res 一起换。');
for (const f of fails) console.log('  FAIL ' + f);
process.exit(fails.length ? 1 : 0);
