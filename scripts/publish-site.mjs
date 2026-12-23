// 把 site/ 推到 gh-pages 分支：GitHub Pages 从这条分支直接发布（Settings → Pages → Deploy from a branch）。
//
//   node scripts/publish-site.mjs
//
// 为什么不用 Actions 部署：本仓库的 Actions 被账单锁定，job 一个都启动不了（annotation:
// account is locked due to a billing issue），把站点交给 actions/deploy-pages 只会得到一个永远红的记录。
// 站点是纯静态文件，走分支发布不占 Actions 额度，也不需要构建。
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREFIX = "site";
const TEMP_BRANCH = "site-publish";
const REMOTE_BRANCH = "gh-pages";

const git = (...args) => execFileSync("git", args, { cwd: ROOT, stdio: "inherit" });
const gitQuiet = (...args) => execFileSync("git", args, { cwd: ROOT, stdio: "pipe" });

if (!fs.existsSync(path.join(ROOT, PREFIX, "index.html"))) {
  console.error(`site/index.html 不存在：先 npm run site 生成页面`);
  process.exit(1);
}

// 有发布清单就先确认页面没跑偏（版本、大小、SHA-256 都与清单一致），再推
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri", "tauri.conf.json"), "utf8")).version;
if (fs.existsSync(path.join(ROOT, "artifacts", version, "manifest.json"))) {
  console.log(`比对 site/index.html 与 artifacts/${version}/manifest.json…`);
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "build-site.mjs"), "--check"], { cwd: ROOT, stdio: "inherit" });
} else {
  console.warn(`没有 artifacts/${version}/manifest.json，跳过一致性比对，直接发布现有 site/index.html`);
}

// subtree split 只认已提交的内容：工作区改过却没提交，推上去的还是旧页面
const dirty = gitQuiet("status", "--porcelain", "--", PREFIX).toString().trim();
if (dirty) {
  console.error(`site/ 有未提交的改动，先提交再发布（split 只发已提交的内容）：\n${dirty}`);
  process.exit(1);
}

// 临时分支可能是上次中断留下的
try {
  gitQuiet("branch", "-D", TEMP_BRANCH);
} catch {
  /* 本来就不存在 */
}

try {
  git("subtree", "split", "--prefix", PREFIX, "-b", TEMP_BRANCH);
  // gh-pages 是生成物：每次整份覆盖，历史没有价值，也不该做 merge
  git("push", "--force", "origin", `${TEMP_BRANCH}:${REMOTE_BRANCH}`);
} finally {
  try {
    gitQuiet("branch", "-D", TEMP_BRANCH);
  } catch {
    /* 已清理 */
  }
}

console.log(`已发布：origin/${REMOTE_BRANCH}（来源 ${PREFIX}/，版本 ${version}）`);
