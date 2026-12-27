@echo off
setlocal EnableExtensions DisableDelayedExpansion
if not exist "%~dp0publish\ArkFlow.exe" exit /b 2
if not exist "%~dp0publish\wwwroot\index.html" exit /b 2
set "PROFILE=%~dp0profiles\%RANDOM%-%RANDOM%-%RANDOM%"
if exist "%PROFILE%" exit /b 3
mkdir "%PROFILE%" || exit /b 1
echo [ArkFlow] M4 isolated workspace
echo Settings - Local Tool - "%~dp0fixtures"
set "LOCALAPPDATA=%PROFILE%"
set "WEBVIEW2_USER_DATA_FOLDER=%PROFILE%\WebView2"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--disable-background-networking --disable-component-update --no-first-run --disable-sync --no-proxy-server"
"%~dp0publish\ArkFlow.exe" --sandbox "%PROFILE%"
endlocal & exit /b %ERRORLEVEL%
