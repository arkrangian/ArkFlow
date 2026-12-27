using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class HostTests
{
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] out string id);

    [DllImport("kernel32.dll")]
    private static extern bool IsProcessInJob(nint process, nint job, out bool inJob);

    [Fact]
    public void HST_01_ExplicitIdentity()
    {
        Program.SetIdentity();
        Marshal.ThrowExceptionForHR(GetCurrentProcessExplicitAppUserModelID(out var appId));
        Assert.Equal("ArkFlow.Desktop", appId);
    }

    [Fact]
    public void HST_01_ExclusiveRootAndActivation()
    {
        using var test = new SyntheticProfile();
        using var gate = SingleInstance.Open(test.Root);
        Assert.NotNull(gate);
        Assert.Throws<IOException>(() => File.OpenRead(Path.Combine(test.Root, ".instance")));
        using var activated = new ManualResetEventSlim();
        gate.Listen(activated.Set);
        using var second = SingleInstance.Open(test.Root);
        Assert.Null(second);
        Assert.True(activated.Wait(2000));
    }

    [Fact]
    public void QA_01_SandboxNeverFallsBack()
    {
        using var test = new SyntheticProfile();
        Assert.Equal(test.Root, WorkspaceLocation.Resolve(["--sandbox", test.Root]));
        Assert.Throws<ArgumentException>(() => WorkspaceLocation.Resolve(["--sandbox"]));
        Assert.Throws<ArgumentException>(() => WorkspaceLocation.Resolve(["--sandbox", "."]));
        Assert.Throws<ArgumentException>(() => WorkspaceLocation.Resolve(["--sandbox", Path.GetTempPath()]));
        Assert.Throws<ArgumentException>(() => WorkspaceLocation.Resolve(["--other", test.Root]));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void HST_01_JobLifetimeWithRealPython(bool force)
    {
        using var test = new SyntheticProfile();
        using var job = WindowsJob.Start(test.Bundle, test.Root);
        Assert.True(IsProcessInJob(job.Child.Handle, 0, out var inJob) && inJob);
        using var handshake = new BootSession();
        handshake.SendOnce(job.Input);
        using var output = new StreamReader(job.Output, Encoding.UTF8, leaveOpen: true);
        string? line = output.ReadLine();
        Assert.NotNull(line);
        Assert.True(handshake.Verify(Encoding.UTF8.GetBytes(line)).Port > 0);
        if (force)
            job.Stop();
        else
            job.Input.Dispose();
        Assert.True(job.Child.WaitForExit(2000));
        if (!force)
            Assert.Equal(0, job.Child.ExitCode);
        Assert.True(File.Exists(Path.Combine(test.Root, "Workspace", "arkflow.sqlite3")));
    }

    private sealed class SyntheticProfile : IDisposable
    {
        public string Root { get; }
        public string Bundle { get; }

        public SyntheticProfile()
        {
            var directory = new DirectoryInfo(AppContext.BaseDirectory);
            while (directory is not null && !File.Exists(Path.Combine(directory.FullName, "AGENTS.md")))
                directory = directory.Parent;
            Assert.NotNull(directory);
            Bundle = Path.Combine(directory.FullName, "sandbox", "m1a");
            Root = Path.Combine(directory.FullName, "sandbox", "v122", "profiles", Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Root);
        }

        public void Dispose()
        {
            Directory.Delete(Root, true);
        }
    }
}
