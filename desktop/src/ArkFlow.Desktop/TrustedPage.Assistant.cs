using System.Diagnostics;
using System.Net.Http;
using System.Text.Json;
using System.Windows.Threading;

namespace ArkFlow.Desktop;

internal sealed partial class TrustedPage
{
    private string? _runningId;

    private async Task ManageAnalysisAsync(BridgeSession session, BridgeRequest request)
    {
        using var stop = new CancellationTokenSource();
        _cancel = stop;
        try
        {
            var status = await runs.ManageAsync(request.Command, stop.Token);
            Send(session, new { request_id = request.RequestId, ok = true,
                result = new { installed = status.Installed, legacy = status.Legacy } });
        }
        catch (OperationCanceledException) { Reject(session, request, "CANCELLED"); }
        catch (InvalidOperationException error) when (error.Message == "BUSY")
        {
            Reject(session, request, "BUSY");
        }
        catch (Exception error)
        {
            Send(session, ReviewFailure(request.RequestId, RunDiagnostic.Describe(error, RunPhase.InspectTree)));
        }
        finally { _cancel = null; }
    }

    // BRG-01 · ISO-01. 웹은 불투명한 제안 식별자와 세대만 지정할 수 있다.
    private async Task ReviewAsync(BridgeSession session, BridgeRequest request, ReviewRequest review)
    {
        using var stop = new CancellationTokenSource();
        _cancel = stop;
        var pulse = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(200) };
        var display = new ExecutionDisplay();
        long lastSent = 0;
        void Notify()
        {
            if (_runningId is { } id && !stop.IsCancellationRequested)
            {
                Send(session, session.Notification("execution_progress", display.Read(review.ProposalId, id)));
                lastSent = Stopwatch.GetTimestamp();
            }
        }
        void Preparing(string phase)
        {
            if (!stop.IsCancellationRequested && !_preparing && _runningId == null)
                Send(session, session.Notification("execution_progress", ExecutionDisplay.Preparation(review.ProposalId, phase)));
        }
        void Approved(string executionId)
        {
            if (stop.IsCancellationRequested || _preparing || !Current(session)) return;
            _runningId = executionId;
            Notify();
            pulse.Start();
        }
        pulse.Tick += (_, _) => Notify();
        try
        {
            await Task.Yield();
            if (!Current(session) || _preparing) return;
            var proposal = await client.Request(HttpMethod.Get, $"proposals/{review.ProposalId}",
                cancellation: stop.Token);
            var execution = ResolveReview(review, proposal);
            stop.Token.ThrowIfCancellationRequested();
            if (!Current(session) || _preparing || runs.Exclusive) throw new InvalidOperationException("BUSY");
            runs.Preparing += Preparing;
            runs.Approved += Approved;
            runs.Progress += display.Batch;
            runs.Sampled += display.Measure;
            runs.EventReceived += display.Sdk;
            var result = await runs.RunAsync(execution, stop.Token);
            pulse.Stop();
            // 다음 표시 주기 전에 끝난 작업의 마지막 SDK 완료율을 실행 영수증보다 먼저 전달한다.
            if (display.CompletionPending && _runningId != null)
            {
                TimeSpan remaining = pulse.Interval - Stopwatch.GetElapsedTime(lastSent);
                if (remaining > TimeSpan.Zero) await Task.Delay(remaining);
                if (Current(session)) Notify();
            }
            Send(session, ReviewResponse(request.RequestId, result));
        }
        catch (Exception error)
        {
            if (error is OperationCanceledException)
                Reject(session, request, "CANCELLED");
            else if (error is InvalidOperationException { Message: "BUSY" or "EXPIRED" or "STALE_SCOPE" or
                "NOT_READY" or "QUOTA_EXCEEDED" or "TOO_LARGE" or "SCOPE_DENIED" })
                Reject(session, request, error.Message);
            else
                Send(session, ReviewFailure(request.RequestId, RunDiagnostic.Describe(error, RunPhase.Stage)));
        }
        finally
        {
            pulse.Stop();
            runs.Preparing -= Preparing;
            runs.Approved -= Approved;
            runs.Progress -= display.Batch;
            runs.Sampled -= display.Measure;
            runs.EventReceived -= display.Sdk;
            _runningId = null;
            _cancel = null;
        }
    }

    private static object ReviewFailure(string requestId, RunDiagnostic failure) =>
        new { request_id = requestId, ok = false,
            error = new { code = failure.Code, stage = failure.Stage, diagnostic = failure.Text } };

    internal static object ReviewResponse(string requestId, RunResult result)
    {
        if (result.Receipt == null && result.State != "rejected")
        {
            if (result.Outcome?.ErrorCode is "BUSY" or "STALE_SCOPE" or "STOPPED")
                return new { request_id = requestId, ok = false, error = new { code = result.Outcome.ErrorCode } };
            return ReviewFailure(requestId, RunDiagnostic.ForRun(result.Outcome));
        }
        var stderrTail = TruncatedError(result.Outcome);
        // 서버가 확정한 실패도 실행 기록과 후속 대화가 필요하므로 영수증은 유지한다.
        if (result.State == "failed")
        {
            var failure = RunDiagnostic.ForRun(result.Outcome);
            return new { request_id = requestId, ok = true, result = new { execution_id = result.ExecutionId,
                state = result.State, code = failure.Code, stage = failure.Stage, diagnostic = failure.Text,
                stderr_tail = stderrTail } };
        }
        return new { request_id = requestId, ok = true,
            result = new { execution_id = result.ExecutionId, state = result.State, stderr_tail = stderrTail } };
    }

    // 진단 문자열에는 원문을 섞지 않는다. 디스크 상한으로 누락된 경우에만 로그 보조 정보로 보낸다.
    private static string? TruncatedError(RunOutcome? run)
    {
        if (run == null ||
            !JsonSerializer.SerializeToElement(run.LogStats).TryGetProperty("stderr", out var stats) ||
            !stats.TryGetProperty("total_bytes", out var total) || total.GetInt64() <= 4L * 1024 * 1024 ||
            !JsonSerializer.SerializeToElement(run.RelayExcerpt).TryGetProperty("stderr", out var excerpt) ||
            excerpt.GetString() is not { Length: > 0 } text) return null;
        int start = Math.Max(0, text.Length - 1024);
        if (char.IsLowSurrogate(text[start])) ++start;
        return text[start..];
    }

    internal static ExecutionRequest ResolveReview(ReviewRequest request, JsonElement proposal)
    {
        string Value(string key) => proposal.GetProperty(key).GetString() ?? throw new JsonException();
        var conversation = Value("conversation_id");
        if (!BridgeSession.IsId(conversation) || Value("proposal_id") != request.ProposalId ||
            proposal.GetProperty("generation").GetInt32() != request.Generation ||
            Value("state") != "pending_approval" || Value("kind") is not ("run_python" or "run_local_tool"))
            throw new InvalidOperationException("STALE_SCOPE");
        var inputs = proposal.GetProperty("inputs").Deserialize<string[]>() ?? throw new JsonException();
        if (Value("kind") == "run_local_tool")
        {
            string? Optional(string name) => proposal.TryGetProperty(name, out var value) ? value.GetString() : null;
            return new(null, conversation, request.ProposalId, request.Generation, null, inputs, "run_local_tool",
                Value("tool_id"), Value("config_sha256"), Optional("selection_ref"), Optional("batch_id"));
        }
        return new(null, conversation, request.ProposalId, request.Generation, Value("code_sha256"), inputs);
    }
}

// 실제 자원 측정과 비신뢰 SDK 알림은 섞지 않는다. 표시 지연 시 최신 값만 전달한다.
internal sealed class ExecutionDisplay
{
    private readonly Lock _gate = new();
    private RunSample _sample = new(0, 0, 0);
    private string? _stage;
    private double? _current, _total;
    private object? _metric;
    private bool _completionPending;
    public bool CompletionPending { get { lock (_gate) return _completionPending; } }

    private BatchProgress? _batch;
    public void Batch(BatchProgress progress)
    {
        lock (_gate)
        {
            _batch = progress;
            _stage = $"{progress.Current}/{progress.Total} 변환 · 완료 {progress.Completed} · 실패 {progress.Failed} · 남음 {progress.Remaining} · {progress.OutputBytes:N0} B";
            _current = progress.Completed;
            _total = progress.Total;
        }
    }

    public void Measure(RunSample sample) { lock (_gate) _sample = sample; }

    public void Sdk(string line)
    {
        // RunStreams.ValidEvent를 통과한 전용 파이프 메시지만 전달된다.
        using var parsed = JsonDocument.Parse(line);
        var item = parsed.RootElement;
        lock (_gate)
        {
            switch (item.GetProperty("type").GetString())
            {
                case "stage": _stage = item.GetProperty("text").GetString(); break;
                case "progress":
                    _current = item.GetProperty("current").GetDouble();
                    _total = item.GetProperty("total").GetDouble();
                    _completionPending = _current == _total;
                    break;
                case "metric":
                    _metric = new { name = item.GetProperty("name").GetString(),
                        value = item.GetProperty("value").GetDouble() };
                    break;
            }
        }
    }

    public static object Preparation(string proposalId, string phase) =>
        new { proposal_id = proposalId, phase };

    public object Read(string proposalId, string executionId)
    {
        lock (_gate)
        {
            _completionPending = false;
            return new { proposal_id = proposalId, execution_id = executionId, phase = "running",
                elapsed_ms = _sample.ElapsedMs, cpu_percent = _sample.CpuPercent,
                peak_memory_bytes = _sample.PeakMemoryBytes,
                stage = _stage, current = _current, total = _total, metric = _metric, completed = _batch?.Completed,
                remaining = _batch?.Remaining, failed = _batch?.Failed, output_bytes = _batch?.OutputBytes };
        }
    }
}
