# 지정한 합성 호스트와 승인 문구, 스크립트 해시를 모두 확인한 창에서만 실행을 누른다.
param(
    [Parameter(Mandatory)][int]$OwnerId,
    [Parameter(Mandatory)][guid]$ProfileId,
    [ValidateSet("m4","m5")][string]$Stage="m4",
    [ValidateSet("register","batch","python")][string]$Mode,
    [ValidateSet("Sample","Window")][string]$Image="Sample",
    [ValidateSet("normal","zero","two","invalid","ragged","wait","wall","cap","resume")][string]$Case="normal",
    [ValidatePattern('^[0-9a-f]{64}$')][string]$CodeHash
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\..\sandbox\v122"))
$expected = Join-Path $root 'publish\ArkFlow.exe'
$profile = Join-Path $root "profiles\$ProfileId"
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

function Save-ApprovalEvidence([IntPtr]$Window, [string]$Name='batch-approval') {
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
                if($stream.Length -gt 24000){
                    [IO.File]::WriteAllBytes((Join-Path $root "evidence\$Name.png"),$stream.ToArray())
                    return
                }
            }finally{$stream.Dispose()}
        }finally{$bitmap.Dispose()}
    }while($until.Elapsed.TotalSeconds -lt 8)
    throw "승인 창 렌더링을 확인할 수 없습니다 ($Name, visible=$live)."
}

$owned = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ProcessIdProperty, $OwnerId)

function Get-FixtureDigest([string]$File) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($File))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Find-WindowItem([string]$Key, [int]$Seconds=30) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while (!$process.HasExited -and $watch.Elapsed.TotalSeconds -lt $Seconds) {
        foreach ($win in [Windows.Automation.AutomationElement]::RootElement.FindAll(
                   [Windows.Automation.TreeScope]::Children, $owned)) {
            $item = Get-ApprovalControl $win $Key
            if ($item -and $item.Current.ProcessId -eq $OwnerId -and $item.Current.IsEnabled) { return $item }
        }
        Start-Sleep -Milliseconds 100
    }
    throw "시험 창에 $Key 항목이 없습니다."
}
function Set-TestValue([string]$Key, [string]$Text) {
    $item = Find-WindowItem $Key
    $item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($Text)
}
function Invoke-TestControl([string]$Key) {
    $item = Find-WindowItem $Key
    $item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
$fixtureRoot=$root
$exe=Join-Path $fixtureRoot "fixtures\Convert$Image.exe"
$dll=Join-Path $fixtureRoot 'fixtures\SampleMath.dll'
$toolId="convert_$Image" + "_$Case"
if ($Case -eq 'resume') {$toolId='convert_Sample_normal'}
if ($Mode -eq 'register') {
    $option = if ($Case -in @('zero','two','invalid','ragged','wait')) { " --$Case" } elseif ($Case -eq 'wall') { ' --delay' } else { '' }
    Set-TestValue 'ToolId' $toolId
    Set-TestValue 'ToolLabel' $toolId
    Set-TestValue 'ToolCommand' ('"'+$exe+'" --name "two words" "{input}"'+$option)
    Set-TestValue 'ToolDlls' $dll
    Set-TestValue 'ToolTimeout' $(if ($Case -eq 'wait') {'1'} else {'120'})
    Set-TestValue 'BatchTimeout' $(if ($Case -eq 'wall') {'1'} else {'1800'})
    Set-TestValue 'BatchOutput' $(if ($Case -eq 'cap') {'20'} else {'4294967296'})
    Invoke-TestControl 'ToolTest'
}
$key=if ($Mode -eq 'python') { 'ApproveRun' } else { 'ApproveTool' }
$approve=Find-WindowItem $key $(if ($Mode -eq 'python') {165} else {25})
$dialog=$approve
while ($dialog -and $dialog.Current.ControlType -ne [Windows.Automation.ControlType]::Window) {
    $dialog = [Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($dialog)
}
if (!$dialog -or $dialog.Current.ProcessId -ne $OwnerId -or $dialog.Current.NativeWindowHandle -eq 0) {
    throw '신뢰된 검토 창을 찾지 못했습니다.'
}
$projects=Join-Path $profile 'Workspace\projects'
$prepared=@(Get-ChildItem -Path "$projects\*\.internal\executions\*\state.json" -File -Force |
    ForEach-Object { Get-Content -Raw -LiteralPath $_.FullName -Encoding UTF8 | ConvertFrom-Json } |
    Where-Object { $_.state -eq 'prepared' })
if ($prepared.Count -ne 1 -or $prepared[0].consumed_at) { throw '서버의 승인 전 상태 오류' }
$current=$prepared[0]
$live=@(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe' OR Name='ConvertSample.exe' OR Name='ConvertWindow.exe'" |
    Where-Object { $_.ExecutablePath -like "$profile\*" })
if ($live.Count) { throw '승인 전에 자식 프로세스가 실행되었습니다.' }
if ($Mode -eq 'python') {
    if ($dialog.Current.Name -ne 'Python 실행 검토') { throw '검토 창 제목 오류' }
    $script = Get-ReviewText (Get-ApprovalControl $dialog 'Script')
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes(($script.Replace([Environment]::NewLine, [string][char]10)))
        $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
    if ($actual -ne $CodeHash -or $current.code_sha256 -ne $CodeHash) { throw '승인 코드 불일치' }
} else {
    if ($dialog.Current.Name -ne 'ArkFlow · 로컬 도구 실행 승인') { throw '검토 창 제목 오류' }
    $text=Get-ReviewText (Get-ApprovalControl $dialog 'ToolApprovalDetails')
    foreach ($value in @($toolId, (Get-FixtureDigest $exe),
        (Get-FixtureDigest $dll), '"two words"', 'input_0001.bin', 'beside_input')) {
        if (!$text.Contains($value)) { throw '승인 창 도구 정보 불일치' }
    }
    if ($Mode -eq 'batch') {
        $expectedCount = if ($Case -eq 'resume') {16} else {30}
        if ([regex]::Matches($text,'\[실행\] P\d{3}').Count -ne $expectedCount) {throw '배치 목록 불일치'}
        if ($Case -eq 'normal') {
            $box=Get-ApprovalControl $dialog 'ToolApprovalDetails'
            $range=$box.GetCurrentPattern([Windows.Automation.TextPattern]::Pattern)
            $last=$range.DocumentRange.FindText('P030',$true,$false)
            if(!$last){throw '승인 대상 누락'}
            $last.ScrollIntoView($false)
            $scrollPattern=$null
            if($box.TryGetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern,[ref]$scrollPattern) -and
               $scrollPattern.Current.VerticallyScrollable){$scrollPattern.SetScrollPercent(-1.0,100.0)}
            $scroll=[Diagnostics.Stopwatch]::StartNew()
            do {
                [void][NativeApproval]::DwmFlush()
                $shown=($range.GetVisibleRanges() | ForEach-Object {$_.GetText(-1)}) -join ''
                if($shown.Contains('P030') -and !$shown.Contains($fixtureRoot)){break}
            }while ($scroll.Elapsed.TotalSeconds -lt 5)
            if(!$shown.Contains('P030') -or $shown.Contains($fixtureRoot)){throw '승인 목록 마지막 항목을 확인할 수 없습니다.'}
            Save-ApprovalEvidence ([IntPtr]$dialog.Current.NativeWindowHandle)
        }
    }
}
$approve.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
if ($Mode -eq 'register') {
    $null=Find-WindowItem 'ToolTest'
    $status=(Find-WindowItem 'ToolStatus').Current.Name
    $expectedSuccess=$Case -notin @('zero','two','invalid','ragged','wait')
    if ($status.Contains('등록 완료') -ne $expectedSuccess) {throw "합성 도구 시험 판정 오류 $status"}
    Invoke-TestControl 'ToolDone'
}
[ordered]@{execution_id=$current.execution_id; before_state=$current.state; before_runs=$live.Count; approved=$true} | ConvertTo-Json -Compress
