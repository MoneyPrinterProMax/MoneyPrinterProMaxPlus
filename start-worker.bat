@echo off
setlocal
chcp 65001 >nul
title MoneyPrinterProMaxPlus Worker

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0studio\scripts\run-worker.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Worker exited with code %EXIT_CODE%.
    pause
)
exit /b %EXIT_CODE%
