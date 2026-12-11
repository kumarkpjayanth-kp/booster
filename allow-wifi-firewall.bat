@echo off
echo Adding Windows Firewall rule to allow your phone to connect to Booster on port 3456...
netsh advfirewall firewall delete rule name="Booster Local Hub (Port 3456)" >nul 2>&1
netsh advfirewall firewall add rule name="Booster Local Hub (Port 3456)" dir=in action=allow protocol=TCP localport=3456 profile=any
if %errorlevel% equ 0 (
  echo.
  echo SUCCESS! Port 3456 is now open for your phone on Wi-Fi.
) else (
  echo.
  echo Please right-click this file and choose "Run as administrator"!
)
pause
