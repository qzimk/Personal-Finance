// 弹窗：记一笔、编辑明细、下钻明细、批量修改、卡片编辑、整理卡片、可撤销操作。
import { $ } from './state.js';
import {
  SNAPSHOT,
  layout,
  setLayout,
  txns,
  stateInfo,
  normalizeLayout,
  defaultLayout,
  isSkeleton,
  VIEW_CAPS,
  ALL_DIMS,
  ALL_METRICS,
  uid,
} from './state.js';
import { esc, fmt, dirLabel, toast, askConfirm, showWindow } from './dom.js';
import { api, refresh } from './kernel.js';
import {
  isNarrowTier,
  widthMode,
  widthModeOptions,
  widthModeTitle,
  widthModeHtml,
  setWidthMode,
  WIDTH_MODE_DESC,
  saveLayout,
} from './layout.js';
import { panelWidth } from './measure.js';
import { renderAll, autoTitle, TYPE_TAGS, removePanel, movePanelBefore } from './panels.js';
import { openMenu, attachLongPress, openRowMenu, openElementMenu, rowMenuItems } from './menus.js';
import { TABLE_PAGE_SIZE, clampPage, pagerHtml, txnRowHtml, bindPager } from './table.js';
import { isTimeAxis, applyFilters } from './filters.js';
/* ---------- 手动记账弹窗 ---------- */
let editingEntryId = null;
let entryDir = 'expense';
const CUSTOM_CAT = '__custom__';

function setDir(dir) {
  entryDir = dir;
  document.querySelectorAll('#eDirSeg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.dir === dir));
}

function fillCategorySelectInto(sel, customEl, selected) {
  const cats = [...new Set(txns.map(t => t.category).filter(Boolean))].sort();
  sel.innerHTML = '';
  sel.append(new Option('未分类', ''));
  for (const c of cats) sel.append(new Option(c, c));
  sel.append(new Option('自定义…', CUSTOM_CAT));
  if (selected && !cats.includes(selected)) {
    sel.value = CUSTOM_CAT;
    customEl.classList.remove('hidden');
    customEl.value = selected;
  } else {
    sel.value = selected || '';
    customEl.classList.add('hidden');
    customEl.value = '';
  }
}

function fillCategorySelect(selected) {
  fillCategorySelectInto($('#eCategory'), $('#eCategoryCustom'), selected);
}

function catValue(sel, customEl) {
  return sel.value === CUSTOM_CAT ? customEl.value.trim() : sel.value;
}

function getCategoryValue() {
  return catValue($('#eCategory'), $('#eCategoryCustom'));
}

function catCustomToggle(sel, customEl) {
  const isCustom = sel.value === CUSTOM_CAT;
  customEl.classList.toggle('hidden', !isCustom);
  if (isCustom) customEl.focus();
}

$('#eCategory').addEventListener('change', () => catCustomToggle($('#eCategory'), $('#eCategoryCustom')));
$('#edCategory').addEventListener('change', () => catCustomToggle($('#edCategory'), $('#edCategoryCustom')));

function toLocalInputValue(iso) {
  const d = iso ? new Date(iso) : new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function openEntryModal(existing) {
  editingEntryId = existing ? existing.manualId || existing.id : null;
  $('#entryTitle').textContent = existing ? '编辑条目' : '记一笔';
  setDir(existing ? existing.direction : 'expense');
  $('#eAmount').value = existing ? existing.amount : '';
  $('#eDate').value = toLocalInputValue(existing && existing.date);
  fillCategorySelect(existing ? existing.category : '');
  $('#eCounterparty').value = existing ? existing.counterparty || '' : '';
  $('#eAccount').value = existing ? existing.account || '' : '';
  $('#eDescription').value = existing ? existing.description || '' : '';
  const accts = [...new Set(txns.map(t => t.account).filter(Boolean))].slice(0, 30);
  $('#acctList').innerHTML = accts.map(a => `<option value="${esc(a)}">`).join('');
  showWindow('#entryModal');
  setTimeout(() => $('#eAmount').focus(), 50);
}

document.querySelectorAll('#eDirSeg .seg-btn').forEach(b => (b.onclick = () => setDir(b.dataset.dir)));
$('#btnAddEntry').onclick = () => openEntryModal(null);
$('#btnEntryCancel').onclick = () => $('#entryModal').classList.add('hidden');
$('#entryModal').addEventListener('click', e => {
  if (e.target.id === 'entryModal') $('#entryModal').classList.add('hidden');
});
$('#btnEntrySave').onclick = async () => {
  const body = {
    date: $('#eDate').value,
    amount: $('#eAmount').value,
    direction: entryDir,
    category: getCategoryValue(),
    counterparty: $('#eCounterparty').value,
    account: $('#eAccount').value,
    description: $('#eDescription').value,
  };
  try {
    if (editingEntryId) {
      await api(`/api/transactions/${editingEntryId}`, { method: 'PUT', body: JSON.stringify(body) });
      toast('已保存修改', 'success');
    } else {
      await api('/api/transactions', { method: 'POST', body: JSON.stringify(body) });
      toast('记账成功', 'success');
    }
    $('#entryModal').classList.add('hidden');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
  }
};
$('#entryModal').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') $('#btnEntrySave').click();
});

/* ---------- 行操作菜单（编辑 / 解去重 / 重新并入 / 隐藏·删除） ---------- */

async function doSplit(t) {
  if (!(await askConfirm(`将该记录拆回 ${t.rawIds.length} 笔单独条目？（拆回后可逐笔「重新并入」）`))) return;
  try {
    await api(`/api/transactions/${t.id}/split`, { method: 'POST', body: '{}' });
    toast('已解去重，拆为单独条目', 'success');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
  }
}
async function doUnsplit(t) {
  try {
    await api(`/api/transactions/${t.id}/unsplit`, { method: 'POST', body: '{}' });
    toast('该笔已重新参与去重', 'success');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
  }
}
async function doDeleteTxn(t) {
  if (
    !(await askConfirm(t.manualId ? '删除该手动条目？' : '隐藏该记录？（来自文件的记录将被隐藏，可在左栏恢复）', {
      danger: true,
      okText: t.manualId ? '删除' : '隐藏',
    }))
  )
    return;
  await api(`/api/transactions/${t.manualId || t.id}`, { method: 'DELETE' });
  toast(t.manualId ? '已删除' : '已隐藏', 'success');
  await refresh();
}

/* ---------- 明细编辑弹窗（含合并来源展示） ---------- */
let editingTxn = null;
const PART_FIELDS = [
  ['day', '日期'],
  ['amount', '金额'],
  ['direction', '方向'],
  ['counterparty', '对方'],
  ['description', '摘要'],
  ['category', '分类'],
  ['account', '账户'],
  ['txid', '交易号'],
  ['status', '状态'],
];

async function openEditModal(t) {
  editingTxn = t;
  $('#edAmount').value = t.amount;
  $('#edDirection').value = t.direction;
  $('#edDate').value = toLocalInputValue(t.date);
  fillCategorySelectInto($('#edCategory'), $('#edCategoryCustom'), t.category);
  $('#edCounterparty').value = t.counterparty || '';
  $('#edAccount').value = t.account || '';
  $('#edDescription').value = t.description || '';
  $('#edStatus').value = t.status || '';
  $('#partsCount').textContent = t.duplicates > 1 ? `· 合并自 ${t.duplicates} 条` : '';
  $('#partsList').innerHTML = '<div class="muted">加载中…</div>';
  showWindow('#editModal');
  setTimeout(() => $('#edAmount').focus(), 50);
  try {
    const r = await api(`/api/transactions/${t.id}/parts`);
    renderParts(r.parts);
    if (r.edited) $('#partsCount').textContent = `· ${r.parts.length} 条来源 · 已编辑`;
  } catch (e) {
    $('#partsList').innerHTML = `<div class="muted">${esc(e.message)}</div>`;
  }
}

function renderParts(parts) {
  const list = $('#partsList');
  if (!parts.length) {
    list.innerHTML = '<div class="muted">未找到原始账单行（可能已被重新扫描覆盖）</div>';
    return;
  }
  list.innerHTML = parts
    .map(
      (p, i) => `
    <div class="part-card">
      <div class="part-head">
        <span class="badge">#${i + 1} ${esc((p.sources || []).join(' | ') || (p.manual ? '手动录入' : '未知来源'))}</span>
        ${p.excluded ? '<span class="badge detached">该行曾标记排除</span>' : ''}
        ${p.manual ? '<span class="badge manual">手动</span>' : ''}
        <span class="muted part-id">${esc(String(p.rawId || '').slice(0, 8))}</span>
      </div>
      <div class="part-grid">
        ${PART_FIELDS.map(([k, label]) => {
          const raw = p[k];
          const v =
            k === 'amount'
              ? raw == null
                ? ''
                : fmt(raw)
              : k === 'direction'
                ? dirLabel(raw)
                : String(raw == null ? '' : raw);
          return `<span class="pk">${label}</span><span class="pv${v ? '' : ' blank'}" title="${esc(v)}">${v ? esc(v) : '—'}</span>`;
        }).join('')}
      </div>
      ${
        Object.keys(p.extra || {}).length
          ? `<div class="part-extra">${Object.entries(p.extra)
              .map(([k, v]) => `<span>${esc(k)}: ${esc(String(v))}</span>`)
              .join('')}</div>`
          : ''
      }
    </div>`,
    )
    .join('');
}

$('#btnEditCancel').onclick = () => $('#editModal').classList.add('hidden');
$('#editModal').addEventListener('click', e => {
  if (e.target.id === 'editModal') $('#editModal').classList.add('hidden');
});
$('#editModal').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') $('#btnEditSave').click();
});
$('#btnEditSave').onclick = async () => {
  if (!editingTxn) return;
  const body = {
    date: $('#edDate').value,
    amount: $('#edAmount').value,
    direction: $('#edDirection').value,
    category: catValue($('#edCategory'), $('#edCategoryCustom')),
    counterparty: $('#edCounterparty').value,
    account: $('#edAccount').value,
    description: $('#edDescription').value,
    status: $('#edStatus').value,
  };
  try {
    if (editingTxn.manualId) {
      await api(`/api/transactions/${editingTxn.id}`, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      await api(`/api/transactions/${editingTxn.id}/edit`, { method: 'POST', body: JSON.stringify(body) });
    }
    toast('已保存修改', 'success');
    $('#editModal').classList.add('hidden');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
  }
};

/* ---------- 批量导出 / 下钻明细窗口 / 批量修改 ---------- */
const CSV_COLS = [
  ['date', '日期'],
  ['direction', '收支方向'],
  ['amount', '金额'],
  ['category', '分类'],
  ['counterparty', '交易对方'],
  ['description', '摘要'],
  ['account', '账户'],
  ['status', '状态'],
  ['txid', '交易号'],
  ['duplicates', '来源数'],
  ['sources', '来源文件'],
];
function csvCell(v) {
  const raw = String(v == null ? '' : v);
  // 与内核 exportCsv 同一条规则：=+-@ 或制表符开头会被 Excel 当公式执行，补单引号按文本读入；
  // 纯数字（金额列）保持原样，否则导出的账本没法直接求和
  const s = /^[=+\-@\t\r]/.test(raw) && !/^[+\-]?\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function rowsToCsv(rows) {
  const line = t =>
    CSV_COLS.map(([k]) =>
      csvCell(
        k === 'direction'
          ? dirLabel(t.direction)
          : k === 'amount'
            ? Number(t.amount || 0).toFixed(2)
            : k === 'sources'
              ? (t.sources || []).join(' | ')
              : t[k],
      ),
    ).join(',');
  return '\ufeff' + [CSV_COLS.map(c => c[1]).join(','), ...rows.map(line)].join('\n');
}
function fileStamp() {
  const d = new Date(),
    p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function exportRowsCsv(rows, name) {
  if (!rows.length) return toast('未选中任何记录', 'error');
  const blob = new Blob([rowsToCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(name || '账本明细').replace(/[\\/:*?"<>|]/g, '_')}-明细-${fileStamp()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast(`已导出 ${rows.length} 笔明细`, 'success');
}

/* 下钻窗口：图表元素、统计卡、明细表共用一套选择 + 批量操作界面 */
let drillScope = null;
const drillSel = new Set();
// 窗口与卡片用的是同一套分页：页码是用户自己站的位置，操作后的整块重画不该把它冲掉
const drillView = { page: 1, size: TABLE_PAGE_SIZE };

/* ---------- 窗口拖拽 ----------
   弹窗按 flex 居中，正好压住它来源的那张卡片；按住标题栏把它切成绝对定位挪开。
   用 pointer capture 而非 document 级监听：指针跑到窗口外也继续跟手，抬起即止。 */
function makeDraggable(box, grip) {
  let offX = 0,
    offY = 0;
  const clamp = () => {
    const maxX = Math.max(8, innerWidth - box.offsetWidth - 8);
    const maxY = Math.max(8, innerHeight - box.offsetHeight - 8);
    box.style.left = Math.min(Math.max(parseFloat(box.style.left) || 8, 8), maxX) + 'px';
    box.style.top = Math.min(Math.max(parseFloat(box.style.top) || 8, 8), maxY) + 'px';
  };
  grip.addEventListener('pointerdown', e => {
    // 只认左键：右键/中键不该把窗口拖走，也不该被当成拖拽起点
    if (e.button !== 0 || e.isPrimary === false) return;
    e.preventDefault();
    const r = box.getBoundingClientRect();
    // 首次拖动才脱离 flex 居中，先落到当前视觉位置，避免点下去就跳一下
    if (box.style.position !== 'absolute') {
      Object.assign(box.style, { position: 'absolute', margin: '0', left: r.left + 'px', top: r.top + 'px' });
    }
    offX = r.left - e.clientX;
    offY = r.top - e.clientY;
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', e => {
    if (!grip.hasPointerCapture(e.pointerId)) return;
    // 左键松开了（中途换键、或抬起事件丢失）就停止跟随，别让窗口自己飘
    if (!(e.buttons & 1)) {
      grip.releasePointerCapture(e.pointerId);
      return;
    }
    box.style.left = e.clientX + offX + 'px';
    box.style.top = e.clientY + offY + 'px';
    clamp();
  });
  const release = e => {
    if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
  };
  grip.addEventListener('pointerup', release);
  grip.addEventListener('pointercancel', release);
  addEventListener('resize', () => {
    if (box.style.position === 'absolute') clamp();
  });
}
makeDraggable($('#drillModal .modal-box'), $('#drillModal .drill-head'));

function openDrill(scope) {
  drillScope = scope;
  drillSel.clear();
  drillView.page = 1;
  // 右键进来就是要处理这批数据，默认全选；未选中任何记录时批量按钮不可用
  for (const t of scope.rows) drillSel.add(t.id);
  $('#drillTitle').textContent = scope.title;
  $('#drillSub').textContent = scope.sub;
  renderDrill();
  showWindow('#drillModal');
  // 换了一批数据就是新的下钻：上一次窗口滚到哪儿与这次无关，从顶部看起。
  // 必须在窗口显示之后设——display:none 的元素没有布局， scrollTop 写了也不生效
  $('#drillList').scrollTop = 0;
}
function drillRows() {
  return drillScope ? drillScope.rows.filter(t => drillSel.has(t.id)) : [];
}
function renderDrill(resetScroll: any = null) {
  // 顺序与卡片默认一致（时间倒序）：同一个视图的两处列表不该给出两种先后，
  // 否则对着卡片翻到第 2 页、开窗口却从另一批行开始看
  const rows = [...drillScope.rows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  clampPage(drillView, rows.length);
  const shown = rows.slice((drillView.page - 1) * drillView.size, drillView.page * drillView.size);
  const list = $('#drillList');
  // 列表整块重画：勾一格、或就地解去重之后都该留在原来那一屏，而不是弹回顶部；
  // 只有翻页/跳页（看到的已不是同一批行）才明确回到顶部
  const keepTop = resetScroll ? 0 : list.scrollTop;
  list.innerHTML = `
    <table class="data"><thead><tr>
      <th class="sel-cell"><input type="checkbox" class="sel-all" title="全选本视图 ${rows.length} 笔"></th>
      <th class="ops-cell"></th><th>时间</th><th>方向</th><th>金额</th><th>分类</th>
      <th>交易对方</th><th>摘要</th><th>账户</th><th>来源</th>
    </tr></thead><tbody>
      ${shown.map(t => txnRowHtml(t, drillSel.has(t.id))).join('')}
    </tbody></table>`;
  $('#drillPager').innerHTML = pagerHtml(drillView, rows.length);
  const all = $('#drillList .sel-all');
  all.checked = rows.length > 0 && drillSel.size === rows.length;
  all.indeterminate = drillSel.size > 0 && drillSel.size < rows.length;
  all.onchange = () => {
    drillSel.clear();
    if (all.checked) for (const t of rows) drillSel.add(t.id);
    renderDrill();
  };
  // 行内三处接线都按 slice 的下标取行，不必再拿 id 回查
  const trs = list.querySelectorAll('tbody tr');
  shown.forEach((t, i) => {
    const tr = trs[i];
    tr.querySelector('.row-menu-btn').onclick = e => {
      e.stopPropagation();
      openRowMenu(e.currentTarget, t);
    };
    if (!SNAPSHOT) tr.addEventListener('contextmenu', e => openElementMenu(e, rowMenuItems(t)));
    const box = tr.querySelector('input');
    box.onchange = () => {
      box.checked ? drillSel.add(t.id) : drillSel.delete(t.id);
      renderDrill();
    };
  });
  bindPager($('#drillPager'), drillView, () => drillScope.rows.length, renderDrill);
  const n = drillSel.size;
  $('#drillInfo').textContent = `已选 ${n} / ${rows.length} 笔`;
  $('#btnDrillExport').disabled = !n;
  $('#btnDrillBatch').disabled = !n;
  $('#btnDrillReview').disabled = !n;
  $('#btnDrillHide').disabled = !n;
  list.scrollTop = keepTop;
}
$('#btnDrillClose').onclick = () => $('#drillModal').classList.add('hidden');
// 明细窗口里的行与卡片里的行是同一套接线（contextmenu + 常驻 ⋯），长按也得同样补位，
// 否则触屏下窗口里的行只能靠那颗按钮
attachLongPress($('#drillList'));
$('#btnDrillExport').onclick = () => exportRowsCsv(drillRows(), drillScope.title);
$('#btnDrillBatch').onclick = () => openBatchModal(drillRows());
$('#btnDrillReview').onclick = () => doReview(drillRows(), 'confirmed');
$('#btnDrillHide').onclick = () => batchHide(drillRows());

const BATCH_FIELDS = [
  { key: 'category', label: '分类', kind: 'text', list: 'catBatchList' },
  { key: 'counterparty', label: '交易对方', kind: 'text' },
  { key: 'account', label: '账户', kind: 'text', list: 'acctBatchList' },
  { key: 'description', label: '摘要', kind: 'text' },
  { key: 'status', label: '状态', kind: 'text' },
  { key: 'amount', label: '金额', kind: 'number' },
  { key: 'direction', label: '收支方向', kind: 'enum' },
  { key: 'date', label: '时间', kind: 'date' },
];
const BATCH_OPS = {
  text: [
    ['set', '替换为'],
    ['append', '追加'],
    ['clear', '清空'],
  ],
  number: [
    ['set', '替换为'],
    ['delta', '增减'],
  ],
  enum: [['set', '设为']],
  date: [
    ['shift', '偏移天数'],
    ['set', '替换为'],
  ],
};
let batchRows = [];

function batchValueHtml(field, op) {
  if (field.kind === 'enum') {
    return '<select class="bf-val"><option value="expense">支出</option><option value="income">收入</option><option value="neutral">不计收支</option></select>';
  }
  if (op === 'clear') return '<span class="muted bf-hint">（无需填写）</span>';
  if (field.kind === 'date') {
    return op === 'shift'
      ? '<input class="bf-val" type="number" step="1" placeholder="如 30 或 -7">'
      : '<input class="bf-val" type="datetime-local">';
  }
  if (field.kind === 'number') {
    return `<input class="bf-val" type="number" step="0.01" placeholder="${op === 'delta' ? '如 -10（减少）' : '新金额'}">`;
  }
  return `<input class="bf-val" type="text"${field.list ? ` list="${field.list}"` : ''} placeholder="${op === 'append' ? '追加内容' : '新内容'}">`;
}
function openBatchModal(rows) {
  if (SNAPSHOT) return;
  if (!rows.length) return toast('未选中任何记录', 'error');
  batchRows = rows;
  $('#batchScope').textContent = `选中 ${rows.length} 笔`;
  const uniq = key => [...new Set(txns.map(t => t[key]).filter(Boolean))].sort();
  $('#catBatchList').innerHTML = uniq('category')
    .map(v => `<option value="${esc(v)}">`)
    .join('');
  $('#acctBatchList').innerHTML = uniq('account')
    .map(v => `<option value="${esc(v)}">`)
    .join('');
  $('#batchFields').innerHTML = BATCH_FIELDS.map(
    f => `
    <div class="batch-row" data-k="${f.key}">
      <label class="check"><input type="checkbox" class="bf-on"> ${f.label}</label>
      <select class="bf-op">${BATCH_OPS[f.kind].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <span class="bf-slot">${batchValueHtml(f, BATCH_OPS[f.kind][0][0])}</span>
    </div>`,
  ).join('');
  $('#batchFields')
    .querySelectorAll('.batch-row')
    .forEach(row => {
      const field = BATCH_FIELDS.find(f => f.key === row.dataset.k);
      row.querySelector('.bf-on').onchange = e => {
        row.classList.toggle('on', e.target.checked);
        schedulePreview();
      };
      row.querySelector('.bf-op').onchange = e => {
        row.querySelector('.bf-slot').innerHTML = batchValueHtml(field, e.target.value);
        schedulePreview();
      };
      // 预览要跟着两种事件走：WebKit 对 <select>（方向那一档）只发 change 不发 input
      row.addEventListener('input', schedulePreview);
      row.addEventListener('change', schedulePreview);
    });
  $('#batchPreview').innerHTML = '<span class="muted">勾选字段并填写新值后，这里显示影响面与改动预览</span>';
  showWindow('#batchModal');
}
function readPatch() {
  const patch = {};
  $('#batchFields')
    .querySelectorAll('.batch-row')
    .forEach(row => {
      if (!row.querySelector('.bf-on').checked) return;
      const op = row.querySelector('.bf-op').value;
      const val = row.querySelector('.bf-val');
      patch[row.dataset.k] = { op, value: val ? val.value : '' };
    });
  return patch;
}
let previewTimer = null;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(showPreview, 320);
}
// 预览走 dryRun：口径与真正写入用的是同一段服务端逻辑，不在前端复制规则
async function showPreview() {
  const patch = readPatch();
  const box = $('#batchPreview');
  if (!Object.keys(patch).length) {
    box.innerHTML = '<span class="muted">勾选字段并填写新值后，这里显示影响面与改动预览</span>';
    return;
  }
  box.innerHTML = '<span class="muted">计算中…</span>';
  try {
    const r = await api('/api/batch/edit', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true, ids: batchRows.map(t => t.id), patch }),
    });
    renderPreview(r, box);
  } catch (e) {
    box.innerHTML = `<span class="muted">${esc(e.message)}</span>`;
  }
}
function renderPreview(r, box) {
  const head = `<div class="batch-count">影响 <b>${r.count}</b> 笔${r.skipped ? ` · ${r.skipped} 笔已是目标值` : ''}</div>`;
  if (!r.preview || !r.preview.length) {
    box.innerHTML = head + '<span class="muted">没有需要改动的内容</span>';
    return;
  }
  box.innerHTML =
    head +
    r.preview
      .map(
        p => `
    <div class="prev-item">
      <div class="prev-at">${esc(p.at)}</div>
      ${p.fields.map(f => `<div class="prev-diff"><span class="pf">${esc(f.field)}</span><s>${f.from ? esc(f.from) : '（空）'}</s><i>→</i><b>${f.to ? esc(f.to) : '（空）'}</b></div>`).join('')}
    </div>`,
      )
      .join('') +
    (r.count > r.preview.length ? `<div class="muted">其余 ${r.count - r.preview.length} 笔同规则</div>` : '');
}
$('#btnBatchCancel').onclick = () => $('#batchModal').classList.add('hidden');
$('#batchModal').addEventListener('click', e => {
  if (e.target.id === 'batchModal') $('#batchModal').classList.add('hidden');
});
$('#btnBatchSave').onclick = async () => {
  const patch = readPatch();
  if (!Object.keys(patch).length) return toast('未勾选要修改的字段', 'error');
  try {
    const r = await api('/api/batch/edit', {
      method: 'POST',
      body: JSON.stringify({ ids: batchRows.map(t => t.id), patch }),
    });
    $('#batchModal').classList.add('hidden');
    $('#drillModal').classList.add('hidden');
    await refresh();
    toastUndo(`已批量修改 ${r.count} 笔${r.skipped ? `（${r.skipped} 笔无需改动）` : ''}`, r.opId);
  } catch (e) {
    toast(e.message, 'error');
  }
};

async function batchHide(rows) {
  if (!rows.length) return toast('未选中任何记录', 'error');
  if (
    !(await askConfirm(`隐藏选中的 ${rows.length} 笔？\n来自文件的记录只是被隐藏，可在左栏或撤销里恢复。`, {
      danger: true,
      okText: '隐藏',
    }))
  )
    return;
  try {
    const r = await api('/api/batch/hide', { method: 'POST', body: JSON.stringify({ ids: rows.map(t => t.id) }) });
    $('#drillModal').classList.add('hidden');
    await refresh();
    toastUndo(`已隐藏 ${r.count} 笔`, r.opId);
  } catch (e) {
    toast(e.message, 'error');
  }
}

// 复核出队：人的决定按 rawId 存在内核另一层，确认后既退出待复核筛选，也解除去重的弱通道限制
async function doReview(rows, reviewState) {
  if (!rows.length) return toast('未选中任何记录', 'error');
  try {
    const r = await api('/api/batch/review', {
      method: 'POST',
      body: JSON.stringify({ ids: rows.map(t => t.id), reviewState }),
    });
    await refresh();
    toastUndo(`${reviewState === 'confirmed' ? '已确认复核' : '已退回待复核'} ${r.count} 笔`, r.opId);
  } catch (e) {
    toast(e.message, 'error');
  }
}

/* ---------- 可撤销提示：批量操作整组回滚，超时后仍可在账户设置里撤销 ---------- */
function toastUndo(msg, opId) {
  const t = document.createElement('div');
  t.className = 'toast success wide';
  const span = document.createElement('span');
  span.textContent = msg;
  const btn = document.createElement('button');
  btn.className = 'btn sm ghost';
  btn.textContent = '撤销';
  btn.onclick = () => undoOp(opId);
  t.append(span, btn);
  $('#toasts').appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 300);
  }, 9000);
}
async function undoOp(opId) {
  if (!(await askConfirm('撤销这一组批量操作？改动前的字段值会原样恢复。', { okText: '撤销' }))) return;
  try {
    const r = await api(`/api/ops/${opId}/undo`, { method: 'POST', body: '{}' });
    toast(`已撤销：${r.label}（${r.undone} 笔）`, 'success');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
  }
}
function renderOpsCard() {
  const list = stateInfo.ops || [];
  const box = $('#opsList');
  if (!box) return;
  if (!list.length) {
    box.innerHTML = '<span class="muted">暂无可撤销的批量操作</span>';
    return;
  }
  box.innerHTML = list
    .map(
      o => `
    <div class="ops-row">
      <span class="ops-label" title="${esc(o.label)}">${esc(o.label)}</span>
      <span class="muted">${new Date(o.at).toLocaleString('zh-CN')}</span>
      <button class="btn sm ghost" data-op="${esc(o.id)}">撤销</button>
    </div>`,
    )
    .join('');
  box.querySelectorAll('button').forEach(b => {
    b.onclick = () => undoOp(b.dataset.op);
  });
}

/* 记录在去重合并结果里的身份会随编辑变化（id 含内容哈希），用组成员集合把它对回新记录 */
function groupKeyOf(t) {
  return t.rawIds && t.rawIds.length ? t.rawIds.slice().sort().join(',') : t.rawId || t.id;
}
function syncDrillWithState() {
  if (!drillScope || $('#drillModal').classList.contains('hidden')) return;
  const byGroup = new Map(txns.map(t => [groupKeyOf(t), t]));
  const idMap = new Map();
  const rows = [];
  for (const old of drillScope.rows) {
    const fresh = byGroup.get(groupKeyOf(old));
    if (!fresh) continue;
    idMap.set(old.id, fresh.id);
    rows.push(fresh);
  }
  drillScope = { ...drillScope, rows, sub: drillScope.sub.replace(/· \d+ 笔$/, `· ${rows.length} 笔`) };
  const keep = [];
  for (const id of drillSel) if (idMap.has(id)) keep.push(idMap.get(id));
  drillSel.clear();
  for (const id of keep) drillSel.add(id);
  renderDrill();
}

/* ---------- 卡片编辑弹窗 ---------- */
let editingId = null;
// 编辑器里的宽度状态：和卡片头、整理卡片用的是同一个下拉小选单
let editWmode = 'wide';
// 窄屏档里下拉显示的是「生效状态」（恒为占整行、另两档变灰），但写回的得是这张卡自己的偏好——
// 转回宽屏不该发现原来的档位被一次保存抹掉了

let editSkel = false; // 正在编辑的是骨架卡（总览/交易明细）：宽度固定占整行
function renderEditWidth() {
  const sel = $('#pWidth');
  const locked = isNarrowTier() || editSkel;
  sel.innerHTML = widthModeOptions(editWmode, locked);
  sel.value = editWmode;
  sel.title = widthModeTitle(editWmode, editSkel ? { skeleton: true } : null);
  $('#pWidthDesc').textContent = WIDTH_MODE_DESC[editWmode];
}
// 编辑器里的下拉只反映生效状态：窄屏档 / 骨架卡里另外两档是变灰的，程序化改动也不许把它显示成「收缩」
$('#pWidth').onchange = e => {
  editWmode = isNarrowTier() || editSkel ? 'full' : e.target.value;
  renderEditWidth();
};

function openModal(panel) {
  editingId = panel ? panel.id : null;
  $('#modalTitle').textContent = panel ? '编辑卡片' : '添加卡片';
  $('#pTitle').value = (panel && panel.title) || '';
  $('#pType').value = (panel && panel.type) || 'line';
  $('#pDimension').value = (panel && panel.dimension) || 'month';
  $('#pMetric').value = (panel && panel.metric) || 'expense';
  $('#pTopN').value = (panel && panel.topN) || 10;
  editSkel = panel ? isSkeleton(panel) : false;
  editWmode = widthMode(panel);
  renderEditWidth();
  $('#pKeyword').value = (panel && panel.keyword) || '';
  $('#pFrom').value = (panel && panel.from) || '';
  $('#pTo').value = (panel && panel.to) || '';
  updateDimRows();
  showWindow('#modal');
}
function updateDimRows() {
  const t = $('#pType').value;
  const needDim = !['stats', 'table'].includes(t);
  document.querySelectorAll('.dim-row').forEach(el => (el.style.display = needDim ? 'block' : 'none'));
  if (needDim) applyViewCaps();
  updateDateRow();
}

// 说明行：讲清这个视图实际怎么分类
function setDimNote(sel, text) {
  const el = $(sel);
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

// 按视图能力表收拾编辑卡片里的三个控件：无效选项置灰；整组无效就禁用控件，换成一句说明
function applyViewCaps() {
  const t = $('#pType').value;
  const caps = VIEW_CAPS[t] || { dims: ALL_DIMS, metrics: ALL_METRICS };
  // 统计维度
  const dimSel = $('#pDimension');
  for (const o of dimSel.options) o.disabled = !caps.dims.includes(o.value);
  const dimOk = caps.dims.length > 0;
  dimSel.disabled = !dimOk;
  // 当前值这张图已经不认了，就换成它实际采用的那个：下拉停在一个假的选项上更糟
  if (!caps.dims.includes(dimSel.value)) dimSel.value = caps.dimValue || caps.dims[0] || dimSel.value;
  setDimNote('#pDimensionNote', caps.dimNote || '');
  // 统计指标
  const mSel = $('#pMetric');
  for (const o of mSel.options) o.disabled = !caps.metrics.includes(o.value);
  const mOk = caps.metrics.length > 0;
  mSel.disabled = !mOk;
  if (!caps.metrics.includes(mSel.value)) mSel.value = caps.metrics[0] || mSel.value;
  setDimNote('#pMetricNote', caps.metricNote || '');
  // TopN：只有饼图、排行、堆叠柱真的截断条目
  const nInp = $('#pTopN');
  nInp.disabled = !caps.topN;
  $('#pTopNLabel').textContent = caps.topNLabel || '显示条数 TopN';
  setDimNote('#pTopNNote', caps.topN ? '' : '这个视图不限制条目数量，TopN 不适用。');
}
// 日期范围只对「时间轴视图」有意义：横轴是时间（按月 / 按日，或日历 / 堆叠这类天生时间轴）时才可限定区间
function updateDateRow() {
  const show = isTimeAxis({ type: $('#pType').value, dimension: $('#pDimension').value });
  $('#dateRow').style.display = show ? 'grid' : 'none';
}
$('#pType').addEventListener('change', updateDimRows);
$('#pDimension').addEventListener('change', updateDateRow);
$('#btnAddPanel').onclick = () => openModal(null);
let organizeAfterEdit = false; // 从「整理卡片」进入编辑器时，关掉编辑器要回到整理卡片
function closeEditor() {
  $('#modal').classList.add('hidden');
  if (organizeAfterEdit) {
    organizeAfterEdit = false;
    openOrganize();
  }
}
$('#btnModalCancel').onclick = closeEditor;
$('#modal').addEventListener('click', e => {
  if (e.target.id === 'modal') closeEditor();
});
$('#btnModalSave').onclick = async () => {
  const skel = editingId ? isSkeleton(layout.find(p => p.id === editingId)) : false;
  const timeAxis = isTimeAxis({ type: $('#pType').value, dimension: $('#pDimension').value });
  const panel: any = {
    id: editingId || uid(),
    title: $('#pTitle').value.trim(),
    type: $('#pType').value,
    dimension: $('#pDimension').value,
    metric: $('#pMetric').value,
    topN: parseInt($('#pTopN').value, 10) || 10,
    wmode: skel || isNarrowTier() ? 'full' : editWmode,
    keyword: $('#pKeyword').value.trim(),
    // 日期范围只对时间轴视图生效；非时间轴视图存空，避免残留区间误过滤掉数据
    from: timeAxis ? $('#pFrom').value || '' : '',
    to: timeAxis ? $('#pTo').value || '' : '',
  };
  if (editingId) {
    const i = layout.findIndex(p => p.id === editingId);
    const old = layout[i];
    if (old) panel.skeleton = old.skeleton; // 骨架标记（不可删除）不能被编辑丢掉
    if (i >= 0) layout[i] = panel;
  } else {
    layout.push(panel);
  }
  await saveLayout();
  $('#modal').classList.add('hidden');
  renderAll();
  if (organizeAfterEdit) {
    organizeAfterEdit = false;
    openOrganize();
  }
  toast('卡片已保存', 'success');
};

/* ---------- 整理卡片 ---------- */
// 卡片的顺序、实测最小宽度、宽度状态集中在这里调；卡片头部的宽度下拉也能就地改
function openOrganize() {
  renderOrganize();
  showWindow('#organizeModal');
}
function closeOrganize() {
  $('#organizeModal').classList.add('hidden');
}
function renderOrganize() {
  const list = $('#organizeList');
  list.innerHTML = '';
  if (!layout.length) {
    list.innerHTML = '<li class="muted">还没有卡片，先添加一张</li>';
    return;
  }
  for (const panel of layout) {
    const title = panel.title || autoTitle(panel);
    const li = document.createElement('li');
    li.className = 'organize-item';
    li.draggable = true;
    li.dataset.id = panel.id;
    // 一块 = 一张卡片：上行说清是哪张卡片（卡片名 + 视图种类），下行才是它的控制项
    li.innerHTML = `
      <div class="organize-head">
        <span class="organize-grip" title="拖动排序">⠿</span>
        <span class="organize-title" title="${esc(title)}">${esc(title)}</span>
        <span class="organize-kind">${esc(TYPE_TAGS[panel.type] || '')}</span>
        <button class="btn sm organize-menu" title="卡片操作">⋯</button>
      </div>
      <div class="organize-controls">
        <span class="organize-mwval" title="卡片的最小宽度按内容实测得出">实测最小宽度 ${organizeWidthText(panel)}</span>
        ${widthModeHtml(panel, 'sm')}
        ${isSkeleton(panel) ? '<span class="organize-skeleton">不可删除</span>' : ''}
      </div>`;
    const menuBtn = li.querySelector('.organize-menu');
    menuBtn.onclick = e => {
      e.stopPropagation();
      openMenu(menuBtn, organizeMenuItems(panel), 'organize:' + panel.id);
    };
    list.appendChild(li);
  }
}
function organizeMenuItems(panel) {
  const items: any[] = [
    {
      label: '编辑卡片',
      icon: 'i-edit',
      act: () => {
        organizeAfterEdit = true;
        closeOrganize();
        openModal(panel);
      },
    },
  ];
  if (!isSkeleton(panel))
    items.push({
      label: '删除卡片',
      icon: 'i-trash',
      danger: true,
      act: () => {
        removePanel(panel.id);
        renderOrganize();
      },
    });
  return items;
}
function organizeWidthText(panel) {
  try {
    return panelWidth(panel, applyFilters(panel)) + 'px';
  } catch (e) {
    return '—';
  }
}
$('#btnOrganize').onclick = () => openOrganize();
$('#btnOrganizeClose').onclick = () => closeOrganize();
$('#btnOrganizeAdd').onclick = () => {
  organizeAfterEdit = true;
  closeOrganize();
  openModal(null);
};
$('#btnOrganizeReset').onclick = async () => {
  setLayout(normalizeLayout(defaultLayout()));
  await saveLayout();
  renderAll();
  renderOrganize();
  toast('已恢复默认布局', 'success');
};
$('#organizeModal').addEventListener('click', e => {
  if (e.target.id === 'organizeModal') closeOrganize();
});
$('#organizeList').addEventListener('click', e => {
  // 编辑/删除都收进每张卡片右上角的「⋯」菜单，这里只负责别让点击冒泡到弹窗背景
  if (e.target.closest('.organize-menu')) e.stopPropagation();
});
// 宽度状态就地改：下拉选完立刻写到看板卡片上，再重刷列表把这一行的提示同步过来
$('#organizeList').addEventListener('change', e => {
  const sel = e.target.closest('.width-select');
  if (!sel) return;
  const li = sel.closest('li');
  const panel = li && layout.find(p => p.id === li.dataset.id);
  if (!panel) return;
  setWidthMode(panel, sel.value);
  renderOrganize();
});
let organizeDragId = null;
$('#organizeList').addEventListener('dragstart', e => {
  const li = e.target.closest('li');
  if (!li) return;
  organizeDragId = li.dataset.id;
  e.dataTransfer.setData('text/plain', organizeDragId);
  e.dataTransfer.effectAllowed = 'move';
});
// 落在目标的上半边 = 插到它前面，下半边 = 插到它后面（只调前后顺序）
$('#organizeList').addEventListener('dragover', e => {
  e.preventDefault();
  const li = e.target.closest('li');
  if (!li) return;
  const r = li.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  li.classList.toggle('drop-after', after);
  li.classList.toggle('drop-before', !after);
});
$('#organizeList').addEventListener('dragleave', e => {
  const li = e.target.closest('li');
  if (li && !li.contains(e.relatedTarget)) li.classList.remove('drop-before', 'drop-after');
});
$('#organizeList').addEventListener('drop', e => {
  e.preventDefault();
  const li = e.target.closest('li');
  const after = li && li.classList.contains('drop-after');
  document
    .querySelectorAll('#organizeList .drop-before, #organizeList .drop-after')
    .forEach(el => el.classList.remove('drop-before', 'drop-after'));
  const srcId = organizeDragId;
  organizeDragId = null;
  if (!li || !srcId || li.dataset.id === srcId) return;
  movePanelBefore(srcId, li.dataset.id, after);
  renderOrganize();
});
// 换梯度后，开着的编辑弹窗里那个宽度控件要立刻跟着换（不让用户重开一次才看到新档位）
export function syncEditorWidth() {
  editWmode = widthMode(layout.find(x => x.id === editingId));
  renderEditWidth();
}

export {
  openEntryModal,
  doSplit,
  doUnsplit,
  doDeleteTxn,
  openEditModal,
  renderParts,
  exportRowsCsv,
  rowsToCsv,
  makeDraggable,
  openDrill,
  drillRows,
  renderDrill,
  openBatchModal,
  batchHide,
  doReview,
  toastUndo,
  undoOp,
  renderOpsCard,
  syncDrillWithState,
  editingId,
  editWmode,
  editSkel,
  renderEditWidth,
  openModal,
  updateDimRows,
  applyViewCaps,
  updateDateRow,
  closeEditor,
  openOrganize,
  closeOrganize,
  renderOrganize,
};
