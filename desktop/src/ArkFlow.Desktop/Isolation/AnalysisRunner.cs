using System.Diagnostics;
using System.IO;

namespace ArkFlow.Desktop;

internal static class AnalysisRunner
{
    private static readonly SemaphoreSlim Slot = new(1, 1);
    private static int _blocked;

    public static Task<RunOutcome> RunAsync(IsolatedRun run, Func<CancellationToken, Task<bool>> consume,
        CancellationToken cancellation, Action<RunSample>? onSample = null, Action<string>? onEvent = null) =>
        Task.Run(() => RunCoreAsync(run, consume, cancellation, onSample, onEvent));

    private static async Task<RunOutcome> RunCoreAsync(IsolatedRun run, Func<CancellationToken, Task<bool>> consume,
        CancellationToken cancellation, Action<RunSample>? onSample, Action<string>? onEvent)
    {
        var streams = new RunStreams();
        RunSample sample = new(0, 0, 0);
        int remaining = 0;
        long cpuMs = 0;
        int? exitCode = null;
        string? error = "ISOLATION_FAILED";
        RunDiagnostic? diagnostic = null;
        if (!Slot.Wait(0))
            return Outcome("BUSY");
        AnalysisIsolation? isolation = null;
        AnalysisJob? job = null;
        try
        {
            if (Volatile.Read(ref _blocked) != 0)
                return Outcome("RECOVERY_REQUIRED");
            cancellation.ThrowIfCancellationRequested();
            Validate(run);
            isolation = AnalysisIsolation.Create(run);
            job = AnalysisJob.Prepare(run, isolation.Package);
            if (run.Tool != null) streams.DrainPrivate(job);
            else streams.Start(job, run.RecordRoot, onEvent);
            cancellation.ThrowIfCancellationRequested();
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            deadline.CancelAfter(TimeSpan.FromSeconds(30));
            // 네이티브 승인 이후의 최초 소비 영수증만 일시 중지한 프로세스를 재개한다.
            if (!await consume(deadline.Token).WaitAsync(deadline.Token))
                error = "STALE_SCOPE";
            else
            {
                cancellation.ThrowIfCancellationRequested();
                job.Resume();
                (sample, exitCode, error) = Watch(run, job, cancellation, onSample);
                onSample?.Invoke(sample);
            }
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            error = "STOPPED";
        }
        catch (Exception failure)
        {
            diagnostic = RunDiagnostic.Describe(failure, RunPhase.Run);
            error = "ISOLATION_FAILED";
        }
        finally
        {
            try
            {
                if (job is not null)
                {
                    try
                    {
                        job.Stop();
                        var accounting = job.Measure();
                        remaining = accounting.Active;
                        cpuMs = (accounting.CpuTicks + TimeSpan.TicksPerMillisecond - 1) / TimeSpan.TicksPerMillisecond;
                        await streams.DrainAsync();
                        if (streams.Incomplete || remaining != 0)
                            error = "RECOVERY_REQUIRED";
                    }
                    finally { job.Dispose(); }
                }
                if (error != "RECOVERY_REQUIRED")
                {
                    isolation?.Dispose();
                    if (File.Exists(Path.Combine(run.RecordRoot, AnalysisIsolation.FileName)))
                        error = "RECOVERY_REQUIRED";
                }
                else
                    isolation?.Preserve();
            }
            catch (Exception)
            {
                isolation?.Preserve();
                remaining = -1;
                error = "RECOVERY_REQUIRED";
            }
            finally
            {
                if (error == "RECOVERY_REQUIRED")
                    Interlocked.Exchange(ref _blocked, 1);
                Slot.Release();
            }
        }
        return Outcome(error);

        RunOutcome Outcome(string? code)
        {
            string state = code switch { null => "success", "STOPPED" => "stopped", _ => "failed" };
            return new(state, exitCode, code, sample, streams.LogStats,
                streams.RelayExcerpt(state, exitCode, code), remaining) { CpuMs = cpuMs, Diagnostic = diagnostic };
        }
    }

    internal static void Validate(IsolatedRun run)
    {
        if (run.MemoryBytes <= 0 || run.MemoryBytes > (run.Tool == null ? 2L << 30 : 1L << 30) ||
            run.CpuMs <= 0 || run.CpuMs > (run.Tool == null ? 600_000 : 60_000) ||
            run.WallMs is <= 0 or > 600_000 || run.OutputBytes is <= 0 or > 4294967296 ||
            run.MaxFiles is <= 0 or > 200 || run.Inputs.Count > 20 ||
            (run.Tool == null
                ? run.PythonExe != Path.Combine(run.EnvironmentRoot, "python.exe")
                : run.MaxFiles != 1 || run.OutputBytes > 1073741824 || run.Inputs.Count != 1 ||
                  Path.GetDirectoryName(run.PythonExe) != run.EnvironmentRoot ||
                  !run.PythonExe.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
                  Path.GetDirectoryName(run.EnvironmentRoot) != run.StageRoot))
            throw new InvalidDataException();
        foreach (string location in new[] { run.EnvironmentRoot, run.PythonExe, run.StageRoot, run.RecordRoot })
            if (!Path.IsPathFullyQualified(location) || location != Path.GetFullPath(location) ||
                location.Contains('"') || location.StartsWith(@"\\", StringComparison.Ordinal))
                throw new InvalidDataException();

        string input = Path.Combine(run.StageRoot, "input") + Path.DirectorySeparatorChar;
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in run.Inputs)
        {
            if (item.Path != Path.GetFullPath(item.Path) || !item.Path.StartsWith(input, StringComparison.Ordinal) ||
                !ids.Add(item.Id) || item.Sha256.Length != 64 || item.Kind is not ("file" or "folder" or "table") ||
                (item.Kind == "table" && Path.GetFileName(item.Path) != item.Id + ".json") ||
                (item.Kind == "folder" ? !Directory.Exists(item.Path) : !File.Exists(item.Path)))
                throw new InvalidDataException();
        }
    }

    private static (RunSample Sample, int? ExitCode, string? ErrorCode) Watch(IsolatedRun run,
        AnalysisJob job, CancellationToken cancellation, Action<RunSample>? onSample)
    {
        var timer = Stopwatch.StartNew();
        long lastWall = 0, lastCpu = 0, nextScan = 0;
        RunSample sample = new(0, 0, 0);
        while (true)
        {
            bool ended = job.Wait(15);
            var (cpu, peak, _) = job.Measure();
            long elapsed = timer.ElapsedMilliseconds;
            double rate = 100.0 * (cpu - lastCpu) /
                (Math.Max(1, elapsed - lastWall) * TimeSpan.TicksPerMillisecond * Environment.ProcessorCount);
            sample = new(elapsed, Math.Clamp(rate, 0, 100), Math.Max(peak, sample.PeakMemoryBytes));
            if (cancellation.IsCancellationRequested)
                return (sample, null, "STOPPED");
            if (run.Tool != null && !ended && job.HasWindow())
                return (sample, null, "PROCESS_ERROR");
            if (job.ReachedLimit() || elapsed > run.WallMs ||
                cpu > run.CpuMs * TimeSpan.TicksPerMillisecond || peak > run.MemoryBytes)
                return (sample, null, "LIMIT");
            if (ended || elapsed >= nextScan)
            {
                if (!WithinStorage(run))
                    return (sample, null, "LIMIT");
                nextScan = elapsed + 100;
            }
            if (ended)
            {
                int code = job.ExitCode();
                return (sample, code, code == 0 ? null : "PROCESS_ERROR");
            }
            if (elapsed - lastWall >= 200)
            {
                onSample?.Invoke(sample);
                lastWall = elapsed;
                lastCpu = cpu;
            }
        }
    }

    private static bool WithinStorage(IsolatedRun run)
    {
        int files = 0, nodes = 0;
        long bytes = 0;
        if (new DriveInfo(Path.GetPathRoot(run.StageRoot)!).AvailableFreeSpace < 5_000_000_000)
            throw RunDiagnostic.LowSpace(RunPhase.Run).Mark(new IOException("분석 중 여유 공간이 부족합니다."));
        foreach (string name in run.Tool is { BesideInput: true }
            ? new[] { "output", "temp", "work", "input" } : new[] { "output", "temp", "work" })
        {
            var pending = new Stack<DirectoryInfo>();
            pending.Push(new DirectoryInfo(Path.Combine(run.StageRoot, name)));
            while (pending.TryPop(out var directory))
            {
                if (directory.Attributes.HasFlag(FileAttributes.ReparsePoint))
                    return false;
                try
                {
                    foreach (var entry in directory.EnumerateFileSystemInfos())
                    {
                        if (++nodes > 4096 || entry.Attributes.HasFlag(FileAttributes.ReparsePoint))
                            return false;
                        if (entry is DirectoryInfo child)
                            pending.Push(child);
                        else if (entry is FileInfo file)
                        {
                            if (name == "input" && file.FullName == run.Inputs[0].Path) continue;
                            bytes = checked(bytes + file.Length);
                            if (bytes > run.OutputBytes || (name == "output" || run.Tool != null && name != "temp") && ++files > run.MaxFiles)
                                return false;
                        }
                    }
                }
                catch (DirectoryNotFoundException) when (directory.Parent?.FullName != run.StageRoot) { }
            }
        }
        return true;
    }
}
