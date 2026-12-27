using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class BootstrapTests : IDisposable
{
    private readonly string _id = Guid.NewGuid().ToString("N");
    private readonly string _profile;
    private string Pointer => Path.Combine(_profile, "bootstrap.json");
    private string Data => Path.Combine(_profile, "별도 폴더");

    public BootstrapTests()
    {
        _profile = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "ArkFlow-M1C-" + _id)).FullName;
    }

    public void Dispose() => Directory.Delete(_profile, recursive: true);

    [Fact]
    public void DAT_01_CustomRootLongInputStillUsesPinnedHandles()
    {
        string parent = Path.Combine(Data, new string('a', 132), new string('b', 127));
        using var pins = new VerifiedPaths();
        pins.DirectoryAt(parent, true);
        VerifiedPaths.RequireWritable(parent);
        string sample = Path.Combine(parent, "자료.csv");
        File.WriteAllText(sample, "sample");
        var (file, info) = pins.Read(sample);
        Assert.Equal(6, file.Length);
        VerifiedPaths.Recheck(file, sample, info);
        Assert.Throws<IOException>(() => Directory.Move(parent, parent + "x"));
    }

    private Bootstrap Start(string? program = null) => new(_profile, sandbox: true, program);

    [Fact]
    public void PKG_01_FirstChoiceDefaultOrCustomPersistsOnceAndLocksCustomData()
    {
        using (var first = Start())
        {
            Assert.Null(first.Read());
            first.Backup();
            Assert.Empty(Directory.EnumerateFileSystemEntries(_profile));
            Assert.Equal(Data, first.Choose(Data));
            Assert.Throws<IOException>(() => File.OpenWrite(Pointer));
            Assert.Throws<InvalidDataException>(() => first.Choose(_profile));
            Assert.Throws<IOException>(() => File.OpenRead(Path.Combine(Data, ".instance")));
            Assert.False(File.Exists(Path.Combine(Data, "bootstrap.json")));
            Assert.False(Directory.Exists(Path.Combine(Data, "WebView2")));
            Assert.Empty(Directory.GetFiles(_profile, "*.partial"));
        }
        byte[] before = File.ReadAllBytes(Pointer);
        using (var next = Start())
        {
            Assert.Equal(Data, next.Read());
            Assert.Equal(Data, next.Read());
            Assert.Equal(_profile, next.Profile);
            Assert.Throws<IOException>(() => File.OpenWrite(Pointer));
        }
        Assert.Equal(before, File.ReadAllBytes(Pointer));
        using var doc = JsonDocument.Parse(before);
        Assert.Single(doc.RootElement.EnumerateObject());
        Assert.Equal(Data, doc.RootElement.GetProperty("data_root").GetString());
    }

    [Fact]
    public void PKG_01_DefaultAndPreBootstrapLegacyNeverMoveData()
    {
        using (var first = Start()) Assert.Equal(_profile, first.Choose(_profile));
        using (var next = Start()) Assert.Equal(_profile, next.Read());
        File.Delete(Pointer);
        string workspace = Directory.CreateDirectory(Path.Combine(_profile, "Workspace")).FullName;
        File.WriteAllText(Path.Combine(workspace, "arkflow.sqlite3"), "legacy");
        using var legacy = Start();
        Assert.Equal(_profile, legacy.Read());
        Assert.False(File.Exists(Pointer));
    }

    [Theory]
    [InlineData("")]
    [InlineData("{}")]
    [InlineData("null")]
    [InlineData("{\"data_root\":false}")]
    [InlineData("{\"data_root\":\"x\",\"data_root\":\"x\"}")]
    [InlineData("{\"data_root\":\"x\",\"extra\":1}")]
    [InlineData("{\"data_root\":\"relative\"}")]
    public void PKG_01_BadPointerNeverFallsBack(string data)
    {
        File.WriteAllText(Pointer, data);
        using var boot = Start();
        Assert.Throws<InvalidDataException>(() => boot.Read());
        Assert.Equal(data, File.ReadAllText(Pointer));
        Assert.False(Directory.Exists(Path.Combine(_profile, "Workspace")));
    }

    [Fact]
    public void PKG_01_MissingVolumeAndOrphanWorkspaceAreNotRecreated()
    {
        File.WriteAllBytes(Pointer, JsonSerializer.SerializeToUtf8Bytes(new { data_root = Data }));
        using (var boot = Start()) Assert.Throws<IOException>(() => boot.Read());
        Assert.False(Directory.Exists(Data));
        string workspace = Directory.CreateDirectory(Path.Combine(Data, "Workspace")).FullName;
        File.WriteAllText(Path.Combine(workspace, "arkflow.sqlite3-wal"), "orphan");
        using var retry = Start();
        Assert.Throws<InvalidDataException>(() => retry.Backup());
        Assert.False(File.Exists(Path.Combine(workspace, "arkflow.sqlite3")));
    }

    [Fact]
    public void PKG_01_InvalidPathsAndInstallParentAreRejectedBeforeCreation()
    {
        var app = Path.Combine(Data, "ArkFlowApp");
        string profile = Path.Combine(_profile, "fixed");
        using var boot = new Bootstrap(profile, program: Path.Combine(app, "current"));
        foreach (string path in new[] { "relative", @"\\host\share", @"\\?\X:\test", @"X:\",
            Data, app, Path.Combine(app, "packages"), Path.Combine(profile, "WebView2", "child"),
            Path.Combine(_profile, "sub", "..", "other"), Path.Combine(_profile, "test:stream") })
            Assert.Throws<InvalidDataException>(() => boot.Choose(path));
        Assert.Empty(Directory.GetFileSystemEntries(profile));
        Assert.False(Directory.Exists(Data));
        string sibling = app + "2";
        Assert.Equal(sibling, boot.Choose(sibling));
    }

    [Fact]
    public void PKG_01_VelopackTemporaryAreaIsNeverData()
    {
        using var boot = Start();
        var cleanup = Path.Combine(Path.GetTempPath(), "velopack_ArkFlow");
        foreach (var path in new[] { Path.GetTempPath(), cleanup, Path.Combine(cleanup, "sub") })
        {
            var failure = Assert.Throws<InvalidDataException>(() => boot.Choose(path));
            Assert.Contains("프로그램 설치 폴더", failure.Message);
        }
        Assert.False(File.Exists(Pointer));
    }

    [Theory]
    [InlineData(DriveType.Fixed, "ReFS")]
    [InlineData(DriveType.Fixed, "exFAT")]
    [InlineData(DriveType.Removable, "NTFS")]
    [InlineData(DriveType.Network, "NTFS")]
    [InlineData(DriveType.Unknown, "NTFS")]
    public void PKG_01_RejectUnsupportedDrives(DriveType type, string format) =>
        Assert.False(VerifiedPaths.FixedNtfs(type, format));

    [Fact]
    public void PKG_01_CloudFolderIsRejectedBeforeCreation()
    {
        using var boot = Start();
        var previous = Environment.GetEnvironmentVariable("OneDrive");
        try
        {
            Environment.SetEnvironmentVariable("OneDrive", Data);
            Assert.Throws<InvalidDataException>(() => boot.Choose(Path.Combine(Data, "child")));
            Assert.False(Directory.Exists(Data));
        }
        finally { Environment.SetEnvironmentVariable("OneDrive", previous); }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CreateHardLinkW(string link, string target, nint security);

    [Fact]
    public void PKG_01_LinkedPointerAndOwnershipFileAreRejected()
    {
        var original = Path.Combine(_profile, "original");
        File.WriteAllBytes(original, JsonSerializer.SerializeToUtf8Bytes(new { data_root = Data }));
        Assert.True(CreateHardLinkW(Pointer, original, 0));
        using (var boot = Start()) Assert.Throws<IOException>(() => boot.Read());
        File.Delete(Pointer);
        Directory.CreateDirectory(Data);
        Assert.True(CreateHardLinkW(Path.Combine(Data, ".instance"), original, 0));
        using var next = Start();
        Assert.Throws<IOException>(() => next.Choose(Data));
        Assert.False(File.Exists(Pointer));
    }

    [Theory]
    [InlineData("m1c", "Try-DropInstall.cmd")]
    [InlineData("v111", "Try-V111.cmd")]
    [InlineData("v112", "Try-V112.cmd")]
    [InlineData("v113", "Try-V113.cmd")]
    [InlineData("v114", "Try-V114.cmd")]
    [InlineData("v120", "Try-V120.cmd")]
    [InlineData("v121", "Try-V121.cmd")]
    [InlineData("v122", "Try-V122.cmd")]
    public void QA_01_PairedSandboxRequiresMatchingRunAndMarkers(string milestone, string marker)
    {
        var other = Directory.CreateTempSubdirectory("ArkFlow-Pair-");
        try
        {
            string stage = Path.Combine(other.FullName, "sandbox", milestone);
            string paired = Directory.CreateDirectory(Path.Combine(stage, "profiles", _id)).FullName;
            string outsider = Directory.CreateDirectory(Path.Combine(stage, "profiles", Guid.NewGuid().ToString("N"))).FullName;
            using var boot = Start();
            Assert.Throws<InvalidDataException>(() => boot.Choose(paired));
            File.WriteAllText(Path.Combine(other.FullName, "AGENTS.md"), "");
            File.WriteAllText(Path.Combine(stage, marker), "");
            Assert.Throws<InvalidDataException>(() => boot.Choose(outsider));
            Assert.Empty(Directory.GetFileSystemEntries(outsider));
            Assert.Equal(paired, boot.Choose(paired));
        }
        finally { other.Delete(recursive: true); }
    }

    private static string Bundle
    {
        get
        {
            var folder = new DirectoryInfo(AppContext.BaseDirectory);
            while (folder != null && !File.Exists(Path.Combine(folder.FullName, "AGENTS.md")))
                folder = folder.Parent;
            Assert.NotNull(folder);
            return Path.Combine(folder.FullName, "sandbox", "m1a");
        }
    }

    [Fact]
    public async Task PKG_02_JobBacksUpPointedDatabaseWithoutWebView()
    {
        using (var first = Start()) first.Choose(Data);
        await using (var server = new LocalEngine(Bundle, Data))
            await server.ReadyAsync(default);
        var workspace = Path.Combine(Data, "Workspace");
        var database = Path.Combine(workspace, "arkflow.sqlite3");
        byte[] original = File.ReadAllBytes(database);
        using var setup = Start();
        setup.Backup(Bundle);
        var copy = Assert.Single(Directory.GetFiles(Path.Combine(workspace, "backups"), "*.sqlite3"));
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(copy + ".json"));
        Assert.Equal(manifest.RootElement.GetProperty("sha256").GetString(),
                     Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(copy))));
        Assert.Equal(original, File.ReadAllBytes(database));
        Assert.False(Directory.Exists(Path.Combine(_profile, "WebView2")));
        File.WriteAllText(database, "damaged");
        Assert.Throws<IOException>(() => setup.Backup(Bundle));
        Assert.Equal("damaged", File.ReadAllText(database));
        Assert.Single(Directory.GetFiles(Path.Combine(workspace, "backups"), "*.sqlite3"));
    }
}
