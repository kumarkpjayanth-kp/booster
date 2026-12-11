@echo off
cd /d "%~dp0"
echo Starting Booster Local Personal Hub...
start "" http://localhost:3456
node server.js
pause
