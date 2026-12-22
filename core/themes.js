// 主题注册表：主题名、下拉文案、图表序列色与热力色只有这一份。
// 加一套主题 = 在这里加一条 + 在 styles.css 里加一段 body[data-theme="x"] 的色板，
// 别的文件（index.html 的下拉、core/store.js 的合法值校验、app.js 的图表配色）都从这张表读。
// tests/themes.test.js 会钉住两边不漂移：注册表里有、CSS 里没有（或反过来）直接失败。
export const THEMES = [
  {
    id: 'light',
    label: '白天 · 浅色扁平',
    series: ['#4263eb', '#0ca678', '#f59f00', '#e03131', '#7048e8', '#1098ad', '#d6336c', '#5c940d', '#e8590c', '#868e96'],
    heat: ['#eef1f6', '#2f5fd0'],
  },
  {
    id: 'dark',
    label: '黑夜 · 深灰',
    series: ['#748ffc', '#38d9a9', '#fcc419', '#ff8787', '#b197fc', '#3bc9db', '#f783ac', '#a9e34b', '#ffa94d', '#868e96'],
    heat: ['#23272e', '#5b8def'],
  },
  {
    id: 'neon',
    label: '霓虹 · 荧光暗色',
    series: ['#00e5ff', '#ff2d78', '#39ff88', '#ffd600', '#b366ff', '#ff8c00', '#00ffc8', '#ff5edb', '#7dff3b', '#4d7dff'],
    heat: ['#151528', '#00e5ff'],
  },
  {
    id: 'stock',
    label: '炒股风 · 红涨绿跌',
    series: ['#ff4d4f', '#2ecc71', '#e2b13c', '#5b8def', '#ff8f5a', '#36cfc9', '#9254de', '#73d13d', '#ff7a45', '#8c8c8c'],
    heat: ['#16302a', '#ff4d4f'],
  },
  {
    id: 'fresh',
    label: '小清新 · 薄荷',
    series: ['#4d9e77', '#6fa8dc', '#de8f79', '#e3b23c', '#9a7fd1', '#57b8a8', '#d987a6', '#a4b83f', '#e0a458', '#8fa39a'],
    heat: ['#eaf4ec', '#3fa475'],
  },
  {
    id: 'menu',
    label: '菜单风 · 纸墨',
    series: ['#9c6f2b', '#5c7248', '#a34d3f', '#c9a227', '#6b4e7d', '#3e6b6b', '#b0803a', '#7a8450', '#8c5b3f', '#a89b7c'],
    heat: ['#f1e9d8', '#9c6f2b'],
  },
  {
    id: 'flat',
    label: '平面风 · 色块',
    series: ['#3d5afe', '#00bfa5', '#ff6d00', '#d50000', '#aa00ff', '#2962ff', '#ff1744', '#00c853', '#ff9100', '#9e9e9e'],
    heat: ['#f0f0f0', '#3d5afe'],
  },
  {
    id: 'blackgold',
    label: '黑金雅致',
    series: ['#c9a86a', '#8fae7c', '#c96a5a', '#d8c9a3', '#9a8fb8', '#6fa3a0', '#b8985a', '#a67c52', '#7d8f6f', '#8a8172'],
    heat: ['#1e1b16', '#c9a86a'],
  },
  {
    id: 'whitegold',
    label: '白金雅致',
    series: ['#a08338', '#6f8f5f', '#b06253', '#c9b27c', '#7d6b9e', '#4f8f8b', '#b98a3e', '#8c7a52', '#87a06f', '#a39a80'],
    heat: ['#f2eee5', '#a08338'],
  },
];

// 账本里存不认识的 theme 就是脏数据，按 light 读
export const THEME_IDS = THEMES.map(t => t.id);
export const DEFAULT_THEME = 'light';

export function themeOf(id) {
  return THEMES.find(t => t.id === id) || THEMES.find(t => t.id === DEFAULT_THEME);
}
