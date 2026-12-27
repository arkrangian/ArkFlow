param([switch]$M4, [switch]$M3, [switch]$M2, [switch]$Acceptance,[switch]$InstallationOnly,[switch]$DropOnly,[switch]$ShellCheck)
$ErrorActionPreference='Stop'
$qa=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\sandbox\m1c'))
$evidence=Join-Path $qa 'evidence'
$dist=Join-Path $qa 'dist'
$setup=Join-Path $dist 'ArkFlow-Setup-v1.0.0-win-x64.exe'
$trialId=[Guid]::NewGuid().ToString('N')
$temp=[IO.Path]::GetTempPath()
$profilePath=Join-Path $temp "ArkFlow-M1C-$trialId"
$area=Join-Path $temp "ArkFlow-Install-ArkFlow-M1C-$trialId"
$installation=Join-Path $area 'ArkFlowApp'
$appPath=Join-Path $installation 'current\ArkFlow.exe'
$dataPath=Join-Path $qa "profiles\$trialId"
$pointer=Join-Path $profilePath 'bootstrap.json'
$db=Join-Path $dataPath 'Workspace\arkflow.sqlite3'
$registration='Software\Microsoft\Windows\CurrentVersion\Uninstall\ArkFlow'
if (!$DropOnly) {
    $expected=(Get-Content -Encoding Ascii -LiteralPath (Join-Path $dist 'SHA256SUMS.txt')).Substring(0,64)
    $stamp=Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $evidence 'velopack.json') | ConvertFrom-Json
}
if ($M2 -or $M3 -or $M4) {
    if (!$DropOnly -or $Acceptance -or $InstallationOnly -or $ShellCheck) { throw '드롭 시험만 실행할 수 있습니다.' }
    $stage=if ($M4) {'m4'} elseif ($M3) {'m3'} else {'m2'}
    $qa=Join-Path (Split-Path $qa -Parent) "$stage\diagnostic"
    # 다른 볼륨의 시험 데이터는 동일 ID의 전용 합성 경로로 한정한다.
    $evidence=Join-Path $qa 'evidence'
}
$report=[ordered]@{setup_sha256=$expected;admin=$false;isolated=$true;installation_count=0;removal_count=0}
function Assert-Trial($Value,[string]$Message) {if(!$Value){throw $Message}}
function Get-InstallOwner {
    $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registration)
    if(!$key){return ''}
    try {return $key.GetValue('InstallLocation','unknown')} finally {$key.Dispose()}
}
function Start-TrialProcess([string]$Path,[string]$Arguments) {
    $info=[Diagnostics.ProcessStartInfo]::new($Path,$Arguments)
    $info.UseShellExecute=$false
    $info.WorkingDirectory=Split-Path $Path -Parent
    $info.EnvironmentVariables['WEBVIEW2_USER_DATA_FOLDER']=Join-Path $profilePath 'WebView2'
    $info.EnvironmentVariables['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']='--disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'
    return [Diagnostics.Process]::Start($info)
}
function Invoke-TrialSetup([int]$ExpectedExit=0) {
    $owner=Get-InstallOwner
    Assert-Trial (!$owner -or $owner -eq $installation) '다른 설치가 등록되어 있습니다.'
    Assert-Trial ((Get-FileHash -LiteralPath $setup).Hash -eq $expected) '설치기 해시 불일치'
    $process=Start-TrialProcess $setup ('--sandbox "'+$profilePath+'"')
    try {
        Assert-Trial ($process.WaitForExit(180000)) '설치 대기 시간 초과'
        Assert-Trial ($process.ExitCode -eq $ExpectedExit) "설치 종료 코드 $($process.ExitCode)"
    } finally {$process.Dispose()}
    if ($ExpectedExit) {return}
    Assert-Trial ((Get-InstallOwner) -eq $installation) '설치 대상 불일치'
    $report.installation_count++
    Write-Output "Velopack 설치 $($report.installation_count) 완료"
    if($Acceptance -or $InstallationOnly) {
        python -I -B (Join-Path $PSScriptRoot 'check_install.py') $installation
        Assert-Trial ($LASTEXITCODE -eq 0) '설치본 검증 실패'
    }
}
function Remove-TrialInstallation {
    Assert-Trial ((Get-InstallOwner) -eq $installation) '시험 등록 경로 불일치'
    $updater=Join-Path $installation 'Update.exe'
    Assert-Trial ((Get-FileHash -LiteralPath $updater).Hash -eq $stamp.managed.'Update.exe') '제거기 무결성 오류'
    $info=[Diagnostics.ProcessStartInfo]::new($updater,('--uninstall --silent --log "' + (Join-Path $area 'uninstall.log') + '"'))
    $info.UseShellExecute=$false
    $info.WorkingDirectory=$area
    $info.EnvironmentVariables['TEMP']=$area
    $info.EnvironmentVariables['TMP']=$area
    $uninstall=[Diagnostics.Process]::Start($info)
    try {Assert-Trial ($uninstall.WaitForExit(60000) -and $uninstall.ExitCode -eq 0) '제거 실패'}
    finally {$uninstall.Dispose()}
    for ($i=0; $i -lt 120 -and (Test-Path -LiteralPath $installation); $i++){Start-Sleep -Milliseconds 100}
    Assert-Trial (!(Get-InstallOwner) -and !(Test-Path -LiteralPath $appPath)) '제거 후 등록 또는 실행 파일 잔존'
    $report.removal_count++
    Write-Output "Velopack 제거 $($report.removal_count) 완료"
}
function Remove-TrialFolder([string]$Path) {
    if (!(Test-Path -LiteralPath $Path)){return}
    $actual=(Resolve-Path -LiteralPath $Path).Path
    if ($actual -ne $Path -or $actual -notin @($profilePath,$area,$dataPath) -or !$actual.EndsWith($trialId) -or
        (Get-Item -Force -LiteralPath $Path).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {throw '합성 경로 불일치'}
    # 합성 경로의 연결 지점도 따라가지 않는다.
    $check=[Collections.Generic.Stack[string]]::new()
    $check.Push($actual)
    while ($check.Count) {
        foreach($d in [IO.Directory]::EnumerateDirectories($check.Pop())) {
            if ([IO.File]::GetAttributes($d).HasFlag([IO.FileAttributes]::ReparsePoint)) {throw '시험 폴더에 연결 지점이 남아 있습니다.'}
            $check.Push($d)
        }
    }
    for ($i=0;$i -lt 20;$i++) {
        try { Remove-Item -LiteralPath $actual -Recurse -Force -ErrorAction Stop; return }
        catch { if ($i -eq 19){throw}; Start-Sleep -Milliseconds 300 }
    }
}
Assert-Trial (!([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) '일반 사용자로 실행해 주세요.'
Assert-Trial (!(Get-InstallOwner)) '이미 설치된 제품이 있어 시험을 중단했습니다.'
foreach ($p in @($profilePath,$area,$dataPath)){Assert-Trial (!(Test-Path -LiteralPath $p)) '시험 경로 중복'}
$running=$null
try {
    foreach ($p in @($profilePath,$area,$dataPath)){[void][IO.Directory]::CreateDirectory($p)}
    if ($DropOnly) {
        $appPath=Join-Path $qa 'publish\ArkFlow.exe'
        . (Join-Path $PSScriptRoot 'accept.ps1')
    } else { Invoke-TrialSetup }
    if ($DropOnly) {
        if ($M2 -or $M3 -or $M4) {
            $report.Remove('setup_sha256')
            $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence 'drop.json') -Encoding utf8
        }
        return
    }
    if ($Acceptance -or $ShellCheck) {
        . (Join-Path $PSScriptRoot 'accept.ps1')
    } elseif (!$InstallationOnly) {
        Write-Output '임시 프로필 전용입니다. 기본 경로를 사용해 주세요. 창을 닫으면 이 시험에서 만든 자료와 시험 설치본을 정리합니다.'
        $running=Start-TrialProcess $appPath ('--sandbox "'+$profilePath+'"')
        $running.WaitForExit()
        Assert-Trial ($running.ExitCode -eq 0) '시험 앱 종료 오류'
    }
} finally {
    if ($running -and !$running.HasExited) {
        if ('NativePicker' -as [type]) {
            $popup=[NativePicker]::Dialog($running.Id)
            if($popup -ne [IntPtr]::Zero){[void][NativePicker]::PostMessage($popup,16,[IntPtr]::Zero,[IntPtr]::Zero); Start-Sleep -Milliseconds 400}
        }
        if (($M2 -or $M3 -or $M4) -and (Get-Command Find-WindowItem -ErrorAction Ignore)) {
            $cancel=Find-WindowItem 'CancelLocation'
            if ($cancel) { Invoke-UiButton $cancel; [void]$running.WaitForExit(3000) }
        }
        if (!$running.HasExited) { [void]$running.CloseMainWindow() }
        Assert-Trial ($running.WaitForExit(15000)) '시험 앱을 닫아 주세요.'
    }
    if ((Get-InstallOwner) -eq $installation) {Remove-TrialInstallation}
    foreach ($p in @($area,$profilePath,$dataPath)){Remove-TrialFolder $p}
    Write-Output '합성 설치·바로가기·데이터 정리 완료'
}
if ($Acceptance) {
    $report.cleaned=$true
    $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence 'install.json') -Encoding utf8
}

if ($ShellCheck) {
    Start-Sleep -Seconds 2
    Assert-Trial (!(Get-Pinned) -and !(Test-Path -LiteralPath $link) -and @(Get-TaskItems).Count -eq 0) '시험 고정·링크 정리 확인 실패'
    $report.remaining_pins=0
    $report.cleaned=$true
    $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $evidence 'shell.json') -Encoding utf8
}
