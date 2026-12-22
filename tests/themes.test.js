// 主题单一来源回归：主题名 / 下拉文案 / 图表配色只有 core/themes.js 一份。
// 加一套主题 = 注册表加一条 + styles.css 加一段色板；任何「别处又抄了一份」都会被这里抓住。
// 用法：node tests/themes.test.js
import fs from 'node:fs';
import path from 'node:path';
import { THEMES, THEME_IDS, DEFAULT_THEME, themeOf } from '../core/themes.js';

const ROOT = path.join(import.meta.dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

const css = read('public/styles.css');
const html = read('public/index.html');
const web = fs.readdirSync(path.join(ROOT, 'web'))
  .filter(f => f.endsWith('.ts'))
  .map(f => read(path.join('web', f)))
  .join('\n');

ok('主题 id 唯一', new Set(THEME_IDS).size === THEMES.length, THEME_IDS);
ok('默认主题在注册表里', THEME_IDS.includes(DEFAULT_THEME), DEFAULT_THEME);
ok('每套主题都有下拉文案与图表配色',
  THEMES.every(t => t.label && Array.isArray(t.series) && t.series.length >= 5 && Array.isArray(t.heat) && t.heat.length === 2),
  THEMES.map(t => t.id));
ok('不认识的主题名回落到默认主题', themeOf('no-such-theme').id === DEFAULT_THEME);

// CSS 是唯一允许「再写一遍」的地方：它定义的是每套主题的颜色值，不是名字表
const missingCss = THEME_IDS.filter(id => id !== DEFAULT_THEME && !css.includes(`body[data-theme="${id}"]`));
ok('非默认主题在 styles.css 里都有色板块', missingCss.length === 0, missingCss);
ok('默认主题的色板写在 :root 上', /:root\s*\{/.test(css));
const extraCss = [...css.matchAll(/body\[data-theme="([^"]+)"\]/g)].map(m => m[1]).filter((v, i, a) => a.indexOf(v) === i);
const unknownCss = extraCss.filter(id => !THEME_IDS.includes(id));
ok('styles.css 里没有注册表之外的主题', unknownCss.length === 0, unknownCss);

// index.html 不再抄主题名；前端不再自带主题配色表
const themeSelectHtml = (html.match(/<select id="themeSelect"[^>]*>([\s\S]*?)<\/select>/) || ['', ''])[1];
ok('index.html 的主题下拉不再写死选项', themeSelectHtml.trim().length === 0 || !themeSelectHtml.includes('<option'), themeSelectHtml.slice(0, 120));
ok('前端不再自带 THEME_SERIES / THEME_HEAT 配色表', !/THEME_SERIES|THEME_HEAT/.test(web));
ok('前端从注册表取主题', /from '\.\.\/core\/themes\.js'/.test(web));
ok('主题下拉由注册表生成', /THEMES\.map\(/.test(web));

// 账本侧也用同一份 id 表校验脏数据
const store = read('core/store.js');
ok('core/store.js 的主题白名单来自注册表', /THEME_IDS/.test(store) && !/THEME_NAMES/.test(store));

console.log(fails.length
  ? `主题单一来源失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `主题单一来源通过：${pass} 项——主题名/文案/配色只在 core/themes.js，CSS 只是颜色值且被逐条核对。`);
process.exit(fails.length ? 1 : 0);
