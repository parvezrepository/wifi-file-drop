@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title WiFi Drop - Windows Setup

:MENU
cls
echo ====================================================
echo   WiFi Drop - Instant Local File Share (Windows)
echo ====================================================
echo.
echo   [1] One-Click Setup (Auto-start + Firewall + Desktop Icon + Launch)
echo   [2] Just Start Server Now ^& Open Browser
echo   [3] Uninstall Auto-Start ^& Firewall Rule
echo   [4] Exit
echo.
set /p CHOICE="Choose an option (1-4): "

if "%CHOICE%"=="1" goto FULL_SETUP
if "%CHOICE%"=="2" goto START_NOW
if "%CHOICE%"=="3" goto UNINSTALL
if "%CHOICE%"=="4" exit /b 0
goto MENU

:CHECK_NODE
where node >nul 2>&1
if errorlevel 1 (
    echo.
    echo [!] Node.js is not installed on this PC.
    echo     Please install Node.js LTS ^(v20+^) from https://nodejs.org/
    echo     Opening download page...
    start "" "https://nodejs.org/"
    pause
    exit /b 1
)
if not exist "%~dp0node_modules" (
    echo.
    echo [*] Installing required packages ^(first time only^)...
    call npm install
    if errorlevel 1 (
        echo [!] npm install failed. Check your internet connection and try again.
        pause
        exit /b 1
    )
)
exit /b 0

:FULL_SETUP
call :CHECK_NODE
if errorlevel 1 goto MENU

echo.
echo [*] Creating silent auto-start entry in Windows Startup folder...
set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\WiFiDrop.vbs"
(
    echo Set WshShell = CreateObject^("WScript.Shell"^)
    echo WshShell.CurrentDirectory = "%~dp0"
    echo WshShell.Run "cmd /c node server.js", 0, False
) > "%STARTUP_VBS%"

echo [*] Creating Desktop shortcut ^(WiFi Drop.url^)...
set "DESKTOP_URL=%USERPROFILE%\Desktop\WiFi Drop.url"
(
    echo [InternetShortcut]
    echo URL=http://localhost:3000
    echo IconIndex=0
) > "%DESKTOP_URL%"

echo [*] Allowing port 3000 and Node.js through Windows Firewall ^(click Yes if UAC asks^)...
for /f "delims=" %%N in ('where node 2^>nul') do set "NODE_EXE=%%N"
if "%NODE_EXE%"=="" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
set "FW_PS1=%TEMP%\wifidrop-fw.ps1"
(
    echo $nodeExe = "%NODE_EXE%"
    echo Remove-NetFirewallRule -DisplayName "WiFi Drop 3000","WiFi Drop Node" -ErrorAction SilentlyContinue
    echo New-NetFirewallRule -DisplayName "WiFi Drop 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Any ^| Out-Null
    echo if ^(Test-Path $nodeExe^) { New-NetFirewallRule -DisplayName "WiFi Drop Node" -Direction Inbound -Program $nodeExe -Action Allow -Profile Any ^| Out-Null }
    echo Get-NetFirewallApplicationFilter -Program "*\node.exe" -ErrorAction SilentlyContinue ^| Get-NetFirewallRule ^| Where-Object { $_.Direction -eq "Inbound" -and $_.Action -eq "Block" } ^| Set-NetFirewallRule -Action Allow -Profile Any
) > "%FW_PS1%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); if ($isAdmin) { & '%FW_PS1%' } else { Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%FW_PS1%' -Verb RunAs -Wait }"
del /f /q "%FW_PS1%" >nul 2>&1

echo [*] Restarting WiFi Drop in the background...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
wscript.exe "%STARTUP_VBS%"
timeout /t 2 /nobreak >nul

echo [*] Opening http://localhost:3000 in your browser...
start "" "http://localhost:3000"
echo.
echo [OK] Setup complete!
for /f "delims=" %%U in ('node -e "import('./server.js').then(m => console.log('http://' + m.detectLanIp() + ':3000'))" 2^>nul') do echo      - Phone URL ^(same Wi-Fi^): %%U
echo      - WiFi Drop will now start automatically every time Windows boots.
echo      - Use the "WiFi Drop" icon on your Desktop anytime to open it ^& scan the QR code.
echo.
pause
goto MENU

:START_NOW
call :CHECK_NODE
if errorlevel 1 goto MENU
echo.
echo [*] Starting WiFi Drop and opening http://localhost:3000 ...
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
node server.js
pause
goto MENU

:UNINSTALL
echo.
echo [*] Removing Windows Startup entry and Desktop shortcut...
set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\WiFiDrop.vbs"
set "DESKTOP_URL=%USERPROFILE%\Desktop\WiFi Drop.url"
if exist "%STARTUP_VBS%" del /f /q "%STARTUP_VBS%"
if exist "%DESKTOP_URL%" del /f /q "%DESKTOP_URL%"

echo [*] Stopping background WiFi Drop server if running...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

echo [*] Removing Windows Firewall rules...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ps = 'Remove-NetFirewallRule -DisplayName \"WiFi Drop 3000\",\"WiFi Drop Node\" -ErrorAction SilentlyContinue'; $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); if ($isAdmin) { Invoke-Expression $ps } else { Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-Command',$ps -Verb RunAs -Wait }" >nul 2>&1

echo.
echo [OK] Auto-start and firewall rule removed.
echo.
pause
goto MENU
