using Microsoft.Win32.SafeHandles;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace ArkFlow.Desktop;

internal sealed class SingleInstance : IDisposable
{
    private readonly Mutex _mutex;
    private readonly FileStream _ownership;
    private readonly string _pipe;
    private readonly CancellationTokenSource _stop = new();
    private Task? _listener;

    [DllImport("kernel32.dll")]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(uint pid);

    private SingleInstance(Mutex mutex, FileStream ownership, string pipe)
    {
        _mutex = mutex;
        _ownership = ownership;
        _pipe = pipe;
    }

    public static SingleInstance? Open(string root, bool replace = false)
    {
        using var identity = WindowsIdentity.GetCurrent();
        using var process = Process.GetCurrentProcess();
        string scope = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(root.ToUpperInvariant())));
        string pipe = $"{Program.AppId}.{identity.User!.Value}.{process.SessionId}.{scope}";
        var options = new NamedWaitHandleOptions { CurrentUserOnly = true, CurrentSessionOnly = true };
        var mutex = new Mutex(true, pipe, options, out bool created);
        if (!created)
        {
            mutex.Dispose();
            using var sender = new NamedPipeClientStream(".", pipe, PipeDirection.InOut,
                PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous, TokenImpersonationLevel.Identification);
            sender.Connect(3000);
            if (!GetNamedPipeServerProcessId(sender.SafePipeHandle, out var pid))
                throw new IOException();
            using var peer = Process.GetProcessById(checked((int)pid));
            if (!replace) AllowSetForegroundWindow(pid);
            using var deadline = new CancellationTokenSource(3000);
            byte request = replace ? (byte)2 : (byte)1;
            sender.WriteAsync(new byte[] { request }, deadline.Token).AsTask().GetAwaiter().GetResult();
            var ack = new byte[1];
            sender.ReadExactlyAsync(ack, deadline.Token).AsTask().GetAwaiter().GetResult();
            if (ack[0] != request)
                throw new IOException();
            if (!replace) return null;
            if (!peer.WaitForExit(20000)) throw new IOException("실행 중인 앱을 종료할 수 없습니다.");
            return Open(root);
        }

        try
        {
            if (File.Exists(Path.Combine(AppContext.BaseDirectory, ".updating")))
                throw new IOException();
            Directory.CreateDirectory(root);
            foreach (string path in new[] { root, Path.Combine(root, "Workspace"),
                     Path.Combine(root, "WebView2"), Path.Combine(root, ".instance") })
            {
                if ((Directory.Exists(path) || File.Exists(path)) &&
                    File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
                    throw new IOException();
            }
            var ownership = VerifiedPaths.OpenOwnership(root);
            return new SingleInstance(mutex, ownership, pipe);
        }
        catch
        {
            mutex.ReleaseMutex();
            mutex.Dispose();
            throw;
        }
    }

    public void Listen(Action activate, Action? close = null) => _listener = ServeAsync(activate, close, _stop.Token);

    private async Task ServeAsync(Action activate, Action? close, CancellationToken cancellation)
    {
        while (!cancellation.IsCancellationRequested)
        {
            try
            {
                using var pipe = new NamedPipeServerStream(_pipe, PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.CurrentUserOnly | PipeOptions.Asynchronous);
                await pipe.WaitForConnectionAsync(cancellation).ConfigureAwait(false);
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
                deadline.CancelAfter(1000);
                var request = new byte[1];
                await pipe.ReadExactlyAsync(request, deadline.Token).ConfigureAwait(false);
                if (request[0] == 1 || (request[0] == 2 && close != null))
                {
                    await pipe.WriteAsync(request, deadline.Token).ConfigureAwait(false);
                    (request[0] == 1 ? activate : close!)();
                }
            }
            catch (OperationCanceledException) { }
            catch (IOException) { }
        }
    }

    public void Dispose()
    {
        _stop.Cancel();
        _listener?.GetAwaiter().GetResult();
        _stop.Dispose();
        _ownership.Dispose();
        _mutex.ReleaseMutex();
        _mutex.Dispose();
    }
}
