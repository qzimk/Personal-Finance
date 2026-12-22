// 网页快照的内联稳健性回归（不依赖浏览器）：
//   1) 标题必须被改写成「带时间戳的快照标题」——旧实现按字面替换 '<title>个人记账财报看板</title>'，
//      而页面标题是「… · OCR 版」，于是替换从来没命中，快照标题与时间戳静默失效，谁也发现不了；
//   2) 任何一处结构对不上（缺样式表标签、多一个外链脚本、缺图表库）都必须直接报错，
//      而不是产出一份「看着能打开、其实没内联全」的 HTML；
//   3) 内联完成后不得残留外链脚本；
//   4) 宿主 assets() 交不出文本时（桌面壳那次是 app.js 被按模块命名空间取 .default，拿到 undefined），
//      必须按资源名点名报错，而不是抛一句「Cannot read properties of undefined (reading 'replace')」。
// 用法：node tests/snapshot.test.js
import { renderSnapshot } from '../public/src/kernel.js';
import * as host from '../hosts/node.js';

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}
async function err(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}

/* ---------- 1. 真实资源：标题与时间戳真的写进去了 ---------- */
{
  const html = await renderSnapshot(host.assets, { transactions: [], at: new Date().toISOString() });
  ok('快照标题被改写成快照标题 + 时间戳',
    /<title>个人记账财报看板 · 快照 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}<\/title>/.test(html),
    (html.match(/<title>[\s\S]*?<\/title>/) || [''])[0]);
  ok('样式表已内联成 <style>', html.includes('<style>') && !/href="styles\.css"/.test(html));
  ok('数据块先于应用脚本出现', html.indexOf('window.__SNAPSHOT__=') < html.lastIndexOf('<script>'));
}

/* ---------- 2. 结构对不上时必须报错（不能静默成功） ---------- */
{
  const base = {
    'index.html': '<!DOCTYPE html><html><head><title>随便什么标题</title>'
      + '<link rel="stylesheet" href="styles.css"><script src="/vendor/lib.js"></script>'
      + '</head><body><script src="app.js"></script></body></html>',
    'styles.css': 'body{color:#000}',
    'app.js': 'console.log("app");',
    'lib.js': 'var LIB = 1;',
  };
  const fakeAssets = patch => async name => {
    const map = { ...base, ...patch };
    if (!(name in map)) throw new Error('缺少资源 ' + name);
    return map[name];
  };

  const okHtml = await renderSnapshot(fakeAssets({}), { a: 1 });
  ok('标题不依赖页面原文字面（换成别的标题也照样改写）', okHtml.includes('<title>个人记账财报看板 · 快照 '), okHtml.slice(0, 120));
  ok('三方库按标签内联', okHtml.includes('var LIB = 1;'));
  ok('应用脚本内联', okHtml.includes('console.log("app");'));
  ok('内联后没有外链脚本', !/<script[^>]*\bsrc=/.test(okHtml), okHtml.match(/<script[^>]*\bsrc=[^>]*>/));

  const noCss = await err(() => renderSnapshot(fakeAssets({ 'index.html': base['index.html'].replace('<link rel="stylesheet" href="styles.css">', '') }), {}));
  ok('缺样式表标签 → 直接报错', !!noCss && /样式表/.test(noCss.message), noCss && noCss.message);

  const extraScript = await err(() => renderSnapshot(fakeAssets({
    'index.html': base['index.html'].replace('</body>', '<script src="/nope.js"></script></body>'),
  }), {}));
  ok('多一个未知外链脚本 → 直接报错', !!extraScript && /外部脚本/.test(extraScript.message), extraScript && extraScript.message);

  const noApp = await err(() => renderSnapshot(fakeAssets({
    'index.html': base['index.html'].replace('<script src="app.js"></script>', ''),
  }), {}));
  ok('缺 app.js 标签 → 直接报错', !!noApp && /app\.js/.test(noApp.message), noApp && noApp.message);

  const noVendor = await err(() => renderSnapshot(fakeAssets({
    'index.html': base['index.html'].replace('<script src="/vendor/lib.js"></script>', ''),
  }), {}));
  ok('缺图表库标签 → 直接报错', !!noVendor && /图表库/.test(noVendor.message), noVendor && noVendor.message);
}

/* ---------- 3. 宿主交不出文本时按名字点名（桌面壳导出 .html 一直失败的那一次） ---------- */
// 桌面壳的 assets() 曾把三条源码统一按 `(await raw()).default` 取，而 app.js 那条是 fetch 返回的
// 普通字符串——串上没有 .default，于是内联 app.js 时拿到 undefined，抛出
// `Cannot read properties of undefined (reading 'replace')`：既看不出哪一端，也看不出哪份资源。
// 现在内核在取到资源的第一时间就按名字点名。
{
  const base = {
    'index.html': '<!DOCTYPE html><html><head><title>随便什么标题</title>'
      + '<link rel="stylesheet" href="styles.css"><script src="/vendor/lib.js"></script>'
      + '</head><body><script src="app.js"></script></body></html>',
    'styles.css': 'body{color:#000}',
    'app.js': 'console.log("app");',
    'lib.js': 'var LIB = 1;',
  };
  const pick = bad => async name => (name === bad ? undefined : base[name]);
  for (const [name, re] of [['app.js', /app\.js 没有取到文本/], ['index.html', /index\.html 没有取到文本/],
    ['styles.css', /styles\.css 没有取到文本/], ['lib.js', /图表库 lib\.js 没有取到文本/]]) {
    const e = await err(() => renderSnapshot(pick(name), {}));
    ok(`${name} 取不到文本 → 点名报错（不是 TypeError）`, !!e && re.test(e.message) && !/reading 'replace'/.test(e.message),
      e && e.message);
  }
  const html = await renderSnapshot(async name => base[name], { a: 1 });
  ok('三条来源都返回字符串时正常生成（桌面壳修正后的形状）',
    /<title>个人记账财报看板 · 快照 \d{4}-/.test(html) && html.includes('var LIB = 1;') && html.includes('console.log("app");'));
}

console.log(fails.length
  ? `快照内联回归失败 ${fails.length} 项：\n  ${fails.join('\n  ')}`
  : `快照内联通过：${pass} 项——标题与时间戳真的写进去了，结构对不上就报错，宿主交不出文本时按资源名点名。`);
process.exit(fails.length ? 1 : 0);
