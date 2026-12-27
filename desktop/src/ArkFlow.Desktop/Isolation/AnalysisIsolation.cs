using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ArkFlow.Desktop;

// 원문 경로와 권한 토큰을 상태 기록에 남기지 않는다.
internal sealed record IsolationJournal(string Owner, string Execution, string Project, string EnvironmentHash,
    string Profile, string Package, string StageId, string RecordId, string EnvironmentId, string ScriptId,
    string InputId, string OutputId, string WorkId, string TempId, string Stage, string State);

internal sealed class AnalysisIsolation : IDisposable
{
    private readonly List<SafeFileHandle> _pins = [];
    private readonly string _stage;
    private readonly string _environment;
    private readonly string _record;
    private readonly IsolationJournal _journal;
    private readonly bool _tool;
    private readonly bool _beside;
    private bool _owned;
    private bool _created;
    public SecurityIdentifier Package { get; }
    internal const string FileName = "isolation.json";

    // 승인과 해시 검사가 끝난 경로만 받아 파일 ID를 고정한다.
    private AnalysisIsolation(string stage, string environment, string record, string execution,
        string project, bool restoring, string? toolHash = null, bool beside = false)
    {
        _tool = toolHash != null;
        _beside = beside;
        _stage = stage;
        _environment = environment;
        _record = Path.Combine(record, FileName);
        try
        {
            string environmentHash = toolHash ?? Path.GetFileName(environment);
            if (!Regex.IsMatch(environmentHash, @"\A[a-f0-9]{64}\z") ||
                !Guid.TryParseExact(execution, project == "" ? "N" : "D", out _) ||
                project != "" && !Guid.TryParseExact(project, "D", out _))
                throw new InvalidDataException();
            string recordId = PinChain(record);
            string stageId = PinChain(stage);
            string environmentId = PinChain(environment);
            var input = Path.Combine(stage, "input");
            var script = Path.Combine(stage, "script.py");
            string inputId = Pin(input, true);
            string scriptId = _tool ? "" : Pin(script, false);
            string outputId = Writable("output");
            string workId = Writable("work");
            string tempId = Writable("temp");
            using var user = WindowsIdentity.GetCurrent();
            var owner = user.User!.Value;
            // 사용자·실행 ID·폴더 ID로만 프로필 이름을 생성한다.
            byte[] key = Encoding.UTF8.GetBytes($"{owner}|{project}|{execution}|{stageId}|{recordId}");
            string profile = "ArkFlow.Run." + Convert.ToHexStringLower(SHA256.HashData(key))[..40];
            ThrowIfError(DeriveAppContainerSidFromAppContainerName(profile, out var derived));
            try { Package = new SecurityIdentifier(derived); }
            finally { FreeSid(derived); }
            _journal = new IsolationJournal(owner, execution, project, environmentHash, profile, Package.Value,
                stageId, recordId, environmentId, scriptId, inputId, outputId, workId, tempId,
                project.Length == 0 ? "stage" : _tool ? $"staging/{Directory.GetParent(stage)!.Name}/{Path.GetFileName(stage)}" : $"staging/{execution}", "isolating");
            // 상속되는 ACL의 대상도 연결·교체되면 안 된다. 중단 후 복구할 때도 동일하게 고정한다.
            PinTree(environment);
            if (_tool) PinTree(input);
        }
        catch
        {
            ReleasePins();
            throw;
        }

        string Writable(string name)
        {
            var path = Path.Combine(stage, name);
            if (!restoring)
                Directory.CreateDirectory(path);
            var id = Pin(path, true);
            if (!restoring && Directory.EnumerateFileSystemEntries(path).Any())
                throw new IOException();
            return id;
        }
    }

    private string PinChain(string path)
    {
        var parent = Directory.GetParent(path);
        if (parent is { Parent: not null })
            PinChain(parent.FullName);
        return Pin(path, true);
    }

    private void PinTree(string parent)
    {
        var pending = new Stack<string>();
        pending.Push(parent);
        while (pending.TryPop(out var directory))
        {
            foreach (var item in new DirectoryInfo(directory).EnumerateFileSystemInfos())
            {
                if (_pins.Count >= 50_000) throw new InvalidDataException();
                bool folder = item is DirectoryInfo;
                Pin(item.FullName, folder);
                if (folder) pending.Push(item.FullName);
            }
        }
    }

    private string Pin(string path, bool directory)
    {
        var handle = CreateFileW(@"\\?\" + path, 0x81, directory ? 3u : 1u, 0, 3, 0x02200000, 0);
        _pins.Add(handle);
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out var info))
            throw new Win32Exception();
        if ((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Device)) != 0 ||
            ((info.Attributes & FileAttributes.Directory) != 0) != directory ||
            !directory && info.Links != 1)
            throw new InvalidDataException();
        return $"{info.Volume:x8}-{info.IndexHigh:x8}{info.IndexLow:x8}";
    }

    public static AnalysisIsolation Create(IsolatedRun run)
    {
        var project = Project(run.RecordRoot, run.ExecutionId, run.StageRoot, run.EnvironmentRoot);
        var lease = new AnalysisIsolation(run.StageRoot, run.EnvironmentRoot, run.RecordRoot,
            run.ExecutionId, project, false, run.Tool?.ConfigHash, run.Tool?.BesideInput == true);
        try
        {
            lease.Save();
            lease.Authorize();
            return lease;
        }
        catch
        {
            lease.Dispose();
            throw;
        }
    }

    internal static string Project(string record, string execution, string stage, string environment)
    {
        var parent = Directory.GetParent(record);
        if (parent?.Name == "children")
        {
            var attempt = parent.Parent;
            var area = attempt?.Parent?.Parent;
            if (area?.Name != ".internal" || area.Parent?.Parent?.Name != "projects" ||
                area.Parent.Parent.Parent?.Name != "Workspace" ||
                !Guid.TryParseExact(attempt!.Name, "D", out _) ||
                record != Path.Combine(area.FullName, "executions", attempt.Name, "children", execution) ||
                stage != Path.Combine(area.FullName, "staging", attempt.Name, execution[..12]) ||
                environment != Path.Combine(stage, "bin"))
                throw new InvalidDataException();
            return area.Parent.Name;
        }
        var environments = Directory.GetParent(environment) ?? throw new InvalidDataException();
        if (environments.Name != "environments" || environments.Parent?.Name != "Analysis")
            throw new InvalidDataException();
        var root = environments.Parent.Parent!.FullName;
        var check = Path.Combine(root, "Analysis", "checks", execution);
        if (record == Path.Combine(check, "record") && stage == Path.Combine(check, "stage"))
            return "";
        var project = new DirectoryInfo(record).Parent?.Parent?.Parent?.Name ?? throw new InvalidDataException();
        var owner = Path.Combine(root, "Workspace", "projects", project, ".internal");
        if (record != Path.Combine(owner, "executions", execution) ||
            stage != Path.Combine(owner, "staging", execution))
            throw new InvalidDataException();
        return project;
    }

    private void Save()
    {
        var temporary = _record + ".partial";
        using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(file, _journal);
            file.Flush(true);
        }
        File.Move(temporary, _record, overwrite: false);
        _owned = true;
    }

    private void Authorize()
    {
        int result = CreateAppContainerProfile(_journal.Profile, "ArkFlow", "ArkFlow", 0, 0, out var sid);
        ThrowIfError(result);
        _created = true;
        try
        {
            if (!Package.Equals(new SecurityIdentifier(sid)))
                throw new InvalidDataException();
        }
        finally { FreeSid(sid); }
        SetAccess(grant: true);
    }

    private void SetAccess(bool grant)
    {
        Update(_environment, FileSystemRights.ReadAndExecute);
        if (!_tool) Update(Path.Combine(_stage, "script.py"), FileSystemRights.Read, directory: false);
        string inputPath = Path.Combine(_stage, "input");
        // 입력 ACL 상속 중에만 하위 항목을 고정한다. 분석 실행 동안에는 루트만 남긴다.
        int previous = _pins.Count;
        try
        {
            if (!_tool) PinTree(inputPath);
            Update(inputPath, FileSystemRights.Read);
        }
        finally
        {
            for (int i = previous; i < _pins.Count; i++) _pins[i].Dispose();
            _pins.RemoveRange(previous, _pins.Count - previous);
        }
        if (grant && _beside)
        {
            var input = new DirectoryInfo(inputPath);
            var acl = input.GetAccessControl(AccessControlSections.Access);
            acl.AddAccessRule(new FileSystemAccessRule(Package, FileSystemRights.CreateFiles, AccessControlType.Allow));
            input.SetAccessControl(acl);
        }
        foreach (string name in new[] { "work", "temp", "output" })
        {
            string path = Path.Combine(_stage, name);
            Update(path, FileSystemRights.Read | FileSystemRights.Write | FileSystemRights.DeleteSubdirectoriesAndFiles,
                deletableFiles: name == "output" || (!_tool && name == "temp"));
        }

        void Update(string path, FileSystemRights rights, bool directory = true, bool deletableFiles = false)
        {
            var inheritance = directory ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit :
                InheritanceFlags.None;
            FileSystemSecurity acl = directory ?
                new DirectoryInfo(path).GetAccessControl(AccessControlSections.Access) :
                new FileInfo(path).GetAccessControl(AccessControlSections.Access);
            if (grant)
            {
                acl.AddAccessRule(new FileSystemAccessRule(Package, rights, inheritance,
                    PropagationFlags.None, AccessControlType.Allow));
                // 출력 파일과 Python 전용 임시 파일에만 삭제 권한을 상속한다. 폴더 자체와 입력은 제외한다.
                if (deletableFiles)
                    acl.AddAccessRule(new FileSystemAccessRule(Package, FileSystemRights.Delete,
                        InheritanceFlags.ObjectInherit, PropagationFlags.InheritOnly, AccessControlType.Allow));
            }
            else
                acl.PurgeAccessRules(Package);
            if (directory)
                new DirectoryInfo(path).SetAccessControl((DirectorySecurity)acl);
            else
                new FileInfo(path).SetAccessControl((FileSecurity)acl);
        }
    }

    private static void ThrowIfError(int result)
    {
        if (result != 0)
            throw new Win32Exception(result);
    }

    internal static void RecoverOne(string root, string project, string id, string stage, string record)
    {
        string file = Path.Combine(record, FileName);
        if (!File.Exists(file))
            return;
        using var marker = CreateFileW(@"\\?\" + file, 0x80000000, 1, 0, 3, 0x00200000, 0);
        if (marker.IsInvalid || !GetFileInformationByHandle(marker, out var info) || info.Links != 1 ||
            info.SizeHigh != 0 || info.SizeLow > 4096 ||
            (info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Device | FileAttributes.Offline)) != 0)
            throw new InvalidDataException();
        using var stream = new FileStream(marker, FileAccess.Read);
        var journal = JsonSerializer.Deserialize<IsolationJournal>(stream,
            new JsonSerializerOptions { AllowDuplicateProperties = false }) ?? throw new InvalidDataException();
        if (!Regex.IsMatch(journal.EnvironmentHash, @"\A[a-f0-9]{64}\z"))
            throw new InvalidDataException();
        bool tool = Directory.GetParent(record)?.Name == "children";
        string environment = tool ? Path.Combine(stage, "bin") : Path.Combine(root, "Analysis", "environments", journal.EnvironmentHash);
        if (Project(record, id, stage, environment) != project)
            throw new InvalidDataException();
        using var lease = new AnalysisIsolation(stage, environment, record, id, project, true, tool ? journal.EnvironmentHash : null);
        if (lease._journal != journal)
            throw new InvalidDataException();
        stream.Dispose();
        lease._owned = lease._created = true;
    }

    public void Dispose()
    {
        try
        {
            if (_owned)
            {
                if (_created)
                {
                    if (_tool) PinTree(Path.Combine(_stage, "input"));
                    foreach (var folder in new[] { "work", "temp", "output" })
                        PinTree(Path.Combine(_stage, folder));
                    SetAccess(grant: false);
                    int result = DeleteAppContainerProfile(_journal.Profile);
                    if (result is not (unchecked((int)0x80070002) or unchecked((int)0x80070003)))
                        ThrowIfError(result);
                }
                File.Delete(_record);
                _owned = false;
            }
        }
        finally { ReleasePins(); }
    }

    internal void Preserve() => ReleasePins();

    private void ReleasePins()
    {
        foreach (var handle in _pins)
            handle.Dispose();
        _pins.Clear();
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        public FileAttributes Attributes;
        public uint CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share,
        nint security, uint creation, uint flags, nint template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int CreateAppContainerProfile(string name, string display, string description,
        nint capabilities, uint count, out nint sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int DeriveAppContainerSidFromAppContainerName(string name, out nint sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")]
    private static extern nint FreeSid(nint sid);
}

internal static class AnalysisRecovery
{
    // 실제 복구는 서버를 띄우기 전 Recover에서만 한다. 설정에서는 흔적을 읽기만 하며
    // 실행이 확정되지 않았거나 격리 해제가 남아 있으면 환경 변경까지 차단한다.
    public static void RequireComplete(string root, CancellationToken token)
    {
        try
        {
            token.ThrowIfCancellationRequested();
            foreach (var project in Directories(Path.Combine(root, "Workspace", "projects")))
            {
                foreach (var record in Directories(Path.Combine(project, ".internal", "executions")))
                {
                    Check(record, true);
                    foreach (var child in Directories(Path.Combine(record, "children"))) Check(child, false);
                }
            }
            foreach (var check in Directories(Path.Combine(root, "Analysis", "checks")))
                Check(Path.Combine(check, "record"), false);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            throw RunDiagnostic.Recovery(RunPhase.InspectTree).Mark(new InvalidOperationException("RECOVERY_REQUIRED"));
        }

        static bool Pin(PackFiles pins, string path)
        {
            try { pins.Pin(path); return true; }
            catch (IOException error) when ((error.HResult & 0xffff) is 2 or 3) { return false; }
        }
        IEnumerable<string> Directories(string path)
        {
            using var pins = new PackFiles();
            if (!Pin(pins, path)) yield break;
            foreach (string directory in Directory.EnumerateDirectories(path))
            {
                token.ThrowIfCancellationRequested();
                yield return directory;
            }
        }
        void Check(string path, bool state)
        {
            token.ThrowIfCancellationRequested();
            using var pins = new PackFiles();
            if (!Pin(pins, path)) return;
            if (Directory.EnumerateFileSystemEntries(path, AnalysisIsolation.FileName).Any())
                throw new InvalidDataException();
            if (!state || !Directory.EnumerateFileSystemEntries(path, "state.json").Any()) return;
            using var input = PackFiles.Read(Path.Combine(path, "state.json"));
            if (input.Length > 65536) throw new InvalidDataException();
            using var record = JsonDocument.Parse(input, new JsonDocumentOptions { AllowDuplicateProperties = false });
            if (record.RootElement.GetProperty("state").GetString() is not
                ("success" or "failed" or "stopped" or "invalidated" or "expired" or "rejected"))
                throw new InvalidDataException();
        }
    }

    public static bool Recover(string root)
    {
        try
        {
            foreach (var project in Children(Path.Combine(root, "Workspace", "projects")))
            {
                string name = Path.GetFileName(project);
                string area = Path.Combine(project, ".internal");
                foreach (string record in Children(Path.Combine(area, "executions")))
                {
                    string id = Path.GetFileName(record);
                    var stage = Path.Combine(area, "staging", id);
                    AnalysisIsolation.RecoverOne(root, name, id, stage, record);
                    foreach (var child in Children(Path.Combine(record, "children")))
                    {
                        string key = Path.GetFileName(child);
                        if (!Guid.TryParseExact(key, "D", out _)) throw new InvalidDataException();
                        var childStage = Path.Combine(stage, key[..12]);
                        bool incomplete = File.Exists(Path.Combine(child, AnalysisIsolation.FileName));
                        AnalysisIsolation.RecoverOne(root, name, key, childStage, child);
                        if (incomplete) ToolRunner.CleanupChild(stage, key);
                    }
                }
            }
            foreach (var check in Children(Path.Combine(root, "Analysis", "checks")))
                AnalysisIsolation.RecoverOne(root, "", Path.GetFileName(check), Path.Combine(check, "stage"),
                    Path.Combine(check, "record"));
            return true;
        }
        catch (Exception) { return false; }
    }

    private static IEnumerable<string> Children(string parent)
    {
        for (var entry = new DirectoryInfo(parent); entry != null; entry = entry.Parent)
            if (entry.Exists && entry.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new InvalidDataException();
        if (!Directory.Exists(parent))
            yield break;
        foreach (string child in Directory.EnumerateDirectories(parent))
        {
            if (File.GetAttributes(child).HasFlag(FileAttributes.ReparsePoint))
                throw new InvalidDataException();
            yield return child;
        }
    }
}
