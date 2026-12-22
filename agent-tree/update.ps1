# Moves this branch onto the installed T3 Code release, rebuilds the client and installs it.
# Run from a normal PowerShell window, not a T3 Code terminal: installing needs the app closed.
param([switch]$NoInstall)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)
function Invoke-Checked([scriptblock]$Command, [string]$Failure) {
  & $Command
  if ($LASTEXITCODE -ne 0) { throw $Failure }
}

if (git status --porcelain) { throw 'Commit your changes first.' }
if ((git branch --show-current) -ne 'agent-tree') { throw 'Switch to the agent-tree branch first.' }
git config core.longpaths true
$version = (Get-Item "$env:LOCALAPPDATA\Programs\t3code\T3 Code (Beta).exe").VersionInfo.FileVersion
$tag = "v$version"
Invoke-Checked { git fetch --depth 1 https://github.com/pingdotgg/t3code.git "refs/tags/${tag}:refs/tags/$tag" } "Could not fetch $tag."
$base = git describe --tags --abbrev=0 --match 'v*'
if ($base -ne $tag) {
  Write-Host "Moving from $base to $tag"
  git rebase --onto $tag $base
  if ($LASTEXITCODE -ne 0) {
    git rebase --abort
    throw "The change conflicts with $tag. Your app and branch are untouched; the conflict needs fixing by hand."
  }
}

$pnpm = (Get-Content package.json -Raw | ConvertFrom-Json).packageManager
Invoke-Checked { npx.cmd --yes $pnpm install --frozen-lockfile --filter '@t3tools/web...' --filter '@t3tools/scripts...' --filter . } 'Installing dependencies failed.'
Push-Location apps/web
try {
  Invoke-Checked { npx.cmd --yes $pnpm exec vp test run src/components/chat/agentTree } 'The agent tree tests failed.'
  Invoke-Checked { npx.cmd --yes $pnpm exec vp run typecheck | Select-String 'error TS' -Context 0, 6 } 'The agent tree does not compile on this release.'
} finally { Pop-Location }

# The same public settings as the official build; without them T3 Connect stops working.
Get-Content .env.example | Where-Object { $_ -match '^(T3CODE_(?:CLERK_\w+|RELAY_URL))=(.+)$' } |
  ForEach-Object { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2].Trim()) }
$env:GITHUB_REPOSITORY = 'pingdotgg/t3code'
try {
  Invoke-Checked { node scripts/update-release-package-versions.ts $version } 'Setting the version failed.'
  Push-Location apps/web
  try { Invoke-Checked { npx.cmd --yes $pnpm exec vp build } 'The build failed.' } finally { Pop-Location }
} finally { git restore . }
Invoke-Checked { node agent-tree/build-asar.cjs } 'Packing failed. Your app is untouched.'

git push --force-with-lease origin agent-tree
if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not back the branch up to your fork.' }
if (-not $NoInstall) { & "$PSScriptRoot\install.ps1" -Wait }
