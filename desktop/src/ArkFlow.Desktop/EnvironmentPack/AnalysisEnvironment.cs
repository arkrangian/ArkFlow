using System.Formats.Tar;
using System.IO;
using System.IO.Compression;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

// ENV-01. 압축 원본과 설치 파일은 같은 고정 목록을 기준으로 독립 검증한다.
internal sealed partial class AnalysisEnvironment(string dataRoot, string packDirectory)
{
    private const string Partial = ".installing";
    private const string Completed = ".complete";
    private static readonly SemaphoreSlim Gate = new(1, 1);
    private readonly string _dataRoot = Path.GetFullPath(dataRoot);
    private readonly string _pack = Path.GetFullPath(packDirectory);
    private readonly string _home = Path.Combine(Path.GetFullPath(dataRoot), "Analysis", "environments", ExpectedHash);

    private sealed record Source(string Sha256);
    private sealed record Pack(int Schema, Dictionary<string, Source> Sources, Dictionary<string, string> Files);
    private static readonly JsonSerializerOptions Format = new() {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower, AllowDuplicateProperties = false
    };

    private enum Operation { Verify, Ensure, Prewarm, Repair, CleanupLegacy }

    // 경로 부재만 미설치로 취급한다. 권한 오류와 재분석 지점은 설치를 시도하지 않는다.
    private static bool Exists(string path, bool directory = false)
    {
        try
        {
            var flags = File.GetAttributes(path);
            if (flags.HasFlag(FileAttributes.ReparsePoint) || flags.HasFlag(FileAttributes.Directory) != directory)
                throw new IOException("분석 환경의 경로 형식을 확인해 주세요.");
            return true;
        }
        catch (IOException error) when (error is DirectoryNotFoundException or FileNotFoundException)
        {
            return false;
        }
    }

    internal bool NeedsInstallation()
    {
        using var pins = new PackFiles();
        try
        {
            pins.Pin(Path.GetDirectoryName(_home)!);
            if (Exists(Rollback, directory: true)) return false;
            pins.Pin(_home);
            return !Exists(Path.Combine(_home, Completed));
        }
        catch (IOException error) when ((error.HResult & 0xffff) is 2 or 3) { return true; }
    }

    internal Task<string> PrewarmAsync(CancellationToken cancellation = default) => UseAsync(Operation.Prewarm, cancellation);

    public Task<string> EnsureAsync(CancellationToken cancellation = default) => UseAsync(Operation.Ensure, cancellation);
    public Task<string> VerifyAsync(CancellationToken cancellation = default) => UseAsync(Operation.Verify, cancellation);
    internal Task RepairAsync(CancellationToken cancellation = default) => UseAsync(Operation.Repair, cancellation);
    internal Task CleanupLegacyAsync(CancellationToken cancellation = default) => UseAsync(Operation.CleanupLegacy, cancellation);

    private static byte[] Owner(string hash)
    {
        using var user = WindowsIdentity.GetCurrent();
        return Encoding.ASCII.GetBytes($"{user.User!.Value}:{hash}");
    }

    private async Task<string> UseAsync(Operation operation, CancellationToken cancellation)
    {
        await Gate.WaitAsync(cancellation).ConfigureAwait(false);
        var phase = RunPhase.InspectPack;
        try
        {
            return await Task.Run(async () =>
            {
                using var parents = new PackFiles();
                var pack = InspectManifestOnly(parents);
                phase = RunPhase.InspectTree;
                bool install = operation is Operation.Ensure or Operation.Prewarm or Operation.Repair;
                parents.Pin(_dataRoot);
                parents.Pin(Path.Combine(_dataRoot, "Analysis"), install);
                parents.Pin(Path.GetDirectoryName(_home)!, install);
                var owner = Owner(ExpectedHash);
                var marker = Path.Combine(_home, Completed);
                var pending = Path.Combine(_home, Partial);
                var python = Path.Combine(_home, "python.exe");
                if (operation is Operation.Ensure or Operation.Verify &&
                    !Exists(Rollback, directory: true) && Exists(_home, directory: true))
                {
                    using var current = new PackFiles();
                    current.Pin(_home);
                    if (Exists(marker))
                    {
                        CheckOwner(marker, owner);
                        if (Exists(pending))
                            throw new InvalidDataException("분석 환경의 설치 표식이 중복되었습니다.");
                        InspectEntryPoints(current, pack, cancellation);
                        return python;
                    }
                }

                phase = RunPhase.InspectPack;
                InspectArchives(pack, cancellation);
                phase = RunPhase.InspectTree;
                RecoverRepair(pack, owner);
                bool rotated = operation == Operation.Repair && RotateDamaged(pack, owner, cancellation);
                try
                {
                    using var pins = new PackFiles();
                    pins.Pin(_home, install);
                    if (File.Exists(marker))
                    {
                        CheckOwner(marker, owner);
                        InspectTree(pins, pack, Completed, cancellation);
                        if (operation == Operation.Repair)
                        {
                            phase = RunPhase.Probe;
                            await ProbeAsync(python, cancellation).ConfigureAwait(false);
                            phase = RunPhase.InspectTree;
                            InspectTree(pins, pack, Completed, cancellation);
                            CheckOwner(marker, owner);
                        }
                        if (operation == Operation.CleanupLegacy)
                            RemoveLegacy(pack, cancellation);
                        return python;
                    }
                    if (!install)
                        throw new InvalidDataException("분석 환경이 설치되지 않았습니다.");

                    phase = RunPhase.Install;
                    if (Directory.EnumerateFileSystemEntries(_home).Any())
                        CheckOwner(pending, owner);
                    else
                    {
                        using var intent = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                        intent.Write(owner);
                        intent.Flush(true);
                    }
                    if (new DriveInfo(Path.GetPathRoot(_home)!).AvailableFreeSpace < 5_250_000_000L)
                        throw RunDiagnostic.LowSpace(phase).Mark(new IOException("분석 환경을 설치할 여유 공간이 부족합니다."));
                    // 중단된 설치는 동일 경로에서 검증된 파일만 재사용한다.
                    phase = RunPhase.InspectTree;
                    InspectTree(pins, pack, Partial, cancellation, allowIncomplete: true);
                    phase = RunPhase.Install;
                    Install(pins, pack, cancellation);
                    phase = RunPhase.InspectTree;
                    InspectTree(pins, pack, Partial, cancellation);
                    phase = RunPhase.Probe;
                    await ProbeAsync(python, cancellation).ConfigureAwait(false);
                    cancellation.ThrowIfCancellationRequested();
                    phase = RunPhase.InspectTree;
                    InspectTree(pins, pack, Partial, cancellation);
                    CheckOwner(pending, owner);
                    phase = RunPhase.Install;
                    File.Move(pending, marker);
                    if (rotated)
                        ChangeTree(Rollback, pack, owner, Completed);
                    return python;
                }
                catch (OperationCanceledException) when (operation == Operation.Prewarm)
                {
                    // 확인된 본인 소유의 미완료 설치만 정리하고 복구가 필요한 경로를 보존한다.
                    if (File.Exists(pending) && !File.Exists(marker))
                    {
                        AnalysisRecovery.RequireComplete(_dataRoot, CancellationToken.None);
                        ChangeTree(_home, pack, owner, Partial);
                    }
                    throw;
                }
                catch (Exception error) when (rotated)
                {
                    // 격리 정리가 미완료라면 실행 복구기가 원래 파일 ID를 찾도록 위치를 그대로 둔다.
                    if (RunDiagnostic.Describe(error, phase).Code != "RECOVERY_REQUIRED")
                        RecoverRepair(pack, owner);
                    throw;
                }
            }, cancellation).ConfigureAwait(false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            RunDiagnostic.Describe(error, phase).Mark(error);
            throw;
        }
        finally
        {
            Gate.Release();
        }
    }

    private static void CheckOwner(string marker, byte[] owner)
    {
        using var stream = PackFiles.Read(marker);
        byte[] data = new byte[owner.Length];
        if (stream.Length != owner.Length || stream.ReadAtLeast(data, data.Length) != owner.Length ||
            !data.AsSpan().SequenceEqual(owner))
            throw new InvalidDataException("설치 소유권을 확인할 수 없습니다.");
    }

    private Pack InspectManifestOnly(PackFiles pins)
    {
        pins.Pin(_pack);
        byte[] raw = PackFiles.ReadVerified(Path.Combine(_pack, "manifest.json"), ExpectedHash);
        var pack = JsonSerializer.Deserialize<Pack>(raw, Format);
        if (pack is not { Schema: 1, Sources.Count: 8, Files.Count: > 0 })
            throw new InvalidDataException("분석 목록 형식을 확인해 주세요.");
        return pack;
    }

    private void InspectEntryPoints(PackFiles pins, Pack pack, CancellationToken cancellation)
    {
        // 공식 배포 목록의 필수 진입점만 확인한다. 설치 트리 전체는 복구와 버전 관리 때 검증한다.
        pins.Pin(Path.Combine(_home, "Lib", "site-packages"));
        foreach (string file in new[] { "python.exe", "python314.dll", "python3.dll", "Lib/site-packages/arkflow.py" })
        {
            cancellation.ThrowIfCancellationRequested();
            if (!pack.Files.TryGetValue(file, out string? hash))
                throw new InvalidDataException("분석 목록에 필요한 파일이 없습니다.");
            pins.Inspect(Path.Combine(_home, file), hash);
        }
    }

    private void InspectArchives(Pack pack, CancellationToken cancellation)
    {
        var expected = pack.Sources.Keys.Append("manifest.json").Append("arkflow.py").ToHashSet();
        foreach (var path in Directory.EnumerateFileSystemEntries(_pack))
        {
            cancellation.ThrowIfCancellationRequested();
            if (!expected.Remove(Path.GetFileName(path)))
                throw new InvalidDataException("분석팩에 등록되지 않은 파일이 있습니다.");
            if (path.EndsWith("manifest.json", StringComparison.Ordinal))
                continue;
            using var stream = PackFiles.Read(path);
            var name = Path.GetFileName(path);
            PackFiles.Match(stream, name == "arkflow.py" ? pack.Files["Lib/site-packages/arkflow.py"] :
                pack.Sources[name].Sha256);
        }
        if (expected.Count != 0)
            throw new InvalidDataException("분석팩에 필요한 파일이 없습니다.");
    }

    private void InspectTree(PackFiles pins, Pack pack, string marker, CancellationToken cancellation,
        bool allowIncomplete = false, string? directory = null)
    {
        directory ??= _home;
        HashSet<string> parents = [];
        foreach (var key in pack.Files.Keys)
            for (int pos = key.LastIndexOf('/'); pos > 0; pos = key.LastIndexOf('/', pos - 1))
                parents.Add(key[..pos]);

        var count = 0;
        var pending = new Stack<string>();
        pending.Push(directory);
        while (pending.TryPop(out var folder))
        {
            pins.Pin(folder);
            foreach (var path in Directory.EnumerateFileSystemEntries(folder))
            {
                cancellation.ThrowIfCancellationRequested();
                string relative = Path.GetRelativePath(directory, path).Replace('\\', '/');
                if (relative == marker)
                    continue;
                if (parents.Contains(relative))
                {
                    pending.Push(path);
                    continue;
                }
                if (!pack.Files.TryGetValue(relative, out var expected))
                    throw RunDiagnostic.UnexpectedEntry.Mark(new InvalidDataException("분석 환경에 등록되지 않은 항목이 있습니다."));
                pins.Inspect(path, allowIncomplete ? null : expected);
                count++;
            }
        }
        if (!allowIncomplete && count != pack.Files.Count)
            throw new InvalidDataException("설치 파일이 사라졌습니다. 분석 환경을 복구해 주세요.");
    }

    private void Install(PackFiles pins, Pack pack, CancellationToken cancellation)
    {
        void Save(string relative, Stream body)
        {
            cancellation.ThrowIfCancellationRequested();
            if (!pack.Files.TryGetValue(relative, out var hash))
                throw new InvalidDataException("등록되지 않은 설치 대상입니다.");
            pins.Prepare(_home, relative);
            string output = Path.Combine(_home, relative);
            if (File.Exists(output))
            {
                try
                {
                    using var source = PackFiles.Read(output);
                    PackFiles.Match(source, hash);
                    return;
                }
                catch (InvalidDataException)
                {
                    // 검증한 본인 설치의 불완전한 일반 파일만 연결을 끊고 다시 생성한다.
                    File.Delete(output);
                }
            }
            using var target = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            body.CopyTo(target);
        }

        foreach (var (name, source) in pack.Sources)
        {
            using var archive = PackFiles.Read(Path.Combine(_pack, name));
            PackFiles.Match(archive, source.Sha256);
            if (name.EndsWith(".whl", StringComparison.Ordinal))
            {
                using var wheel = new ZipArchive(archive, ZipArchiveMode.Read);
                foreach (var entry in wheel.Entries)
                {
                    if (entry.Name.Length == 0)
                        continue;
                    using var content = entry.Open();
                    Save("Lib/site-packages/" + entry.FullName, content);
                }
            }
            else
            {
                using var gzip = new GZipStream(archive, CompressionMode.Decompress);
                using var tar = new TarReader(gzip);
                while (tar.GetNextEntry() is { } item)
                {
                    if (item.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile) ||
                        !item.Name.StartsWith("python/", StringComparison.Ordinal))
                        throw new InvalidDataException("지원하지 않는 분석팩 형식입니다.");
                    Save(item.Name["python/".Length..], item.DataStream ?? Stream.Null);
                }
            }
        }
        using var sdk = PackFiles.Read(Path.Combine(_pack, "arkflow.py"));
        Save("Lib/site-packages/arkflow.py", sdk);
    }
}
