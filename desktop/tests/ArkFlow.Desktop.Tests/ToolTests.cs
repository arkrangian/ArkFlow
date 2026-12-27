using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class ToolTests
{
    [Fact]
    public void TOOL_01_ArgvRoundtripAndRejectAmbiguousSyntax()
    {
        string[] args = [@"폴더 이름\실행 파일.exe", "", @"a\", "two words", "q\"uote", "b\\\\\"q", "{input}"];
        Assert.Equal(args, ToolCommand.Parse(string.Join(" \t", args.Select(ToolCommand.Quote))));
        foreach (var command in new[]{ "a \"", "a\0b", "a\nb", "a \"a\"\"b\"" })
            Assert.Throws<InvalidDataException>(() => ToolCommand.Parse(command));
        foreach (var bad in new[] { "{input}", "{other}", "{input}.txt", "x.exe", "a.cmd", "b.ps1", "%TEMP%",
            "a|b", ">", "@a", @"..\foo", "a/b", "foo&bar", "/c", "--arg={input}", "--x=foo;bar", "<in" })
            Assert.Throws<InvalidDataException>(() => ToolCommand.CheckArguments(["{input}", bad]));
        Assert.Throws<InvalidDataException>(() => ToolCommand.CheckArguments(["{input}", "{output}", "{output_dir}"]));
    }

    [Theory]
    [InlineData("")]
    [InlineData("x\n")]
    [InlineData("x,y\n1")]
    [InlineData("x\n\"oops")]
    [InlineData("\n1\n")]
    [InlineData("x\n  \r\n")]
    [InlineData("sample\n1\n\n")]
    [InlineData("a,b\r\n1,2\r\n\r\n3,4")]
    [InlineData("a,b\r\n1,2\r\n3,4\r\n\r\n")]
    public void TOOL_02_RejectInvalidCsv(string text)
    {
        using var data = new MemoryStream(Encoding.UTF8.GetBytes(text));
        Assert.Throws<InvalidDataException>(() => ToolRunner.ValidateCsv(data));
    }

    [Fact]
    public void TOOL_02_CsvLimitsApplyToEveryRecord()
    {
        static void Check(string csv)
        {
            using var stream = new MemoryStream(Encoding.UTF8.GetBytes(csv));
            ToolRunner.ValidateCsv(stream);
        }

        const int limit = 1 << 17;
        string maximum = new string('x', limit);
        Check("sample\n1\n" + maximum);
        Check("sample\n1\n" + maximum[..^1] + "📐");
        Check("sample\n1\n\"" + maximum[..^1] + "\"\"\"");
        Check("\uFEFFa,b\r\n\"one\r\ntwo\",3\r\n\"\",4\r\n");
        Assert.Throws<InvalidDataException>(() => Check("sample\n1\n" + maximum + "x"));
        Assert.Throws<InvalidDataException>(() => Check("sample\n1\n\"" + maximum + "\"\"\""));
        var header = string.Join(',', Enumerable.Repeat("a", 8)) + "\r\n";
        var row = string.Join(',', Enumerable.Repeat(maximum, 8));
        Check(header + row[..^9] + "\r\n");
        Assert.Throws<InvalidDataException>(() => Check(header + row[..^8] + "\r\n"));
    }

    [Fact]
    public void TOOL_01_CatalogIdsAreUniqueIgnoringCase()
    {
        using var area = new Area();
        var catalog = new ToolRegistry(area.PathRoot);
        var original = area.Make("ConvertSample");
        var collision = original with { ToolId = original.ToolId.ToUpperInvariant() };
        var other = original with { ToolId = "other" };
        catalog.SaveVerified(original, original.ConfigSha256);
        Assert.Throws<InvalidDataException>(() => catalog.SaveVerified(collision, collision.ConfigSha256));
        Assert.Equal(original.ConfigSha256, Assert.Single(new ToolRegistry(area.PathRoot).Heads()).ConfigSha256);
        Assert.Equal(other, Assert.Single(ToolRegistry.Unambiguous([original, collision, other])));
    }

    [Fact]
    public void TOOL_01_RenamedShellAndMissingDllBlocked()
    {
        using var area = new Area();
        File.Copy(Path.Combine(Environment.SystemDirectory, "cmd.exe"), Path.Combine(area.PathRoot, "calc.exe"));
        Assert.Throws<InvalidDataException>(() => area.Make("calc"));
        Assert.Throws<InvalidDataException>(() => area.Make("ConvertSample", libraries: []));
        Assert.Throws<InvalidDataException>(() => area.Make("ConvertSample", libraries: [area.Dll, area.Dll]));
    }

    [Fact]
    public void TOOL_01_SealedCatalogAndPins()
    {
        using var area = new Area();
        var catalog = new ToolRegistry(area.PathRoot);
        var c = area.Make("ConvertSample");
        Assert.Empty(catalog.Heads());
        Assert.Throws<InvalidDataException>(() => catalog.SaveVerified(c with { BatchWallMs = 5000 }, c.ConfigSha256));
        catalog.SaveVerified(c, c.ConfigSha256);
        Assert.Equal(c.ConfigSha256, catalog.Require(c.ToolId, c.ConfigSha256).ConfigSha256);
        Assert.Single(catalog.Heads());
        var raw = File.ReadAllBytes(Path.Combine(area.PathRoot, "Settings", "tools.dat"));
        Assert.DoesNotContain("ConvertSample", Encoding.UTF8.GetString(raw));
        foreach (var path in new[] { c.ExePath, c.Dlls[0].Path })
        {
            var original = File.ReadAllBytes(path);
            File.AppendAllText(path, "different");
            Assert.Empty(catalog.Heads());
            Assert.Throws<InvalidDataException>(() => catalog.Require(c.ToolId, c.ConfigSha256));
            File.WriteAllBytes(path, original);
        }
        catalog.Remove(c.ToolId);
        Assert.Empty(catalog.Heads());
    }

    [Theory]
    [InlineData("ConvertSample", "--edit", "beside_input", "success")]
    [InlineData("ConvertWindow", "--input", "beside_input", "success")]
    [InlineData("ConvertSample", "--work", "working_directory", "success")]
    [InlineData("ConvertSample", "--output {output}", "explicit", "success")]
    [InlineData("ConvertSample", "--out-dir {output_dir}", "explicit", "success")]
    [InlineData("ConvertSample", "--fail", "beside_input", "PROCESS_ERROR")]
    [InlineData("ConvertSample", "--wait", "beside_input", "LIMIT")]
    [InlineData("ConvertSample", "--zero", "beside_input", "INVALID_OUTPUT")]
    [InlineData("ConvertSample", "--two", "beside_input", "LIMIT")]
    [InlineData("ConvertSample", "--invalid", "beside_input", "INVALID_OUTPUT")]
    [InlineData("ConvertSample", "--large", "beside_input", "LIMIT")]
    public async Task TOOL_02_ISO_04_RunWithoutAnalysisPack(string executable, string options, string mode, string expected)
    {
        using var area = new Area();
        var cfg = area.Make(executable, options, mode);
        bool reached = false;
        var result = await area.Run(cfg, _ => { reached = true; return Task.FromResult(true); });
        Assert.True(reached, result.Run.ToString());
        Assert.Equal(0, result.Run.RemainingProcesses);
        Assert.True(expected == (result.Run.ErrorCode ?? result.Run.State), result.Run.ToString());
        if (expected == "success") Assert.Equal("sample\n2\n", File.ReadAllText(result.ResultPath!));
        else Assert.Null(result.ResultPath);
        Assert.Empty(Directory.GetFiles(area.PathRoot, "isolation.json", SearchOption.AllDirectories));
        ToolRunner.CleanupChild(area.Stage, area.Child);
        Assert.Empty(Directory.EnumerateFileSystemEntries(area.Stage));
        Assert.Equal("1", File.ReadAllText(Path.Combine(area.PathRoot, "sample.bin")));
        Assert.True(AnalysisRecovery.Recover(area.PathRoot));
    }

    [Fact]
    public async Task TOOL_02_ConsumeRejectedNeverRuns()
    {
        using var area = new Area();
        var cfg = area.Make("ConvertSample");
        var result = await area.Run(cfg, _ => Task.FromResult(false));
        Assert.Equal("STALE_SCOPE", result.Run.ErrorCode);
        Assert.Equal(0, result.Run.RemainingProcesses);
        Assert.Empty(Directory.GetFiles(area.Stage, "*.csv", SearchOption.AllDirectories));
        ToolRunner.CleanupChild(area.Stage, area.Child);
    }

    [Fact]
    public async Task TOOL_02_CancellationStopsTheWholeJob()
    {
        using var area = new Area();
        var cfg = area.Make("ConvertSample", "--delay");
        using var stop = new CancellationTokenSource();
        var result = await area.Run(cfg, _ =>
        {
            stop.CancelAfter(200);
            return Task.FromResult(true);
        }, stop.Token);
        Assert.Equal("STOPPED", result.Run.ErrorCode);
        Assert.Equal(0, result.Run.RemainingProcesses);
        ToolRunner.CleanupChild(area.Stage, area.Child);
    }

    private sealed class Area : IDisposable
    {
        internal string PathRoot { get; }
        internal string Dll => Path.Combine(PathRoot, "SampleMath.dll");
        internal Area()
        {
            var folder = new DirectoryInfo(AppContext.BaseDirectory);
            while (folder != null && !Directory.Exists(Path.Combine(folder.FullName, "desktop", "qa", "m4", "fixtures")))
                folder = folder.Parent;
            Assert.NotNull(folder);
            PathRoot = Path.Combine(folder.FullName, "sandbox", "v122", "단위 검사", Guid.NewGuid().ToString("N") + "-길이");
            Directory.CreateDirectory(PathRoot);
            string build = Path.Combine(folder.FullName, "desktop", "qa", "m4", "fixtures", "build.ps1");
            string dest = Path.Combine(folder.FullName, "sandbox", "v122", "fixtures");
            if (!File.Exists(Path.Combine(dest, "ConvertSample.exe")))
            {
                var info = new ProcessStartInfo("powershell.exe") { UseShellExecute = false, CreateNoWindow = true,
                    ArgumentList = { "-NoProfile", "-File", build } };
                using var proc = Process.Start(info)!;
                Assert.True(proc.WaitForExit(30000));
                Assert.Equal(0, proc.ExitCode);
            }
            foreach (var name in new[]{"ConvertSample.exe", "ConvertWindow.exe", "SampleMath.dll"})
                File.Copy(Path.Combine(dest, name), Path.Combine(PathRoot, name));
        }
        internal ToolConfig Make(string executable, string options = "", string mode = "beside_input", string[]? libraries = null)
        {
            var cmd = ToolCommand.Quote(Path.Combine(PathRoot, executable + ".exe")) +
                " --name \"two words\" " + options + " \"{input}\"";
            return ToolConfig.Create("sample", "샘플", cmd, libraries ?? [Dll], [".bin"], mode,
                timeout: options == "--wait" ? 1000 : 7000);
        }
        public string Stage { get; private set; } = "";
        public string Child { get; private set; } = "";
        internal Task<ToolOutcome> Run(ToolConfig cfg, Func<CancellationToken,Task<bool>> consume,
            CancellationToken token = default)
        {
            string area = Path.Combine(PathRoot, "Workspace", "projects", Guid.NewGuid().ToString(), ".internal");
            var name = Guid.NewGuid().ToString();
            string input = Path.Combine(PathRoot, "sample.bin");
            File.WriteAllText(input, "1");
            Stage = Path.Combine(area, "staging", name);
            Child = Guid.NewGuid().ToString();
            return ToolRunner.RunAsync(cfg, Stage, Path.Combine(area, "executions", name),
                Child, input, Convert.ToHexStringLower(SHA256.HashData("1"u8)),
                cfg.Limits with { OutputBytes = 8192 }, consume, token);
        }
        public void Dispose() => Directory.Delete(PathRoot, true);
    }
}
