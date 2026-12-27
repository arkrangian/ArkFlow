using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using static ArkFlow.Desktop.Snapshot;

namespace ArkFlow.Desktop;

internal sealed record BatchItem(string PairId, string State = "pending", string? ProposalId = null,
    string? ExecutionId = null, string? ChildExecutionId = null, string? Sha256 = null, long SizeBytes = 0,
    string? ErrorCode = null, long UpdatedAt = 0);

internal sealed record BatchRecord(string ProjectId, string BatchId, string ToolId, string ConfigSha256,
    string ManifestSha256, string SelectionSha256, string SourceExecutionId, BatchItem[] Items);

// BAT-02. 목적지와 예상 해시만 남긴다. 미완료 상태는 어떤 경우에도 실행 권한이 아니다.
internal sealed class BatchJournal : IDisposable
{
    private readonly VerifiedPaths _pins = new();
    private readonly string _file, _output;
    public BatchRecord Data { get; }
    public Artifact[] Completed => Data.Items.TakeWhile(i => i.State == "success")
        .Select(i => new Artifact(i.PairId + "/result.csv", i.SizeBytes, i.Sha256!)).ToArray();

    internal BatchJournal(string project, string batch, BatchRecord? expected = null)
    {
        try
        {
            Require(BridgeSession.IsId(batch));
            var folder = Path.Combine(project, ".internal", "executions", batch);
            _pins.DirectoryAt(folder, expected != null);
            _file = Path.Combine(folder, "batch.json");
            _output = Path.Combine(project, "Data_Folder", "output", batch);
            if (!File.Exists(_file) && expected != null)
            {
                Require(!Directory.Exists(_output));
                Data = expected;
                Check(project, batch);
                Flush();
            }
            else
            {
                using var reader = new VerifiedPaths();
                var (stream, id) = reader.Read(_file);
                Require(id.Size is > 0 and <= 1048576);
                Data = JsonSerializer.Deserialize<BatchRecord>(stream, EngineClient.Json) ?? throw new InvalidDataException();
                Check(project, batch);
                if (expected != null)
                    Require((Data with { Items = expected.Items }) == expected &&
                        Data.Items.Select(i => i.PairId).SequenceEqual(expected.Items.Select(i => i.PairId)));
            }
        }
        catch { Dispose(); throw; }
    }

    private void Check(string project, string batch)
    {
        Require(Data.BatchId == batch && Data.ProjectId == Path.GetFileName(project) &&
            BridgeSession.IsId(Data.ProjectId) && BridgeSession.IsId(Data.SourceExecutionId) &&
            Data.Items.Length is >= 1 and <= 200 &&
            Data.Items.Select(i => i.PairId).Distinct(StringComparer.OrdinalIgnoreCase).Count() == Data.Items.Length);
        foreach (var item in Data.Items)
            Require(Selection.ValidId(item.PairId) && item.State is
                "pending" or "running" or "publishing" or "success" or "failed" or "stopped");
    }

    private void Flush()
    {
        string next = _file + "." + Guid.NewGuid().ToString("N");
        using (var writer = new FileStream(next, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(writer, Data, EngineClient.Json);
            writer.Flush(true);
        }
        File.Move(next, _file, true);
    }

    private void Set(int index, BatchItem next)
    {
        Data.Items[index] = next with { UpdatedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() };
        Flush();
    }

    public void Begin(int index, string proposal, string execution, string child)
    {
        Require(index == Completed.Length && Data.Items[index].State is "pending" or "failed" or "stopped");
        Require(new[] { Data.BatchId, proposal, execution, child }.All(BridgeSession.IsId) &&
            new[] { Data.BatchId, proposal, execution, child }.Distinct().Count() == 4);
        Set(index, new(Data.Items[index].PairId, "running", proposal, execution, child));
    }

    public void Abort(int index, bool stopped, string? code)
    {
        var item = Data.Items[index];
        if (item.State == "running")
            Set(index, item with { State = stopped ? "stopped" : "failed", ErrorCode = code });
    }

    internal void Publishing(int index, string hash, long length)
    {
        var item = Data.Items[index];
        Require(item.State == "running" && hash.Length == 64 && length is > 0 and <= 1073741824);
        Set(index, item with { State = "publishing", Sha256 = hash, SizeBytes = length });
    }

    public void Publish(int index, string directory, Artifact result)
    {
        _pins.DirectoryAt(_output, true);
        var target = VerifiedPaths.Child(_output, Data.Items[index].PairId);
        Publishing(index, result.Sha256, result.SizeBytes);
        Directory.Move(directory, target);
        Confirm(index);
    }

    private void Confirm(int index)
    {
        var item = Data.Items[index];
        var dir = VerifiedPaths.Child(_output, item.PairId);
        _pins.DirectoryAt(dir);
        Require(Directory.EnumerateFileSystemEntries(dir).Count() == 1);
        var (file, id) = _pins.Read(Path.Combine(dir, "result.csv"));
        Require(id.Size == item.SizeBytes && Convert.ToHexStringLower(SHA256.HashData(file)) == item.Sha256);
        if (item.State == "publishing") Set(index, item with { State = "success" });
    }

    internal void Reconcile()
    {
        bool pending = false;
        for (int index = 0; index < Data.Items.Length; index++)
        {
            var item = Data.Items[index];
            if (item.State == "running") Abort(index, true, "INTERRUPTED");
            if (item.State is "success" or "publishing")
            {
                Require(!pending);
                if (item.State == "publishing" && !Directory.Exists(VerifiedPaths.Child(_output, item.PairId)))
                {
                    Set(index, item with { State = "stopped", ErrorCode = "INTERRUPTED" });
                    pending = true;
                }
                else Confirm(index);
            }
            else pending = true;
        }
    }

    private static IEnumerable<string> Entries(string path, VerifiedPaths pins)
    {
        if (!Directory.Exists(path)) yield break;
        pins.DirectoryAt(path);
        foreach (var dir in Directory.EnumerateDirectories(path))
        {
            if (!BridgeSession.IsId(Path.GetFileName(dir))) continue;
            pins.DirectoryAt(dir);
            yield return dir;
        }
    }

    // 일치하지 않는 결과는 그대로 남겨 조사할 수 있게 하고 재개 목록에서 제외한다.
    public static object[] Inspect(string root, string? projectId = null)
    {
        using var pins = new VerifiedPaths();
        var result = new List<object>();
        foreach (var project in Entries(Path.Combine(root, "Workspace", "projects"), pins))
        {
            if (projectId != null && Path.GetFileName(project) != projectId) continue;
            foreach (var entry in Entries(Path.Combine(project, ".internal", "executions"), pins))
            {
                if (!File.Exists(Path.Combine(entry, "batch.json")) || !File.Exists(Path.Combine(entry, "request.json"))) continue;
                try
                {
                    using var journal = new BatchJournal(project, Path.GetFileName(entry));
                    var data = journal.Data;
                    if (data.Items.All(i => i.State == "success")) continue;
                    journal.Reconcile();
                    int count = journal.Completed.Length;
                    if (count != data.Items.Length)
                        result.Add(new { batch_id = data.BatchId, tool_id = data.ToolId, completed = count, total = data.Items.Length });
                }
                catch (Exception ex) when (ex is IOException or InvalidDataException or JsonException or UnauthorizedAccessException)
                {
                    // 손상된 배치는 격리한다. 자동 교체하거나 다시 실행하지 않는다.
                }
            }
        }
        return result.ToArray();
    }

    public void Dispose() => _pins.Dispose();
}
