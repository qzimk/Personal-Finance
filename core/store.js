// 数据内核：状态形状与全部业务规则都在这里——合并视图、编辑覆盖层、自定义去重键、批量补丁与操作组撤销、
// CSV 与快照数据。本文件不读文件、不碰 DOM：持久化由宿主注入 persist({ load, save })，
// 于是 Express 壳、浏览器与手机 WebView 能共用同一套规则，而不会出现「两端算出不同结果」。
import { hashHex, hashBytes, randHex } from './hash.js';
import { dedupMerge } from './dedup.js';
import { parseDate } from './normalize.js';
import { scanFolders, scanFiles, IMPORT_EXTS, MAX_FILE_SIZE } from './scan.js';
import { THEME_IDS } from './themes.js';

const STANDARD_FIELDS = [
  ['txid', '交易号'], ['day', '日期'], ['date', '精确时间'], ['amount', '金额'], ['direction', '收支方向'],
  ['account', '账户'], ['counterparty', '交易对方'], ['description', '摘要'], ['category', '分类'], ['status', '状态'],
];

const BATCH_TEXT = new Set(['category', 'counterparty', 'account', 'description', 'status']);
const BATCH_LABEL = Object.fromEntries(STANDARD_FIELDS);
const DIR_LABEL = { expense: '支出', income: '收入', neutral: '不计收支' };

// 合法主题名来自 core/themes.js 那张注册表（前端的下拉与图表配色也读同一份）：
// 账本里存不认识的 theme 就是脏数据，按 light 读
// 显示大小三档（小 / 中 / 大）同样与前端下拉一一对应。
// 没存过时保持 null——它不等于「小」，而是「用户还没选」，前端要据此按宿主挑默认（PC 小、手机中）
const UI_SCALES = ['sm', 'md', 'lg'];
// 卡片数上限：布局是用户自己攒的，几百张卡说明写坏了，别让它无限长
const MAX_PANELS = 200;

function pad(n) { return String(n).padStart(2, '0'); }

// 规则层抛出的错误自带 HTTP 状态：Express 壳据此映射，浏览器/WebView 端也能拿到同一份语义
function fail(status, msg) {
  const e = new Error(msg);
  e.status = status;
  return e;
}

// 界面偏好（看板布局 + 主题）独立落盘，不再跟记账数据混在一起整包重写：
// 改视图是高频操作，账本动辄 5MB，每拖一次卡片就整包重写一遍会很卡。
// 宿主另给一条 persistUi 通道（桌面/Web 端是 state.json 旁的 ui.json，浏览器端是 IndexedDB 的 ui 键）；
// 账本里的 state.ui 仍保留为备份副本（数据落盘时顺带带上），偏好文件丢了能从它回落
function normalizeUi(u) {
  u = u && typeof u === 'object' ? u : {};
  const layout = Array.isArray(u.layout) && u.layout.length && u.layout.length <= MAX_PANELS
    && u.layout.every(p => p && typeof p === 'object' && !Array.isArray(p))
    ? u.layout
    : null;
  return { layout, theme: THEME_IDS.includes(u.theme) ? u.theme : 'light', scale: UI_SCALES.includes(u.scale) ? u.scale : null };
}

// 兼容旧版结构（transactions → scanned），并保证每个键都存在且类型正确。
// 无持久化宿主（首次启动、移动端内存态）传进来的是 null，与「读不到文件」同义
function normalizeState(s) {
  s = s || {};
  return {
    folders: s.folders || [],
    scanned: s.scanned || s.transactions || [],
    imports: Array.isArray(s.imports) ? s.imports : [],
    manual: s.manual || [],
    hidden: s.hidden || [],
    rawCount: s.rawCount || 0,
    files: s.files || 0,
    // 每份被解析文件的字节指纹：只有新账本有（老账本为空数组，回落到 files 计数）
    fileKeys: Array.isArray(s.fileKeys) ? s.fileKeys : [],
    errors: s.errors || [],
    scannedAt: s.scannedAt || null,
    rules: s.rules && typeof s.rules === 'object'
      ? { useBuiltin: s.rules.useBuiltin !== false, custom: Array.isArray(s.rules.custom) ? s.rules.custom : [] }
      : { useBuiltin: true, custom: [] },
    unmerged: s.unmerged || [],
    edits: s.edits && typeof s.edits === 'object' ? s.edits : {},
    reviews: s.reviews && typeof s.reviews === 'object' ? s.reviews : {},
    fileReports: Array.isArray(s.fileReports) ? s.fileReports : [],
    ops: Array.isArray(s.ops) ? s.ops : [],
    ui: normalizeUi(s.ui),
  };
}

// 宿主与 IPC 的失败原因形状不一（Tauri reject 的是字符串），统一取成人能看懂的一句话
function why(e) { return String((e && e.message) || e || '未知错误'); }

export async function createStore({ persist, persistUi } = {}) {
  // 「没有账本」和「账本读坏了」必须分开：后者若按空账本启动，用户下一次点任意操作就把真实数据覆盖了。
  // 所以读失败时内核进入只读模式——所有写操作直接报错，原因经 info().loadError 显示到界面上。
  // 宿主约定：文件确实不存在才返回 null，读不到/解析不了要抛错。
  let loadError = null;
  let loaded = null;
  try {
    loaded = persist && persist.load ? await persist.load() : null;
  } catch (e) {
    loadError = `账本读取失败，为免覆盖已停止一切写入（请检查账本文件，必要时手工备份后删除以重建）：${why(e)}`;
  }
  const state = normalizeState(loaded);
  // 整包 JSON 落盘：规则全在内核里，宿主只负责把这一坨原样存起来。
  // 写串行化：异步宿主（Tauri）上两次并发写会交叉产出半个文件；失败必须抛回调用方，
  // 否则界面显示「已保存」而磁盘上根本没有，属于最坏的一种静默失败。
  let queue = Promise.resolve();
  const save = () => {
    if (!persist || !persist.save) return Promise.resolve();
    if (loadError) return Promise.reject(fail(500, loadError));
    const write = queue.then(() => persist.save(state)).catch(e => { throw fail(500, `账本未能写入：${why(e)}`); });
    queue = write.catch(() => {});
    return write;
  };

  // 界面偏好走独立通道：写的内容只有布局与主题（KB 级），改视图不再重写整个账本。
  // 偏好文件是权威副本——存在就以它为准（账本里那份只是数据落盘时顺带更新的备份）；
  // 读坏了不当坏账本处理（偏好丢了代价低），回落到账本里的备份副本，下次改视图时重写一份新的。
  let loadedUi = null;
  if (persistUi && persistUi.load) {
    try { loadedUi = await persistUi.load(); } catch { /* 偏好文件读坏：回落账本副本 */ }
  }
  if (loadedUi && typeof loadedUi === 'object') state.ui = normalizeUi(loadedUi);
  let uiQueue = Promise.resolve();
  const saveUi = () => {
    // 没有独立通道的宿主（旧适配器、部分测试）保持旧行为：偏好随账本整包落盘
    if (!persistUi || !persistUi.save) return save();
    const write = uiQueue.then(() => persistUi.save(ui()))
      .catch(e => { throw fail(500, `界面偏好未能写入：${why(e)}`); });
    uiQueue = write.catch(() => {});
    return write;
  };
  // 旧账本的偏好迁到独立文件：只迁真正有内容的偏好（默认偏好读出来一样，不必写）；
  // 账本读坏时不写任何东西——偏好文件若真没有，宁可等账本修好后按账本副本重建
  if (persistUi && persistUi.save && loadedUi == null && !loadError
    && (state.ui.layout != null || state.ui.theme !== 'light' || state.ui.scale != null)) {
    saveUi().catch(() => {});
  }

  // 合并视图 = 文件扫描结果 + 手动条目，按当前去重规则合并，剔除已隐藏；解去重条目保持独立
  // 编辑覆盖层（state.edits）：按组成员 rawIds 集合键存储，合并在前、编辑在后，
  // 编辑不改变去重分组；成员集合变化（解去重/改规则/重扫）后对应编辑自然失效
  function editKey(t) { return (t.rawIds || []).slice().sort().join(','); }

  // 复核出队判定：机器给的 pending 只是初值，人的确认按 rawId 另存一层（state.reviews），
  // 这样重扫、改规则或解去重把成员集合打散后，已确认的决定不会跟着丢——
  // 编辑覆盖层按成员集合键存，复核不能那样存。编辑过同样算人看过这一行。
  // 只有「机器没把握」的成员参与判定：合并组里无损行不该把已确认的识别行拽回队列，
  // 反过来人工确认也不许写到无损行上（否则账本里留下一辈子没人读的键）。
  function machineOf() {
    const m = {};
    for (const t of state.scanned) if (t.reviewState) m[t.rawId] = t.reviewState;
    for (const i of state.imports) for (const t of (i.transactions || [])) if (t.reviewState) m[t.rawId] = t.reviewState;
    return m;
  }
  const rawIdsOf = t => (t.rawIds && t.rawIds.length ? t.rawIds : [t.rawId]).filter(Boolean);
  // 一条记录里人工能改的成员：机器判 pending 的，或已经被人工记过一笔的（退回要把那些键也捞回来）
  const reviewableOf = (t, machine) => rawIdsOf(t).filter(rid => machine[rid] === 'pending' || state.reviews[rid]);
  function reviewOf(t, edited, machine) {
    if (t.reviewState !== 'pending') return t.reviewState || null;
    if (edited) return 'confirmed';
    const ids = rawIdsOf(t).filter(rid => machine[rid] === 'pending');
    return ids.length && ids.every(rid => state.reviews[rid] === 'confirmed') ? 'confirmed' : 'pending';
  }

  function getView() {
    const hidden = new Set(state.hidden);
    const machine = machineOf();
    const confirmed = new Set(Object.keys(state.reviews).filter(k => state.reviews[k] === 'confirmed'));
    const merged = dedupMerge([...state.scanned, ...state.imports.flatMap(i => i.transactions), ...state.manual], {
      useBuiltin: state.rules.useBuiltin !== false,
      rules: state.rules.custom,
      unmerged: state.unmerged,
      confirmed,
    });
    return merged.map(t => {
      if (t.manualId) return t;
      const key = editKey(t);
      const o = Object.prototype.hasOwnProperty.call(state.edits, key) ? state.edits[key] : null;
      let rec = t;
      if (o) {
        rec = { ...t, ...o };
        rec.id = hashHex(`${rec.date}|${rec.amount}|${rec.direction}|${rec.counterparty}|${rec.txid}|${key}`, 12);
      }
      const review = reviewOf(t, !!o, machine);
      if (rec.reviewState !== review) rec = { ...rec, reviewState: review };
      return rec;
    }).filter(t => !hidden.has(t.id));
  }

  // 表格中未被映射的原始列名（如 账单ID / recipe_id），可作为自定义规则的字段
  function customExtraFields() {
    const set = new Set();
    for (const t of [...state.scanned, ...state.imports.flatMap(i => i.transactions)]) {
      for (const k of Object.keys(t.extra || {})) set.add(k);
      if (set.size >= 60) break;
    }
    return [...set].sort();
  }

  function sanitizeEntry(body) {
    const date = parseDate(body.date);
    const amount = Math.abs(Math.round(parseFloat(body.amount) * 100) / 100);
    const direction = ['expense', 'income', 'neutral'].includes(body.direction) ? body.direction : null;
    if (!date || isNaN(date.getTime())) throw new Error('日期无效');
    if (!amount || !isFinite(amount)) throw new Error('金额必须大于 0');
    if (!direction) throw new Error('收支方向无效');
    const str = v => String(v == null ? '' : v).trim().slice(0, 200);
    return { date, amount, direction, category: str(body.category), counterparty: str(body.counterparty), account: str(body.account), description: str(body.description) };
  }

  // 界面偏好：看板布局、主题与显示大小。独立落盘在偏好文件里（权威副本），
  // 账本里的 state.ui 只是数据落盘时顺带带上的备份副本
  function ui() { return { layout: state.ui.layout, theme: state.ui.theme, scale: state.ui.scale }; }

  async function setUi(patch) {
    const p = patch || {};
    if (p.layout !== undefined) {
      if (p.layout !== null) {
        if (!Array.isArray(p.layout) || p.layout.length > MAX_PANELS) throw fail(400, '布局格式无效');
        if (!p.layout.every(x => x && typeof x === 'object' && !Array.isArray(x))) throw fail(400, '布局格式无效');
      }
      state.ui.layout = p.layout;
    }
    if (p.theme !== undefined) {
      if (!THEME_IDS.includes(p.theme)) throw fail(400, '主题无效');
      state.ui.theme = p.theme;
    }
    if (p.scale !== undefined) {
      if (!UI_SCALES.includes(p.scale)) throw fail(400, '显示大小无效');
      state.ui.scale = p.scale;
    }
    // 只写 KB 级的偏好文件，不碰账本——这是改视图不卡的关键
    await saveUi();
    return ui();
  }

  // 文件级提醒跟着复核队列走：视觉通道读出来的行全部经人工看过之后，
  // 这个文件不该再挂在警告名单里——否则队列清空了、警告却永远清不掉，等于两个表面为同一件事各喊各的。
  // 但撤销它要有正面证据：这个文件确实经视觉通道读出过行、那些行确实被认账了。
  // 反过来（只写了 status: 'partial' 却没有任何 OCR 行的老账本、或把没核对的行整批隐藏掉）都得常驻——
  // 提醒义务宁多勿少，静默少算比多喊一声糟。
  // 常驻的那份还要分两种说法，判据只在这里算一次（unparsed / pendingReview / reviewed），
  // 顶栏角标、账户设置、回执、导出表头、快照都读它：行已经读出来了只差人看的是「待复核」，
  // 金额其实已在统计里，喊「未解析」会让人以为少了钱；压根没读出行来的才是「未解析」。
  function reportViews(view) {
    const machine = machineOf();
    const machineRows = new Map();
    for (const t of [...state.scanned, ...state.imports.flatMap(i => i.transactions)]) {
      if (t.reviewState !== 'pending') continue;
      // 归因用原始行上的来源键（视觉通道是 `文件名#PDF` / `文件名#IMG`），与报告里的 file 是同一个值，不靠文件名猜。
      // 在原始行层数，不受合并、解去重与隐藏影响
      const src = (t.sources || [t.source])[0];
      if (!t.rawId || !src) continue;
      const f = String(src).replace(/#(PDF|IMG)$/, '');
      if (!machineRows.has(f)) machineRows.set(f, []);
      machineRows.get(f).push(t.rawId);
    }
    // 人已认账的机器行：rawId 层确认过，或落在某条已确认的记录里（编辑一条待复核记录 = 人看过它）。
    // 合并组里来自别的文件的无损成员不参与判定，所以按 machine 过滤一遍再归到各自文件上
    const seen = new Set();
    for (const rec of view) {
      if (rec.reviewState === 'pending') continue;
      for (const rid of rawIdsOf(rec)) if (machine[rid] === 'pending') seen.add(rid);
    }
    return [...state.fileReports, ...state.imports.flatMap(i => i.reports)].map(r => {
      const rows = machineRows.get(r.file) || [];
      const n = rows.filter(rid => !seen.has(rid)).length;
      // 报告里 ocrPages 只登记「认出了行」的页：还有一页压根没认出来时，人看完已认出的那些也不算核对完
      const unread = (r.imagePages || []).length + (r.garbledPages || []).length - (r.ocrPages || []).length;
      const readable = r.status === 'partial' && unread <= 0 && rows.length > 0;
      const reviewed = readable && n === 0;
      return { ...r, pendingReview: n, reviewed, unparsed: r.status !== 'full' && !readable };
    });
  }

  // 计数口径：同一份文件既在扫描目录里、又被单独导入时，行与文件都不该各算两遍。
  // 行按 contentKey（内容寻址：同一份字节从任何入口进来都一样）去重；
  // 文件按字节指纹去重（扫描记 state.fileKeys，导入记 entry.key / entry.fileKeys）。
  // 老账本没有 fileKeys，只能退回「扫描计数 + 导入文件数」这个旧口径——不假装精确。
  function counts() {
    const rows = new Set();
    for (const t of state.scanned) rows.add(t.contentKey || t.rawId);
    for (const i of state.imports) for (const t of i.transactions || []) rows.add(t.contentKey || t.rawId);
    let files;
    if (!state.fileKeys.length) {
      files = state.files + state.imports.reduce((n, i) => n + (i.files || 0), 0);
    } else {
      const set = new Set(state.fileKeys);
      for (const i of state.imports) {
        const keys = Array.isArray(i.fileKeys) && i.fileKeys.length ? i.fileKeys : [i.key];
        for (const k of keys) set.add(k);
      }
      files = set.size;
    }
    return { rawCount: rows.size || state.rawCount, files };
  }

  function info() {
    const view = getView();
    const n = counts();
    return {
      folders: state.folders,
      transactions: view,
      rawCount: n.rawCount,
      files: n.files,
      errors: [...state.errors, ...state.imports.flatMap(i => i.errors)],
      // 单独导入的文件清单：界面据此列出「哪个文件带进来多少行」并支持撤销
      imports: state.imports.map(i => ({
        key: i.key,
        at: i.at || null,
        files: i.files || 0,
        rows: (i.transactions || []).length,
        names: Array.isArray(i.names) && i.names.length
          ? i.names
          : [...new Set((i.reports || []).map(r => r.file))].slice(0, 20),
      })),
      scannedAt: state.scannedAt,
      hiddenCount: state.hidden.length,
      rules: state.rules,
      unmergedCount: state.unmerged.length,
      fileReports: reportViews(view),
      ops: state.ops.map(o => ({ id: o.id, at: o.at, label: o.label, count: o.count })),
      fields: { standard: STANDARD_FIELDS, extra: customExtraFields() },
      ui: ui(),
      loadError,
    };
  }

  // 扫描期间的逐文件进度（只在扫描这段期间有值，扫完置空）。
  // 大目录一次要几分钟，界面上只转一个按钮等于让用户猜还活着没有；
  // 这份进度放在「跑扫描的那个进程」里，界面按固定间隔来问一句（见 web/settings.ts 的轮询）——
  // Express 与桌面壳共用同一条问法，扫描在前端还是在服务端跑都读得到。
  let progress = null;
  function scanProgress() {
    return progress ? { ...progress } : null;
  }

  // ctx.ocr：{ onProgress, signal }——PDF 视觉通道的逐页进度与取消，直通扫描管线
  async function scan(host, ctx) {
    const startedAt = Date.now();
    progress = { phase: 'walk', folder: '', file: '', index: 0, total: 0, startedAt };
    const withProgress = {
      ...(ctx || {}),
      // 目录阶段还没数出总文件数，只报「正在看哪个文件夹」
      onWalk: ({ folder }) => {
        progress = { phase: 'walk', folder, file: '', index: 0, total: 0, startedAt };
      },
      onFile: ({ file, index, total }) => {
        progress = { phase: 'parse', folder: '', file, index, total, startedAt };
      },
    };
    let result;
    try {
      result = await scanFolders(state.folders, host, withProgress);
    } finally {
      progress = null;
    }
    const { transactions, files, fileKeys, errors, reports } = result;
    // 保存原始行（含 rawId 与 extra 列），合并只在视图层按当前规则进行，
    // 这样改规则或解去重后无需重新扫描即可生效
    state.scanned = transactions;
    state.rawCount = transactions.length;
    state.files = files;
    state.fileKeys = fileKeys;
    state.errors = errors;
    state.fileReports = reports;
    state.scannedAt = new Date().toISOString();
    await save();
    const view = getView();
    return {
      folders: state.folders, files, rawCount: transactions.length,
      mergedCount: view.length, errors, fileReports: reportViews(view), scannedAt: state.scannedAt,
    };
  }

  async function importFile(unit, ctx) {
    if (loadError) throw fail(500, loadError);
    if (!unit || typeof unit.name !== 'string' || !(unit.bytes instanceof Uint8Array)) throw fail(400, '账单文件无效');
    // 单文件导入比目录扫描宽一档（照片只从这里进），宿主的两处过滤器与这里必须读同一份 IMPORT_EXTS
    if (!IMPORT_EXTS.some(ext => unit.name.toLowerCase().endsWith(ext))) throw fail(400, '不支持的账单文件格式');
    if (unit.bytes.length > MAX_FILE_SIZE) throw fail(400, '账单文件不能超过 200 MB');
    const key = hashBytes(unit.bytes, 12);
    if (state.imports.some(i => i.key === key)) return { duplicate: true };
    // 导入也挂进可轮询的进度通道：Express 端在服务端解析，界面拿不到 ctx.ocr 那套回调，
    // 只能像扫描一样按间隔来问一句。直连内核的端另有逐页 OCR 进度，两路不冲突（后者更新更细）
    progress = { phase: 'import', folder: '', file: unit.name, index: 0, total: 1, startedAt: Date.now() };
    let result;
    try {
      result = await scanFiles([unit], '单文件导入', ctx);
    } finally {
      progress = null;
    }
    if (!result.transactions.length && !result.reports.length) {
      throw fail(400, result.errors.map(e => `${e.file}：${e.error}`).join('；') || '未识别到交易记录，请检查账单格式');
    }
    const entry = {
      key,
      at: new Date().toISOString(),
      // 这次导入带进来的文件名：撤销导入时界面要能说清「撤的是哪个文件」
      names: [...new Set([unit.name, ...result.reports.map(r => r.file)])],
      ...result,
    };
    const previousScannedAt = state.scannedAt;
    state.imports.push(entry);
    state.scannedAt = new Date().toISOString();
    try { await save(); } catch (e) {
      state.imports = state.imports.filter(i => i !== entry);
      state.scannedAt = previousScannedAt;
      throw e;
    }
    const view = getView();
    return { files: result.files, rawCount: result.transactions.length, mergedCount: view.length,
      errors: result.errors, fileReports: reportViews(view), duplicate: false, key };
  }

  // 撤销一次单文件导入：只丢掉这次导入带进来的原始行与报告。
  // 扫描结果、手动条目、编辑覆盖层（按组成员集合存）与隐藏状态一律不动：
  //   · 解去重与复核记录按 rawId 存，只清掉属于这次导入的那些 rawId——不清就会留下永远读不到的键；
  //   · 编辑覆盖层不主动删：成员少了它自然失效，主动删反而可能误删别的键。
  async function removeImport(key) {
    const idx = state.imports.findIndex(i => i.key === key);
    if (idx < 0) throw fail(404, '未找到这次导入（可能已被移除）');
    const entry = state.imports[idx];
    if (loadError) throw fail(500, loadError);
    const rawIds = new Set((entry.transactions || []).map(t => t.rawId).filter(Boolean));
    const before = new Set(getView().map(t => t.id));
    state.imports.splice(idx, 1);
    state.unmerged = state.unmerged.filter(rid => !rawIds.has(rid));
    for (const rid of rawIds) delete state.reviews[rid];
    await save();
    const after = new Set(getView().map(t => t.id));
    return {
      ok: true,
      rows: rawIds.size,
      files: entry.files || 0,
      // 从看板上消失的记录数（合并组少了成员会换 id，也算一种变化）
      changed: [...before].filter(id => !after.has(id)).length,
      imports: state.imports.length,
    };
  }

  async function addFolder(p) {
    if (!state.folders.includes(p)) state.folders.push(p);
    await save();
    return { folders: state.folders };
  }

  async function removeFolder(p) {
    state.folders = state.folders.filter(f => f !== p);
    await save();
    return { folders: state.folders };
  }

  async function addEntry(body) {
    const e = sanitizeEntry(body || {});
    const id = 'm-' + randHex(6);
    state.manual.push({
      id, manualId: id, rawId: id, manual: true,
      date: e.date.toISOString(),
      day: `${e.date.getFullYear()}-${pad(e.date.getMonth() + 1)}-${pad(e.date.getDate())}`,
      hasTime: e.date.getHours() !== 0 || e.date.getMinutes() !== 0,
      amount: e.amount, direction: e.direction,
      category: e.category, counterparty: e.counterparty,
      account: e.account, description: e.description,
      status: '手动记账', txid: '', excluded: false, sources: ['手动录入'], duplicates: 1,
    });
    await save();
    return { ok: true, id };
  }

  async function updateEntry(id, body) {
    const idx = state.manual.findIndex(t => t.id === id);
    if (idx < 0) throw fail(404, '未找到该手动条目（仅手动条目可编辑）');
    const e = sanitizeEntry(body || {});
    const old = state.manual[idx];
    state.manual[idx] = {
      ...old,
      date: e.date.toISOString(),
      day: `${e.date.getFullYear()}-${pad(e.date.getMonth() + 1)}-${pad(e.date.getDate())}`,
      hasTime: e.date.getHours() !== 0 || e.date.getMinutes() !== 0,
      amount: e.amount, direction: e.direction,
      category: e.category, counterparty: e.counterparty,
      account: e.account, description: e.description,
      status: body && body.status != null ? String(body.status).trim().slice(0, 200) : old.status,
    };
    await save();
    return { ok: true };
  }

  // 一条合并记录由哪些原始账单行构成（含来源文件与未映射原始列）
  function parts(id) {
    const rec = getView().find(t => t.id === id);
    if (!rec) throw fail(404, '未找到该记录');
    const ids = rec.rawIds && rec.rawIds.length ? rec.rawIds : [rec.rawId];
    const byRaw = new Map();
    for (const t of [...state.scanned, ...state.imports.flatMap(i => i.transactions), ...state.manual]) if (t.rawId) byRaw.set(t.rawId, t);
    return {
      parts: ids.map(rid => byRaw.get(rid)).filter(Boolean).map(t => ({
        rawId: t.rawId, sources: t.sources || [], date: t.date, day: t.day, hasTime: !!t.hasTime,
        amount: t.amount == null ? null : t.amount, direction: t.direction || 'neutral',
        counterparty: t.counterparty || '', description: t.description || '',
        category: t.category || '', account: t.account || '',
        txid: t.txid || '', status: t.status || '', excluded: !!t.excluded,
        extra: t.extra || {}, manual: !!t.manual,
      })),
      edited: !!state.edits[editKey(rec)],
    };
  }

  // 编辑文件来源（含合并）记录：字段覆盖层按组成员集合存储，参与导出与快照
  async function editRecord(id, body) {
    const rec = getView().find(t => t.id === id);
    if (!rec) throw fail(404, '未找到该记录');
    if (rec.manualId) throw fail(400, '手动条目请通过 PUT /api/transactions/:id 编辑');
    const e = sanitizeEntry(body || {});
    state.edits[editKey(rec)] = {
      date: e.date.toISOString(),
      day: `${e.date.getFullYear()}-${pad(e.date.getMonth() + 1)}-${pad(e.date.getDate())}`,
      hasTime: e.date.getHours() !== 0 || e.date.getMinutes() !== 0,
      amount: e.amount, direction: e.direction,
      category: e.category, counterparty: e.counterparty,
      account: e.account, description: e.description,
      status: String((body && body.status) || '').trim().slice(0, 200),
    };
    await save();
    return { ok: true };
  }

  // 删除：手动条目直接删除；文件来源的记录加入隐藏列表（重新扫描后仍生效）
  async function removeEntry(id) {
    const idx = state.manual.findIndex(t => t.id === id);
    if (idx >= 0) {
      state.manual.splice(idx, 1);
    } else if (!state.hidden.includes(id)) {
      state.hidden.push(id);
    }
    await save();
    return { ok: true, hiddenCount: state.hidden.length };
  }

  async function clearHidden() {
    state.hidden = [];
    await save();
    return { ok: true };
  }

  // 自定义去重规则：useBuiltin 开关 + 复合字段规则（字段含标准列与表格额外原始列）
  async function setRules(body) {
    const b = body || {};
    const allowed = new Set([...STANDARD_FIELDS.map(f => f[0]), ...customExtraFields()]);
    const custom = [];
    for (const r of Array.isArray(b.custom) ? b.custom : []) {
      const fields = Array.isArray(r && r.fields) ? r.fields.filter(f => allowed.has(f)) : [];
      if (!fields.length) continue;
      custom.push({ id: (r.id && String(r.id).slice(0, 32)) || 'r-' + randHex(4), fields });
    }
    state.rules = { useBuiltin: b.useBuiltin !== false, custom };
    await save();
    return { rules: state.rules, mergedCount: getView().length };
  }

  function memberIds(id) {
    const rec = getView().find(t => t.id === id);
    if (!rec) throw fail(404, '未找到该记录');
    return { rec, ids: rec.rawIds && rec.rawIds.length ? rec.rawIds : [rec.rawId] };
  }

  // 解去重：把某条已合并记录的全部原始条目拆回单独行，不再参与任何合并
  async function split(id) {
    const { ids } = memberIds(id);
    if (ids.length < 2) throw fail(400, '该记录仅含单一来源，无需解去重');
    for (const rid of ids) if (!state.unmerged.includes(rid)) state.unmerged.push(rid);
    await save();
    return { ok: true, unmergedCount: state.unmerged.length };
  }

  // 单笔恢复：让已拆出的条目重新参与去重（同组其余条目仍独立，逐笔恢复即可重新并回）
  async function unsplit(id) {
    const { ids } = memberIds(id);
    state.unmerged = state.unmerged.filter(rid => !ids.includes(rid));
    await save();
    return { ok: true, unmergedCount: state.unmerged.length };
  }

  async function clearUnmerged() {
    state.unmerged = [];
    await save();
    return { ok: true };
  }

  /* ---------- 批量修改 / 批量隐藏 ----------
     一次批量 = 一个操作组，写入 state.ops（保留最近 30 组），可整组撤销。
     编辑仍走既有的两条通道：手动条目直接改 state.manual，文件来源改编辑覆盖层。 */

  function fieldLabelOf(field) {
    return BATCH_TEXT.has(field) || ['amount', 'direction', 'date'].includes(field) ? (BATCH_LABEL[field] || field) : null;
  }

  function normalizePatch(patch) {
    const ops = [];
    for (const [field, p] of Object.entries(patch || {})) {
      if (!p || typeof p !== 'object' || !fieldLabelOf(field)) continue;
      const op = String(p.op || '');
      if (BATCH_TEXT.has(field)) {
        if (op === 'clear') { ops.push({ field, op, value: '' }); continue; }
        if (op !== 'set' && op !== 'append') continue;
        const value = String(p.value == null ? '' : p.value).replace(/\s+$/, '');
        if (op === 'set' && !value.trim()) continue;
        ops.push({ field, op, value });
      } else if (field === 'amount') {
        if (op !== 'set' && op !== 'delta') continue;
        const v = parseFloat(p.value);
        if (!isFinite(v)) continue;
        if (op === 'set' && !(v > 0)) continue; // 金额必须为正，不接受负数或清零
        ops.push({ field, op, value: Math.round(v * 100) / 100 });
      } else if (field === 'direction') {
        if (op !== 'set' || !['expense', 'income', 'neutral'].includes(p.value)) continue;
        ops.push({ field, op: 'set', value: p.value });
      } else if (field === 'date') {
        if (op === 'shift') {
          const d = parseInt(p.value, 10);
          if (!d || !isFinite(d)) continue;
          ops.push({ field, op, value: d });
        } else if (op === 'set') {
          const dt = parseDate(p.value);
          if (!dt || isNaN(dt.getTime())) continue;
          ops.push({ field, op, value: dt.toISOString() });
        }
      }
    }
    return ops;
  }

  // 应用补丁后与当前生效值不同的字段；全相同返回 null（避免写入无意义的覆盖层）
  function patchedFields(rec, ops) {
    const next = {};
    for (const { field, op, value } of ops) {
      if (field === 'amount') {
        // 增减后不为正则保持原金额：把 12.5 元「减少 20」变成 7.5 或 0.01 都是凭空造数
        const raw = Math.round((op === 'set' ? value : rec.amount + value) * 100) / 100;
        if (!(raw > 0)) continue;
        next.amount = raw;
      } else if (field === 'direction') {
        next.direction = value;
      } else if (field === 'date') {
        const base = op === 'set' ? new Date(value) : new Date(rec.date);
        if (isNaN(base.getTime())) continue;
        if (op === 'shift') base.setDate(base.getDate() + value);
        next.date = base.toISOString();
        next.day = `${base.getFullYear()}-${pad(base.getMonth() + 1)}-${pad(base.getDate())}`;
        next.hasTime = base.getHours() !== 0 || base.getMinutes() !== 0;
      } else {
        const prev = String(rec[field] == null ? '' : rec[field]);
        next[field] = (op === 'append' ? prev + value : String(value)).slice(0, 200);
      }
    }
    const changed = {};
    for (const [k, v] of Object.entries(next)) if (String(rec[k]) !== String(v)) changed[k] = v;
    return Object.keys(changed).length ? changed : null;
  }

  async function pushOp(label, changes) {
    const op = { id: 'op-' + randHex(6), at: new Date().toISOString(), label, count: changes.length, changes };
    state.ops.unshift(op);
    state.ops = state.ops.slice(0, 30);
    await save();
    return op;
  }

  function showVal(field, v) {
    if (v == null) return '';
    if (field === 'date') return String(v).slice(0, 19).replace('T', ' ');
    if (field === 'amount') return Number(v).toFixed(2);
    if (field === 'direction') return DIR_LABEL[v] || String(v);
    return String(v);
  }

  function previewOf(rec, changed) {
    const fields = [];
    for (const [f, v] of Object.entries(changed)) {
      if (f === 'day' && changed.date) continue; // 日期偏移时 day 是 date 的派生列
      fields.push({ field: BATCH_LABEL[f] || f, from: showVal(f, rec[f]), to: showVal(f, v) });
    }
    return {
      at: [rec.day, Number(rec.amount).toFixed(2), rec.counterparty || rec.description || ''].filter(Boolean).join(' · '),
      fields,
    };
  }

  async function batchEdit({ ids, patch, dryRun } = {}) {
    const sel = Array.isArray(ids) ? ids : [];
    const ops = normalizePatch(patch);
    if (!sel.length) throw new Error('未选择记录');
    if (!ops.length) throw new Error('未填写要修改的字段');
    const byId = new Map(getView().map(t => [t.id, t]));
    const targets = [];
    for (const id of sel) {
      const rec = byId.get(String(id));
      if (!rec) continue;
      const changed = patchedFields(rec, ops);
      if (changed) targets.push({ rec, changed });
    }
    // dryRun：只算影响面与改动预览，不落盘。预览口径与实际写入完全一致
    if (dryRun) {
      return {
        dryRun: true, count: targets.length, skipped: sel.length - targets.length,
        preview: targets.slice(0, 5).map(t => previewOf(t.rec, t.changed)),
      };
    }
    if (!targets.length) {
      const found = sel.filter(id => byId.has(String(id))).length;
      throw new Error(found ? '选中的记录内容已与目标值一致，无需修改' : '选中的记录已不存在（可能刚重新扫描或改过规则）');
    }
    const changes = [];
    for (const { rec, changed } of targets) {
      if (rec.manualId) {
        const i = state.manual.findIndex(t => t.manualId === rec.manualId);
        if (i < 0) continue;
        changes.push({ kind: 'manual', id: rec.manualId, prev: state.manual[i] });
        state.manual[i] = { ...state.manual[i], ...changed };
      } else {
        const key = editKey(rec);
        const prev = Object.prototype.hasOwnProperty.call(state.edits, key) ? state.edits[key] : null;
        changes.push({ kind: 'overlay', key, prev });
        state.edits[key] = { ...(prev || {}), ...changed };
      }
    }
    const label = `批量改${ops.map(o => fieldLabelOf(o.field)).join('、')} ${changes.length} 笔`;
    const op = await pushOp(label, changes);
    return { ok: true, count: changes.length, skipped: sel.length - changes.length, opId: op.id, label };
  }

  async function batchHide(ids) {
    const sel = (Array.isArray(ids) ? ids : []).map(String);
    const present = new Set(getView().map(t => t.id));
    const added = sel.filter(id => present.has(id) && !state.hidden.includes(id));
    if (!added.length) throw new Error('选中的记录均已隐藏或不存在');
    for (const id of added) state.hidden.push(id);
    const op = await pushOp(`隐藏 ${added.length} 笔`, added.map(id => ({ kind: 'hide', id })));
    return { ok: true, count: added.length, opId: op.id, label: op.label, hiddenCount: state.hidden.length };
  }

  // 复核出队/退回：人的决定按成员 rawId 落账，合并组要全部「机器没把握」的成员都确认过才算出队。
  // 手动条目不经视觉通道，直接跳过。
  async function setReview({ ids, reviewState } = {}) {
    const sel = (Array.isArray(ids) ? ids : []).map(String);
    if (!sel.length) throw new Error('未选择记录');
    const to = reviewState === 'pending' || reviewState === 'confirmed' ? reviewState : null;
    if (!to) throw new Error('复核状态无效');
    const machine = machineOf();
    const byId = new Map(getView().map(t => [t.id, t]));
    const changes = [];
    const hit = new Set();
    for (const id of sel) {
      const rec = byId.get(id);
      if (!rec || rec.manualId) continue;
      let touched = false;
      for (const rid of reviewableOf(rec, machine)) {
        if ((state.reviews[rid] || null) === to) continue;
        changes.push({ kind: 'review', id: rid, prev: state.reviews[rid] || null });
        if (to === 'confirmed') state.reviews[rid] = 'confirmed'; else delete state.reviews[rid];
        touched = true;
      }
      if (touched) hit.add(id);
    }
    if (!changes.length) throw new Error('选中的记录状态没有变化（可能已确认过，或已不在当前视图里）');
    const label = `${to === 'confirmed' ? '确认复核' : '退回待复核'} ${hit.size} 笔`;
    const op = await pushOp(label, changes);
    return { ok: true, count: hit.size, changed: changes.length, opId: op.id, label };
  }

  // 整组撤销：按记录的反向快照精确回滚，不回滚其后发生的其它操作
  async function undo(opId) {
    const idx = state.ops.findIndex(o => o.id === opId);
    if (idx < 0) throw fail(404, '该操作已不可撤销');
    const op = state.ops[idx];
    for (const ch of op.changes) {
      if (ch.kind === 'overlay') {
        if (ch.prev) state.edits[ch.key] = ch.prev; else delete state.edits[ch.key];
      } else if (ch.kind === 'manual') {
        const i = state.manual.findIndex(t => t.manualId === ch.id);
        if (i >= 0) state.manual[i] = ch.prev;
      } else if (ch.kind === 'hide') {
        state.hidden = state.hidden.filter(h => h !== ch.id);
      } else if (ch.kind === 'review') {
        if (ch.prev) state.reviews[ch.id] = ch.prev; else delete state.reviews[ch.id];
      }
    }
    state.ops.splice(idx, 1);
    await save();
    return { ok: true, undone: op.count, label: op.label, remaining: state.ops.length };
  }

  // 少了行必须显式标注：导出金额偏低却看不出原因，比不标注更糟。
  // 反过来，OCR 行已全部人工核对过的文件不再算「不完整」——那一行金额是人看过后认账的。
  // 两档各写一行（同一份判据见 reportViews）：待复核的那些金额已经在这份导出里，只是可能读错。
  function csvNote() {
    const warn = info().fileReports.filter(r => r.status !== 'full' && !r.reviewed);
    // 照片按「张」说：套页的说法会在 CSV 头部留下「1页中0页文本层」这种读不懂的注记
    const tag = r => `${r.file}（${r.kind === 'image'
      ? '照片'
      : `${r.pages ?? '?'}页中${r.textPages ?? 0}页文本层`}${r.pendingReview ? `，${r.pendingReview} 笔待复核` : ''}）`;
    const unparsed = warn.filter(r => r.unparsed);
    const review = warn.filter(r => !r.unparsed);
    return (unparsed.length
      ? `# 注意：以下文件未完全解析，本导出基于不完整数据 —— ${unparsed.map(tag).join('、')}\n`
      : '') + (review.length
      ? `# 注意：以下文件的金额经视觉通道读出、已计入本导出但还等人工复核 —— ${review.map(tag).join('、')}\n`
      : '');
  }

  function exportCsv() {
    const header = '日期,收支方向,金额,分类,交易对方,摘要,账户,状态,交易号,来源数,来源文件\n';
    // 以 = + - @ 或制表符开头的单元格，Excel/WPS 会当公式执行（DDE 载荷能拉起外部程序），
    // 而交易对方、摘要、原始列名正是这类文本会流进来的地方。纯数字（金额、来源数）不动，
    // 前面补一个单引号让它明确按文本读入。
    const esc = v => {
      const raw = String(v == null ? '' : v);
      const s = /^[=+\-@\t\r]/.test(raw) && !/^[+\-]?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = getView().map(t => [
      t.date, t.direction === 'expense' ? '支出' : t.direction === 'income' ? '收入' : '不计收支',
      t.amount.toFixed(2), t.category, t.counterparty, t.description, t.account, t.status, t.txid,
      t.duplicates || 1, (t.sources || []).join(' | '),
    ].map(esc).join(','));
    return '\uFEFF' + csvNote() + header + lines.join('\n');
  }

  function snapshotData({ layout, theme, scale } = {}) {
    const { folders, rawCount, files, errors, scannedAt, hiddenCount, fileReports, transactions } = info();
    return {
      transactions,
      stateInfo: { folders, rawCount, files, errors, scannedAt, hiddenCount, fileReports },
      layout: Array.isArray(layout) && layout.length ? layout : null,
      theme: typeof theme === 'string' ? theme : 'light',
      // 快照带着作者那一档：老快照没写过这一项就是 null，由打开它的那一端按宿主挑默认
      scale: UI_SCALES.includes(scale) ? scale : null,
      at: new Date().toISOString(),
    };
  }

  return {
    state, info, getView, editKey, customExtraFields, sanitizeEntry,
    scan, scanProgress, importFile, removeImport, addFolder, removeFolder, addEntry, updateEntry, removeEntry, parts, editRecord,
    clearHidden, setRules, split, unsplit, clearUnmerged,
    batchEdit, batchHide, setReview, undo, exportCsv, snapshotData,
    ui, setUi,
    save,
    STANDARD_FIELDS,
  };
}

export { STANDARD_FIELDS };
