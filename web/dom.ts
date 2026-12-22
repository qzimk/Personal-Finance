// DOM 小工具与通用交互外壳：选择器、转义、toast、应用内确认框、窗口层级。
// 每个功能模块都要用的最小面放在这里，避免各模块互相 import 成一团。
import { $, uid } from './state.js';
function fmt(n) {
  return Number(n || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function dirLabel(d) {
  return d === 'expense' ? '支出' : d === 'income' ? '收入' : '不计收支';
}

/* ---------- 窗口层级 ----------
   叠放次序按操作顺序排，不按窗口类型写死：新弹出的、被点过的那一个都升到最顶。
   菜单与提示条要压在窗口栈之上，所以走固定高层级（见 styles.css 的 .row-menu / #toasts）。 */
let zTop = 100;
function raiseWindow(el) {
  if (parseInt(el.style.zIndex, 10) === zTop) return;
  el.style.zIndex = ++zTop;
}
function showWindow(sel) {
  const el = $(sel);
  el.classList.remove('hidden');
  raiseWindow(el);
}
/* ---------- 应用内确认框 ----------
   原生 confirm() 在桌面壳（WebView）里可能被直接吞掉：点了没反应、也没有报错，
   动作像是凭空失效了；而且它是系统样式，跟九套主题完全不搭。
   这里换成应用自己的确认框，语义不变：确定=继续，取消=当作 false 返回。 */
let confirmResolve = null;
function askConfirm(text, opts: any = {}) {
  // 上一个还没答的按取消处理：不能把后来的操作卡在「等一个回答」上
  if (confirmResolve) closeConfirm(false);
  return new Promise(resolve => {
    confirmResolve = resolve;
    $('#confirmText').textContent = text;
    const ok = $('#btnConfirmOk');
    ok.textContent = opts.okText || '确定';
    ok.classList.toggle('primary', !opts.danger);
    ok.classList.toggle('danger', !!opts.danger);
    showWindow('#confirmModal');
  });
}
function closeConfirm(ans) {
  $('#confirmModal').classList.add('hidden');
  const r = confirmResolve;
  confirmResolve = null;
  if (r) r(ans);
}
$('#btnConfirmOk').onclick = () => closeConfirm(true);
$('#btnConfirmCancel').onclick = () => closeConfirm(false);
$('#confirmModal').addEventListener('click', e => {
  if (e.target.id === 'confirmModal') closeConfirm(false);
});
document.addEventListener(
  'pointerdown',
  e => {
    const m = (e.target as any).closest && (e.target as any).closest('.modal');
    if (m) raiseWindow(m);
  },
  true,
);
function esc(s) {
  return String(s == null ? '' : s).replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function toast(msg, type = 'info') {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = msg;
  $('#toasts').appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 300);
  }, 2800);
}

// 写账本失败现在会一路抛到界面：没自己 catch 的调用统一兜底提示。
// 「点了按钮没反应」在记账软件里等于静默丢数据，必须出声。
window.addEventListener('unhandledrejection', e => {
  toast(`操作未完成：${(e.reason && e.reason.message) || e.reason || '未知错误'}`, 'error');
});
/* ---------- 弹窗无障碍 ----------
   以前弹窗只是个 div：Tab 能跑到背后的看板上，读屏不知道这是对话框，Esc 按了没反应。
   这里给所有 .modal 统一补语义与键盘行为，各弹窗不再各写一份。
   Esc 走各自真实的关闭按钮（而不是直接加 hidden）：关窗时该做的清理（清 editingId、停预览）照旧发生。 */
const MODAL_SELECTOR = '.modal';
const ESC_BTN = {
  entryModal: '#btnEntryCancel',
  modal: '#btnModalCancel',
  shareModal: '#btnShareClose',
  settingsModal: '#btnSettingsClose',
  editModal: '#btnEditCancel',
  drillModal: '#btnDrillClose',
  batchModal: '#btnBatchCancel',
  organizeModal: '#btnOrganizeClose',
};
const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

function visibleModals() {
  return [...document.querySelectorAll(MODAL_SELECTOR)].filter(m => !m.classList.contains('hidden'));
}
function topModal() {
  const list = visibleModals();
  return list.length ? list[list.length - 1] : null;
}
function focusables(root) {
  return [...root.querySelectorAll(FOCUSABLE)].filter(el => el.offsetWidth > 0 || el.offsetHeight > 0);
}
let modalReturnFocus = null;

function closeTopModal() {
  const m = topModal();
  if (!m) return false;
  // 确认框有自己的回答通道：Esc = 取消，不能把等待中的 Promise 悬在那儿
  if (m.id === 'confirmModal') {
    closeConfirm(false);
    return true;
  }
  const sel = ESC_BTN[m.id];
  const btn = sel ? $(sel) : null;
  if (btn) {
    btn.click();
    return true;
  }
  m.classList.add('hidden');
  return true;
}

document.addEventListener('keydown', e => {
  const m = topModal();
  if (!m) return;
  if (e.key === 'Escape') {
    if (closeTopModal()) {
      e.preventDefault();
      e.stopPropagation();
    }
    return;
  }
  if (e.key !== 'Tab') return;
  // 焦点陷阱：Tab 只在最上面那个弹窗里转，背景看板拿不到焦点
  const list = focusables(m);
  if (!list.length) return;
  const first = list[0],
    last = list[list.length - 1];
  const inside = m.contains(document.activeElement as any);
  if (e.shiftKey && (!inside || document.activeElement === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (!inside || document.activeElement === last)) {
    e.preventDefault();
    first.focus();
  }
});

// 语义：role=dialog + aria-modal，名字取弹窗里的标题；打开时把焦点搬进去，关掉后还给原来的元素
for (const m of document.querySelectorAll(MODAL_SELECTOR)) {
  m.setAttribute('role', 'dialog');
  m.setAttribute('aria-modal', 'true');
  m.setAttribute('aria-hidden', m.classList.contains('hidden') ? 'true' : 'false');
  const title = m.querySelector('h2, h3');
  if (title) {
    if (!title.id) title.id = `mt-${uid()}`;
    m.setAttribute('aria-labelledby', title.id);
  }
  new MutationObserver(() => {
    const open = !m.classList.contains('hidden');
    m.setAttribute('aria-hidden', open ? 'false' : 'true');
    if (open) {
      modalReturnFocus = document.activeElement;
      raiseWindow(m);
      if (!m.contains(document.activeElement as any)) {
        const first = focusables(m)[0];
        // 有的弹窗自己会把焦点放到某个输入框（如「记一笔」的金额），它先放、这里不抢。
        // preventScroll：焦点一落到元素上浏览器会把它滚进视野，弹窗里的列表会被悄悄滚走
        // （整理卡片正在拖拽时尤其致命：落点算在旧坐标上）
        if (first)
          setTimeout(() => {
            if (!m.contains(document.activeElement as any)) first.focus({ preventScroll: true });
          }, 60);
      }
    } else if (modalReturnFocus && (modalReturnFocus as any).isConnected) {
      try {
        (modalReturnFocus as any).focus();
      } catch (e) {}
      modalReturnFocus = null;
    }
  }).observe(m, { attributes: true, attributeFilter: ['class'] });
}

export { fmt, dirLabel, raiseWindow, showWindow, askConfirm, closeConfirm, esc, toast };
