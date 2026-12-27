using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Windows;
using static ArkFlow.Desktop.Snapshot;

namespace ArkFlow.Desktop;

internal sealed record BatchProgress(int Current, int Total, int Completed, int Failed, int Remaining, long OutputBytes);

internal sealed partial class ExecutionCoordinator
{
    internal event Action<BatchProgress>? Progress;

    internal Task<RunResult> TestAsync(ToolConfig test, JsonElement proposal, CancellationToken ct)
    {
        owner.Dispatcher.VerifyAccess();
        if (Exclusive || proposal.GetProperty("kind").GetString() != "tool_test") throw new InvalidOperationException("BUSY");
        var request = new ExecutionRequest(null, proposal.GetProperty("conversation_id").GetString()!,
            proposal.GetProperty("proposal_id").GetString()!, proposal.GetProperty("generation").GetInt32(),
            null, proposal.GetProperty("inputs").Deserialize<string[]>(), "tool_test", test.ToolId, test.ConfigSha256);
        return _analysis.RunAsync(token => RunTool(request, token, test), ct);
    }

    private async Task<RunResult> RunTool(ExecutionRequest request, CancellationToken token, ToolConfig? test)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        string url = $"proposals/{Guid.ParseExact(request.ProposalId, "D")}";
        int generation = request.Generation;
        Window? progress = null;
        bool prepared = false, consumed = false;
        var phase = RunPhase.Stage;
        try
        {
            Preparing?.Invoke("staging");
            var reply = await client.Post(url + "/prepare", new { generation }, stop.Token);
            prepared = true;
            RunOutcome outcome;
            ToolPlan p;
            Artifact[] outputs;
            using (var snapshot = await Task.Run(() => new ToolSnapshot(root, reply, request, test, stop.Token)))
            {
                p = snapshot.Plan;
                var dialog = new ToolApprovalDialog(owner, snapshot);
                Preparing?.Invoke("awaiting_approval");
                using (stop.Token.Register(() => owner.Dispatcher.InvokeAsync(() => { if (dialog.IsVisible) dialog.Close(); })))
                {
                    stop.Token.ThrowIfCancellationRequested();
                    if (dialog.ShowDialog() != true) return new(p.ExecutionId, "rejected", null, null);
                }
                snapshot.Current();
                if (test == null) new ToolRegistry(root).Require(p.ToolId, p.ConfigSha256);
                if (Approved == null) progress = ShowMonitor(stop);

                async Task<bool> Consume(CancellationToken ct)
                {
                    ct.ThrowIfCancellationRequested();
                    if (consumed) return true;
                    snapshot.Current();
                    var receipt = await client.Post(url + "/consume", new { generation,
                        plan_sha256 = snapshot.Hash, execution_id = p.ExecutionId }, ct);
                    consumed = receipt.GetProperty("execution_id").GetString() == p.ExecutionId &&
                        receipt.GetProperty("state").GetString() == "running" && receipt.GetProperty("first_consume").GetBoolean();
                    if (consumed) await owner.Dispatcher.InvokeAsync(() => Approved?.Invoke(p.ExecutionId));
                    return consumed;
                }

                phase = RunPhase.Run;
                RunSample? latest = null;
                using var polling = new CancellationTokenSource();
                var watcher = Observe(p.ExecutionId, () => Volatile.Read(ref consumed), () => Volatile.Read(ref latest), stop, polling.Token);
                try
                {
                    (outcome, outputs) = await Task.Run(() => ConvertItems(snapshot, Consume, stop.Token,
                        sample => { Volatile.Write(ref latest, sample); Sampled?.Invoke(sample); }));
                }
                finally { await polling.CancelAsync(); await watcher; }
            }
            if (!consumed) return new(p.ExecutionId, outcome.State, outcome, null);
            if (outcome.State == "stopped") await client.Post($"executions/{p.ExecutionId}/stop");
            phase = RunPhase.Publish;
            var finish = await ReportAsync(p.ExecutionId, outcome, outputs, p.BatchId);
            return new(p.ExecutionId, finish.GetProperty("state").GetString()!, outcome, finish);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            RunDiagnostic.Describe(error, phase).Mark(error);
            throw;
        }
        finally
        {
            if (progress != null) { progress.Tag = true; progress.Close(); }
            if (prepared && !consumed)
            {
                try { await client.Post(url + "/reject", new { generation }); }
                catch (Exception) { /* 만료된 제안을 재전송하지 않는다. */ }
            }
        }
    }

    internal static Limits Remaining(ToolSnapshot snapshot, long cpu, long elapsed, long bytes)
    {
        var c = snapshot.Config.Limits;
        var l = snapshot.Plan.Limits;
        return new(Math.Min(c.MemoryBytes, l.MemoryBytes), (int)Math.Min(c.CpuMs, Math.Max(0, l.CpuMs - cpu)),
            (int)Math.Min(c.WallMs, Math.Max(0, snapshot.Timeout - elapsed)),
            Math.Min(c.OutputBytes, snapshot.Ceiling - bytes), 1);
    }

    private async Task<(RunOutcome, Artifact[])> ConvertItems(ToolSnapshot snapshot,
        Func<CancellationToken, Task<bool>> consume, CancellationToken ct, Action<RunSample> sample)
    {
        var p = snapshot.Plan;
        var journal = snapshot.Journal;
        var confirmed = journal?.Completed ?? [];
        var clock = Stopwatch.StartNew();
        using var limit = new CancellationTokenSource(snapshot.Timeout);
        using var cancelled = CancellationTokenSource.CreateLinkedTokenSource(ct, limit.Token);
        var token = cancelled.Token;
        int count = snapshot.Jobs.Count, i = confirmed.Length;
        long peak = 0, cpu = 0, bytes = confirmed.Sum(a => a.SizeBytes);
        RunSample latest = new(0, 0, 0);
        void Measure(RunSample current)
        {
            peak = Math.Max(peak, current.PeakMemoryBytes);
            latest = new(clock.ElapsedMilliseconds, current.CpuPercent, peak);
            sample(latest);
        }

        // 도구가 출력한 인자·경로를 웹/로그로 반송하지 않는다.
        var empty = new CapturedStream(1).Stats;
        var stats = new { stdout = empty, stderr = empty };
        var excerpt = new { stdout = "", stderr = "", stdout_omitted_bytes = 0, stderr_omitted_bytes = 0 };
        var phase = RunPhase.Stage;
        (RunOutcome, Artifact[]) Finish(string state, string? error, int? exitCode = null, int remaining = 0,
            RunDiagnostic? diagnostic = null)
        {
            if (i < count) journal?.Abort(i, state == "stopped", error);
            int failed = state == "failed" && confirmed.Length < count ? 1 : 0;
            Progress?.Invoke(new(Math.Min(i + 1, count), count, confirmed.Length, failed,
                count - confirmed.Length - failed, bytes));
            return (new(state, exitCode, error, latest with { ElapsedMs = clock.ElapsedMilliseconds }, stats, excerpt, remaining) { Diagnostic = diagnostic },
                p.Kind == "tool_test" ? [] : confirmed);
        }
        try
        {
            for (; i < count; ++i)
            {
                token.ThrowIfCancellationRequested();
                phase = RunPhase.Stage;
                var input = snapshot.Jobs[i];
                var limits = Remaining(snapshot, cpu, clock.ElapsedMilliseconds, bytes);
                if (limits.WallMs <= 0 || limits.CpuMs <= 0 || limits.OutputBytes <= 0) return Finish("failed", "LIMIT");
                var child = Guid.NewGuid().ToString("D");
                journal?.Begin(i, p.ProposalId, p.ExecutionId, child);
                Progress?.Invoke(new(i + 1, count, i, 0, count - i, bytes));
                var result = await ToolRunner.RunAsync(snapshot.Config, snapshot.Stage, snapshot.Record, child,
                    input.FullPath, input.Sha256, limits, consume, token, Measure, input.EntryVersion);
                var run = result.Run;
                cpu += result.CpuMs;
                Measure(run.Sample);
                if (run.RemainingProcesses != 0) return Finish("failed", "ISOLATION_FAILED", run.ExitCode, run.RemainingProcesses);
                token.ThrowIfCancellationRequested();
                if (run.State != "success" || result.ResultPath == null)
                    return Finish("failed", run.ErrorCode ?? "PROCESS_ERROR", run.ExitCode, diagnostic: run.Diagnostic);
                if (cpu > p.Limits.CpuMs) return Finish("failed", "LIMIT", run.ExitCode);
                phase = RunPhase.ValidateOutput;
                var output = Path.Combine(snapshot.Stage, journal == null ? "output" : "publishing-" + child);
                var file = Path.Combine(output, "result.csv");
                using (var pins = new VerifiedPaths())
                {
                    Require(!Directory.Exists(output));
                    pins.DirectoryAt(output, true);
                    File.Move(result.ResultPath, file);
                }
                Artifact artifact;
                using (var pins = new VerifiedPaths())
                {
                    var (stream, id) = pins.Read(file);
                    if (id.Size <= 0 || id.Size > limits.OutputBytes) return Finish("failed", "LIMIT");
                    artifact = new("result.csv", id.Size, Convert.ToHexStringLower(SHA256.HashData(stream)));
                    VerifiedPaths.Recheck(stream, file, id);
                }
                if (clock.ElapsedMilliseconds >= snapshot.Timeout) return Finish("failed", "LIMIT");
                token.ThrowIfCancellationRequested();
                phase = RunPhase.Publish;
                journal?.Publish(i, output, artifact);
                confirmed = journal?.Completed ?? [artifact];
                bytes += artifact.SizeBytes;
                // 게시 경계 이후의 자식 사본만 회수한다. 확정 디렉터리와 단건 결과는 건드리지 않는다.
                if (journal != null && confirmed.Length == i + 1)
                    ToolRunner.CleanupChild(snapshot.Stage, child);
            }
            return Finish("success", null, 0);
        }
        catch (Exception) when (cancelled.IsCancellationRequested)
        {
            return ct.IsCancellationRequested ? Finish("stopped", "STOPPED") : Finish("failed", "LIMIT");
        }
        catch (Exception error)
        {
            return Finish("failed", "INVALID_OUTPUT", diagnostic: RunDiagnostic.Describe(error, phase));
        }
    }
}
