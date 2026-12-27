# 합성 설치 경로와 게시 해시가 일치하는 승인 창만 대상으로 한다.
function Get-ReviewSha([string]$File) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($File))) }
    finally {$sha.Dispose()}
}
function Get-InstalledReviewTarget([string]$Binary,[string]$Sandbox) {
    $parent = [IO.Directory]::GetParent($Binary).Parent.Parent
    if ($parent.Name -cnotmatch '^ArkFlow-Install-ArkFlow-M1C-[0-9a-f]{32}$' -or
        $parent.Parent.FullName -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
        $Binary -ne (Join-Path $parent.FullName 'ArkFlowApp\current\ArkFlow.exe')) {throw '설치 경계 오류'}
    if($env:ARKFLOW_LEGACY) {
        $version = switch ($env:ARKFLOW_LEGACY) {
            'v120' {'v120'}
            default {throw '지원하지 않는 이전 게시본입니다.'}
        }
        $Sandbox=Join-Path ([IO.Path]::GetDirectoryName($Sandbox)) $version
    }
    foreach($name in @('ArkFlow.exe','ArkFlow.dll')){
        $file = Join-Path ([IO.Path]::GetDirectoryName($Binary)) $name
        if ((Get-ReviewSha $file) -ne
            (Get-ReviewSha (Join-Path $Sandbox "publish\$name"))) {throw '게시 해시 오류'}
    }
    return $Binary
}
