// 能力声明回归：宿主 caps 里声明的每一项，前端都必须真的读它。
// 声明了却没人用的能力位（folderWatch / multiImport / shareIntake / ocr）是「假能力」——
// 界面不会因此多出任何功能，只有读代码的人会被骗。已全部删除，这里钉住不再回潮。
// 用法：node tests/caps.test.js
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

const HOSTS = ['hosts/node.js', 'public/src/host-browser.js', 'public/src/host-tauri.js'];
const consumers = [
  ...fs.readdirSync(path.join(ROOT, 'web')).filter(f => f.endsWith('.ts')).map(f => `web/${f}`),
  ...fs.readdirSync(path.join(ROOT, 'public/src')).filter(f => f.endsWith('.js')).map(f => `public/src/${f}`),
  ...fs.readdirSync(path.join(ROOT, 'core')).filter(f => f.endsWith('.js')).map(f => `core/${f}`),
].map(read).join('\n');

const declared = new Map();   // key → 声明它的宿主
for (const file of HOSTS) {
  const src = read(file);
  const block = src.match(/const caps = \{[\s\S]*?\n\};/);
  ok(`${file} 里能找到 caps 声明`, !!block);
  if (!block) continue;
  for (const m of block[0].matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)) declared.set(m[1], file);
}

ok('caps 声明不为空', declared.size > 0, [...declared.keys()]);
const unread = [...declared.keys()].filter(k => !new RegExp(`caps[.\\[].?${k}`).test(consumers));
ok('每个声明的能力位都被前端读过（没有假能力）', unread.length === 0, unread.map(k => `${k}@${declared.get(k)}`));

const fakes = ['folderWatch', 'multiImport', 'shareIntake'];
for (const k of fakes) {
  // 只看「声明」（k: value），不看说明性注释——注释里出现这些词是记录「为什么删掉」
  ok(`假能力 ${k} 已从所有宿主删除`, !HOSTS.some(f => new RegExp(`^\\s*${k}\\s*:`, 'm').test(read(f))));
}

console.log(fails.length
  ? `能力声明回归失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `能力声明通过：${pass} 项——caps 里每一项都被前端读过，三处假能力已删除。`);
process.exit(fails.length ? 1 : 0);
