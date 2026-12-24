# Swap an existing T3 Code install for this T4 fork while keeping its data (Windows).
# Build T4 here first: vp i; cp .env.example .env; vp run build:desktop
#
#   .\scripts\migrate-to-t4.ps1 -T4Source C:\path\to\t4 [-DryRun]
param(
  [Parameter(Mandatory = $true)][string]$T4Source,
  [string]$BackupRoot = "$HOME\.t4-backups",
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$T3Home = $env:T3CODE_HOME
if (-not $T3Home) { $T3Home = Join-Path $HOME ".t3" }
$UserData = Join-Path $T3Home "userdata"
$Db = Join-Path $UserData "statev2.sqlite"

function Invoke-Step([string]$description, [scriptblock]$action) {
  if ($DryRun) { Write-Host "[dry-run] $description" }
  else { & $action }
}

function Get-DbHead {
  $js = @'
const { DatabaseSync } = require("node:sqlite");
try {
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const row = db.prepare("SELECT MAX(migration_id) AS head FROM effect_sql_migrations").get();
  if (row) console.log(row.head);
  db.close();
} catch { process.exit(1); }
'@
  node -e $js $Db
}

if (-not (Test-Path (Join-Path $T4Source "apps\server\dist\bin.mjs"))) {
  throw "T4 is not built at $T4Source (run: vp i; vp run build:desktop)"
}
if (-not (Test-Path $Db)) { throw "no database at $Db" }
# The newest migration in the checkout, so an upstream sync cannot leave this behind.
$migrations = Join-Path $T4Source "apps\server\src\persistence\Migrations"
$HeadExpected = [int](node -p 'Math.max(...fs.readdirSync(process.argv[1]).map((name) => Number.parseInt(name, 10) || 0))' $migrations)
$head = Get-DbHead
if (-not $head) { throw "cannot read migration history from $Db" }
if ([int]$head -gt $HeadExpected) {
  throw "database migration head is $head, newer than T4's $HeadExpected; update the fork first"
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backup = Join-Path $BackupRoot $stamp
Invoke-Step "back up $UserData to $backup\userdata" {
  New-Item -ItemType Directory -Force -Path $backup | Out-Null
  Copy-Item -Recurse -Force $UserData (Join-Path $backup "userdata")
}

# Windows has no background service. Point PATH at this shim and run `t3 serve` in a terminal.
$versionDir = Join-Path $T3Home "runtime\versions\t4"
Invoke-Step "write $versionDir\t3.cmd" {
  New-Item -ItemType Directory -Force -Path $versionDir | Out-Null
  "@echo off`r`nnode `"$T4Source\apps\server\dist\bin.mjs`" %*" |
    Set-Content -Encoding utf8 (Join-Path $versionDir "t3.cmd")
}

Write-Host ""
Write-Host "Database head: $head; T4 head: $HeadExpected. Backup: $backup\userdata"
Write-Host "Add $versionDir ahead of your existing t3 on PATH, then run: t3 serve"
Write-Host "Do not run 't3 update': it replaces T4 with an upstream T3 release."
Write-Host "Rollback: remove the PATH entry, restore $backup\userdata, then reinstall T3."
