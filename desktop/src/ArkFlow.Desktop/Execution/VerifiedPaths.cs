using Microsoft.Win32.SafeHandles;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace ArkFlow.Desktop;

// DAT-01. 조상을 먼저 고정한 다음 하위 요소를 열고 최종 볼륨과 파일 ID를 대조한다.
internal sealed class VerifiedPaths : IDisposable
{
    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    internal struct Identity
    {
        public FileAttributes Attributes;
        public long CreatedLowHigh; // 아래 FILETIME은 DWORD 2개씩, 구조체 정렬은 4바이트다.
        public long AccessLowHigh;
        public long WriteLowHigh;
        public uint Volume, High, Low, Links, IndexHigh, IndexLow;
        public readonly long Size => ((long)High << 32) | Low;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, FileShare share,
        nint security, int mode, uint flags, nint template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint size, uint flags);
    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out Identity id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern uint QueryDosDeviceW(string drive, StringBuilder buffer, int length);

    private readonly Dictionary<string, SafeFileHandle> _dirs = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<FileStream> _files = [];
    private static readonly Regex Device = new(@"^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static string Child(string root, string path, bool allowEmpty = false)
    {
        if (path == "" && allowEmpty) return root;
        var parts = path.Split('/');
        if (parts.Length > 32 || parts.Any(s => s.Length is 0 or > 255 || !s.IsNormalized() ||
            s.EndsWith('.') || s.EndsWith(' ') || s.Any(char.IsControl) ||
            s.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || Device.IsMatch(s.Split('.')[0].TrimEnd())))
            throw new InvalidDataException("허용되지 않은 하위 경로입니다.");
        return Path.Combine(root, Path.Combine(parts));
    }

    internal static bool FixedNtfs(DriveType type, string format) =>
        type == DriveType.Fixed && format.Equals("NTFS", StringComparison.OrdinalIgnoreCase);

    public static void CheckVolume(string root, string program)
    {
        var name = Path.GetFullPath(root);
        var drive = Path.GetPathRoot(name)!;
        var device = new StringBuilder(4096);
        var app = Path.TrimEndingDirectorySeparator(Path.GetFullPath(program)) + "\\";
        var data = Path.TrimEndingDirectorySeparator(name) + "\\";
        if (drive.Length != 3 || !Path.IsPathFullyQualified(root) || name == drive ||
            root.Split('\\', '/').Contains("..") ||
            data.StartsWith(app, StringComparison.OrdinalIgnoreCase) ||
            app.StartsWith(data, StringComparison.OrdinalIgnoreCase) ||
            QueryDosDeviceW(drive[..2], device, device.Capacity) == 0 ||
            !device.ToString().StartsWith(@"\Device\HarddiskVolume", StringComparison.Ordinal) ||
            new DriveInfo(drive) is not { DriveType: DriveType.Fixed } disk ||
            !FixedNtfs(disk.DriveType, disk.DriveFormat))
            throw new IOException("프로그램과 분리된 로컬 고정 NTFS 경로가 필요합니다.");
    }

    public static void ValidateRoot(string root, string program)
    {
        CheckVolume(root, program);
        using var pins = new VerifiedPaths();
        pins.DirectoryAt(Path.GetFullPath(root), true);
    }

    private static Identity Inspect(SafeFileHandle handle, string file, bool directory)
    {
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var id) ||
            (id.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Device)) != 0 ||
            id.Attributes.HasFlag(FileAttributes.Directory) != directory || (!directory && id.Links != 1))
            throw new IOException("연결된 파일 또는 확인할 수 없는 경로입니다.");
        var target = new StringBuilder(32768);
        uint count = GetFinalPathNameByHandleW(handle, target, (uint)target.Capacity, 0);
        if (count == 0 || count >= target.Capacity ||
            !target.ToString().Equals(@"\\?\" + file, StringComparison.OrdinalIgnoreCase))
            throw new IOException("경로가 변경되었습니다.");
        return id;
    }

    public Identity DirectoryAt(string directory, bool create = false, Action<string>? check = null)
    {
        var current = Path.GetPathRoot(directory)!;
        if (current.Length != 3 || !Path.IsPathFullyQualified(directory)) throw new InvalidDataException();
        Identity last = default;
        foreach (var part in directory[current.Length..].Split('\\'))
        {
            current = Child(current, part);
            if (!_dirs.TryGetValue(current, out var pin))
            {
                if (create && !Directory.Exists(current)) Directory.CreateDirectory(current);
                pin = CreateFileW(@"\\?\" + current, 0x81, FileShare.ReadWrite, 0, 3, 0x02200000, 0);
                _dirs.Add(current, pin);
            }
            var info = Inspect(pin, current, true);
            if (last.Volume != 0 && last.Volume != info.Volume) throw new IOException();
            check?.Invoke(current);
            last = info;
        }
        return last;
    }

    public (FileStream File, Identity Id) Read(string path)
    {
        var folder = DirectoryAt(Path.GetDirectoryName(path)!);
        var handle = CreateFileW(@"\\?\" + path, 0x80000000, FileShare.Read, 0, 3, 0x08200000, 0);
        try
        {
            var id = Inspect(handle, path, false);
            if (id.Volume != folder.Volume) throw new IOException();
            var file = new FileStream(handle, FileAccess.Read);
            _files.Add(file);
            return (file, id);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    public static void Recheck(FileStream stream, string path, Identity before)
    {
        var current = Inspect(stream.SafeFileHandle, path, false);
        // 파일 읽기만으로도 바뀔 수 있는 접근 시각은 동일성 비교에서 제외한다.
        before.AccessLowHigh = current.AccessLowHigh;
        if (!before.Equals(current)) throw new IOException("파일이 변경되었습니다.");
    }

    // 디렉터리를 고정한 상태에서 파일·하위 폴더 생성 권한을 모두 확인한다.
    public static void RequireWritable(string root)
    {
        using var handle = CreateFileW(@"\\?\" + root, 0x87, FileShare.ReadWrite, 0, 3, 0x02200000, 0);
        if (handle.IsInvalid) throw new IOException("파일과 폴더를 만들 수 있는 위치를 선택해 주세요.");
        Inspect(handle, root, true);
    }

    public static FileStream OpenOwnership(string root)
    {
        string file = Path.Combine(root, ".instance");
        var handle = CreateFileW(@"\\?\" + file, 0xC0000000, FileShare.None, 0, 4, 0x00200000, 0);
        try
        {
            Inspect(handle, file, false);
            return new FileStream(handle, FileAccess.ReadWrite);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    public void Dispose()
    {
        foreach (var file in _files) file.Dispose();
        foreach (var handle in _dirs.Values) handle.Dispose();
        _dirs.Clear();
        _files.Clear();
    }
}
