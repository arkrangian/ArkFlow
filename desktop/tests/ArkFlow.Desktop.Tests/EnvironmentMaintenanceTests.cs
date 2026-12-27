using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class EnvironmentMaintenanceTests : IDisposable
{
    private readonly string _root;
    private readonly string _current;
    private readonly string _legacy;
    private readonly string _backup;
    private readonly AnalysisEnvironment _environment;

    public EnvironmentMaintenanceTests()
    {
        var where = new DirectoryInfo(AppContext.BaseDirectory);
        while (where != null && !File.Exists(Path.Combine(where.FullName, "AGENTS.md")))
            where = where.Parent;
        string sandbox = Path.Combine(where!.FullName, "sandbox", "v122");
        _root = Path.Combine(sandbox, "analysis-cache", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _environment = new AnalysisEnvironment(_root, Path.Combine(sandbox, "analysis-pack"));
        _current = Path.Combine(_root, "Analysis", "environments", AnalysisEnvironment.ExpectedHash);
        _legacy = Path.Combine(Path.GetDirectoryName(_current)!, AnalysisEnvironment.LegacyHash);
        _backup = _current + ".rollback";
    }

    private void Stamp(string path, string name = ".complete")
    {
        using var user = WindowsIdentity.GetCurrent();
        Directory.CreateDirectory(path);
        var hash = path == _backup ? AnalysisEnvironment.ExpectedHash : Path.GetFileName(path);
        File.WriteAllText(Path.Combine(path, name), $"{user.User!.Value}:{hash}", Encoding.ASCII);
    }

    [Fact]
    public async Task ENV_01_CancelAfterRotationRestoresPreviousAndKeepsLegacy()
    {
        Assert.False(_environment.HasLegacy());
        Stamp(_current);
        Stamp(_legacy);
        string damaged = Path.Combine(_current, "python.exe");
        File.WriteAllText(damaged, "original");
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(90));
        var repair = _environment.RepairAsync(stop.Token);
        while (!repair.IsCompleted && !File.Exists(Path.Combine(_current, ".installing")))
            await Task.Delay(10);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => repair);
        Assert.True(_environment.HasLegacy());
        Assert.Equal("original", File.ReadAllText(damaged));
        Assert.False(Directory.Exists(_backup));
        Assert.False(File.Exists(Path.Combine(_current, ".installing")));
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.CleanupLegacyAsync());
        Assert.True(_environment.HasLegacy());
    }

    [Fact]
    public async Task ENV_01_RestartRestoresOnlyOwnedInterruptedCandidate()
    {
        Stamp(_backup);
        Assert.False(_environment.NeedsInstallation());
        File.WriteAllText(Path.Combine(_backup, "python.exe"), "original");
        Stamp(_current, ".installing");
        File.WriteAllText(Path.Combine(_current, "python.exe"), "incomplete");
        var unknown = Path.Combine(_current, "unrecognized.txt");
        File.WriteAllText(unknown, "preserve");
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.VerifyAsync());
        Assert.Equal("preserve", File.ReadAllText(unknown));
        Assert.True(Directory.Exists(_backup));
        File.Delete(unknown);
        // 이전 상태는 복원되지만 해시가 손상된 환경은 여전히 실행 불가다.
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.VerifyAsync());
        Assert.False(Directory.Exists(_backup));
        Assert.Equal("original", File.ReadAllText(Path.Combine(_current, "python.exe")));
    }

    [Fact]
    public async Task ENV_01_RollbackForcesFullVerificationOfInstalledFiles()
    {
        var python = await _environment.EnsureAsync();
        var other = Path.Combine(_current, "Lib", "site-packages", "six.py");
        long size = new FileInfo(other).Length;
        File.AppendAllText(other, "#");
        Assert.Equal(python, await _environment.EnsureAsync());
        Stamp(_backup);
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.VerifyAsync());
        Assert.True(Directory.Exists(_backup));
        using (var restore = File.OpenWrite(other)) restore.SetLength(size);
        Assert.Equal(python, await _environment.VerifyAsync());
        Assert.False(Directory.Exists(_backup));
    }

    [Fact]
    public async Task ENV_01_RepairRejectsUnknownOwnersAndHardLinks()
    {
        Stamp(_current);
        string stamp = Path.Combine(_current, ".complete");
        File.WriteAllText(stamp, "other");
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.RepairAsync());
        Assert.Equal("other", File.ReadAllText(stamp));
        Assert.False(Directory.Exists(_backup));
        Stamp(_current);
        var target = Path.Combine(_root, "outside.txt");
        File.WriteAllText(target, "outside");
        Assert.True(CreateHardLinkW(Path.Combine(_current, "python.exe"), target, 0));
        await Assert.ThrowsAsync<IOException>(() => _environment.RepairAsync());
        Assert.Equal("outside", File.ReadAllText(target));
        Assert.False(Directory.Exists(_backup));
    }

    [Theory]
    [InlineData(AnalysisEnvironment.LegacyHash)]
    [InlineData(AnalysisEnvironment.PreviousHash)]
    public async Task ENV_01_LegacyRequiresMatchingOwnerAndFullManifest(string hash)
    {
        var parent = Path.GetDirectoryName(_current)!;
        var legacy = Path.Combine(parent, hash);
        var unknown = Path.Combine(parent, new string('0', 64));
        Stamp(unknown);
        await _environment.EnsureAsync();
        Assert.False(_environment.HasLegacy());
        await _environment.CleanupLegacyAsync();
        Assert.True(File.Exists(Path.Combine(unknown, ".complete")));
        Assert.NotEqual(AnalysisEnvironment.ExpectedHash, hash);
        Stamp(legacy);
        string oldMarker = Path.Combine(legacy, ".complete");
        File.WriteAllText(oldMarker, "other");
        Assert.False(_environment.HasLegacy());
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.CleanupLegacyAsync());
        Assert.Equal("other", File.ReadAllText(oldMarker));
        Stamp(legacy);
        string damaged = Path.Combine(legacy, "python.exe");
        File.WriteAllText(damaged, "changed");
        await Assert.ThrowsAsync<InvalidDataException>(() => _environment.CleanupLegacyAsync());
        Assert.Equal("changed", File.ReadAllText(damaged));
        Assert.True(_environment.HasLegacy());
        Assert.True(File.Exists(Path.Combine(_current, ".complete")));
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern bool CreateHardLinkW(string link, string target, nint security);

    public void Dispose() => Directory.Delete(_root, true);
}
