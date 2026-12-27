using System.IO;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class WorkbenchTests
{
    [Fact]
    public async Task HST_02_CanCloseRejectsLateDuplicateAndAlienRequest()
    {
        var gate = new CloseGate();
        string sent = "", cancelled = "";
        int commits = 0;
        Task<bool> Ask() => gate.AskAsync(id => sent = id, id => cancelled = id, () => ++commits > 0);
        var first = Ask();
        var initial = sent;
        Assert.False(await Ask());
        Assert.Equal(initial, sent);
        Assert.False(gate.Resolve(new("other", true)));
        Assert.True(gate.Resolve(new(initial, false)));
        Assert.False(await first);
        Assert.Equal(initial, cancelled);
        Assert.Equal(0, commits);
        var next = Ask();
        Assert.NotEqual(initial, sent);
        Assert.False(gate.Resolve(new(initial, true)));
        Assert.True(gate.Resolve(new(sent, true)));
        Assert.False(gate.Resolve(new(sent, true)));
        Assert.True(await next);
        Assert.Equal(1, commits);
    }

    [Fact]
    public async Task HST_02_TimeoutOrHostLossDoesNotClose()
    {
        var gate = new CloseGate();
        string first = "", cancelled = "";
        Assert.False(await gate.AskAsync(id => first = id, id => cancelled = id,
            () => throw new Exception(), TimeSpan.FromMilliseconds(40)));
        Assert.Equal(first, cancelled);
        Assert.False(gate.Resolve(new(first, true)));
        var pending = gate.AskAsync(_ => { }, _ => { }, () => throw new Exception());
        gate.Abort();
        Assert.False(await pending);
        Assert.False(await gate.AskAsync(id => gate.Resolve(new(id, true)), _ => { }, () => false));
    }

    [Fact]
    public void HST_02_WebRoutesPermitDocumentOperationsButNeverNativeOnly()
    {
        string api = "http://127.0.0.1:5555/api/v1/";
        string id = Guid.NewGuid().ToString("D");
        bool Allow(string path, string verb = "GET") => WorkbenchPolicy.Allows(api + path, 5555, verb);
        Assert.True(Allow("projects?limit=200"));
        Assert.True(Allow($"projects/{id}/data?path=parent%2Ffolder&limit=1"));
        Assert.True(Allow($"projects/{id}/data/entry", "DELETE"));
        Assert.True(Allow($"documents/{id}/attachments", "OPTIONS"));
        Assert.True(Allow($"documents/{id}/attachments", "POST"));
        Assert.True(Allow($"documents/{id}/content", "PUT"));
        Assert.True(Allow($"attachments/{id}"));
        Assert.False(Allow($"documents/{id}/content", "GET"));
        Assert.False(Allow($"projects/{id}/imports", "POST"));
        Assert.False(Allow($"imports/{id}/finish", "POST"));
        Assert.False(Allow($"imports/{id}/finish", "OPTIONS"));
        Assert.False(Allow($"executions/{id}/finish", "POST"));
        Assert.False(Allow("documents/../content", "PUT"));
        Assert.False(WorkbenchPolicy.Allows(api+"health", 5556, "GET"));
        Assert.False(WorkbenchPolicy.Allows(TrustedPage.Origin + ".other/assets/script.js", 5555, "GET"));
        Assert.False(WorkbenchPolicy.Allows(TrustedPage.Origin + "/assets/../evil.js", 5555, "GET"));
        Assert.True(WorkbenchPolicy.Allows(TrustedPage.Origin + "/assets/module.js", 5555, "GET"));
        Assert.True(WorkbenchPolicy.Blob(WorkbenchPolicy.BlobPrefix + id));
        Assert.False(WorkbenchPolicy.Blob("blob:https://untrusted.example/" + id));
    }

    [Fact]
    public void HST_02_CloseResultStrictShapeAndNoAbsolutePath()
    {
        var session = new BridgeSession(1) { Ready = true };
        BridgeRequest Read(string command, object payload) => session.Read(JsonSerializer.Serialize(new
        {
            v = 1, request_id = $"{session.Generation}.{Guid.NewGuid():D}", command, payload
        }), 0);
        var id = Guid.NewGuid().ToString("D");
        var ok = Read("close_result", new { request_id = id, canClose = true });
        Assert.Equal(new CloseResult(id, true), ok.Payload.Deserialize<CloseResult>(EngineClient.Json));
        Assert.Throws<JsonException>(() => Read("close_result", new { request_id = id, canClose = true, detail = "extra" })
            .Payload.Deserialize<CloseResult>(EngineClient.Json));
        Assert.Throws<JsonException>(() => Read("change_location", new { path = "x" }));
        var version = new string('0', 64);
        DataItem Entry(string path) => Read("export_item", new { project_id = id, path, entry_version = version }).Item();
        Assert.Equal("parent/보고서.xlsx", Entry("parent/보고서.xlsx").Path);
        foreach (var path in new[] { "a/../b", "", "/b", "CON", "a:stream", Path.GetTempPath() })
            Assert.Throws<JsonException>(() => Entry(path));
        var folder = Read("pick_import", new
        {
            project_id = id, target = "sub/folder", target_version = version, kinds = new[] { "folder" }, count = 1
        }).Import();
        Assert.Equal("sub/folder", folder.Target);
    }

    [Fact]
    public void UI_06_StorageChangePreservesPreviousAndReopens()
    {
        var root = Directory.CreateTempSubdirectory("ArkFlow-Location-");
        try
        {
            var next = Directory.CreateDirectory(Path.Combine(root.FullName, "Other")).FullName;
            var first = Path.Combine(root.FullName, "첫 작업");
            var sample = Path.Combine(first, "sample.txt");
            using (var before = new Bootstrap(root.FullName, sandbox: true))
            {
                before.Choose(first);
                File.WriteAllText(sample, "sample");
                Assert.Throws<InvalidDataException>(() => before.ChangeLocation(first, first));
                Assert.Throws<InvalidDataException>(() => before.ChangeLocation(first, Path.Combine(first, "child")));
                before.ChangeLocation(first, next);
            }
            using var after = new Bootstrap(root.FullName, sandbox: true);
            Assert.Equal(next, after.Read());
            Assert.Equal("sample", File.ReadAllText(sample));
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task UI_06_OpenFolderRequiresCurrentVersionAndPinnedDirectory()
    {
        using var profile = new NativeImportTests.Profile();
        var (_, version) = await profile.Begin();
        string? opened = null;
        var item = new DataItem(profile.Project, "", version);
        await Assert.ThrowsAsync<InvalidOperationException>(() => profile.Import.OpenFolder(
            item with { EntryVersion = "stale" }, default, folder => opened = folder));
        Assert.Null(opened);
        await profile.Import.OpenFolder(item, default, folder => opened = folder);
        Assert.Equal(Path.Combine(profile.Root, "Workspace", "projects", profile.Project, "Data_Folder"), opened);
    }
}
