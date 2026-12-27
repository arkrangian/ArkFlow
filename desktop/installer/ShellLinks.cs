using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace ArkFlow.Desktop
{
    // HST-01. 링크의 대상과 앱 ID를 모두 확인한다. 동명이면 다른 앱의 링크를 덮어쓰지 않는다.
    internal static class ShellLinks
    {
        private const string Id = "ArkFlow.Desktop";
        [ComImport, Guid("00021401-0000-0000-C000-000000000046")] private class Link { }
        [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellLink
        {
            void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int max, IntPtr find, int flags);
            void GetIDList(); void SetIDList(); void GetDescription(); void SetDescription();
            void GetWorkingDirectory();
            void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
            void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder args, int max);
            void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
            void GetHotkey(); void SetHotkey(); void GetShowCmd(); void SetShowCmd(); void GetIconLocation();
            void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
            void SetRelativePath(); void Resolve();
            void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
        }

        [StructLayout(LayoutKind.Sequential, Pack = 4)]
        private struct Key { internal Guid Format; internal uint Number; }
        [StructLayout(LayoutKind.Explicit, Size = 24)]
        private struct Variant
        {
            [FieldOffset(0)] internal ushort Type;
            [FieldOffset(8)] internal IntPtr Text;
        }
        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            void GetCount(); void GetAt();
            void GetValue(ref Key key, out Variant value);
            void SetValue(ref Key key, ref Variant value);
            void Commit();
        }
        [DllImport("ole32.dll")] private static extern int PropVariantClear(ref Variant value);

        private static void Check(string path, string target, string args, bool write)
        {
            object link = new Link();
            var key = new Key { Format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), Number = 5 };
            try
            {
                var shell = (IShellLink)link;
                var store = (IPropertyStore)link;
                var file = (IPersistFile)link;
                if (write)
                {
                    shell.SetPath(target);
                    shell.SetArguments(args);
                    shell.SetIconLocation(target, 0);
                    shell.SetWorkingDirectory(Path.GetDirectoryName(target));
                    var value = new Variant { Type = 31, Text = Marshal.StringToCoTaskMemUni(Id) };
                    try { store.SetValue(ref key, ref value); store.Commit(); }
                    finally { PropVariantClear(ref value); }
                    file.Save(path, true);
                }
                else
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new IOException();
                    file.Load(path, 0);
                    var destination = new StringBuilder(32768);
                    var parameters = new StringBuilder(32768);
                    shell.GetPath(destination, destination.Capacity, IntPtr.Zero, 4);
                    shell.GetArguments(parameters, parameters.Capacity);
                    Variant actual;
                    store.GetValue(ref key, out actual);
                    try
                    {
                        if (!target.Equals(destination.ToString(), StringComparison.OrdinalIgnoreCase) ||
                            parameters.ToString() != args || actual.Type != 31 ||
                            Marshal.PtrToStringUni(actual.Text) != Id)
                            throw new IOException("기존 바로가기가 다른 프로그램을 가리킵니다.");
                    }
                    finally { PropVariantClear(ref actual); }
                }
            }
            finally { Marshal.FinalReleaseComObject(link); }
        }

        public static void Ensure(string folder, string target, string args, bool create)
        {
            if (!Path.IsPathRooted(folder)) throw new IOException();
            string path = Path.Combine(folder, "ArkFlow.lnk");
            if (File.Exists(path)) { Check(path, target, args, false); return; }
            if (!create) return;
            Directory.CreateDirectory(folder);
            var temp = Path.Combine(folder, Guid.NewGuid().ToString("N") + ".lnk");
            try
            {
                Check(temp, target, args, true);
                Check(temp, target, args, false);
                File.Move(temp, path);
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
            Check(path, target, args, false);
        }
    }
}
