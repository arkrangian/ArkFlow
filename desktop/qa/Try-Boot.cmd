@echo off
setlocal
set "QA=%~dp0..\..\sandbox\m1a"
set "TEST_ROOT=%TEMP%\ArkFlow-M1A-%RANDOM%-%RANDOM%-%RANDOM%"
if not exist "%QA%\publish\ArkFlow.exe" exit /b 2
if exist "%TEST_ROOT%" exit /b 3
mkdir "%TEST_ROOT%" || exit /b 4
set "LOCALAPPDATA=%TEST_ROOT%"
set "WEBVIEW2_USER_DATA_FOLDER=%TEST_ROOT%\WebView2"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--disable-background-networking --disable-component-update --no-proxy-server"
start "" /wait "%QA%\publish\ArkFlow.exe" --sandbox "%TEST_ROOT%"
exit /b %ERRORLEVEL%
