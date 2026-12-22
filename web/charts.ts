// 图表层：主题取色、ECharts / Chart.js / D3 三种画法的视图实现与元素级下钻。
import { filters, panelCtx, charts, METRIC_LABELS } from './state.js';
import { esc, fmt } from './dom.js';
import { uiPx } from './layout.js';
import { probeMode, headHeight } from './measure.js';
import { aggregate, metricValue, bucketScope, metricDir, makeScope, drillItem } from './filters.js';
import { themeOf } from '../core/themes.js';
import { openElementMenu, rowMenuItems } from './menus.js';
import { panelOpsItems, autoTitle } from './panels.js';
import { openDrill } from './modals.js';
function cssVar(n) {
  return getComputedStyle(document.body).getPropertyValue(n).trim();
}
let CT = null,
  CHART_COLORS = null,
  TIP = null;
function applyChartTheme() {
  const t = document.body.dataset.theme || 'light';
  CT = {
    series: themeOf(t).series,
    text: cssVar('--text'),
    dim: cssVar('--text-dim'),
    axis: cssVar('--border-strong'),
    grid: cssVar('--border'),
    surface: cssVar('--surface'),
    expense: cssVar('--expense'),
    income: cssVar('--income'),
    heat: themeOf(t).heat,
    empty: cssVar('--neutral-soft'),
    other: cssVar('--border-strong'),
  };
  CHART_COLORS = CT.series;
  TIP = { backgroundColor: CT.surface, borderColor: CT.axis, textStyle: { color: CT.text, fontSize: uiPx(13) } };
}

function makeChart(el, option) {
  const host = document.createElement('div');
  host.className = 'chart-host';
  // 屏蔽浏览器菜单，但让事件继续冒泡到卡片（空白处右键 = 卡片菜单，元素右键 = 下钻菜单）
  host.addEventListener('contextmenu', e => e.preventDefault());
  el.innerHTML = '';
  el.appendChild(host);
  const chart = echarts.init(host, null, { renderer: 'canvas' });
  chart.setOption({
    color: CHART_COLORS,
    backgroundColor: 'transparent',
    textStyle: { color: CT.dim, fontSize: uiPx(12) },
    tooltip: { trigger: 'item', ...TIP },
    animationDuration: probeMode ? 0 : 400,
    animation: probeMode ? false : undefined,
    ...option,
  });
  charts.push(chart);
  return chart;
}

// ECharts 元素级右键：命中的数据项映射回桶键，下钻窗口只选中标柱对应的那批记录
// axis：类目轴图表补一套按坐标反查（折线整条 path 不算数据项、柱间空隙也要能落到那一格）
function bindAggDrill(chart, panel, data, dimension, axis: any = null) {
  chart.on('contextmenu', params => {
    if (!params || (params.dataIndex == null && !params.name)) return;
    const keys = (params.data && params.data.keys) || [params.name];
    const scope = bucketScope(panel, dimension, keys, metricDir(panel.metric, params.seriesName), data);
    // 图例、轴标签这类元素命中的名字并不对应任何桶，交回卡片级菜单，避免弹出 0 笔的空选项
    if (!scope.rows.length) return;
    openElementMenu(null, [drillItem(scope), ...panelOpsItems(panel)]);
  });
  if (!axis) return;
  const host = chart.getDom().firstElementChild;
  const ctx = panelCtx.get(panel.id);
  if (!ctx) return;
  ctx.axisDrill = pt => {
    if (!host || typeof pt.clientX !== 'number') return null;
    const rect = host.getBoundingClientRect();
    const zx = pt.clientX - rect.left,
      zy = pt.clientY - rect.top;
    if (!chart.containPixel('grid', [zx, zy])) return null;
    const idx = Math.round(
      axis.orient === 'y'
        ? chart.convertFromPixel({ yAxisIndex: 0 }, zy)
        : chart.convertFromPixel({ xAxisIndex: 0 }, zx),
    );
    if (!(idx >= 0) || idx >= axis.keys.length) return null;
    const scope = bucketScope(panel, dimension, axis.keys[idx], metricDir(panel.metric), data);
    if (!scope.rows.length) return null;
    return [drillItem(scope), ...panelOpsItems(panel)];
  };
}

function axisStyle() {
  return {
    axisLine: { lineStyle: { color: CT.axis } },
    axisLabel: { color: CT.dim },
    splitLine: { lineStyle: { color: CT.grid } },
  };
}

export function animateValue(el, target, prefix = '¥ ', integer = false) {
  const fmtV = v => (integer ? String(Math.round(v)) : fmt(v));
  // 探针里必须一次到位：数字还在从小到大动，量出来的宽度就不是真实内容的宽度
  if (probeMode) {
    el.textContent = prefix + fmtV(target);
    return;
  }
  const dur = 650,
    start = performance.now();
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      el.textContent = prefix + fmtV(target);
    }
  };
  const step = now => {
    if (done) return;
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = prefix + fmtV(target * eased);
    if (p < 1) requestAnimationFrame(step);
    else finish();
  };
  requestAnimationFrame(step);
  setTimeout(finish, dur + 120); // 页面不可见时 rAF 不触发，兜底渲染最终值
}

// 日历热力图自己排版，需要跟着容器宽度重画；同一时刻只留一个观察器
let calRO: any = null;

const chartRenderers = {
  line(el, data, panel) {
    const dim = panel.dimension || 'month';
    const agg = aggregate(data, dim);
    const opt: any = {
      tooltip: { trigger: 'axis', ...TIP },
      grid: { left: uiPx(8), right: uiPx(16), top: uiPx(32), bottom: uiPx(8), containLabel: true },
      xAxis: { type: 'category', data: agg.map(e => e.key), ...axisStyle() },
      yAxis: { type: 'value', ...axisStyle() },
    };
    if (panel.metric === 'all') {
      opt.legend = { textStyle: { color: CT.dim }, top: 0 };
      opt.series = [
        {
          name: '支出',
          type: 'line',
          smooth: true,
          data: agg.map(e => e.expense),
          itemStyle: { color: CT.expense },
          areaStyle: { opacity: 0.06 },
        },
        {
          name: '收入',
          type: 'line',
          smooth: true,
          data: agg.map(e => e.income),
          itemStyle: { color: CT.income },
          areaStyle: { opacity: 0.06 },
        },
      ];
    } else {
      opt.series = [
        {
          name: METRIC_LABELS[panel.metric],
          type: 'line',
          smooth: true,
          areaStyle: { opacity: 0.12 },
          data: agg.map(e => metricValue(e, panel.metric)),
        },
      ];
    }
    bindAggDrill(makeChart(el, opt), panel, data, dim, { keys: agg.map(e => e.key) });
  },

  bar(el, data, panel) {
    const dim = panel.dimension || 'month';
    const agg = aggregate(data, dim);
    const opt: any = {
      tooltip: { trigger: 'axis', ...TIP },
      // containLabel：轴标签要多高多宽由内容定，写死 bottom 会把转 30° 的长标签切在画布外
      grid: { left: uiPx(8), right: uiPx(16), top: uiPx(32), bottom: uiPx(8), containLabel: true },
      xAxis: {
        type: 'category',
        data: agg.map(e => e.key),
        axisLabel: { color: CT.dim, rotate: 30 },
        axisLine: { lineStyle: { color: CT.axis } },
      },
      yAxis: { type: 'value', ...axisStyle() },
    };
    if (panel.metric === 'all') {
      opt.legend = { textStyle: { color: CT.dim }, top: 0 };
      opt.series = [
        {
          name: '支出',
          type: 'bar',
          data: agg.map(e => e.expense),
          itemStyle: { color: CT.expense, borderRadius: [3, 3, 0, 0] },
        },
        {
          name: '收入',
          type: 'bar',
          data: agg.map(e => e.income),
          itemStyle: { color: CT.income, borderRadius: [3, 3, 0, 0] },
        },
      ];
    } else {
      opt.series = [
        { type: 'bar', data: agg.map(e => metricValue(e, panel.metric)), itemStyle: { borderRadius: [3, 3, 0, 0] } },
      ];
    }
    bindAggDrill(makeChart(el, opt), panel, data, dim, { keys: agg.map(e => e.key) });
  },

  pie(el, data, panel, ctx) {
    const dim = panel.dimension || 'category';
    const agg = aggregate(data, dim);
    const sorted = agg.sort((a, b) => metricValue(b, panel.metric) - metricValue(a, panel.metric));
    const topN = panel.topN || 10;
    const top = sorted.slice(0, topN);
    const rest = sorted.slice(topN);
    const restSum = rest.reduce((s, e) => s + metricValue(e, panel.metric), 0);
    const pieData = top
      .map(e => ({ name: e.key, value: Math.round(metricValue(e, panel.metric) * 100) / 100, keys: [e.key] }))
      .filter(e => e.value > 0);
    if (rest.length && restSum > 0)
      pieData.push({
        name: `其他(${rest.length}项)`,
        value: Math.round(restSum * 100) / 100,
        keys: rest.map(e => e.key),
      });
    // 两种画法：宽档用外置注解 + 右侧图例；卡片实际宽度不足实测宽度时改用紧凑画法——
    // 外置注解在窄处必然被裁，注解改成图例里的名字（过长就截断，完整名字在提示里），
    // 宁可少几个字也不压字不裁字。实测量的始终是宽档，所以实测宽度仍是「画全」的门槛。
    const compact = !!(ctx && ctx.degrade);
    const shortName = name => (name.length > 7 ? name.slice(0, 7) + '…' : name);
    const opt = compact
      ? {
          tooltip: { trigger: 'item', formatter: '{b}: ¥{c} ({d}%)', ...TIP },
          legend: {
            type: 'plain',
            orient: 'vertical',
            right: 2,
            top: 'middle',
            itemGap: uiPx(4),
            textStyle: { color: CT.dim, fontSize: uiPx(11) },
            formatter: shortName,
          },
          series: [
            {
              type: 'pie',
              radius: ['34%', '52%'],
              center: ['30%', '50%'],
              itemStyle: { borderColor: CT.surface, borderWidth: 2 },
              label: { show: false },
              data: pieData,
            },
          ],
        }
      : {
          tooltip: { trigger: 'item', formatter: '{b}: ¥{c} ({d}%)', ...TIP },
          // 图例用 plain：scroll 会画一个页码指示器，它压在第一个图例项上
          legend: {
            type: 'plain',
            orient: 'vertical',
            right: 0,
            top: 'middle',
            itemGap: uiPx(6),
            textStyle: { color: CT.dim, fontSize: uiPx(11) },
          },
          series: [
            {
              type: 'pie',
              radius: ['38%', '68%'],
              center: ['38%', '50%'],
              itemStyle: { borderColor: CT.surface, borderWidth: 2 },
              // 不截断标签：截断后看不出内容到底有多长，最小宽度也就测不准
              label: { color: CT.text, fontSize: uiPx(11), overflow: 'none' },
              data: pieData,
            },
          ],
        };
    bindAggDrill(makeChart(el, opt), panel, data, dim);
  },

  rank(el, data, panel, ctx) {
    const dim = panel.dimension || 'counterparty';
    const agg = aggregate(data, dim);
    const sorted = agg
      .sort((a, b) => metricValue(b, panel.metric) - metricValue(a, panel.metric))
      .slice(0, panel.topN || 10);
    // 窗口给不出实测宽度时改用紧凑画法：名字截断（完整名字在提示里），把条与数值的位置让出来。
    // 不截断的话一条 40 字的对手方名就能把整张卡的实测宽度顶爆——宁可少几个字，也不压字不裁字
    const compact = !!(ctx && ctx.degrade);
    const shortName = name => (name.length > 7 ? name.slice(0, 7) + '…' : name);
    bindAggDrill(
      makeChart(el, {
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' }, ...TIP },
        grid: { left: uiPx(8), right: uiPx(46), top: uiPx(10), bottom: uiPx(10), containLabel: true },
        // 窄处刻度会多到互相压字：少给几个分段并允许重叠的刻度自己消失（hideOverlap）
        xAxis: {
          type: 'value',
          ...(compact ? { splitNumber: 3, axisLabel: { hideOverlap: true } } : {}),
          ...axisStyle(),
        },
        yAxis: {
          type: 'category',
          inverse: true,
          data: sorted.map(e => e.key),
          axisLabel: { color: CT.dim, overflow: 'none', ...(compact ? { formatter: shortName } : {}) },
          axisLine: { lineStyle: { color: CT.axis } },
        },
        series: [
          {
            type: 'bar',
            barMaxWidth: uiPx(18),
            data: sorted.map(e => metricValue(e, panel.metric)),
            label: {
              show: true,
              position: 'right',
              color: CT.dim,
              fontSize: uiPx(11),
              formatter: v => (panel.metric === 'count' ? v.value : fmt(v.value)),
            },
            itemStyle: { borderRadius: [0, 4, 4, 0] },
          },
        ],
      }),
      panel,
      data,
      dim,
      { keys: sorted.map(e => e.key), orient: 'y' },
    );
  },

  treemap(el, data, panel) {
    const metric = panel.metric === 'all' ? 'expense' : panel.metric;
    const dim = panel.dimension || 'category';
    const agg = aggregate(data, dim);
    const items = agg
      .map(e => ({ name: e.key, value: Math.max(0, metricValue(e, metric)), keys: [e.key] }))
      .filter(e => e.value > 0);
    bindAggDrill(
      makeChart(el, {
        tooltip: { ...TIP, formatter: p => `${esc(p.name)}: ${metric === 'count' ? p.value : '¥' + fmt(p.value)}` },
        series: [
          {
            type: 'treemap',
            roam: false,
            nodeClick: false,
            breadcrumb: { show: false },
            label: { show: true, color: '#fff', fontSize: uiPx(11), formatter: '{b}' },
            itemStyle: { borderColor: CT.surface, borderWidth: 2, gapWidth: 2 },
            data: items,
          },
        ],
      }),
      panel,
      data,
      dim,
    );
  },

  scatter(el, data, panel) {
    const pts = dir =>
      data
        .filter(t => t.direction === dir)
        .map(t => ({
          value: [new Date(t.date).getTime(), t.amount],
          name: t.counterparty || t.description || '',
          txnId: t.id,
        }));
    const chart = makeChart(el, {
      tooltip: {
        trigger: 'item',
        ...TIP,
        formatter: p =>
          `${new Date(p.value[0]).toLocaleDateString('zh-CN')}<br>${esc(p.name || '')} ¥${fmt(p.value[1])}`,
      },
      legend: { textStyle: { color: CT.dim }, top: 0 },
      grid: { left: uiPx(8), right: uiPx(16), top: uiPx(32), bottom: uiPx(8), containLabel: true },
      xAxis: { type: 'time', ...axisStyle() },
      yAxis: { type: 'value', ...axisStyle() },
      series: [
        {
          name: '支出',
          type: 'scatter',
          symbolSize: uiPx(8),
          itemStyle: { color: CT.expense, opacity: 0.65 },
          data: pts('expense'),
        },
        {
          name: '收入',
          type: 'scatter',
          symbolSize: uiPx(8),
          itemStyle: { color: CT.income, opacity: 0.65 },
          data: pts('income'),
        },
      ],
    });
    chart.on('contextmenu', params => {
      const id = params && params.data && params.data.txnId;
      if (!id) return;
      const t = data.find(x => x.id === id);
      if (!t) return;
      const items = [
        {
          label: '打开明细（这一笔）',
          icon: 'i-list',
          act: () =>
            openDrill(
              makeScope(panel.title || autoTitle(panel), `${t.day} · ${t.counterparty || t.description || ''}`, [t]),
            ),
        },
      ];
      items.push(...rowMenuItems(t));
      openElementMenu(null, items);
    });
  },

  stacked(el, data, panel) {
    // Chart.js 实现：按 月/日 × 分类 的堆叠柱
    const dim = panel.dimension === 'day' ? 'day' : 'month';
    const metric = panel.metric === 'all' || panel.metric === 'expense' ? 'expense' : panel.metric;
    const valOf = t =>
      metric === 'income'
        ? t.direction === 'income'
          ? t.amount
          : 0
        : metric === 'count'
          ? 1
          : metric === 'net'
            ? t.direction === 'income'
              ? t.amount
              : -t.amount
            : t.direction === 'expense'
              ? t.amount
              : 0;
    const m = new Map();
    const periodSet = new Set();
    for (const t of data) {
      const p = dim === 'day' ? t.day : t.day.slice(0, 7);
      periodSet.add(p);
      const c = t.category || '未分类';
      m.set(`${p}|${c}`, (m.get(`${p}|${c}`) || 0) + valOf(t));
    }
    const periods = [...periodSet].sort();
    const catTotals = new Map();
    for (const [k, v] of m) {
      const c = k.split('|')[1];
      catTotals.set(c, (catTotals.get(c) || 0) + Math.abs(v));
    }
    const topN = panel.topN || 6;
    const topCats = [...catTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, topN)
      .map(e => e[0]);
    const topSet = new Set(topCats);
    const r2 = x => Math.round(x * 100) / 100;
    const datasets = topCats.map((c, i) => ({
      label: c,
      data: periods.map(p => r2(m.get(`${p}|${c}`) || 0)),
      backgroundColor: CHART_COLORS[i % CHART_COLORS.length],
      stack: 's',
      borderWidth: 0,
    }));
    const other = periods.map(p => {
      let s = 0;
      for (const [k, v] of m) {
        const [pp, cc] = k.split('|');
        if (pp === p && !topSet.has(cc)) s += v;
      }
      return r2(s);
    });
    if (other.some(v => Math.abs(v) > 0.005))
      datasets.push({ label: '其他', data: other, backgroundColor: CT.other, stack: 's', borderWidth: 0 });
    el.innerHTML = '<div class="chart-host"><canvas></canvas></div>';
    const chart = new Chart(el.querySelector('canvas'), {
      type: 'bar',
      data: { labels: periods, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: probeMode ? 0 : 400 },
        plugins: {
          legend: { labels: { color: CT.dim, boxWidth: uiPx(12), font: { size: uiPx(11) } } },
          tooltip: {
            backgroundColor: CT.surface,
            titleColor: CT.text,
            bodyColor: CT.text,
            borderColor: CT.axis,
            borderWidth: 1,
          },
        },
        scales: {
          x: {
            stacked: true,
            ticks: { color: CT.dim, maxRotation: 40, font: { size: uiPx(12) } },
            grid: { display: false },
          },
          y: { stacked: true, ticks: { color: CT.dim, font: { size: uiPx(12) } }, grid: { color: CT.grid } },
        },
      },
    });
    charts.push({ dispose: () => chart.destroy(), resize: () => chart.resize() });
    // Chart.js 需按坐标反查命中的（周期 × 分类）方块
    const dir = metric === 'expense' || metric === 'income' ? metric : null;
    const canvas = el.querySelector('canvas');
    canvas.addEventListener('contextmenu', e => {
      e.preventDefault();
      const hit = chart.getElementsAtEventForMode(e, 'nearest', { intersect: true }, true);
      if (!hit.length) return;
      const label = chart.data.datasets[hit[0].datasetIndex].label;
      const period = String(chart.data.labels[hit[0].index]);
      const rows = data.filter(
        t =>
          (dim === 'day' ? t.day : t.day.slice(0, 7)) === period &&
          (label === '其他' ? !topSet.has(t.category || '未分类') : (t.category || '未分类') === label) &&
          (!dir || t.direction === dir),
      );
      openElementMenu(e, [
        drillItem(makeScope(panel.title || autoTitle(panel), `${period} · ${label} · ${rows.length} 笔`, rows)),
        ...panelOpsItems(panel),
      ]);
    });
  },

  calendar(el, data, panel) {
    // D3 实现：按日的日历热力图
    const metric = panel.metric === 'all' ? 'expense' : panel.metric;
    const agg = aggregate(data, 'day');
    const byDay = new Map(agg.map(e => [e.key, metricValue(e, metric)]));
    const days = [...byDay.keys()].filter(k => byDay.get(k) > 0).sort();
    if (!days.length) {
      el.innerHTML = '<div class="muted empty-pad">暂无数据</div>';
      return;
    }
    const year =
      filters.from && days.some(d => d.startsWith(filters.from.slice(0, 4)))
        ? filters.from.slice(0, 4)
        : days[days.length - 1].slice(0, 4);
    const host = document.createElement('div');
    host.className = 'chart-host cal-host';
    host.style.overflow = 'auto';
    el.innerHTML = '';
    el.appendChild(host);
    // 轴标签字、格子都要跟着显示大小长：这几个数是 SVG 里的，CSS 令牌管不到，只能从乘数走
    const gap = uiPx(3),
      left = uiPx(30),
      top = uiPx(44);
    const draw = () => {
      // 格子按容器宽度反推，保证 53 周铺满也不横向溢出
      const width = Math.max(el.clientWidth || 0, 480);
      const cell = Math.max(uiPx(10), Math.min(uiPx(16), Math.floor((width - left) / 53) - gap));
      // 日历的高度由内容决定（格子随卡片变宽而变大），最小高就跟着实际高度走：
      // 写死一个数，卡片里就会空出一大片白。行里别的卡片更高时，内容居中，不挤在顶上。
      if (!probeMode) {
        const p = el.closest('.panel');
        if (p) p.style.setProperty('--mh', headHeight() + top + 7 * (cell + gap) + 6 + 'px');
      }
      const start = new Date(+year, 0, 1);
      const end = new Date(+year, 11, 31);
      const all = d3.timeDay.range(start, d3.timeDay.offset(end, 1));
      const fmtD = d =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const maxV = d3.max(all, d => byDay.get(fmtD(d)) || 0) || 1;
      const color = d3.scaleSequential(d3.interpolateRgb(CT.heat[0], CT.heat[1])).domain([0, maxV]);
      const startDow = start.getDay();
      d3.select(host).selectAll('svg').remove();
      const svg = d3
        .select(host)
        .append('svg')
        .attr('class', 'cal-svg')
        .attr('width', left + 53 * (cell + gap))
        .attr('height', top + 7 * (cell + gap) + 6);
      const g = svg.append('g').attr('transform', `translate(${left},${top})`);
      const rects = g
        .selectAll('rect')
        .data(all)
        .join('rect')
        .attr('x', (d, i) => Math.floor((i + startDow) / 7) * (cell + gap))
        .attr('y', (d, i) => ((i + startDow) % 7) * (cell + gap))
        .attr('width', cell)
        .attr('height', cell)
        .attr('rx', 2)
        .attr('fill', d => {
          const v = byDay.get(fmtD(d)) || 0;
          return v > 0 ? color(v) : CT.empty;
        });
      rects.on('contextmenu', (event, d) => {
        event.preventDefault();
        const key = fmtD(d);
        const rows = data.filter(t => t.day === key);
        openElementMenu(event, [
          drillItem(makeScope(panel.title || autoTitle(panel), `${key} · ${rows.length} 笔`, rows)),
          ...panelOpsItems(panel),
        ]);
      });
      rects.append('title').text(d => {
        const v = byDay.get(fmtD(d)) || 0;
        return `${fmtD(d)}  ${metric === 'count' ? v + ' 笔' : '¥' + fmt(v)}`;
      });
      svg
        .selectAll('text.mo')
        .data(d3.timeMonth.range(start, end))
        .join('text')
        .attr('class', 'mo')
        .attr('x', d => left + Math.floor((d3.timeDay.count(start, d) + startDow) / 7) * (cell + gap))
        .attr('y', top - 10)
        .attr('fill', CT.dim)
        .attr('font-size', uiPx(10))
        .text(d => `${d.getMonth() + 1}月`);
      ['一', '三', '五'].forEach((w, i) => {
        svg
          .append('text')
          .attr('x', 2)
          .attr('y', top + (i * 2 + 1) * (cell + gap) + cell - 2)
          .attr('fill', CT.dim)
          .attr('font-size', uiPx(9))
          .text(w);
      });
      svg
        .append('text')
        .attr('x', left)
        .attr('y', uiPx(16))
        .attr('fill', CT.text)
        .attr('font-size', uiPx(12))
        .attr('font-weight', 600)
        .text(`${year} 年${METRIC_LABELS[metric] || ''}日历`);
    };
    draw();
    // SVG 自己排版，容器变宽变窄都得重画；观察卡片主体（宽度由布局决定，不受 SVG 内容影响）
    // 每次重画都会把卡片内容整块换掉：上一次挂的观察器必须断开，
    // 否则旧元素被丢弃、观察器还活着，重画 N 次就攒 N 个（日历视图最明显）
    if (calRO) {
      try {
        calRO.disconnect();
      } catch (e) {}
      calRO = null;
    }
    if (!probeMode && window.ResizeObserver) {
      let last = el.clientWidth;
      const ro = new ResizeObserver(() => {
        const w = el.clientWidth;
        if (Math.abs(w - last) < 2) return;
        last = w;
        draw();
      });
      ro.observe(el);
      calRO = ro;
    }
  },
};
export { CT, applyChartTheme, makeChart, bindAggDrill, axisStyle, chartRenderers };
