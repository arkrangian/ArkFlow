using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

// ISO-02. 서버 Job과 공유하지 않는, 일시 중지 상태로만 만들 수 있는 분석 전용 Job.
internal sealed class AnalysisJob : IDisposable
{
    private const uint JobTime = 0x4, ActiveLimit = 0x8, JobMemory = 0x200, KillOnClose = 0x2000;
    private const uint Suspended = 4, UnicodeBlock = 0x400, ExtendedStartup = 0x80000, NoWindow = 0x8000000;
    private const int HandleList = 0x20002, SecurityCapabilities = 0x20009, JobList = 0x2000D;
    private const int JobAccounting = 1, CompletionInfo = 7, ExtendedInfo = 9;

    private readonly SafeFileHandle _job = CreateJobObjectW(0, null);
    private readonly SafeFileHandle _notifications = CreateIoCompletionPort(-1, 0, 0, 1);
    private readonly AnonymousPipeServerStream _input = new(PipeDirection.Out, HandleInheritability.Inheritable);
    public AnonymousPipeServerStream Output { get; } = new(PipeDirection.In, HandleInheritability.Inheritable);
    public AnonymousPipeServerStream Error { get; } = new(PipeDirection.In, HandleInheritability.Inheritable);
    public AnonymousPipeServerStream Events { get; } = new(PipeDirection.In, HandleInheritability.Inheritable);
    private ProcessInfo _process;

    public static AnalysisJob Prepare(IsolatedRun run, SecurityIdentifier sid)
    {
        var job = new AnalysisJob();
        try
        {
            job.SetLimits(run);
            job.Launch(run, sid);
            job.InspectIdentity(sid);
            return job;
        }
        catch
        {
            job.Dispose();
            throw;
        }
    }

    private void SetLimits(IsolatedRun run)
    {
        Require(!_job.IsInvalid && !_notifications.IsInvalid);
        var completion = new CompletionPort { Key = 1, Port = _notifications.DangerousGetHandle() };
        Require(SetCompletion(_job, CompletionInfo, ref completion, Marshal.SizeOf<CompletionPort>()));
        var settings = new ExtendedLimits
        {
            Basic = new()
            {
                LimitFlags = KillOnClose | ActiveLimit | JobMemory | JobTime,
                ActiveProcessLimit = 1,
                JobTime = checked(run.CpuMs * TimeSpan.TicksPerMillisecond)
            },
            JobMemory = checked((nuint)run.MemoryBytes)
        };
        Require(SetLimitsNative(_job, ExtendedInfo, ref settings, Marshal.SizeOf<ExtendedLimits>()));
    }

    private void Launch(IsolatedRun run, SecurityIdentifier sid)
    {
        nint[] inherit = [_input.ClientSafePipeHandle.DangerousGetHandle(),
            Output.ClientSafePipeHandle.DangerousGetHandle(), Error.ClientSafePipeHandle.DangerousGetHandle(),
            Events.ClientSafePipeHandle.DangerousGetHandle()];
        if (run.Tool != null) inherit = inherit[..3];
        byte[] sidData = new byte[sid.BinaryLength];
        sid.GetBinaryForm(sidData, 0);
        var securitySid = GCHandle.Alloc(sidData, GCHandleType.Pinned);
        var handles = GCHandle.Alloc(inherit, GCHandleType.Pinned);
        var jobList = GCHandle.Alloc(new[] { _job.DangerousGetHandle() }, GCHandleType.Pinned);
        var capabilities = GCHandle.Alloc(new Capabilities { Sid = securitySid.AddrOfPinnedObject() },
            GCHandleType.Pinned);
        nint attributes = 0;
        bool initialized = false;
        try
        {
            nuint size = 0;
            InitializeProcThreadAttributeList(0, 3, 0, ref size);
            Require(size > 0);
            attributes = Marshal.AllocHGlobal(checked((int)size));
            Require(InitializeProcThreadAttributeList(attributes, 3, 0, ref size));
            initialized = true;
            SetAttribute(HandleList, handles, IntPtr.Size * inherit.Length);
            SetAttribute(SecurityCapabilities, capabilities, Marshal.SizeOf<Capabilities>());
            // 생성과 Job 배정을 하나의 시스템 호출로 수행해 호스트 비정상 종료 틈을 없앤다.
            SetAttribute(JobList, jobList, IntPtr.Size);

            var startup = new Startup
            {
                Size = Marshal.SizeOf<Startup>(), Flags = 0x100,
                Input = inherit[0], Output = inherit[1], Error = inherit[2], Attributes = attributes
            };
            string script = Path.Combine(run.StageRoot, "script.py");
            var command = run.Tool is { } tool
                ? new StringBuilder(string.Join(' ', tool.Arguments.Prepend(run.PythonExe).Select(ToolCommand.Quote)))
                : new StringBuilder($"\"{run.PythonExe}\" -I -B -u -X utf8 \"{script}\"");
            Require(CreateProcessW(run.PythonExe, command, 0, 0, true,
                Suspended | ExtendedStartup | UnicodeBlock | NoWindow,
                MakeEnvironment(run, run.Tool == null ? inherit[3] : 0), Path.Combine(run.StageRoot, "work"), ref startup, out _process));
            _input.DisposeLocalCopyOfClientHandle();
            Output.DisposeLocalCopyOfClientHandle();
            Error.DisposeLocalCopyOfClientHandle();
            Events.DisposeLocalCopyOfClientHandle();
            _input.Dispose();
        }
        finally
        {
            if (initialized)
                DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            capabilities.Free();
            jobList.Free();
            handles.Free();
            securitySid.Free();
        }

        void SetAttribute(nuint attribute, GCHandle value, int length) =>
            Require(UpdateProcThreadAttribute(attributes, 0, attribute, value.AddrOfPinnedObject(), (nuint)length, 0, 0));
    }

    private static byte[] MakeEnvironment(IsolatedRun run, nint pipe)
    {
        var variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            ["PATH"] = run.EnvironmentRoot + ";" + Environment.SystemDirectory,
            ["LOCALAPPDATA"] = Path.Combine(run.StageRoot, "temp"),
            ["TEMP"] = Path.Combine(run.StageRoot, "temp"),
            ["TMP"] = Path.Combine(run.StageRoot, "temp"),
            ["OPENBLAS_NUM_THREADS"] = "1",
            ["OMP_NUM_THREADS"] = "1",
            ["ARKFLOW_EVENT_HANDLE"] = pipe.ToString(System.Globalization.CultureInfo.InvariantCulture),
            ["ARKFLOW_OUTPUT_DIR"] = Path.Combine(run.StageRoot, "output"),
            ["ARKFLOW_INPUTS_JSON"] = JsonSerializer.Serialize(run.Inputs.Select(item =>
                new { id = item.Id, kind = item.Kind, label = item.Label, sha256 = item.Sha256, path = item.Path }))
        };
        // 격리 환경에서 운영체제가 TEMP와 TMP를 다시 지정해도 Python은 전용 임시 폴더를 우선한다.
        if (run.Tool == null)
            variables["TMPDIR"] = Path.Combine(run.StageRoot, "temp");
        if (run.Tool != null)
        {
            variables.Remove("ARKFLOW_EVENT_HANDLE");
            variables.Remove("ARKFLOW_OUTPUT_DIR");
            variables.Remove("ARKFLOW_INPUTS_JSON");
            variables["PATH"] = Environment.SystemDirectory;
        }
        return Encoding.Unicode.GetBytes(string.Join('\0', variables.Select(item => $"{item.Key}={item.Value}")) + "\0\0");
    }

    private void InspectIdentity(SecurityIdentifier expected)
    {
        Require(IsProcessInJob(_process.Process, _job, out bool contained) && contained);
        Require(OpenProcessToken(_process.Process, 8, out var token));
        using (token)
        {
            var buffer = Marshal.AllocHGlobal(1024);
            try
            {
                // 실제 주 토큰이 지정한 컨테이너이고 네트워크 등을 허용하는 capability가 없는지 확인한다.
                Require(GetTokenInformation(token, 29, buffer, 1024, out _) && Marshal.ReadInt32(buffer) == 1);
                Require(GetTokenInformation(token, 30, buffer, 1024, out _) && Marshal.ReadInt32(buffer) == 0);
                Require(GetTokenInformation(token, 31, buffer, 1024, out _));
                var package = Marshal.ReadIntPtr(buffer);
                Require(package != 0 && new SecurityIdentifier(package).Equals(expected));
                Require(Measure().Active == 1);
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
    }

    public void Resume() => Require(ResumeThread(_process.Thread) == 1);

    public bool Wait(uint milliseconds)
    {
        uint status = WaitForSingleObject(_process.Process, milliseconds);
        Require(status is 0 or 258);
        return status == 0;
    }

    public int ExitCode()
    {
        Require(GetExitCodeProcess(_process.Process, out var code));
        return code;
    }

    private delegate bool EnumCallback(nint window, nint data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumCallback callback, nint data);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(nint window, out int processId);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(nint window);

    public bool HasWindow() => !EnumWindows((window, _) =>
    {
        GetWindowThreadProcessId(window, out var owner);
        return owner != _process.ProcessId || !IsWindowVisible(window);
    }, 0);

    public bool ReachedLimit()
    {
        while (GetQueuedCompletionStatus(_notifications, out uint reason, out _, out _, 0))
        {
            // CPU·메모리 한도만 실패 사유다. 자식 생성 시도는 Job 자체가 거절한다.
            if (reason is 1 or 2 or 9 or 10)
                return true;
        }
        Require(Marshal.GetLastWin32Error() == 258);
        return false;
    }

    public (long CpuTicks, long PeakBytes, int Active) Measure()
    {
        Require(QueryAccounting(_job, JobAccounting, out var info, Marshal.SizeOf<Accounting>(), 0));
        Require(QueryLimits(_job, ExtendedInfo, out var limits, Marshal.SizeOf<ExtendedLimits>(), 0));
        return (info.UserTime + info.KernelTime, (long)limits.PeakJobMemory, checked((int)info.Active));
    }

    public void Stop()
    {
        if (_process.Process == 0)
            return;
        if (!Wait(0))
        {
            if (!TerminateJobObject(_job, 1) && !Wait(0))
                throw new Win32Exception();
            Require(Wait(2000));
        }
        Require(SpinWait.SpinUntil(() => Measure().Active == 0, 2000));
    }

    public void Dispose()
    {
        try
        {
            if (_process.Process != 0)
            {
                TerminateJobObject(_job, 1);
                WaitForSingleObject(_process.Process, 2000);
                CloseHandle(_process.Thread);
                CloseHandle(_process.Process);
                _process = default;
            }
        }
        finally
        {
            _job.Dispose();
            _notifications.Dispose();
            _input.Dispose();
            Output.Dispose();
            Error.Dispose();
            Events.Dispose();
        }
    }

    private static void Require(bool valid)
    {
        if (!valid)
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Capabilities
    {
        public nint Sid, CapabilityList;
        public uint Count, Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CompletionPort { public nint Key, Port; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUser, PeriodKernel;
        public uint Faults, Total, Active, Terminated;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public int Size;
        public nint Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, FillAttribute;
        public uint Flags;
        public short Show, ReservedSize;
        public nint Reserved2, Input, Output, Error, Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public nint Process, Thread;
        public int ProcessId, ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public nuint MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(nint attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateIoCompletionPort(nint file, nint existing, nint key, uint count);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetQueuedCompletionStatus(SafeFileHandle port, out uint bytes,
        out nint key, out nint overlapped, uint timeout);
    [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)]
    private static extern bool SetLimitsNative(SafeFileHandle job, int type, ref ExtendedLimits value, int size);
    [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)]
    private static extern bool SetCompletion(SafeFileHandle job, int type, ref CompletionPort value, int size);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    private static extern bool QueryAccounting(SafeFileHandle job, int type, out Accounting value, int size, nint length);
    [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)]
    private static extern bool QueryLimits(SafeFileHandle job, int type, out ExtendedLimits value, int size, nint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(nint process, SafeFileHandle job, out bool contained);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(nint list, int count, int flags, ref nuint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(nint list, uint flags, nuint key, nint value,
        nuint size, nint previous, nint returnSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(nint list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, nint processAttributes,
        nint threadAttributes, bool inheritHandles, uint flags, [In] byte[] environment, string currentDirectory,
        ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(nint thread);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(nint handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(nint handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(nint handle, out int code);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(nint process, int access, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int type,
        nint output, int size, out int length);
}
