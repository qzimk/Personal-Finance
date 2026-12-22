// 页面侧的几何读数只写一份（dev tool only）：
// 桌面套件用无头 Chrome、安卓套件用 adb 转发出来的 WebView，两边跑的是同一批探测器、同一套档位定义。
// 各写一份的话，移动端就成了摆设——桌面改了布局规则，移动端那份还在按老规矩判「通过」。
// 这些函数的取值全靠 app.js 的页面全局量（layout / tierProfile / chartBadness / panelWidth / mwCache…），
// 所以只能 b.eval 进页面里跑，不能在 node 侧调用。
// 取法有两条：dev 页面上 app.js 是 classic script，顶层常量天然就是全局；
// 发布物上整个 app.js 被打成 IIFE，什么都漏不出来，只能走 app.js 末尾那份 window.__pfProbe 测试桥。
// 每个探针开头那一行 `window.__pfProbe || { … }` 就是同时认这两种页面：
// 桥也没有、全局也没有（拿到的是没带桥的旧包）时直接 ReferenceError，不许静默少验几项。

// 五档梯度：视口尺寸 → 期望的档位、档位名、总览卡片的列数
export const TIERS = [
  { id: 'pc',       label: 'PC横',       w: 1600, h: 1000, cols: 4, narrow: false },
  { id: 'tablet-l', label: '平板横',     w: 1200, h: 900,  cols: 4, narrow: false },
  { id: 'square',   label: '近似正方形', w: 1000, h: 1000, cols: 2, narrow: false },
  { id: 'tablet-p', label: '平板竖',     w: 800,  h: 1100, cols: 2, narrow: true },
  { id: 'phone',    label: '手机竖',     w: 390,  h: 844,  cols: 1, narrow: true },
];

// 档位边界 × 真机：判据是视口宽高比（innerWidth / innerHeight），不是屏幕比例——
// iPad Safari 横屏时工具栏吃掉一百多 px 高度：iPad Pro 11 的屏幕是 1.43，视口只剩 1.56。
// 下表每一行都是一个真实机型的视口（拿得到的内核视口尺寸，浏览器工具条/地址栏已扣掉），
// 期望值写死在右侧，判据一改就必须回来对这张表——不然「哪一档装谁」全是猜的。
// ar = w / h；边界：1.5 以上 PC 横、1.5~1.25 平板横、1.25~0.83 正方形、0.83~0.667 平板竖、再窄手机竖；
// 另加两条护栏：短边 < 520 一律手机竖（横过来的手机比值 2.16），PC 横要求 w ≥ 1280（iPad Air 横屏 1.57）。
// 0.83 这条分界是为了 iPad 9.7 竖（0.81）与 iPad 10.2 竖（0.80）：按老的 0.8 判，这两台会落进正方形。
export const BOUNDARIES = [
  // ---- 横屏侧：谁才是 PC 横 ----
  { w: 1920, h: 955,  want: 'pc',       why: '16:9 笔电 1920×1080（ar 2.01）' },
  { w: 1366, h: 640,  want: 'pc',       why: '1366×768 笔电（ar 2.13）' },
  { w: 1440, h: 790,  want: 'pc',       why: 'MacBook Air 13 16:10（ar 1.82）' },
  { w: 1536, h: 860,  want: 'pc',       why: '3:2 笔电 Surface（ar 1.79）' },
  { w: 1500, h: 1000, want: 'pc',       why: '正好 3:2 且 w≥1280（ar 1.5，边界含在本档）' },
  { w: 1279, h: 853,  want: 'tablet-l', why: '正好 3:2 但 w<1280（宽度护栏）' },
  { w: 1180, h: 750,  want: 'tablet-l', why: 'iPad Air 10.9 横（ar 1.57，屏 1.44）' },
  { w: 1194, h: 764,  want: 'tablet-l', why: 'iPad Pro 11 横（ar 1.56）' },
  { w: 1133, h: 674,  want: 'tablet-l', why: 'iPad mini 6 横（ar 1.68）' },
  { w: 1366, h: 954,  want: 'tablet-l', why: 'iPad Pro 12.9 横（ar 1.43）' },
  { w: 1024, h: 698,  want: 'tablet-l', why: 'iPad 9.7 横（ar 1.47）' },
  { w: 1260, h: 1000, want: 'tablet-l', why: '5:4 再宽一点（ar 1.26，刚过正方形上界）' },
  { w: 1250, h: 1000, want: 'square',   why: '正好 5:4（ar 1.25，边界含在正方形）' },
  // ---- 正方形一带 ----
  { w: 1000, h: 1000, want: 'square',   why: '1:1 窗口' },
  { w: 900,  h: 1000, want: 'square',   why: 'ar 0.90（正方形一侧）' },
  { w: 830,  h: 1000, want: 'square',   why: '正好 0.83（边界含在正方形）' },
  // ---- 平板竖 → 手机竖 ----
  { w: 829,  h: 1000, want: 'tablet-p', why: 'ar 0.829（刚过 0.83 之下，进平板竖）' },
  { w: 884,  h: 1104, want: 'tablet-p', why: 'Pixel Fold 内屏（ar 0.80）' },
  { w: 810,  h: 1080, want: 'tablet-p', why: 'iPad 10.2 竖（ar 0.80，原落正方形）' },
  { w: 768,  h: 946,  want: 'tablet-p', why: 'iPad 9.7 竖（ar 0.81，原落正方形）' },
  { w: 1000, h: 1250, want: 'tablet-p', why: '5:4 竖过来的窗口（ar 0.80）' },
  { w: 1024, h: 1296, want: 'tablet-p', why: 'iPad Pro 12.9 竖（ar 0.79）' },
  { w: 820,  h: 1110, want: 'tablet-p', why: 'iPad Air 10.9 竖（ar 0.74）' },
  { w: 834,  h: 1124, want: 'tablet-p', why: 'iPad Pro 11 竖（ar 0.74）' },
  { w: 744,  h: 1063, want: 'tablet-p', why: 'iPad mini 6 竖（ar 0.70）' },
  { w: 800,  h: 1200, want: 'tablet-p', why: '正好 2:3（ar 0.667，边界含在平板竖）' },
  { w: 780,  h: 1180, want: 'phone',    why: '比 2:3 更窄（ar 0.66）' },
  { w: 430,  h: 932,  want: 'phone',    why: 'iPhone 15 Pro Max 竖（ar 0.46，短边护栏）' },
  { w: 390,  h: 844,  want: 'phone',    why: 'iPhone 15 竖（ar 0.46）' },
  { w: 412,  h: 915,  want: 'phone',    why: '安卓 Pixel 竖（ar 0.45）' },
  { w: 844,  h: 390,  want: 'phone',    why: 'iPhone 15 横（ar 2.16，短边 390 判手机，不是平板横）' },
  { w: 932,  h: 430,  want: 'phone',    why: 'iPhone 15 Pro Max 横（ar 2.17，同上）' },
  { w: 915,  h: 412,  want: 'phone',    why: '安卓 Pixel 横（ar 2.22，同上）' },
];

// 显示大小三档：这里只写顺序，不写乘数。
// 1.14 / 1.3 只该存在 CSS 里一份——测试里再抄一遍，改一处忘一处就验不出「档位没生效」，
// 所以断言只要求「量出来的乘数严格递增、最小档就是 1」。
export const SCALES = [
  { id: 'sm', label: '小', rank: 1 },
  { id: 'md', label: '中', rank: 2 },
  { id: 'lg', label: '大', rank: 3 },
];

// 页面侧只负责读数，断言留在 node 端
export const probe = () => {
  const g = window.__pfProbe || { layout, tierProfile, chartBadness, uiScale, panelMh };
  const grid = document.querySelector('#grid');
  const readSel = sel => sel && {
    value: sel.value,
    // 选项串成 v / v(灰) —— 变灰是给用户看的，必须能被断言抓到
    opts: [...sel.options].map(o => `${o.value}${o.disabled ? '(灰)' : ''}`).join(','),
    title: sel.title,
  };
  const statCards = document.querySelector('.stats-panel .stat-cards');
  return {
    iw: innerWidth, ih: innerHeight,
    tier: document.documentElement.dataset.tier,
    tierLabel: typeof g.tierProfile === 'function' ? g.tierProfile().label : '',
    // 显示大小那一轴：档位标记 + CSS 里真正生效的乘数（量出来的，不是测试自己拼出来的）
    scale: document.documentElement.dataset.scale,
    uiScale: Math.round(g.uiScale() * 100) / 100,
    dpr: window.devicePixelRatio,
    scaleSel: readSel(document.querySelector('#scaleSelect')),
    // 卡片内容区高度是 JS 乘出来的（--mh 由 panelMh 给，探针读的是声明值，读不出 calc）：
    // 直接把函数在页面上跑一遍，量的就是渲染真正用到的那个数
    mhStats: g.panelMh({ type: 'stats' }),
    mhTable: g.panelMh({ type: 'table' }),
    docOverflowX: document.documentElement.scrollWidth - innerWidth,
    gridW: grid.clientWidth,
    gridL: Math.round(grid.getBoundingClientRect().left),
    gridR: Math.round(grid.getBoundingClientRect().right),
    // 总览卡片内部的列数：只该由梯度决定，卡片多宽都不该改它
    statCols: statCards ? getComputedStyle(statCards).gridTemplateColumns.split(' ').length : 0,
    statOverflow: statCards ? statCards.scrollWidth > statCards.clientWidth + 1 : false,
    stats: [...document.querySelectorAll('.stat-card .value')].map(v => ({
      text: v.textContent.trim(),
      lines: v.getClientRects().length,
      overflow: v.scrollWidth > v.clientWidth + 1,
      font: getComputedStyle(v).fontSize,
    })),
    cards: [...grid.children].map(d => {
      const body = d.querySelector('.panel-body');
      const host = body && body.querySelector('.chart-host');
      const ec = host && echarts.getInstanceByDom(host);
      const cs = getComputedStyle(d);
      const rect = d.getBoundingClientRect();
      // 卡片外框的算式：内容区（mh 减卡片头）+ 上下内边距 + 边框。行高就按这个算
      const padV = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
        + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      return {
        id: d.dataset.id,
        title: (d.querySelector('.panel-head h3') || {}).textContent.trim(),
        skel: !!(g.layout.find(x => x.id === d.dataset.id) || {}).skeleton,
        full: d.classList.contains('full'),
        top: Math.round(rect.top), left: Math.round(rect.left), right: Math.round(rect.right),
        mw: parseFloat(cs.getPropertyValue('--mw')) || 0,
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        mh: parseFloat(cs.getPropertyValue('--mh')) || 0,
        padV: Math.round(padV),
        // 内容有没有顶出卡片（明细表的分页条掉到卡片外，就是这里报正数）
        bodyOver: body
          ? Math.round(body.getBoundingClientRect().bottom - (rect.bottom - parseFloat(cs.paddingBottom) - (parseFloat(cs.borderBottomWidth) || 0)))
          : 0,
        sel: readSel(d.querySelector('.width-select')),
        // 画布高度只由「视图类型 + 卡片高度」决定，不该被同行的其它卡片撑高
        canvasH: ec ? ec.getZr().getHeight() : 0,
        bodyH: body ? Math.round(body.getBoundingClientRect().height) : 0,
        bad: ec ? g.chartBadness(ec) : null,
        domOver: body ? body.scrollWidth > body.clientWidth + 1 : false,
      };
    }),
    // 同一行的卡片按行规则等高：行高 = 本行最高那张卡的高度
    rows: (() => {
      const map = {};
      [...grid.children].forEach(d => {
        const key = Math.round(d.getBoundingClientRect().top + scrollY);
        (map[key] = map[key] || []).push(d);
      });
      return Object.entries(map).map(([top, ds]) => {
        const hs = ds.map(d => Math.round(d.getBoundingClientRect().height));
        const titles = ds.map(d => (d.querySelector('.panel-head h3') || {}).textContent.trim());
        return { top: Number(top), h: hs[0], hs, titles, same: hs.every(h => h === hs[0]) };
      });
    })(),
  };
};

// 明细表在「收缩」这一档该有多宽：实测不能顶到探测上限，且主列（到金额为止）不滚就看得见
export const tableProbe = () => {
  const g = window.__pfProbe || { applyFilters, panelWidth, panelClass, panelMh, widthModeHtml, getProbeHost, renderers, MW_PROBE };
  const panel = { id: 'tblprobe', type: 'table', title: '交易明细' };
  const data = g.applyFilters({});
  const w = g.panelWidth(panel, data);
  const probe = document.createElement('div');
  probe.className = 'panel ' + g.panelClass(panel);
  probe.style.setProperty('--mh', g.panelMh(panel) + 'px');
  probe.style.height = g.panelMh(panel) + 'px';
  probe.style.width = w + 'px';
  probe.style.setProperty('--mw', w + 'px');
  probe.innerHTML = '<div class="panel-head"><h3>t</h3><div class="panel-ops">' + g.widthModeHtml(panel)
    + '<button class="btn panel-menu-btn">⋯</button></div></div><div class="panel-body"></div>';
  g.getProbeHost().appendChild(probe);
  g.renderers.table(probe.querySelector('.panel-body'), data, Object.assign({}, panel, { id: '__tblprobe__' }));
  const wrap = probe.querySelector('.table-wrap');
  const ths = [...wrap.querySelectorAll('thead th')];
  const amount = ths.find(th => th.dataset.k === 'amount');
  const out = {
    w, max: g.MW_PROBE.max,
    amountVisible: !!amount && amount.getBoundingClientRect().right <= wrap.getBoundingClientRect().right + 1,
    clippedCells: [...wrap.querySelectorAll('tbody td')].filter(td => td.scrollWidth > td.clientWidth + 1).length,
    wrapScroll: wrap.scrollWidth > wrap.clientWidth + 1,
  };
  probe.remove();
  return out;
};

// 实测最小宽度在探针里量出来的布局，必须与实卡片真实渲染出来的布局一致：
// 量的时候按竖排算、画的时候按横排画，就是「视图超出卡片」的根源
export const probeLayout = () => {
  const g = window.__pfProbe || { applyFilters, panelWidth, panelClass, panelMh, widthModeHtml, getProbeHost, renderers };
  const panel = { id: 'tierprobe', type: 'stats', metric: 'expense', topN: 10 };
  const data = g.applyFilters({});
  const w = g.panelWidth(panel, data);
  const probe = document.createElement('div');
  probe.className = 'panel ' + g.panelClass(panel);
  probe.style.setProperty('--mh', g.panelMh(panel) + 'px');
  probe.style.height = g.panelMh(panel) + 'px';
  probe.style.width = w + 'px';
  probe.style.setProperty('--mw', w + 'px');
  probe.innerHTML = '<div class="panel-head"><h3>t</h3><div class="panel-ops">' + g.widthModeHtml(panel)
    + '<button class="btn panel-menu-btn">⋯</button></div></div><div class="panel-body"></div>';
  g.getProbeHost().appendChild(probe);
  g.renderers.stats(probe.querySelector('.panel-body'), data, Object.assign({}, panel, { id: '__tierprobe__' }));
  const sc = probe.querySelector('.stat-cards');
  const cols = sc ? getComputedStyle(sc).gridTemplateColumns.split(' ').length : 0;
  const over = sc ? sc.scrollWidth > sc.clientWidth + 1 : false;
  probe.remove();
  return { w, cols, over };
};

// 缓存键必须带梯度与显示大小两档：换任一档都等于换一套卡片内部布局，实测宽度要重算，
// 不能拿旧档的值接着用；只比第一段的话，显示大小漏进键里也照样判「通过」
export const cacheKeys = () => {
  const g = window.__pfProbe || { mwCache };
  return [...g.mwCache.keys()].map(k => String(k).split('|').slice(0, 2).join('|'));
};

// 换档用 CDP 的视口覆盖，而不是改设备屏幕尺寸：档位判的是 WebView 的 CSS 视口，
// 覆盖之后模拟器（412×915）也能被压到手机竖/平板竖/近似正方各档，一台设备跑完整梯度。
// dpr 一起给：默认档的判据读的就是 devicePixelRatio，不覆盖它就没法验「高分小屏」那一支
export const setViewport = async (b, w, h, dpr = 1) => {
  await b.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile: w < 700 });
  await new Promise(r => setTimeout(r, 900));
};

// 换显示大小走真实路径：给下拉赋值再派 change，与用户手选同一条码路（落盘 + 重画都在里面）。
// 直接调 app.js 里的 setScale 只改 dataset，图表里那些 uiPx 的数不会重算，验不到东西
export const setScale = async (b, id) => {
  await b.eval(`() => {
    const sel = document.querySelector('#scaleSelect');
    if (!sel) throw new Error('页面上没有 #scaleSelect（显示大小三档还没落地）');
    sel.value = ${JSON.stringify(id)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }`);
  // 等到「当前 梯度|档位 的实测宽度真的重量过了」再读几何：换档要把每张卡片重画一遍，
  // 而且落盘是异步的（change 里先 await 写盘才 renderAll），干等固定毫秒在慢机器上读到的是上一档的尺寸
  await b.waitFor(`() => {
    const k = document.documentElement.dataset.tier + '|' + ${JSON.stringify(id)};
    return [...window.__pfProbe.mwCache.keys()].map(x => String(x).split('|').slice(0, 2).join('|')).includes(k);
  }`, 30000);
  await new Promise(r => setTimeout(r, 600));   // 布局稳定后的那一次 resize
};
