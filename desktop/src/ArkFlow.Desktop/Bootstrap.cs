using Microsoft.Win32.SafeHandles;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

// PKG-01. 고정 프로필의 실행권은 호출자가 보유한다. 별도 데이터 폴더에도 같은 잠금을 건다.
internal sealed partial class Bootstrap : IDisposable
{
    private const string InvalidPointer = "저장 위치 설정을 확인할 수 없습니다. 기존 파일을 보존합니다.";
    private const StringComparison IgnoreCase = StringComparison.OrdinalIgnoreCase;
    private readonly VerifiedPaths _profile = new();
    private readonly bool _sandbox;
    private readonly string _program;
    private VerifiedPaths? _data;
    private FileStream? _ownership;
    private string? _root;

    private FileStream? _pointerHandle;

    public string Profile { get; }
    private string Pointer => Path.Combine(Profile, "bootstrap.json");

    public Bootstrap(string profile, bool sandbox = false, string? program = null)
    {
        Profile = Normalize(profile);
        _sandbox = sandbox;
        var app = new DirectoryInfo(program ?? AppContext.BaseDirectory);
        // Velopack의 current 바깥에도 업데이트·제거 파일이 있다.
        _program = app.Name.Equals("current", IgnoreCase) ? app.Parent!.FullName : app.FullName;
        try
        {
            Validate(_profile, Profile, create: !sandbox);
        }
        catch
        {
            _profile.Dispose();
            throw;
        }
    }

    private static string Normalize(string path)
    {
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path) ||
            Path.GetPathRoot(path)?.Length != 3 || !char.IsAsciiLetter(path[0]))
            throw new InvalidDataException("이 PC의 고정 NTFS 드라이브에서 폴더를 선택해 주세요.");
        var root = Path.TrimEndingDirectorySeparator(path.Replace('/', '\\'));
        if (root.Length <= 3 || root != Path.GetFullPath(root) ||
            root[3..].Split('\\').Any(part => part is "" or "." or ".."))
            throw new InvalidDataException("저장할 폴더의 전체 경로를 확인해 주세요.");
        return root;
    }

    private static bool Within(string path, string parent) =>
        path.Equals(parent, IgnoreCase) || path.StartsWith(parent + "\\", IgnoreCase);

    [DllImport("cldapi.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int CfGetSyncRootInfoByPath(string path, int infoClass,
        out long info, int size, out int returned);

    private static void CheckCloud(string path)
    {
        // 등록된 동기화 폴더는 파일이 모두 내려받아진 상태에서도 제외한다.
        if (CfGetSyncRootInfoByPath(path, 0, out _, sizeof(long), out _) >= 0)
            throw new InvalidDataException("클라우드 동기화 폴더 밖의 위치를 선택해 주세요.");
    }

    private void Validate(VerifiedPaths pins, string root, bool create)
    {
        // 제거 시 설치기가 함께 정리하는 임시 폴더와도 양방향으로 분리한다.
        var cleanup = Path.Combine(Path.GetTempPath(), "velopack_ArkFlow");
        if (Within(root, _program) || Within(_program, root) ||
            Within(root, cleanup) || Within(cleanup, root))
            throw new InvalidDataException("프로그램 설치 폴더와 겹치지 않는 위치를 선택해 주세요.");
        VerifiedPaths.CheckVolume(root, AppContext.BaseDirectory);
        foreach (var key in new[] { "OneDrive", "OneDriveCommercial", "OneDriveConsumer" })
        {
            var sync = Environment.GetEnvironmentVariable(key);
            if (!string.IsNullOrWhiteSpace(sync) && Path.IsPathFullyQualified(sync) &&
                Within(root, Path.TrimEndingDirectorySeparator(Path.GetFullPath(sync))))
                throw new InvalidDataException("클라우드 동기화 폴더 밖의 위치를 선택해 주세요.");
        }
        if (_sandbox && !Within(root, Profile))
            CheckPairedProfile(pins, root);
        if (!Profile.Equals(root, IgnoreCase) && (Within(Profile, root) ||
            new[] { "WebView2", "Workspace", "Analysis", "Skills", "Settings", "Logs" }
                .Any(part => Within(root, Path.Combine(Profile, part)))))
            throw new InvalidDataException("기존 앱 데이터와 겹치지 않는 폴더를 선택해 주세요.");
        pins.DirectoryAt(root, create, CheckCloud);
        VerifiedPaths.RequireWritable(root);
    }

    // 다른 볼륨을 쓰는 합성 시험은 같은 실행 ID의 두 전용 폴더만 함께 사용할 수 있다.
    private void CheckPairedProfile(VerifiedPaths pins, string root)
    {
        const string prefix = "ArkFlow-M1C-";
        var source = new DirectoryInfo(Profile);
        var target = new DirectoryInfo(root);
        var sandbox = target.Parent?.Parent?.Parent;
        if (source.Parent?.FullName.Equals(Path.TrimEndingDirectorySeparator(Path.GetTempPath()), IgnoreCase) != true ||
            !source.Name.StartsWith(prefix, IgnoreCase) ||
            !Guid.TryParse(source.Name[prefix.Length..], out var id) ||
            !Guid.TryParse(target.Name, out var other) || id != other ||
            target.Parent?.Name.Equals("profiles", IgnoreCase) != true ||
            target.Parent.Parent?.Name.ToLowerInvariant() is not ("m1c" or "v111" or "v112" or "v113" or "v114" or "v120" or "v121" or "v122") ||
            sandbox?.Name.Equals("sandbox", IgnoreCase) != true || sandbox.Parent is null)
            throw new InvalidDataException("지정된 시험 폴더만 사용할 수 있습니다.");
        pins.DirectoryAt(root);
        var marker = target.Parent.Parent.Name.ToLowerInvariant() switch
        {
            "v112" => "Try-V112.cmd",
            "v113" => "Try-V113.cmd",
            "v114" => "Try-V114.cmd",
            "v120" => "Try-V120.cmd",
            "v121" => "Try-V121.cmd",
            "v122" => "Try-V122.cmd",
            "v111" => "Try-V111.cmd",
            _ => "Try-DropInstall.cmd"
        };
        if (!File.Exists(Path.Combine(sandbox.Parent.FullName, "AGENTS.md")) ||
            !File.Exists(Path.Combine(target.Parent.Parent.FullName, marker)))
            throw new InvalidDataException("시험 폴더를 확인할 수 없습니다.");
    }

    private static bool Exists(string path)
    {
        // 접근 거부나 손상을 최초 설치로 오판하지 않는다.
        try { File.GetAttributes(path); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    private static bool HasDatabase(VerifiedPaths pins, string root)
    {
        var workspace = Path.Combine(root, "Workspace");
        if (!Exists(workspace)) return false;
        pins.DirectoryAt(workspace);
        var database = Path.Combine(workspace, "arkflow.sqlite3");
        if (Exists(database))
        {
            using var file = pins.Read(database).File;
            return true;
        }
        if (Directory.EnumerateFileSystemEntries(workspace).Any())
            throw new InvalidDataException("기존 작업공간의 데이터베이스를 확인해 주세요.");
        return false;
    }

    public string? Read()
    {
        if (_root is not null) return _root;
        if (!Exists(Pointer))
            return HasDatabase(_profile, Profile) ? _root = Profile : null;
        return Open(ReadPointer(), create: false);
    }

    private string ReadPointer()
    {
        // 읽기 핸들을 프로필과 함께 유지하여 실행 도중의 설정 교체를 막는다.
        var (file, stamp) = _profile.Read(Pointer);
        _pointerHandle = file;
        if (stamp.Size is <= 0 or > 262144)
            throw new InvalidDataException(InvalidPointer);
        try
        {
            using var doc = JsonDocument.Parse(file,
                new JsonDocumentOptions { MaxDepth = 2, AllowDuplicateProperties = false });
            var item = doc.RootElement;
            if (item.ValueKind != JsonValueKind.Object || item.EnumerateObject().Count() != 1 ||
                !item.TryGetProperty("data_root", out var value) || value.ValueKind != JsonValueKind.String)
                throw new InvalidDataException(InvalidPointer);
            VerifiedPaths.Recheck(file, Pointer, stamp);
            return Normalize(value.GetString()!);
        }
        catch (JsonException e) { throw new InvalidDataException(InvalidPointer, e); }
    }

    internal string Choose(string path)
    {
        if (Read() is not null)
            throw new InvalidDataException("이미 저장 위치가 지정되어 있습니다.");
        return Open(Normalize(path), create: true);
    }

    private string Open(string root, bool create)
    {
        var pins = new VerifiedPaths();
        FileStream? ownership = null;
        try
        {
            Validate(pins, root, create);
            if (!root.Equals(Profile, IgnoreCase)) ownership = VerifiedPaths.OpenOwnership(root);
            bool existing = HasDatabase(pins, root);
            if (create)
            {
                if (!existing && new DriveInfo(Path.GetPathRoot(root)!).AvailableFreeSpace < 5_000_000_000)
                    throw new InvalidDataException("여유 공간이 5 GB 이상인 드라이브를 선택해 주세요.");
                WritePointer(root);
                if (ReadPointer() != root) throw new InvalidDataException(InvalidPointer);
            }
            _data = pins;
            _ownership = ownership;
            return _root = root;
        }
        catch
        {
            ownership?.Dispose();
            pins.Dispose();
            throw;
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string file, uint access, FileShare share,
        nint security, int mode, uint flags, nint template);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int type, byte[] info, int size);

    // UI-06. 저장 완료 후 네이티브 선택만 확정한다. 기존 자료는 복사하거나 제거하지 않는다.
    internal void ChangeLocation(string current, string selected)
    {
        var next = Normalize(selected);
        if (next.Equals(current, IgnoreCase) || !current.Equals(Read() ?? Profile, IgnoreCase) ||
            !Profile.Equals(current, IgnoreCase) && Within(next, current) ||
            !Profile.Equals(next, IgnoreCase) && Within(current, next))
            throw new InvalidDataException(InvalidPointer);
        using var pins = new VerifiedPaths();
        Validate(pins, next, create: false);
        if (!HasDatabase(pins, next))
        {
            if (!next.Equals(Profile, IgnoreCase) && Directory.EnumerateFileSystemEntries(next)
                    .Any(entry => !Path.GetFileName(entry).Equals(".instance", IgnoreCase)))
                throw new InvalidDataException("빈 폴더 또는 기존 작업공간을 선택해 주세요.");
            if (new DriveInfo(Path.GetPathRoot(next)!).AvailableFreeSpace < 5_000_000_000)
                throw new InvalidDataException("여유 공간이 5 GB 이상인 드라이브를 선택해 주세요.");
        }
        using var lease = next.Equals(Profile, IgnoreCase) ? null : VerifiedPaths.OpenOwnership(next);
        WritePointer(next, replace: _pointerHandle != null);
    }

    private void WritePointer(string root, bool replace = false)
    {
        // 같은 디렉터리에서 flush한 핸들 자체를 확정한다. 최초 지정은 기존 설정을 교체하지 않는다.
        string temp = Path.Combine(Profile, $"{Guid.NewGuid():N}.partial");
        using var handle = CreateFileW(temp, 0x40010000, FileShare.Read, 0, 1, 0x00200000, 0);
        if (handle.IsInvalid) throw new IOException("저장 위치를 기록할 수 없습니다.");
        using var file = new FileStream(handle, FileAccess.Write);
        try
        {
            JsonSerializer.Serialize(file, new { data_root = root });
            file.Flush(true);
            var destination = Encoding.Unicode.GetBytes(Pointer);
            var info = new byte[20 + destination.Length];
            BitConverter.TryWriteBytes(info.AsSpan(16), destination.Length);
            destination.CopyTo(info, 20);
            if (replace)
            {
                _pointerHandle!.Dispose();
                _pointerHandle = null;
                info[0] = 1;
            }
            if (!SetFileInformationByHandle(handle, 3, info, info.Length))
                throw new IOException("저장 위치를 확정할 수 없습니다.");
        }
        catch
        {
            SetFileInformationByHandle(handle, 4, [1, 0, 0, 0], 4);
            if (replace && _pointerHandle == null) ReadPointer();
            throw;
        }
    }

    // PKG-02. 실행권을 유지한 채 번들 안의 읽기 전용 백업 도우미만 실행한다.
    public void Backup(string? bundle = null)
    {
        if (Read() is not { } root || !HasDatabase(_data ?? _profile, root)) return;
        using var job = WindowsJob.Start(bundle ?? AppContext.BaseDirectory, root, backupOnly: true);
        job.Input.Dispose();
        var drain = job.Error.CopyToAsync(Stream.Null);
        var result = ConfirmBackupAsync(job.Output);
        if (!job.Child.WaitForExit(900_000) || !Task.WaitAll([drain, result], 5000) ||
            job.Child.ExitCode != 0 || !result.GetAwaiter().GetResult())
            throw new IOException("백업을 검증하지 못해 설치를 중단했습니다.");
    }

    private static async Task<bool> ConfirmBackupAsync(Stream output)
    {
        // 정상 응답보다 한 바이트만 더 보관하고 초과 출력은 끝까지 비운다.
        var data = new byte["BACKUP_OK\n"u8.Length + 1];
        int read = await output.ReadAtLeastAsync(data, data.Length, throwOnEndOfStream: false).ConfigureAwait(false);
        await output.CopyToAsync(Stream.Null).ConfigureAwait(false);
        return data.AsSpan(0, read).SequenceEqual("BACKUP_OK\n"u8);
    }

    public void Dispose()
    {
        _ownership?.Dispose();
        _data?.Dispose();
        _profile.Dispose();
    }
}
