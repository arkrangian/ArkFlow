using System.IO;
using System.Security.Cryptography;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class RepairIntegrationTests
{
    [Fact]
    public async Task ENV_01_RepairCorruptSdkAndReuseVerifiedInstallationPreservingUserFiles()
    {
        DirectoryInfo? repo = new(AppContext.BaseDirectory);
        while (repo != null && !File.Exists(Path.Combine(repo.FullName, "version.json")))
            repo = repo.Parent;
        var area = Path.Combine(repo!.FullName, "sandbox", "v122");
        var root = Path.Combine(area, "analysis-cache", Guid.NewGuid().ToString("N"));
        var fixture = new[] { "Workspace/Data_Folder/record.csv", "Workspace/data.db",
            "Skills/example.md", "Settings/default.json" };
        static string Hash(string file) => Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file)));
        try
        {
            var saved = new Dictionary<string,(string Hash, DateTime Time)>();
            foreach (var name in fixture)
            {
                var file = Path.Combine(root, name);
                Directory.CreateDirectory(Path.GetDirectoryName(file)!);
                File.WriteAllBytes(file, RandomNumberGenerator.GetBytes(100));
                saved.Add(file, (Hash(file), File.GetLastWriteTimeUtc(file)));
            }
            var env = new AnalysisEnvironment(root, Path.Combine(area, "analysis-pack"));
            var python = await env.EnsureAsync();
            var sdk = Path.Combine(Path.GetDirectoryName(python)!, "Lib", "site-packages", "arkflow.py");
            var original = Hash(sdk);
            var library = Path.Combine(Path.GetDirectoryName(sdk)!, "six.py");
            var originalLibrary = Hash(library);
            File.AppendAllText(library, "#");
            Assert.Equal(python, await env.VerifyAsync());
            await Assert.ThrowsAsync<InvalidDataException>(() => env.CleanupLegacyAsync());
            await env.RepairAsync();
            Assert.Equal(originalLibrary, Hash(library));
            File.AppendAllText(sdk, "#");
            var error = await Assert.ThrowsAsync<InvalidDataException>(() => env.VerifyAsync());
            var diagnostic = RunDiagnostic.Describe(error, RunPhase.Stage);
            Assert.Equal("ENV_CORRUPT", diagnostic.Code);
            Assert.DoesNotContain(root, diagnostic.Text);
            await env.RepairAsync();
            Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(root, "Analysis", "checks")));
            Assert.Equal(python, await env.VerifyAsync());
            Assert.Equal(original, Hash(sdk));
            var time = File.GetLastWriteTimeUtc(sdk);
            Assert.Equal(python, await env.EnsureAsync());
            Assert.Equal(time, File.GetLastWriteTimeUtc(sdk));
            foreach (var (file, proof) in saved)
                Assert.Equal(proof, (Hash(file), File.GetLastWriteTimeUtc(file)));
        }
        finally { Directory.Delete(root, true); }
    }
}
