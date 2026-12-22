// 账户设置：导入入口、导入清单、文件级提醒、文件夹、去重规则面板、扫描与单文件导入。
import { $ } from './state.js';
import { SNAPSHOT, stateInfo, txns, filters, fieldsState, rulesState, setRulesState, uid } from './state.js';

// 规则面板的草稿：面板内改完点「保存」才生效，中途关掉不影响已存规则
let ruleDraft: any = null;
import { esc, toast, showWindow, askConfirm } from './dom.js';
import { api, getKernel, saveFile, refresh } from './kernel.js';
import { tierProfile, scaleNow, SCALE_LABEL } from './layout.js';
import { renderAll } from './panels.js';
import { pendingCount, mergedCount, detachedCount, reviewHint } from './filters.js';
function renderImportControls() {
  const caps = stateInfo.caps || {};
  const readonly = !!SNAPSHOT || !!stateInfo.loadError;
  $('#folderImportControls').disabled = readonly || !caps.folderImport;
  $('#folderInput').disabled = readonly || !caps.typedPath;
  $('#btnAddFolder').disabled = readonly || !caps.typedPath;
  $('#btnBrowse').disabled = readonly || !caps.folderPick;
  $('#btnImportFile').disabled = readonly || !caps.filePick;
  $('#importCapabilityHint').textContent = readonly
    ? '当前账本只读，不能导入。'
    : !caps.folderImport
      ? caps.filePick
        ? '本端不支持文件夹导入，请选择单个账单文件或照片；也可导入 ZIP / RAR 压缩包。'
        : '本端不支持账单文件或文件夹导入。'
      : caps.filePick
        ? '选择账单文件或照片直接导入，或添加文件夹后重新扫描（照片走单个导入，文件夹扫描不收）。'
        : '请输入服务器上的文件夹路径后重新扫描；本端没有文件选择器。';
}

/* 筛选栏里两档「队列」的可见性：侧栏计数 + 下拉里的档位名。
   视觉通道识别的行只有机器把握、没有人的确认，得一直有个地方提醒「还有几笔没看」；
   去重轴同理——档位名上带条数，用户不必先选下去才知道这一档有没有内容 */
function renderFilterTiers() {
  const n = pendingCount();
  $('#reviewBar').classList.toggle('hidden', !n);
  $('#reviewPendingCount').textContent = n;
  const tier = (id, label, count) => {
    const opt = $(`#${id} option[value="${label}"]`);
    opt.textContent = count ? `${opt.dataset.name}（${count}）` : opt.dataset.name;
  };
  tier('fReview', 'pending', n);
  tier('fDedup', 'merged', mergedCount());
  tier('fDedup', 'detached', detachedCount());
  $('#btnOnlyPending').disabled = filters.review === 'pending';
}

function renderSummary() {
  const el = $('#scanSummary');
  renderFilterTiers();
  // 先把「上一次」的状态清掉再分情况写：提前 return 的老写法会把上次的隐藏条与文件提醒
  // 留在界面上，与当前账本对不上（未扫描时尤其明显）
  $('#hiddenBar').classList.add('hidden');
  $('#hiddenCount').textContent = '0';
  renderImportStatus();
  // 账本读坏时看到的是空数据，必须把原因顶在最前面，否则用户以为「我的账没了」
  if (stateInfo.loadError) {
    el.innerHTML = `<span class="fatal-msg">${esc(stateInfo.loadError)}</span>`;
    return;
  }
  if (!stateInfo.scannedAt) {
    el.textContent = '尚未导入账单';
    return;
  }
  const t = new Date(stateInfo.scannedAt).toLocaleString('zh-CN');
  el.innerHTML = `${stateInfo.files} 个账单文件 → 原始 ${stateInfo.rawCount} 行 → 去重后 <b>${txns.length}</b> 笔<br><span class="muted-line">${t}</span>${SNAPSHOT ? `<br><span class="muted-line">快照时间 ${new Date(SNAPSHOT.at).toLocaleString('zh-CN')}</span>` : ''}`;
  const hb = $('#hiddenBar');
  hb.classList.toggle('hidden', !stateInfo.hiddenCount);
  $('#hiddenCount').textContent = stateInfo.hiddenCount;
}

/* 侧栏底部写清楚账本在哪一端：
   写死一句 data/state.json 在桌面端是假的（那儿是 %APPDATA% 下的 state.json），
   路径由宿主自己报（caps.stateFile），浏览器端没有路径就说浏览器存储。
   顺带把当前窗口梯度与显示大小写出来：卡片内部长什么样、实测最小宽度多少全由梯度定，
   字与控件多大由显示大小定——用户看得见这两档，才知道自己看到的是哪一套 */
function renderStorageHint() {
  const el = $('#storageHint');
  if (!el) return;
  const tier = `窗口梯度：${tierProfile().label}｜显示大小：${SCALE_LABEL[scaleNow] || '?'}`;
  if (SNAPSHOT) {
    el.innerHTML = `<div>${esc(tier)}</div><div>数据已冻结在这份快照文件里</div>`;
    el.title = '';
    return;
  }
  const p = stateInfo.caps && stateInfo.caps.stateFile;
  const where = p ? `账本：${p}` : '账本保存在本机浏览器存储里';
  el.innerHTML = `<div>${esc(tier)}</div><div>${esc(where)}</div>`;
  el.title = p || '';
}

/* 文件级提醒：不是 full 的文件一直挂在名单里，但两种说法不能混——判据在内核 reportViews 里算一次
   （unparsed / pendingReview / reviewed），这里的每个表面只读它，不再各自数一遍。
   「待复核」= 行都读出来了、只差人看，金额已经在统计里；「未解析」= 有页压根没读出行，金额真的少了。 */
const STATUS_LABEL = {
  partial: '未完全解析',
  'needs-ocr': '未解析（需 OCR，本端未开启视觉通道）',
  empty: '未解析（无文本层）',
  unrecognized: '未解析（未识别到表格）',
};
const warnReports = (reports: any = null) =>
  (reports || stateInfo.fileReports || []).filter(r => r.status !== 'full' && !r.reviewed);
function reviewedReports() {
  return (stateInfo.fileReports || []).filter(r => r.reviewed);
}
// 待复核与未解析各有多少：回执、顶栏角标、账户设置标题都读这一份数
function fileWarnCounts(reports) {
  const warn = warnReports(reports);
  const unparsed = warn.filter(r => r.unparsed).length;
  return { total: warn.length, unparsed, review: warn.length - unparsed };
}
const warnPhrase = (c, where) =>
  !c.total
    ? ''
    : `，${[c.review ? `${c.review} 个文件待复核` : '', c.unparsed ? `${c.unparsed} 个文件未完全解析` : '']
        .filter(Boolean)
        .join('、')}（${where}）`;
const reportLabel = r =>
  r.reviewed
    ? 'OCR 视觉通道 · 已全部人工核对'
    : r.unparsed
      ? `${STATUS_LABEL[r.status] || r.status}${r.pendingReview ? ` · ${r.pendingReview} 笔待复核` : ''}`
      : `待复核（${r.pendingReview} 笔）`;
// 这份账单「是怎么被读出来的」：PDF 论页与文本层，照片只有一张原图，套页的说法会写成「1 页，其中文本层 0 页」
const reportMeta = r =>
  r.kind === 'image'
    ? `照片 1 张，${r.ocrPages && r.ocrPages.length ? '已由本机 OCR 读出' : '本端未做 OCR'}`
    : `${r.pages ?? '?'} 页，其中文本层 ${r.textPages ?? 0} 页${r.ocrPages && r.ocrPages.length ? `，OCR 识别 ${r.ocrPages.length} 页` : ''}`;
function renderImportStatus() {
  const warn = warnReports();
  const unparsed = warn.filter(r => r.unparsed);
  const pending = warn.filter(r => !r.unparsed);
  const done = reviewedReports();
  const list = [...unparsed, ...pending, ...done];
  const box = $('#importStatus');
  const badge = $('#parseWarn');
  const imports = stateInfo.imports || [];
  badge.classList.toggle('hidden', !warn.length);
  box.classList.toggle('hidden', !list.length && !imports.length);
  if (!list.length && !imports.length) {
    badge.textContent = '';
    box.innerHTML = '';
    return;
  }
  if (warn.length) {
    badge.textContent = `⚠ ${[
      pending.length ? `${pending.length} 个文件待复核` : '',
      unparsed.length ? `${unparsed.length} 个文件未完全解析` : '',
    ]
      .filter(Boolean)
      .join(' · ')}`;
    badge.title = warn.map(r => `${r.file}：${reportLabel(r)}`).join('\n');
  }
  box.innerHTML =
    `<div class="import-status-head">${
      !warn.length
        ? `${done.length} 个文件经 OCR 识别，金额已全部人工核对`
        : `⚠ ${[
            unparsed.length ? `${unparsed.length} 个文件未完全解析，看板金额可能偏小` : '',
            pending.length ? `${pending.length} 个文件的金额等你逐笔核对` : '',
          ]
            .filter(Boolean)
            .join('；')}`
    }</div>` +
    list
      .map(
        r => `
    <div class="import-item">
      <div class="import-item-title"><span class="fname" title="${esc(r.folder || '')}">${esc(r.file)}</span><em>${esc(reportLabel(r))}</em></div>
      <div class="import-item-meta">${esc(reportMeta(r))}</div>
      ${(r.notes || []).map(n => `<div class="import-item-note">· ${esc(n)}</div>`).join('')}
    </div>`,
      )
      .join('') +
    renderImportList(imports) +
    `<div class="import-status-foot">${
      warn.some(r => r.pendingReview > 0) ? '标了待复核的金额已经计入看板和导出，但可能读错，请在明细中逐笔核对。' : ''
    }${
      unparsed.some(r => r.status === 'needs-ocr')
        ? '还没做 OCR 的扫描页与照片，到开启了视觉通道的端重新导入一次即可。'
        : ''
    }${unparsed.length ? '没解析出来的行不会出现在统计里，也不会用估算补齐。' : ''}${
      done.length ? '已核对的文件里，OCR 行同时解除了去重的弱通道限制。' : ''
    }</div>`;
}

// 已单独导入的文件清单：撤销入口就在这里——用户是在这儿看到「哪个文件带进来多少行」的。
// 撤销只影响该文件带进来的行：扫描结果、手动记账、编辑覆盖层与隐藏状态都不动（见 store.removeImport）。
function renderImportList(imports) {
  if (!imports.length) return '';
  return (
    `<div class="import-status-head">已单独导入的文件</div>` +
    imports
      .map(i => {
        const name =
          (i.names && i.names.length ? i.names[0] : '单个文件') +
          (i.names && i.names.length > 1 ? ` 等 ${i.names.length} 个` : '');
        return `<div class="import-item" data-key="${esc(i.key)}">
      <div class="import-item-title"><span class="fname">${esc(name)}</span><em>${i.rows} 行${i.files > 1 ? ` · ${i.files} 个文件` : ''}</em></div>
      <div class="import-item-meta">${i.at ? esc(new Date(i.at).toLocaleString('zh-CN')) : '导入时间未知'}</div>
      <button class="btn danger sm" data-revoke>撤销导入</button>
    </div>`;
      })
      .join('')
  );
}

// 撤销前先说清影响条数：破坏性操作，用户必须看到「会少几行」
function bindImportRevoke() {
  $('#importStatus').addEventListener('click', async e => {
    const btn = (e.target as any).closest('[data-revoke]');
    if (!btn) return;
    const item = btn.closest('.import-item');
    const key = item && item.dataset.key;
    if (!key) return;
    const imp = (stateInfo.imports || []).find(x => x.key === key);
    const rows = imp ? imp.rows : 0;
    const name = imp && imp.names && imp.names[0] ? imp.names[0] : '该文件';
    const ok = await askConfirm(
      `撤销「${name}」这次导入？\n\n将移除它带进来的 ${rows} 行原始记录。扫描结果、手动记账、编辑与隐藏状态都不受影响。`,
      { okText: '撤销导入', danger: true },
    );
    if (!ok) return;
    btn.disabled = true;
    try {
      const r = await api(`/api/imports/${encodeURIComponent(key)}`, { method: 'DELETE' });
      await refresh();
      toast(`已撤销导入：移除 ${r.rows} 行${r.changed ? `，看板上 ${r.changed} 笔记录随之变化` : ''}`, 'success');
    } catch (err) {
      btn.disabled = false;
      toast(err.message, 'error');
    }
  });
}

function renderFolders() {
  const ul = $('#folderList');
  ul.innerHTML = '';
  if (!stateInfo.folders.length) {
    ul.innerHTML = '<li class="muted">尚未添加文件夹</li>';
    return;
  }
  for (const f of stateInfo.folders) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.title = f;
    span.textContent = f;
    const btn = document.createElement('button');
    btn.className = 'btn danger';
    btn.textContent = '移除';
    btn.onclick = async () => {
      await api('/api/folders', { method: 'DELETE', body: JSON.stringify({ path: f }) });
      toast('已移除文件夹');
      await refresh();
    };
    li.append(span, btn);
    ul.appendChild(li);
  }
}

/* ---------- 去重规则 ---------- */
function fieldOptions() {
  const list = (fieldsState.standard || []).slice();
  for (const k of fieldsState.extra || []) list.push([k, `${k}（原始列/标签）`]);
  return list;
}
function renderRulesCard() {
  $('#ruleBuiltin').checked = rulesState.useBuiltin !== false;
  if (!ruleDraft) ruleDraft = (rulesState.custom || []).map(r => ({ id: r.id, fields: r.fields.slice() }));
  const box = $('#ruleList');
  box.innerHTML = '';
  const opts = fieldOptions();
  ruleDraft.forEach((r, ri) => {
    const row = document.createElement('div');
    row.className = 'rule-row';
    row.innerHTML = `<div class="rule-row-head"><span>规则 ${ri + 1}：以下字段全部相同 → 同一笔</span><button class="btn danger sm rule-del">删除</button></div>`;
    // 字段选择就铺在面板里：不弹菜单、也不用 <select multiple>。
    // 鼠标左键单击与触屏轻点都是原生 click，点一下切换一个字段——这就是「单击即多选」。
    const chips = document.createElement('div');
    chips.className = 'rule-chips';
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', `规则 ${ri + 1} 的字段`);
    const note = document.createElement('div');
    note.className = 'rule-note muted';
    const syncNote = () => {
      note.textContent = r.fields.length
        ? `已选 ${r.fields.length} 个字段：${r.fields.map(v => (opts.find(o => o[0] === v) || [v, v])[1]).join(' + ')}`
        : '至少选一个字段。例：账户 + 日期 + 金额，或单个账单 ID 列。';
    };
    for (const [v, label] of opts) {
      const on = r.fields.includes(v);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'rule-chip' + (on ? ' on' : '');
      chip.textContent = label;
      chip.setAttribute('aria-pressed', on ? 'true' : 'false');
      chip.onclick = () => {
        const i = r.fields.indexOf(v);
        if (i >= 0) r.fields.splice(i, 1);
        else r.fields.push(v);
        chip.classList.toggle('on', i < 0);
        chip.setAttribute('aria-pressed', i < 0 ? 'true' : 'false');
        syncNote();
      };
      chips.appendChild(chip);
    }
    syncNote();
    row.append(chips, note);
    row.querySelector('.rule-del').onclick = () => {
      ruleDraft.splice(ri, 1);
      renderRulesCard();
    };
    box.appendChild(row);
  });
  $('#unmergedCount').textContent = stateInfo.unmergedCount || 0;
  $('#btnRestoreAll').classList.toggle('hidden', !(stateInfo.unmergedCount > 0));
}
bindImportRevoke();
$('#btnAddRule').onclick = () => {
  if (!ruleDraft) ruleDraft = (rulesState.custom || []).map(r => ({ id: r.id, fields: r.fields.slice() }));
  ruleDraft.push({ fields: [] });
  renderRulesCard();
};
$('#btnSaveRules').onclick = async () => {
  try {
    const custom = (ruleDraft || [])
      .map(r => ({ id: r.id || `r-${uid()}`, fields: r.fields }))
      .filter(r => r.fields.length);
    const r = await api('/api/rules', {
      method: 'POST',
      body: JSON.stringify({ useBuiltin: $('#ruleBuiltin').checked, custom }),
    });
    setRulesState(r.rules);
    ruleDraft = null;
    await refresh();
    toast(`规则已应用：去重后 ${r.mergedCount} 笔`, 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
};
$('#btnRestoreAll').onclick = async () => {
  try {
    await api('/api/unmerged/clear', { method: 'POST', body: '{}' });
    toast('已全部恢复去重', 'success');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
  }
};

/* ---------- 文件夹与扫描 ---------- */
async function addFolders(paths) {
  for (const p of paths) {
    try {
      await api('/api/folders', { method: 'POST', body: JSON.stringify({ path: p }) });
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  await refresh();
}
$('#btnAddFolder').onclick = async () => {
  const input = $('#folderInput');
  const p = input.value.trim();
  if (!p) return;
  try {
    if (stateInfo.caps && stateInfo.caps.typedPathNeedsDialog) {
      const kernel = await getKernel();
      const picked = await kernel.pickFolder(p);
      if (!picked) return;
      await addFolders([picked]);
    } else {
      await addFolders([p]);
    }
    input.value = '';
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'error');
  }
};
$('#folderInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('#btnAddFolder').click();
});
// 选取文件夹：桌面壳用原生对话框，直连内核的浏览器用 File System Access 选择器，
// 两者都由宿主的 pickFolder 提供；没有这个能力的宿主（Express/Node）只留手敲路径
async function pickFolders() {
  const kernel = await getKernel();
  if (!kernel.pickFolder) throw new Error('本端请在上方输入文件夹路径');
  const label = await kernel.pickFolder();
  return label ? [label] : [];
}
$('#btnBrowse').onclick = async () => {
  try {
    const paths = await pickFolders();
    if (paths && paths.length) {
      await addFolders(paths);
      toast(`已添加 ${paths.length} 个文件夹`, 'success');
    }
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.message, 'error');
  }
};
/* OCR 视觉通道的进度与取消：扫描和单文件导入共用一条进度带、同一个取消控制器。
   引擎是全端单例，两路同时跑会互相搅进度，所以也是单飞的 */
let ocrCtl = null;
function ocrProgress(show, text: any = null) {
  const box = $('#ocrProgress');
  if (!box) return;
  box.classList.toggle('hidden', !show);
  if (text != null) $('#ocrProgressText').textContent = text;
}
// 进度带上的说法按通道分：PDF 是一页一页地过，照片一次就是一张，写「第 1/1 页」是假装有页
const ocrProgressLabel = p =>
  p.kind === 'image' ? `OCR 识别照片 · ${p.file}` : `OCR 第 ${p.index + 1}/${p.total} 页 · ${p.file}`;
/* 扫描进度：解析每个文件时，进度带上是「扫描中 3/12 · xxx.csv」（目录阶段是「正在查找账单文件 · 路径」）。
   进度放在跑扫描的那个进程里（桌面壳在前端、Express 在服务端），界面按固定间隔问一句；
   这一段只管「多久问一次」与「怎么念给用户听」，问法本身由内核给（scanProgress）。
   轮询只在扫描期间存在，扫描结束就停——空闲时不该有任何后台请求。 */
const SCAN_POLL_MS = 200;
function scanProgressLabel(p) {
  if (!p) return '正在查找账单文件…';
  if (p.phase === 'walk') return p.folder ? `正在查找账单文件 · ${p.folder}` : '正在查找账单文件…';
  if (p.phase === 'import') return `正在解析导入的文件 · ${p.file}`;
  const n = p.total ? `${p.index + 1}/${p.total}` : `${p.index + 1}`;
  return `扫描中 ${n} · ${p.file}`;
}
function watchScanProgress() {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const kernel = await getKernel();
      if (stopped) return;
      if (kernel.scanProgress) ocrProgress(true, scanProgressLabel(await kernel.scanProgress()));
    } catch {
      // 问不到进度不该打断扫描本身：外层那句 try 只负责画进度带
    }
    if (!stopped) setTimeout(tick, SCAN_POLL_MS);
  };
  // 立刻问第一次：小目录几百毫秒就扫完了，等一个间隔再问，进度带等于从没出现过
  tick();
  return () => {
    stopped = true;
  };
}
$('#btnOcrCancel').onclick = () => {
  if (ocrCtl) ocrCtl.abort();
};

$('#btnScan').onclick = async () => {
  if (ocrCtl) return;
  const btn = $('#btnScan');
  const idleHtml = btn.innerHTML; // 扫完要还原的那一份（图标是内联 SVG，不能靠 textContent 拼回来）
  ocrCtl = new AbortController();
  btn.classList.add('loading');
  btn.textContent = '扫描中…';
  // 按下按钮的这一刻就把进度带亮出来：第一次问进度还在路上，先有一句话比先空着好
  ocrProgress(true, scanProgressLabel(null));
  // 「取消」只有在扫描能被打断时才给：Express 端的扫描在服务端跑，前端中止的只是这一次请求，
  // 服务端照样扫完——摆一个按下去不生效的按钮，比没有这个按钮更糟
  const kernel = await getKernel().catch(() => null);
  const canCancel = !!kernel && kernel.mode === 'local';
  $('#btnOcrCancel').classList.toggle('hidden', !canCancel);
  const stopProgress = watchScanProgress();
  try {
    const r = await api('/api/scan', {
      method: 'POST',
      body: '{}',
      ocrCtx: {
        signal: ocrCtl.signal,
        onProgress: p => ocrProgress(true, ocrProgressLabel(p)),
      },
    });
    await refresh();
    const errMsg = r.errors && r.errors.length ? `（${r.errors.length} 个文件解析失败）` : '';
    const warnMsg = warnPhrase(fileWarnCounts(r.fileReports), '见账户设置');
    toast(
      `扫描完成：${r.files} 个账单文件，原始 ${r.rawCount} 行 → 去重后 ${r.mergedCount} 笔${errMsg}${warnMsg}${reviewHint()}`,
      (r.errors && r.errors.length) || warnMsg ? 'error' : 'success',
    );
  } catch (e) {
    if (e.name === 'AbortError') toast('已取消扫描');
    else toast(e.message, 'error');
  } finally {
    stopProgress();
    ocrProgress(false);
    ocrCtl = null;
    btn.classList.remove('loading');
    btn.innerHTML = idleHtml;
  }
};
async function importBill(file: any = null) {
  if (ocrCtl) return;
  const btn = $('#btnImportFile');
  btn.disabled = true;
  btn.classList.add('loading');
  btn.textContent = '导入中…';
  ocrCtl = new AbortController();
  try {
    const kernel = await getKernel();
    // 同一个判断：直连内核（桌面壳 / 浏览器本地模式）能真的打断，HTTP 端打断的只是请求
    $('#btnOcrCancel').classList.toggle('hidden', kernel.mode !== 'local');
    let unit;
    if (file) {
      const { MAX_FILE_SIZE } = await import('../core/scan.js');
      if (file.size > MAX_FILE_SIZE) throw new Error('账单文件不能超过 200 MB');
      unit = { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
    } else {
      unit = await kernel.pickFile();
    }
    if (!unit) {
      toast('已取消导入');
      return;
    }
    // 进度带的两条来路：直连内核有 ctx.ocr 回调（精确到页），HTTP 端只能按间隔问服务端
    // （扫描与导入共用同一条 /api/scan/progress）。两路都开会在同一个位置互相覆盖，所以按端二选一
    const stopProgress = kernel.mode === 'local' ? () => {} : watchScanProgress();
    if (kernel.mode !== 'local') ocrProgress(true, '正在解析导入的文件…');
    let r;
    try {
      r = await kernel.importFile(unit, {
        ocr: {
          signal: ocrCtl.signal,
          onProgress: p => ocrProgress(true, ocrProgressLabel(p)),
        },
      });
    } finally {
      stopProgress();
    }
    await refresh();
    if (r.duplicate) {
      toast('该文件已导入，未重复添加');
      return;
    }
    const warnings = (r.errors || []).map(e => `${e.file}：${e.error}`);
    const note = warnPhrase(fileWarnCounts(r.fileReports), '见下方');
    toast(
      `导入完成：${r.files} 个账单文件，原始 ${r.rawCount} 行 → 账本共 ${r.mergedCount} 笔${note}${reviewHint()}`,
      warnings.length || note ? 'error' : 'success',
    );
    if (warnings.length) toast(warnings.join('；'), 'error');
  } catch (e) {
    if (e.name === 'AbortError') toast('已取消导入');
    else toast(e.message, 'error');
  } finally {
    ocrProgress(false);
    ocrCtl = null;
    btn.classList.remove('loading');
    btn.textContent = '选择账单文件或照片…';
    $('#billFileInput').value = '';
    renderImportControls();
  }
}
$('#btnImportFile').onclick = () => {
  if (stateInfo.caps && stateInfo.caps.nativeFilePick) importBill();
  else $('#billFileInput').click();
};
$('#billFileInput').onchange = e => {
  const file = e.target.files[0];
  if (file) importBill(file);
};
async function exportCsv() {
  toast('正在导出合并账本 CSV…');
  try {
    const kernel = await getKernel();
    const done = await saveFile('merged-transactions.csv', await kernel.exportCsv(), 'text/csv;charset=utf-8');
    if (done) toast(`CSV ${done}`, 'success');
    else toast('已取消导出');
  } catch (e) {
    toast(e.message, 'error');
  }
}
// 导出合并 CSV 只有一个入口：看板工具栏那一个。协作区里原来并排放着第二个按钮，
// 点下去走的是同一个 exportCsv()，只让人多犹豫一次「该点哪个」
$('#btnExport').onclick = exportCsv;
$('#btnClearHidden').onclick = async () => {
  await api('/api/hidden/clear', { method: 'POST', body: '{}' });
  toast('已恢复全部隐藏记录', 'success');
  await refresh();
};

/* ---------- 全局筛选 ---------- */
// 下拉只挂 input 会被漏掉：WebKit（iOS WKWebView / Safari）在 <select> 上只发 change 不发 input，
// 于是「选了就没事发生」。两个都听，值没变就不重画——一次操作 input+change 会连发两次。
const filterInputs = {
  fFrom: 'from',
  fTo: 'to',
  fKeyword: 'keyword',
  fDirection: 'direction',
  fReview: 'review',
  fDedup: 'dedup',
};
for (const [id, key] of Object.entries(filterInputs)) {
  const commit = e => {
    const v = e.target.value;
    if (filters[key] === v) return;
    filters[key] = v;
    renderFilterTiers();
    renderAll();
  };
  const el = $(`#${id}`);
  el.addEventListener('input', commit);
  el.addEventListener('change', commit);
}
$('#fIncludeExcluded').addEventListener('change', e => {
  filters.includeExcluded = e.target.checked;
  renderAll();
});
$('#btnOnlyPending').onclick = () => {
  filters.review = 'pending';
  $('#fReview').value = 'pending';
  renderFilterTiers();
  renderAll();
};

/* ---------- 账户设置 ---------- */
function openSettings(focusImport) {
  showWindow('#settingsModal');
  if (focusImport) {
    const box = $('#importStatus');
    if (!box.classList.contains('hidden')) box.scrollIntoView({ block: 'nearest' });
    else (stateInfo.caps && stateInfo.caps.typedPath ? $('#folderInput') : $('#btnImportFile')).focus();
  } else (stateInfo.caps && stateInfo.caps.typedPath ? $('#folderInput') : $('#btnImportFile')).focus();
}
$('#tbSettings').onclick = () => openSettings(false);
$('#parseWarn').onclick = () => openSettings(true);
$('#btnSettingsClose').onclick = () => $('#settingsModal').classList.add('hidden');
$('#settingsModal').addEventListener('click', e => {
  if (e.target === e.currentTarget) $('#settingsModal').classList.add('hidden');
});

export {
  renderImportControls,
  renderFilterTiers,
  renderSummary,
  renderStorageHint,
  warnReports,
  reviewedReports,
  fileWarnCounts,
  warnPhrase,
  reportLabel,
  reportMeta,
  renderImportStatus,
  renderFolders,
  fieldOptions,
  renderRulesCard,
  addFolders,
  pickFolders,
  ocrProgress,
  importBill,
  exportCsv,
  openSettings,
};
