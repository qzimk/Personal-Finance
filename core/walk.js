// 目录遍历里会随宿主漂移的那部分规则，只留这一份：
// 相对路径口径（一律用 '/'，与 Node 在 Windows 上的反斜杠解耦，三端「来源」显示同形）、
// 扩展名白名单、体积上限（超限静默跳过，不算错误）、软链一律不跟（顺着链可能绕回上层）、
// 以及「一层读不到就记一条错误继续走」的容错口径。
// 宿主只回答两个问题：这一层有什么（list）、这个句柄的字节（read）；
// 句柄是什么由宿主自己定（Node 与 Tauri 是路径字符串，浏览器是目录/文件句柄），遍历器只把它原样递回去。
export async function walkFiles(root, { accepts, maxSize, list, read, sizeOf, label }) {
  const files = [];
  const errors = [];
  // 非 Error 的 reject（Tauri IPC、部分 wasm）取不到 message
  const why = e => String((e && e.message) || e || '未知错误');
  const walk = async (dir, prefix) => {
    let entries;
    try {
      entries = await list(dir);
    } catch (e) {
      errors.push({ file: prefix || label || String(dir), error: `目录读取失败: ${why(e)}` });
      return;
    }
    for (const ent of entries || []) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      try {
        if (ent.link) continue;
        if (ent.dir) { await walk(ent.token, rel); continue; }
        if (!accepts.includes(`.${String(ent.name).split('.').pop().toLowerCase()}`)) continue;
        const size = ent.size !== undefined ? ent.size : sizeOf && await sizeOf(ent.token);
        if (size !== undefined && size > maxSize) continue;
        files.push({ name: rel, bytes: await read(ent.token) });
      } catch (e) {
        errors.push({ file: rel, error: why(e) });
      }
    }
  };
  await walk(root, '');
  return { files, errors };
}
