using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class EnvironmentTests
{
    private static string Source
    {
        get
        {
            var directory = new DirectoryInfo(AppContext.BaseDirectory);
            while (directory is not null && !File.Exists(Path.Combine(directory.FullName, "AGENTS.md")))
                directory = directory.Parent;
            return Path.Combine(directory!.FullName, "sandbox", "v122", "analysis-pack");
        }
    }

    [Fact]
    public void ENV_01_ParentCannotBeSwappedDuringInspection()
    {
        using var profile = new Profile();
        var parent = Path.Combine(profile.Root, "parent");
        Directory.CreateDirectory(parent);
        using var pins = new PackFiles();
        pins.Pin(parent);
        Assert.ThrowsAny<IOException>(() => Directory.Move(parent, Path.Combine(profile.Root, "renamed")));
    }

    [Fact]
    public async Task ENV_01_RejectsChangedPackBeforeExtracting()
    {
        using var profile = new Profile();
        string pack = Path.Combine(profile.Root, "analysis-pack");
        Directory.CreateDirectory(pack);
        File.WriteAllText(Path.Combine(pack, "manifest.json"), "{}");
        var env = new AnalysisEnvironment(profile.Root, pack);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => env.EnsureAsync());
        var diagnostic = RunDiagnostic.Describe(error, RunPhase.Stage);
        Assert.Equal("InspectPack", diagnostic.Stage);
        Assert.Equal("PACK_MISMATCH", diagnostic.Code);
        Assert.False(Directory.Exists(profile.Home));
    }

    [Fact]
    public async Task ENV_01_WrongOwnerCannotRepairPendingWork()
    {
        using var profile = new Profile();
        Directory.CreateDirectory(profile.Home);
        var marker = Path.Combine(profile.Home, ".installing");
        File.WriteAllText(marker, "other");
        var env = new AnalysisEnvironment(profile.Root, Source);
        await Assert.ThrowsAsync<InvalidDataException>(() => env.EnsureAsync());
        Assert.Equal("other", File.ReadAllText(marker));
        Assert.Single(Directory.GetFiles(profile.Home));
    }

    [Fact]
    public async Task ENV_01_And_INP_03_InterruptedInstallThenRealIsolatedReadAndTampering()
    {
        using var profile = new Profile();
        var env = new AnalysisEnvironment(profile.Root, Source);
        Assert.False(Directory.Exists(profile.Home));
        var complete = Path.Combine(profile.Home, ".complete");
        using var stop = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        Task<string> start = env.EnsureAsync(stop.Token);
        while (!start.IsCompleted && !File.Exists(Path.Combine(profile.Home, ".installing")))
            await Task.Delay(10);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => start);
        Assert.False(File.Exists(complete));
        await Assert.ThrowsAsync<InvalidDataException>(() => env.VerifyAsync());

        string python = await env.EnsureAsync();
        Assert.Equal(Path.Combine(profile.Home, "python.exe"), python);
        Assert.True(File.Exists(complete));
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(profile.Root, "Analysis", "checks")));
        Assert.Equal(python, await env.VerifyAsync());
        var unexpected = Path.Combine(profile.Home, "unknown.txt");
        File.WriteAllText(unexpected, "unexpected");
        Assert.Equal(python, await env.VerifyAsync());
        var extra = await Assert.ThrowsAsync<InvalidDataException>(() => env.RepairAsync());
        var issue = RunDiagnostic.Describe(extra, RunPhase.Run);
        Assert.Equal("InspectTree", issue.Stage);
        Assert.Equal("ENV_CORRUPT", issue.Code);
        Assert.EndsWith("detail=unexpected_entry", issue.Text);
        Assert.DoesNotContain(unexpected, issue.Text);
        File.Delete(unexpected);
        string sdk = Path.Combine(profile.Home, "Lib", "site-packages", "arkflow.py");
        File.AppendAllText(sdk, "#", Encoding.UTF8);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => env.EnsureAsync());
        Assert.Equal("ENV_CORRUPT", RunDiagnostic.Describe(error, RunPhase.Stage).Code);
    }

    [Fact]
    public async Task ENV_01_CancelPrewarmCleansOnlyOwnedPendingInstallation()
    {
        using var profile = new Profile();
        var env = new AnalysisEnvironment(profile.Root, Source);
        using var stop = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        var installing = env.PrewarmAsync(stop.Token);
        while (!installing.IsCompleted && !File.Exists(Path.Combine(profile.Home, ".installing")))
            await Task.Delay(10);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => installing);
        Assert.False(Directory.Exists(profile.Home));
        Assert.True(env.NeedsInstallation());
    }

    [Fact]
    public async Task ENV_01_PrewarmsThenChecksOnlyManifestOwnerAndFourEntryPoints()
    {
        using var profile = new Profile();
        var env = new AnalysisEnvironment(profile.Root, Source);
        Assert.True(env.NeedsInstallation());
        var python = await env.PrewarmAsync();
        Assert.False(env.NeedsInstallation());

        var tiny = Directory.CreateDirectory(Path.Combine(profile.Root, "manifest-only")).FullName;
        var manifest = Path.Combine(tiny, "manifest.json");
        File.Copy(Path.Combine(Source, "manifest.json"), manifest);
        var fast = new AnalysisEnvironment(profile.Root, tiny);
        var extra = Path.Combine(profile.Home, "Lib", "site-packages", "six.py");
        // 일반 실행은 아카이브와 진입점 이외의 내용에 접근하지 않는다.
        using (File.Open(extra, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            Assert.Equal(python, await fast.EnsureAsync());
            Assert.Equal(python, await fast.VerifyAsync());
        }
        await Assert.ThrowsAsync<InvalidDataException>(() => fast.PrewarmAsync());
        await Assert.ThrowsAsync<InvalidDataException>(() => fast.RepairAsync());
        await Assert.ThrowsAsync<InvalidDataException>(() => fast.CleanupLegacyAsync());
        File.AppendAllText(manifest, " ");
        var packError = await Assert.ThrowsAsync<InvalidDataException>(() => fast.VerifyAsync());
        Assert.Equal("PACK_MISMATCH", RunDiagnostic.Describe(packError, RunPhase.Run).Code);

        foreach (var name in new[] { ".complete", "python.exe", "python314.dll", "python3.dll", "Lib/site-packages/arkflow.py" })
        {
            var file = Path.Combine(profile.Home, name);
            var size = new FileInfo(file).Length;
            File.AppendAllText(file, "#");
            await Assert.ThrowsAsync<InvalidDataException>(() => env.VerifyAsync());
            await Assert.ThrowsAsync<InvalidDataException>(() => env.EnsureAsync());
            using var restore = File.OpenWrite(file);
            restore.SetLength(size);
        }
        Assert.Equal(python, await env.VerifyAsync());
    }

    [Fact]
    public void ENV_01_ProbeWritesOnceUsingTheSdkAndLeavesOutputToHost()
    {
        string outputScript = AnalysisEnvironment.Diagnostic.Split("assert item.read_bytes() == b\"verified\"")[^1];
        Assert.Contains("""arkflow.save_output("probe.csv", "a,b\n1,2\n")""", outputScript);
        Assert.Contains("74 if error.errno == 28 else 73", outputScript);
        Assert.DoesNotContain(".tmp", AnalysisEnvironment.Diagnostic);
        Assert.DoesNotContain("unlink", AnalysisEnvironment.Diagnostic);
        Assert.DoesNotContain("read_bytes", outputScript);
        Assert.DoesNotContain("output_dir", outputScript);
    }

    private static RunOutcome Exit(int code = 0) => new(code == 0 ? "success" : "failed",
        code, code == 0 ? null : "PROCESS_ERROR", new(0,0,0), new { }, new { }, 0);

    private static AnalysisEnvironment.ProbeReceipt Receipt(string name = "probe.csv", string stage = "probe_ok")
    {
        var receipt = new AnalysisEnvironment.ProbeReceipt();
        receipt.Observe($$"""{"type":"register_output","path":"{{name}}"}""");
        receipt.Observe($$"""{"type":"stage","text":"{{stage}}"}""");
        return receipt;
    }

    [Theory]
    [InlineData(73, "PATH_BLOCKED", "output_probe_write_failed")]
    [InlineData(74, "DISK_LOW", "space_low")]
    public void ENV_01_ProbeWriteFailureBeforeHostRead(int exit, string code, string detail)
    {
        using var profile = new Profile();
        var failure = Assert.Throws<IOException>(() => Receipt().Verify(Exit(exit), profile.Root));
        var issue = RunDiagnostic.Describe(failure, RunPhase.Install);
        Assert.Equal(code, issue.Code);
        Assert.EndsWith("detail=" + detail, issue.Text);
    }

    [Fact]
    public void ENV_01_ProbeRequiresExactEventsAndReleasesVerifiedHandle()
    {
        using var profile = new Profile();
        var output = Directory.CreateDirectory(Path.Combine(profile.Root, "output"));
        var file = Path.Combine(output.FullName, "probe.csv");
        File.WriteAllBytes(file, "a,b\n1,2\n"u8);
        Assert.Throws<InvalidDataException>(() => Receipt("other/probe.csv").Verify(Exit(), profile.Root));
        Assert.Throws<InvalidDataException>(() => Receipt(stage: "not_probe_ok").Verify(Exit(), profile.Root));
        Receipt().Verify(Exit(), profile.Root);
        File.Delete(file);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool CreateHardLinkW(string link, string target, nint security);

    [Theory]
    [InlineData("missing")]
    [InlineData("changed")]
    [InlineData("crlf")]
    [InlineData("hardlink")]
    public void ENV_01_ProbeRejectsUnverifiedHostOutput(string fault)
    {
        using var profile = new Profile();
        var output = Directory.CreateDirectory(Path.Combine(profile.Root, "output"));
        var file = Path.Combine(output.FullName, "probe.csv");
        if (fault == "changed") File.WriteAllBytes(file, "a,b\n1,3\n"u8);
        if (fault == "crlf") File.WriteAllBytes(file, "a,b\r\n1,2\r\n"u8);
        if (fault == "hardlink")
        {
            var target = Path.Combine(profile.Root, "original.csv");
            File.WriteAllBytes(target, "a,b\n1,2\n"u8);
            Assert.True(CreateHardLinkW(file, target, 0));
        }
        var error = Record.Exception(() => Receipt().Verify(Exit(), profile.Root));
        Assert.NotNull(error);
        var issue = RunDiagnostic.Describe(error, RunPhase.Install);
        Assert.EndsWith("detail=output_probe_read_failed", issue.Text);
        Assert.DoesNotContain(profile.Root, issue.Text);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ENV_01_ProbeCleanupHandlesTransientAndPersistentLocks(bool transient)
    {
        using var profile = new Profile();
        var folder = Directory.CreateDirectory(Path.Combine(profile.Root, "check")).FullName;
        using var held = File.Create(Path.Combine(folder, "probe.csv"));
        var cleanup = AnalysisEnvironment.CleanupProbeAsync(folder);
        Assert.False(cleanup.IsCompleted);
        if (transient)
        {
            held.Dispose();
            await cleanup;
            Assert.False(Directory.Exists(folder));
        }
        else
        {
            var error = await Assert.ThrowsAsync<IOException>(() => cleanup);
            var issue = RunDiagnostic.Describe(error, RunPhase.Install);
            Assert.EndsWith("detail=output_probe_cleanup_failed", issue.Text);
            Assert.DoesNotContain(profile.Root, issue.Text);
        }
    }

    private sealed class Profile : IDisposable
    {
        public readonly string Root = Path.Combine(Path.GetDirectoryName(Source)!, "analysis-cache",
            Guid.NewGuid().ToString("N"));
        public string Home => Path.Combine(Root, "Analysis", "environments", AnalysisEnvironment.ExpectedHash);

        public Profile() => Directory.CreateDirectory(Root);
        public void Dispose() => Directory.Delete(Root, true);
    }
}
