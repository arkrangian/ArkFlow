param([Parameter(Mandatory)][int]$Owner,[ValidateSet('m2','m3','m4','v122')][string]$Stage='m2')
$ErrorActionPreference='Stop'
$exe=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..\..\sandbox\$Stage\publish\ArkFlow.exe"))
$p=Get-Process -Id $Owner
if ($p.Path -ne $exe -or $p.MainWindowHandle -eq [IntPtr]::Zero){throw '시험 호스트 불일치'}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FrameCheck {
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
    [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h,int message,IntPtr w,IntPtr l);
    public struct Rect {public int L,T,R,B;}
}
"@
[void][FrameCheck]::SetThreadDpiAwarenessContext([IntPtr](-4))
$h=$p.MainWindowHandle
$r=[FrameCheck+Rect]::new()
if (![FrameCheck]::GetWindowRect($h,[ref]$r)){throw '창 위치 오류'}
$hit=@()
foreach($a in @(-1,0,1)){
    foreach($b in @(-1,0,1)){
        if($a -eq 0 -and $b -eq 0){continue}
        $x=if($a -lt 0){$r.L+2}elseif($a -gt 0){$r.R-3}else{[int](($r.L+$r.R)/2)}
        $y=if($b -lt 0){$r.T+2}elseif($b -gt 0){$r.B-3}else{[int](($r.T+$r.B)/2)}
        $pt=[IntPtr](($x -band 65535) -bor ($y -shl 16))
        $hit+=[FrameCheck]::SendMessage($h,132,[IntPtr]::Zero,$pt).ToInt32()
    }
}
@{dpi=[FrameCheck]::GetDpiForWindow($h);hit=$hit}|ConvertTo-Json -Compress
