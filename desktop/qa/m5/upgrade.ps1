# PKG-02. 두 버전의 실제 배포본은 고정 지문·설치 원장과 읽기 전용으로 대조한다.
function Test-PreviousFixture {
    $info=python -I -B -X utf8 $checker previous $trialId $kind 0
    Assert-Trial ($LASTEXITCODE -eq 0 -and $info) '선행 설치 파일 전체 대조 오류'
    $first=$info | ConvertFrom-Json
    Assert-Trial ($first.installer_sha256 -ceq $report.previous_sha256) '기준판 원장과 설치 파일 불일치'
    $version=([xml](Get-Content -LiteralPath (Join-Path $current 'sq.version') -Raw -Encoding UTF8)).package.metadata.version
    Assert-Trial ($version -eq '1.2.0') '선행 설치 버전 불일치'
    $report.previous=$first
    $report.from_version=$version
    $report.full_verifications++
}

function Install-PreviousFixture {
    $report.previous_sha256='4560b0641c89d9a3be71997235dd205a0e6bf1c6941aaadbcbcb9b11627feba0'
    $dir=Join-Path $repo 'sandbox\v120\dist'
    $file=Join-Path $dir 'ArkFlow-Setup-v1.2.0-win-x64.exe'
    Assert-TrialParents $dir
    $receipt=(Get-Content -LiteralPath (Join-Path $dir 'SHA256SUMS.txt') -Raw -Encoding ASCII).Trim()
    Assert-Trial ($receipt -ceq ($report.previous_sha256+'  '+[IO.Path]::GetFileName($file))) '선행 묶음 지문 오류'
    Assert-Trial (!(Get-InstallOwner) -and (Get-FileHash -LiteralPath $file).Hash -eq $report.previous_sha256) '시험 전용 설치 불가'
    $proc=Start-TrialProcess $file ('--sandbox "'+$profilePath+'"')
    try { Assert-Trial ($proc.WaitForExit(300000) -and $proc.ExitCode -eq 0) '선행 설치 오류' }
    finally { $proc.Dispose() }
    Assert-Trial ((Get-InstallOwner) -eq $installation) '시험 설치 대상 불일치'
    $report.installation_count++
    Test-PreviousFixture
    Assert-TrialLink 'Programs'
    Assert-TrialLink 'Desktop'
}

function Set-LegacyMarkers {
    # 기존 설치기의 쌍 경로 인식에 필요한 두 마커만 새 QA 루트에 복제한다.
    $legacyRoot=Join-Path $qa 'legacy'
    foreach ($relative in 'AGENTS.md','sandbox\m1c\Try-DropInstall.cmd') {
        $original=Join-Path $repo $relative
        $dest=Join-Path $legacyRoot $relative
        Assert-TrialParents $dest
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
        if (![IO.File]::Exists($dest)) { [IO.File]::Copy($original,$dest,$false) }
        Assert-Trial ((Get-FileHash -LiteralPath $original).Hash -eq (Get-FileHash -LiteralPath $dest).Hash) '합성 마커 불일치'
    }
}

function Assert-Environments([string]$Step) {
    $state=python -I -B -X utf8 $checker environments $trialId $kind 0 @profileArgs
    Assert-Trial ($LASTEXITCODE -eq 0 -and $state) "$Step 설치 환경 검증 실패"
    $data=$state | ConvertFrom-Json
    # 두 설치본이 같은 실행 환경을 쓴다. 두 번째 디렉터리나 같은 내용의 재설치도 실패다.
    $names=@($data.PSObject.Properties.Name | Sort-Object)
    Assert-Trial ($names.Count -eq 1 -and $names[0] -ceq 'current') "$Step 분석 환경 종류 불일치"
    foreach ($key in $names) {
        $envData=$data.$key
        Assert-Trial ($envData.files -eq 5690 -and $envData.environment_sha256 -ceq $analysisHash -and
            $envData.identity_sha256 -cmatch '^[0-9a-f]{64}$' -and $envData.owner_sha256 -cmatch '^[0-9a-f]{64}$') '분석 환경 식별자 누락'
        if (!$report.environments.ContainsKey($key)) {
            $report.environments[$key]=$envData
        } else {
            Assert-Trial (Test-SameRecord $report.environments[$key] $envData) "$Step 분석 환경 파일 변경 또는 재설치"
        }
    }
    $report.environment_steps[$Step]=$names -join '+'
    $report.environment_identity[$Step]=$data
    Write-Output "$Step 분석 환경 전수 대조 완료"
}

function Invoke-AnalysisTrial([string]$Phase,[int]$Count) {
    # 업그레이드 직후 승인 실행 → 정리 대상 없음 확인 → 재설치 후 승인 실행.
    $mode=switch ($Phase) {
        'after_upgrade' {'first'}
        'cleanup' {'cleanup'}
        'after_reinstall' {'repeat'}
        default {throw '분석 환경 시험 단계 오류'}
    }
    $original=Join-Path $evidence "life-v111-$kind-$mode.json"
    $start=[DateTime]::UtcNow
    node (Join-Path $PSScriptRoot '..\m3\accept.mjs') --v111 $trialId $kind $mode
    $exitCode=$LASTEXITCODE
    Assert-Trial ($exitCode -eq 0 -and [IO.File]::GetLastWriteTimeUtc($original) -ge $start) "$Phase 설치본 실행 검증 실패 ($exitCode)"
    $trial=Get-Content -LiteralPath $original -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-Trial ($trial.phase -eq $mode -and $trial.remaining_processes -eq 0 -and
                  $trial.exe_sha256 -eq (Get-FileHash -LiteralPath $appPath).Hash -and
                  $trial.host_sha256 -eq (Get-FileHash -LiteralPath (Join-Path $current 'ArkFlow.dll')).Hash) '기존 분석 환경 실행 대조 실패'
    Assert-Trial ($trial.pre_launch_present -and $trial.reused -and
        $trial.before.Count -eq 1 -and $trial.before[0] -ceq $analysisHash -and
        $trial.after.Count -eq 1 -and $trial.after[0] -ceq $analysisHash) '기설치 환경 재사용 확인 실패'
    if ($mode -eq 'cleanup') { Assert-Trial $trial.cleanup_disabled '정리할 환경이 없는데 정리 버튼이 활성화되었습니다.' }
    $proofName="life-v122-$kind-$Phase.json"
    $proofPath=Join-Path $evidence $proofName
    [IO.File]::Copy($original,$proofPath,$true)
    $report.trials[$Phase]=[ordered]@{file=$proofName; sha256=(Get-FileHash -LiteralPath $proofPath).Hash.ToLowerInvariant()}
    Assert-Preserved $Phase $Count
}

# 별도 게시본 시험이 루트 증빙을 갱신해도 설치본 실행과 함께 생성된 원본을 대조할 수 있게 한다.
function Save-InstalledControls {
    $src=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\sandbox\v122\evidence'))
    $dest=Join-Path $src 'installed-controls'
    $dir=[IO.Directory]::CreateDirectory($dest)
    if($dir.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)){throw '인수 증빙 디렉터리 오류'}
    foreach($item in 'assistant-accept.json','batch-accept.json','assistant-native-layout.png',
                     'assistant-approval.png','assistant-approval-end.png','batch-approval.png',
                     'assistant-web-scale-125.png','assistant-web-scale-150.png',
                     'installed-core.json','installed-core-proof.json') {
        $source=Join-Path $src $item
        $target=Join-Path $dest $item
        if(([IO.File]::GetAttributes($source)).HasFlag([IO.FileAttributes]::ReparsePoint)){throw '인수 증빙 원본 오류'}
        $tmp=Join-Path $dest ([guid]::NewGuid().ToString('N')+'.tmp')
        [IO.File]::Copy($source,$tmp,$false)
        [IO.File]::Move($tmp,$target,$true)
        if((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $target).Hash){throw '인수 증빙 복사 오류'}
    }
}
