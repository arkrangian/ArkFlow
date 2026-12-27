using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;

namespace ArkFlow.Desktop;

// HST-01. 서버에 표준 스트림의 자식 끝 세 개만 명시적으로 상속한다.
internal sealed class WindowsJob : IDisposable
{
    private readonly SafeFileHandle _job;
    internal AnonymousPipeServerStream Input { get; }
    internal AnonymousPipeServerStream Output { get; }
    internal AnonymousPipeServerStream Error { get; }
    internal Process Child { get; }

    private WindowsJob(SafeFileHandle job, Process child, AnonymousPipeServerStream input,
        AnonymousPipeServerStream output, AnonymousPipeServerStream error)
    {
        _job = job;
        Child = child;
        Input = input;
        Output = output;
        Error = error;
    }

    public static WindowsJob Start(string directory, string root, bool backupOnly = false, bool csv = false)
    {
        var executable = Path.Combine(directory, "runtime", "python.exe");
        if (csv && backupOnly) throw new ArgumentException();
        var module = csv ? "server.tools.csv_export" : backupOnly ? "server.backup" : "server";
#if ISOLATION_ACCEPTANCE
        if (!csv && !backupOnly && Trial.Case(root) is { Length: > 0 }) module = "server.acceptance";
#endif
        var arguments = new StringBuilder($"\"{executable}\" -I -B -m {module} --data-root \"{root}\"");
        var job = CreateJobObjectW(0, null);
        if (job.IsInvalid)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        AnonymousPipeServerStream? input = null;
        AnonymousPipeServerStream? output = null;
        AnonymousPipeServerStream? error = null;
        try
        {
            var limits = new ExtendedLimits { Basic = new() { LimitFlags = KillOnJobClose } };
            Ensure(SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                ref limits, Marshal.SizeOf<ExtendedLimits>()));

            input = new(PipeDirection.Out, HandleInheritability.Inheritable);
            output = new(PipeDirection.In, HandleInheritability.Inheritable);
            error = new(PipeDirection.In, HandleInheritability.Inheritable);

            var handles = new[] { input.ClientSafePipeHandle.DangerousGetHandle(),
                output.ClientSafePipeHandle.DangerousGetHandle(), error.ClientSafePipeHandle.DangerousGetHandle() };

            var child = StartSuspended(executable, arguments, directory, handles);
            try
            {
                input.DisposeLocalCopyOfClientHandle();
                output.DisposeLocalCopyOfClientHandle();
                error.DisposeLocalCopyOfClientHandle();
                Ensure(AssignProcessToJobObject(job, child.Process));
                var process = Process.GetProcessById(child.ProcessId);
                try
                {
                    // 빠르게 끝나는 백업 도우미도 종료 코드를 확인할 수 있도록 재개 전에 핸들을 연다.
                    _ = process.Handle;
                    if (ResumeThread(child.Thread) != 1)
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                }
                catch
                {
                    process.Dispose();
                    throw;
                }
                return new WindowsJob(job, process, input, output, error);
            }
            catch
            {
                TerminateProcess(child.Process, 1);
                throw;
            }
            finally
            {
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
            }
        }
        catch
        {
            job.Dispose();
            input?.Dispose();
            output?.Dispose();
            error?.Dispose();
            throw;
        }
    }

    private static ProcessInfo StartSuspended(string executable, StringBuilder arguments, string directory,
        IntPtr[] handles)
    {
        nuint size = 0;
        InitializeProcThreadAttributeList(0, 1, 0, ref size);
        if (size == 0)
            throw new Win32Exception(Marshal.GetLastWin32Error());

        var attributes = Marshal.AllocHGlobal(checked((int)size));
        bool initialized = false;
        var pinned = GCHandle.Alloc(handles, GCHandleType.Pinned);
        try
        {
            Ensure(InitializeProcThreadAttributeList(attributes, 1, 0, ref size));
            initialized = true;
            Ensure(UpdateProcThreadAttribute(attributes, 0, AttributeHandleList, pinned.AddrOfPinnedObject(),
                (nuint)(handles.Length * IntPtr.Size), 0, 0));
            var info = new StartupInfoEx
            {
                Size = Marshal.SizeOf<StartupInfoEx>(),
                Flags = UseStdHandles,
                StandardInput = handles[0],
                StandardOutput = handles[1],
                StandardError = handles[2],
                Attributes = attributes
            };
            Ensure(CreateProcessW(executable, arguments, 0, 0, true,
                CreateSuspended | ExtendedStartupInfoPresent | CreateNoWindow, 0, directory, ref info, out var child));
            return child;
        }
        finally
        {
            if (initialized)
                DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            pinned.Free();
        }
    }

    public void Stop() => _job.Dispose();

    public void Dispose()
    {
        Stop();
        Child.Dispose();
        Input.Dispose();
        Output.Dispose();
        Error.Dispose();
    }

    private static void Ensure(bool ok)
    {
        if (!ok)
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    private const int JobObjectExtendedLimitInformation = 9;
    private const uint KillOnJobClose = 0x2000;
    private const uint CreateSuspended = 0x4;
    private const uint ExtendedStartupInfoPresent = 0x80000;
    private const uint CreateNoWindow = 0x08000000;
    private const uint UseStdHandles = 0x100;
    private const int AttributeHandleList = 0x20002;

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public int Size;
        public nint Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, FillAttribute;
        public uint Flags;
        public short Show, ReservedSize;
        public nint Reserved2, StandardInput, StandardOutput, StandardError, Attributes;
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
    private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass,
        ref ExtendedLimits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, nint process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(nint list, int count, int flags, ref nuint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(nint list, int flags, nuint attribute,
        nint value, nuint size, nint previous, nint returnSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(nint list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, nint processAttributes,
        nint threadAttributes, bool inheritHandles, uint flags, nint environment, string currentDirectory,
        ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(nint thread);
    [DllImport("kernel32.dll")]
    private static extern bool TerminateProcess(nint process, uint code);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(nint handle);
}
