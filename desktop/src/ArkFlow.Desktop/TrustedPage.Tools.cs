using System.Net.Http;
using System.Text.Json;

namespace ArkFlow.Desktop;

internal sealed partial class TrustedPage
{
    internal static async Task<ToolHead[]> SyncToolsAsync(EngineClient client, ToolRegistry registry, CancellationToken ct)
    {
        ToolHead[] tools;
        try { tools = await Task.Run(registry.Heads, ct); }
        catch (Exception) when (!ct.IsCancellationRequested) { tools = []; }
        await client.Request(HttpMethod.Put, "tools/catalog", new { tools }, cancellation: ct);
        return tools;
    }

    private async Task SettingsAsync(BridgeSession session, BridgeRequest request, ToolsRequest settings)
    {
        using var stop = new CancellationTokenSource();
        _cancel = stop;
        try
        {
            await Task.Yield();
            if (!Current(session) || _preparing) return;
            var project = settings.ProjectId;
            if (request.Command == "list_resumable")
            {
                var batches = await Task.Run(() => BatchJournal.Inspect(dataRoot, project), stop.Token);
                Send(session, new { request_id = request.RequestId, ok = true, result = new { batches } });
                return;
            }
            var registry = new ToolRegistry(dataRoot);
            async Task<bool> Test(ToolConfig tool, string fixture)
            {
                if (!Current(session) || _preparing || runs.Exclusive || fixture != "sample") return false;
                var proposal = await client.Post($"projects/{project}/tools/test-proposals",
                    new { tool = tool.Head, fixture_id = fixture }, stop.Token);
                var result = await runs.TestAsync(tool, proposal, stop.Token);
                return result.State == "success" && result.Outcome?.RemainingProcesses == 0 &&
                    result.Receipt != null && Current(session);
            }
            if (settings.Action == "manage")
            {
                var dialog = new ToolSettingsDialog(owner, registry, Test, () => SyncToolsAsync(client, registry, stop.Token));
                using var close = stop.Token.Register(() => owner.Dispatcher.InvokeAsync(() =>
                {
                    if (dialog.IsVisible) dialog.Close();
                }));
                dialog.ShowDialog();
            }
            var tools = await SyncToolsAsync(client, registry, stop.Token);
            Send(session, new { request_id = request.RequestId, ok = true,
                result = new { tools = JsonSerializer.SerializeToElement(tools, EngineClient.Json) } });
        }
        catch (Exception) { Reject(session, request, "NOT_READY"); }
        finally { _cancel = null; }
    }
}
