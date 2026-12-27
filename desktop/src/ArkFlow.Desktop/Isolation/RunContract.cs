namespace ArkFlow.Desktop;

internal sealed record RunInput(string Id, string Kind, string Label, string Sha256, string Path);

internal sealed record ToolLaunch(string[] Arguments, bool BesideInput, string ConfigHash);

internal sealed record IsolatedRun(string ExecutionId, string EnvironmentRoot, string PythonExe,
    string StageRoot, string RecordRoot, IReadOnlyList<RunInput> Inputs, long MemoryBytes = 2L << 30,
    int CpuMs = 600_000, int WallMs = 600_000, long OutputBytes = 4294967296, int MaxFiles = 200, ToolLaunch? Tool = null);

internal sealed record RunSample(long ElapsedMs, double CpuPercent, long PeakMemoryBytes);

internal sealed record RunOutcome(string State, int? ExitCode, string? ErrorCode, RunSample Sample,
    object LogStats, object RelayExcerpt, int RemainingProcesses)
{
    public long CpuMs { get; init; }
    internal RunDiagnostic? Diagnostic { get; init; }
}
