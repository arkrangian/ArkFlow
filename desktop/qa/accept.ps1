param([switch]$M4, [switch]$M3, [switch]$M2, [switch]$M1B, [switch]$M1C)
# 실제 게시 폴더와 새 합성 사용자별 루트를 사용한다.
$ErrorActionPreference = 'Stop'
$qa = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\sandbox\m1a'))
if ($M1B) { $qa = Join-Path (Split-Path $qa -Parent) 'm1b' }
if ($M1C) { $qa = Join-Path (Split-Path $qa -Parent) 'm1c' }
if ($M2) { $qa = Join-Path (Split-Path $qa -Parent) 'm2\diagnostic' }
if ($M3) { $qa = Join-Path (Split-Path $qa -Parent) 'm3\diagnostic' }
if ($M4) { $qa = Join-Path (Split-Path $qa -Parent) 'm4\diagnostic' }
$publish = Join-Path $qa 'publish'
$evidence = Join-Path $qa 'evidence'
[void][IO.Directory]::CreateDirectory($evidence)
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WindowCheck {
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int X,Y,R,B; }
}
"@

function Save-DiagnosticWindow([IntPtr] $Window, [string] $Name) {
    $rect = [WindowCheck+Rect]::new()
    if (![WindowCheck]::GetWindowRect($Window,[ref]$rect)) {throw '창 크기 확인 실패'}
    $picture = [Drawing.Bitmap]::new(($rect.R-$rect.X),($rect.B-$rect.Y))
    $graphics = [Drawing.Graphics]::FromImage($picture)
    $dc = $graphics.GetHdc()
    try {
        if (![WindowCheck]::PrintWindow($Window,$dc,2)) {throw '창 캡처 실패'}
    } finally {
        $graphics.ReleaseHdc($dc)
        $graphics.Dispose()
    }
    try { $picture.Save((Join-Path $evidence $Name),[Drawing.Imaging.ImageFormat]::Png) }
    finally { $picture.Dispose() }
}

function Start-DiagnosticProcess([string] $Folder, [string] $Data) {
    $config = [Diagnostics.ProcessStartInfo]::new((Join-Path $Folder 'ArkFlow.exe'))
    $config.UseShellExecute = $false
    $config.Arguments = '--sandbox "' + $Data + '"'
    $config.WorkingDirectory = $Folder
    $config.EnvironmentVariables['LOCALAPPDATA'] = $Data
    $config.EnvironmentVariables['WEBVIEW2_USER_DATA_FOLDER'] = Join-Path $Data 'WebView2'
    $config.EnvironmentVariables['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = '--disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'
    return [Diagnostics.Process]::Start($config)
}

function Get-DiagnosticChildren([int] $OwnerId) {
    Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$OwnerId AND Name='python.exe'"
}

function Invoke-BootCase([int] $Round, [string] $Folder, [bool] $Unavailable) {
    $data = Join-Path ([IO.Path]::GetTempPath()) ('ArkFlow-M1A-' + [Guid]::NewGuid().ToString('N'))
    if (Test-Path -LiteralPath $data) {throw '비어 있지 않은 프로필입니다.'}
    [void][IO.Directory]::CreateDirectory($data)
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-DiagnosticProcess $Folder $data
    $server = $null
    $second = $null
    try {
        $expected = if ($Unavailable) {'ArkFlow · WebView2 설치 필요'} else {'ArkFlow · 연결 완료'}
        do {
            Start-Sleep -Milliseconds 80
            $app.Refresh()
            if ($app.HasExited) { throw "조기 종료 $($app.ExitCode)" }
        } until ($app.MainWindowTitle -eq $expected -or $watch.Elapsed.TotalSeconds -gt 25)
        $elapsed = $watch.ElapsedMilliseconds
        if ($app.MainWindowTitle -ne $expected) {throw "진단 실패 $($app.MainWindowTitle)"}
        $children = @(Get-DiagnosticChildren $app.Id)
        $facts = [ordered]@{round=$Round; state=$app.MainWindowTitle; elapsed_ms=$elapsed; new_profile=$true; initial_servers=$children.Count}
        if ($Unavailable) {
            if ($children.Count -ne 0) {throw '안내 전용 기동에 서버가 생성됨'}
            Save-DiagnosticWindow $app.MainWindowHandle 'runtime-guide.png'
        } else {
            if ($children.Count -ne 1) {throw '서버 개수 오류'}
            $child = $children[0]
            if ($child.ExecutablePath -ne (Join-Path $Folder 'runtime\python.exe') -or
                !$child.CommandLine.Contains($data) -or $child.CommandLine -match 'nonce|token') {
                throw '기동 대상 또는 인자 오류'
            }
            $server = Get-Process -Id $child.ProcessId
            $null = $server.Handle
            if (!(Test-Path -LiteralPath (Join-Path $data 'Workspace\arkflow.sqlite3')) -or
                !(Test-Path -LiteralPath (Join-Path $data 'WebView2'))) {throw '합성 프로필 누락'}
            if (Test-Path -LiteralPath (Join-Path $data 'ArkFlow')) {throw '기본 경로 대체 발생'}
            $facts['isolated_root'] = $true
            if ($Round -eq 1) {
                $handle = $app.MainWindowHandle
                Start-Sleep -Milliseconds 400
                Save-DiagnosticWindow $handle 'desktop-ready.png'
                [void][WindowCheck]::ShowWindowAsync($handle,6)
                Start-Sleep -Milliseconds 300
                if (![WindowCheck]::IsIconic($handle)) {throw '최소화 실패'}
                $second = Start-DiagnosticProcess $Folder $data
                if (!$second.WaitForExit(6000) -or $second.ExitCode -ne 0) {throw '중복 실행 처리 실패'}
                Start-Sleep -Milliseconds 300
                $app.Refresh()
                if ([WindowCheck]::IsIconic($handle) -or $app.MainWindowHandle -ne $handle -or
                    @(Get-DiagnosticChildren $app.Id).Count -ne 1 -or $server.HasExited) {
                    throw '기존 창 복원 또는 서버 유지 실패'
                }
                $facts['restored_existing_window'] = $true
            }
        }
        $watch.Restart()
        if ($Round -eq 3) {
            $app.Kill()
            $facts['termination'] = 'parent-kill'
        } else {
            if (!$app.CloseMainWindow()) {throw '정상 종료 요청 실패'}
            $facts['termination'] = if ($Unavailable) {'guide-close'} else {'stdin-eof'}
        }
        if (!$app.WaitForExit(5000)) {throw '앱 종료 시간 초과'}
        if ($server) {
            if (!$server.WaitForExit(2000)) {throw '서버 잔존'}
            if ($Round -ne 3 -and $server.ExitCode -ne 0) {throw "서버 정상 종료 실패 $($server.ExitCode)"}
            $facts['server_exit_code']=$server.ExitCode
        }
        $facts['shutdown_ms']=$watch.ElapsedMilliseconds
        $facts['remaining_servers']=@(Get-DiagnosticChildren $app.Id).Count
        if ($facts.remaining_servers -ne 0) {throw '서버 정리 실패'}
        return [pscustomobject]$facts
    } finally {
        foreach ($childProcess in @($second,$app,$server)) {
            if ($null -ne $childProcess) {
                if (!$childProcess.HasExited) { $childProcess.Kill(); [void]$childProcess.WaitForExit(3000) }
                $childProcess.Dispose()
            }
        }
    }
}

$results = @(foreach ($n in 1..3) {Invoke-BootCase $n $publish $false})
# 설치된 런타임은 그대로 두고 로더가 없는 복제본만 사용한다.
$clone = Join-Path ([IO.Path]::GetTempPath()) ('ArkFlow-M1A-Loader-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($clone)
Get-ChildItem -LiteralPath $publish -File | Where-Object Name -ne 'WebView2Loader.dll' |
    Copy-Item -Destination $clone
$results += Invoke-BootCase 4 $clone $true
$results | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidence 'desktop.json') -Encoding utf8
$results | Format-List
