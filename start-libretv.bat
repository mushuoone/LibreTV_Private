@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "APPPORT=8080"
set "APPURL=http://127.0.0.1:8080"

rem --- 未监听则后台启动（env 由 run-server.bat 统一提供）---
powershell -NoProfile -Command "if(-not (Get-NetTCPConnection -LocalPort %APPPORT% -State Listen -ErrorAction SilentlyContinue)){exit 1}else{exit 0}"
if errorlevel 1 wscript "%~dp0run-hidden.vbs"

rem --- 等就绪，最多 30 秒 ---
for /l %%i in (1,1,30) do (
  powershell -NoProfile -Command "if((Test-NetConnection -ComputerName 127.0.0.1 -Port %APPPORT% -InformationLevel Quiet -WarningAction SilentlyContinue)){exit 0}else{exit 1}" >nul 2>&1
  if !errorlevel! equ 0 goto :ready
  timeout /t 1 /nobreak >nul
)

:ready
start "" "%APPURL%"
exit /b 0