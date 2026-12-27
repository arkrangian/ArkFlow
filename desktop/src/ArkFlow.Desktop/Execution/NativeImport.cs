using Microsoft.Win32.SafeHandles;
using System.Buffers;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

// DAT-02. 절대경로는 네이티브 선택 결과로만 받는다. 서버에는 상대경로와 전송 결과만 보낸다.
internal sealed partial class NativeImport(string root, EngineClient client, string? profile = null)
{
    private const int Chunk = 8 << 20;
    private sealed record Source(string Native, string Relative, bool Folder, VerifiedPaths.Identity? Stamp);

    public Task<JsonElement> CopyAsync(string project, string target, string targetVersion, string[] sources,
        CancellationToken cancellation, Action<string, long, long>? progress = null, string[]? dropKinds = null) =>
        Task.Run(() => Transfer(project, target, targetVersion, sources, cancellation, progress, dropKinds), cancellation);

    private async Task<JsonElement> Transfer(string project, string target, string version, string[] sources,
        CancellationToken cancellation, Action<string, long, long>? progress, string[]? dropKinds)
    {
        var area = Project(project);
        VerifiedPaths.Child(Path.Combine(area, "Data_Folder"), target, allowEmpty: true);
        using var sourcesPinned = new VerifiedPaths();
        List<Source> files;
        try
        {
            files = Inspect(sources, sourcesPinned, cancellation);
            // 드롭된 최상위 객체가 모두 실제 트리와 일치해야 예약을 시작한다.
            if (dropKinds != null && !files.Where(x => !x.Relative.Contains('/'))
                    .Select(x => x.Folder ? "folder" : "file").SequenceEqual(dropKinds))
                throw new IncompleteDropException();
        }
        catch (Exception e) when (dropKinds != null && e is IOException or UnauthorizedAccessException)
        {
            throw new IncompleteDropException();
        }
        var entries = files.Select(x => new { path = x.Relative, size_bytes = x.Folder ? 0 : x.Stamp?.Size ?? 0,
                                            kind = x.Folder ? "folder" : "file" }).ToArray();
        long total = entries.Sum(x => x.size_bytes), done = 0;
        cancellation.ThrowIfCancellationRequested();
        // 예약의 응답을 받아야 취소 시에도 동일 소유권으로 finish를 보낼 수 있다.
        var reservation = await client.Post($"projects/{project}/imports",
            new { target, target_version = version, entries });
        string id = Canonical(reservation.GetProperty("import_id").GetString());
        string stage = Path.Combine(area, ".internal", "staging", id);
        string endpoint = $"imports/{id}";
        var items = new List<object>(files.Count);
        var timer = Stopwatch.StartNew();
        bool cancelled = false;
        try
        {
            using var staging = new VerifiedPaths();
            staging.DirectoryAt(stage);
            var drive = new DriveInfo(Path.GetPathRoot(stage)!);
            var buffer = ArrayPool<byte>.Shared.Rent(Chunk);
            try
            {
                progress?.Invoke(id, done, total);
                foreach (var source in files)
                {
                    string path = source.Relative;
                    await Check();
                    try
                    {
                        var destination = VerifiedPaths.Child(stage, path);
                        if (source.Stamp is not { } stamp)
                            throw new IOException();
                        if (source.Folder)
                        {
                            if (!Matches(sourcesPinned.DirectoryAt(source.Native), stamp))
                                throw new IOException();
                            staging.DirectoryAt(destination, create: true);
                            items.Add(new { path });
                            continue;
                        }
                        staging.DirectoryAt(Path.GetDirectoryName(destination)!);
                        var (input, current) = sourcesPinned.Read(source.Native);
                        using (input)
                        {
                            if (!Matches(current, stamp)) throw new IOException();
                            using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write,
                                FileShare.Read, 1, FileOptions.SequentialScan);
                            string digest = await StreamTo(input, output, buffer, current.Size, async portion =>
                            {
                                await Check();
                                if (drive.AvailableFreeSpace - portion < 5_000_000_000)
                                    throw new IOException("사용 가능한 공간이 부족합니다.", unchecked((int)0x80070070));
                            }, received =>
                            {
                                done += received;
                                progress?.Invoke(id, done, total);
                            }, cancellation);
                            VerifiedPaths.Recheck(input, source.Native, current);
                            items.Add(new { path, sha256 = digest });
                        }
                    }
                    catch (IOException ex) when ((ex.HResult & 0xffff) is 39 or 112)
                    {
                        items.Add(new { path, error = "NO_SPACE" });
                        break;
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        items.Add(new { path, error = "COPY_FAILED" });
                    }
                }
            }
            finally { ArrayPool<byte>.Shared.Return(buffer, clearArray: true); }
        }
        catch (OperationCanceledException) { cancelled = true; }
        catch
        {
            await client.Post(endpoint + "/finish", new { cancelled = true, items });
            throw;
        }
        return await client.Post(endpoint + "/finish",
            new { cancelled = cancelled || cancellation.IsCancellationRequested, items });

        async Task Check()
        {
            cancellation.ThrowIfCancellationRequested();
            if (timer.ElapsedMilliseconds < 250) return;
            var status = await client.Request(HttpMethod.Get, endpoint, cancellation: cancellation);
            timer.Restart();
            if (status.GetProperty("state").GetString() != "copying")
                throw new OperationCanceledException();
        }
    }

    private List<Source> Inspect(string[] sources, VerifiedPaths pins, CancellationToken token)
    {
        if (sources.Length is 0 or > 20_000) throw new InvalidDataException();
        var list = new List<Source>();
        int fileCount = 0;
        var selected = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var source in sources)
        {
            CheckExternal(source);
            var name = Path.GetFileName(source);
            if (!selected.Add(name)) throw new InvalidDataException("선택한 항목의 이름이 중복됩니다.");
            InspectOne(source, name);
        }
        return list;

        void InspectOne(string file, string path)
        {
            token.ThrowIfCancellationRequested();
            VerifiedPaths.Child(root, path);
            if (list.Count >= 20_000) throw new InvalidDataException("항목이 너무 많습니다.");
            var parent = Path.GetDirectoryName(file)!;
            if (!Path.EndsInDirectorySeparator(parent))
                pins.DirectoryAt(parent);
            var attributes = File.GetAttributes(file);
            if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Device | FileAttributes.Offline)) != 0)
                throw new InvalidDataException("연결되거나 오프라인인 항목은 복사할 수 없습니다.");
            if (attributes.HasFlag(FileAttributes.Directory))
            {
                var id = pins.DirectoryAt(file);
                list.Add(new(file, path, true, id));
                foreach (string child in Directory.EnumerateFileSystemEntries(file))
                    InspectOne(child, path + "/" + Path.GetFileName(child));
            }
            else
            {
                if (++fileCount > 10_000) throw new InvalidDataException("파일은 10,000개까지 반입할 수 있습니다.");
                try
                {
                    var (input, id) = pins.Read(file);
                    using (input)
                        list.Add(new(file, path, false, id));
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    list.Add(new(file, path, false, null));
                }
            }
        }
    }

    private static bool Matches(VerifiedPaths.Identity current, VerifiedPaths.Identity previous) =>
        current.Volume == previous.Volume && current.IndexLow == previous.IndexLow &&
        current.IndexHigh == previous.IndexHigh && current.CreatedLowHigh == previous.CreatedLowHigh &&
        current.WriteLowHigh == previous.WriteLowHigh && current.Size == previous.Size;

    private static async Task<string> StreamTo(FileStream input, FileStream output, byte[] buffer, long size,
        Func<int, Task>? before, Action<int>? received, CancellationToken cancellation)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long written = 0;
        while (written < size)
        {
            cancellation.ThrowIfCancellationRequested();
            int next = (int)Math.Min(size - written, Chunk);
            if (before != null) await before(next);
            var bytes = buffer.AsMemory(0, next);
            int count = await input.ReadAsync(bytes, cancellation);
            if (count == 0) throw new EndOfStreamException();
            await output.WriteAsync(bytes[..count], cancellation);
            hash.AppendData(buffer, 0, count);
            received?.Invoke(count);
            written += count;
        }
        if (input.ReadByte() != -1 || output.Length != size) throw new IOException();
        output.Flush(true);
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    private static string Canonical(string? id) =>
        Guid.TryParseExact(id, "D", out var guid) && id == guid.ToString("D") ? id : throw new InvalidDataException();

    private string Project(string id) => Path.Combine(root, "Workspace", "projects", Canonical(id));

    internal async Task OpenFolder(DataItem item, CancellationToken cancellation, Action<string> open)
    {
        var project = Canonical(item.ProjectId);
        using var pins = new VerifiedPaths();
        var directory = VerifiedPaths.Child(Path.Combine(Project(project), "Data_Folder"), item.Path, true);
        pins.DirectoryAt(directory);
        var list = await client.Request(HttpMethod.Get,
            $"projects/{project}/data?limit=1&path={Uri.EscapeDataString(item.Path)}",
            web: true, cancellation: cancellation);
        cancellation.ThrowIfCancellationRequested();
        if (list.GetProperty("entry_version").GetString() != item.EntryVersion)
            throw new InvalidOperationException("VERSION_CONFLICT");
        pins.DirectoryAt(directory);
        open(directory);
    }

    internal void CheckExternal(string file)
    {
        if (!Path.IsPathFullyQualified(file) || Path.GetPathRoot(file)?.Length != 3 ||
            Path.GetFullPath(file) != file || Path.EndsInDirectorySeparator(file) ||
            new DriveInfo(Path.GetPathRoot(file)!).DriveType is not (DriveType.Fixed or DriveType.Removable))
            throw new InvalidDataException();
        VerifiedPaths.Child(Path.GetDirectoryName(file)!, Path.GetFileName(file));
        foreach (var home in new[] { root, profile ?? root, AppContext.BaseDirectory })
        {
            var prefix = Path.TrimEndingDirectorySeparator(home) + "\\";
            if ((file + "\\").StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                prefix.StartsWith(file + "\\", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("앱과 분리된 경로를 선택해 주세요.");
        }
    }

    private async Task ConfirmEntry(string project, string path, string version, CancellationToken cancellation)
    {
        string folder = path.Contains('/') ? path[..path.LastIndexOf('/')] : "";
        string suffix = "";
        while (true)
        {
            string url = $"projects/{project}/data?limit=200&path={Uri.EscapeDataString(folder)}{suffix}";
            var listing = await client.Request(HttpMethod.Get, url, web: true, cancellation: cancellation);
            if (listing.GetProperty("items").EnumerateArray().Any(x =>
                x.GetProperty("path").GetString() == path && x.GetProperty("entry_version").GetString() == version))
                break;
            var cursor = listing.GetProperty("next_cursor").GetString();
            if (cursor is null) throw new InvalidDataException("VERSION_CONFLICT");
            suffix = "&cursor=" + Uri.EscapeDataString(cursor);
        }
    }

    public Task ExportAsync(string project, string path, string version, string destination,
        CancellationToken cancellation) => Task.Run(async () =>
    {
        CheckExternal(destination);
        if (!string.Equals(Path.GetExtension(path), Path.GetExtension(destination), StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
        using var pins = new VerifiedPaths();
        var source = VerifiedPaths.Child(Path.Combine(Project(project), "Data_Folder"), path);
        var (input, id) = pins.Read(source);
        await ConfirmEntry(project, path, version, cancellation);
        string parent = Path.GetDirectoryName(destination)!;
        if (!Path.EndsInDirectorySeparator(parent)) pins.DirectoryAt(parent);
        string temp = Path.Combine(parent, Guid.NewGuid().ToString("N") + ".partial");
        using var handle = CreateFileW(temp, 0x40010000, FileShare.Read, 0, 1, 0x00200000, 0);
        if (handle.IsInvalid) throw new IOException("내보내기 사본을 생성할 수 없습니다.");
        using var output = new FileStream(handle, FileAccess.Write);
        try
        {
            await StreamTo(input, output, new byte[Chunk], id.Size, null, null, cancellation);
            VerifiedPaths.Recheck(input, source, id);
            cancellation.ThrowIfCancellationRequested();
            // FILE_RENAME_INFO.ReplaceIfExists=false. 임시 경로가 아닌 복사한 핸들 자체를 확정한다.
            PublishNew(handle, destination);
        }
        catch
        {
            SetFileInformationByHandle(handle, 4, [1, 0, 0, 0], 4);
            throw;
        }
    }, cancellation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, FileShare share,
        nint security, int mode, uint flags, nint template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle file, int type, byte[] data, int size);
}
