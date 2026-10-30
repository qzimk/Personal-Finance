// 浏览器 / WebView 宿主：内核要的四件事（取目录、遍历、存整包 JSON、取同源资源）在这里落地。
// 目录用 File System Access 句柄（浏览器拿不到绝对路径），账本整包存 IndexedDB。
// 只在直连内核（Vite / Tauri 打包）时使用，走 HTTP 的 Express 端不需要这份文件。
import { VENDOR } from '../../core/vendor-assets.js';
import { setUnrarWasm, setCMapUrl } from '../../core/scan.js';
import { installOcrEngine } from './host-ocr.js';
import { walkFiles as walk } from '../../core/walk.js';

const DB_NAME = 'pf-local';
const KV = 'kv';

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(KV);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function kvGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KV, 'readonly');
    const req = tx.objectStore(KV).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kvSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KV, 'readwrite');
    tx.objectStore(KV).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const caps = {
  folderWatch: false,  // 网页拿不到目录变更事件，靠用户点「重新扫描」
  folderPick: typeof window.showDirectoryPicker === 'function'
    && !(/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)),
  get folderImport() { return this.folderPick; },
  typedPath: false,
  filePick: typeof File === 'function',
  nativeFilePick: false,
  multiImport: true,
  shareIntake: false,
  nativeSave: false,   // 落盘走下载链接
  ocr: true,           // 引擎脚本懒加载（host-ocr.js），vendor 静态资源随包
  stateFile: '',       // 浏览器这一端没有文件路径（账本在 IndexedDB 里），界面照实说
};

export async function browserHost() {
  const handles = new Map();
  for (const [label, handle] of (await kvGet('folders').catch(() => null)) || []) handles.set(label, handle);

  // 二进制资源随包提供：unrar.wasm 注入内核，pdf.js 用同源 worker 与 cmaps 目录
  const worker = await import('pdfjs-dist/legacy/build/pdf.mjs');
  worker.GlobalWorkerOptions.workerSrc = new URL('/vendor/pdf.worker.mjs', location.href).href;
  setCMapUrl(new URL('/vendor/cmaps/', location.href).href);
  try {
    const res = await fetch(new URL('/vendor/unrar.wasm', location.href).href);
    if (res.ok) setUnrarWasm(new Uint8Array(await res.arrayBuffer()));
  } catch { /* 没有 unrar 资源时 .rar 压缩包跳过，其它格式不受影响 */ }
  installOcrEngine();

  function uniqueLabel(name) {
    let label = name, i = 2;
    while (handles.has(label)) label = `${name} (${i++})`;
    return label;
  }
  const persistHandles = () => kvSet('folders', [...handles.entries()]);

  return {
    caps,
    // 整包 JSON：内核给什么存什么，结构化克隆直接写 IndexedDB
    persist: {
      load: () => kvGet('state'),
      save: s => kvSet('state', JSON.parse(JSON.stringify(s))),
    },
    // 界面偏好独立一个键：改视图只写这条 KB 级记录，不再重写整个账本
    persistUi: {
      load: () => kvGet('ui'),
      save: u => kvSet('ui', JSON.parse(JSON.stringify(u))),
    },
    async pickFolder() {
      const handle = await window.showDirectoryPicker({ id: 'pf-bill-folder', mode: 'read' });
      const label = uniqueLabel(handle.name);
      handles.set(label, handle);
      await persistHandles();
      return label;
    },
    isDirectory: label => handles.has(label),
    async walkFiles(label, opts) {
      const handle = handles.get(label);
      if (!handle) return { files: [], errors: [{ file: label, error: '目录句柄已失效，请重新选择文件夹' }] };
      // 重新打开页面后权限要再确认一次；扫描由按钮点击触发，因此可以在此请求
      if (handle.queryPermission && (await handle.queryPermission({ mode: 'read' })) !== 'granted'
        && (await handle.requestPermission({ mode: 'read' })) !== 'granted') {
        return { files: [], errors: [{ file: label, error: '未授予该文件夹的读取权限' }] };
      }
      // 遍历规则在 core/walk.js（与 Node/Tauri 同一份）；句柄就是 token，浏览器拿不到路径
      return walk(handle, {
        ...opts,
        label,
        list: async dir => {
          const out = [];
          for await (const [name, entry] of dir.entries()) {
            out.push({ name, dir: entry.kind === 'directory', token: entry });
          }
          return out;
        },
        // getFile 只取元数据不复制内容，所以问体积与读字节各调一次不贵；
        // 失败留在条目自己的 try 里，一个坏文件不会让整层目录报废
        sizeOf: async entry => (await entry.getFile()).size,
        read: async entry => new Uint8Array(await (await entry.getFile()).arrayBuffer()),
      });
    },
    // 快照内联要读的同源文本：三方库在 /vendor/，其余就是站点根下的前端文件
    async assets(name) {
      const url = VENDOR[name] ? new URL(`/vendor/${name}`, location.href).href : new URL(`./${name}`, location.href).href;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`资源读取失败：${name}`);
      return res.text();
    },
  };
}
