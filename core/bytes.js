// 字节视图的唯一出口：内核只认 Uint8Array / ArrayBuffer，不认 Node 的 Buffer。
// 约定由宿主保证——交进来的字节是「自己独占缓冲区的 Uint8Array」，
// 因为 pdf.js 等依赖会拒收 Buffer，也拒收指向共享池的偏移视图。
function toBytes(b) {
  if (b instanceof Uint8Array) return b;
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export { toBytes };
