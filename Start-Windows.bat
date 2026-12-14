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
powershell -NoProfile -Command "if ((Get-NetFirewallRule -DisplayName 'WiFi Drop %PORT_NUM%' -ErrorAction SilentlyContinue) -and (Get-NetFirewallRule -DisplayName 'WiFi Drop Node' -ErrorAction SilentlyContinue)) { exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
    echo [*] Allowing port %PORT_NUM% and Node.js in Windows Firewall ^(click Yes if prompted^)...
    set "FW_PS1=%TEMP%\wifidrop-fw.ps1"
    (
        echo $nodeExe = "%NODE_EXE%"
        echo Remove-NetFirewallRule -DisplayName "WiFi Drop %PORT_NUM%","WiFi Drop Node" -ErrorAction SilentlyContinue
        echo New-NetFirewallRule -DisplayName "WiFi Drop %PORT_NUM%" -Direction Inbound -Protocol TCP -LocalPort %PORT_NUM% -Action Allow -Profile Any ^| Out-Null
        echo if ^(Test-Path $nodeExe^) { New-NetFirewallRule -DisplayName "WiFi Drop Node" -Direction Inbound -Program $nodeExe -Action Allow -Profile Any ^| Out-Null }
        echo Get-NetFirewallApplicationFilter -Program "*\node.exe" -ErrorAction SilentlyContinue ^| Get-NetFirewallRule ^| Where-Object { $_.Direction -eq "Inbound" -and $_.Action -eq "Block" } ^| Set-NetFirewallRule -Action Allow -Profile Any
    ) > "%FW_PS1%"
    powershell -NoProfile -ExecutionPolicy Bypass -Command "$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); if ($isAdmin) { & '%FW_PS1%' } else { Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%FW_PS1%' -Verb RunAs -Wait }"
    del /f /q "%FW_PS1%" >nul 2>&1
)

:: 4. If already running on this port with latest server, open browser; otherwise restart & open
powershell -NoProfile -Command "try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:%PORT_NUM%/api/info' -TimeoutSec 1; if ($r.url -and ($null -ne $r.candidates)) { exit 0 } } catch {}; exit 1" >nul 2>&1
if not errorlevel 1 (
    echo [*] WiFi Drop is already running! Opening http://localhost:%PORT_NUM% ...
    start "" "http://localhost:%PORT_NUM%"
    exit /b 0
)

powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

echo [*] Launching WiFi Drop on port %PORT_NUM% and opening browser...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%PORT_NUM%"
node server.js --port %PORT_NUM%
if errorlevel 1 pause
