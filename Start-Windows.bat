@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title WiFi Drop - Instant Start

set "PORT_NUM=%PORT%"
if "%PORT_NUM%"=="" set "PORT_NUM=3000"

echo ====================================================
echo   WiFi Drop - Starting...
echo ====================================================

:: 1. Ensure Node.js is installed (auto-install via winget if missing)
where node >nul 2>&1
if errorlevel 1 (
    if exist "C:\Program Files\nodejs\node.exe" (
        set "PATH=C:\Program Files\nodejs;%PATH%"
    )
)

where node >nul 2>&1
if errorlevel 1 (
    echo [*] Node.js not found. Attempting automatic install via winget...
    where winget >nul 2>&1
    if not errorlevel 1 (
        winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
        if exist "C:\Program Files\nodejs\node.exe" (
            set "PATH=C:\Program Files\nodejs;%PATH%"
        )
    )
)

where node >nul 2>&1
if errorlevel 1 (
    echo [!] Could not auto-install Node.js.
    echo     Opening https://nodejs.org/ — install Node.js LTS then double-click Start-Windows.bat again.
    start "" "https://nodejs.org/"
    pause
    exit /b 1
)

:: 2. Ensure npm dependencies are installed
if not exist "%~dp0node_modules\express" goto INSTALL_DEPS
if not exist "%~dp0node_modules\ws" goto INSTALL_DEPS
if not exist "%~dp0node_modules\qrcode" goto INSTALL_DEPS
goto CHECK_FIREWALL

:INSTALL_DEPS
echo [*] Installing required packages (first time only)...
call npm install
if errorlevel 1 (
    echo [!] npm install failed. Check your internet connection and try again.
    pause
    exit /b 1
)

:CHECK_FIREWALL
:: 3. Ensure Windows Firewall allows port and node.exe on ANY network profile (only prompts UAC if missing)
for /f "delims=" %%N in ('where node 2^>nul') do set "NODE_EXE=%%N"
if "%NODE_EXE%"=="" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
netsh advfirewall firewall show rule name="WiFi Drop Node" >nul 2>&1
if errorlevel 1 (
    echo [*] Allowing port %PORT_NUM% and Node.js in Windows Firewall ^(click Yes if prompted^)...
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
      "$cmds = \"netsh advfirewall firewall delete rule name='WiFi Drop %PORT_NUM%' >nul 2>&1; netsh advfirewall firewall add rule name='WiFi Drop %PORT_NUM%' dir=in action=allow protocol=TCP localport=%PORT_NUM% profile=any; netsh advfirewall firewall delete rule name='WiFi Drop Node' >nul 2>&1; netsh advfirewall firewall add rule name='WiFi Drop Node' dir=in action=allow program='%NODE_EXE%' profile=any; powershell -NoProfile -Command 'Get-NetFirewallApplicationFilter -Program ''*\node.exe'' -ErrorAction SilentlyContinue | Get-NetFirewallRule | Where-Object { `$_.Direction -eq ''Inbound'' -and `$_.Action -eq ''Block'' } | Set-NetFirewallRule -Action Allow -Profile Any'\"; " ^
      "$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); " ^
      "if ($isAdmin) { cmd /c $cmds } else { Start-Process cmd -ArgumentList '/c', $cmds -Verb RunAs -Wait }" >nul 2>&1
)

:: 4. If already running on this port, just open the browser; otherwise start server + open browser
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT_NUM%/api/info' -TimeoutSec 1; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1" >nul 2>&1
if not errorlevel 1 (
    echo [*] WiFi Drop is already running! Opening http://localhost:%PORT_NUM% ...
    start "" "http://localhost:%PORT_NUM%"
    exit /b 0
)

echo [*] Launching WiFi Drop on port %PORT_NUM% and opening browser...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%PORT_NUM%"
node server.js --port %PORT_NUM%
if errorlevel 1 pause
