using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class NativeImportTests
{
    [Fact]
    public async Task DAT_02_RealServerPreservesFolderEmptyChildAndOriginalNoOverwriteExport()
    {
        using var profile = new Profile();
        var (_, version) = await profile.Begin();
        var parent = Directory.CreateDirectory(Path.Combine(profile.ClientFolder, "Sample")).FullName;
        Directory.CreateDirectory(Path.Combine(parent, "Empty"));
        string file = Path.Combine(parent, "값.txt");
        File.WriteAllText(file, "example");
        var report = await profile.Import.CopyAsync(profile.Project, "", version, [parent], default);
        Assert.Equal("completed", report.GetProperty("state").GetString());
        Assert.Equal(3, report.GetProperty("items").GetArrayLength());
        var listing = await profile.List("Sample");
        Assert.Equal(2, listing.GetProperty("items").GetArrayLength());
        var entry = listing.GetProperty("items").EnumerateArray()
            .Single(x => x.GetProperty("kind").GetString() == "file");
        var entryVersion = entry.GetProperty("entry_version").GetString()!;
        var path = entry.GetProperty("path").GetString()!;
        Assert.Equal("Sample/값.txt", path);
        string copy = Path.Combine(profile.ClientFolder, "copy.txt");
        await profile.Import.ExportAsync(profile.Project, path, entryVersion, copy, default);
        Assert.Equal("example", File.ReadAllText(copy));
        File.WriteAllText(copy, "preserve");
        await Assert.ThrowsAsync<IOException>(() =>
            profile.Import.ExportAsync(profile.Project, path, entryVersion, copy, default));
        Assert.Equal("preserve", File.ReadAllText(copy));
        Assert.Empty(Directory.GetFiles(profile.ClientFolder, "*.partial"));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            profile.Import.ExportAsync(profile.Project, path, entryVersion, Path.Combine(profile.Root, "bad.txt"), default));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            profile.Import.ExportAsync(profile.Project, path, new string('a', 64), copy, default));
        Assert.Equal("example", File.ReadAllText(file));
        var updatedVersion = (await profile.List("")).GetProperty("entry_version").GetString()!;
        var again = await profile.Import.CopyAsync(profile.Project, "", updatedVersion, [parent], default);
        Assert.Equal("partial", again.GetProperty("state").GetString());
        Assert.All(again.GetProperty("items").EnumerateArray(),
            x => Assert.Equal("skipped", x.GetProperty("status").GetString()));
    }

    [Fact]
    public async Task DAT_02_ChunkCancelKeepsPriorSuccessAndReleasesReservation()
    {
        using var profile = new Profile();
        var (client, version) = await profile.Begin();
        string a = Path.Combine(profile.ClientFolder, "a.txt");
        string b = Path.Combine(profile.ClientFolder, "b.txt");
        string c = Path.Combine(profile.ClientFolder, "c.txt");
        File.WriteAllText(a, "a");
        using (var big = File.Create(b)) big.SetLength(12 << 20);
        File.WriteAllText(c, "c");
        using var cancel = new CancellationTokenSource();
        var report = await profile.Import.CopyAsync(profile.Project, "", version, [a, b, c], cancel.Token,
            (_, written, _) => { if (written >= 8 << 20) cancel.Cancel(); });
        Assert.Equal("cancelled", report.GetProperty("state").GetString());
        var statuses = report.GetProperty("items").EnumerateArray().Select(x => x.GetProperty("status").GetString());
        Assert.Equal(["imported", "cancelled", "cancelled"], statuses);
        var listed = (await profile.List("")).GetProperty("items").EnumerateArray();
        Assert.Single(listed, x => x.GetProperty("name").GetString() == "a.txt");
        Assert.DoesNotContain(listed, x => x.GetProperty("name").GetString() == "b.txt");
        Assert.Equal(12 << 20, new FileInfo(b).Length);
        Assert.Equal(0, (await client.Request(HttpMethod.Get, "storage")).GetProperty("reserved_bytes").GetInt64());
    }

    [Fact]
    public async Task DAT_02_ChangedSourceIsFailedAndSiblingIsImported()
    {
        using var profile = new Profile();
        var (_, version) = await profile.Begin();
        string a = Path.Combine(profile.ClientFolder, "a.txt");
        string b = Path.Combine(profile.ClientFolder, "b.txt");
        File.WriteAllText(a, "a");
        File.WriteAllText(b, "b");
        var report = await profile.Import.CopyAsync(profile.Project, "", version, [a, b], default,
            (_, written, _) => { if (written == 0) File.WriteAllText(a, "changed"); });
        Assert.Equal("partial", report.GetProperty("state").GetString());
        var statuses = report.GetProperty("items").EnumerateArray().Select(x => x.GetProperty("status").GetString());
        Assert.Equal(["failed", "imported"], statuses);
        Assert.Equal("changed", File.ReadAllText(a));
    }

    internal sealed class Profile : IDisposable
    {
        private readonly string _home = Directory.CreateTempSubdirectory("ArkFlow-Copy-").FullName;
        private readonly BootSession _session = new();
        private readonly WindowsJob _server;
        private EngineClient? _client;
        public string Root => Path.Combine(_home, "Test");
        public string ClientFolder => Path.Combine(_home, "Source");
        public string Project { get; private set; } = "";
        public NativeImport Import => new(Root, _client!);

        public Profile()
        {
            var directory = new DirectoryInfo(AppContext.BaseDirectory);
            while (directory != null && !File.Exists(Path.Combine(directory.FullName, "AGENTS.md")))
                directory = directory.Parent;
            string bundle = Path.Combine(directory!.FullName, "sandbox", "m1b", "publish");
            Directory.CreateDirectory(Root);
            Directory.CreateDirectory(ClientFolder);
            _server = WindowsJob.Start(bundle, Root);
        }

        public async Task<(EngineClient, string)> Begin()
        {
            _session.SendOnce(_server.Input);
            using var stream = new StreamReader(_server.Output, Encoding.UTF8, leaveOpen: true);
            var line = await stream.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15));
            var access = _session.Verify(Encoding.UTF8.GetBytes(line!));
            _client = new EngineClient(access, _session);
            var project = await _client.Request(HttpMethod.Post, "projects", new { name = "Sample" }, web: true);
            Project = project.GetProperty("id").GetString()!;
            return (_client, (await List("")).GetProperty("entry_version").GetString()!);
        }

        public Task<JsonElement> List(string folder) =>
            _client!.Request(HttpMethod.Get, $"projects/{Project}/data?path={folder}", web: true);

        public void Dispose()
        {
            _client?.Dispose();
            _session.Dispose();
            _server.Input.Dispose();
            if (!_server.Child.WaitForExit(2000)) _server.Stop();
            _server.Dispose();
            Directory.Delete(_home, true);
        }
    }
}
