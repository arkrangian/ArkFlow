# 별도 선택 시험. 기존 선택 항목이나 사용자의 다른 바로가기는 변경하지 않는다.
Add-Type -AssemblyName System.Windows.Forms
function Invoke-ShellClick($Item, [switch]$Right) {
    $rect=$Item.Current.BoundingRectangle
    $x=[int]($rect.Left+[Math]::Min(44,$rect.Width/2))
    $y=[int]($rect.Top+$rect.Height/2)
    $at=$uia::FromPoint([Windows.Point]::new($x,$y))
    Assert-Trial ($at.Current.ProcessId -eq $Item.Current.ProcessId -and $rect.Width -gt 4) '시험 창 위치 변경'
    [void][WindowCheck]::SetCursorPos($x,$y)
    Start-Sleep -Milliseconds 220
    Assert-Trial (([System.Windows.Forms.Cursor]::Position.X -eq $x) -and ([System.Windows.Forms.Cursor]::Position.Y -eq $y)) "포인터 위치"

    $key=if($Right){8}else{2}
    [WindowCheck]::mouse_event($key,0,0,0,[IntPtr]::Zero)
    Start-Sleep -Milliseconds 120
    [WindowCheck]::mouse_event($key*2,0,0,0,[IntPtr]::Zero)
    Start-Sleep -Milliseconds 850
}

function Set-PinMenu([switch]$Remove) {
    [void][WindowCheck]::SetCursorPos(2,2)
    Start-Sleep -Milliseconds 1200
    $icons=@(Get-TaskItems)
    Assert-Trial ($icons.Count -eq 1 -and (Test-OwnLink $link)) '작업 표시줄 대상 불일치'
    Invoke-ShellClick $icons[0] -Right
    $focus=$uia::FocusedElement
    $match=if($Remove){'작업 표시줄에서 (고정 )?(제거|해제|분리)|Unpin from taskbar'}else{'작업 표시줄에 고정|^Pin to taskbar'}
    $proc=(Get-Process -Id $focus.Current.ProcessId).Name

    $it=$focus
    for($i=0;$i -lt 7 -and $it -and $it.Current.ProcessId -eq $focus.Current.ProcessId;$i++){
        $opts=@($it.FindAll($desc,[Windows.Automation.Condition]::TrueCondition) | Where-Object {$_.Current.Name -match '작업 표시줄|taskbar|^ArkFlow' -and !$_.Current.IsOffscreen})

        $act=@($opts | Where-Object {$_.Current.Name -match $match})
        if ($act.Count -ge 1 -and $proc -in @('explorer','ShellExperienceHost','ShellHost','StartMenuExperienceHost','ShellAppRuntime','ShellExperienceHostBroker') -and ($opts|Where-Object {$_.Current.Name -eq $name})) {
            $selected=$act[0]
            Invoke-UiButton $selected
            Start-Sleep -Milliseconds 1300
            return
        }
        $it=[Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($it)
    }
    throw '작업 표시줄 메뉴 미확인'
}

$path=Assert-TrialLink 'Programs'
$shell=New-Object -ComObject Shell.Application
$ws=New-Object -ComObject WScript.Shell
$pins=Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
$programs=[Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
$name='ArkFlow M1C '+$trialId.Substring(0,8)
$link=Join-Path $programs ($name+'.lnk')
function Get-Pinned {
    foreach ($file in Get-ChildItem -LiteralPath $pins -Filter '*.lnk') {
        if ($file.Name -like 'ArkFlow*' -or $ws.CreateShortcut($file.FullName).TargetPath -like '*\ArkFlow.exe') {return $file.FullName}
    }
}
function Test-OwnLink([string]$File) {
    if (!$File -or !(Test-Path -LiteralPath $File)) {return $false}
    $item=$ws.CreateShortcut($File)
    return ($item.TargetPath -eq $appPath -and $item.Arguments -eq ('--sandbox "'+$profilePath+'"'))
}
function Get-StartItem {
    $apps=$shell.NameSpace('shell:AppsFolder')
    foreach ($it in $apps.Items()) {if ($it.Name -eq $name -and $it.Path -eq 'ArkFlow.Desktop'){return $it}}
}
function Wait-Host {
    $script:running=Wait-Trial {Get-Process -Name ArkFlow -ErrorAction SilentlyContinue | Where-Object Path -eq $appPath} '실행창' 12
    Wait-Ready
    Assert-Trial (@(Get-TaskItems).Count -eq 1) '작업 표시줄 단일 아이콘'
    Start-Sleep -Milliseconds 750
}
Assert-Trial (!(Get-Pinned) -and @(Get-TaskItems).Count -eq 0 -and !(Test-Path -LiteralPath $link)) '기존 사용자 항목이 있습니다.'
Assert-Trial (!$shell.NameSpace('shell:AppsFolder').ParseName('ArkFlow.Desktop')) '기존 앱이 있습니다.'
[IO.File]::WriteAllText($pointer,(@{data_root=$dataPath} | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
[IO.File]::Copy($path,$link,$false)
try {
    Assert-Trial (Test-OwnLink $link) '프로필 확인 실패'
    Start-Sleep -Seconds 3
    $it=Get-StartItem
    if (!$it) {
        foreach ($it0 in $shell.NameSpace('shell:AppsFolder').Items()) {
            if($it0.Name -like 'ArkFlow*'){Write-Output "시작 메뉴 $($it0.Name) / $($it0.Path -eq 'ArkFlow.Desktop')"}
        }
        $it=Wait-Trial {Get-StartItem} '시작 메뉴 등록' 14
    }
    Assert-Trial (Test-OwnLink $link) '실행 전 확인 실패'
    [void][Diagnostics.Process]::Start((Join-Path $env:WINDIR 'explorer.exe'),'shell:AppsFolder\ArkFlow.Desktop')
    Wait-Host
    $report.start_menu_icons=1
    Write-Output '시작 메뉴 앱 ID 기동 통과'
    $cursor=[System.Windows.Forms.Cursor]::Position
    try {
        Assert-Trial ($running.CloseMainWindow() -and $running.WaitForExit(12000)) '바로가기 정상 종료'
        Start-Sleep -Milliseconds 1000
        Assert-Trial (!(Get-Pinned) -and @(Get-TaskItems).Count -eq 0) '고정 전 확인'
        $running=Start-TrialLink 'Programs'
        Wait-Ready
        Set-PinMenu
        $pin=Wait-Trial {Get-Pinned} '고정 링크' 5
        Assert-Trial (Test-OwnLink $pin) '고정 인자 누락'
        Assert-Trial ($running.CloseMainWindow() -and $running.WaitForExit(12000)) '고정 후 정상 종료'
        Start-Sleep -Milliseconds 1200
        $icons=@(Get-TaskItems)
        Assert-Trial ($icons.Count -eq 1 -and (Test-OwnLink $pin)) '작업 표시줄 아이콘 개수'
        Invoke-ShellClick $icons[0]
        Wait-Host
        $report.pin_icons=1
        Write-Output '고정 아이콘으로 실제 시험 앱 기동 통과'
        Assert-Trial ($running.CloseMainWindow() -and $running.WaitForExit(12000)) '고정 실행 종료'
        Start-Sleep -Milliseconds 950
    } finally {
        try {
            $ourPin=Get-Pinned
            if($ourPin -and $ws.CreateShortcut($ourPin).TargetPath -eq $appPath){
                try {Set-PinMenu -Remove} catch {
                    # 제거기도 자기 설치 대상의 고정 링크를 정리한다. 제거 후 링크와 셸을 다시 확인한다.
                    Write-Output '설치 제거 후 고정 항목 정리 검증'
                    $report.unpin_after_removal=$true
                }
                $report.unpinned=!(Get-Pinned)
            }
        } finally {
            [System.Windows.Forms.Cursor]::Position=$cursor
        }
    }
} finally {
    if (Test-OwnLink $link) {Remove-Item -LiteralPath $link -Force}
}
