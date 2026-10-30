// 共享目录遍历规则的回归（不依赖浏览器与真实磁盘）：Node、浏览器、Tauri 三份宿主现在都走 core/walk.js，
// 这里用一棵内存目录树把「会随宿主漂移」的口径钉死——相对路径分隔符、扩展名白名单、体积上限、
// 软链不跟、一层坏掉只记自己那一条错误、非 Error 的 reject 也要有话可说。
// 用法：node tests/walk.test.js
import { walkFiles } from '../core/walk.js';

let pass = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return true; }
  fails.push(`${name}${detail == null ? '' : ` → ${JSON.stringify(detail)}`}`);
  return false;
}

const dir = (name, ...kids) => ({ kind: 'dir', name, kids });
// file：text 给内容，size 给体积，boom 让它读失败（字符串=模拟非 Error 的 reject，如 Tauri IPC）
const file = (name, { text, size = 3, boom } = {}) => ({ kind: 'file', name, text, size, boom });
const link = name => ({ kind: 'link', name });
// 坏目录：列这一层就抛（与 Node 的 EACCES、Tauri 的 scope 拒绝同形）
const badDir = (name, why) => ({ ...dir(name), boom: why });

// token 就是树里的节点本身：宿主拿到的是路径还是目录句柄由宿主自己定，遍历器只原样递回去
function makeHost(root) {
  const readCalls = [];
  return {
    readCalls,
    list: async node => {
      if (node.boom) throw new Error(node.boom);
      return node.kids.map(k => ({ name: k.name, dir: k.kind === 'dir', link: k.kind === 'link', token: k }));
    },
    sizeOf: async f => f.text !== undefined ? f.text.length : f.size,
    read: async f => {
      readCalls.push(f.name);
      if (f.boom) throw f.boom instanceof Error ? f.boom : String(f.boom);
      return new TextEncoder().encode(f.text ?? 'x'.repeat(f.size));
    },
  };
}

const accepts = ['.csv', '.zip'];
const TREE = dir('账单根',
  file('a.csv', { text: 'A' }),
  file('BIG.csv', { size: 900 }),
  file('流水.CSV', { text: '大写扩展名也要认' }),
  file('note.txt', { text: '不该被读' }),
  dir('v1.2',
    file('b.csv', { text: 'B' }),
    file('c.zip', { text: 'C' }),
    file('ghost.csv', { boom: '插件拒绝了这次读取' }),
  ),
  badDir('坏目录', '没有权限'),
  link('shortcut.csv'),
);

const scan = async (root, over = {}) => {
  const h = makeHost(root);
  const r = await walkFiles(root, { accepts, maxSize: 100, label: '账单', ...h, ...over });
  return { ...r, names: r.files.map(f => f.name), readCalls: h.readCalls };
};

// ---------- 1) 命中与筛除 ----------
{
  const r = await scan(TREE);
  ok('相对路径一律用 /', r.names.includes('v1.2/b.csv'), r.names);
  ok('大写扩展名同样命中白名单', r.names.includes('流水.CSV'), r.names);
  ok('白名单外的文件连读都不读', !r.names.includes('note.txt') && !r.readCalls.includes('note.txt'), r.readCalls);
  ok('超限文件静默跳过（既不收也不报错）', !r.names.includes('BIG.csv') && !r.readCalls.includes('BIG.csv'), r.readCalls);
  ok('目录名带点不会被当文件筛掉', r.names.includes('v1.2/c.zip'), r.names);
  ok('软链一律不跟', !r.names.some(n => n.includes('shortcut')) && !r.readCalls.includes('shortcut.csv'), r.readCalls);
  ok('字节按句柄取回', new TextDecoder().decode(r.files.find(f => f.name === 'a.csv').bytes) === 'A');
  // 读过的 = 收进来的 + 那个读失败的（ghost），不多不少
  ok('只读该读的那些', r.readCalls.length === r.files.length + 1, { read: r.readCalls, got: r.names });
}

// ---------- 2) 坏文件与坏目录：各自记一条，别的照常 ----------
{
  const r = await scan(TREE);
  ok('单个文件读坏只影响它自己', r.names.includes('v1.2/b.csv') && r.names.includes('v1.2/c.zip'), r.names);
  ok('非 Error 的 reject 也有话可说',
    r.errors.some(e => e.file === 'v1.2/ghost.csv' && e.error === '插件拒绝了这次读取'), r.errors);
  ok('坏目录记一条目录读取失败',
    r.errors.some(e => e.file === '坏目录' && e.error === '目录读取失败: 没有权限'), r.errors);
  ok('坏目录不影响兄弟文件', r.names.includes('a.csv') && r.errors.length === 2, r.errors);
}

// ---------- 3) 根目录就读不到：错误里给宿主提供的标签，而不是 [object Object] ----------
{
  const r = await scan(TREE, { list: async () => { throw new Error('目录不存在'); } });
  ok('根目录失败用 label 定位', r.errors.length === 1 && r.errors[0].file === '账单'
    && r.errors[0].error === '目录读取失败: 目录不存在', r.errors);
}

// ---------- 4) 体积从哪来：宿主 list 直接给，或单独问一次，没有就不拦 ----------
{
  const kid = (name, size) => ({ name, size, token: {} });
  const read = async () => new Uint8Array(2);
  const listed = await walkFiles('root', {
    accepts, maxSize: 10, label: '账单',
    list: async () => [kid('big.csv', 50), kid('small.csv', 2)], read,
  });
  ok('list 自带体积就照它筛', JSON.stringify(listed.files.map(f => f.name)) === '["small.csv"]', listed.files);
  const asked = await walkFiles('root', {
    accepts, maxSize: 10, label: '账单',
    list: async () => [{ name: 'big.csv', token: {} }], read, sizeOf: async () => 50,
  });
  ok('没给体积时问一次 sizeOf', asked.files.length === 0 && asked.errors.length === 0, asked);
  const blind = await walkFiles('root', {
    accepts, maxSize: 10, label: '账单',
    list: async () => [{ name: 'unknown.csv', token: {} }], read,
  });
  ok('宿主答不出体积就不拦（宁可多读不误弃）', blind.files.length === 1, blind);
}

console.log(`\n目录遍历回归${fails.length ? '失败' : '通过'}：${pass} 项${fails.length ? `，失败 ${fails.length} 项` : ''}。`);
for (const f of fails) console.log('  FAIL ' + f);
process.exit(fails.length ? 1 : 0);
