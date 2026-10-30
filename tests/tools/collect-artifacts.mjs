// 产物收拢：把散在 target/gen 构建树里的安装物复制到 artifacts/<版本>/，并记下大小与校验和。
// 打包本身仍由 npm run tauri build / npx tauri android build 完成，这里只做归档收口。
import { readdirSync, copyFileSync, linkSync, rmSync, mkdirSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\//, '');
const version = JSON.parse(readFileSync(join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8')).version;

// 每类产物只取构建目录里最新的那一个，避免把历史遗留的旧包一起收进来。
// 安卓 release 按 ABI 出货（--split-per-abi），所以是每个 ABI 各取最新那一个。
const SOURCES = [
  { kind: 'windows-nsis', dir: 'src-tauri/target/release/bundle/nsis', ext: ['.exe'] },
  { kind: 'windows-msi', dir: 'src-tauri/target/release/bundle/msi', ext: ['.msi'] },
  // 只收签过名的 *-release.apk：-unsigned 不是出货物，universal 更不是——Tauri 把整份前端
  // 嵌进每个 ABI 的 .so，universal 等于随包资产按 ABI 份数翻倍（1.2.0 是 171MB vs 单包 46MB）。
  { kind: 'android-apk', dir: 'src-tauri/gen/android/app/build/outputs/apk', ext: ['-release.apk'], walk: true, per: 9, skip: ['universal'] },
];

const pick = (dir, exts, walk, skip, per) => {
  const out = [];
  const scan = d => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (walk) scan(p); }
      else if (exts.some(x => e.name.toLowerCase().endsWith(x))) out.push(p);
    }
  };
  try { scan(dir); } catch { return []; }
  return out
    .filter(p => !skip.some(x => p.includes(x)))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
    .slice(0, per);
};

const dest = join(ROOT, 'artifacts', version);
mkdirSync(dest, { recursive: true });

const entries = [];
for (const s of SOURCES) {
  const hits = pick(join(ROOT, s.dir), s.ext, s.walk, s.skip || [], s.per ?? 1);
  if (!hits.length) { console.log(`  跳过 ${s.kind}：${s.dir} 里没有产物（先打包再收拢）`); continue; }
  for (const src of hits) {
    const name = basename(src);
    const to = join(dest, name);
    rmSync(to, { force: true });
    // 同盘卷用硬链接：几十 MB 的 APK 不该为了「换个顺手的路径」再占一份磁盘，
    // 而硬链接在源被下次打包覆盖后仍然留得住内容（inode 引用计数）
    let how = '复制';
    try { linkSync(src, to); how = '硬链接'; } catch { copyFileSync(src, to); }
    const st = statSync(to);
    entries.push({
      kind: s.kind, file: `artifacts/${version}/${name}`, via: how, bytes: st.size,
      sha256: createHash('sha256').update(readFileSync(to)).digest('hex'),
      built: new Date(st.mtimeMs).toISOString(),
    });
    console.log(`  ${s.kind} → artifacts/${version}/${name} (${(st.size / 1048576).toFixed(1)} MB, ${how})`);
  }
}

if (!entries.length) { console.error('artifacts: 一个产物都没找到，先跑打包再收拢。'); process.exit(1); }
writeFileSync(join(dest, 'manifest.json'), JSON.stringify({ version, collected: new Date().toISOString(), entries }, null, 1));
console.log(`artifacts/${version}/ 收拢 ${entries.length} 个产物，清单见 manifest.json`);
