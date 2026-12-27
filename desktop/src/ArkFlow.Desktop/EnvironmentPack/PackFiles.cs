using Microsoft.Win32.SafeHandles;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace ArkFlow.Desktop;

// 검증·설치가 끝날 때까지 각 부모 디렉터리의 삭제 및 이름 변경을 막는다.
internal sealed class PackFiles(string? changeRoot = null, bool removing = false) : IDisposable
{
    private readonly List<FileStream> _files = [];
    private readonly Dictionary<string, SafeFileHandle> _parents = new(StringComparer.OrdinalIgnoreCase);
    private const uint OpenReparsePoint = 0x00200000;
    private const uint BackupSemantics = 0x02000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct HandleInfo
    {
        public FileAttributes Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Creation;
        public System.Runtime.InteropServices.ComTypes.FILETIME Access;
        public System.Runtime.InteropServices.ComTypes.FILETIME Write;
        public uint Serial, SizeHigh, SizeLow, Links, IdHigh, IdLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, FileShare share,
        nint security, FileMode mode, uint options, nint template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out HandleInfo info);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int type, byte[] data, int size);

    private static SafeFileHandle Open(string path, bool directory, bool canChange = false)
    {
        string absolute = Path.GetFullPath(path);
        if (!Path.IsPathFullyQualified(path) || absolute.StartsWith(@"\\", StringComparison.Ordinal))
            throw new IOException("로컬 분석 경로가 필요합니다.");
        var handle = CreateFileW(@"\\?\" + absolute, (directory ? 0x81u : 0x80000000u) | (canChange ? 0x10000u : 0u),
            directory ? FileShare.ReadWrite : FileShare.Read,
            0, FileMode.Open, OpenReparsePoint | (directory ? BackupSemantics : 0), 0);
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var info) ||
            info.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
            info.Attributes.HasFlag(FileAttributes.Directory) != directory ||
            (!directory && info.Links != 1))
        {
            int status = handle.IsInvalid ? Marshal.GetLastWin32Error() : 5;
            handle.Dispose();
            throw new IOException("분석 경로 또는 파일의 연결 상태를 확인할 수 없습니다.", unchecked((int)0x80070000) | status);
        }
        return handle;
    }

    public void Pin(string folder, bool create = false)
    {
        if (_parents.ContainsKey(folder))
            return;
        var parent = Path.GetDirectoryName(folder);
        if (parent is not null)
            Pin(parent);
        if (create && !Directory.Exists(folder))
            Directory.CreateDirectory(folder);
        _parents.Add(folder, Open(folder, true, folder == changeRoot || (removing && BelowRoot(folder))));
    }

    public void Prepare(string root, string relative)
    {
        var parent = Path.GetDirectoryName(Path.Combine(root, relative))!;
        if (parent == root || _parents.ContainsKey(parent))
            return;
        Prepare(root, Path.GetRelativePath(root, parent));
        Pin(parent, true);
    }

    public static FileStream Read(string path) => new(Open(path, false), FileAccess.Read);

    public static void Match(Stream stream, string digest)
    {
        if (Convert.ToHexStringLower(SHA256.HashData(stream)) != digest)
            throw new InvalidDataException("분석 파일 해시가 다릅니다. 분석 환경을 복구해 주세요.");
        stream.Position = 0;
    }

    public static byte[] ReadVerified(string path, string digest)
    {
        using var stream = Read(path);
        Match(stream, digest);
        if (stream.Length > 4 * 1024 * 1024)
            throw new InvalidDataException("분석 목록이 너무 큽니다.");
        var bytes = new byte[(int)stream.Length];
        stream.ReadExactly(bytes);
        return bytes;
    }

    private bool BelowRoot(string path) => changeRoot is not null &&
        path.StartsWith(changeRoot + Path.DirectorySeparatorChar, StringComparison.Ordinal);

    // 정리 대상은 링크·파일 형식·해시를 검사한 핸들을 그대로 유지한다.
    internal void Inspect(string path, string? expected)
    {
        if (removing)
        {
            if (!BelowRoot(path)) throw new InvalidOperationException();
            var file = new FileStream(Open(path, false, true), FileAccess.Read);
            _files.Add(file);
            if (expected != null) Match(file, expected);
        }
        else
        {
            using var file = Read(path);
            if (expected != null) Match(file, expected);
        }
    }

    internal void MoveRoot(string destination)
    {
        if (changeRoot == null || removing || Path.GetDirectoryName(destination) != Path.GetDirectoryName(changeRoot))
            throw new InvalidOperationException();
        foreach (var (path, handle) in _parents)
            if (BelowRoot(path)) handle.Dispose();
        // 기존 폴더를 대체하지 않는다. 파일명이 아닌 소유권을 대조한 루트 핸들을 이동한다.
        byte[] name = Encoding.Unicode.GetBytes(destination);
        byte[] info = new byte[20 + name.Length];
        BitConverter.TryWriteBytes(info.AsSpan(16), name.Length);
        name.CopyTo(info, 20);
        if (!SetFileInformationByHandle(_parents[changeRoot], 3, info, info.Length))
            throw new IOException("분석 환경을 안전하게 이동할 수 없습니다.", Marshal.GetHRForLastWin32Error());
    }

    internal void RemoveRoot(string marker, byte[] owner)
    {
        if (changeRoot == null || !removing || Path.GetDirectoryName(marker) != changeRoot)
            throw new InvalidOperationException();
        using var stamp = new FileStream(Open(marker, false, true), FileAccess.Read);
        Match(stamp, Convert.ToHexStringLower(SHA256.HashData(owner)));
        foreach (var file in _files)
            Remove(file.SafeFileHandle);
        foreach (var (path, handle) in _parents.OrderByDescending(pair => pair.Key.Length))
            if (BelowRoot(path)) Remove(handle);
        Remove(stamp.SafeFileHandle);
        Remove(_parents[changeRoot]);

        static void Remove(SafeFileHandle handle)
        {
            if (!SetFileInformationByHandle(handle, 4, [1, 0, 0, 0], 4))
                throw new IOException("분석 환경을 안전하게 정리할 수 없습니다.", Marshal.GetHRForLastWin32Error());
            handle.Dispose();
        }
    }

    public void Dispose()
    {
        foreach (var file in _files)
            file.Dispose();
        _files.Clear();
        foreach (var handle in _parents.Values)
            handle.Dispose();
        _parents.Clear();
    }
}
