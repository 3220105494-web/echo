@echo off
chcp 65001 >/dev/null
title 灵犀

set ECHO_SERVER_PORT=3466
set ECHOES_DIR_ROOT=%~dp0.claude\skills\echo\echoes
set ECHO_PYTHON=%~dp0.venv311\Scripts\python.exe
set ECHO_DISABLE_PET=1

echo.
echo   ==================================
echo         灵犀 - 桌面版启动中...
echo   ==================================
echo.

rem Kill any existing server on the port
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3466.*LISTENING" 2^>nul') do (
    taskkill /F /PID %%a 2>/dev/null
)

rem Start server hidden
start "" /B node "%~dp0server\chat-server.js"

rem Wait for server
:wait
timeout /t 1 /nobreak >/dev/null
curl -s -o nul http://localhost:3466/api/characters 2>/dev/null
if %errorlevel% neq 0 goto wait

rem Open in Chrome app mode (borderless window like a real app)
start "" chrome --app=http://localhost:3466/app --window-size=1000,700

echo.
echo   灵犀已启动！
echo.
