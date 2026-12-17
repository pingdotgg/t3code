# Bootstrap from a checkout with Git, tar and 7-Zip. No workspace install required.
param([switch]$Sandbox,[switch]$IncludePending)
$ErrorActionPreference = 'Stop'
Set-Location (Resolve-Path "$PSScriptRoot\..\..")
$base = "$PWD\.t3\winpkg"
New-Item -ItemType Directory -Path $base -Force | Out-Null
$bundle = "$base\nsis.7z"
if (!(Test-Path $bundle)) {
  Invoke-WebRequest -UseBasicParsing 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z' -OutFile $bundle
}
if ((Get-FileHash $bundle).Hash -ne '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa') {
  throw 'Unexpected NSIS compiler archive'
}
7z.exe x -y $bundle "-o$base\nsis" | Out-Null
if ($LASTEXITCODE) { throw 'Cannot extract NSIS' }
$env:NSISDIR = "$base\nsis"
$paths = git -c core.quotepath=false ls-files --cached -- . ':(exclude).repos' ':(exclude).claude' ':(exclude).agents' ':(exclude).github'
if ($LASTEXITCODE) { throw 'Could not enumerate tracked files' }
if ($IncludePending) {
  $paths += git -c core.quotepath=false ls-files --others --exclude-standard -- 'apps/server/src/*.ts' 'apps/server/scripts/*.ts' 'apps/web/src/*.ts' 'apps/web/src/*.tsx' 'packages/*/src/*.ts'
  if ($LASTEXITCODE) { throw 'Could not enumerate pending source files' }
}
$manifest = $paths | Where-Object {
  $_ -notmatch '^apps/mobile(-nitro)?/' -or $_ -match '/package\.json$|^apps/mobile/deps/'
}
if ($manifest -notcontains 'Start T-Infinity.cmd' -or $manifest -notcontains 'pnpm-lock.yaml') { throw 'Missing launcher or lockfile' }
[IO.File]::WriteAllLines("$base\files.txt", [string[]]$manifest, [Text.UTF8Encoding]::new($false))
tar.exe -cf "$base\app.tar" -T "$base\files.txt"
if ($LASTEXITCODE) { throw 'Cannot create source archive' }
$flags = @('/V2',"/DBASE=$base")
if ($Sandbox) {
  $scratch = Join-Path $env:TEMP ('tinfinity-proof-' + [guid]::NewGuid().ToString('N'))
  $flags += "/DSANDBOX=$scratch"
  Write-Host "Sandbox $scratch"
}
& "$env:NSISDIR\Bin\makensis.exe" @flags "$PSScriptRoot\setup.nsi"
if ($LASTEXITCODE) { throw 'NSIS compilation failed' }
$file = if ($Sandbox) { 'Sandbox.exe' } else { 'T-Infinity-Setup.exe' }
Get-FileHash "$base\$file" | Format-List Path,Hash
