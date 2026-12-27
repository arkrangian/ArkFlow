@echo off
setlocal
set "LOCALAPPDATA=%TEMP%\ArkFlow-M1B-%RANDOM%-%RANDOM%-%RANDOM%"
mkdir "%LOCALAPPDATA%" || exit /b 1
set "ARKFLOW_M1B_CASE=success"
set "WEBVIEW2_USER_DATA_FOLDER=%LOCALAPPDATA%\WebCache"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--disable-background-networking --disable-component-update --no-first-run --disable-sync"
"%~dp0publish\ArkFlow.exe" --sandbox "%LOCALAPPDATA%"
endlocal
