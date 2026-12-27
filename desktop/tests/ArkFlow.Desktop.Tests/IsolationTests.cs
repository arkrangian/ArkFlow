using System.IO;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[CollectionDefinition("Isolated desktop", DisableParallelization = true)]
public sealed class IsolatedDesktopCollection { }

[Collection("Isolated desktop")]
public sealed class IsolationTests
{
    [Theory]
    [InlineData("{\"type\":\"stage\",\"text\":\"분석\"}", true)]
    [InlineData("{\"type\":\"metric\",\"name\":\"count\",\"value\":42}", true)]
    [InlineData("{\"type\":\"progress\",\"current\":3,\"total\":5}", true)]
    [InlineData("{\"type\":\"register_output\",\"path\":\"data/sample.csv\"}", true)]
    [InlineData("{\"type\":\"progress\",\"current\":-1,\"total\":5}", false)]
    [InlineData("{\"type\":\"progress\",\"current\":5,\"total\":3}", false)]
    [InlineData("{\"type\":\"progress\",\"current\":0,\"total\":0}", false)]
    [InlineData("{\"type\":\"metric\",\"name\":\"x\",\"value\":1e9999}", false)]
    [InlineData("{\"type\":\"register_output\",\"path\":\"../sample.csv\"}", false)]
    [InlineData("{\"type\":\"stage\",\"text\":\"a\",\"text\":\"b\"}", false)]
    [InlineData("{\"type\":\"execute\",\"action\":\"publish\"}", false)]
    [InlineData("[", false)]
    public void INP_03_EventIsAdvisoryAndBounded(string json, bool expected)
    {
        Assert.Equal(expected, RunStreams.ValidEvent(Encoding.UTF8.GetBytes(json)));
        Assert.False(RunStreams.ValidEvent(Encoding.UTF8.GetBytes(json.PadRight(8192))));
    }

    [Fact]
    public void ISO_04_DrainClippedUtf8WithoutOverlappingTheEnds()
    {
        var log = new CapturedStream(128 * 1024);
        log.Append("start"u8);
        Assert.Equal(("start", 0L), log.Excerpt(100));
        for (int i = 0; i < 10_000; i++)
            log.Append("🌱🔍🌱🔍한국어 기록\n"u8);
        log.Append("end"u8);
        var export = log.Excerpt(15000);
        Assert.StartsWith("start", export.Text);
        Assert.EndsWith("end", export.Text);
        Assert.Contains("[중략]", export.Text);
        Assert.DoesNotContain('\uFFFD', export.Text);
        Assert.True(export.Omitted > 0);
        Assert.True(JsonSerializer.Serialize(export.Text).Length <= 15000);
    }

    [Fact]
    public void ISO_02_PythonLimitsAreIndependentOfToolLimits()
    {
        using var profile = new TestProfile("pass");
        var run = profile.Run with { MemoryBytes = 2L << 30, CpuMs = 600_000, WallMs = 600_000 };
        AnalysisRunner.Validate(run);
        Assert.Throws<InvalidDataException>(() => AnalysisRunner.Validate(run with { CpuMs = 600_001 }));
        Assert.Throws<InvalidDataException>(() => AnalysisRunner.Validate(run with { WallMs = 600_001 }));
        Assert.Throws<InvalidDataException>(() => AnalysisRunner.Validate(run with { MemoryBytes = (2L << 30) + 1 }));
    }

    [Fact]
    public async Task ISO_01_FalseConsumeNeverResumesTheSuspendedChild()
    {
        using var profile = new TestProfile("print('should-not-run')");
        int consumed = 0;
        var result = await AnalysisRunner.RunAsync(profile.Run, _ =>
        {
            ++consumed;
            Assert.True(File.Exists(profile.Journal));
            Assert.False(File.Exists(profile.Log) && new FileInfo(profile.Log).Length > 0);
            return Task.FromResult(false);
        }, default);
        Assert.Equal(1, consumed);
        Assert.Equal("STALE_SCOPE", result.ErrorCode);
        Assert.Empty(File.ReadAllBytes(profile.Log));
        Assert.Equal(0, result.RemainingProcesses);
        Assert.False(File.Exists(profile.Journal));
    }

    [Fact]
    public async Task ISO_02_IsolationFailureNeverConsumesOrExecutes()
    {
        using var profile = new TestProfile("print('blocked')");
        File.Delete(profile.Run.PythonExe);
        int consumed = 0;
        var result = await AnalysisRunner.RunAsync(profile.Run, _ => Task.FromResult(++consumed == 1), default);
        Assert.Equal("ISOLATION_FAILED", result.ErrorCode);
        Assert.Equal(0, consumed);
        Assert.Equal(0, result.RemainingProcesses);
        Assert.False(File.Exists(profile.Log));
        Assert.False(File.Exists(profile.Journal));
    }

    [Theory]
    [InlineData("wall")]
    [InlineData("cpu")]
    [InlineData("memory")]
    [InlineData("cancel")]
    [InlineData("exit")]
    public async Task ISO_02_FiniteLimitsAndZeroRemainingProcesses(string mode)
    {
        using var profile = new TestProfile(mode switch
        {
            "wall" => "import time; time.sleep(10)",
            "memory" => "x = bytearray(128 * 1024 * 1024)",
            "exit" => "raise SystemExit(17)",
            _ => "while True: pass"
        });
        using var stop = new CancellationTokenSource();
        var run = profile.Run with
        {
            WallMs = mode == "wall" ? 400 : 5000, CpuMs = mode == "cpu" ? 350 : 5000,
            MemoryBytes = 64L * 1024 * 1024
        };
        var result = await AnalysisRunner.RunAsync(run, _ => Task.FromResult(true), stop.Token,
            _ => { if (mode == "cancel") stop.Cancel(); });
        Assert.Equal(mode switch { "cancel" => "STOPPED", "exit" => "PROCESS_ERROR", _ => "LIMIT" },
            result.ErrorCode);
        Assert.Equal(0, result.RemainingProcesses);
        Assert.False(File.Exists(profile.Journal));
        Assert.True(result.Sample.PeakMemoryBytes > 0);
        Assert.InRange(result.Sample.CpuPercent, 0, 100);
        if (mode == "exit")
            Assert.Equal(17, result.ExitCode);
        if (mode == "cpu")
            Assert.True(result.Sample.ElapsedMs < 5000);
    }

    [Fact]
    public async Task ISO_03_ReadOnlyInputPrivateOutputAndSeparateEventChannel()
    {
        using var profile = new TestProfile("""
            import json, msvcrt, os, pathlib
            source = pathlib.Path(json.loads(os.environ['ARKFLOW_INPUTS_JSON'])[0]['path'])
            assert source.read_text() == 'sample'
            for path in [source, pathlib.Path(__file__), pathlib.Path(os.environ['PATH'].split(';')[0]) / 'test']:
                try:
                    path.write_text('tampered')
                except PermissionError:
                    continue
                raise AssertionError('unsafe write')
            root = pathlib.Path(os.environ['ARKFLOW_OUTPUT_DIR'])
            check = root / 'probe.tmp'
            check.write_bytes(b'ok')
            check.unlink()
            assert not check.exists()
            try:
                source.unlink()
            except PermissionError:
                pass
            else:
                raise AssertionError('unsafe delete')
            (root / 'result.txt').write_text('ok')
            print('{"type":"stage","text":"fake"}')
            fd = msvcrt.open_osfhandle(int(os.environ['ARKFLOW_EVENT_HANDLE']), os.O_BINARY | os.O_WRONLY)
            os.write(fd, b'not json\n' + b'X'*9000 + b'\n{"type":"stage","text":"real"}\n')
            os.close(fd)
            """);
        List<string> events = [];
        var result = await AnalysisRunner.RunAsync(profile.Run, _ => Task.FromResult(true), default,
            onEvent: events.Add);
        Assert.True(result.State == "success", JsonSerializer.Serialize(result));
        Assert.Equal(0, result.RemainingProcesses);
        Assert.Equal("sample", File.ReadAllText(profile.Run.Inputs[0].Path));
        Assert.Equal("ok", File.ReadAllText(Path.Combine(profile.Run.StageRoot, "output", "result.txt")));
        Assert.Contains("fake", File.ReadAllText(profile.Log));
        Assert.Contains("real", Assert.Single(events));
    }

    [Fact]
    public void ISO_04_RejectForeignIdentityRecoverOwnedProfileAndAclOnce()
    {
        using var profile = new TestProfile("print('never')");
        var lease = AnalysisIsolation.Create(profile.Run);
        var sid = lease.Package.Value;
        lease.Preserve();
        var original = File.ReadAllText(profile.Journal);
        try
        {
            Assert.Contains(sid, Access());
            File.WriteAllText(profile.Journal, original.Replace(sid, "S-1-0-0"));
            Assert.False(AnalysisRecovery.Recover(profile.Root));
            Assert.True(File.Exists(profile.Journal));
            Assert.Contains(sid, Access());
        }
        finally
        {
            File.WriteAllText(profile.Journal, original);
            Assert.True(AnalysisRecovery.Recover(profile.Root));
        }
        Assert.False(File.Exists(profile.Journal));
        Assert.DoesNotContain(sid, Access());
        Assert.True(AnalysisRecovery.Recover(profile.Root));
        Assert.False(File.Exists(profile.Log));

        string Access() => new FileInfo(profile.Run.PythonExe).GetAccessControl()
            .GetSecurityDescriptorSddlForm(System.Security.AccessControl.AccessControlSections.Access);
    }

    [Fact]
    public async Task LOG_02_ProcessWritesMoreThanDiskLimitOnBothChannels()
    {
        using var profile = new TestProfile("""
            import sys, threading
            def flood(file, marker):
                for _ in range(257):
                    file.write(b'x' * 65536)
                file.write(marker)
                file.flush()
            thread = threading.Thread(target=flood, args=(sys.stderr.buffer, b'error-end'))
            thread.start()
            flood(sys.stdout.buffer, b'output-end')
            thread.join()
            """);
        var result = await AnalysisRunner.RunAsync(profile.Run, _ => Task.FromResult(true), default);
        Assert.Equal("success", result.State);
        Assert.Equal(0, result.RemainingProcesses);
        using var disk = File.OpenRead(profile.Log);
        Assert.Equal(16L << 20, disk.Length);
        disk.Seek(-10, SeekOrigin.End);
        using var reader = new StreamReader(disk);
        Assert.Equal("xxxxxxxxxx", reader.ReadToEnd());
        var logs = JsonSerializer.SerializeToElement(result.LogStats);
        Assert.Equal(257 * 65536 + 10, logs.GetProperty("stdout").GetProperty("total_bytes").GetInt32());
        Assert.Equal(16 << 20, logs.GetProperty("stdout").GetProperty("stored_bytes").GetInt32());
        var excerpt = JsonSerializer.SerializeToElement(result.RelayExcerpt);
        Assert.EndsWith("output-end", excerpt.GetProperty("stdout").GetString());
        Assert.EndsWith("error-end", excerpt.GetProperty("stderr").GetString());
    }

    // 작은 합성 실행은 기존 기동 검증 런타임의 별도 복사본만 사용한다.
    private sealed class TestProfile : IDisposable
    {
        public string Root { get; }
        public IsolatedRun Run { get; }
        public string Journal => Path.Combine(Run.RecordRoot, AnalysisIsolation.FileName);
        public string Log => Path.Combine(Run.RecordRoot, "stdout.log");

        public TestProfile(string script)
        {
            var directory = new DirectoryInfo(AppContext.BaseDirectory);
            while (directory is not null && !File.Exists(Path.Combine(directory.FullName, "AGENTS.md")))
                directory = directory.Parent;
            string runtime = Path.Combine(directory!.FullName, "sandbox", "m1a", "runtime");
            Root = Directory.CreateTempSubdirectory("ArkFlow-Synthetic-").FullName;
            string env = Path.Combine(Root, "Analysis", "environments", new string('a', 64));
            Directory.CreateDirectory(env);
            foreach (var name in new[] { "python.exe", "python314.dll", "python314.zip", "vcruntime140.dll",
                                        "vcruntime140_1.dll" })
                File.Copy(Path.Combine(runtime, name), Path.Combine(env, name));
            File.WriteAllText(Path.Combine(env, "python314._pth"), "python314.zip\n.\n");
            string area = Path.Combine(Root, "Workspace", "projects", Guid.NewGuid().ToString(), ".internal");
            string id = Guid.NewGuid().ToString();
            var stage = Path.Combine(area, "staging", id);
            var record = Path.Combine(area, "executions", id);
            Directory.CreateDirectory(record);
            Directory.CreateDirectory(Path.Combine(stage, "input"));
            string sample = Path.Combine(stage, "input", "sample.txt");
            File.WriteAllText(sample, "sample");
            File.WriteAllText(Path.Combine(stage, "script.py"), script);
            Run = new(id, env, Path.Combine(env, "python.exe"), stage, record,
                [new RunInput("src_01", "file", "sample.txt",
                    Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData("sample"u8)), sample)]);
        }

        public void Dispose()
        {
            if (!File.Exists(Journal))
                Directory.Delete(Root, true);
        }
    }
}
