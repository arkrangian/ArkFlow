@echo off
setlocal
set "PROFILE=%~dp0profiles\%RANDOM%-%RANDOM%-%RANDOM%"
mkdir "%PROFILE%" || exit /b 1
set "LOCALAPPDATA=%PROFILE%"
set "WEBVIEW2_USER_DATA_FOLDER=%PROFILE%\WebView2"
set "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--disable-background-networking --disable-component-update --no-first-run --disable-sync"
"%~dp0publish\ArkFlow.exe" --sandbox "%PROFILE%"
endlocal
