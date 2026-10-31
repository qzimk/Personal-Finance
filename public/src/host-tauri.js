// Tauri 桌面宿主：与浏览器宿主只差两件事——目录是真的路径（原生对话框选，plugin-fs 读字节），
// 账本整包 JSON 落在 $APPDATA/state.json。内核与前端其余代码两端共用。
// 授权模型：capabilities 里静态允许 $APPDATA，账单目录由 dialog 选中时自动进入运行期 scope；
// 运行期 scope 不跨进程，所以 main.rs 启动时会按账本里已存的 folders 重新授予，用户不必每次重选。
// 保存对话框选中的文件路径同样由 dialog 插件即时授予（每次保存都经过用户手势，不需要重授）。
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readDir, readFile, writeTextFile, readTextFile, exists, mkdir, rename, stat } from '@tauri-apps/plugin-fs';
import { appDataDir, join, basename } from '@tauri-apps/api/path';
import { VENDOR } from '../../core/vendor-assets.js';
import { setUnrarWasm, setCMapUrl, IMPORT_EXTS, MAX_FILE_SIZE } from '../../core/scan.js';
import { installOcrEngine } from './host-ocr.js';
import { walkFiles as walk } from '../../core/walk.js';

// dialog 插件的移动端 open 不支持目录，iPad 桌面 UA 用触点数补判。
const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const caps = {
  folderWatch: false,  // 还没接原生目录事件，变化靠用户点「重新扫描」
  folderPick: !IS_MOBILE,
  folderImport: !IS_MOBILE,
  typedPath: !IS_MOBILE,
  filePick: true,
  nativeFilePick: true,
  multiImport: true,
  shareIntake: false,
  nativeSave: true,    // 原生保存对话框（见 saveFile）：导出与快照由用户选落点，不再默默落到下载目录
                       // Android 同样成立：SAF 建文档返回的 content:// URI 由 plugin-fs 直接写，不经 scope 校验
  typedPathNeedsDialog: !IS_MOBILE,  // 手敲路径没有 scope，只能作为对话框预填值由用户确认
  ocr: true,           // 引擎脚本懒加载（host-ocr.js），vendor 静态资源随包，手机/桌面同源可用
};

const url = rel => new URL(rel, location.href).href;

// 快照内联的前端源码原文，键名与 renderSnapshot 请求的资源名逐字一致
const RAW = {
  'index.html': () => import('../../public/index.html?raw'),
  'styles.css': () => import('../../public/styles.css?raw'),
  'app.js': () => import('../../public/app.js?raw'),
};

// Tauri 的 IPC 失败时 reject 的是字符串而不是 Error，直接取 e.message 会得到 undefined，
// 而 undefined 的键在整包 JSON 落盘时被 JSON.stringify 丢掉，错误就查无对证了
const msg = e => String((e && e.message) || e || '未知错误');

export async function tauriHost() {
  const dir = await appDataDir();
  const stateFile = await join(dir, 'state.json');
  // 界面偏好（看板布局 + 主题）独立小文件：改视图只写它，不再重写整个账本
  const uiFile = await join(dir, 'ui.json');

  // 二进制资源随包提供：pdf.js 用同源 worker 与 cmaps 目录，unrar.wasm 字节注入内核
  const worker = await import('pdfjs-dist/legacy/build/pdf.mjs');
  worker.GlobalWorkerOptions.workerSrc = url('/vendor/pdf.worker.mjs');
  setCMapUrl(url('/vendor/cmaps/'));
  try {
    const res = await fetch(url('/vendor/unrar.wasm'));
    if (res.ok) setUnrarWasm(new Uint8Array(await res.arrayBuffer()));
  } catch { /* 没有 unrar 资源时 .rar 压缩包跳过，其它格式不受影响 */ }
  installOcrEngine();

  return {
    // 账本真实路径随 caps 一起交出去：界面上要告诉用户数据存在哪，而不是写一句假的
    caps: { ...caps, stateFile },
    // 整包 JSON：内核给什么就存什么，宿主不理解内容。
    // 只有账本确实不存在才返回 null（首次启动）；读坏/解析不了要抛回内核转只读，
    // 按空账本跑下去会在第一次写入时覆盖掉用户的真实数据。
    persist: {
      load: async () => {
        if (!(await exists(stateFile))) return null;
        let text;
        try {
          text = await readTextFile(stateFile);
        } catch (e) {
          throw new Error(`账本读取失败（${stateFile}）：${msg(e)}`);
        }
        try {
          return JSON.parse(text);
        } catch (e) {
          throw new Error(`账本不是合法 JSON（${stateFile}）：${e.message}`);
        }
      },
      save: async s => {
        await mkdir(dir, { recursive: true });
        // 先写临时文件再同目录改名覆盖：直接写目标文件时中途崩溃（强杀、断电）会留下半截 JSON，
        // 下次启动就只能进只读模式——保护了数据但账本等于作废了
        const tmpFile = await join(dir, 'state.json.tmp');
        await writeTextFile(tmpFile, JSON.stringify(s));
        await rename(tmpFile, stateFile);
      },
    },
    // 界面偏好独立落盘：同一条「临时文件 + 改名覆盖」规则，但容错口径不同——
    // 读坏了内核回落到账本里的备份副本，不进只读模式
    persistUi: {
      load: async () => {
        if (!(await exists(uiFile))) return null;
        return JSON.parse(await readTextFile(uiFile)); // 解析失败抛给内核，由内核回落到账本副本
      },
      save: async u => {
        await mkdir(dir, { recursive: true });
        const tmpFile = await join(dir, 'ui.json.tmp');
        await writeTextFile(tmpFile, JSON.stringify(u));
        await rename(tmpFile, uiFile);
      },
    },
    // prefill：前端把输入框里的路径交给原生对话框做定位，用户在这一次点击里同时完成授权
    async pickFolder(prefill) {
      const p = await open({
        directory: true,
        multiple: false,
        title: '选择账单文件夹',
        defaultPath: typeof prefill === 'string' && prefill ? prefill : undefined,
      });
      return typeof p === 'string' ? p : null;
    },
    async pickFile() {
      // 过滤器读内核的 IMPORT_EXTS（比目录扫描宽一档，含手机照片），两端必须是同一份名单——
      // 对话框里能选中、内核却说「不支持的账单文件格式」是最难查的那种错
      const chosen = await open({
        directory: false, multiple: false, title: '选择账单文件或照片',
        filters: [{ name: '账单、压缩包与照片', extensions: IMPORT_EXTS.map(ext => ext.slice(1)) }],
      });
      if (typeof chosen !== 'string') return null;
      const name = await basename(chosen);
      if ((await stat(chosen)).size > MAX_FILE_SIZE) throw new Error('账单文件不能超过 200 MB');
      return { name, bytes: await readFile(chosen) };
    },
    // 原生保存对话框：返回真正落盘的路径给用户看，取消返回 null（取消不是错误）。
    // 写入失败必须抛回界面：导出/快照是「用户点了按钮就该有文件」的操作，
    // 静默失败会让人以为账本已经备份走了。
    async saveFile(name, text) {
      const chosen = await save({
        title: '保存到文件',
        defaultPath: name,
        filters: [{ name: '账单导出', extensions: [(name.split('.').pop() || 'txt').toLowerCase()] }],
      });
      if (typeof chosen !== 'string') return null;
      try {
        await writeTextFile(chosen, text);
      } catch (e) {
        throw new Error(`写入失败（${chosen}）：${msg(e)}`);
      }
      return chosen;
    },
    async isDirectory(path) {
      try { return (await stat(path)).isDirectory; } catch { return false; }
    },
    // 递归收集账单文件与压缩包：遍历规则与浏览器/Node 端共用 core/walk.js 那一份，
    // 这里只把 plugin-fs 的三个调用接成「列一层 / 取字节 / 问体积」。
    async walkFiles(root, opts) {
      // 目录选择器只授一层，子目录里的账单会读不到：扫描前按账本递归重授（Rust 侧只认 state.json）
      await invoke('grant_ledger_folders');
      return walk(root, {
        ...opts,
        label: root,
        list: async dir => (await readDir(dir)).map(e => ({
          name: e.name,
          dir: e.isDirectory,
          link: e.isSymlink,
          token: `${dir}/${e.name}`,
        })),
        read: token => readFile(token),
        sizeOf: async token => (await stat(token)).size,
      });
    },
    // 快照内联要读的同源文本：三份前端源码用构建期 ?raw 取磁盘原文，三方库随包 fetch。
    // 不能按 URL fetch：dev 下 vite 把 styles.css 编译成热更模块、app.js 重写 import，
    // 拼进快照的 <style> 里就是一段 JS，样式全丢；?raw 在 dev 与打包后都是逐字原文，
    // 与 Node 壳（hosts/node.js 读 public/）产出的快照一致，快照里也不会把整个 bundle 塞进去。
    async assets(name) {
      const raw = RAW[name];
      if (raw) return (await raw()).default;
      const res = await fetch(VENDOR[name] ? url(`/vendor/${name}`) : url(`./${name}`));
      if (!res.ok) throw new Error(`资源读取失败：${name}`);
      return res.text();
    },
  };
}
