@echo off
title Echo Chat

echo.
echo   ==================================
echo             Echo Chat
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

echo Starting server...
start "" /b node server/chat-server.js
timeout /t 4 /nobreak >nul
start "" http://localhost:3456

echo.
echo ============================================
echo   Server running at http://localhost:3456
echo   Press Ctrl+C or close this window to stop
echo ============================================
echo.

:loop
timeout /t 300 /nobreak >nul
goto loop
