using Microsoft.Win32.SafeHandles;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ArkFlow.Desktop;

internal record Limits(long MemoryBytes, int CpuMs, int WallMs, long OutputBytes, int MaxFiles);
internal record Plan(string ProposalId, string ConversationId, int Generation, string Kind, string Explanation,
    string[] Inputs, string Code, string CodeSha256, Limits Limits, long ExpiresAt, string State, string ProjectId,
    string ExecutionId, string ReservationId, string EnvironmentSha256, string ManifestSha256, string ManifestBytesBase64,
    string? SkillSha256 = null);
internal record SourceFile(string RelativePath, long SizeBytes, string Sha256, string? SourcePath = null, string? EntryVersion = null);
internal record Source(string Id, string Kind, string Label, string Path, string EntryVersion, string Sha256, SourceFile[] Files, string? ViewId = null);
internal record Artifact(string Path, long SizeBytes, string Sha256);
internal record ExecutionRequest(string? ProjectId, string ConversationId, string ProposalId, int Generation,
    string? CodeSha256 = null, string[]? Inputs = null, string Kind = "run_python",
    string? ToolId = null, string? ConfigSha256 = null, string? SelectionRef = null, string? BatchId = null);

// ISO-01. 서버가 직렬화한 원문과 독립적으로 연 파일 핸들 모두를 검증한다.
internal sealed class Snapshot : IDisposable
{
    private readonly VerifiedPaths _pins = new();
    private readonly Dictionary<string, VerifiedPaths.Identity> _copies = new(StringComparer.Ordinal);
    private FileStream? _script;
    private string? _inputRoot;
    private readonly HashSet<string> _expected = new(StringComparer.OrdinalIgnoreCase);
    private static readonly UTF8Encoding Utf8 = new(false, true);
    public Plan Plan { get; }
    public Source[] Sources { get; }
    public string Hash { get; }

    internal static string Digest(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicInfo
    {
        public long Created, Accessed, Modified, Changed;
        public uint Flags;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int informationClass,
        out BasicInfo info, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out VerifiedPaths.Identity info);

    // DAT-01. 서버의 Stamp.version과 같은 순서로 NTFS 파일 ID와 원시 FILETIME을 직렬화한다.
    internal static string EntryVersion(FileStream file, VerifiedPaths.Identity id)
    {
        if (!GetFileInformationByHandleEx(file.SafeFileHandle, 0, out var info, (uint)Marshal.SizeOf<BasicInfo>()))
            throw new IOException("입력 파일 버전을 확인할 수 없습니다.");
        ulong index = ((ulong)id.IndexHigh << 32) | id.IndexLow;
        var key = FormattableString.Invariant($"{id.Volume}|{index}|F|{id.Size}|{info.Modified}|{info.Changed}|{info.Created}|{(uint)id.Attributes}");
        return Digest(Encoding.ASCII.GetBytes(key));
    }

    private static string Checksum(Stream file)
    {
        file.Position = 0;
        return Convert.ToHexStringLower(SHA256.HashData(file));
    }

    internal static void Require(bool condition)
    {
        if (!condition) throw new InvalidDataException("실행 계획이나 입력이 변경되었습니다. 다시 검토해 주세요.");
    }

    public Snapshot(JsonElement response, ExecutionRequest request)
    {
        Hash = response.GetProperty("plan_sha256").GetString()!;
        var raw = response.GetProperty("plan_bytes_base64").GetBytesFromBase64();
        Require(Digest(raw) == Hash);
        Plan = JsonSerializer.Deserialize<Plan>(raw, EngineClient.Json) ?? throw new InvalidDataException();
        var p = Plan;
        Require(p.ProposalId == request.ProposalId && p.ConversationId == request.ConversationId &&
            p.Generation == request.Generation &&
            (request.ProjectId is null
                ? p.CodeSha256 == request.CodeSha256 && request.Inputs != null && p.Inputs.SequenceEqual(request.Inputs)
                : p.ProjectId == request.ProjectId) &&
            (p.SkillSha256 is null || Regex.IsMatch(p.SkillSha256, @"\A[a-f0-9]{64}\z")) &&
            p.State == "prepared" && p.Kind == "run_python" && p.EnvironmentSha256 == AnalysisEnvironment.ExpectedHash &&
            p.Limits is { MemoryBytes: > 0 and <= 2147483648L, CpuMs: > 0 and <= 600000,
                WallMs: > 0 and <= 600000, OutputBytes: > 0 and <= 4294967296, MaxFiles: > 0 and <= 200 } &&
            p.Inputs.Length is > 0 and <= 20 && p.Inputs.Distinct().Count() == p.Inputs.Length &&
            Digest(Utf8.GetBytes(p.Code)) == p.CodeSha256 && !p.Code.Contains('\0') && !p.Explanation.Contains('\0'));
        foreach (var id in new[] { p.ProjectId, p.ConversationId, p.ProposalId, p.ExecutionId, p.ReservationId })
            Require(Guid.TryParseExact(id, "D", out var value) && id == value.ToString("D"));
        byte[] manifest = Convert.FromBase64String(p.ManifestBytesBase64);
        Require(Digest(manifest) == p.ManifestSha256);
        Sources = JsonSerializer.Deserialize<Source[]>(manifest, EngineClient.Json) ?? throw new InvalidDataException();
        Require(Sources.Select(s => s.Id).SequenceEqual(p.Inputs));
        using var doc = JsonDocument.Parse(manifest);
        long total = 0;
        int count = 0;
        for (int i = 0; i < Sources.Length; ++i)
        {
            var source = Sources[i];
            Require(source.EntryVersion.Length > 0 && source.Label.Length > 0);
            if (source.Kind == "table")
            {
                Require(Regex.IsMatch(source.Id, @"\Atbl_[0-9]{2,}\z") &&
                    source.Path == source.Id + ".json" && source.Files.Length == 1 &&
                    source.Files[0].RelativePath == source.Path &&
                    Regex.IsMatch(source.EntryVersion, @"\A[1-9][0-9]{0,18}\z"));
            }
            else
                Require(Regex.IsMatch(source.Id, @"\Asrc_[0-9]{2,}\z") && source.Kind is "file" or "folder");
            if (source.ViewId == null)
                Require(source.Files.All(f => f.SourcePath == null));
            else
                Require(source.Kind == "folder" && BridgeSession.IsId(source.ViewId) &&
                    source.Path is "selected_source" or "converted_results" && source.Files.All(f => f.SourcePath != null));
            if (source.Path.Split('/')[0].Equals("output", StringComparison.OrdinalIgnoreCase))
                Require(source.Kind == "folder" && source.Path.StartsWith("output/", StringComparison.Ordinal)
                    && BridgeSession.IsId(source.Path["output/".Length..]));
            var checksum = source.Kind == "folder"
                ? Digest(Utf8.GetBytes(doc.RootElement[i].GetProperty("files").GetRawText()))
                : source.Files.Single().Sha256;
            Require(checksum == source.Sha256);
            foreach (var f in source.Files)
            {
                Require(f.SizeBytes >= 0 && checked(total += f.SizeBytes) <= 4294967296 && ++count <= 500);
                // 원본 파일은 메타데이터 지문, 표·검증된 결과와 매니페스트는 본문 해시를 사용한다.
                if (source.Kind == "table" || source.Path.StartsWith("output/", StringComparison.Ordinal)
                    || source.ViewId != null && (source.Path != "selected_source" || f.RelativePath == "manifest.json"))
                    Require(f.EntryVersion == null);
                else if (source.ViewId == null)
                    Require(f.EntryVersion == f.Sha256 && (source.Kind != "file" || source.EntryVersion == f.EntryVersion));
                Require(f.RelativePath.Length > 0 && Regex.IsMatch(f.Sha256, @"\A[a-f0-9]{64}\z"));
            }
        }
        Current();
    }

    public void Current() => Require(Plan.ExpiresAt > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    public IsolatedRun Stage(string root, string python, CancellationToken token)
    {
        var basePath = Path.Combine(root, "Workspace", "projects", Plan.ProjectId);
        var workspace = Path.Combine(basePath, "Data_Folder");
        var stage = Path.Combine(basePath, ".internal", "staging", Plan.ExecutionId);
        var record = Path.Combine(basePath, ".internal", "executions", Plan.ExecutionId);
        _pins.DirectoryAt(record);
        _pins.DirectoryAt(stage);
        Require(!Directory.EnumerateFileSystemEntries(stage).Any());
        var script = Path.Combine(stage, "script.py");
        using (var file = new FileStream(script, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
        {
            file.Write(Utf8.GetBytes(Plan.Code));
            file.Flush(true);
        }
        _script = _pins.Read(script).File;
        Require(Checksum(_script) == Plan.CodeSha256);
        _inputRoot = Path.Combine(stage, "input");
        var inputs = new List<RunInput>();
        var buffer = new byte[1024 * 1024];
        foreach (var source in Sources)
        {
            // INP-02. 표는 서버가 실행별로 확정한 단일 JSON만 허용한다.
            string origin = source.Kind == "table"
                ? VerifiedPaths.Child(record, source.Path)
                : VerifiedPaths.Child(workspace, source.Path, source.Kind == "folder");
            if (source.ViewId != null)
            {
                origin = Path.Combine(basePath, ".internal", "executions", source.ViewId, "views", source.Path);
                Selection.CheckView(_pins, origin, source);
            }
            if (source.Kind == "folder") _pins.DirectoryAt(origin);
            string copy = Path.Combine(stage, "input", source.Id);
            _pins.DirectoryAt(copy, true);
            _expected.Add(copy);
            foreach (var f in source.Files)
            {
                token.ThrowIfCancellationRequested();
                var original = source.ViewId != null && f.RelativePath != "manifest.json"
                    ? VerifiedPaths.Child(workspace, f.SourcePath!)
                    : source.Kind == "folder" ? VerifiedPaths.Child(origin, f.RelativePath) : origin;
                if (source.Kind == "file") Require(Path.GetFileName(original) == f.RelativePath);
                var target = VerifiedPaths.Child(copy, f.RelativePath);
                _pins.DirectoryAt(Path.GetDirectoryName(target)!, true);
                var (stream, identity) = _pins.Read(original);
                using (stream)
                {
                    Require(identity.Size == f.SizeBytes);
                    if (f.EntryVersion != null) Require(EntryVersion(stream, identity) == f.EntryVersion);
                    bool byContent = f.EntryVersion == null || source.ViewId != null;
                    using var sha = byContent ? IncrementalHash.CreateHash(HashAlgorithmName.SHA256) : null;
                    using var dest = new FileStream(target, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read);
                    int n;
                    while ((n = stream.Read(buffer)) != 0)
                    {
                        token.ThrowIfCancellationRequested();
                        sha?.AppendData(buffer.AsSpan(0, n));
                        dest.Write(buffer, 0, n);
                    }
                    Require(dest.Length == f.SizeBytes);
                    if (sha != null) Require(Convert.ToHexStringLower(sha.GetHashAndReset()) == f.Sha256);
                    VerifiedPaths.Recheck(stream, original, identity);
                    if (f.EntryVersion != null) Require(EntryVersion(stream, identity) == f.EntryVersion);
                    // 디스크 동기화 없이 관리 버퍼만 비우고 사본의 파일 ID를 보존한다.
                    dest.Flush();
                    if (!GetFileInformationByHandle(dest.SafeFileHandle, out var staged)) throw new IOException();
                    _copies.Add(target, staged);
                }
                if (source.Kind == "table")
                {
                    // 승인된 표 JSON은 일반 파일과 구분해 내용과 스키마를 검사하고 핸들로 보호한다.
                    var table = _pins.Read(target).File;
                    Require(Checksum(table) == f.Sha256);
                    TableInput.Check(table, source);
                }
                // 마지막 쓰기 시각은 쓰기 핸들이 닫힌 시점에 확정된다.
                var stamp = _copies[target];
                stamp.WriteLowHigh = File.GetLastWriteTimeUtc(target).ToFileTimeUtc();
                _copies[target] = stamp;
                for (var item = target; item != copy; item = Path.GetDirectoryName(item)!)
                    _expected.Add(item);
                if (source.Kind != "folder") copy = target;
            }
            inputs.Add(new RunInput(source.Id, source.Kind, source.Label, source.Sha256, copy));
        }
        var l = Plan.Limits;
        return new(Plan.ExecutionId, Path.GetDirectoryName(python)!, python, stage, record, inputs,
            l.MemoryBytes, l.CpuMs, l.WallMs, l.OutputBytes, l.MaxFiles);
    }

    // 승인 대기 중 파일 교체·추가를 검사한다. 입력 본문 재독 없이 파일별 핸들을 즉시 닫는다.
    public void VerifyStaged(CancellationToken token)
    {
        if (_inputRoot is null || _script is null) throw new InvalidDataException();
        Require(Checksum(_script) == Plan.CodeSha256);
        var unseen = new HashSet<string>(_expected, StringComparer.Ordinal);
        void Inspect(string path)
        {
            foreach (var child in Directory.EnumerateFileSystemEntries(path))
            {
                token.ThrowIfCancellationRequested();
                Require(unseen.Remove(child));
                if (!_copies.TryGetValue(child, out var before))
                {
                    _pins.DirectoryAt(child);
                    Inspect(child);
                    continue;
                }
                var (file, after) = _pins.Read(child);
                using (file)
                {
                    Require(before.Volume == after.Volume && before.IndexHigh == after.IndexHigh &&
                        before.IndexLow == after.IndexLow && before.Size == after.Size &&
                        before.WriteLowHigh == after.WriteLowHigh && before.CreatedLowHigh == after.CreatedLowHigh);
                }
            }
        }
        Inspect(_inputRoot);
        Require(unseen.Count == 0);
    }

    public static Artifact[] Outputs(IsolatedRun run, Source[] sources)
    {
        var root = Path.Combine(run.StageRoot, "output");
        using var pins = new VerifiedPaths();
        var files = new List<Artifact>();
        long total = 0;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        void Walk(string directory)
        {
            pins.DirectoryAt(directory);
            foreach (var path in Directory.EnumerateFileSystemEntries(directory))
            {
                var relative = Path.GetRelativePath(root, path).Replace('\\', '/');
                Require(VerifiedPaths.Child(root, relative) == path && seen.Add(relative) && seen.Count <= 10000);
                if (Directory.Exists(path)) { Walk(path); continue; }
                var (file, id) = pins.Read(path);
                Require(files.Count < run.MaxFiles && checked(total += id.Size) <= run.OutputBytes);
                // Python 표에는 요약·서문 행이 섞일 수 있다. 도구 변환 CSV는 열 개수를 엄격히 검사한다.
                ResultValidation.Check(relative, file, allowVariableCsvWidth: run.Tool is null);
                if (relative == "selection.json") Selection.Parse(file, sources);
                var hash = Checksum(file);
                VerifiedPaths.Recheck(file, path, id);
                files.Add(new(relative, id.Size, hash));
            }
        }
        Walk(root);
        return files.OrderBy(x => x.Path, StringComparer.Ordinal).ToArray();
    }

    public void Dispose() => _pins.Dispose();
}
