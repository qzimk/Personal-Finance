// 账本落盘格式：一个小的「提交文件」+ 若干内容寻址的「大对象」+ 迁移前的整包备份。
//
// 为什么不再整包重写一个 state.json：账本会长到 MB 级，而绝大多数操作（隐藏一笔、复核一行、
// 记一笔、改规则）改的是几百字节的元数据，整包重写等于每按一下都把整本账搬一遍磁盘。
// 这里把「随账本长大」的字段摘成独立对象——扫描出来的原始行、每次单文件导入的行与文件报告——
// 按内容摘要命名、只增不改；提交文件只放元数据与这些对象的指纹（KB 级）。
// 于是：改一笔只写 KB 级的提交文件，重扫一次才写一次大对象，其它大对象一个字节都不动。
//
// 中途失败不留半本账：大对象先写（写完也没人引用），提交文件最后用「临时文件 + 改名」一次换掉。
// 改名成功 = 本次改动生效；之前任何一步崩掉，磁盘上仍是上一份完整账本，多出来的大对象是垃圾。
// 旧大对象在提交成功之后才清理，清理失败顶多占点空间，不影响正确性。
//
// 不固化回来源：这里写的只有本应用数据目录下的提交文件与大对象，导入来源的账单文件从不被写。
//
// 本模块不碰文件系统：io 由宿主注入（Node 用 fs，WebView 用插件文件系统），两端共用同一份格式——
// 否则同一本账换个端就读不出来。目录分隔符统一用 '/'：Node 与 WebView 的文件系统都接受，
// 而 Windows 反斜杠拼进 JSON 与日志里既难读又容易转义出错。
import { hashHex } from './hash.js';

// 提交文件的格式标记：读到它不是这个标记，就按「老账本（整包 JSON）」处理并迁移
const LEDGER_FORMAT = 'pf-ledger/2';
const BLOB_DIR = 'ledger';
const BACKUP_DIR = 'ledger/backup';
// 提交文件里放的小字段：改动频率高、体积与账本大小无关。
// folders 不进这里，它留在最外层——桌面壳（src-tauri 的 grant_from_ledger）按 state.json 顶层的
// folders 递归重授目录权限，换个层级就等于让它每次启动都丢权限。
const META_KEYS = [
  'manual', 'hidden', 'rawCount', 'files', 'fileKeys', 'errors', 'scannedAt',
  'rules', 'unmerged', 'edits', 'reviews', 'fileReports', 'ops', 'ui',
];

// 把内核的整本状态拆成「提交文件 + 大对象」。
// 大对象的键是内容的 md5：内容一样就一定是同一个对象，重复写直接跳过。
function splitLedger(state) {
  const blobs = new Map();
  const hold = value => {
    const text = JSON.stringify(value === undefined ? null : value);
    const sha = hashHex(text);
    blobs.set(sha, text);
    return sha;
  };
  const meta = {};
  for (const k of META_KEYS) meta[k] = state[k];
  const commit = {
    format: LEDGER_FORMAT,
    at: new Date().toISOString(),
    folders: state.folders || [],
    meta,
    // 扫描行：整本账里唯一随数据量线性增长的部分
    scanned: hold(Array.isArray(state.scanned) ? state.scanned : state.transactions || []),
    // 单文件导入：行、文件报告、错误各进自己的大对象，元信息（指纹、文件名、时间）留在提交文件里，
    // 界面列「已单独导入的文件」不必读大对象
    imports: (state.imports || []).map(i => {
      const { transactions, reports, errors, ...rest } = i;
      return {
        ...rest,
        blob: hold({ transactions: transactions || [], reports: reports || [], errors: errors || [] }),
      };
    }),
  };
  return { commit, blobs };
}

// 反向拼回内核认识的那一本状态（形状与老账本整包 JSON 逐字一致）：
// 内核的 normalizeState 因此不必知道落盘分了几段，老账本与新账本走同一条读取路径。
// read(sha) 由调用方提供：同步的（测试直接读文件）与异步的（宿主先取回全部大对象）都能用
function assembleLedger(commit, read) {
  const meta = (commit && commit.meta) || {};
  const state = { folders: (commit && commit.folders) || [], ...meta };
  state.scanned = read(commit && commit.scanned) || [];
  state.imports = ((commit && commit.imports) || []).map(i => {
    const { blob, ...rest } = i;
    const heavy = read(blob) || {};
    return {
      ...rest,
      transactions: heavy.transactions || [],
      reports: heavy.reports || [],
      errors: heavy.errors || [],
    };
  });
  return state;
}

/**
 * 文件账本。io 需要提供七件事（都可 async）：
 *   readText(p) → string | null（文件不存在返回 null，读不了要抛）
 *   writeText(p, text) / rename(from, to) / exists(p) / remove(p) / list(dir) → 名字数组 / mkdir(dir)
 */
function createFileLedger({ dir, io, now = Date.now } = {}) {
  const commitFile = `${dir}/state.json`;
  const blobDir = `${dir}/${BLOB_DIR}`;
  const blobFile = sha => `${blobDir}/${sha}.json`;

  // 写一个文件并原子替换：直接写目标文件时若中途失败（磁盘满、进程被杀），留下的就是半截 JSON
  async function writeAtomic(target, text) {
    const tmp = `${target}.tmp`;
    await io.writeText(tmp, text);
    try {
      await io.rename(tmp, target);
    } catch (e) {
      try { await io.remove(tmp); } catch { /* 清不掉也只是个 .tmp */ }
      throw e;
    }
  }

  async function readBlob(sha) {
    if (!sha) return null;
    const text = await io.readText(blobFile(sha));
    // 提交文件指向一个不存在的大对象 = 账本坏了。不能当成「没有数据」继续跑，
    // 否则下一次写入就用一份空账本覆盖掉用户真实的扫描结果
    if (text == null) throw new Error(`账本片段缺失（${BLOB_DIR}/${sha}.json）`);
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`账本片段不是合法 JSON（${BLOB_DIR}/${sha}.json）：${e.message}`);
    }
  }

  async function load() {
    const text = await io.readText(commitFile);
    if (text == null) return null; // 首次启动：没有账本不等于账本坏了
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error(`账本不是合法 JSON（${commitFile}）：${e.message}`);
    }
    if (!json || json.format !== LEDGER_FORMAT) {
      await migrate(text, json);
      return json; // 迁移只改落盘布局，内核拿到的仍是这一份（老字段由 normalizeState 兜）
    }
    // 先把引用到的大对象一次性取回来，再同步拼装：拼装规则只有一份，测试与宿主共用
    const cache = new Map();
    const shas = [json.scanned, ...((json.imports || []).map(i => i.blob))].filter(Boolean);
    for (const sha of new Set(shas)) cache.set(sha, await readBlob(sha));
    return assembleLedger(json, sha => cache.get(sha));
  }

  // 老账本 → 新布局。顺序是「先备份原文 → 再写大对象 → 最后改名换掉提交文件」：
  // 前三步任何一步失败，原 state.json 都还是那份完整的整包账本，下一次启动会重新迁一遍。
  async function migrate(legacyText, legacy) {
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
    const backup = `${dir}/${BACKUP_DIR}/state-${stamp}.json`;
    await io.mkdir(`${dir}/${BACKUP_DIR}`);
    try {
      await writeAtomic(backup, legacyText);
    } catch (e) {
      // 备份不成功就不迁移：宁可停在只读模式让用户看见，也不在没有退路的情况下覆盖原账本
      throw new Error(`迁移前备份失败（${backup}）：${e.message}；为免覆盖原账本，已停止一切写入`);
    }
    await save(legacy);
  }

  async function save(state) {
    const { commit, blobs } = splitLedger(state);
    await io.mkdir(blobDir);
    // 1) 新大对象先落地（内容寻址：同样的字节只写一次，没变过的一个都不写）
    for (const [sha, text] of blobs) {
      const file = blobFile(sha);
      if (await io.exists(file)) continue;
      await writeAtomic(file, text);
    }
    // 2) 提交文件是唯一的生效点
    await writeAtomic(commitFile, JSON.stringify(commit));
    // 3) 提交成功之后才清理不再被引用的大对象
    await gc(commit);
  }

  async function gc(commit) {
    try {
      const keep = new Set([commit.scanned, ...((commit.imports || []).map(i => i.blob))].filter(Boolean));
      for (const name of await io.list(blobDir)) {
        // 上次写入被打断留下的临时文件：提交已经成功，它就是垃圾
        if (name.endsWith('.json.tmp')) {
          await io.remove(`${blobDir}/${name}`);
          continue;
        }
        if (!name.endsWith('.json')) continue;
        if (keep.has(name.slice(0, -5))) continue;
        await io.remove(`${blobDir}/${name}`);
      }
    } catch {
      /* 清理失败只是多占磁盘，账本本身仍然完整 */
    }
  }

  return { load, save, commitFile, blobDir, blobFile, format: LEDGER_FORMAT };
}

export { LEDGER_FORMAT, BLOB_DIR, BACKUP_DIR, META_KEYS, splitLedger, assembleLedger, createFileLedger };
