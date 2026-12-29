# 在 Windows 上一键构建 64 位安装包：DouDiZhu-Setup-1.0.0-x64.exe
# 用法（在 games/doudizhu-windows 目录或任意目录均可）：
#   powershell -ExecutionPolicy Bypass -File .\scripts\build-installer.ps1
$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw '未找到 Node.js。请先从 https://nodejs.org 安装 Node.js 22（64 位），然后重新运行本脚本。'
}
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw '未找到 npm，请确认 Node.js 安装完整。'
}

Write-Host '== [1/4] 安装构建依赖 =='
npm install

Write-Host '== [2/4] 运行牌型与 AI 测试 =='
npm test
if ($LASTEXITCODE -ne 0) { throw '测试失败，已中止打包。' }

Write-Host '== [3/4] 打包 Windows x64 NSIS 安装程序 =='
npm run dist:win
if ($LASTEXITCODE -ne 0) { throw '打包失败，请查看上方错误信息。' }

Write-Host '== [4/4] 校验安装包 =='
$exe = Get-ChildItem -Path 'release' -Filter 'DouDiZhu-Setup-*.exe' | Select-Object -First 1
if (-not $exe) { throw 'release 目录下未找到安装包。' }
$hash = Get-FileHash -Algorithm SHA256 -Path $exe.FullName
Write-Host ''
Write-Host "安装包：$($exe.FullName)"
Write-Host "大小：$([math]::Round($exe.Length / 1MB, 2)) MB"
Write-Host "SHA256：$($hash.Hash)"
Write-Host '完成！该安装包为 64 位 Windows 安装程序，可直接分发安装。'
