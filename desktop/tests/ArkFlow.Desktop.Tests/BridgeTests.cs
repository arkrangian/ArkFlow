using System.IO;
using System.Net.Http;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class BridgeTests
{
    private const string Home = TrustedPage.Home;
    private static BridgeSession Session() => new(5) { Ready = true };

    private static string Message(BridgeSession session, string command, object payload) =>
        JsonSerializer.Serialize(new
        {
            v = 1, request_id = session.Generation + "." + Guid.NewGuid().ToString("D"), command, payload
        });

    [Theory]
    [InlineData("open_csv_sheet")]
    [InlineData("export_csv_xlsx")]
    public void BRG_01_CsvRequiresRelativeEntryWithoutWebBytes(string command)
    {
        var page = Session();
        string project = Guid.NewGuid().ToString("D");
        string version = new('a', 64);
        DataItem Read(string path, int objects = 0) => page.Read(Message(page, command,
            new { project_id = project, path, entry_version = version }), objects).Item();
        Assert.Equal("output/사본.TSV", Read("output/사본.TSV").Path);
        foreach (string path in new[] { "../a.csv", "/a.csv", "a.exe", @"x\a.csv", "" })
            Assert.Throws<JsonException>(() => Read(path));
        Assert.Throws<JsonException>(() => Read("a.csv", 1));
        Assert.Throws<JsonException>(() => page.Read(Message(page, command,
            new { project_id = project, path = "a.csv", entry_version = version, base64 = "AA==" }), 0).Item());
    }

    [Theory]
    [InlineData("Data_Folder.csv", 1, "시트")]
    [InlineData("output/data_folder.csv", 2, "시트 (2)")]
    [InlineData("예시/수치..csv", 3, "수치 (3)")]
    public void XLS_01_SheetNames(string path, int attempt, string name)
    {
        Assert.Equal(name, NativeImport.SheetName(path, attempt));
        string clipped = NativeImport.SheetName(new string('가', 115) + "🌐자료.csv", 2);
        Assert.True(clipped.Length <= 120 && clipped.IsNormalized());
    }

    [Fact]
    public void XLS_01_Utf8SheetBodyIsNeverReinterpreted()
    {
        var (body, warnings) = NativeImport.DecodeSheet(
            """{"body":{"cell":{"v":"=1+1","t":1},"이름":"항목","n":-3.14},"warnings":["확인"]}"""u8.ToArray());
        var json = NativeImport.CreatePayload("자료", body);
        using var decoded = JsonDocument.Parse(json);
        var result = decoded.RootElement.GetProperty("body");
        Assert.Equal("=1+1", result.GetProperty("cell").GetProperty("v").GetString());
        Assert.Equal(-3.14, result.GetProperty("n").GetDouble());
        Assert.Equal("항목", result.GetProperty("이름").GetString());
        Assert.Equal("확인", Assert.Single(warnings));
        Assert.Throws<InvalidDataException>(() => NativeImport.DecodeSheet("""{"body":{},"warnings":[],"path":""}"""u8.ToArray()));
        Assert.Throws<InvalidOperationException>(() => NativeImport.CreatePayload("자료", new byte[32 << 20]));
    }

    private static ImportTarget Target(params string[] kinds) =>
        new(Guid.NewGuid().ToString("D"), "", new string('a', 64), kinds.Length, kinds);

    [Fact]
    public void BRG_01_OriginFrameNavigationAndReplay()
    {
        var page = Session();
        Assert.True(page.Allows(5, true, Home, Home));
        Assert.False(page.Allows(4, true, Home, Home));
        Assert.False(page.Allows(5, false, Home, Home));
        Assert.False(page.Allows(5, true, Home + "?x", Home));
        Assert.False(page.Allows(5, true, Home, "about:blank"));
        string close = Message(page, "window_close", new { });
        Assert.Throws<JsonException>(() => Session().Read(close, 0));
        page.Ready = false;
        Assert.Throws<JsonException>(() => page.Read(close, 0));
        page.Ready = true;
        Assert.Equal("window_close", page.Read(close, 0).Command);
        Assert.Throws<JsonException>(() => page.Read(close, 0));
        Assert.Throws<JsonException>(() => page.Read(Message(page, "window_minimize", new { }), 1));
        Assert.Throws<JsonException>(() => page.Read(Message(page, "window_toggle_maximize", new { extra = 1 }), 0));
        Assert.Throws<JsonException>(() => page.Read(Message(page, "unknown", new { }), 0));
        var first = JsonSerializer.SerializeToElement(page.Notification("window_state_changed", new { }));
        var next = JsonSerializer.SerializeToElement(page.Notification("import_progress", new { }));
        Assert.Equal(1, first.GetProperty("seq").GetInt32());
        Assert.Equal(2, next.GetProperty("seq").GetInt32());
    }

    [Fact]
    public void BRG_01_ResourceAllowListIsBoundToPortAndMethod()
    {
        const string api = "http://127.0.0.1:5001/api/v1/";
        var id = Guid.NewGuid().ToString("D");
        string data = api + $"projects/{id}/data?path=&limit=1";
        string cancel = api + $"imports/{id}/cancel";
        Assert.True(TrustedPage.Allows(data, 5001));
        Assert.True(TrustedPage.Allows(cancel, 5001, "POST"));
        Assert.True(TrustedPage.Allows(cancel, 5001, "OPTIONS"));
        Assert.False(TrustedPage.Allows(cancel, 5001, "GET"));
        Assert.False(TrustedPage.Allows(data, 5001, "POST"));
        Assert.False(TrustedPage.Allows(data, 5002));
        Assert.False(TrustedPage.Allows(data + "&extra", 5001));
        Assert.False(TrustedPage.Allows(api + $"projects/{id}/imports", 5001, "POST"));
        Assert.False(TrustedPage.Allows(api + $"imports/{id}/finish", 5001, "POST"));
    }

    [Fact]
    public void BRG_01_RejectsUnknownDuplicateKeysAndBrowserSources()
    {
        var page = Session();
        string request = Message(page, "drop_import", new
        {
            project_id = Guid.NewGuid().ToString("D"), target = "", target_version = new string('b', 64),
            count = 1, kinds = new[] { "file" }
        });
        foreach (var field in new[] { "\"v\":1,", "\"extra\":true," })
            Assert.Throws<JsonException>(() => page.Read(request.Insert(1, field), 1));
        Assert.Throws<JsonException>(() => page.Read(request.Replace("\"v\":1", "\"v\":2"), 1));
        var data = page.Read(request, 1).Import();
        Assert.Equal("file", Assert.Single(data.Kinds));
        string Import(object payload) => Message(page, "drop_import",
            JsonSerializer.SerializeToElement(payload, EngineClient.Json));
        foreach (var invalid in new[]
        {
            data with { Target = "../" }, data with { TargetVersion = "x" }, data with { Count = 2 },
            data with { Kinds = ["unknown"] }, data with { ProjectId = "bad" }
        })
            Assert.Throws<JsonException>(() => page.Read(Import(invalid), 1).Import());
        foreach (var field in new[] { "\"source\":\"C:/x\",", "\"base64\":\"AA==\",", "\"target\":\"\"," })
        {
            var invalid = Import(data).Replace("\"project_id\":", field + "\"project_id\":");
            Assert.Throws<JsonException>(() => page.Read(invalid, 1).Import());
        }
        Assert.Throws<JsonException>(() => page.Read(Message(page, "pick_import", new { }), 1));
    }

    [Fact]
    public void BRG_02_RejectsMissingExtraNullStringAndDuplicateObjectsAsOneRequest()
    {
        var target = Target("file", "folder");
        var file = new FileInfo(Path.Combine(Path.GetTempPath(), "example.txt"));
        var folder = new FileInfo(Path.Combine(Path.GetTempPath(), "빈 폴더"));
        Assert.Equal([file.FullName, folder.FullName], BridgeSession.Sources(target, [file, folder]));
        foreach (object?[] objects in new object?[][]
        {
            [], [file], [file, folder, file], [file, null], [file, folder.FullName], [file, new object()], [file, file]
        })
            Assert.Throws<IncompleteDropException>(() => BridgeSession.Sources(target, objects));
    }

    [Fact]
    public async Task BRG_02_RealServerRejectsMismatchedKindsFixedProfileAndStaleVersionBeforeCopy()
    {
        using var profile = new NativeImportTests.Profile();
        var (client, version) = await profile.Begin();
        var source = Path.Combine(profile.ClientFolder, "sample.txt");
        File.WriteAllText(source, "sample");
        var folder = Directory.CreateDirectory(Path.Combine(profile.ClientFolder, "폴더 A")).FullName;
        var fixedProfile = Directory.CreateDirectory(Path.Combine(profile.ClientFolder, "Profile")).FullName;
        var importer = new NativeImport(profile.Root, client, fixedProfile);
        int callbacks = 0;
        Task<JsonElement> Copy(string[] paths, string[] kinds) =>
            importer.CopyAsync(profile.Project, "", version, paths, default,
                (_, _, _) => Interlocked.Increment(ref callbacks), kinds);
        await Assert.ThrowsAsync<IncompleteDropException>(() => Copy([source, folder], ["file", "file"]));
        await Assert.ThrowsAsync<IncompleteDropException>(() => Copy([source, Path.Combine(folder, "missing")], ["file", "folder"]));
        await Assert.ThrowsAsync<InvalidDataException>(() => Copy([fixedProfile], ["folder"]));
        await client.Request(HttpMethod.Post, $"projects/{profile.Project}/data/folders",
            new { parent = "", name = "변경" }, web: true);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => Copy([source, folder], ["file", "folder"]));
        Assert.Equal("VERSION_CONFLICT", error.Message);
        Assert.Equal(0, callbacks);
        Assert.Equal(0, (await client.Request(HttpMethod.Get, "storage")).GetProperty("reserved_bytes").GetInt64());
        Assert.DoesNotContain((await profile.List("")).GetProperty("items").EnumerateArray(), entry =>
            entry.GetProperty("name").GetString() is "sample.txt" or "폴더 A");
    }
}
