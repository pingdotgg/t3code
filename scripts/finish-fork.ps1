# Run AFTER completing the device-code login (https://github.com/login/device).
$gh = "C:\Program Files\GitHub CLI\gh.exe"
& $gh auth status
if ($LASTEXITCODE -ne 0) {
  Write-Error "gh 仍未登录：请先完成设备码授权，再运行本脚本。"
  exit 1
}
& $gh repo fork --remote-name myfork
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
git push -u myfork feat/per-turn-token-tps
if ($LASTEXITCODE -eq 0) {
  & $gh repo list --limit 1 --json nameWithOwner,url
  Write-Output "Fork + push 完成：分支 feat/per-turn-token-tps"
}
