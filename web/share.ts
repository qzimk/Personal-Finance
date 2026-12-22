// 分享协作：网页快照、局域网地址、账本摘要与导出。
import { $ } from './state.js';
import { layout, txns } from './state.js';
import { toast, showWindow, fmt } from './dom.js';
import { api, getKernel, saveFile } from './kernel.js';
import { scaleNow } from './layout.js';
/* ---------- 分享协作 ---------- */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板', 'success');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('已复制到剪贴板', 'success');
    } catch {
      toast('复制失败，请手动选择复制', 'error');
    }
    ta.remove();
  }
}
$('#btnShare').onclick = async () => {
  showWindow('#shareModal');
  try {
    const s = await api('/api/share');
    // 这一端没有 Web 服务时（桌面版直连内核）不显示网址，改说清能用的那条路
    const has = !!(s && s.port);
    $('#shareLan').classList.toggle('hidden', !has);
    // 没有可分享网址时，那条说明收在叹号里；地址可用时不显示这个叹号
    $('#shareLanOff').classList.toggle('hidden', has);
    $('#shareLanInfo').classList.toggle('hidden', !has);
    if (has) $('#shareUrl').textContent = `http://${(s.ips && s.ips[0]) || 'localhost'}:${s.port}`;
  } catch {
    $('#shareLan').classList.remove('hidden');
    $('#shareLanOff').classList.add('hidden');
    $('#shareLanInfo').classList.add('hidden');
    $('#shareUrl').textContent = location.origin;
  }
  const inc = txns.filter(t => t.direction === 'income').reduce((s, t) => s + t.amount, 0);
  const exp = txns.filter(t => t.direction === 'expense').reduce((s, t) => s + t.amount, 0);
  const dates = txns.map(t => t.date).sort();
  $('#shareSummary').textContent = txns.length
    ? `${dates[0].slice(0, 10)} ~ ${dates[dates.length - 1].slice(0, 10)} · 共 ${txns.length} 笔 · 收入 ¥${fmt(inc)} · 支出 ¥${fmt(exp)} · 结余 ¥${fmt(inc - exp)}`
    : '暂无账本数据';
};
$('#btnCopyUrl').onclick = () => copyText($('#shareUrl').textContent);
$('#btnCopySummary').onclick = () => copyText($('#shareSummary').textContent);
$('#btnSnapshot').onclick = async () => {
  const btn = $('#btnSnapshot'),
    hint = $('#snapHint');
  btn.disabled = true;
  hint.textContent = '正在生成快照…';
  try {
    const kernel = await getKernel();
    const html = await kernel.snapshot({ layout, theme: document.body.dataset.theme || 'light', scale: scaleNow });
    const d = new Date(),
      p = n => String(n).padStart(2, '0');
    const name = `记账看板快照-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.html`;
    const where = await saveFile(name, html, 'text/html;charset=utf-8');
    const size = `${(new Blob([html]).size / 1048576).toFixed(1)} MB`;
    if (!where) {
      hint.textContent = `已取消保存 · ${size}`;
      return;
    }
    hint.textContent = `${where} · ${size}`;
    toast('快照已生成，发送该 .html 文件即可分享看板', 'success');
  } catch (e) {
    hint.textContent = '';
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
};
$('#btnShareClose').onclick = () => $('#shareModal').classList.add('hidden');
$('#shareModal').addEventListener('click', e => {
  if (e.target === e.currentTarget) $('#shareModal').classList.add('hidden');
});

export {};
