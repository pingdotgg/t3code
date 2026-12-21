<#
.SYNOPSIS
    DEPRECATED (SHKinsem/t3code#29): Manual Antigravity Coordinator hook installer.
.DESCRIPTION
    T3 Code now enforces the Coordinator read-only lock and Antigravity hook isolation natively
    per Coordinator thread on a single Antigravity provider instance (no duplicate instance or
    manual hook installation needed). This script is retained solely for legacy environments.
#>
param(
    [string]$InstanceId = "",
    [string]$StateDir = "",
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($StateDir)) {
    $StateDir = Join-Path $HOME '.t3\userdata'
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$guardScript = Join-Path $scriptDir 'antigravity-readonly-guard.cjs'
if (-not (Test-Path -LiteralPath $guardScript)) {
    throw "Guard script not found: $guardScript"
}

$nodeExe = (Get-Command node -ErrorAction Stop).Source

function Get-Sha256Hex([string]$Value) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Value)
        $hash = $sha.ComputeHash($bytes)
        return ([System.BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

$targetIds = @()
if (-not [string]::IsNullOrWhiteSpace($InstanceId)) {
    $targetIds = @($InstanceId.Trim())
} else {
    $settingsPath = Join-Path $StateDir 'settings.json'
    if (-not (Test-Path -LiteralPath $settingsPath)) {
        throw "T3 settings file not found at $settingsPath. Create your Antigravity Coordinator provider instance in T3 Code Settings -> Providers first, or pass -InstanceId explicitly."
    }
    $settings = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $settings.providerInstances) {
        foreach ($prop in $settings.providerInstances.PSObject.Properties) {
            $id = [string]$prop.Name
            $entry = $prop.Value
            $driver = if ($null -ne $entry.driver) { [string]$entry.driver } else { "" }
            $displayName = if ($null -ne $entry.displayName) { [string]$entry.displayName } else { "" }
            if ($driver -eq 'antigravity' -and ($id -match 'coordinator' -or $displayName -match 'coordinator')) {
                $targetIds += $id
            }
        }
    }
    if ($targetIds.Count -eq 0) {
        throw "No Antigravity Coordinator provider instance found in $settingsPath. In T3 Code Settings -> Providers, add a new Antigravity instance named 'Antigravity Coordinator' first, then re-run this script (or pass -InstanceId)."
    }
}

$guardWinPath = $guardScript.Replace('/', '\')
# Leading unquoted `node` avoids Windows `cmd /c` stripping the first and last quotes.
$hookCommand = "node `"$guardWinPath`""

$hooksPayload = [ordered]@{
    "t3-coordinator-readonly" = [ordered]@{
        enabled = $true
        SessionStart = @(
            [ordered]@{
                type = "command"
                command = $hookCommand
                timeout = 10
            }
        )
        PreInvocation = @(
            [ordered]@{
                type = "command"
                command = $hookCommand
                timeout = 10
            }
        )
        PreToolUse = @(
            [ordered]@{
                matcher = "*"
                hooks = @(
                    [ordered]@{
                        type = "command"
                        command = $hookCommand
                        timeout = 10
                    }
                )
            }
        )
    }
}
$hooksJson = ($hooksPayload | ConvertTo-Json -Depth 10) + "`n"

foreach ($id in $targetIds) {
    if ($id -eq 'antigravity') {
        throw "Refusing to install read-only hook onto the default 'antigravity' Worker instance. Create a dedicated custom Antigravity instance (e.g. 'Antigravity Coordinator') instead."
    }
    $hash = Get-Sha256Hex $id
    $profileConfigDir = Join-Path (Join-Path (Join-Path (Join-Path $StateDir 'providers') 'antigravity') $hash) 'config'
    $hooksPath = Join-Path $profileConfigDir 'hooks.json'

    Write-Output "Target instanceId : $id"
    Write-Output "Isolated profile  : $profileConfigDir"
    Write-Output "Hooks target file : $hooksPath"

    if ($DryRun) {
        Write-Output "[DryRun] Would write hooks.json:"
        Write-Output $hooksJson
        continue
    }

    New-Item -ItemType Directory -Path $profileConfigDir -Force | Out-Null
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($hooksPath, $hooksJson, $utf8NoBom)
    Write-Output "Installed hard read-only hooks.json for '$id'."
}
