@echo off
chcp 65001 >/dev/null
cd /d "%~dp0"
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0electron\main.js"
