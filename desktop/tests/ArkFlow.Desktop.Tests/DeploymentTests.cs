using System.IO;
using System.Security.Cryptography;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class DeploymentTests
{
    [Fact]
    public void PKG_01_IsolateLocationAndInstallationGate()
    {
        var home = Path.Combine(Path.GetTempPath(), "ArkFlow-M1C-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(home);
        try
        {
            Assert.True(Deployment.IsTrial(home));
            Assert.False(Deployment.IsTrial(home + "x"));
            Assert.Equal(home, WorkspaceLocation.Resolve(["--sandbox", home]));
            var app = Deployment.ProgramFolder(home, true);
            Assert.False(app.StartsWith(home, StringComparison.OrdinalIgnoreCase));
            Assert.Equal("ArkFlowApp", Path.GetFileName(app));
            using (Deployment.Enter(home))
                Assert.Throws<IOException>(() => Deployment.Enter(home));
            using var again = Deployment.Enter(home);
        }
        finally { Directory.Delete(home); }
    }

    [Fact]
    public void PKG_02_InvalidBootstrapBlocksBackupAndLeavesBytesUntouched()
    {
        var home = Path.Combine(Path.GetTempPath(), "ArkFlow-M1C-" + Guid.NewGuid().ToString("N"));
        var target = Path.Combine(home, "bootstrap.json");
        Directory.CreateDirectory(home);
        try
        {
            var original = RandomNumberGenerator.GetBytes(7);
            File.WriteAllBytes(target, original);
            Assert.NotEqual(0, Program.Main(["--backup-only", "--sandbox", home]));
            Assert.Equal(original, File.ReadAllBytes(target));
            Assert.False(Directory.Exists(Path.Combine(home, "WebView2")));
        }
        finally { Directory.Delete(home, true); }
    }
}
