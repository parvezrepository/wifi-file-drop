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
:: 3. Ensure Windows Firewall allows LAN devices to connect (only asks UAC once if rule missing)
netsh advfirewall firewall show rule name="WiFi Drop %PORT_NUM%" >nul 2>&1
if errorlevel 1 (
    echo [*] Allowing port %PORT_NUM% in Windows Firewall (click Yes if prompted)...
    netsh advfirewall firewall add rule name="WiFi Drop %PORT_NUM%" dir=in action=allow protocol=TCP localport=%PORT_NUM% >nul 2>&1
    if errorlevel 1 (
        powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process netsh -ArgumentList 'advfirewall firewall add rule name=\"WiFi Drop %PORT_NUM%\" dir=in action=allow protocol=TCP localport=%PORT_NUM%' -Verb RunAs -Wait" >nul 2>&1
    )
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
