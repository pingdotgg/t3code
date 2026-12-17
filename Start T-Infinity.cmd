@echo off
setlocal
cd /d "%~dp0"
where npm.cmd >nul 2>&1
if errorlevel 1 (
  echo Install Node.js with npm from https://nodejs.org/ and run this again.
  goto failed
)
for /f "tokens=1,2" %%a in ('node -p "const p=require('./package.json'); p.engines.node+' '+p.packageManager.split('@').pop()"') do (
  set "runtime=%%a"
  set "manager=%%b"
)
if not defined manager goto failed
set "tools=%CD%\.t3\tools-%runtime%-%manager%"
if not exist "%tools%\node_modules\node\bin\node.exe" goto bootstrap
if exist "%tools%\node_modules\.bin\pnpm.cmd" goto ready
:bootstrap
echo Installing local tools for T-Infinity...
call npm.cmd install --prefix "%tools%" --no-audit --no-fund node@%runtime% pnpm@%manager%
if errorlevel 1 goto failed
:ready
set "PATH=%tools%\node_modules\node\bin;%tools%\node_modules\.bin;%CD%\node_modules\.bin;%PATH%"
if not exist node_modules\.bin\vp.cmd (
  echo Installing project dependencies. This may take several minutes.
  call pnpm.cmd install --frozen-lockfile
  if errorlevel 1 goto failed
)
echo Keep your personal pairing URL private. Use Multiplayer in chat to invite teammates.
set "profile=%CD%\.t3\multiplayer-dev"
if exist "%CD%\.tinfinity-installed" set "profile=%CD%\..\profile"
call vp.cmd run dev --no-seed --home-dir "%profile%"
if not errorlevel 1 exit /b 0
:failed
echo T-Infinity could not start. Check the error above.
pause
exit /b 1
