param(
    [switch]$ShellCheck,
    [switch]$Fresh,
    [ValidateSet('both','default','custom')][string]$Scenario='both',
    [switch]$SkipDefault,
    [switch]$SkipInstalledCore
)
# PKG-01/02. 준비된 RC만 일반 사용자로 설치한다. 설치·검증·제거마다 새 시험 ID만 허용한다.
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
$qa=Join-Path $repo 'sandbox\v122'
$version=(Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repo 'version.json') | ConvertFrom-Json).version
$analysisHash=(Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repo 'server\analysis.lock.json') | ConvertFrom-Json).environment_sha256
$checker=Join-Path $PSScriptRoot 'check_install.py'
$profileArgs=@()
if ($Fresh) { $profileArgs+='--fresh' }
$UpgradeFixture=!$Fresh
if($env:ARKFLOW_LEGACY){throw '레거시 실행 설정을 비운 상태에서 시작하세요.'}
. (Join-Path $PSScriptRoot 'upgrade.ps1')
$evidence=Join-Path $qa 'evidence'
$dist=Join-Path $qa 'dist'
$setup=Join-Path $dist "ArkFlow-Setup-v$version-win-x64.exe"
$registration='Software\Microsoft\Windows\CurrentVersion\Uninstall\ArkFlow'
$temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$stamp=Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $evidence 'velopack.json') | ConvertFrom-Json
$sum=Get-Content -Encoding ASCII -Raw -LiteralPath (Join-Path $dist 'SHA256SUMS.txt')
if ($sum.Trim() -cnotmatch ('^([0-9a-f]{64})  '+[regex]::Escape([IO.Path]::GetFileName($setup))+'$')) {throw '설치 파일 검증 목록이 올바르지 않습니다.'}
$expected=$Matches[1]
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
if ($ShellCheck) {. (Join-Path $PSScriptRoot 'shell.ps1')}
function Assert-Trial($Value,[string]$Message) {if(!$Value){throw $Message}}
function Get-InstallOwner {
    $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registration)
    if(!$key){return ''}
    try {return $key.GetValue('InstallLocation','unknown')} finally {$key.Dispose()}
}
function Start-TrialProcess([string]$Path,[string]$Arguments,[switch]$Observe) {
    $info=[Diagnostics.ProcessStartInfo]::new($Path,$Arguments)
    $info.UseShellExecute=$false
    $info.WorkingDirectory=Split-Path $Path -Parent
    $info.EnvironmentVariables['LOCALAPPDATA']=$profilePath
    $info.EnvironmentVariables['WEBVIEW2_USER_DATA_FOLDER']=Join-Path $profilePath 'WebView2'
    $info.EnvironmentVariables['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']='--disable-background-networking --disable-component-update --no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"'
    if ($Observe) {$info.EnvironmentVariables['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS']+=' --remote-debugging-port=0'}
    return [Diagnostics.Process]::Start($info)
}
function Invoke-TrialSetup([int]$ExpectedExit=0) {
    $owner=Get-InstallOwner
    Assert-Trial (!$owner -or $owner -eq $installation) '다른 설치가 등록되어 있습니다.'
    Assert-Trial ((Get-FileHash -LiteralPath $setup).Hash -eq $expected) '설치기 해시 불일치'
    $process=Start-TrialProcess $setup ('--sandbox "'+$profilePath+'"')
    try {
        Assert-Trial ($process.WaitForExit(300000)) '설치 대기 시간 초과'
        Assert-Trial ($process.ExitCode -eq $ExpectedExit) "설치 종료 코드 $($process.ExitCode)"
    } finally {$process.Dispose()}
    if ($ExpectedExit) {return}
    Assert-Trial ((Get-InstallOwner) -eq $installation) '설치 대상 불일치'
    $report.installation_count++
    Write-Output "Velopack 설치 $($report.installation_count) 완료"
    Assert-TrialLink 'Programs'
    Assert-TrialLink 'Desktop'
    Test-InstalledTree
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
function Assert-TrialLink([string]$Folder) {
    $path=Join-Path $area "$Folder\ArkFlow.lnk"
    $link=(New-Object -ComObject WScript.Shell).CreateShortcut($path)
    Assert-Trial ($link.TargetPath -eq $appPath -and $link.Arguments -eq ('--sandbox "'+$profilePath+'"')) '시험 인자가 없는 바로가기'
    $obj=(New-Object -ComObject Shell.Application).NameSpace((Split-Path $path -Parent)).ParseName('ArkFlow.lnk')
    Assert-Trial ($obj.ExtendedProperty('System.AppUserModel.ID') -eq 'ArkFlow.Desktop') '바로가기 앱 ID 누락'

}
function Test-InstalledTree {
    python -I -B (Join-Path $PSScriptRoot 'package.py') --verify-install $installation
    Assert-Trial ($LASTEXITCODE -eq 0) '설치본 대조 실패'
    $result=Get-Content -LiteralPath (Join-Path $evidence 'installed.json') -Encoding UTF8 -Raw | ConvertFrom-Json
    Assert-Trial ($result.status -eq 'PASS' -and $result.current_files -gt 0) '설치 검사 증빙 누락'
    $report.verified_files=$result.current_files
    $report.full_verifications++
}
function Assert-TrialParents([string]$Path) {
    $folder=[IO.DirectoryInfo]::new($Path)
    while ($folder) {
        if ($folder.Exists -and $folder.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw '시험 위치에 연결 지점이 있습니다.'
        }
        $folder=$folder.Parent
    }
}
function Wait-ArkReadyState {
    [void](Wait-Trial {
        $running.Refresh()
        if ($running.HasExited) { throw "호스트 종료 $($running.ExitCode)" }
        $running.MainWindowTitle -eq 'ArkFlow'
    } 'RC 화면 준비' 45)
    $engine=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($running.Id) AND Name='python.exe'")
    $backend=Join-Path $current 'runtime\python.exe'
    $analyzer=Join-Path $dataPath "Analysis\environments\$analysisHash\python.exe"
    Assert-Trial (@($engine | Where-Object { $_.ExecutablePath -notin @($backend,$analyzer) }).Count -eq 0) '등록되지 않은 분석 프로세스'
    Assert-Trial (@($engine | Where-Object { $_.ExecutablePath -eq $analyzer }).Count -le 1) '사전 설치 중 분석 프로세스 중복'
    $engine=@($engine | Where-Object { $_.ExecutablePath -eq $backend })
    Assert-Trial ($engine.Count -eq 1 -and $engine[0].CommandLine.Contains($dataPath)) '서버 데이터 위치 불일치'
    Assert-Trial ($engine[0].ExecutablePath -eq (Join-Path $current 'runtime\python.exe')) '설치본 서버 불일치'
    Assert-Trial ((Get-Content -LiteralPath $pointer -Raw -Encoding UTF8 | ConvertFrom-Json).data_root -eq $dataPath) '부트스트랩 데이터 위치 불일치'
    Assert-Trial ((Test-Path -LiteralPath $db) -and (Test-Path -LiteralPath (Join-Path $profilePath 'WebView2'))) '캐시 또는 DB 누락'
    if ($custom) {
        Assert-Trial (!(Test-Path -LiteralPath (Join-Path $profilePath 'Workspace'))) '지정 드라이브 외부에 DB 생성'
    }
}
function Close-ArkTrial {
    if ($running -and !$running.HasExited) {
        $cancel=Find-WindowItem 'CancelLocation'
        if ($cancel) {Invoke-UiButton $cancel; [void]$running.WaitForExit(3000)}
        if (!$running.HasExited) {[void]$running.CloseMainWindow()}
    }
    if ($running) {
        Assert-Trial ($running.WaitForExit(25000) -and $running.ExitCode -eq 0) '설치본 정상 종료 실패'
    }
}
function Test-SameRecord($Left,$Right) {
    return ($Left | ConvertTo-Json -Depth 10 -Compress) -ceq ($Right | ConvertTo-Json -Depth 10 -Compress)
}
function Assert-Preserved([string]$When,[int]$Backups) {
    $actual=python -I -B -X utf8 $checker snapshot $trialId $kind $Backups @profileArgs
    Assert-Trial ($LASTEXITCODE -eq 0 -and $actual) "$When 저장소 검사 실패"
    $checkpoint=$actual | ConvertFrom-Json
    $snap=$checkpoint.snapshot
    $prior=$report.snapshot
    Assert-Trial ($prior.user_version -eq 2 -and $snap.user_version -eq 2 -and
        (Test-SameRecord $snap $prior)) "$When 사용자 자료 또는 DB 해시 불일치"
    if ($When -eq 'after_upgrade') { $report.after_upgrade=$snap }
    # 같은 내용의 백업도 파일명 지문을 포함해 이후 단계에서 각각 재확인한다.
    $proof=$checkpoint.backups
    Assert-Trial ($proof.count -eq $Backups -and $proof.files.Count -eq $Backups) "$When 백업 전이 불일치"
    $lastStep=@($report.backup_steps.Keys)[-1]
    foreach ($old in $report.backup_steps[$lastStep].files) {
        $match=@($proof.files | Where-Object { $_.name_sha256 -ceq $old.name_sha256 })
        Assert-Trial ($match.Count -eq 1 -and (Test-SameRecord $match[0] $old)) "$When 기존 백업 또는 메타데이터 변경"
    }
    $report.backup_steps[$When]=$proof
    Assert-Environments $When
    $report.preserved+=$When
    $report.backups=$Backups
    Write-Output "$When 합성 DB·시트·표·첨부·원본·결과·스킬·설정 대조 완료"
}
function Invoke-InstalledCore {
    $receipt=Join-Path $evidence 'installed-core.json'
    $marker=Join-Path $evidence 'installed-core-proof.json'
    if (!$SkipInstalledCore) {
        node (Join-Path $PSScriptRoot 'installed.mjs') $current
        Assert-Trial ($LASTEXITCODE -eq 0) '설치본 M3/M4 인수 실패'
        $proof=[ordered]@{setup_sha256=$expected; receipt_sha256=(Get-FileHash -LiteralPath $receipt).Hash}
        $proof | ConvertTo-Json | Set-Content -LiteralPath $marker -Encoding UTF8
    }
    $proof=Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-Trial ($proof.setup_sha256 -eq $expected -and $proof.receipt_sha256 -eq (Get-FileHash -LiteralPath $receipt).Hash) '동일한 설치본의 인수 증빙이 필요합니다.'
    $suites=@(Get-Content -LiteralPath $receipt -Raw -Encoding UTF8 | ConvertFrom-Json | ForEach-Object {$_})
    Assert-Trial ($suites.Count -eq 2 -and $suites[0].stage -eq 'm3' -and $suites[1].stage -eq 'm4') '설치본 핵심 시험 누락'
    foreach($suite in $suites) {
        Assert-Trial ($suite.report.exe_sha256 -eq (Get-FileHash -LiteralPath $appPath).Hash) '설치본과 인수 대상 불일치'
    }
    if (!$SkipInstalledCore) { Save-InstalledControls }
    $timeline=Join-Path $evidence 'timeline-installed\assistant-accept.json'
    $seal=Join-Path $evidence 'installed-timeline-proof.json'
    if (!$SkipInstalledCore) {
        node (Join-Path $PSScriptRoot '..\m3\accept.mjs') --installed $current --v122
        Assert-Trial ($LASTEXITCODE -eq 0) '설치본 타임라인 인수 실패'
        [ordered]@{setup_sha256=$expected;receipt_sha256=(Get-FileHash -LiteralPath $timeline).Hash} |
            ConvertTo-Json | Set-Content -LiteralPath $seal -Encoding UTF8
    }
    $timelineProof=Get-Content -LiteralPath $seal -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-Trial ($timelineProof.setup_sha256 -eq $expected -and
                  $timelineProof.receipt_sha256 -eq (Get-FileHash -LiteralPath $timeline).Hash) '설치본 타임라인 증빙 불일치'
    $report.installed_core=if ($SkipInstalledCore) {'verified_previous_receipt'} else {'executed'}
}
function Invoke-ProfileLifecycle([string]$kind) {
    $trialId=[Guid]::NewGuid().ToString('N')
    $custom=$kind -eq 'custom'
    $profilePath=Join-Path $temp "ArkFlow-M1C-$trialId"
    $area=Join-Path $temp "ArkFlow-Install-ArkFlow-M1C-$trialId"
    $installation=Join-Path $area 'ArkFlowApp'
    $current=Join-Path $installation 'current'
    $appPath=Join-Path $current 'ArkFlow.exe'
    $dataPath=if (!$custom) { $profilePath }
        elseif ($Fresh) { Join-Path $qa "profiles\$trialId" }
        else { Join-Path $qa "legacy\sandbox\m1c\profiles\$trialId" }
    $pointer=Join-Path $profilePath 'bootstrap.json'
    $db=Join-Path $dataPath 'Workspace\arkflow.sqlite3'
    $flags='--sandbox "'+$profilePath+'"'
    $report=[ordered]@{
        status='FAILED'; scenario=$kind; setup_sha256=$expected; admin=$false; isolated=$true
        profile_volume=[IO.Path]::GetPathRoot($profilePath).Substring(0,1)
        data_volume=[IO.Path]::GetPathRoot($dataPath).Substring(0,1)
        installation_count=0; removal_count=0; full_verifications=0; preserved=@()
        same_version_replacement=[bool]$Fresh; cleaned=$false; environments=@{}; environment_steps=[ordered]@{}
        environment_identity=[ordered]@{}; trials=[ordered]@{}; backup_steps=[ordered]@{}
    }
    $label=if ($Fresh) {'fresh'} else {'lifecycle'}
    $receipt=Join-Path $evidence "$label-$kind.json"
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $receipt -Encoding UTF8
    Assert-Trial (!$custom -or ($report.profile_volume -ne $report.data_volume)) '별도 볼륨이 필요합니다.'
    Assert-Trial (!(Get-InstallOwner)) '기존 설치 등록이 있어 중단했습니다.'
    $folders=@($profilePath,$area)
    if ($custom) {$folders+=$dataPath}
    foreach ($p in $folders) {
        Assert-TrialParents $p
        Assert-Trial (!(Test-Path -LiteralPath $p)) '시험 경로 중복'
    }
    $running=$null
    $shellStarted=$false
    $passed=$false
    $primary=$null
    $cleanupErrors=[Collections.Generic.List[string]]::new()
    try {
        Write-Output "일반 사용자 RC 설치 시험 $kind"
        foreach ($p in $folders) {[void][IO.Directory]::CreateDirectory($p)}
        if($UpgradeFixture){
            if($custom){Set-LegacyMarkers}
            Install-PreviousFixture
        } else {Invoke-TrialSetup}
        Assert-Trial (@(Get-ChildItem -Path "$dataPath\Analysis\environments\*\.complete" -Force -ErrorAction SilentlyContinue).Count -eq 0) '이미 설치된 분석 환경'
        $running=Start-TrialProcess $appPath $flags
        $rootBox=Wait-Trial {Find-WindowItem 'DataRoot'} '첫 저장 위치 선택' 25
        Assert-Trial ($rootBox.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -eq $profilePath) '기본 시험 위치 불일치'
        if ($custom) {
            if ($ShellCheck -and $Fresh) {Measure-ArkShellOwner -Exe $appPath -Profile $profilePath -Evidence $evidence}
            Set-UiValue $rootBox $dataPath
        }
        Invoke-UiButton (Find-WindowItem 'StartWorkspace')
        Wait-ArkReadyState
        Close-ArkTrial
        $report.first_launch=$true
        if ($custom -and $Fresh) {
            if ($ShellCheck) {
                $shellStarted=$true
                Invoke-ShellChecks -Exe $appPath -Profile $profilePath -StartShortcut (Join-Path $area 'Programs\ArkFlow.lnk') -Evidence $evidence -DataRoot $dataPath
            }
            Invoke-InstalledCore
        }
        # 고정 프로필·지정 드라이브에서 각각 오프라인 분석 환경을 최초 설치하고 실제로 실행한다.
        if ($UpgradeFixture) {
            $env:ARKFLOW_LEGACY='v120'
            try { node (Join-Path $PSScriptRoot '..\m3\accept.mjs') --lifecycle $trialId $kind --upgrade-fixture }
            finally { $env:ARKFLOW_LEGACY=$null }
        } else {
            node (Join-Path $PSScriptRoot '..\m3\accept.mjs') --lifecycle $trialId $kind
        }
        Assert-Trial ($LASTEXITCODE -eq 0) '설치본의 기본 자료 또는 오프라인 분석 실행 확인 실패'
        $report.analysis_acceptance=if($UpgradeFixture){"life-previous-$kind/assistant-accept.json"}else{"life-$kind/assistant-accept.json"}
        $runtime=Join-Path $current 'runtime\python.exe'
        $reference=& $runtime -I -B -X utf8 $checker seed $trialId $kind 0 @profileArgs
        Assert-Trial ($LASTEXITCODE -eq 0 -and $reference) '시트·첨부·설정·분석 결과 보존 기준 생성 실패'
        $baseline=$reference | ConvertFrom-Json
        $report.snapshot=$baseline.snapshot
        $report.backup_steps['seed']=$baseline.backups
        Assert-Trial ($baseline.backups.count -eq 0 -and $baseline.backups.files.Count -eq 0) '초기 백업은 비어 있어야 합니다.'
        Assert-Environments 'seed'
        if ($UpgradeFixture) {
            $before=(Get-Item -LiteralPath $appPath).CreationTimeUtc
            $guard=[IO.File]::Open($db,'Open','Read','None')
            try { Invoke-TrialSetup 3 } finally { $guard.Dispose() }
            Test-PreviousFixture
            Assert-Trial ($before -eq (Get-Item -LiteralPath $appPath).CreationTimeUtc) '백업 실패 시 선행 설치가 교체됨'
            Assert-Preserved 'previous_blocked' 0
            $report.previous_backup_failure_aborted=$true
        }
        $running=Start-TrialProcess $appPath $flags
        Wait-ArkReadyState
        Invoke-TrialSetup
        Assert-Trial ($running.WaitForExit(10000) -and $running.ExitCode -eq 0) '설치 요청에 따른 기존 창 정상 종료 실패'
        $report.close_before_replace=$true
        Assert-Trial (([xml](Get-Content -LiteralPath (Join-Path $current 'sq.version') -Raw -Encoding UTF8)).package.metadata.version -eq $version) '설치 후 버전 확인 실패'
        $report.to_version=$version
        Assert-Preserved 'upgrade' 1
        $afterLaunch=1
        $afterReinstall=$afterLaunch+1
        if ($UpgradeFixture) {
            if ($custom) { Invoke-InstalledCore }
            Invoke-AnalysisTrial 'after_upgrade' $afterLaunch
            $result=& $runtime -I -B -X utf8 $checker expired $trialId $kind $afterLaunch
            Assert-Trial ($LASTEXITCODE -eq 0 -and $result) '지난 실행 로그 접근 거절 검증 실패'
            $report.expired=$result | ConvertFrom-Json
            Assert-Trial ($report.expired.stdout -eq 404 -and $report.expired.stderr -eq 404) '만료 API 상태 불일치'
            Invoke-AnalysisTrial 'cleanup' $afterLaunch
        }

        $previous=(Get-Item -LiteralPath $appPath).CreationTimeUtc
        $dbGuard=[IO.File]::Open($db,'Open','Read','None')
        try { Invoke-TrialSetup 3 } finally { $dbGuard.Dispose() }
        Assert-Trial ($previous -eq (Get-Item -LiteralPath $appPath).CreationTimeUtc) '백업 실패 후 파일이 교체됨'
        Test-InstalledTree
        Assert-Preserved 'blocked' $afterLaunch
        $report.backup_failure_aborted=$true

        Remove-TrialInstallation
        if ($shellStarted) {
            $shellStarted=$false
            Assert-ArkShellCleanup -Evidence $evidence
            $report.shell_verified=$true
        }
        Assert-Preserved 'uninstall' $afterLaunch
        Invoke-TrialSetup
        Assert-Preserved 'reinstall' $afterReinstall
        $epoch=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $running=Start-TrialProcess $appPath $flags -Observe
        Wait-ArkReadyState
        node (Join-Path $PSScriptRoot 'reopened.mjs') $trialId $epoch
        Assert-Trial ($LASTEXITCODE -eq 0) '기존 프로젝트 화면 복구 실패'
        $report.project_reopened=$true
        Close-ArkTrial
        Assert-Preserved 'reopen' $afterReinstall
        if ($UpgradeFixture) {Invoke-AnalysisTrial 'after_reinstall' $afterReinstall}
        $passed=$true
    } catch {
        $primary=$_
    } finally {
        try {Close-ArkTrial} catch {$cleanupErrors.Add($_.Exception.Message)}
        try {
            if ((Get-InstallOwner) -eq $installation -and (!$running -or $running.HasExited)) {Remove-TrialInstallation}
            if ($passed) {Assert-Preserved 'final_uninstall' $afterReinstall}
            if ($shellStarted -and (Test-Path -LiteralPath (Join-Path $evidence 'shell.json'))) {
                $metrics=Get-Content -LiteralPath (Join-Path $evidence 'shell.json') -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($metrics.trial_id -eq $trialId) {Assert-ArkShellCleanup -Evidence $evidence}
            }
        } catch {
            $cleanupErrors.Add($_.Exception.Message)
        }
        try {
            if ((Get-InstallOwner) -ne $installation -and (!$running -or $running.HasExited)) {
                foreach ($p in $folders) { Assert-TrialParents $p; Remove-TrialFolder $p }
                foreach ($p in $folders) { Assert-Trial (!(Test-Path -LiteralPath $p)) '시험 경로 정리 미완료' }
                $report.cleaned=$true
            } else {throw '합성 호스트 또는 설치 등록이 남아 있습니다.'}
        } catch {
            $cleanupErrors.Add($_.Exception.Message)
        }
        $report.cleanup_issues=$cleanupErrors.Count
        try { $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $receipt -Encoding UTF8 }
        catch {$cleanupErrors.Add($_.Exception.Message)}
    }
    foreach ($issue in $cleanupErrors) {Write-Warning "설치 정리 확인 중 오류 · $issue"}
    if ($primary) {throw $primary}
    if ($cleanupErrors.Count) {throw '합성 시험 종료 확인 실패'}
    Assert-Trial (!$running -or $running.HasExited) '설치 프로세스 잔존'
    Assert-Trial ($report.cleaned -and $report.removal_count -eq 2 -and $report.installation_count -eq 3) '설치·제거 횟수 불일치'
    $report.status='PASS'
    $report | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath $receipt -Encoding UTF8
    Write-Output "$kind 설치·보존·재인식 시험 완료"
}

Assert-Trial (!([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) '일반 사용자로 실행해 주세요.'
if ($UpgradeFixture -and $ShellCheck) { throw '셸 고정 검증은 새 설치 전용입니다.' }
if ($SkipDefault) { $Scenario='custom' }
if ($Scenario -in @('both','default')) { Invoke-ProfileLifecycle 'default' }
if ($Scenario -in @('both','custom')) { Invoke-ProfileLifecycle 'custom' }
$receipts=@()
$label=if ($Fresh) {"fresh"} else {"lifecycle"}
foreach ($which in 'default','custom') {
    $entry=Join-Path $evidence "$label-$which.json"
    if (Test-Path -LiteralPath $entry) {
        $item=Get-Content -LiteralPath $entry -Encoding UTF8 -Raw | ConvertFrom-Json
        if ($item.setup_sha256 -eq $expected -and $item.status -eq 'PASS') { $receipts+=$item }
    }
}
$complete=$receipts.Count -eq 2 -and $receipts[1].installed_core -and (!$ShellCheck -or $receipts[1].shell_verified)
$summaryName=if ($Fresh) {"fresh-install.json"} else {"install.json"}
$summary=[ordered]@{status=$(if($complete){'PASS'}else{'PARTIAL'});setup_sha256=$expected;profiles=$receipts}
$summary | ConvertTo-Json -Depth 14 | Set-Content -LiteralPath (Join-Path $evidence $summaryName) -Encoding UTF8
Write-Output "RC installation $($summary.status)"
