#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

say() { printf '▸ %s\n' "$*"; }
ok()  { printf '✓ %s\n' "$*"; }
die() { printf '✘ %s\n' "$*" >&2; exit 1; }

say "1) 檢查後端與建置腳本 JS 語法 (node --check)"
JS_FILES=(
  scripts/build-apk.mjs
  scripts/build-cf.mjs
  scripts/build-cf-zip.mjs
  scripts/build-stamp.mjs
  scripts/build-worker.mjs
  packages/web/scripts/server.mjs
  packages/web/scripts/webdav.mjs
  packages/web/worker/index.js
  packages/web/worker/why.js
  packages/web/shared/proxy-guard.js
  packages/web/shared/rate-limit.js
  packages/web/shared/sync.js
  tests/ci/shared.test.mjs
  tests/ci/artifacts.test.mjs
  tests/ci/server.e2e.test.mjs
)
for f in "${JS_FILES[@]}"; do
  [[ -f "$f" ]] || die "缺少預期腳本：$f"
  node --check "$f" || die "JS 語法錯誤：$f"
done
ok "全部 ${#JS_FILES[@]} 個 JS/MJS 腳本語法檢查通過"

say "2) 檢查部署與 CI Shell 腳本語法"
sh -n deploy/install.sh || die "POSIX sh 語法錯誤：deploy/install.sh"
bash -n tests/ci/static-check.sh || die "Bash 語法錯誤：tests/ci/static-check.sh"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -S warning tests/ci/static-check.sh || die "ShellCheck 未通過：tests/ci/static-check.sh"
  shellcheck -s sh -S error deploy/install.sh || die "ShellCheck 嚴重錯誤：deploy/install.sh"
  ok "ShellCheck 檢查通過"
else
  ok "本機未安裝 shellcheck，已完成 sh -n / bash -n 語法檢查"
fi

say "3) 驗證「出廠零音源」專案紅線"
for forbidden in plugins sources packages/web/public/plugins packages/web/public/sources; do
  if [[ -e "$forbidden" ]]; then
    die "偵測到禁止入庫的音源目錄：$forbidden（本專案不隨附任何音源）"
  fi
done
ok "確認倉庫與 public/ 未包含任何音源目錄"

say "4) 檢查 deploy/Dockerfile 契約"
if grep -Eq '^[[:space:]]*COPY[[:space:]].*/plugins([[:space:]]|$)' deploy/Dockerfile; then
  die "deploy/Dockerfile 引用了不存在的 /app/plugins 目錄"
fi
grep -q 'HEALTHCHECK' deploy/Dockerfile || die "deploy/Dockerfile 缺少 HEALTHCHECK"
ok "deploy/Dockerfile 結構檢查通過"

say "5) 檢查 Wrangler 設定檔一致性"
[[ -f wrangler.toml ]] || die "缺少根目錄 wrangler.toml"
[[ -f packages/web/wrangler.toml ]] || die "缺少 packages/web/wrangler.toml"
grep -q 'pages_build_output_dir = "packages/web/dist"' wrangler.toml \
  || die "根目錄 wrangler.toml 輸出目錄設定錯誤"
grep -q 'pages_build_output_dir = "dist"' packages/web/wrangler.toml \
  || die "packages/web/wrangler.toml 輸出目錄設定錯誤"
ok "Wrangler 設定檔檢查通過"

say "6) 驗證 Android Gradle versionName / versionCode 規則"
node -e '
const fs = require("node:fs");
const gradle = fs.readFileSync("android/app/build.gradle", "utf8");
const codeMatch = gradle.match(/\bversionCode\s+(\d+)/);
const nameMatch = gradle.match(/\bversionName\s+"(\d+)\.(\d+)\.(\d+)"/);
if (!codeMatch || !nameMatch) {
  console.error("✘ android/app/build.gradle 缺少合法的 versionCode 或 versionName");
  process.exit(1);
}
const code = Number(codeMatch[1]);
const [major, minor, patch] = nameMatch.slice(1).map(Number);
const expected = major * 10000 + minor * 100 + patch;
if (code !== expected) {
  console.error(`✘ versionCode (${code}) 與 versionName (${major}.${minor}.${patch}) 推算值 (${expected}) 不一致`);
  process.exit(1);
}
console.log(`✓ Android 版本號一致：v${major}.${minor}.${patch} (versionCode ${code})`);
'

ok "所有靜態品質與契約檢查通過"
