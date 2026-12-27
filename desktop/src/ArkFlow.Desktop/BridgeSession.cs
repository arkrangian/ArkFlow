using Microsoft.Web.WebView2.Core;
using System.IO;
using System.Text.Json;

namespace ArkFlow.Desktop;

internal sealed record ReviewRequest(string ProposalId, int Generation);
internal sealed record ToolsRequest(string ProjectId, string? Action = null);
internal sealed record StopRequest(string ExecutionId);
internal sealed record ImportTarget(string ProjectId, string Target, string TargetVersion, int Count, string[] Kinds);
internal sealed record DataItem(string ProjectId, string Path, string EntryVersion);
internal sealed record CloseResult(string RequestId,
    [property: System.Text.Json.Serialization.JsonPropertyName("canClose")] bool CanClose);

internal sealed record BridgeRequest(int V, string RequestId, string Command, JsonElement Payload)
{
    internal ReviewRequest Review()
    {
        var value = Payload.Deserialize<ReviewRequest>(EngineClient.Json) ?? throw new JsonException();
        if (!BridgeSession.IsId(value.ProposalId) || value.Generation < 1) throw new JsonException();
        return value;
    }

    internal ToolsRequest Tools()
    {
        var data = Payload.Deserialize<ToolsRequest>(EngineClient.Json) ?? throw new JsonException();
        if (!BridgeSession.IsId(data.ProjectId) || (Command == "tool_settings"
            ? data.Action is not ("list" or "manage") : Payload.EnumerateObject().Count() != 1))
            throw new JsonException();
        return data;
    }

    internal StopRequest Stop()
    {
        var value = Payload.Deserialize<StopRequest>(EngineClient.Json) ?? throw new JsonException();
        if (!BridgeSession.IsId(value.ExecutionId)) throw new JsonException();
        return value;
    }

    internal ImportTarget Import()
    {
        var data = Payload.Deserialize<ImportTarget>(EngineClient.Json) ?? throw new JsonException();
        RequirePath(data.Target, allowEmpty: true);
        if (!BridgeSession.IsId(data.ProjectId) ||
            data.TargetVersion.Length != 64 || !data.TargetVersion.All(char.IsAsciiHexDigitLower) ||
            data.Count is < 1 or > 20_000 || data.Kinds.Length != data.Count ||
            data.Kinds.Any(k => k is not ("file" or "folder")) ||
            (Command == "pick_import" && data.Count != 1))
            throw new JsonException();
        return data;
    }

    internal DataItem Item()
    {
        var data = Payload.Deserialize<DataItem>(EngineClient.Json) ?? throw new JsonException();
        RequirePath(data.Path, allowEmpty: Command == "open_folder");
        if (Command is "open_csv_sheet" or "export_csv_xlsx" &&
            System.IO.Path.GetExtension(data.Path).ToLowerInvariant() is not (".csv" or ".tsv"))
            throw new JsonException();
        if (!BridgeSession.IsId(data.ProjectId) ||
            data.EntryVersion.Length != 64 || !data.EntryVersion.All(char.IsAsciiHexDigitLower))
            throw new JsonException();
        return data;
    }

    private static void RequirePath(string path, bool allowEmpty)
    {
        try { VerifiedPaths.Child("", path, allowEmpty); }
        catch (InvalidDataException ex) { throw new JsonException("잘못된 자료 경로", ex); }
    }
}

internal sealed class IncompleteDropException : Exception;

// BRG-01. 같은 URL로 새로 고쳐도 이전 문서의 요청과 진행 알림을 재사용하지 않는다.
internal sealed class BridgeSession(ulong navigation)
{
    public ulong Navigation { get; } = navigation;
    public string Generation { get; } = Guid.NewGuid().ToString("N");
    public bool Ready { get; set; }
    private readonly HashSet<string> _received = new(StringComparer.Ordinal);
    private long _sequence;

    public bool Allows(ulong current, bool topLevel, string source, string document) =>
        current == Navigation && current != 0 && topLevel &&
        source == TrustedPage.Home && document == TrustedPage.Home;

    public object Notification(string name, object payload) => new { @event = name, seq = ++_sequence, payload };

    internal static bool IsId(string? id) =>
        Guid.TryParseExact(id, "D", out var guid) && id == guid.ToString("D");

    public BridgeRequest Read(string message, int objects)
    {
        if (!Ready || message.Length > 200_000) throw new JsonException();
        var request = JsonSerializer.Deserialize<BridgeRequest>(message, EngineClient.Json) ?? throw new JsonException();
        string id = request.RequestId;
        if (request.V != 1 || !id.StartsWith(Generation + ".", StringComparison.Ordinal) ||
            !IsId(id[(Generation.Length + 1)..]) || request.Payload.ValueKind != JsonValueKind.Object ||
            !_received.Add(id))
            throw new JsonException();
        if (request.Command != "drop_import" && objects != 0) throw new JsonException();
        if (request.Command is not ("tool_settings" or "list_resumable" or "review_proposal" or "stop_execution" or "drop_import" or "pick_import" or "export_item" or "open_folder" or "open_csv_sheet" or "export_csv_xlsx" or "close_result") &&
            (request.Command is not ("window_minimize" or "window_toggle_maximize" or "window_close" or
             "storage_location" or "change_location" or "analysis_status" or "analysis_repair" or "analysis_cleanup") ||
             request.Payload.EnumerateObject().Any()))
            throw new JsonException();
        return request;
    }

    // JS가 알려준 경로 문자열이나 본문은 사용하지 않는다. 네이티브가 받은 객체를 모두 확인한다.
    public static string[] Sources(ImportTarget target, IReadOnlyList<object?> objects)
    {
        if (objects.Count != target.Count) throw new IncompleteDropException();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var paths = new string[objects.Count];
        for (int i = 0; i < objects.Count; i++)
        {
            var path = objects[i] switch
            {
                CoreWebView2File file => file.Path,
                CoreWebView2FileSystemHandle handle when handle.Kind == CoreWebView2FileSystemHandleKind.Directory
                    && target.Kinds[i] == "folder" => handle.Path,
                CoreWebView2FileSystemHandle handle when handle.Kind == CoreWebView2FileSystemHandleKind.File
                    && target.Kinds[i] == "file" => handle.Path,
                FileInfo file => file.FullName,
                _ => throw new IncompleteDropException()
            };
            if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path) || !seen.Add(path))
                throw new IncompleteDropException();
            paths[i] = path;
        }
        return paths;
    }
}
