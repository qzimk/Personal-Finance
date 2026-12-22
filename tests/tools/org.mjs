// 整理卡片弹窗的目测脚本：列出每张卡片的块、宽度状态下拉与菜单，截图存 out/organize.png
import { launch } from './cdp.mjs';
import path from 'node:path';
const b = await launch('about:blank');
try {
  await b.goto('http://localhost:8321/');
  await b.waitFor('document.querySelectorAll(".panel").length > 0', 30000);
  await new Promise(r => setTimeout(r, 1200));
  const info = await b.eval(`function () {
    openOrganize();
    const items = [...document.querySelectorAll('#organizeList .organize-item')].map(li => {
      const head = li.querySelector('.organize-head');
      const sel = li.querySelector('.width-select');
      const t = li.querySelector('.organize-title');
      const r = sel ? sel.getBoundingClientRect() : null;
      const cs = sel ? getComputedStyle(sel) : null;
      return {
        title: t ? t.textContent.trim() : '',
        kind: (li.querySelector('.organize-kind') || {}).textContent.trim(),
        skeleton: !!li.querySelector('.organize-skeleton'),
        headW: head ? Math.round(head.getBoundingClientRect().width) : 0,
        titleClipped: t ? t.scrollWidth > t.clientWidth + 1 : false,
        mwval: (li.querySelector('.organize-mwval') || {}).textContent.trim(),
        mode: sel ? sel.value : null,
        modeLabel: sel ? sel.selectedOptions[0].textContent.trim() : null,
        opts: sel ? [...sel.options].map(o => o.textContent.trim()) : [],
        selW: r ? Math.round(r.width) : 0,
        selH: r ? Math.round(r.height) : 0,
        font: cs ? cs.fontFamily.split(',')[0] + ' ' + cs.fontSize : null,
        selClipped: sel ? sel.scrollWidth > sel.clientWidth + 1 : false,
        // 宽度控制只应该剩「一个三态下拉」，不该再有勾选框或循环按钮
        checkboxes: li.querySelectorAll('input[type=checkbox]').length,
        widthBtns: li.querySelectorAll('.width-btn').length,
      };
    });
    return { listW: document.getElementById('organizeList').clientWidth, items };
  }`);
  console.log(JSON.stringify(info, null, 2));

  // 逐张卡片打开「⋯」菜单，确认都有「编辑卡片」，只有非骨架的才有「删除卡片」
  const menus = await b.eval(`function () {
    const out = [];
    for (const li of [...document.querySelectorAll('#organizeList .organize-item')]) {
      li.querySelector('.organize-menu').click();
      const menu = document.querySelector('.row-menu');
      out.push({
        title: li.querySelector('.organize-title').textContent.trim(),
        labels: menu ? [...menu.querySelectorAll('button, .menu-item')].map(x => x.textContent.trim()) : [],
      });
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      document.body.click();
    }
    return out;
  }`);
  console.log(JSON.stringify(menus, null, 2));

  // 编辑器里也是同一个下拉，且不再有 pWide 勾选框
  const editor = await b.eval(`function () {
    const li = [...document.querySelectorAll('#organizeList .organize-item')].find(x => !x.querySelector('.organize-skeleton'));
    const title = li.querySelector('.organize-title').textContent.trim();
    openModal(layout.find(p => p.id === li.dataset.id));
    const html = document.querySelector('#modal .modal-box').innerHTML;
    const sel = document.getElementById('pWidth');
    const read = () => ({ tag: sel.tagName, mode: sel.value, opts: [...sel.options].map(o => o.textContent.trim()),
      desc: document.getElementById('pWidthDesc').textContent, checks: document.querySelectorAll('#modal input[type=checkbox]').length });
    const before = read();
    sel.value = 'compact';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const after = read();
    const row = document.querySelector('#modal .width-row');
    const rr = row.getBoundingClientRect();
    const sr = sel.getBoundingClientRect();
    closeEditor();
    openOrganize();
    const board = [...document.querySelectorAll('#grid .panel')].find(p => (p.querySelector('.panel-head h3') || {}).textContent.trim() === title);
    return { hasMwSelect: /pMw/.test(html), hasLevelWords: /紧凑|宽松/.test(html), hasWideCheckbox: /pWide/.test(html),
      hasWidthSelect: /id="pWidth"/.test(html), before, after, rowOverflow: sr.right > rr.right + 1,
      boardMode: board.querySelector('.width-select').value };
  }`);
  console.log('EDITOR', JSON.stringify(editor, null, 2));

  // 整理弹窗里换下拉选项，看板宽度要跟着变，实测最小宽度数字不变
  const picked = await b.eval(`function () {
    const li = [...document.querySelectorAll('#organizeList .organize-item')].find(x => !x.querySelector('.organize-skeleton'));
    const title = li.querySelector('.organize-title').textContent.trim();
    const findPanel = () => [...document.querySelectorAll('#grid .panel')].find(x => (x.querySelector('.panel-head h3') || {}).textContent.trim() === title);
    const widthOf = () => { const p = findPanel(); return p ? Math.round(p.getBoundingClientRect().width) : 0; };
    const row = () => [...document.querySelectorAll('#organizeList .organize-item')]
      .find(x => (x.querySelector('.organize-title') || {}).textContent.trim() === title);
    const valOf = () => row().querySelector('.organize-mwval').textContent.trim();
    const step = mode => {
      const sel = row().querySelector('.width-select');
      sel.value = mode;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      const sel2 = row().querySelector('.width-select');   // 选完列表会重刷，必须重新取
      return { mode, label: sel2.selectedOptions[0].textContent.trim(), title: sel2.title, w: widthOf(), val: valOf() };
    };
    const v0 = valOf(), w0 = widthOf();
    return { title, v0, w0, steps: [step('full'), step('compact'), step('wide')] };
  }`);
  console.log('PICKED', JSON.stringify(picked, null, 2));

  // 卡片头：下拉的占位宽、是否被标题挤出、按下它会不会启动拖拽
  const head = await b.eval(`function () {
    const p = [...document.querySelectorAll('#grid .panel')].find(x => (x.querySelector('.panel-head h3') || {}).textContent.trim() === '收支月度趋势');
    const sel = p.querySelector('.width-select');
    const r = sel.getBoundingClientRect();
    const h3 = p.querySelector('.panel-head h3');
    sel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const ds = new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
    p.dispatchEvent(ds);
    return { mode: sel.value, label: sel.selectedOptions[0].textContent.trim(),
      w: Math.round(r.width), h: Math.round(r.height), clipped: sel.scrollWidth > sel.clientWidth + 1,
      headClipped: h3.scrollWidth > h3.clientWidth + 1, dragPrevented: ds.defaultPrevented,
      draggable: sel.getAttribute('draggable'), title: sel.title };
  }`);
  console.log('HEAD', JSON.stringify(head, null, 2));

  await new Promise(r => setTimeout(r, 400));
  await b.screenshot(path.join(import.meta.dirname, 'out', 'organize.png'));
  console.log('ok');
} catch (e) { console.error('ERR', e.stack); } finally { b.close(); }
