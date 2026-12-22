// 明细表：分页条、行外观、排序与勾选（卡片与下钻窗口共用同一套）。
import { SNAPSHOT, filters } from './state.js';
import { esc, fmt, dirLabel } from './dom.js';
import { panelScope, riskRank, isPending, isMerged, isDetached } from './filters.js';
import { openRowMenu, openElementMenu, rowMenuItems } from './menus.js';
import { openDrill, openBatchModal, doReview, batchHide, exportRowsCsv } from './modals.js';
import { autoTitle } from './panels.js';
/* ---------- 明细：卡片与下钻窗口共用同一份分页条与行外观 ----------
   两处形象必须一致，所以 markup 由一个函数生成、行为由一个函数接线（跟宽度三档的「三处同一组件」同一个道理）。
   页码、每页大小、排序按卡片 id 存进 tableViewState：任何一次操作都会整盘重渲染，
   但「翻到第几页、按哪列排」是用户自己站的位置，不该被这一次重渲染冲掉。 */
const TABLE_PAGE_SIZE = 20;
const tableViewState = new Map();

function cardTableView(panel) {
  let st = tableViewState.get(panel.id);
  if (!st) {
    st = { page: 1, size: TABLE_PAGE_SIZE, sortKey: 'date', sortDir: -1 };
    tableViewState.set(panel.id, st);
  }
  return st;
}

const pageCount = (st, total) => Math.max(1, Math.ceil(total / st.size));

// 页码夹进有效区间：批量隐藏或改筛选之后总笔数变少，不能停在一张空页上
function clampPage(st, total) {
  st.page = Math.min(Math.max(1, st.page), pageCount(st, total));
  return st.page;
}

function pagerHtml(st, total) {
  const pages = pageCount(st, total);
  const btn = (pg, label, disabled) =>
    `<button class="btn" data-pg="${pg}"${disabled ? ' disabled' : ''}>${label}</button>`;
  return `<div class="pager">
    <span class="pg-total">共 ${total} 笔</span>
    ${btn('first', '首页', st.page <= 1)}
    ${btn('prev', '上一页', st.page <= 1)}
    <span class="pg-now">第 <input class="pg-jump" type="number" min="1" max="${pages}" value="${st.page}" title="输入页码，回车跳转"> / ${pages} 页</span>
    ${btn('next', '下一页', st.page >= pages)}
    ${btn('last', '末页', st.page >= pages)}
  </div>`;
}

// 明细行也只有一份外观：卡片有的徽章（手动 / 已解去重 / 来源浮层），窗口里一模一样。
// 两处曾各写各的，窗口那份少了三枚徽章——同一个视图给出两种行样子，就是「形象不一致」。
// 视觉通道行的行级标记：金额正是最需要人看一眼的那一列，标记就挂在金额旁边。
// 余额链对不上是硬伤（读丢小数点、读多位数必然断链），单独用警示色；其余只说明「机器读的」
function reviewMark(t) {
  if (!isPending(t)) return '';
  const conf = t.ocrConf == null ? '' : ` · 置信 ${Math.round(t.ocrConf * 100)}%`;
  const why =
    t.balanceOk === false ? `余额链对不上，这一笔金额多半读错了${conf}` : `视觉通道识别，尚未经人工确认${conf}`;
  return ` <span class="badge review${t.balanceOk === false ? ' risk' : ''}" title="${esc(why)}">复核</span>`;
}

// 摘要 / 账户 / 来源在卡片里挤不下（10 列塞进半屏宽，170px 一列只能截断）：
// 卡片版（compact）把这三样并成一句小字挂在交易对方下面，一屏看得到全部信息、不用横向滚动；
// 下钻窗口宽，仍走完整 10 列（compact=false），行样子与原来一模一样。
function txnRowHtml(t, checked, compact: boolean = false) {
  const dup = isMerged(t)
    ? `<span class="badge" title="${esc((t.sources || []).join('\n'))}">${t.duplicates} 来源</span>`
    : `<span class="muted" title="${esc((t.sources || []).join('\n'))}">1</span>`;
  const detached = isDetached(t)
    ? ' <span class="badge detached" title="该笔已被解去重，不参与合并">已解去重</span>'
    : '';
  const date = t.hasTime ? new Date(t.date).toLocaleString('zh-CN', { hour12: false }) : t.day;
  // 摘要与账户是账单原文，进 HTML 前必须转义（dup/detached 是本文件拼的标签，本来就该是 HTML）
  const meta = [
    t.description ? `摘要 ${esc(t.description)}` : '',
    t.account ? `账户 ${esc(t.account)}` : '',
    `${dup}${detached}`,
  ]
    .filter(Boolean)
    .join(' · ');
  return `<tr data-id="${esc(t.id)}" class="${isMerged(t) || isDetached(t) ? 'has-dup ' : ''}${checked ? 'selected' : ''}">
    <td class="sel-cell"><input type="checkbox" data-id="${esc(t.id)}" aria-label="选择这笔"${checked ? ' checked' : ''}></td>
    <td class="ops-cell"><div class="row-ops"><button class="btn row-menu-btn" title="操作" aria-label="这笔的操作">⋯</button></div></td>
    <td>${date}</td>
    <td><span class="dir-pill ${t.direction}">${dirLabel(t.direction)}</span>${t.manual ? ' <span class="badge manual">手动</span>' : ''}</td>
    <td class="num ${t.direction}-t">${fmt(t.amount)}${reviewMark(t)}</td>
    <td>${esc(t.category)}</td>
    <td title="${esc(t.counterparty)}">${esc(t.counterparty)}${compact && meta ? `<div class="row-meta muted">${meta}</div>` : ''}</td>
    ${
      compact
        ? ''
        : `<td title="${esc(t.description)}">${esc(t.description)}</td>
    <td>${esc(t.account)}</td>
    <td>${dup}${detached}</td>`
    }
  </tr>`;
}

// 接线：翻页与跳页都是「看到的已不是同一批行」，明确回到顶部（既有约定）；
// 其余重画（勾选、解去重、批量改完刷新）都由外层保住位置
function bindPager(root, st, total, draw) {
  const pager = root.querySelector('.pager');
  if (!pager) return;
  const go = n => {
    const want = Math.min(Math.max(1, n), pageCount(st, total()));
    if (want === st.page) return false;
    st.page = want;
    draw(true);
    return true;
  };
  pager.onclick = e => {
    const b = e.target.closest('button[data-pg]');
    if (!b || b.disabled) return;
    go(
      b.dataset.pg === 'first'
        ? 1
        : b.dataset.pg === 'prev'
          ? st.page - 1
          : b.dataset.pg === 'next'
            ? st.page + 1
            : pageCount(st, total()),
    );
  };
  const jump = pager.querySelector('.pg-jump');
  jump.onchange = () => {
    const n = parseInt(jump.value, 10);
    // 没换页（越界被夹回原页）就把框里的数字改准，别留一个不存在的页码在那儿
    if (!go(Number.isFinite(n) ? n : st.page)) jump.value = st.page;
  };
  jump.onkeydown = e => {
    if (e.key === 'Enter') jump.onchange();
  };
}

const tableRenderers = {
  table(el, data, panel) {
    // 页码、每页、排序跨重渲染保留（按卡片 id 存）；勾选仍只在当次渲染里有效：
    // 记录 id 含内容哈希，整盘重建后旧 id 就对不上任何行，留着只会算出一个对不上账的「已选 N 笔」
    const view = cardTableView(panel);
    const sel = new Set();
    const cols = [
      ['sel', ''],
      ['ops', ''],
      ['date', '时间'],
      ['direction', '方向'],
      ['amount', '金额'],
      ['category', '分类'],
      ['counterparty', '交易对方'],
    ];
    const sortedRows = () =>
      [...data].sort((a, b) => {
        // 「仅待复核」是清队列的界面：余额链断掉的那些金额多半读错了，先排到最前面；
        // 出了这一档不替用户猜排序，仍走他自己选的那一列
        if (filters.review === 'pending') {
          const d = riskRank(a) - riskRank(b);
          if (d) return d;
        }
        const k = view.sortKey === 'dup' || view.sortKey === 'ops' ? 'date' : view.sortKey;
        const va = k === 'amount' ? a.amount : a[k] || '';
        const vb = k === 'amount' ? b.amount : b[k] || '';
        return (va < vb ? -1 : va > vb ? 1 : 0) * view.sortDir;
      });
    const selectedRows = () => sortedRows().filter(t => sel.has(t.id));
    const draw = (resetScroll: any = null) => {
      const rows = sortedRows();
      clampPage(view, rows.length);
      const slice = rows.slice((view.page - 1) * view.size, view.page * view.size);
      const selCount = sel.size;
      const allOn = selCount && selCount === rows.length;
      // 重画是整块 innerHTML 换掉的：勾一个复选框、点一次解去重都不该把表体甩回顶部，
      // 只有翻页与排序这种「看到的已经不是同一批行」才明确回到顶部
      const oldWrap = el.querySelector('.table-wrap');
      const keep = resetScroll || !oldWrap ? null : { top: oldWrap.scrollTop, left: oldWrap.scrollLeft };
      el.innerHTML = `
        <div class="table-bar">
          <span class="muted">已选 <b>${selCount}</b> / ${rows.length} 笔</span>
          <button class="btn sm" data-act="drill">≡ 明细窗口</button>
          <button class="btn sm" data-act="export"${selCount ? '' : ' disabled'}>⬇ 导出选中</button>
          <button class="btn sm primary batch-only" data-act="batch"${selCount ? '' : ' disabled'}>✎ 批量修改</button>
          <button class="btn sm batch-only" data-act="review"${selCount ? '' : ' disabled'}>✓ 标记已复核</button>
          <button class="btn sm ghost batch-only" data-act="hide"${selCount ? '' : ' disabled'}>⊘ 批量隐藏</button>
          <button class="btn sm ghost" data-act="clear"${selCount ? '' : ' disabled'}>清除选择</button>
        </div>
        <div class="table-wrap"><table class="data"><thead><tr>
          ${cols
            .map(([k, label]) =>
              k === 'sel'
                ? `<th class="sel-cell"><input type="checkbox" class="sel-all"${allOn ? ' checked' : ''} title="全选本视图 ${rows.length} 笔"></th>`
                : `<th data-k="${k}" scope="col"${k === 'ops' ? ' class="ops-cell" aria-hidden="true"' : ` aria-sort="${view.sortKey === k ? (view.sortDir > 0 ? 'ascending' : 'descending') : 'none'}"`}>${label}${view.sortKey === k ? (view.sortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`,
            )
            .join('')}
        </tr></thead><tbody></tbody></table></div>
        ${pagerHtml(view, rows.length)}`;
      const tbody = el.querySelector('tbody');
      tbody.innerHTML = slice.map(t => txnRowHtml(t, sel.has(t.id), true)).join('');
      const trs = tbody.querySelectorAll('tr');
      slice.forEach((t, i) => {
        const tr = trs[i];
        tr.querySelector('.row-menu-btn').onclick = e => {
          e.stopPropagation();
          openRowMenu(e.currentTarget, t);
        };
        if (!SNAPSHOT) tr.addEventListener('contextmenu', e => openElementMenu(e, rowMenuItems(t)));
        const box = tr.querySelector('input');
        box.onchange = () => {
          box.checked ? sel.add(t.id) : sel.delete(t.id);
          draw();
        };
      });
      el.querySelector('.sel-all').onchange = e => {
        if (e.target.checked) for (const t of rows) sel.add(t.id);
        else sel.clear();
        draw();
      };
      el.querySelectorAll('th').forEach(
        th =>
          (th.onclick = () => {
            const k = th.dataset.k;
            if (!k || k === 'ops') return;
            if (view.sortKey === k) view.sortDir *= -1;
            else {
              view.sortKey = k;
              view.sortDir = -1;
            }
            view.page = 1; // 换排序就是换内容：从第一页看起
            draw(true);
          }),
      );
      const bar = el.querySelector('.table-bar');
      bar.onclick = e => {
        const btn = e.target.closest('button');
        if (!btn || btn.disabled) return;
        const act = btn.dataset.act;
        if (act === 'drill') openDrill(panelScope(panel, data));
        else if (act === 'export') exportRowsCsv(selectedRows(), panel.title || autoTitle(panel));
        else if (act === 'batch') openBatchModal(selectedRows());
        else if (act === 'review') doReview(selectedRows(), 'confirmed');
        else if (act === 'hide') batchHide(selectedRows());
        else if (act === 'clear') {
          sel.clear();
          draw();
        }
      };
      bindPager(el, view, () => data.length, draw);
      if (keep) {
        const w = el.querySelector('.table-wrap');
        w.scrollTop = keep.top;
        w.scrollLeft = keep.left;
      }
    };
    draw();
  },
};
export {
  TABLE_PAGE_SIZE,
  cardTableView,
  pageCount,
  clampPage,
  pagerHtml,
  reviewMark,
  txnRowHtml,
  bindPager,
  tableRenderers,
};
