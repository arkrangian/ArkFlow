using System.IO;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class AnalysisHostTests
{
    [Theory]
    [InlineData("analysis_status")]
    [InlineData("analysis_repair")]
    [InlineData("analysis_cleanup")]
    public void BRG_01_AnalysisRequestsCarryNoPathsOrCommands(string command)
    {
        var session = new BridgeSession(1) { Ready = true };
        string Message(object payload) => JsonSerializer.Serialize(new
        {
            v = 1, request_id = session.Generation + "." + Guid.NewGuid(), command, payload
        });
        string valid = Message(new { });
        Assert.Equal(command, session.Read(valid, 0).Command);
        Assert.Throws<JsonException>(() => session.Read(valid, 0));
        Assert.Throws<JsonException>(() => session.Read(Message(new { path = "data" }), 0));
        Assert.Throws<JsonException>(() => session.Read(Message(new { }), 1));
    }

    [Fact]
    public async Task ENV_01_StatusNeverInstallsOrCreatesFiles()
    {
        var temp = Directory.CreateTempSubdirectory("ArkFlow-Status-");
        try
        {
            var host = new AnalysisHost(temp.FullName);
            Assert.Equal(new AnalysisStatus(false, false), await host.ManageAsync("analysis_status", default));
            Assert.Empty(temp.GetFileSystemInfos());
            Assert.False(host.Busy);
        }
        finally { temp.Delete(true); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ENV_01_PrewarmAdmitsRequestsAfterCompletionOrFailure(bool manage)
    {
        var temp = Directory.CreateTempSubdirectory("ArkFlow-Warm-");
        try
        {
            var host = new AnalysisHost(temp.FullName);
            var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var warm = host.PrewarmAsync(_ => finished.Task, default);
            Assert.Equal(AnalysisState.Prewarming, host.State);
            Assert.False(host.Running);
            bool duplicate = false;
            await host.PrewarmAsync(_ => { duplicate = true; return Task.CompletedTask; }, default);
            if (manage)
            {
                var request = host.ManageAsync("analysis_status", default);
                Assert.False(request.IsCompleted);
                finished.SetResult();
                Assert.Equal(new AnalysisStatus(false, false), await request);
            }
            else
            {
                var request = host.RunAsync(_ => Task.FromResult(host.State), default);
                Assert.False(request.IsCompleted);
                finished.SetException(new IOException());
                Assert.Equal(AnalysisState.Executing, await request);
            }
            await warm;
            await host.PrewarmAsync(_ => { duplicate = true; return Task.CompletedTask; }, default);
            Assert.False(duplicate);
            Assert.Equal(AnalysisState.Idle, host.State);
        }
        finally { temp.Delete(true); }
    }

    [Fact]
    public async Task ENV_01_HST_02_CloseCancelsPrewarmAndPreventsQueuedExecution()
    {
        var host = new AnalysisHost(".");
        var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var warm = host.PrewarmAsync(async ct =>
        {
            await released.Task;
            ct.ThrowIfCancellationRequested();
        }, default);
        var pending = host.RunAsync(_ => Task.FromResult(1), default);
        using var cancelled = new CancellationTokenSource();
        var cancelledRequest = host.ManageAsync("analysis_status", cancelled.Token);
        cancelled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelledRequest);
        Assert.Equal(AnalysisState.Prewarming, host.State);
        var closing = host.StopAsync();
        Assert.False(closing.IsCompleted);
        Assert.False(host.Running);
        released.SetResult();
        await Task.WhenAll(warm, closing);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        Assert.Equal(AnalysisState.Idle, host.State);
    }

    [Fact]
    public async Task ISO_01_ENV_01_BusyIsImmediateAndStopAwaitsOwnerCleanup()
    {
        var temp = Directory.CreateTempSubdirectory("ArkFlow-Busy-");
        try
        {
            var host = new AnalysisHost(temp.FullName);
            var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var cleaned = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var running = host.RunAsync(async token =>
            {
                using var callback = token.Register(() => cancelled.TrySetResult());
                await cleaned.Task;
                token.ThrowIfCancellationRequested();
                return 1;
            }, default);
            Assert.True(host.Busy);
            Assert.True(host.Running);
            try
            {
                foreach (string command in new[] { "analysis_status", "analysis_repair", "analysis_cleanup" })
                {
                    var rejected = host.ManageAsync(command, default);
                    Assert.True(rejected.IsFaulted);
                    Assert.Equal("BUSY", (await Assert.ThrowsAsync<InvalidOperationException>(() => rejected)).Message);
                }
                var stop = host.StopAsync();
                await cancelled.Task.WaitAsync(TimeSpan.FromSeconds(2));
                Assert.False(stop.IsCompleted);
                Assert.True(host.Busy);
                await Assert.ThrowsAsync<InvalidOperationException>(() => host.RunAsync(_ => Task.FromResult(2), default));
                cleaned.SetResult();
                await stop;
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running);
            }
            finally { cleaned.TrySetResult(); }
            Assert.False(host.Busy);
            Assert.Equal(3, await host.RunAsync(_ => Task.FromResult(3), default));
            Assert.Empty(temp.GetFileSystemInfos());
        }
        finally { temp.Delete(true); }
    }

    [Theory]
    [InlineData("record", "analysis_repair")]
    [InlineData("child", "analysis_cleanup")]
    [InlineData("probe", "analysis_status")]
    [InlineData("state", "analysis_repair")]
    public async Task ISO_04_ENV_01_RecoveryMustFinishBeforeEnvironmentChanges(string marker, string command)
    {
        var temp = Directory.CreateTempSubdirectory("ArkFlow-Unfinished-");
        try
        {
            var record = Path.Combine(temp.FullName, "Workspace", "projects", Guid.NewGuid().ToString(),
                ".internal", "executions", Guid.NewGuid().ToString());
            string directory = marker switch
            {
                "child" => Path.Combine(record, "children", Guid.NewGuid().ToString()),
                "probe" => Path.Combine(temp.FullName, "Analysis", "checks", Guid.NewGuid().ToString("N"), "record"),
                _ => record
            };
            Directory.CreateDirectory(directory);
            string path = Path.Combine(directory, marker == "state" ? "state.json" : AnalysisIsolation.FileName);
            const string data = """{"state":"publishing"}""";
            File.WriteAllText(path, data);
            var host = new AnalysisHost(temp.FullName);
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => host.ManageAsync(command, default));
            Assert.Equal("RECOVERY_REQUIRED", RunDiagnostic.Describe(error, RunPhase.Stage).Code);
            Assert.Equal(data, File.ReadAllText(path));
            Assert.Single(temp.EnumerateFiles("*", SearchOption.AllDirectories));
            Assert.False(host.Busy);
        }
        finally { temp.Delete(true); }
    }
}
