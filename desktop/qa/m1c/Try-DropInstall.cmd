@echo off
setlocal
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
if /i "%~1"=="--verify" goto accept
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0..\..\desktop\qa\m1c\trial.ps1"
exit /b %ERRORLEVEL%
:accept
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0..\..\desktop\qa\m1c\trial.ps1" -Acceptance
exit /b %ERRORLEVEL%
