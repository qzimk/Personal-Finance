// 容错 XML / SGML 读取器：OFX（SGML 常省略闭合标签）、ISO20022 camt、各类 XML 账单导出共用。
// 只做「标签树 + 文本」，不校验命名空间；节点名取去掉前缀后的小写本地名，便于跨来源匹配。
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x10FFFF ? String.fromCodePoint(code) : m;
    }
    const v = ENTITIES[body.toLowerCase()];
    return v == null ? m : v;
  });
}

function local(name) {
  const i = name.lastIndexOf(':');
  return (i < 0 ? name : name.slice(i + 1)).toLowerCase();
}

function makeNode(tag, attrs) {
  return { tag, name: local(tag), attrs: attrs || {}, children: [], text: '', parent: null };
}

function parseAttrs(s) {
  const attrs = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(s))) attrs[local(m[1])] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

// opts.sgml: 遇到「已有文本内容的元素后面紧跟开始标签」时隐式闭合该元素（OFX SGML 省略 </TAG>）
function parseXml(text, opts = {}) {
  const sgml = !!opts.sgml;
  const root = makeNode('#root', {});
  const stack = [root];
  const top = () => stack[stack.length - 1];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { top().text += decodeEntities(text.slice(i)); break; }
    if (lt > i) top().text += decodeEntities(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt);
      top().text += text.slice(lt + 9, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith('<!', lt) || text.startsWith('<?', lt)) {
      const end = text.indexOf('>', lt);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const gt = text.indexOf('>', lt);
    if (gt < 0) break;
    const inner = text.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!inner) continue;
    if (inner[0] === '/') {
      const name = local(inner.slice(1).split(/\s/)[0]);
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) { stack.length = k; break; }
      }
      continue;
    }
    if (sgml && top().text.trim()) stack.pop();
    const selfClose = inner.endsWith('/');
    const body = selfClose ? inner.slice(0, -1) : inner;
    const nameMatch = body.match(/^[^\s/]+/);
    if (!nameMatch) continue;
    const node = makeNode(nameMatch[0], parseAttrs(body.slice(nameMatch[0].length)));
    node.parent = top();
    top().children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

function child(node, name) {
  return node.children.find(c => c.name === name) || null;
}

function firstText(node, ...names) {
  for (const n of names) {
    const c = node && child(node, n);
    if (c && c.text.trim()) return c.text.trim();
  }
  return '';
}

// 广度优先查找第一个同名后代（含自身直接子级），names 为小写本地名列表
function findDesc(node, names, maxDepth = 8) {
  const set = new Set(names);
  let level = [node];
  for (let d = 0; d <= maxDepth && level.length; d++) {
    for (const n of level) {
      for (const c of n.children) if (set.has(c.name)) return c;
    }
    level = level.flatMap(n => n.children);
  }
  return null;
}

function firstDescText(node, names, maxDepth = 8) {
  const hit = findDesc(node, names, maxDepth);
  return hit ? hit.text.trim() : '';
}

// 收集全部同名后代（按文档顺序），可选按属性过滤
function findAll(node, name, out = []) {
  for (const c of node.children) {
    if (c.name === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

// 向上寻找具备指定后代标签的祖先（用于取交易列表所属账户）
function ancestorWith(node, names) {
  for (let p = node && node.parent; p; p = p.parent) {
    if (names.includes(p.name)) return p;
    for (const n of names) if (child(p, n)) return p;
  }
  return null;
}

export { parseXml, local, child, firstText, findDesc, firstDescText, findAll, ancestorWith };
