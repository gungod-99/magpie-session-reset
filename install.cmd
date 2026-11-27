@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "installExit=%ERRORLEVEL%"
echo.
if not "%installExit%"=="0" echo Installation failed. See the error above.
pause
exit /b %installExit%
