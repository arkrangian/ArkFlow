# 게시한 호스트의 WPF 버튼은 별도 시험 프로세스가 실제 UI Automation으로 누른다.
param([switch]$M4, [switch]$M3, [switch]$M2, [switch]$EntryPoint,[switch]$M1C,[string[]]$Cases=@('success','reject','failclosed','timeout','cpu','memory','invalid','stop','crash','recover'))
$ErrorActionPreference = 'Stop'
$qa=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\sandbox\m1b'))
if ($M1C) { $qa = Join-Path (Split-Path $qa -Parent) 'm1c\regression' }
if ($M2) { $qa = Join-Path (Split-Path $qa -Parent) 'm2\isolation' }
if ($M3) { $qa = Join-Path (Split-Path $qa -Parent) 'm3\isolation' }
if ($M4) { $qa = Join-Path (Split-Path $qa -Parent) 'm4\isolation' }
$publish = Join-Path $qa 'publish'
$evidence=Join-Path $qa 'evidence'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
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
    $config.EnvironmentVariables['ARKFLOW_M1B_CASE'] = $mode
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


function Get-TrialButton([int]$OwnerId,[string]$Id) {
    $filter=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty,$OwnerId)
    $byId=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,$Id)
    $windows=[Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$filter)
    foreach ($top in $windows) {
        if ($top.Current.ClassName -notin @('Window','ApprovalDialog')) { continue }
        $item=$top.FindFirst([Windows.Automation.TreeScope]::Descendants,$byId)
        if ($null -ne $item) {
            $panel=$item
            while ($null -ne $panel -and $panel.Current.ControlType -ne [Windows.Automation.ControlType]::Window) {
                $panel=[Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($panel)
            }
            if (!$panel -or $panel.Current.ProcessId -ne $OwnerId -or $panel.Current.NativeWindowHandle -eq 0) { throw '검토 창 식별 실패' }
            return @{window=$panel;button=$item}
        }
    }
}
function Invoke-TrialClick($Control) {
    $Control.button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Assert-Result([bool] $Pass,[string]$Name) {
    if (!$Pass) { throw "$mode $Name" }
}
if ($EntryPoint) {
    $mode='entry'
    $entry=Join-Path $qa 'Try-Isolation.cmd'
    $wrapper=Start-Process -FilePath $env:ComSpec -WorkingDirectory $qa -WindowStyle Hidden -ArgumentList '/d','/c','Try-Isolation.cmd' -PassThru
    $app=$null
    try {
        $watch=[Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Milliseconds 220
            $child=Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$($wrapper.Id) AND Name='ArkFlow.exe'"
        } until ($child -or $watch.Elapsed.TotalSeconds -gt 10)
        Assert-Result ($child.ExecutablePath -eq (Join-Path $publish 'ArkFlow.exe')) '게시 EXE 경로 오류'
        $found=$child.CommandLine -match '--sandbox "([^"]+)"'
        Assert-Result $found '합성 프로필 인자 오류'
        $folder=[IO.DirectoryInfo]::new($Matches[1])
        Assert-Result ($folder.Parent.FullName -eq [IO.Path]::GetTempPath().TrimEnd('\') -and $folder.Name -like 'ArkFlow-M1B-*' -and !$folder.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) '임시 프로필 범위 오류'
        $app=Get-Process -Id $child.ProcessId
        $started=$false
        do {
            Start-Sleep -Milliseconds 220
            $app.Refresh()
            if (!$started) {
                $btn=Get-TrialButton $app.Id 'ApproveRun'
                if ($btn) { Invoke-TrialClick $btn; $started=$true }
            }
            $report=Get-ChildItem -LiteralPath $folder.FullName -Filter 'trial-*.json' | Select-Object -First 1
        } until ($report -or $watch.Elapsed.TotalSeconds -gt 95 -or $app.HasExited)
        Assert-Result ($started -and $null -ne $report) '실행 보고서 누락'
        $result=Get-Content -LiteralPath $report.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-Result ($result.state -eq 'success' -and $result.results.values[0] -eq 17 -and $result.results.values[1] -eq 29) '입력 결과'
        [void]$app.CloseMainWindow()
        Assert-Result ($app.WaitForExit(8000) -and $wrapper.WaitForExit(3000)) '종료 오류'
        Assert-Result (@(Get-DiagnosticChildren $app.Id).Count -eq 0) '남은 프로세스'
        [ordered]@{entry='Try-Isolation.cmd'; synthetic_temp=$true; state=$result.state; approval=$started; residual=0; elapsed_ms=$watch.ElapsedMilliseconds; hash=(Get-FileHash -LiteralPath $entry).Hash} | ConvertTo-Json | Set-Content -Encoding utf8 -LiteralPath (Join-Path $evidence 'entry.json')
        Write-Output 'Try-Isolation.cmd PASS'
    } finally {
        if ($app -and !$app.HasExited) { $app.Kill(); [void]$app.WaitForExit(3000) }
        if (!$wrapper.HasExited) { $wrapper.Kill() }
        $wrapper.Dispose()
    }
    return
}
$root=Join-Path ([IO.Path]::GetTempPath()) ('ArkFlow-M1B-'+[Guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $root) { throw '프로필 중복' }
[void][IO.Directory]::CreateDirectory($root)
$results=@()
foreach ($mode in $Cases) {
    $old=@(Get-ChildItem -LiteralPath $root -Filter 'trial-*.json' | ForEach-Object Name)
    $watch=[Diagnostics.Stopwatch]::StartNew()
    $app=Start-DiagnosticProcess $publish $root
    $approved=$false
    $invoked=$false
    $halt=$false
    $cancelFocus=$false
    $checked=0
    $before=0
    try {
        while ($true) {
            Start-Sleep -Milliseconds 140
            $app.Refresh()
            $report=Get-ChildItem -LiteralPath $root -Filter 'trial-*.json' | Where-Object { $_.Name -notin $old } | Select-Object -First 1
            if ($report) {
                $facts=Get-Content -Raw -Encoding utf8 -LiteralPath $report.FullName | ConvertFrom-Json
                if ($facts.state -eq 'error') { $facts | ConvertTo-Json -Depth 4; throw '실행 오류' }
                break
            }
            if ($app.HasExited -or $watch.Elapsed.TotalSeconds -gt 105 -or $app.MainWindowTitle -match '필요') {
                throw "결과 없음 $($app.MainWindowTitle) $mode $($app.ExitCode)"
            }
            if (!$invoked -and $mode -ne 'recover') {
                $button=Get-TrialButton $app.Id 'ApproveRun'
                if (!$button) { continue }
                $cancel=Get-TrialButton $app.Id 'CancelRun'
                if (!$cancel -or !$cancel.button.Current.HasKeyboardFocus) { continue }
                $cancelFocus=$cancel.button.Current.HasKeyboardFocus
                Assert-Result $cancelFocus '취소 기본 포커스 오류'
                $children=@(Get-DiagnosticChildren $app.Id)
                $before=$children.Count
                Assert-Result ($before -eq 1 -and $children[0].ExecutablePath -eq (Join-Path $publish 'runtime\python.exe')) '승인 전 분석 프로세스'
                $base=Join-Path $root 'Workspace\projects'
                $stage=@(Get-ChildItem -Path (Join-Path $base '*\.internal\staging\*') -Directory)
                Assert-Result ($stage.Count -eq 1) '예약 개수'
                if ($mode -eq 'success') { Save-DiagnosticWindow ([IntPtr]$button.window.Current.NativeWindowHandle) 'approval.png' }
                if ($mode -eq 'failclosed') {
                    [IO.File]::WriteAllText((Join-Path $stage[0].FullName 'work'),'합성 격리 실패 조건')
                }
                if ($mode -eq 'reject') { Invoke-TrialClick $cancel }
                else { Invoke-TrialClick $button; $approved=$true }
                $invoked=$true
            }
            if ($approved -and !$halt -and $mode -in @('stop','crash')) {
                $button=Get-TrialButton $app.Id 'StopRun'
                if (!$button) {continue}
                $children=@(Get-DiagnosticChildren $app.Id)
                if ($children.Count -ne 2) {continue}
                $task=@($children | Where-Object {$_.ExecutablePath -and $_.ExecutablePath.StartsWith((Join-Path $root 'Analysis\'),[StringComparison]::OrdinalIgnoreCase)})
                # 일시 중지 상태에서 경로가 아직 조회되지 않으면 재개 후 다시 관측한다.
                if ($task.Count -ne 1) {continue}
                $checked=$task[0].ProcessId
                $journal=Get-ChildItem -Path (Join-Path $base '*\.internal\executions\*\isolation.json') -File | Select-Object -First 1
                if (!$journal) {continue}
                $state=Get-Content -Raw -LiteralPath (Join-Path $journal.DirectoryName 'state.json') | ConvertFrom-Json
                if ($state.state -ne 'running') {continue}
                Start-Sleep -Milliseconds 420
                if ($mode -eq 'crash') {
                    $ownerInfo=Get-Content -Encoding utf8 -Raw -LiteralPath $journal.FullName | ConvertFrom-Json
                    $envDir=Join-Path $root ('Analysis\environments\'+$ownerInfo.EnvironmentHash)
                    $sid=$ownerInfo.Package
                    Assert-Result ((Get-Acl -LiteralPath $envDir).Sddl.Contains($sid)) '복구 전 권한 증빙 오류'
                    $app.Kill()
                    [void]$app.WaitForExit(5000)
                    # 프로세스 트리 소멸은 비동기다. 대기 시한 내 실제 종료와 잔존 수를 각각 검증한다.
                    $pending=Get-Process -Id $checked -ErrorAction SilentlyContinue
                    if ($pending) { Assert-Result ($pending.WaitForExit(2000)) '격리 Job 종료 시간 초과' }
                    $delay=[Diagnostics.Stopwatch]::StartNew()
                    while (@(Get-DiagnosticChildren $app.Id).Count -gt 0 -and $delay.ElapsedMilliseconds -lt 2000) {
                        Start-Sleep -Milliseconds 60
                    }
                    Assert-Result (Test-Path -LiteralPath $journal.FullName) '복구 증빙 누락'
                    $facts=[pscustomobject]@{mode=$mode;state='interrupted';retained_journal=$true}
                    break
                }
                Save-DiagnosticWindow ([IntPtr]$button.window.Current.NativeWindowHandle) 'running.png'
                Invoke-TrialClick $button
                $halt=$true
            }
        }
        if ($mode -eq 'success') {
            Start-Sleep -Milliseconds 350
            Save-DiagnosticWindow $app.MainWindowHandle 'sdk-result.png'
        }
        if (!$app.HasExited) {
            [void]$app.CloseMainWindow()
            Assert-Result ($app.WaitForExit(7000)) '정상 종료'
        }
        $left=@(Get-DiagnosticChildren $app.Id)
        Assert-Result ($left.Count -eq 0) '잔존 프로세스'
        if ($checked) { Assert-Result ($null -eq (Get-Process -Id $checked -ErrorAction SilentlyContinue)) '자식 실행 잔존' }
        if ($mode -notin @('crash','recover')) { Assert-Result ($facts.staging_cleaned -eq $true) '임시 사본 미정리' }
        switch ($mode) {
            'success' { Assert-Result ($facts.state -eq 'success' -and $facts.results.values[0] -eq 17 -and $facts.results.values[1] -eq 29 -and $facts.events.Count -ge 4) '결과 검증' }
            'reject' { Assert-Result (!$facts.consumed -and $facts.state -eq 'rejected') '거절' }
            'failclosed' { Assert-Result (!$facts.consumed -and $facts.error -eq 'ISOLATION_FAILED') '격리 미확립' }
            'invalid' { Assert-Result ($facts.error -eq 'INVALID_OUTPUT') '형식 검증' }
            'stop' { Assert-Result ($facts.state -eq 'stopped' -and $halt) '중지' }
            'recover' {
                Assert-Result ($facts.state -eq 'recovered') '복구'
                Assert-Result (!(Get-Acl -LiteralPath $envDir).Sddl.Contains($sid)) '복구 후 잔여 권한'
                $facts | Add-Member -MemberType NoteProperty -Name environment_acl_removed -Value $true
            }
            {$_ -in @('cpu','timeout','memory')} { Assert-Result ($facts.error -eq 'LIMIT') '자원 초과' }
        }
        $results += [ordered]@{case=$mode;native_approval=$approved;cancel_focus=$cancelFocus;pre_approval_children=$before;residual=$left.Count;result=$facts}
        $results | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 -LiteralPath (Join-Path $evidence 'isolation.json')
        Write-Output "$mode PASS $($facts.state) $($facts.error) $($watch.ElapsedMilliseconds) ms"
    } catch {
        if ($report) {Get-Content -Encoding utf8 -LiteralPath $report.FullName | Select-Object -First 1}
        throw
    } finally {
        if (!$app.HasExited) { $app.Kill(); [void]$app.WaitForExit(3000) }
        $app.Dispose()
    }
}
