# 지정한 합성 호스트와 승인 문구, 스크립트 해시를 모두 확인한 창에서만 실행을 누른다.
param(
    [Parameter(Mandatory)][int]$OwnerId,
    [Parameter(Mandatory)][guid]$ProfileId,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{64}$')][string]$CodeHash,
    [ValidateSet('m3','m4','m5')][string]$Stage='m3',
    [ValidateSet('default','custom','none')][string]$Scenario='none',
    [switch]$Previous,
    [switch]$RawGrid,
    [switch]$Timeline,
    [guid]$PriorExecution=[guid]::Empty,
    [ValidateSet('','first','repair','repeat','probe')][string]$Sdk=''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\..\sandbox\v122"))
$expected = Join-Path $root 'publish\ArkFlow.exe'
$profile = Join-Path $root "profiles\$ProfileId"
$dataRoot=$profile
if($Scenario -ne 'none') {
    if ($Stage -ne 'm5') {throw '시험 범위 오류'}
    $profile=Join-Path ([IO.Path]::GetTempPath()) ('ArkFlow-M1C-'+$ProfileId.ToString('N'))
    $dataRoot=if ($Scenario -eq 'default') {$profile}
        elseif ($Previous -or $Sdk) {Join-Path $root ('legacy\sandbox\m1c\profiles\'+$ProfileId.ToString('N'))}
        else {Join-Path $root ('profiles\'+$ProfileId.ToString('N'))}
}
$process = Get-Process -Id $OwnerId
if ($Stage -eq 'm5') {
    . (Join-Path $PSScriptRoot '..\m5\review.ps1')
    $expected=Get-InstalledReviewTarget $process.Path $root
}
$record = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$OwnerId"
if ($process.Path -ne $expected -or !$record.CommandLine.Contains('--sandbox') -or
    !$record.CommandLine.Contains($profile) -or !(Test-Path -LiteralPath $profile -PathType Container)) {
    throw '합성 실행 경로가 일치하지 않습니다.'
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NativeApproval {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd,uint flag);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hwnd,out Rect rect);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hwnd,ref long point);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(long point);
    public static bool VisibleClient(IntPtr hwnd, out Rect rect) {
        long xy=0; rect=new Rect();
        if (hwnd!=GetForegroundWindow() || !GetClientRect(hwnd,out rect) || !ClientToScreen(hwnd,ref xy)) return false;
        rect.L=(int)xy; rect.T=(int)(xy>>32); rect.R+=rect.L; rect.B+=rect.T;
        for(int x=rect.L;x<rect.R;x+=12)for(int y=rect.T;y<rect.B;y+=12) {
            if(GetAncestor(WindowFromPoint(((long)y<<32)|(uint)x),2)!=hwnd)return false;
        }
        return true;
    }
    [DllImport("dwmapi.dll")] public static extern int DwmFlush();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr mode);
    public struct Rect { public int L,T,R,B; }
}
"@
[void][NativeApproval]::SetThreadDpiAwarenessContext([IntPtr](-4))

function Get-ApprovalControl($Dialog, [string]$Identifier) {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, $Identifier)
    return $Dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, $filter)
}

function Get-ReviewText($Control) {
    if (!$Control -or $Control.Current.ProcessId -ne $OwnerId) { throw '검토 원문을 확인할 수 없습니다.' }
    return $Control.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
}

# 설치본 전체 인수와 경로별 재설치 시험의 캡처를 분리한다.
$shots=Join-Path $root 'evidence'
$followUp=$PriorExecution -ne [guid]::Empty
if ($followUp -and !$Timeline) {throw '이전 실행 범위 오류'}
if ($Timeline) {
    if ($Previous -or $RawGrid -or $Sdk -or $Scenario -ne 'none') {throw '타임라인 시험 범위 오류'}
    $shots=Join-Path $shots $(if($Stage -eq 'm5'){'timeline-installed'}else{'timeline'})
}
if ($Previous -and (!$env:ARKFLOW_LEGACY -or $Scenario -eq 'none')) {throw '선행 설치 단계 오류'}
if ($Scenario -ne 'none') {
    $target=if($Previous){"previous-$Scenario"}elseif($Sdk){"v111-$Scenario-$Sdk"}else{$Scenario}
    $shots=Join-Path $shots "life-$target"
}
if (!(Test-Path -LiteralPath $shots -PathType Container)) {throw '캡처 위치 오류'}

function Save-ApprovalEvidence([IntPtr]$Window, [string]$Name='assistant-approval') {
    $until=[Diagnostics.Stopwatch]::StartNew()
    $rect=[NativeApproval+Rect]::new()
    [void][NativeApproval]::SetForegroundWindow($Window)
    do {
        [void][NativeApproval]::DwmFlush()
        $live=[NativeApproval]::VisibleClient($Window,[ref]$rect)
        if(!$live -and ![NativeApproval]::GetWindowRect($Window,[ref]$rect)){throw '승인 창 좌표 오류'}
        $bitmap=[Drawing.Bitmap]::new(($rect.R-$rect.L),($rect.B-$rect.T))
        try {
            $graphics=[Drawing.Graphics]::FromImage($bitmap)
            try {
                if($live){
                    # 실제 검토 창이 전면을 차지하고 있는 본문만 캡처한다.
                    $graphics.CopyFromScreen($rect.L,$rect.T,0,0,$bitmap.Size)
                    $after=[NativeApproval+Rect]::new()
                    if(![NativeApproval]::VisibleClient($Window,[ref]$after) -or !$after.Equals($rect)){continue}
                }else{
                    $dc=$graphics.GetHdc()
                    try {if(![NativeApproval]::PrintWindow($Window,$dc,2)){continue}}
                    finally {$graphics.ReleaseHdc($dc)}
                }
            }finally{$graphics.Dispose()}
            $stream=[IO.MemoryStream]::new()
            try {
                $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
                $length=$stream.Length
                $center=$bitmap.GetPixel(150,96).ToString()
                if($length -gt 24000){
                    [IO.File]::WriteAllBytes((Join-Path $shots "$Name.png"),$stream.ToArray())
                    return
                }
            }finally{$stream.Dispose()}
        }finally{$bitmap.Dispose()}
    }while($until.Elapsed.TotalSeconds -lt 8)
    throw "승인 창 렌더링을 확인할 수 없습니다 ($Name, visible=$live, bytes=$length, color=$center)."
}

$owned = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ProcessIdProperty, $OwnerId)
$watch = [Diagnostics.Stopwatch]::StartNew()
while (!$process.HasExited -and $watch.Elapsed.TotalSeconds -lt 165) {
    $dialogs = [Windows.Automation.AutomationElement]::RootElement.FindAll(
        [Windows.Automation.TreeScope]::Children, $owned)
    foreach ($top in $dialogs) {
        # 소유 창이 있으면 승인 창이 UI 자동화 트리에서 주 창 아래에 놓인다.
        $approve = Get-ApprovalControl $top 'ApproveRun'
        if (!$approve -or $approve.Current.ProcessId -ne $OwnerId) { continue }
        $dialog = $approve
        while ($dialog -and $dialog.Current.ControlType -ne [Windows.Automation.ControlType]::Window) {
            $dialog = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($dialog)
        }
        if (!$dialog -or $dialog.Current.ProcessId -ne $OwnerId -or
            $dialog.Current.NativeWindowHandle -eq 0 -or $dialog.Current.Name -ne 'Python 실행 검토') {
            throw '승인 창의 소유자나 제목이 일치하지 않습니다.'
        }
        $cancel = Get-ApprovalControl $dialog 'CancelRun'
        if (!$approve -or !$cancel -or !$approve.Current.IsEnabled) { continue }
        $script = Get-ReviewText (Get-ApprovalControl $dialog 'Script')
        $inputs = Get-ReviewText (Get-ApprovalControl $dialog 'InputList')
        $digest = Get-ApprovalControl $dialog 'Digest'
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes(($script.Replace("`r`n", "`n")))
            $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
        } finally { $sha.Dispose() }
        if (!$digest -or !$digest.Current.Name.Contains($CodeHash) -or $actual -ne $CodeHash) {
            throw 'WPF 코드 원문과 승인 해시가 일치하지 않습니다.'
        }
        $labels = @($inputs -split '\r?\n' | Where-Object { $_.Length -gt 0 })
        $first=if ($Sdk){'wide.csv'}else{'Group_A'}
        if ($RawGrid) {
            if ($Sdk -or $Scenario -ne 'none' -or $Stage -ne 'm3') {throw '표 시험 범위 오류'}
            $tables=@('Grid · Cross','Companion · Quote','Legacy · Column','Legacy · Row','Legacy · Pair')
            if ($labels.Count -ne $tables.Count) {throw '승인 표 수 불일치'}
            for($i=0;$i -lt $tables.Count;$i++){
                if (!$labels[$i].StartsWith($tables[$i]+'  ·  AI 표 · 버전 ')){throw '승인 표 순서 불일치'}
            }
        } elseif ($labels.Count -ne 3 -or !$labels[0].StartsWith($first) -or !$labels[1].StartsWith('Group_B') -or
            !$labels[2].Contains('표 1') -or $inputs.Contains('Note') -or $inputs.Contains('표 2')) {
            throw '승인창에 보이는 세 입력이 요청과 다릅니다.'
        }
        $dialogDpi=[NativeApproval]::GetDpiForWindow([IntPtr]$dialog.Current.NativeWindowHandle)
        $mainDpi=[NativeApproval]::GetDpiForWindow($process.MainWindowHandle)
        if (!$mainDpi -or !$dialogDpi) {throw '실제 창 배율 확인 실패'}
        if ($RawGrid) {Save-ApprovalEvidence ([IntPtr]$dialog.Current.NativeWindowHandle) 'raw-grid-approval'}
        elseif ($followUp) {Save-ApprovalEvidence ([IntPtr]$dialog.Current.NativeWindowHandle) 'assistant-failure-approval'}
        else {Save-ApprovalEvidence ([IntPtr]$dialog.Current.NativeWindowHandle)}
        if ($Stage -eq 'm5') {
            $viewer=Get-ApprovalControl $dialog 'Script'
            $textView=$viewer.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
            $lastLine=($script.TrimEnd() -split '\r?\n')[-1]
            $suffix=$lastLine.Substring([Math]::Max(0,$lastLine.Length-16))
            $end=$textView.DocumentRange.FindText($suffix,$true,$false)
            if(!$end){throw '마지막 코드 범위를 찾을 수 없습니다.'}
            $end.ScrollIntoView($false)
            $scrollPattern=$null
            if($viewer.TryGetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern,[ref]$scrollPattern)){
                $horizontal=if ($scrollPattern.Current.HorizontallyScrollable){100.0}else{-1.0}
                if($scrollPattern.Current.VerticallyScrollable){$scrollPattern.SetScrollPercent($horizontal,100.0)}
            }
            $scrollWatch=[Diagnostics.Stopwatch]::StartNew()
            do {
                [void][NativeApproval]::DwmFlush()
                $visible=($textView.GetVisibleRanges() | ForEach-Object {$_.GetText(-1)}) -join ''
                if ($visible.Contains($suffix)) {break}
            }while ($scrollWatch.Elapsed.TotalSeconds -lt 5)
            if (!$visible.Contains($suffix)) {throw '승인 코드 마지막 줄을 스크롤로 찾을 수 없습니다.'}
            $name=if($followUp){'assistant-failure-approval-end'}else{'assistant-approval-end'}
            Save-ApprovalEvidence ([IntPtr]$dialog.Current.NativeWindowHandle) $name
        }
        # 네이티브 승인 직전 서버가 준비만 했고 분석 및 게시가 없음을 실측한다.
        $projects=Join-Path $dataRoot 'Workspace\projects'
        $runs=@(Get-ChildItem -Path "$projects\*\.internal\executions\*\state.json" -File -Force)
        if ($Sdk) {
            $runs=@($runs | Where-Object { (Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json).state -eq 'prepared' })
        }
        if ($followUp) {
            # 같은 합성 프로필에서 먼저 성공한 한 건만 구분한다. 나머지는 첫 실행과 동일하게 검사한다.
            $earlier=@($runs | Where-Object {$_.Directory.Name -eq $PriorExecution.ToString()})
            if ($earlier.Count -ne 1) {throw '기존 성공 기록 누락'}
            $seen=Get-Content -LiteralPath $earlier[0].FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($seen.state -ne 'success' -or $seen.execution_id -ne $PriorExecution.ToString()) {throw '기존 실행 식별자 불일치'}
            $runs=@($runs | Where-Object {$_.Directory.Name -ne $PriorExecution.ToString()})
        }
        if ($runs.Count -ne 1) { throw '실행 준비 기록 수 오류' }
        $state=Get-Content -Raw -LiteralPath $runs[0].FullName -Encoding UTF8 | ConvertFrom-Json
        if ($state.state -ne 'prepared' -or $state.consumed_at -or $state.code_sha256 -ne $CodeHash) {
            throw '승인 전 실행 상태 오류'
        }
        $table=Join-Path $runs[0].DirectoryName 'tbl_01.json'
        $json=[IO.File]::ReadAllText($table)
        if ($json -match 'MemoOnly17|WorkbookOnly|NotShared|"value"\s*:\s*17385|"workbook"') {
            throw '승인하지 않은 내용이 표 사본에 포함되어 있습니다.'
        }
        $hash=[Security.Cryptography.SHA256]::Create()
        try {
            $tableHash=[BitConverter]::ToString($hash.ComputeHash([IO.File]::ReadAllBytes($table))).Replace('-', '').ToLowerInvariant()
        } finally { $hash.Dispose() }
        $published=@(Get-ChildItem -Path "$projects\*\Data_Folder\output\*" -Force)
        $running=@(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" |
            Where-Object { $_.ExecutablePath -like "$dataRoot\Analysis\*" })
        if ($Sdk) { $published=@($published | Where-Object { $_.Name -eq $state.execution_id }) }
        if ($followUp) {
            if ($published.Count -ne 1 -or $published[0].Name -ne $PriorExecution.ToString()) {throw '기존 게시 결과 불일치'}
            $published=@($published | Where-Object {$_.Name -ne $PriorExecution.ToString()})
        }
        if ($published.Count -or $running.Count) { throw '승인 전 분석 또는 출력이 있습니다.' }
        $approve.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
        [ordered]@{ main_dpi=$mainDpi; dialog_dpi=$dialogDpi; full_code_utf16=$script.Length; script_sha256=$actual; input_count=$labels.Count; table_sha256=$tableHash; before_state=$state.state; before_runs=$running.Count; approved=$true } | ConvertTo-Json -Compress
        return
    }
    Start-Sleep -Milliseconds 200
}
throw '합성 호스트의 승인 창이 열리지 않았습니다.'
