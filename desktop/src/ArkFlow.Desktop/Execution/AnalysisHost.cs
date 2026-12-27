using System.IO;

namespace ArkFlow.Desktop;

internal sealed record AnalysisStatus(bool Installed, bool Legacy);

internal enum AnalysisState { Idle, Prewarming, Managing, Executing }

// ENV-01. 최초 준비에만 합류할 수 있고, 관리·실행은 대기열 없이 상호 배타적이다.
internal sealed class AnalysisHost(string root)
{
    private sealed class Operation(CancellationTokenSource cancellation, AnalysisState state)
    {
        public CancellationTokenSource Cancellation { get; } = cancellation;
        public AnalysisState State { get; } = state;
        public TaskCompletionSource<bool> Finished { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private Operation? _active;
    private int _prewarmStarted;
    public AnalysisState State => Volatile.Read(ref _active)?.State ?? AnalysisState.Idle;
    public bool Busy => State != AnalysisState.Idle;
    public bool Running => State == AnalysisState.Executing;

    public async Task StopAsync()
    {
        var current = Volatile.Read(ref _active);
        if (current == null) return;
        try { current.Cancellation.Cancel(); }
        catch (ObjectDisposedException) { /* 취소 직전에 소유자가 반환했다. */ }
        await current.Finished.Task;
    }

    public async Task PrewarmAsync(Func<CancellationToken, Task> install, CancellationToken token)
    {
        if (Interlocked.Exchange(ref _prewarmStarted, 1) != 0) return;
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        var lease = new Operation(stop, AnalysisState.Prewarming);
        if (Interlocked.CompareExchange(ref _active, lease, null) != null) return;
        try
        {
            stop.Token.ThrowIfCancellationRequested();
            await install(stop.Token);
        }
        catch (Exception)
        {
            // 예비 설치의 오류는 사용자 작업을 중단시키지 않는다. 실제 분석 시 재검사한다.
        }
        finally { Release(lease); }
    }

    public Task<T> RunAsync<T>(Func<CancellationToken, Task<T>> operation, CancellationToken token) =>
        ExclusiveAsync(operation, token, AnalysisState.Executing);

    public Task<AnalysisStatus> ManageAsync(string command, CancellationToken token) =>
        ExclusiveAsync(ct => Task.Run(() => ManageCore(command, ct), ct), token, AnalysisState.Managing);

    private async Task<T> ExclusiveAsync<T>(Func<CancellationToken, Task<T>> work, CancellationToken token,
        AnalysisState state)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        var lease = new Operation(stop, state);
        var current = Interlocked.CompareExchange(ref _active, lease, null);
        if (current is { State: AnalysisState.Prewarming })
        {
            // 종료로 준비가 취소됐다면 대기하던 승인도 무효다.
            if (!await current.Finished.Task.WaitAsync(token)) throw new OperationCanceledException(token);
            token.ThrowIfCancellationRequested();
            current = Interlocked.CompareExchange(ref _active, lease, null);
        }
        if (current != null) throw new InvalidOperationException("BUSY");
        try
        {
            stop.Token.ThrowIfCancellationRequested();
            return await work(stop.Token);
        }
        finally { Release(lease); }
    }

    private void Release(Operation lease)
    {
        Interlocked.Exchange(ref _active, null);
        lease.Finished.TrySetResult(!lease.Cancellation.IsCancellationRequested);
    }

    private async Task<AnalysisStatus> ManageCore(string command, CancellationToken token)
    {
        AnalysisRecovery.RequireComplete(root, token);
        var environment = new AnalysisEnvironment(root, Path.Combine(AppContext.BaseDirectory, "analysis-pack"));
        switch (command)
        {
            case "analysis_status":
                if (environment.NeedsInstallation())
                    return new(false, environment.HasLegacy());
                await environment.VerifyAsync(token);
                break;
            case "analysis_repair":
                await environment.RepairAsync(token);
                break;
            case "analysis_cleanup":
                await environment.CleanupLegacyAsync(token);
                break;
            default: throw new InvalidDataException();
        }
        token.ThrowIfCancellationRequested();
        return new(true, environment.HasLegacy());
    }
}
