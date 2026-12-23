// 生成下载站：scripts/site-template.html + artifacts/<版本>/manifest.json → site/index.html
//
// 页面上的版本号、文件大小、SHA-256 与下载地址一律从发布清单算出来，不手抄：
// 清单里记的是本地收拢产物（npm run artifacts 产出），这里再按 release 资产的命名规则拼下载地址。
//
//   node scripts/build-site.mjs           # 写 site/index.html 与 site/icon.png
//   node scripts/build-site.mjs --check   # 只比对，不写盘（生成物与清单不一致就退出码 1）
//   node scripts/build-site.mjs --remote  # 逐个 HEAD 一遍下载地址，确认直连到资产而不是 404
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE_DIR = path.join(ROOT, "site");
const TEMPLATE = path.join(ROOT, "scripts", "site-template.html");
const OUTPUT = path.join(SITE_DIR, "index.html");
const ICON = path.join(SITE_DIR, "icon.png");
const ICON_SRC = path.join(ROOT, "src-tauri", "icons", "128x128@2x.png");

const REPO = "qzimk/Personal-Finance";
const CHECK = process.argv.includes("--check");
const REMOTE = process.argv.includes("--remote");

const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));

// 版本只信 tauri.conf.json：manifest 的目录名与它同源，但配置才是打包时的真相
const version = readJson(path.join(ROOT, "src-tauri", "tauri.conf.json")).version;
const manifestPath = path.join(ROOT, "artifacts", version, "manifest.json");
if (!fs.existsSync(manifestPath)) {
  console.error(`找不到发布清单：artifacts/${version}/manifest.json\n先打包并 npm run artifacts 收拢产物，再来生成站点。`);
  process.exit(1);
}
const manifest = readJson(manifestPath);

// release 上的资产名：APK 沿用原名，Windows 安装包的本地名是中文，上传时改成了 ASCII 名。
// 这两个名字必须与 release 上实际的资产逐字一致，--remote 会 HEAD 一遍来证明。
const releaseName = entry => {
  const base = path.basename(entry.file);
  if (entry.kind === "windows-nsis") return `Personal-Finance_${version}_x64-setup.exe`;
  return base;
};
const downloadUrl = name => `https://github.com/${REPO}/releases/download/v${version}/${name}`;

const mb = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const bytesText = bytes => bytes.toLocaleString("en-US");
const shaText = sha => sha.toLowerCase();

// 安卓四个 ABI 的说明：这些字是给普通用户看的，顺序也按「最可能用得上的在前」排
const ABI = {
  "arm64-v8a": { label: "arm64-v8a", fit: "绝大多数手机（64 位机型）", pick: "推荐" },
  "armeabi-v7a": { label: "armeabi-v7a", fit: "老款 32 位手机 / 低配机型", pick: "" },
  "x86_64": { label: "x86_64", fit: "安卓模拟器（64 位）", pick: "" },
  "x86": { label: "x86", fit: "安卓模拟器（32 位）", pick: "" },
};
const ABI_ORDER = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];

const abiOf = name => {
  const m = /^app-(arm64|arm|x86_64|x86)-release\.apk$/.exec(name);
  if (!m) throw new Error(`认不出 APK 的 ABI：${name}`);
  return m[1] === "arm64" ? "arm64-v8a" : m[1] === "arm" ? "armeabi-v7a" : m[1];
};

const entries = manifest.entries.map(entry => {
  const name = releaseName(entry);
  if (!Number.isInteger(entry.bytes) || entry.bytes <= 0) throw new Error(`清单里没有有效字节数：${entry.file}`);
  if (!/^[0-9a-f]{64}$/i.test(entry.sha256 || "")) throw new Error(`清单里没有有效 SHA-256：${entry.file}`);
  return { ...entry, name, url: downloadUrl(name), abi: entry.kind === "android-apk" ? abiOf(name) : "" };
});

const windows = entries.filter(e => e.kind === "windows-nsis");
const apks = entries.filter(e => e.kind === "android-apk");
if (windows.length !== 1) throw new Error(`Windows 安装包应当恰好一个，清单里有 ${windows.length} 个`);
if (apks.length !== 4) throw new Error(`安卓包应当恰好四个 ABI，清单里有 ${apks.length} 个`);
apks.sort((a, b) => ABI_ORDER.indexOf(a.abi) - ABI_ORDER.indexOf(b.abi));

const row = ({ name, url, bytes, sha256, fit, pick }) => `        <li class="dl-row">
          <a class="dl-main" href="${url}">
            <span class="dl-name">
              <b>${name}${pick ? `<span class="tag">${pick}</span>` : ""}</b>
              <span>${fit}</span>
            </span>
            <span class="dl-size">${mb(bytes)}</span>
            <span class="dl-go">下载 ↓</span>
          </a>
          <details class="dl-sha">
            <summary>SHA-256</summary>
            <code>${shaText(sha256)}</code>
            <small>${bytesText(bytes)} 字节</small>
          </details>
        </li>`;

const block = rows => `      <ul class="dl-list">
${rows.join("\n")}
      </ul>`;

const generated = {
  windows: block(windows.map(e => row({ ...e, fit: "Windows 10 / 11 · 64 位安装程序", pick: "" }))),
  android: block(apks.map(e => row({ ...e, fit: `${ABI[e.abi].label} · ${ABI[e.abi].fit}`, pick: ABI[e.abi].pick }))),
};

const androidSizes = apks.map(e => e.bytes);
const tokens = {
  VERSION: version,
  BUILD_DATE: new Date(manifest.collected).toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }),
  WIN_URL: windows[0].url,
  WIN_SIZE: mb(windows[0].bytes),
  WIN_ASSET: windows[0].name,
  ANDROID_RANGE: `${mb(Math.min(...androidSizes))}–${mb(Math.max(...androidSizes))}`,
};

let html = fs.readFileSync(TEMPLATE, "utf8");
html = html.replace(/<div data-gen="(windows|android)"><\/div>/g, (all, scope) => generated[scope]);
html = html.replace(/\{\{([A-Z_]+)\}\}/g, (all, key) => {
  if (!(key in tokens)) throw new Error(`模板里有未定义的占位符：${key}`);
  return tokens[key];
});

// 生成物里不该再留占位符或空的生成位
const leftover = html.match(/\{\{[A-Z_]+\}\}|data-gen="/);
if (leftover) throw new Error(`生成结果里还有未替换的片段：${leftover[0]}`);

if (CHECK) {
  const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
  if (current !== html) {
    console.error("site/index.html 与当前清单不一致：先 node scripts/build-site.mjs 再提交。");
    process.exit(1);
  }
  console.log(`site/index.html 与 artifacts/${version}/manifest.json 一致`);
} else {
  fs.writeFileSync(OUTPUT, html);
  fs.copyFileSync(ICON_SRC, ICON);
  console.log(`已生成 site/index.html（v${version}，Windows ${tokens.WIN_SIZE}，安卓 ${tokens.ANDROID_RANGE}）`);
}

if (REMOTE) {
  let bad = 0;
  for (const entry of entries) {
    // 网络偶发 ECONNRESET（尤其是走代理时），每个地址试三次，失败不中断——最后统一判
    let line = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await fetch(entry.url, { method: "HEAD", redirect: "follow" });
        line = `${res.ok ? "OK  " : "FAIL"} ${res.status} ${entry.name} → ${res.url.split("?")[0]}`;
        if (res.ok) break;
      } catch (err) {
        line = `FAIL 第 ${attempt} 次请求出错 ${entry.name} → ${err.cause?.code || err.message}`;
      }
    }
    if (!line.startsWith("OK")) bad += 1;
    console.log(line);
  }
  if (bad) {
    console.error(`有 ${bad} 个下载地址打不开`);
    process.exit(1);
  }
}
