using System.Diagnostics;

namespace ArkFlow.Desktop;

// HST-02. UI 스레드에서 한 번에 한 건만 등록한다. 디스패처가 바빠도 제한 시각을 넘길 수 없다.
internal sealed class CloseGate
{
    private TaskCompletionSource<bool>? _pending;
    private long _started;
    private TimeSpan _budget;
    private string? _id;

    public async Task<bool> AskAsync(Action<string> send, Action<string> cancelled, Func<bool> commit,
        TimeSpan? timeout = null)
    {
        if (_pending != null) return false;
        var signal = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending = signal;
        var id = _id = Guid.NewGuid().ToString("D");
        _started = Stopwatch.GetTimestamp();
        _budget = timeout ?? TimeSpan.FromSeconds(15);
        var accepted = false;
        try
        {
            send(id);
            if (await signal.Task.WaitAsync(_budget) && Stopwatch.GetElapsedTime(_started) <= _budget)
                accepted = commit();
            return accepted;
        }
        catch (TimeoutException) { return false; }
        finally
        {
            _pending = null;
            _id = null;
            if (!accepted) cancelled(id);
        }
    }

    internal bool Resolve(CloseResult result) =>
        _pending is { } signal && result.RequestId == _id && Stopwatch.GetElapsedTime(_started) <= _budget
        && signal.TrySetResult(result.CanClose);

    internal void Abort() => _pending?.TrySetResult(false);
}
