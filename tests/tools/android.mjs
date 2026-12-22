// adb 侧的设备接线（dev tool only）：认设备 → 装 APK → 冷启动 → 把 WebView 的 devtools 套接字转发到本机端口。
// 为什么不用 Appium / UIAutomator：Tauri 的界面全在 WebView 里，原生层只有一个 Activity，
// 原生驱动拿不到任何看板元素；转发 CDP 之后，tests/tools 里那批断言在无头 Chrome、模拟器、真机上是同一套。
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import os from 'node:os';

export const PKG = 'com.personalfinance.dashboard';

// adb 位置按当前机器现场解析：PF_ADB 显式指定 > PATH 里能跑 > 用 ANDROID_HOME/ANDROID_SDK_ROOT
// 和各平台默认 SDK 目录拼出来。不写死盘符，也不假设用户名
const ADB_NAME = process.platform === 'win32' ? 'adb.exe' : 'adb';
export function adbPath() {
  if (process.env.PF_ADB) return process.env.PF_ADB;
  try {
    execFileSync(ADB_NAME, ['version'], { stdio: 'ignore' });
    return ADB_NAME;
  } catch { /* PATH 里没有 adb，继续找 SDK 目录 */ }
  const sdkDirs = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '',
    process.platform === 'darwin' ? join(os.homedir(), 'Library', 'Android', 'sdk') : '',
    process.platform === 'linux' ? join(os.homedir(), 'Android', 'Sdk') : '',
  ].filter(Boolean);
  const hit = sdkDirs.map(d => join(d, 'platform-tools', ADB_NAME)).find(p => existsSync(p));
  if (!hit) {
    throw new Error('没找到 adb：把 platform-tools 加进 PATH，或用 PF_ADB=<adb 可执行文件> 指定');
  }
  return hit;
}

const adb = (args, opts = {}) => execFileSync(adbPath(), args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts })
  .replace(/\r/g, '');
export const shell = (serial, cmd) => adb(['-s', serial, 'shell', cmd]);
// adb shell 把「命令本身正常、结果为空」也当失败返回非零（pidof 查不到进程就是这样），
// 轮询用的探测必须区分「还没起来」和「真的坏了」，所以再要一个不抛的版本
export const tryShell = (serial, cmd) => { try { return shell(serial, cmd); } catch { return ''; } };

// 同时挂着模拟器和真机是常态，而且 Windows 的安卓子系统会留下一个永远 offline 的 emulator-5554，
// 所以只认 state=device 的那一行；PF_DEVICE 指定时必须真的在线，否则宁可报错也别对着不存在的手指头点
export function resolveDevice() {
  const rows = adb(['devices']).split('\n').slice(1)
    .map(l => l.trim().split(/\s+/)).filter(l => l.length >= 2 && l[0]);
  const live = rows.filter(r => r[1] === 'device').map(r => r[0]);
  const want = process.env.PF_DEVICE;
  if (want) {
    if (!live.includes(want)) throw new Error(`设备 ${want} 不在线（在线：${live.join(', ') || '无'}）`);
    return want;
  }
  if (!live.length) {
    throw new Error(`没有在线设备：${rows.map(r => `${r[0]}=${r[1]}`).join(' ') || '一台都没接上'}\n`
      + '  模拟器：emulator -avd pf-mobile -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect\n'
      + '  真机：开发者选项里打开 USB 调试');
  }
  return live[0];
}

export const install = (serial, apk) => adb(['-s', serial, 'install', '-r', '-t', '-g', apk]);
export const stopApp = serial => shell(serial, `am force-stop ${PKG}`);
export const clearApp = serial => shell(serial, `pm clear ${PKG}`).trim();

// pm clear 不清 logcat：上一轮崩溃留下的致命行会让「这次冷启动没有崩溃」变成假的红灯。
// 每次冷启动前把两个缓冲擦干净，读到的就只剩这一次
export const clearLogcat = serial => {
  tryShell(serial, 'logcat -c');
  tryShell(serial, 'logcat -b crash -c');
};

export function startApp(serial) {
  const out = shell(serial, `am start -n ${PKG}/.MainActivity`);
  if (/Error|Exception/.test(out)) throw new Error(`启动失败：${out.trim()}`);
  return out.trim();
}

// 冷启动到能读页面：先等进程起来，再等 WebView 建好套接字
export function appPid(serial) {
  for (let i = 0; i < 40; i++) {
    const out = tryShell(serial, `pidof ${PKG}`).trim();
    if (out) return out.split(/\s+/)[0];
    sleepSync(500);
  }
  const crash = fatalLines(serial).slice(0, 3);
  throw new Error(`${PKG} 20 秒内没起来${crash.length ? '，logcat 里的致命行：\n  ' + crash.join('\n  ') : ''}`);
}

// WebView 只有在开了调试时才有 devtools 套接字。找不到就如实报错，
// 不能退化成「只剩截图也算过了」——那样这条回归就撒了谎
export function forwardWebview(serial, port = 9334) {
  const pid = appPid(serial);
  const sock = `webview_devtools_remote_${pid}`;
  // 装完 800MB 的 universal debug 包后，模拟器还在忙着落盘，套接字能晚到十几秒：
  // 等不够就报「没开调试」等于把慢判成坏，这里等满 30 秒再下结论
  for (let i = 0; i < 60; i++) {
    if (tryShell(serial, 'cat /proc/net/unix').includes(sock)) {
      // 每次冷启动进程号都变、套接字名跟着变，而 adb 不许同一个本机端口挂两条转发，
      // 所以先摘掉旧的再建（不摘就第二次 attach 直接报错）
      try { adb(['-s', serial, 'forward', '--remove', `tcp:${port}`], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* 还没建过 */ }
      adb(['-s', serial, 'forward', `tcp:${port}`, `localabstract:${sock}`]);
      return port;
    }
    sleepSync(500);
  }
  throw new Error(`等 30 秒仍没有 ${sock}：这台设备的 WebView 没开调试（只有 debug 构建才有）`);
}

// 档位用 wm size/density 覆盖，density 钉在 160 让物理像素 = CSS 像素，脚本里的档位数字才对得上读到的宽度
export function setViewport(serial, w, h) {
  shell(serial, 'wm density 160');
  shell(serial, `wm size ${w}x${h}`);
}
export const resetViewport = serial => { shell(serial, 'wm size reset'); shell(serial, 'wm density reset'); };

export function screencap(serial, out) {
  const buf = execFileSync(adbPath(), ['-s', serial, 'exec-out', 'screencap', '-p'],
    { maxBuffer: 64 << 20, encoding: 'buffer' });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, buf);
  return out;
}

// 崩溃缓冲 + 主缓冲里的致命行：JS 异常由 CDP 的 Log/Runtime 事件收，原生侧的 panic 只有 logcat 看得见。
// 只认 E 级的 AndroidRuntime 和真正的信号：logcat 里那行 I/AndroidRuntime「VM exiting with result code 0」
// 是进程正常退出时的例行告别，把它当崩溃会让这条回归永远红，而红的东西迟早被人跳过
export function fatalLines(serial) {
  return tryShell(serial, 'logcat -d -b crash -v brief; logcat -d -v brief')
    .split('\n')
    .filter(l => /E\/AndroidRuntime|FATAL EXCEPTION|Fatal signal|SIGSEGV|SIGABRT|panic|rust_eh_personality/.test(l));
}

export const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
