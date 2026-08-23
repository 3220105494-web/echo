@echo off
chcp 65001 >nul
title Echo Chat

echo.
echo   ==================================
echo          Echo Chat - Starting...
echo   ==================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js not found. Install from https://nodejs.org
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [First run] Installing dependencies...
    call npm install
    echo.
)

set ECHO_SERVER_PORT=3466
set ECHOES_DIR_ROOT=%cd%\.claude\skills\echo\echoes
set ECHO_PYTHON=%cd%\.venv311\Scripts\python.exe
set ECHO_DISABLE_PET=1

echo Starting server...
start "" /b node server/chat-server.js
timeout /t 4 /nobreak >nul
start "" http://localhost:3466/app

echo.
echo ============================================
echo   Server running at http://localhost:3466/app
echo ============================================
echo.

:loop
timeout /t 300 /nobreak >nul
goto loop
