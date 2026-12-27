using System.IO;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;

namespace ArkFlow.Desktop;

internal record RunResult(string ExecutionId, string State, RunOutcome? Outcome, JsonElement? Receipt);
internal sealed partial class ExecutionCoordinator(MainWindow owner, string root, EngineClient client)
{
    private readonly AnalysisHost _analysis = new(root);
    public bool Busy => _analysis.Busy;
    public bool Running => _analysis.Running;
    public bool Exclusive => _analysis.State is AnalysisState.Managing or AnalysisState.Executing;
    public event Action<string>? Preparing;
    public event Action<string>? Approved;
    public event Action<string>? EventReceived;
    public event Action<RunSample>? Sampled;

    public Task PrewarmAsync(CancellationToken token)
    {
        var environment = new AnalysisEnvironment(root, Path.Combine(AppContext.BaseDirectory, "analysis-pack"));
        try
        {
            if (!environment.NeedsInstallation()) return Task.CompletedTask;
        }
        catch (Exception) { return Task.CompletedTask; }
        return _analysis.PrewarmAsync(ct => Task.Run(async () =>
        {
            AnalysisRecovery.RequireComplete(root, ct);
            await environment.PrewarmAsync(ct);
        }, ct), token);
    }

    public Task<RunResult> RunAsync(ExecutionRequest request, CancellationToken token)
    {
        owner.Dispatcher.VerifyAccess();
        if (request.Kind == "run_python") Preparing?.Invoke("env_check");
        if (_analysis.State == AnalysisState.Prewarming) Preparing?.Invoke("env_install");
        return _analysis.RunAsync(ct => request.Kind switch
        {
            "run_python" => RunCore(request, ct),
            "run_local_tool" => RunTool(request, ct, null),
            _ => throw new InvalidDataException()
        }, token);
    }

    public Task StopAsync() => _analysis.StopAsync();
    public Task<AnalysisStatus> ManageAsync(string command, CancellationToken token) =>
        _analysis.ManageAsync(command, token);

    private async Task<RunResult> RunCore(ExecutionRequest request, CancellationToken token)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        var env = new AnalysisEnvironment(root, Path.Combine(AppContext.BaseDirectory, "analysis-pack"));
        string url = $"proposals/{Guid.ParseExact(request.ProposalId, "D")}";
        var generation = request.Generation;
        var phase = RunPhase.Stage;
        bool consumed = false, prepared = false;
        Window? progress = null;
        try
        {
            if (env.NeedsInstallation()) Preparing?.Invoke("env_install");
            var python = await env.EnsureAsync(stop.Token);
            Preparing?.Invoke("staging");
            var reply = await client.Post(url + "/prepare",
                new { generation, environment_sha256 = AnalysisEnvironment.ExpectedHash }, stop.Token);
            prepared = true;
            Plan p;
            RunOutcome outcome;
            Artifact[] outputs = [];
            using (var snapshot = new Snapshot(reply, request))
            {
                p = snapshot.Plan;
                var run = await Task.Run(() => snapshot.Stage(root, python, stop.Token));
                snapshot.Current();
                var dialog = new ApprovalDialog(owner, snapshot);
                Preparing?.Invoke("awaiting_approval");
                using (stop.Token.Register(() => owner.Dispatcher.InvokeAsync(() => { if (dialog.IsVisible) dialog.Close(); })))
                {
                    stop.Token.ThrowIfCancellationRequested();
                    if (dialog.ShowDialog() != true)
                        return new(p.ExecutionId, "rejected", null, null);
                }
                if (Approved == null) progress = ShowMonitor(stop);
                snapshot.Current();
                async Task<bool> Consume(CancellationToken ct)
                {
                    // 환경 파일이 격리 핸들에 고정된 상태에서도 재검증한다.
                    Snapshot.Require(await env.VerifyAsync(ct) == python);
                    snapshot.VerifyStaged(ct);
                    snapshot.Current();
                    var receipt = await client.Post(url + "/consume",
                        new { generation, plan_sha256 = snapshot.Hash, execution_id = p.ExecutionId }, ct);
                    var state = receipt.GetProperty("state").GetString();
                    consumed = receipt.GetProperty("execution_id").GetString() == p.ExecutionId &&
                        state == "running" && receipt.GetProperty("first_consume").GetBoolean();
                    if (consumed) await owner.Dispatcher.InvokeAsync(() => Approved?.Invoke(p.ExecutionId));
                    return consumed;
                }

                RunSample? latest = null;
                phase = RunPhase.Run;
                var operation = AnalysisRunner.RunAsync(run, Consume, stop.Token,
                    sample => { Volatile.Write(ref latest, sample); Sampled?.Invoke(sample); }, value => EventReceived?.Invoke(value));
                using var polling = new CancellationTokenSource();
                var watcher = Observe(p.ExecutionId, () => Volatile.Read(ref consumed), () => Volatile.Read(ref latest), stop, polling.Token);
                outcome = await operation;
                await polling.CancelAsync();
                await watcher;
                if (!consumed) return new(p.ExecutionId, outcome.State, outcome, null);
                phase = RunPhase.ValidateOutput;
                try
                {
                    if (outcome.State == "success" && outcome.RemainingProcesses == 0)
                        outputs = await Task.Run(() => Snapshot.Outputs(run, snapshot.Sources));
                }
                catch (Exception error)
                {
                    if (outcome.ErrorCode != "RECOVERY_REQUIRED")
                        outcome = outcome with { State = "failed", ErrorCode = "INVALID_OUTPUT",
                            Diagnostic = RunDiagnostic.Describe(error, phase) };
                }
            }
            if (outcome.State == "stopped")
                await client.Post($"executions/{p.ExecutionId}/stop");
            phase = RunPhase.Publish;
            var finish = await ReportAsync(p.ExecutionId, outcome, outputs);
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
                catch (Exception) { /* 승인 권한은 복원하지 않는다. 재기동 시 미확정 기록 대조. */ }
            }
        }
    }

    // 게시를 거절한 경우 실행을 재시도하지 않고 실패 사실과 확정된 배치 항목만 알린다.
    private async Task<JsonElement> ReportAsync(string id, RunOutcome run, Artifact[] outputs, string? batch = null)
    {
        Task<JsonElement> SendReport(string state, string? error, Artifact[] files) =>
            client.Request(HttpMethod.Post, $"executions/{id}/finish", new
            {
                batch_id = batch, state, run.ExitCode, outputs = files, run.LogStats, error_code = error, run.RelayExcerpt
            }, sample: run.Sample);
        try { return await SendReport(run.State, run.ErrorCode, outputs); }
        catch (InvalidOperationException error) when (run.State == "success" &&
            error.Message is "VALIDATION_ERROR" or "STALE_SCOPE" or "SCOPE_DENIED")
        {
            return await SendReport("failed", "INVALID_OUTPUT", batch == null ? [] : outputs);
        }
    }

    private async Task Observe(string id, Func<bool> active, Func<RunSample?> latest, CancellationTokenSource stop, CancellationToken token)
    {
        try
        {
            using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(300));
            while (await timer.WaitForNextTickAsync(token))
            {
                if (!active()) continue;
                var data = await client.Request(HttpMethod.Get, $"executions/{id}", cancellation: token, sample: latest());
                if (data.GetProperty("state").GetString() != "running") { stop.Cancel(); break; }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception) { stop.Cancel(); }
    }

    private Window ShowMonitor(CancellationTokenSource stop)
    {
        var text = new TextBlock { Text = "실행 환경 확인 중…", Margin = new Thickness(0,0,0,14) };
        var button = new Button { Content = "실행 중지", Height = 32 };
        AutomationProperties.SetAutomationId(button, "StopRun");
        var window = new Window { Title = "ArkFlow · 분석 실행", Owner = owner, Width = 410, Height = 158,
            ResizeMode = ResizeMode.NoResize, ShowInTaskbar = false, WindowStartupLocation = WindowStartupLocation.CenterOwner,
            Content = new StackPanel { Margin = new Thickness(20), Children = { text, button } } };
        void Update(RunSample s) => owner.Dispatcher.InvokeAsync(() =>
            text.Text = $"{s.ElapsedMs/1000d:N1}초    CPU {s.CpuPercent:N1}%    최대 메모리 {s.PeakMemoryBytes / 1048576d:N1} MiB");
        Sampled += Update;
        button.Click += (_, _) => { button.IsEnabled = false; stop.Cancel(); };
        window.Closing += (_, e) => { if (window.Tag is null) { e.Cancel = true; stop.Cancel(); } };
        window.Closed += (_, _) => Sampled -= Update;
        window.Show();
        return window;
    }
}
