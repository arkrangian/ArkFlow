$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$dest = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\..\sandbox\v122\fixtures'))
[IO.Directory]::CreateDirectory($dest) | Out-Null
$dll = Join-Path $dest 'SampleMath.dll'
& $csc /nologo /optimize+ /platform:x64 /target:library "/out:$dll" (Join-Path $PSScriptRoot 'SampleMath.cs')
if ($LASTEXITCODE) { throw 'Fixture dependency build' }
foreach ($entry in @(@('exe','ConvertSample.exe'), @('winexe','ConvertWindow.exe'))) {
    & $csc /nologo /optimize+ /platform:x64 "/target:$($entry[0])" "/out:$(Join-Path $dest $entry[1])" "/reference:$dll" (Join-Path $PSScriptRoot 'ConvertSample.cs')
    if ($LASTEXITCODE) { throw 'Fixture build' }
}
Get-ChildItem -LiteralPath $dest | Select-Object Name, Length
