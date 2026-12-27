# 격리 설치 전용. 별도 설치 경로·인자·프로세스를 확인한 뒤 시험 바로가기만 조작한다.
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
if (!('ArkShellProbe' -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ArkShellProbe {
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(long point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
    public static bool UnderTray(int x,int y,int expected) {
        IntPtr window=WindowFromPoint(((long)y<<32)|(uint)x);
        IntPtr tray=FindWindow("Shell_TrayWnd",null);
        int owner, child;
        return tray!=IntPtr.Zero && window!=IntPtr.Zero && GetAncestor(window,2)==tray &&
           GetWindowThreadProcessId(tray,out owner)!=0 && owner==expected &&
           GetWindowThreadProcessId(window,out child)!=0 && child==expected;
    }
    [DllImport("dwmapi.dll")] public static extern int DwmFlush();
    [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string name);
    [DllImport("shell32.dll",CharSet=CharSet.Unicode,ExactSpelling=true)] private static extern IntPtr CommandLineToArgvW(string text,out int count);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr pointer);
    public static bool IsTrial(string commandLine,string profile) {
        if (String.IsNullOrEmpty(commandLine)) return false;
        int count;
        var argv = CommandLineToArgvW(commandLine,out count);
        if (argv==IntPtr.Zero) return false;
        try {
            return count==3 && Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv,IntPtr.Size))=="--sandbox"
                && String.Equals(Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv,2*IntPtr.Size)),profile,StringComparison.OrdinalIgnoreCase);
        } finally { LocalFree(argv); }
    }
    private delegate bool EnumCallback(IntPtr h,IntPtr arg);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumCallback fn,IntPtr arg);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h,out int processId);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr h,System.Text.StringBuilder name,int maxCount);
    public static IntPtr[] VisibleWindows(int processId) {
        var handles = new System.Collections.Generic.List<IntPtr>();
        if (!EnumWindows(delegate(IntPtr h,IntPtr arg) {
            int id;
            GetWindowThreadProcessId(h,out id);
            if (id==processId && IsWindowVisible(h)) handles.Add(h);
            return true;
        },IntPtr.Zero)) throw new InvalidOperationException();
        return handles.ToArray();
    }
    public static string Title(IntPtr h) {
        var title = new System.Text.StringBuilder(256);
        GetWindowText(h,title,title.Capacity);
        return title.ToString();
    }
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h,int which);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h,int index);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint x,uint y,uint d,IntPtr extra);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
}
"@
}

function Assert-ArkShell([bool]$Valid,[string]$Message) { if (!$Valid) { throw $Message } }
function Wait-ArkShell([scriptblock]$Check,[string]$Message,[int]$Seconds=15) {
    $timer=[Diagnostics.Stopwatch]::StartNew()
    do {
        try { $result=& $Check; if ($result) { return $result } }
        catch [Windows.Automation.ElementNotAvailableException] {}
        [Threading.Thread]::Sleep(125)
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw "셸 응답 시간 초과 ($Message)"
}
function Get-ArkTrialId([string]$Exe,[string]$TrialProfile) {
    $temp=[IO.Path]::GetTempPath()
    $leaf=Split-Path -Leaf $TrialProfile
    Assert-ArkShell ($leaf -match '^ArkFlow-M1C-([a-f0-9]{32})$' -and $TrialProfile -eq (Join-Path $temp $leaf)) '시험 프로필이 아닙니다.'
    $id=$leaf.Substring('ArkFlow-M1C-'.Length)
    $expected=Join-Path $temp "ArkFlow-Install-$leaf\ArkFlowApp\current"
    Assert-ArkShell ($Exe -eq (Join-Path $expected 'ArkFlow.exe') -and [IO.File]::Exists((Join-Path $expected 'sq.version'))) '격리 설치본이 아닙니다.'
    foreach ($part in @($TrialProfile,$Exe)) {
        $item=Get-Item -LiteralPath $part -Force
        while ($item) {
            Assert-ArkShell (!$item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) '설치 경로에 연결 지점이 있습니다.'
            if ($item -is [IO.DirectoryInfo]) {$item=$item.Parent} else {$item=$item.Directory}
        }
    }
    return $id
}
function Get-ArkHost([string]$Exe,[string]$TrialProfile) {
    $apps=@(Get-Process -Name ArkFlow -ErrorAction SilentlyContinue)
    if (!$apps.Count) { return }
    Assert-ArkShell ($apps.Count -eq 1 -and $apps[0].Path -eq $Exe) '다른 실행 인스턴스가 있습니다.'
    $proc=Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$($apps[0].Id)"
    Assert-ArkShell ($proc.ExecutablePath -eq $Exe -and [ArkShellProbe]::IsTrial($proc.CommandLine,$TrialProfile)) '시험 프로필 인자 누락'
    return $apps[0]
}
function Get-ArkTaskIcons {
    $ui=[Windows.Automation.AutomationElement]
    $bar=[ArkShellProbe]::FindWindow('Shell_TrayWnd',$null)
    Assert-ArkShell ($bar -ne [IntPtr]::Zero) '작업 표시줄을 찾지 못했습니다.'
    $selector=[Windows.Automation.PropertyCondition]::new($ui::ControlTypeProperty,[Windows.Automation.ControlType]::Button)
    $ui::FromHandle($bar).FindAll([Windows.Automation.TreeScope]::Descendants,$selector) |
        Where-Object { $_.Current.Name -like 'ArkFlow*' -or $_.Current.AutomationId -like '*ArkFlow.Desktop*' }
}
function Get-ArkWindows([int]$ProcessId) {
    # WPF 소유 창은 자동화 트리의 자식으로 보일 수도 있으므로 실제 최상위 핸들을 열거한다.
    foreach ($handle in [ArkShellProbe]::VisibleWindows($ProcessId)) {
        $owner=[ArkShellProbe]::GetWindow($handle,4)
        $style=[ArkShellProbe]::GetWindowLong($handle,-20)
        $candidate=($style -band 0x40000) -or ($owner -eq [IntPtr]::Zero -and !($style -band 0x80))
        [pscustomobject]@{Handle=$handle; Owner=$owner; Candidate=$candidate; Name=[ArkShellProbe]::Title($handle)}
    }
}

# 실제 첫 저장 위치 창이 떠 있는 동안에만 호출한다. 등록 후 본창 결과와 동일한 시험 회차로 묶는다.
function Measure-ArkShellOwner {
    param([string]$Exe,[Alias('Profile')][string]$TrialProfile,[string]$Evidence)
    $id=Get-ArkTrialId $Exe $TrialProfile
    $app=Get-ArkHost $Exe $TrialProfile
    Assert-ArkShell ($null -ne $app) '최초 설정 시험 프로세스가 없습니다.'
    $wins=@(Get-ArkWindows $app.Id)
    $popup=@($wins | Where-Object Name -eq 'ArkFlow 시작')
    $main=@($wins | Where-Object Candidate)
    Assert-ArkShell ($popup.Count -eq 1 -and !$popup[0].Candidate -and $main.Count -eq 1 -and $main[0].Handle -eq $popup[0].Owner) '온보딩 소유 창 또는 보조 창 특성이 다릅니다.'
    [void](Wait-ArkShell { @(Get-ArkTaskIcons).Count -ge 1 } '최초 설정 아이콘')
    $count=@(Get-ArkTaskIcons).Count
    Assert-ArkShell ($count -eq 1) '최초 설정 보조 창 아이콘 중복'
    @{trial_id=$id; owner_verified=$true; dialog_icons=$count; taskbar_candidates=$main.Count} |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Evidence 'shell-owner.json') -Encoding UTF8
}

function Invoke-ArkTaskMouse($Button,[switch]$Right) {
    # 작업 표시줄 재정렬 중 클릭하지 않는다. 동일한 앱 단추 하나를 두 합성 프레임에서 다시 확인한다.
    $originId=$Button.Current.AutomationId
    $ownerPid=$Button.Current.ProcessId
    $timer=[Diagnostics.Stopwatch]::StartNew()
    $prior=$null
    $stable=$false
    do {
        [void][ArkShellProbe]::DwmFlush()
        $buttons=@(Get-ArkTaskIcons)
        if ($buttons.Count -ne 1) {$prior=$null; continue}
        $button=$buttons[0]
        $now=$button.Current
        $rect=$now.BoundingRectangle
        if ($now.ProcessId -ne $ownerPid -or $now.AutomationId -ne $originId -or
            $rect.Width -le 4 -or $rect.Height -le 4 -or $now.IsOffscreen) {$prior=$null; continue}
        if (!$prior -or !$prior.Equals($rect)) {$prior=$rect; continue}
        $x=[int]($rect.Left+[Math]::Min(44,$rect.Width/2))
        $y=[int]($rect.Top+$rect.Height/2)
        Assert-ArkShell ([ArkShellProbe]::SetCursorPos($x,$y)) '포인터 이동 실패'
        [void][ArkShellProbe]::DwmFlush()
        # FromPoint의 접근성 공급자와 실제 표시 HWND의 프로세스가 다를 수 있다.
        # 좌표의 실제 최상위 HWND와 UIA 단추 전체의 교차를 함께 확인한다.
        $bar=[ArkShellProbe]::FindWindow('Shell_TrayWnd',$null)
        $tray=[Windows.Automation.AutomationElement]::FromHandle($bar)
        $buttonsInTray=[Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Button)
        $candidates=@($tray.FindAll([Windows.Automation.TreeScope]::Descendants,$buttonsInTray) |
            Where-Object { !$_.Current.IsOffscreen -and $_.Current.BoundingRectangle.Contains([double]$x,[double]$y) })
        $hit=$candidates.Count -eq 1 -and [ArkShellProbe]::UnderTray($x,$y,$ownerPid) -and
            $candidates[0].Current.ProcessId -eq $ownerPid -and $candidates[0].Current.Name -eq $now.Name -and
            $candidates[0].Current.AutomationId -eq $originId -and $candidates[0].Current.BoundingRectangle.Equals($rect)
        $still=$button.Current.BoundingRectangle.Equals($rect)
        $pointer=[System.Windows.Forms.Cursor]::Position
        $stable=$hit -and $still -and $pointer.X -eq $x -and $pointer.Y -eq $y
    }while(!$stable -and $timer.Elapsed.TotalSeconds -lt 6)
    Assert-ArkShell $stable "작업 표시줄 위치 검증 실패 (일치 $hit, 정지 $still, 목표 $x $y, 실제 $pointer 단추 $($candidates.Count) HWND $([ArkShellProbe]::UnderTray($x,$y,$ownerPid)) 소유 $($candidates[0].Current.ProcessId -eq $ownerPid))"
    $buttonFlag=if ($Right) {8} else {2}
    [ArkShellProbe]::mouse_event($buttonFlag,0,0,0,[IntPtr]::Zero)
    [ArkShellProbe]::mouse_event($buttonFlag * 2,0,0,0,[IntPtr]::Zero)
}

function Get-ArkPinned {
    $folder=Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
    if (![IO.Directory]::Exists($folder)) { return }
    $shortcuts=New-Object -ComObject WScript.Shell
    foreach ($file in Get-ChildItem -LiteralPath $folder -Filter '*.lnk' -Force -File) {
        if ($file.Name -like 'ArkFlow*' -or $shortcuts.CreateShortcut($file.FullName).TargetPath -like '*\ArkFlow.exe') {
            $file.FullName
        }
    }
}
function Get-ArkStartPath([string]$Id) {
    Assert-ArkShell ($Id -match '^[a-f0-9]{32}$') '시험 식별자 오류'
    return Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)) ('ArkFlow M5 '+$Id.Substring(0,8)+'.lnk')
}
function Set-ArkPin([string]$LinkName,[switch]$Remove) {
    $icons=@(Get-ArkTaskIcons)
    Assert-ArkShell ($icons.Count -eq 1) '고정 대상이 하나가 아닙니다.'
    Invoke-ArkTaskMouse $icons[0] -Right
    $pattern=if ($Remove) {'작업 표시줄에서 (고정 )?(제거|해제|분리)|Unpin from taskbar'} else {'작업 표시줄에 고정|^Pin to taskbar'}
    $allowed=@('explorer','ShellExperienceHost','ShellHost','StartMenuExperienceHost','ShellAppRuntime','ShellExperienceHostBroker')
    $action=Wait-ArkShell {
        $node=[Windows.Automation.AutomationElement]::FocusedElement
        if (!$node) { return }
        $focusId=$node.Current.ProcessId
        if ((Get-Process -Id $focusId -ErrorAction SilentlyContinue).Name -notin $allowed) { return }
        for ($i=0; $i -lt 7 -and $node -and $node.Current.ProcessId -eq $focusId; $i++) {
            $options=@($node.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) |
                Where-Object { !$_.Current.IsOffscreen -and $_.Current.ProcessId -eq $focusId })
            if ($options | Where-Object { $_.Current.Name -eq $LinkName }) {
                foreach ($option in $options) {
                    if ($option.Current.Name -match $pattern -and $option.Current.IsEnabled) {
                        $invoke=$null
                        if ($option.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$invoke)) { return $invoke }
                    }
                }
            }
            $node=[Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($node)
        }
    } '시험 바로가기의 고정 메뉴' 8
    $action.Invoke()
}

function Invoke-ShellChecks {
    param([string]$Exe,[Alias('Profile')][string]$TrialProfile,[string]$StartShortcut,[string]$Evidence,[string]$DataRoot)
    $ErrorActionPreference='Stop'
    $id=Get-ArkTrialId $Exe $TrialProfile
    $aux=Get-Content -LiteralPath (Join-Path $Evidence 'shell-owner.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-ArkShell ($aux.trial_id -eq $id -and $aux.owner_verified -and $aux.taskbar_candidates -eq 1 -and $aux.dialog_icons -eq 1) '이번 시험의 보조 창 측정값이 없습니다.'
    $area=Join-Path ([IO.Path]::GetTempPath()) ('ArkFlow-Install-'+(Split-Path $TrialProfile -Leaf))
    . (Join-Path $PSScriptRoot 'review.ps1')
    $m5=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\sandbox\m5'))
    [void](Get-InstalledReviewTarget $Exe $m5)
    $expectedRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\..\sandbox\m1c\profiles\$id"))
    Assert-ArkShell ($StartShortcut -eq (Join-Path $area 'Programs\ArkFlow.lnk') -and $DataRoot -eq $expectedRoot) '시험 설치 대상이 아닙니다.'
    $desktopLink=Join-Path $area 'Desktop\ArkFlow.lnk'
    $shellApp=New-Object -ComObject Shell.Application
    $shortcutApi=New-Object -ComObject WScript.Shell
    $argsExpected='--sandbox "'+$TrialProfile+'"'
    $registeredLink=Get-ArkStartPath $id
    $displayName=[IO.Path]::GetFileNameWithoutExtension($registeredLink)
    $reportPath=Join-Path $Evidence 'shell.json'
    $metrics=[ordered]@{
        trial_id=$id; status='FAILED'; dialog_icons=$aux.dialog_icons; auxiliary_icons=($aux.dialog_icons-1)
        direct_icons=$null; start_menu_icons=$null; pin_icons=$null; temporary_link_removed=$false
        initial_pins=$null; remaining_pins=$null; unpin_after_removal=$false
    }
    $state=@{app=$null; pinRequested=$false; copied=$false; cursor=$null}
    function Test-VerifiedLink([string]$File) {
        if (!$File -or ![IO.File]::Exists($File) -or [IO.File]::GetAttributes($File).HasFlag([IO.FileAttributes]::ReparsePoint)) { return $false }
        $item=$shortcutApi.CreateShortcut($File)
        return $item.TargetPath -eq $Exe -and $item.Arguments -eq $argsExpected
    }
    function Test-AppId([string]$File) {
        $folder=$shellApp.NameSpace((Split-Path $File -Parent))
        return $folder.ParseName((Split-Path $File -Leaf)).ExtendedProperty('System.AppUserModel.ID') -eq 'ArkFlow.Desktop'
    }
    function Confirm-ArkLaunch {
        $rootRecord=Get-Content -Raw -LiteralPath (Join-Path $TrialProfile 'bootstrap.json') -Encoding UTF8 | ConvertFrom-Json
        Assert-ArkShell ($rootRecord.data_root -eq $DataRoot -and [IO.File]::Exists((Join-Path $DataRoot 'Workspace\arkflow.sqlite3'))) '시험 저장 위치 불일치'
        Assert-ArkShell (!(Get-Process -Name ArkFlow -ErrorAction SilentlyContinue)) '다른 창이 실행 중입니다.'
        Assert-ArkShell ((Test-VerifiedLink $StartShortcut) -and (Test-AppId $StartShortcut)) '시험 설치 링크가 변경되었습니다.'
        if ($state.copied) { Assert-ArkShell ((Test-VerifiedLink $registeredLink) -and (Test-AppId $registeredLink)) '임시 메뉴 연결이 변경되었습니다.' }
    }
    function Wait-ArkReady {
        $app=Wait-ArkShell { Get-ArkHost $Exe $TrialProfile } '격리 실행 인스턴스'
        # Explorer가 시작한 인스턴스는 종료 전에 검증된 프로세스 핸들을 확보한다.
        $state.app=$app
        $state.handle=$app.Handle
        [void](Wait-ArkShell {
            $app.Refresh()
            if ($app.HasExited) { throw '시험 앱이 일찍 종료되었습니다.' }
            $app.MainWindowHandle -ne [IntPtr]::Zero -and $app.MainWindowTitle -eq 'ArkFlow'
        } '최종 작업 화면' 30)
        $engine=@(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$($app.Id) AND Name='python.exe'")
        Assert-ArkShell ($engine.Count -eq 1 -and $engine[0].CommandLine.Contains($DataRoot)) '시험 내장 서버의 데이터 경로 불일치'
        $windows=@(Get-ArkWindows $app.Id | Where-Object Candidate)
        Assert-ArkShell ($windows.Count -eq 1 -and $windows[0].Handle -eq $app.MainWindowHandle) '창 소유 관계 불일치'
        [void](Wait-ArkShell { @(Get-ArkTaskIcons).Count -ge 1 } '작업 표시줄 아이콘')
        $count=@(Get-ArkTaskIcons).Count
        Assert-ArkShell ($count -eq 1) '여러 작업 표시줄 아이콘 감지'
        return $count
    }
    function Close-ArkHost {
        $app=$state.app
        if (!$app) { return }
        if (!$app.HasExited) {
            $own=Get-ArkHost $Exe $TrialProfile
            Assert-ArkShell ($own.Id -eq $app.Id) '실행 창 소유 확인 실패'
            Assert-ArkShell ($app.CloseMainWindow() -and $app.WaitForExit(18000)) '시험 창 종료 대기 실패'
        }
        [uint32]$exitStatus=259
        Assert-ArkShell ([ArkShellProbe]::GetExitCodeProcess($state.handle,[ref]$exitStatus) -and $exitStatus -eq 0) '시험 앱 종료 코드 불일치'
        $app.Dispose()
        $state.app=$null
    }
    function Wait-ArkBarEmpty {
        [void](Wait-ArkShell { @(Get-ArkTaskIcons).Count -eq 0 } '작업 표시줄 종료')
        Assert-ArkShell (@(Get-ArkPinned).Count -eq 0) '기존 고정 항목 감지'
    }
    $previous=[ArkShellProbe]::SetThreadDpiAwarenessContext([IntPtr](-4))
    try {
        $metrics.initial_pins=@(Get-ArkPinned).Count
        Assert-ArkShell ($metrics.initial_pins -eq 0) '기존 고정 항목이 있어 시험을 중단합니다.'
        Assert-ArkShell ((Test-VerifiedLink $desktopLink) -and (Test-AppId $desktopLink)) '격리 바탕화면 링크가 올바르지 않습니다.'
        Assert-ArkShell (!(Test-Path -LiteralPath $registeredLink) -and !$shellApp.NameSpace('shell:AppsFolder').ParseName('ArkFlow.Desktop')) '기존 시작 메뉴 등록이 있습니다.'
        $metrics.app_user_model_id='ArkFlow.Desktop'
        Wait-ArkBarEmpty
        Confirm-ArkLaunch

        $start=[Diagnostics.ProcessStartInfo]::new($Exe,$argsExpected)
        $start.UseShellExecute=$false
        $start.WorkingDirectory=Split-Path $Exe -Parent
        $start.EnvironmentVariables['WEBVIEW2_USER_DATA_FOLDER']=Join-Path $TrialProfile 'WebView2'
        $start.EnvironmentVariables['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']='--disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'
        $state.app=[Diagnostics.Process]::Start($start)
        $metrics.direct_icons=Wait-ArkReady
        Close-ArkHost
        Wait-ArkBarEmpty

        # 실제 바탕화면에는 쓰지 않는다. 시험 프로필 인자가 있는 검증된 설치 바로가기 하나만 복사한다.
        [IO.File]::Copy($StartShortcut,$registeredLink,$false)
        $state.copied=$true
        [void](Wait-ArkShell {
            $resolved=@(foreach ($shortcut in $shellApp.NameSpace('shell:AppsFolder').Items()) { if ($shortcut.Path -eq 'ArkFlow.Desktop') { $shortcut } })
            $resolved.Count -eq 1 -and $resolved[0].Name -eq $displayName
        } '임시 시작 메뉴 등록')
        Confirm-ArkLaunch
        [void][Diagnostics.Process]::Start((Join-Path $env:WINDIR 'explorer.exe'),'shell:AppsFolder\ArkFlow.Desktop')
        $metrics.start_menu_icons=Wait-ArkReady
        Assert-ArkShell (@(Get-ArkPinned).Count -eq 0 -and (Test-VerifiedLink $registeredLink)) '고정 전 대상이 변경되었습니다.'
        $state.cursor=[System.Windows.Forms.Cursor]::Position
        $state.pinRequested=$true
        Set-ArkPin $displayName
        $pin=Wait-ArkShell { Get-ArkPinned } '시험 고정 링크'
        Assert-ArkShell (@($pin).Count -eq 1 -and (Test-VerifiedLink $pin)) '작업 표시줄의 격리 인자가 올바르지 않습니다.'
        Close-ArkHost

        # 기동 단추가 고정 바로가기 상태로 바뀐 후 실제 단추를 사용한다.
        $button=Wait-ArkShell {
            $icons=@(Get-ArkTaskIcons)
            if ($icons.Count -eq 1 -and $icons[0].Current.Name.StartsWith($displayName,[StringComparison]::OrdinalIgnoreCase)) {return $icons[0]}
        } '고정 단추 전환'
        Confirm-ArkLaunch
        Assert-ArkShell ((Test-VerifiedLink $pin) -and @(Get-ArkPinned).Count -eq 1) '시험 고정 대상이 변경되었습니다.'
        Invoke-ArkTaskMouse $button
        $metrics.pin_icons=Wait-ArkReady
        Close-ArkHost
        $metrics.status='AWAITING_CLEANUP'
    } catch {
        $metrics.failure_line=$_.InvocationInfo.ScriptLineNumber
        Write-Warning ("셸 단계 실패 {0}: {1}" -f $metrics.failure_line,$_.Exception.Message)
        throw
    } finally {
        try {
            Close-ArkHost
        } finally {
            try {
                if ($state.pinRequested) {
                    $remaining=@(Get-ArkPinned)
                    if ($remaining.Count -eq 1 -and (Test-VerifiedLink $registeredLink) -and (Test-VerifiedLink $remaining[0])) {
                        try {
                            Set-ArkPin $displayName -Remove
                            [void](Wait-ArkShell { @(Get-ArkPinned).Count -eq 0 } '시험 링크 고정 해제')
                        } catch {
                            # 셸 메뉴가 제거를 지원하지 않으면 설치 제거 뒤 잔존 여부를 반드시 다시 판정한다.
                            $metrics.unpin_after_removal=$true
                        }
                    }
                }
            } finally {
                try {
                    if ($state.cursor) { [System.Windows.Forms.Cursor]::Position=$state.cursor }
                    if ($state.copied -and (Test-VerifiedLink $registeredLink)) { Remove-Item -LiteralPath $registeredLink -Force }
                    $metrics.temporary_link_removed=!(Test-Path -LiteralPath $registeredLink)
                } finally {
                    [void][ArkShellProbe]::SetThreadDpiAwarenessContext($previous)
                    $metrics | ConvertTo-Json | Set-Content -LiteralPath $reportPath -Encoding UTF8
                }
            }
        }
    }
}

function Assert-ArkShellCleanup([string]$Evidence) {
    $path=Join-Path $Evidence 'shell.json'
    $metrics=Get-Content -LiteralPath $path -Encoding UTF8 -Raw | ConvertFrom-Json
    $formerLink=Get-ArkStartPath $metrics.trial_id
    [void](Wait-ArkShell { @(Get-ArkTaskIcons).Count -eq 0 -and @(Get-ArkPinned).Count -eq 0 } '제거 후 고정 항목 정리')
    Assert-ArkShell (!(Test-Path -LiteralPath $formerLink) -and $metrics.temporary_link_removed) '시험 시작 메뉴 항목이 남아 있습니다.'
    Assert-ArkShell ($metrics.status -eq 'AWAITING_CLEANUP' -and $metrics.direct_icons -eq 1 -and $metrics.start_menu_icons -eq 1 -and $metrics.pin_icons -eq 1 -and $metrics.auxiliary_icons -eq 0) '셸 검증 미완료'
    $metrics.remaining_pins=@(Get-ArkPinned).Count
    Assert-ArkShell ($metrics.remaining_pins -eq 0) '고정 해제 확인 실패'
    $metrics.status='PASS'
    $metrics | ConvertTo-Json | Set-Content -LiteralPath $path -Encoding UTF8
}
