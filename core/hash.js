// 摘要与随机数的唯一出口。core 各模块一律经此取哈希，不再直接依赖 Node 的 crypto。
// 必须是 md5 且截断长度不变：rawId、记录 id、编辑覆盖层的键都由它派生，换算法等于作废全部历史数据。
// 也不能改用 Web Crypto 的 SHA：subtle.digest 是异步的，会把整条解析链变成异步。
import md5 from 'js-md5';
import { toBytes } from './bytes.js';

function hashHex(input, len) {
  const h = md5(input);
  return len ? h.slice(0, len) : h;
}

// 字节内容摘要：用于内容寻址的来源键
function hashBytes(bytes, len) {
  const h = md5.create().update(toBytes(bytes)).hex();
  return len ? h.slice(0, len) : h;
}

// Node 19+ 与所有浏览器都把 Web Crypto 挂在 globalThis 上，无需再退回 node:crypto
function randHex(len) {
  const buf = new Uint8Array(len || 8);
  globalThis.crypto.getRandomValues(buf);
  return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
}

export { hashHex, hashBytes, randHex };
