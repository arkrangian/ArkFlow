Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WindowCheck {
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int ht,uint flags);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(System.Drawing.Point p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h,uint kind);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags,int x,int y,int data,IntPtr extra);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h,uint which);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h,int index);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int code);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string name);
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

# 합성 프로세스의 창 또는 이 시험에서 연 전용 탐색기만 조작한다.
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
[void][WindowCheck]::SetThreadDpiAwarenessContext([IntPtr](-4))
$screenWidth=[WindowCheck]::GetSystemMetrics(0)
$screenHeight=[WindowCheck]::GetSystemMetrics(1)
$width=[Math]::Min(830,[int]($screenWidth*0.52))
$height=[Math]::Min(600,$screenHeight-80)
$left=$screenWidth-$width-15
$top=24
$uia=[Windows.Automation.AutomationElement]
$desc=[Windows.Automation.TreeScope]::Descendants
function Wait-Trial([scriptblock]$Test,[string]$Name,[int]$Seconds=15) {
    $watch=[Diagnostics.Stopwatch]::StartNew()
    do {
        Start-Sleep -Milliseconds 150
        $value=& $Test
        if ($value){return $value}
    }while ($watch.Elapsed.TotalSeconds -lt $Seconds)
    throw "시간 초과 $Name"
}
function Find-ObjectById($Container,[string]$Identifier) {
    $byId=[Windows.Automation.PropertyCondition]::new($uia::AutomationIdProperty,$Identifier)
    return $Container.FindFirst($desc,$byId)
}
function Find-WindowItem([string]$Identifier) {
    $filter=[Windows.Automation.PropertyCondition]::new($uia::ProcessIdProperty,$running.Id)
    $windows=$uia::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$filter)
    foreach ($win in $windows){
        $it=Find-ObjectById $win $Identifier
        if ($it){return $it}
    }
}
function Invoke-UiButton($Item) {$Item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()}
function Set-UiValue($Item,$Value) {$Item.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($Value)}
function Check-WindowCount {
    $filter=[Windows.Automation.PropertyCondition]::new($uia::ProcessIdProperty,$running.Id)
    $windows=$uia::RootElement.FindAll([Windows.Automation.TreeScope]::Children,$filter)
    $total=0
    foreach ($win in $windows){
        $h=[IntPtr]$win.Current.NativeWindowHandle
        if ($h -eq [IntPtr]::Zero -or ![WindowCheck]::IsWindowVisible($h)){continue}
        $owner=[WindowCheck]::GetWindow($h,4)
        $style=[WindowCheck]::GetWindowLong($h,-20)
        if (($style -band 0x40000) -or ($owner -eq [IntPtr]::Zero -and !($style -band 0x80))){$total++}
    }
    return $total
}
function Get-TaskItems {
    $task=$uia::FromHandle([WindowCheck]::FindWindow("Shell_TrayWnd",$null))
    $select=[Windows.Automation.PropertyCondition]::new($uia::ControlTypeProperty,[Windows.Automation.ControlType]::Button)
    $task.FindAll($desc,$select) | Where-Object { $_.Current.Name -like 'ArkFlow*' -or $_.Current.AutomationId -like '*ArkFlow.Desktop*' }
}
function Get-Surface {
    $running.Refresh()
    Assert-Trial (!$running.HasExited) "앱 종료 $($running.ExitCode)"
    return $uia::FromHandle($running.MainWindowHandle)
}
function Wait-Ready {
    [void](Wait-Trial { $running.Refresh(); if ($running.HasExited) { throw "호스트 종료 $($running.ExitCode)" };$running.MainWindowTitle -eq 'ArkFlow · 연결 완료' } '최소 화면 기동' 22)
    [void][WindowCheck]::SetWindowPos($running.MainWindowHandle,[IntPtr]::Zero,$left,$top,$width,$height,0x40)
    [void][WindowCheck]::SetForegroundWindow($running.MainWindowHandle)
    Start-Sleep -Milliseconds 600
    Assert-Trial ((Check-WindowCount) -eq 1) '기본 창 개수'
    $engine=@(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$($running.Id) AND Name='python.exe'")
    Assert-Trial ($engine.Count -eq 1 -and $engine[0].CommandLine.Contains($dataPath)) '저장 위치 불일치'
}
function Get-TreeSnapshot([string]$Path){
    $list=@()
    foreach($part in Get-ChildItem -LiteralPath $Path -Recurse -Force | Sort-Object FullName) {
        $key=$part.FullName.Substring($Path.Length+1)
        if ($part.PSIsContainer){$list+="D $key"}
        else {$list+="F $key $((Get-FileHash -LiteralPath $part.FullName).Hash)"}
    }
    return ($list -join '|')
}
function Assert-TrialLink([string]$Folder) {
    $path=Join-Path $area "$Folder\ArkFlow.lnk"
    $link=(New-Object -ComObject WScript.Shell).CreateShortcut($path)
    Assert-Trial ($link.TargetPath -eq $appPath -and $link.Arguments -eq ('--sandbox "'+$profilePath+'"')) '시험 인자가 없는 바로가기'
    $obj=(New-Object -ComObject Shell.Application).NameSpace((Split-Path $path -Parent)).ParseName('ArkFlow.lnk')
    Assert-Trial ($obj.ExtendedProperty('System.AppUserModel.ID') -eq 'ArkFlow.Desktop') '바로가기 앱 ID 누락'
    return $path
}
function Start-TrialLink([string]$Folder){
    $path=Assert-TrialLink $Folder
    $start=[Diagnostics.ProcessStartInfo]::new($path)
    $start.UseShellExecute=$true
    $p=[Diagnostics.Process]::Start($start)
    if ($p){return $p}
    return Wait-Trial {Get-Process -Name ArkFlow -ErrorAction SilentlyContinue | Where-Object Path -eq $appPath} '바로가기 기동'
}
if($ShellCheck){. (Join-Path $PSScriptRoot 'shell.ps1');return}
if(!$DropOnly){$report.owned_links=@('Programs','Desktop') | ForEach-Object {[void](Assert-TrialLink $_);$_}}
$running=Start-TrialProcess $appPath ('--sandbox "'+$profilePath+'"')
$rootBox=Wait-Trial {Find-WindowItem 'DataRoot'} '저장 위치'
Assert-Trial ($rootBox.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -eq $profilePath) '실험 프로필 불일치'
$report.onboarding_taskbar_candidates=Check-WindowCount
Assert-Trial ($report.onboarding_taskbar_candidates -eq 1) '보조창 작업 표시줄 노출'
$report.dialog_icons=@(Get-TaskItems).Count
    Assert-Trial ($report.dialog_icons -eq 1) '작업 표시줄 단일 아이콘'
Write-Output "대화상자 작업 표시줄 개수 $($report.dialog_icons)"
Set-UiValue $rootBox $dataPath
Invoke-UiButton (Find-WindowItem 'StartWorkspace')
Wait-Ready
Assert-Trial ((Get-Content -Raw -Encoding utf8 -LiteralPath $pointer | ConvertFrom-Json).data_root -eq $dataPath) '포인터 불일치'
Assert-Trial ((Test-Path -LiteralPath $db) -and (Test-Path -LiteralPath (Join-Path $profilePath 'WebView2')) -and !(Test-Path -LiteralPath (Join-Path $profilePath 'Workspace'))) '데이터 경계'
$report.data_volume=[IO.Path]::GetPathRoot($dataPath).Substring(0,1)
$report.profile_volume=[IO.Path]::GetPathRoot($profilePath).Substring(0,1)
$report.runtime=(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$($running.Id) AND Name='msedgewebview2.exe'" | Select-Object -First 1 | ForEach-Object {[Diagnostics.FileVersionInfo]::GetVersionInfo($_.ExecutablePath).ProductVersion})
Write-Output "WebView2 $($report.runtime) / 두 볼륨 분리"
Save-DiagnosticWindow $running.MainWindowHandle 'project.png'
$create=Wait-Trial {Find-ObjectById (Get-Surface) 'create'} '프로젝트 만들기' 7
Invoke-UiButton $create
Start-Sleep -Milliseconds 1200
Save-DiagnosticWindow $running.MainWindowHandle 'drop.png'
$drop=Wait-Trial {Find-ObjectById (Get-Surface) 'pick-folder'} '자료 가져오기' 4
Start-Sleep -Milliseconds 550
Save-DiagnosticWindow $running.MainWindowHandle 'drop.png'
$folder=(Get-ChildItem -Directory -Path (Join-Path $dataPath 'Workspace\projects\*\Data_Folder')).FullName
Assert-Trial ($folder -and (Test-Path -LiteralPath $folder)) '대상 저장소 없음'

function Invoke-ExplorerDrag([string]$Files,[string]$Name) {
    $shell=New-Object -ComObject Shell.Application
    $previous=@($shell.Windows() | ForEach-Object {[long]$_.HWND})
    $explorer=Join-Path $env:WINDIR 'explorer.exe'
    [void][Diagnostics.Process]::Start($explorer,('/n,"'+$Files+'"'))
    $view=Wait-Trial {foreach($c in $shell.Windows()){if($c.HWND -notin $previous -and $c.Document.Folder.Self.Path -eq $Files){return $c}}} '전용 탐색기' 9
    $h=[IntPtr]$view.HWND
    $cursor=[System.Windows.Forms.Cursor]::Position
    $pressed=$false
    try {
        [void][WindowCheck]::ShowWindowAsync($h,9)
        Start-Sleep -Milliseconds 200
        [void][WindowCheck]::SetWindowPos($h,[IntPtr]::Zero,4,$top,$left-12,$height,0x40)
        [void][WindowCheck]::SetForegroundWindow($h)
        Start-Sleep -Milliseconds 750
        $items=$view.Document.Folder.Items()
        Assert-Trial ($items.Count -eq @(Get-ChildItem -LiteralPath $Files).Count) '원본 목록 확인'
        for ($i=0;$i -lt $items.Count;$i++){
            $flag=if($i -eq 0){29}else{1}
            $view.Document.SelectItem($items.Item($i),$flag)
        }
        Start-Sleep -Milliseconds 350
        Assert-Trial ($view.Document.SelectedItems().Count -eq $items.Count) '선택 수 확인'
        $e=$uia::FromHandle($h)
        $cond=[Windows.Automation.PropertyCondition]::new($uia::ControlTypeProperty,[Windows.Automation.ControlType]::ListItem)
        $selected=@($e.FindAll($desc,$cond) | Where-Object {$_.Current.ClassName -eq 'UIItem' -and $_.Current.Name -like 'Sample*'})
        Assert-Trial ($selected.Count -gt 0) '탐색기 항목 확인'
        $r=$selected[0].Current.BoundingRectangle
        $x=[int]($r.Left+[Math]::Min($r.Width/2,55))
        $y=[int]($r.Top+$r.Height/2)
        $u=[int]($left+$width/2)
        $v=[int]($top+$height/2+10)
        $a=[WindowCheck]::GetAncestor([WindowCheck]::WindowFromPoint([Drawing.Point]::new($x,$y)),2)
        $b=[WindowCheck]::GetAncestor([WindowCheck]::WindowFromPoint([Drawing.Point]::new($u,$v)),2)
        Assert-Trial ($a -eq $h -and $b -eq $running.MainWindowHandle) '입력 직전 두 창의 위치 확인'
        [void][WindowCheck]::SetCursorPos($x,$y)
        Start-Sleep -Milliseconds 170
        $pressed=$true
        [WindowCheck]::mouse_event(2,0,0,0,[IntPtr]::Zero)
        Start-Sleep -Milliseconds 120
        for($j=1;$j -le 25;$j++){
            [void][WindowCheck]::SetCursorPos([int]($x+($u-$x)*$j/25),[int]($y+($v-$y)*$j/25))
            Start-Sleep -Milliseconds 30
        }
        Start-Sleep -Milliseconds 480
        Save-DiagnosticWindow $running.MainWindowHandle "drag-$Name.png"
        [WindowCheck]::mouse_event(4,0,0,0,[IntPtr]::Zero)
        $pressed=$false
        Start-Sleep -Milliseconds 1150
        Save-DiagnosticWindow $running.MainWindowHandle "result-$Name.png"
    }finally{
        if ($pressed){[WindowCheck]::mouse_event(4,0,0,0,[IntPtr]::Zero)}
        [void][WindowCheck]::SetCursorPos($cursor.X,$cursor.Y)
        if ($view.HWND -notin $previous -and $view.Document.Folder.Self.Path -eq $Files) {$view.Quit()}
    }
}
Add-Type -AssemblyName System.Windows.Forms
$sample=Join-Path $area 'Source'
[void][IO.Directory]::CreateDirectory($sample)
$expectedTree=Join-Path $area 'Expected'
[void][IO.Directory]::CreateDirectory($expectedTree)
[void][IO.Directory]::CreateDirectory((Join-Path $expectedTree 'output'))
foreach ($mode in 'single','folder','mixed'){
    $files=Join-Path $sample $mode
    [void][IO.Directory]::CreateDirectory($files)
    if ($mode -ne 'folder') {
        $name=Join-Path $files "Sample $mode.csv"
        [IO.File]::WriteAllText($name,"name,value"+[Environment]::NewLine+"Sample,13")
        if($mode -eq 'single'){$s=[IO.File]::OpenWrite($name);try{$s.SetLength(8388613)}finally{$s.Dispose()}}
    }
    if ($mode -ne 'single') {
        $base=Join-Path $files "Sample 한글 $mode"
        [void][IO.Directory]::CreateDirectory((Join-Path $base '빈 폴더'))
        [void][IO.Directory]::CreateDirectory((Join-Path $base '두 번째'))
        [IO.File]::WriteAllText((Join-Path $base '두 번째\관측 값.csv'),"value"+[Environment]::NewLine+"19")
    }
    $original=Get-TreeSnapshot $files
    Get-ChildItem -LiteralPath $files | Copy-Item -Destination $expectedTree -Recurse
    Invoke-ExplorerDrag $files $mode
    Assert-Trial ((Get-TreeSnapshot $files) -eq $original) '원본 손상'
    $wanted=Get-TreeSnapshot $expectedTree
    $exact=(Get-TreeSnapshot $folder) -eq $wanted
    $report[$mode]=$exact
    Write-Output "Explorer $mode $exact"
    if (!$exact){Write-Output $wanted; Write-Output (Get-TreeSnapshot $folder)}
    Assert-Trial $exact '트리 또는 파일 해시 불일치'
}
$report.source_preserved=$true
$report.duplicates=0
$report.tree=$wanted
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class NativePicker {
[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr h,IntPtr prev,string cls,string name);
[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h,StringBuilder into,int length);
[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,StringBuilder into,int length);
[DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h,out int pid);
[DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h,uint m,IntPtr w,string text);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);
private delegate bool Callback(IntPtr h,IntPtr l);
[DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr h,Callback callback,IntPtr l);
public static IntPtr Dialog(int pid){
    IntPtr h=IntPtr.Zero;
    while((h=FindWindowEx(IntPtr.Zero,h,"#32770",null))!=IntPtr.Zero){
        int found;GetWindowThreadProcessId(h,out found);
        if (found==pid && IsWindowVisible(h))return h;
    }
    return IntPtr.Zero;
}
public static IntPtr Child(IntPtr h,string cls,int number) {
    IntPtr match=IntPtr.Zero;
    EnumChildWindows(h,delegate (IntPtr c,IntPtr l){
        var text=new StringBuilder(100);
        GetClassName(c,text,100);
        if (text.ToString()==cls && IsWindowVisible(c)) {
            if(number<0)Console.WriteLine(cls+" "+GetDlgCtrlID(c));
            if(number==GetDlgCtrlID(c)){match=c;return false;}
        }
        return true;
    },IntPtr.Zero);
    return match;
}
}
"@

$pickerRoot=Join-Path $sample 'Sample 선택기'
[void][IO.Directory]::CreateDirectory((Join-Path $pickerRoot '빈 폴더'))
[void][IO.Directory]::CreateDirectory((Join-Path $pickerRoot '두 번째'))
[IO.File]::WriteAllText((Join-Path $pickerRoot '두 번째\값.csv'),'sample')
$pickerBefore=Get-TreeSnapshot $pickerRoot
Copy-Item -LiteralPath $pickerRoot -Destination $expectedTree -Recurse
[void][WindowCheck]::SetForegroundWindow($running.MainWindowHandle)
$button=Find-ObjectById (Get-Surface) 'pick-folder'
Invoke-UiButton $button
$d=Wait-Trial {$item=[NativePicker]::Dialog($running.Id);if($item -ne [IntPtr]::Zero){return $item}} '네이티브 폴더 선택기' 7
$edit=Wait-Trial {$item=[NativePicker]::Child($d,'Edit',1152); if($item -ne [IntPtr]::Zero){return $item}} '폴더 입력란' 4
[void][NativePicker]::SendMessage($edit,12,[IntPtr]::Zero,$pickerRoot)
Start-Sleep -Milliseconds 350
$ok=[NativePicker]::Child($d,'Button',1)
Assert-Trial ($ok -ne [IntPtr]::Zero) '폴더 선택'
[void][NativePicker]::PostMessage($ok,245,[IntPtr]::Zero,[IntPtr]::Zero)
$wanted=Get-TreeSnapshot $expectedTree
[void](Wait-Trial { (Get-TreeSnapshot $folder) -eq $wanted } '선택기 복사' 7)
Assert-Trial ((Get-TreeSnapshot $pickerRoot) -eq $pickerBefore) '선택기 원본 확인'
$report.picker=$true
$report.direct_icons=@(Get-TaskItems).Count
    Assert-Trial ($report.direct_icons -eq 1) '작업 표시줄 단일 아이콘'
Write-Output "선택기 복사 통과 / 직접 실행 아이콘 $($report.direct_icons)"
Save-DiagnosticWindow $running.MainWindowHandle 'picker.png'
$report.tree=$wanted

if (!$DropOnly) {
    # M2 이전의 첨부 사본은 보존 시험을 위한 합성 바이트다.
    $asset=Join-Path (Split-Path $folder -Parent) 'attachments\sample.bin'
    [void][IO.Directory]::CreateDirectory((Split-Path $asset -Parent))
    [IO.File]::WriteAllBytes($asset,[byte[]](1,3,5,7,9))
    $oldPointer=(Get-FileHash -LiteralPath $pointer).Hash
    $oldAsset=(Get-FileHash -LiteralPath $asset).Hash
    function Test-Preserved {
        Assert-Trial ($oldPointer -eq (Get-FileHash -LiteralPath $pointer).Hash) '포인터 보존'
        Assert-Trial ($oldAsset -eq (Get-FileHash -LiteralPath $asset).Hash) '첨부 사본 보존'
        Assert-Trial ((Get-TreeSnapshot $folder) -eq $wanted) '원시 자료 보존'
        Assert-Trial (Test-Path -LiteralPath $db) 'DB 파일 보존'
    }
    function Check-BackupCount([int]$Count) {
        $copies=@(Get-ChildItem -LiteralPath (Join-Path $dataPath 'Workspace\backups') -Filter '*.sqlite3')
        Assert-Trial ($copies.Count -eq $Count) '백업 수'
        foreach($file in $copies){
            $hash=(Get-Content -LiteralPath ($file.FullName+'.json') -Encoding UTF8 -Raw | ConvertFrom-Json).sha256
            Assert-Trial ((Get-FileHash -LiteralPath $file.FullName).Hash -eq $hash) '백업 무결성'
        }
        $report.backups=$Count
    }
    Invoke-TrialSetup
    Assert-Trial ($running.WaitForExit(3000) -and $running.ExitCode -eq 0) '설치 요청 정상 종료'
    $report.close_before_replace=$true
    Test-Preserved
    Check-BackupCount 1
    $previous=(Get-Item -LiteralPath $appPath).CreationTimeUtc
    $dbHash=(Get-FileHash -LiteralPath $db).Hash
    $blocked=[IO.File]::Open($db,'Open','Read','None')
    try {Invoke-TrialSetup 3} finally {$blocked.Dispose()}
    Assert-Trial ($previous -eq (Get-Item -LiteralPath $appPath).CreationTimeUtc) '교체 차단'
    Check-BackupCount 1
    $report.backup_failure_aborted=$true
    Remove-TrialInstallation
    Test-Preserved
    Assert-Trial ($dbHash -eq (Get-FileHash -LiteralPath $db).Hash) '제거 전후 DB 해시'
    $report.uninstall_db_hash_equal=$true
    Invoke-TrialSetup
    Check-BackupCount 2
    Test-Preserved
    Assert-Trial ($dbHash -eq (Get-FileHash -LiteralPath $db).Hash) '재설치 전후 DB 해시'
    $report.reinstall_db_hash_equal=$true
    $running=Start-TrialLink 'Programs'
    Wait-Ready
    [void](Wait-Trial {Find-ObjectById (Get-Surface) 'pick-folder'} '재설치 직후 기존 프로젝트 인식' 6)
    Test-Preserved
    $report.start_link_icons=@(Get-TaskItems).Count
    Assert-Trial ($report.start_link_icons -eq 1) '작업 표시줄 단일 아이콘'
    $second=Start-TrialLink 'Desktop'
    Assert-Trial ($second.WaitForExit(8000) -and $second.ExitCode -eq 0) '중복 실행 차단'
    $report.after_secondary_icons=@(Get-TaskItems).Count
    Assert-Trial ($report.after_secondary_icons -eq 1) '작업 표시줄 단일 아이콘'
    $report.reopened=$true
    Save-DiagnosticWindow $running.MainWindowHandle 'reopened.png'
    Write-Output "보존·재인식 및 바로가기 통과"
}
