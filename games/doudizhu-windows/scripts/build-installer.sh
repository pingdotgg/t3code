#!/usr/bin/env bash
# 在 Linux/macOS 上交叉构建 Windows x64 安装包（NSIS），产物与 Windows 本机构建一致。
# 正式发布推荐在 Windows 机器上运行 scripts/build-installer.ps1 构建。
set -euo pipefail

cd "$(dirname "$0")/.."

echo '== [1/4] 安装构建依赖 =='
npm install

echo '== [2/4] 运行牌型与 AI 测试 =='
npm test

echo '== [3/4] 打包 Windows x64 NSIS 安装程序 =='
npx electron-builder --win --x64

echo '== [4/4] 校验安装包 =='
exe="$(ls release/DouDiZhu-Setup-*.exe | head -n 1)"
echo "安装包：$exe"
ls -lh "$exe"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$exe"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$exe"
fi
echo '完成！该安装包为 64 位 Windows 安装程序，可直接分发安装。'
