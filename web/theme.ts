// 主题：下拉与图表配色都从 core/themes.js 的注册表生成，页面里不再抄第二份主题名。
import { SNAPSHOT } from './state.js';
import { THEMES, THEME_IDS, DEFAULT_THEME } from '../core/themes.js';
import { renderAll } from './panels.js';
import { persistUi } from './kernel.js';
const THEME_KEY = 'pf-theme';

// 主题名的唯一来源是 core/themes.js：下拉选项在这里生成，index.html 不再抄一份
export function fillThemeSelect() {
  const sel = document.querySelector('#themeSelect');
  if (!sel) return;
  sel.innerHTML = THEMES.map(t => `<option value="${t.id}">${t.label}</option>`).join('');
}
fillThemeSelect();

// 首屏缓存：权威副本在账本（state.ui.theme），localStorage 只用来避免「加载完才跳一下样式」
let savedTheme = DEFAULT_THEME;
try {
  savedTheme = localStorage.getItem(THEME_KEY) || DEFAULT_THEME;
} catch {}
document.querySelector('#themeSelect').value = SNAPSHOT ? SNAPSHOT.theme || DEFAULT_THEME : savedTheme;
document.body.dataset.theme = document.querySelector('#themeSelect').value;
export function readLegacyTheme() {
  try {
    return localStorage.getItem(THEME_KEY) || null;
  } catch {
    return null;
  }
}
export function setTheme(t) {
  // 注册表里没有的主题名按默认主题走：账本脏数据不该让界面没主题
  const sel = document.querySelector('#themeSelect');
  const v = THEME_IDS.includes(t) ? t : DEFAULT_THEME;
  sel.value = v;
  document.body.dataset.theme = v;
  if (!SNAPSHOT) {
    try {
      localStorage.setItem(THEME_KEY, v);
    } catch {}
  }
}
document.querySelector('#themeSelect').addEventListener('change', async e => {
  setTheme(e.target.value);
  // 先落盘再重画：重画要重算每张卡片的实测宽度，会占住主线程好几秒
  await persistUi({ theme: e.target.value });
  renderAll();
});
if (SNAPSHOT) {
  document.body.classList.add('snapshot');
  document
    .querySelector('.ab-title')
    .insertAdjacentHTML('beforeend', ' <span class="snapshot-badge">快照 · 只读</span>');
}
