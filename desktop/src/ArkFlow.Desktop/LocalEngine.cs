using System.IO;
using System.Security.Cryptography;

namespace ArkFlow.Desktop;

internal sealed class LocalEngine : IAsyncDisposable
{
    private readonly WindowsJob _server;
    private readonly BootSession _handshake = new();
    private readonly Task _stderr;
    private Task? _stdout;
    private bool _closing;
    public event Action? Disconnected;
    public EngineClient Client { get; private set; } = null!;

    public LocalEngine(string directory, string root)
    {
        _server = WindowsJob.Start(directory, root);
        _stderr = Task.Run(() => _server.Error.CopyTo(Stream.Null));
    }

    private EngineAccess Authenticate()
    {
        _handshake.SendOnce(_server.Input);
        var bytes = new byte[4096];
        try
        {
            for (var index = 0; index < bytes.Length; index++)
            {
                var next = _server.Output.ReadByte();
                if (next < 0)
                    throw new EndOfStreamException();
                if (next == 10)
                    return _handshake.Verify(bytes.AsMemory(0, index));
                bytes[index] = (byte)next;
            }
            throw new InvalidDataException();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    public async Task<EngineAccess> ReadyAsync(CancellationToken cancellation)
    {
        var authentication = Task.Run(Authenticate);
        try
        {
            var access = await authentication.WaitAsync(TimeSpan.FromSeconds(60), cancellation);
            cancellation.ThrowIfCancellationRequested();
            Client = new EngineClient(access, _handshake);
            _stdout = MonitorControlAsync();
            return access;
        }
        catch
        {
            // 잘못된 증명이나 준비 시간 초과 시 재시도를 기다리지 않고 서버를 중단한다.
            _server.Stop();
            await ((Task)authentication).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            _handshake.Dispose();
            throw;
        }
    }

    private async Task MonitorControlAsync()
    {
        try
        {
            // 준비 응답 뒤 추가 출력이 있거나 제어 채널이 끊기면 연결을 폐기한다.
            await Task.Run(_server.Output.ReadByte);
        }
        catch (IOException) { }
        if (!_closing)
        {
            _server.Stop();
            Disconnected?.Invoke();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_closing)
            return;
        _closing = true;
        Client?.Dispose();
        _server.Input.Dispose();
        try
        {
            using var grace = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await _server.Child.WaitForExitAsync(grace.Token);
        }
        catch (OperationCanceledException) { }
        finally
        {
            _server.Stop();
            await _server.Child.WaitForExitAsync();
            try
            {
                await Task.WhenAll(_stderr, _stdout ?? Task.CompletedTask);
            }
            catch (IOException) { }
            finally
            {
                _handshake.Dispose();
                _server.Dispose();
            }
        }
    }
}
