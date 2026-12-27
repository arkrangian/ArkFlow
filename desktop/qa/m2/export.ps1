param([Parameter(Mandatory)][int]$Owner,[ValidateSet('m2','m3','m4','candidate','v122')][string]$Stage='m2',[switch]$Csv)
$ErrorActionPreference='Stop'
$candidate=$Stage -eq 'candidate'
$base=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\sandbox\v122'))
$location=if ($candidate) {'candidate'} elseif ($Stage -eq 'v122') {'publish'} else {"$Stage\publish"}
$exe=Join-Path $base "$location\ArkFlow.exe"
$p=Get-Process -Id $Owner
if ($p.Path -ne $exe -or $p.MainWindowHandle -eq [IntPtr]::Zero){throw '시험 호스트 불일치'}
$folder=if ($candidate) {'candidate-evidence'} elseif ($Stage -eq 'v122') {'evidence'} else {"$Stage\evidence"}
if($Csv) {
    if($Stage -ne 'v122'){throw '격리된 게시본에서만 표 내보내기를 검증합니다.'}
    $folder='exports'
}
$result=Join-Path $base $folder
foreach ($path in $base,$result) {
    if ((Get-Item -LiteralPath $path).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)){throw '시험 위치 오류'}
}
$info=Get-CimInstance Win32_Process -Filter "ProcessId=$Owner"
if (!$info.CommandLine.Contains('--sandbox') -or !$info.CommandLine.Contains($base+'\')){throw '합성 프로필이 아닙니다.'}
$name='export-'+[guid]::NewGuid().ToString('N')+'.xlsx'
$target=[IO.Path]::GetFullPath((Join-Path $result $name))
if(Test-Path -LiteralPath $target){throw '이미 존재하는 시험 파일입니다.'}
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SaveCheck {
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr h,IntPtr prev,string cls,string name);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h,out int pid);
    [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h,uint message,IntPtr w,string text);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint message,IntPtr w,IntPtr l);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder cls,int n);
    private delegate bool Callback(IntPtr h,IntPtr l);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr h,Callback callback,IntPtr l);
    public static IntPtr Child(int pid, string title, int number) {
        var dialog=IntPtr.Zero;
        while((dialog=FindWindowEx(IntPtr.Zero,dialog,"#32770",title))!=IntPtr.Zero){
            int found;GetWindowThreadProcessId(dialog,out found);
            if(found!=pid || !IsWindowVisible(dialog))continue;
            var control=IntPtr.Zero;
            EnumChildWindows(dialog,delegate(IntPtr c,IntPtr l){
                var cls=new System.Text.StringBuilder(256);GetClassName(c,cls,cls.Capacity);
                if(IsWindowVisible(c) && (number==1152 ? cls.ToString()=="Edit" && GetDlgCtrlID(c)!=1002 : GetDlgCtrlID(c)==number)){control=c;return false;}
                return true;
            },IntPtr.Zero);
            if(control!=IntPtr.Zero)return control;
        }
        return IntPtr.Zero;
    }
}
"@
$title=if($Csv){'CSV를 Excel 통합 문서로 내보내기'}else{'통합 문서 내보내기'}
for ($i=0;$i -lt 750;$i++){
    $edit=[SaveCheck]::Child($Owner,$title,1152)
    if($edit -ne [IntPtr]::Zero){break}
    Start-Sleep -Milliseconds 100
}
if($edit -eq [IntPtr]::Zero){throw '저장 선택기 확인 실패'}
[void][SaveCheck]::SendMessage($edit,12,[IntPtr]::Zero,$target)
Start-Sleep -Milliseconds 300
$ok=[SaveCheck]::Child($Owner,$title,1)
if($ok -eq [IntPtr]::Zero){throw '저장 단추 확인 실패'}
[void][SaveCheck]::PostMessage($ok,245,[IntPtr]::Zero,[IntPtr]::Zero)
for ($i=0;$i -lt 70;$i++){
    if(Test-Path -LiteralPath $target){
        # 생성 시점과 기록 완료 사이에 읽기를 시작하지 않는다.
        try {
            $file=[IO.File]::Open($target,'Open','Read','None')
            try { if($file.Length -gt 0){$name;exit 0} } finally { $file.Dispose() }
        } catch [IO.IOException] {}
    }
    Start-Sleep -Milliseconds 100
}
throw '통합 문서 파일이 없습니다.'
