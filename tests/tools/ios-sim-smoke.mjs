// iOS 端冒烟（dev tool only，只在 macOS runner 上跑得动）：
// 装进模拟器 → 启动 → 看它活着、没崩、把账本写进了沙盒 → 每台设备留一张截图。
// 与安卓套件（android-ui.mjs）的分工要说清楚，别把这块说成「iOS 也回归过了」：
//  ✗ WKWebView 不说 CDP：没有 Input / Emulation 域，tests/tools/layout-probe.mjs 那批几何探针
//    和「长按合成 contextmenu」这类触屏断言在 iOS 上根本发不出去，要做得另接 Appium/XCUITest。
//  ✓ 这一层验的是只有 iOS 才有的事：Xcode 工程能不能编出来、装进去起不起得来、
//    原生侧崩没崩（logcat 在 iOS 换成 crash report）、宿主给的数据目录能不能落盘。
// 前置：先有一份用 xcodebuild 编出来的 .app（工作流里那一步负责），本机至少有一个 iPhone 与一个 iPad 模拟器。
// 用法：node tests/tools/ios-sim-smoke.mjs <.app 路径> [截图目录]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BUNDLE = 'com.personalfinance.dashboard';
const APP = process.argv[2];
if (!APP || !fs.existsSync(APP)) {
  console.error(`用法：node tests/tools/ios-sim-smoke.mjs <.app 路径>（给了「${APP || '(空)'}」，这台机器上没有）`);
  process.exit(1);
}

const fail = [];
const check = (name, cond, detail) => {
  if (!cond) fail.push(name + (detail == null ? '' : ' :: ' + JSON.stringify(detail)));
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ' ' + JSON.stringify(detail)}`);
};
const xcrun = args => execFileSync('xcrun', args, { encoding: 'utf8', maxBuffer: 64 << 20 });
// simctl 在「设备不存在 / 已在跑」这类情况下用非零码说话，而这里要的正是它的输出，失败不该把脚本掀翻
const simctl = (args, tolerate = true) => {
  try { return xcrun(['simctl', ...args]).replace(/\r/g, ''); }
  catch (e) {
    const out = `${e.stdout || ''}${e.stderr || ''}`.replace(/\r/g, '');
    if (!tolerate) throw new Error(`simctl ${args.join(' ')} 失败：${out.slice(0, 400)}`);
    return out;
  }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 设备按「机型家族」挑，名字与 UDID 都不写死：runner 上的 Xcode 版本会变，可用机型名跟着变。
// 实测口径来自 GitHub 镜像清单——macos-15 上只有 iPhone 16 系列，写死「iPhone 15」会一台都挑不出来。
// 一窄一宽两台：手机竖档与平板横档在 iOS 上是两套布局，只测一台等于没测梯度。
const FAMILIES = [
  { tag: 'phone', re: /^iPhone(?! Play)/ },
  { tag: 'tablet', re: /^iPad/ },
];
// 同名家族里多档时取名字最短的那台：小屏更容易把挤不下的东西挤出来
const pickFor = (list, re) => list
  .filter(d => d.isAvailable !== false && re.test(d.name))
  .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))[0];
const devices = JSON.parse(simctl(['list', 'devices', '--json'], false)).devices;
const runtimes = Object.entries(devices)
  .filter(([rt, list]) => /iOS-/.test(rt) && FAMILIES.every(f => pickFor(list, f.re)))
  .sort(([a], [b]) => a.localeCompare(b));
if (!runtimes.length) {
  console.error(`没有一个同时给得出 iPhone 与 iPad 的 iOS 模拟器运行时；现有：${Object.keys(devices).join(', ') || '（一个都没有）'}`);
  process.exit(1);
}
const runtime = runtimes[runtimes.length - 1][0];
const targets = FAMILIES
  .map(f => ({ ...pickFor(devices[runtime], f.re), tag: f.tag }))
  .filter(Boolean);
// 少一台就要说出来：只跑成一台等于没跑梯度，静默降级的绿灯最坑人
if (targets.length < FAMILIES.length) {
  console.error(`!! ${runtime} 下只凑到 ${targets.map(t => t.name).join(' / ') || '一台都没有'}，`
    + '窄/宽两档只验到一部分');
}
if (!targets.length) {
  console.error(`一台目标模拟器都没有；${runtime} 下现有：${devices[runtime].map(d => d.name).join(', ')}`);
  process.exit(1);
}
console.log(`运行时 ${runtime} · 设备 ${targets.map(t => `${t.name}(${t.udid.slice(0, 8)})`).join(' / ')}`);

const shots = process.argv[3] || path.join('tests', 'tools', 'out');
fs.mkdirSync(shots, { recursive: true });

for (const dev of targets) {
  const tag = dev.name.replace(/\s+/g, '-');
  console.log(`\n—— ${dev.name} ——`);
  simctl(['shutdown', dev.udid]);
  simctl(['erase', dev.udid]);            // 每次都要一台新机：上一轮的账本会把「首屏」的说法变成假话
  simctl(['boot', dev.udid], false);
  // bootstatus -b 自己阻塞到设备起得来，比「轮询 60 次、到点就走」靠谱：
  // 数完就放弃是静默降级——后面每一步都会红，但报出来的原因全是「没起来」的下游症状
  simctl(['bootstatus', dev.udid, '-b']);
  const booted = JSON.parse(simctl(['list', 'devices', '--json'], false)).devices[runtime]
    .some(d => d.udid === dev.udid && d.state === 'Booted');
  check(`${dev.name}：模拟器起来了`, booted, 'bootstatus 返回了，状态却不是 Booted');
  if (!booted) continue;
  const installOut = simctl(['install', dev.udid, APP]);
  check(`${dev.name}：.app 装得进去`, !installOut.includes('Unable to') && !installOut.includes('Error'),
    installOut.slice(0, 200) || '(无输出)');

  // 崩溃报告是 iOS 这边的 logcat：启动前先记下目录里已有什么，事后多出来的才是这一轮的。
  // 路径按宿主的家目录算，不写死 /Users/xxx——runner 上的用户名不是常量
  const crashRoot = path.join(os.homedir(), 'Library/Developer/CoreSimulator/Devices',
    dev.udid, 'data/Library/Logs/DiagnosticReports');
  const before = fs.existsSync(crashRoot) ? fs.readdirSync(crashRoot) : [];
  // simctl launch 成功时给的是「<bundle>: 12345」，失败时给的是错误文本并且非零码退出；
  // 只 grep 包名会把失败也读成通过，所以按冒号后面的进程号判
  const launch = simctl(['launch', dev.udid, BUNDLE]);
  const pid = (/:\s*(\d+)\s*$/m.exec(launch) || [])[1] || '';
  check(`${dev.name}：能启动（launch 给出了进程号）`, !!pid, launch.slice(0, 200));
  await sleep(6000);                       // 给首屏渲染与落盘留出时间
  check(`${dev.name}：六秒后还在跑`, simctl(['spawn', dev.udid, 'launchctl', 'list'])
    .includes(BUNDLE), '(launchctl 里找不到这个包)');

  // 数据目录在哪由宿主决定，不写死：让应用自己告诉我们（与安卓套件同一口径）
  const container = simctl(['get_app_container', dev.udid, BUNDLE, 'data']).trim();
  const ledger = container && fs.existsSync(container)
    ? execFileSync('find', [container, '-name', 'state.json'], { encoding: 'utf8' })
        .replace(/\r/g, '').split('\n').filter(Boolean)[0] || '' : '';
  check(`${dev.name}：沙盒里落了 state.json（宿主的持久化路径写得通）`, !!ledger,
    { container: container.slice(0, 120), ledger: (ledger || '').slice(0, 120) });
  const fresh = fs.existsSync(crashRoot) ? fs.readdirSync(crashRoot).filter(f => !before.includes(f)) : null;
  check(`${dev.name}：没有新的崩溃报告`, fresh === null || fresh.length === 0,
    fresh === null ? '(报告目录不存在，按没有崩处理)' : fresh);

  const shot = path.join(shots, `ios-${tag}.png`);
  simctl(['io', dev.udid, 'screenshot', shot]);
  check(`${dev.name}：截图留档`, fs.existsSync(shot), shot);
  console.log(`  截图 ${shot}`);
  simctl(['shutdown', dev.udid]);
}

if (fail.length) {
  console.error(`\niOS 端冒烟 ${fail.length} 项未过：`);
  for (const f of fail) console.error('  FAIL ' + f);
  process.exit(1);
}
console.log('\n✓ iOS 端冒烟通过：Xcode 工程编得出来、两台模拟器装得上起得来、宿主数据目录落得盘、没有崩溃报告。');
console.log('  注意：这一层不含布局断言——WKWebView 不说 CDP，五档梯度与触屏长按的回归只在安卓与桌面跑。');
