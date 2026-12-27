using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using static ArkFlow.Desktop.Snapshot;

namespace ArkFlow.Desktop;

internal sealed record ToolPlan(string ProposalId, string ConversationId, int Generation, string Kind,
    string Explanation, string[] Inputs, Limits Limits, long ExpiresAt, string State, string ProjectId,
    string ExecutionId, string ReservationId, string ManifestSha256, string ManifestBytesBase64,
    string ToolId, string ConfigSha256, string? SkillSha256 = null, string? SelectionRef = null,
    string? BatchId = null, string? SelectionSha256 = null, string? SourceExecutionId = null,
    SelectionPair[]? Pairs = null, Artifact[]? Completed = null, int? CompletedCount = null, int? TotalCount = null);

internal sealed record ToolInput(string PairId, string FullPath, string Display, string Sha256, long Size, string? EntryVersion);
internal sealed class ToolSnapshot : IDisposable
{
    private readonly VerifiedPaths _pins = new();
    public readonly ToolPlan Plan;
    public readonly string Hash, Stage, Record;
    public readonly ToolConfig Config;
    private readonly long _imageBytes;
    public readonly BatchJournal? Journal;
    public readonly List<ToolInput> Jobs = [];
    public long Ceiling => Math.Min(Plan.Limits.OutputBytes - _imageBytes, Journal == null ? Config.Limits.OutputBytes : Config.BatchOutputBytes);
    public int Timeout => Math.Min(Plan.Limits.WallMs, Journal == null ? Config.TimeoutMs : Config.BatchWallMs);

    public ToolSnapshot(string root, JsonElement reply, ExecutionRequest request, ToolConfig? test, CancellationToken ct)
    {
        try
        {
            Hash = reply.GetProperty("plan_sha256").GetString()!;
            var raw = reply.GetProperty("plan_bytes_base64").GetBytesFromBase64();
            Require(Digest(raw) == Hash);
            Plan = JsonSerializer.Deserialize<ToolPlan>(raw, EngineClient.Json) ?? throw new InvalidDataException();
            var p = Plan;
            Require(p.Kind == request.Kind && (test == null ? p.Kind == "run_local_tool" : p.Kind == "tool_test") &&
                p.ToolId == request.ToolId && p.ConfigSha256 == request.ConfigSha256 &&
                p.State == "prepared" && p.Generation == request.Generation && p.ProposalId == request.ProposalId &&
                p.ConversationId == request.ConversationId && p.SelectionRef == request.SelectionRef &&
                p.BatchId == request.BatchId && p.Inputs.SequenceEqual(request.Inputs!) &&
                p.Inputs.Length is > 0 and <= 20 && p.Inputs.Distinct().Count() == p.Inputs.Length &&
                (request.ProjectId == null || request.ProjectId == p.ProjectId) &&
                p.Limits is { MemoryBytes: > 0 and <= 1073741824, CpuMs: > 0 and <= 1800000,
                    WallMs: > 0 and <= 1800000, OutputBytes: > 0 and <= 4294967296, MaxFiles: > 0 and <= 200 });
            foreach (var id in new[] { p.ProjectId, p.ConversationId, p.ProposalId, p.ExecutionId, p.ReservationId })
                Require(BridgeSession.IsId(id));
            var manifest = Convert.FromBase64String(p.ManifestBytesBase64);
            Require(Digest(manifest) == p.ManifestSha256);
            var sources = JsonSerializer.Deserialize<Source[]>(manifest, EngineClient.Json) ?? throw new InvalidDataException();
            Require(sources.Select(s => s.Id).SequenceEqual(p.Inputs));
            Config = test ?? new ToolRegistry(root).Require(p.ToolId, p.ConfigSha256);
            Require(Config.ConfigSha256 == p.ConfigSha256 && Config.ToolId == p.ToolId);
            Config.Verify(_pins);
            // 예약한 결과 용량 내에서 가장 오래 살아 있는 단일 도구 사본의 공간을 먼저 뺀다.
            _imageBytes = Config.Dlls.Sum(d => new FileInfo(d.Path).Length) + new FileInfo(Config.ExePath).Length;
            Require(_imageBytes < p.Limits.OutputBytes);
            string project = Path.Combine(root, "Workspace", "projects", p.ProjectId);
            string data = Path.Combine(project, "Data_Folder");
            Stage = Path.Combine(project, ".internal", "staging", p.ExecutionId);
            Record = Path.Combine(project, ".internal", "executions", p.ExecutionId);
            _pins.DirectoryAt(Record);
            _pins.DirectoryAt(Stage);
            Require(!Directory.EnumerateFileSystemEntries(Stage).Any());
            var members = new Dictionary<MemberRef, string>();
            long size = 0;
            using var doc = JsonDocument.Parse(manifest);
            for (int i = 0; i < sources.Length; ++i)
            {
                var source = sources[i];
                Require(source.ViewId == null && (source.Kind == "folder" && p.BatchId != null || source.Kind == "file"));
                Require(source.Sha256 == (source.Kind == "folder"
                    ? Digest(Encoding.UTF8.GetBytes(doc.RootElement[i].GetProperty("files").GetRawText()))
                    : source.Files.Single().Sha256));
                var folder = VerifiedPaths.Child(test == null ? data : Record, source.Path, source.Kind == "folder");
                foreach (var f in source.Files)
                {
                    ct.ThrowIfCancellationRequested();
                    Require(f.SourcePath == null && f.SizeBytes >= 0 && checked(size += f.SizeBytes) <= 4294967296 &&
                        members.Count < 500);
                    var path = source.Kind == "folder" ? VerifiedPaths.Child(folder, f.RelativePath) : folder;
                    if (source.Kind == "file") Require(Path.GetFileName(path) == f.RelativePath);
                    if (test != null) Require(f.Sha256 == Digest("1"u8.ToArray()) && f.SizeBytes == 1 &&
                        source.Path == "sample" + Config.InputExts[0]);
                    var (file, identity) = _pins.Read(path);
                    using (file)
                    {
                        Require(identity.Size == f.SizeBytes);
                        if (test == null)
                            Require(f.EntryVersion == f.Sha256 && EntryVersion(file, identity) == f.EntryVersion);
                        else
                            Require(f.EntryVersion == null && Convert.ToHexStringLower(SHA256.HashData(file)) == f.Sha256);
                        VerifiedPaths.Recheck(file, path, identity);
                    }
                    members.Add(new(source.Id, f.RelativePath), path);
                }
            }
            void Add(string pair, MemberRef member, SourceFile file, string prefix = "")
            {
                var path = members[member];
                Require(Config.InputExts.Contains(Path.GetExtension(path), StringComparer.OrdinalIgnoreCase));
                Jobs.Add(new(pair, path, prefix + Path.GetRelativePath(test == null ? data : Record, path),
                    file.Sha256, file.SizeBytes, file.EntryVersion));
            }
            if (p.BatchId != null)
            {
                Require(test == null && BridgeSession.IsId(p.BatchId) && BridgeSession.IsId(p.SelectionRef) &&
                    BridgeSession.IsId(p.SourceExecutionId) && p.Pairs != null && p.Completed != null);
                var (selection, _) = _pins.Read(Path.Combine(data, "output", p.SourceExecutionId!, "selection.json"));
                var pairs = Selection.Parse(selection, sources);
                selection.Position = 0;
                Require(Convert.ToHexStringLower(SHA256.HashData(selection)) == p.SelectionSha256 &&
                    pairs.SequenceEqual(p.Pairs!) && pairs.Length == p.TotalCount && pairs.Length == p.Limits.MaxFiles);
                foreach (var pair in pairs)
                {
                    var src = members[pair.Source];
                    Add(pair.PairId, pair.ToolInput, Selection.Member(sources, pair.ToolInput).File,
                        Path.GetRelativePath(data, src) + " → ");
                }
                Journal = new BatchJournal(project, p.BatchId, new(p.ProjectId, p.BatchId, p.ToolId, p.ConfigSha256,
                    p.ManifestSha256, p.SelectionSha256!, p.SourceExecutionId!, pairs.Select(x => new BatchItem(x.PairId)).ToArray()));
                Journal.Reconcile();
                var done = Journal.Completed;
                Require(done.Length == p.CompletedCount && done.Length < Jobs.Count && done.SequenceEqual(p.Completed!) &&
                    done.Sum(x => x.SizeBytes) < Ceiling);
            }
            else
            {
                Require(p.SelectionRef == null && p.Pairs == null && sources.Single().Kind == "file");
                var file = sources[0].Files.Single();
                Add("single", new(sources[0].Id, file.RelativePath), file);
            }
            Current();
        }
        catch { Dispose(); throw; }
    }

    public void Current() => Require(Plan.ExpiresAt > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    public void Dispose()
    {
        Journal?.Dispose();
        _pins.Dispose();
    }
}
