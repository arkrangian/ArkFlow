# 합성 메시지의 실제 Windows 복사 확인. 기존 내용은 열람·직렬화 없이 메모리 핸들로만 보관한다.
param([Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$Expected)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Security.Cryptography;
using System.Collections.Generic;
using System.Threading;
public static class ClipProof {
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format,IntPtr handle);
    [DllImport("user32.dll")] static extern bool EmptyClipboard();
    [DllImport("user32.dll",SetLastError=true)] static extern uint EnumClipboardFormats(uint previous);
    [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string format);
    [DllImport("ole32.dll")] static extern IntPtr OleDuplicateData(IntPtr source,ushort format,uint flags);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr CreateWindowEx(int ex,string cls,string title,int style,
        int x,int y,int w,int h,IntPtr parent,IntPtr menu,IntPtr instance,IntPtr data);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
    public static void Check(string expected) {
        var owner=CreateWindowEx(0,"STATIC","",0,0,0,0,0,new IntPtr(-3),IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);
        if(owner==IntPtr.Zero)throw new Exception("window");
        try {
            var saved=new Dictionary<uint,IntPtr>();
            if(!OpenClipboard(owner)) throw new Exception("busy");
            uint seq;
            try {
                uint virtualContent=RegisterClipboardFormat("FileContents");
                bool virtualOnly=false;
                for(uint fmt=EnumClipboardFormats(0);fmt!=0;fmt=EnumClipboardFormats(fmt)){
                    var data=GetClipboardData(fmt);
                    // 탐색기가 실제 파일 목록 외에 게시한 빈 가상 스트림은 데이터 핸들이 없다.
                    // CF_HDROP까지 온전히 복제했을 때만 계속하며 가상 전용 파일은 건드리지 않는다.
                    if(fmt==virtualContent && data==IntPtr.Zero){virtualOnly=true;continue;}
                    var hold=OleDuplicateData(data,(ushort)fmt,0);
                    if(hold==IntPtr.Zero) throw new Exception("format cannot be preserved");
                    saved.Add(fmt,hold);
                }
                if(virtualOnly&&!saved.ContainsKey(15))throw new Exception("no file list");
                seq=GetClipboardSequenceNumber();
            } finally {CloseClipboard();}
            Console.WriteLine("READY");
            Console.Out.Flush();
            var watch=Stopwatch.StartNew();
            while(watch.ElapsedMilliseconds<15000){
                if(seq==GetClipboardSequenceNumber()||!OpenClipboard(owner)){Thread.Sleep(25);continue;}
                try {
                    var handle=GetClipboardData(13);
                    var p=GlobalLock(handle);
                    if(p==IntPtr.Zero)continue;
                    string hash;
                    try{
                        using(var alg=SHA256.Create())
                            hash=BitConverter.ToString(alg.ComputeHash(Encoding.UTF8.GetBytes(Marshal.PtrToStringUni(p).Replace("\r\n","\n")))).Replace("-","").ToLowerInvariant();
                    } finally {GlobalUnlock(handle);}
                    if(hash!=expected)throw new Exception("changed externally");
                    if(!EmptyClipboard())throw new Exception("restore failed");
                    foreach(var item in saved){
                        if(SetClipboardData(item.Key,item.Value)==IntPtr.Zero)throw new Exception("restore failed");
                    }
                    Console.WriteLine("MATCH_RESTORED");
                    return;
                } finally {CloseClipboard();}
            }
            throw new Exception("not written");
        } finally {DestroyWindow(owner);}
    }
}
"@
[ClipProof]::Check($Expected)
