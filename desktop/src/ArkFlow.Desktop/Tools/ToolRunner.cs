using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace ArkFlow.Desktop;

internal sealed record ToolOutcome(RunOutcome Run, string? ResultPath, long CpuMs);

// TOOL-02. 자식마다 빈 스테이지와 독립된 프로필을 사용한다. 게시 권한은 상위 실행에만 있다.
internal static class ToolRunner
{
    public static Task<ToolOutcome> RunAsync(ToolConfig config, string stage, string record, string childId,
        string inputPath, string inputSha256, Limits limits, Func<CancellationToken, Task<bool>> consume,
        CancellationToken token, Action<RunSample>? sample = null, string? entryVersion = null) => Task.Run(async () =>
    {
        if (!Guid.TryParseExact(childId, "D", out _) || Path.GetFileName(record) != Path.GetFileName(stage))
            throw new InvalidDataException();
        string child = Path.Combine(stage, childId[..12]);
        string journal = Path.Combine(record, "children", childId);
        string tool = Path.Combine(child, "bin");
        string input = Path.Combine(child, "input");
        string ext = Path.GetExtension(inputPath).ToLowerInvariant();
        if (!config.InputExts.Contains(ext) || Directory.Exists(child) || Directory.Exists(journal))
            throw new InvalidDataException();
        using var pins = new VerifiedPaths();
        pins.DirectoryAt(journal, true);
        pins.DirectoryAt(tool, true);
        pins.DirectoryAt(input, true);
        config.Verify(pins);
        string exe = Copy(config.ExePath, tool, Path.GetFileName(config.ExePath), config.ExeSha256);
        foreach (var dll in config.Dlls) Copy(dll.Path, tool, dll.Name, dll.Sha256);
        // 원본 지문은 복사 전후 대조하고, 복사와 함께 계산한 본문 해시로 격리 종료 후 사본을 확인한다.
        string staged = Copy(inputPath, input, "input_0001" + ext, inputSha256, entryVersion);
        if (Directory.EnumerateFileSystemEntries(tool).Count() != 1 + config.Dlls.Length ||
            Directory.EnumerateFileSystemEntries(input).Single() != staged) throw new InvalidDataException();

        var job = new IsolatedRun(childId, tool, exe, child, journal,
            [new RunInput("input", "file", "input", inputSha256, staged)],
            Math.Min(config.Limits.MemoryBytes, limits.MemoryBytes), Math.Min(config.Limits.CpuMs, limits.CpuMs),
            Math.Min(config.TimeoutMs, limits.WallMs), Math.Min(config.Limits.OutputBytes, limits.OutputBytes), 1,
            new ToolLaunch(config.Arguments(ext), config.OutputMode == "beside_input", config.ConfigSha256));
        var outcome = await AnalysisRunner.RunAsync(job, consume, token, sample);
        if (outcome.State != "success") return new ToolOutcome(outcome, null, outcome.CpuMs);
        try
        {
            Check(staged, inputSha256);
            string output = ValidateResults(child, staged, config.OutputMode, pins, job.OutputBytes);
            return new ToolOutcome(outcome, output, outcome.CpuMs);
        }
        catch (Exception error)
        {
            return new ToolOutcome(outcome with { State = "failed", ErrorCode = "INVALID_OUTPUT",
                Diagnostic = RunDiagnostic.Describe(error, RunPhase.ValidateOutput) }, null, outcome.CpuMs);
        }

        string Copy(string source, string folder, string name, string sha, string? version = null)
        {
            token.ThrowIfCancellationRequested();
            string dest = VerifiedPaths.Child(folder, name);
            using var sourcePins = new VerifiedPaths();
            var (f, id) = sourcePins.Read(source);
            if (version != null) Snapshot.Require(version == sha && Snapshot.EntryVersion(f, id) == version);
            using var content = version == null ? null : IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            if (new DriveInfo(Path.GetPathRoot(child)!).AvailableFreeSpace < id.Size + 5_000_000_000)
                throw RunDiagnostic.LowSpace(RunPhase.Stage).Mark(new IOException("복사본을 만들 공간이 부족합니다."));
            using (var output = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                byte[] buffer = new byte[128 * 1024];
                int count;
                while ((count = f.Read(buffer)) > 0)
                {
                    token.ThrowIfCancellationRequested();
                    content?.AppendData(buffer.AsSpan(0, count));
                    output.Write(buffer, 0, count);
                }
                Snapshot.Require(output.Length == id.Size);
            }
            VerifiedPaths.Recheck(f, source, id);
            if (version == null)
                Check(dest, sha);
            else
            {
                Snapshot.Require(Snapshot.EntryVersion(f, id) == version);
                inputSha256 = Convert.ToHexStringLower(content!.GetHashAndReset());
            }
            return dest;
        }

        void Check(string path, string sha)
        {
            var (f, id) = pins.Read(path);
            if (Convert.ToHexStringLower(SHA256.HashData(f)) != sha)
                throw new InvalidDataException("입력 또는 도구의 해시가 다릅니다.");
            VerifiedPaths.Recheck(f, path, id);
        }
    });

    // staging 아래 이 자식만 삭제한다. 상위 폴더는 고정하고 매 파일은 단일 링크인지 검사한다.
    internal static void CleanupChild(string stage, string childId)
    {
        var area = Directory.GetParent(stage)?.Parent;
        var executionId = Path.GetFileName(stage);
        if (!Guid.TryParseExact(childId, "D", out _) || !Guid.TryParseExact(executionId, "D", out _) ||
            area?.Name != ".internal" || stage != Path.Combine(area.FullName, "staging", executionId))
            throw new InvalidDataException();
        var record = Path.Combine(area.FullName, "executions", executionId, "children", childId);
        using var parent = new VerifiedPaths();
        parent.DirectoryAt(record);
        if (File.Exists(Path.Combine(record, AnalysisIsolation.FileName))) throw new InvalidDataException();
        var child = Path.Combine(stage, childId[..12]);
        if (!Directory.Exists(child)) return;
        parent.DirectoryAt(stage);
        Remove(child, 0);

        static void Remove(string directory, int level)
        {
            if (level > 32) throw new InvalidDataException();
            using (var pins = new VerifiedPaths())
            {
                pins.DirectoryAt(directory);
                foreach (var entry in new DirectoryInfo(directory).EnumerateFileSystemInfos())
                {
                    if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new InvalidDataException();
                    if (entry is DirectoryInfo) Remove(entry.FullName, level + 1);
                    else
                    {
                        using (var check = new VerifiedPaths()) check.Read(entry.FullName);
                        File.Delete(entry.FullName);
                    }
                }
            }
            Directory.Delete(directory, false);
        }
    }

    internal static string ValidateResults(string child, string input, string mode, VerifiedPaths pins, long max)
    {
        string target = mode switch { "beside_input" => "input", "working_directory" => "work", _ => "output" };
        string? csv = null;
        foreach (string area in new[] { "input", "output", "work" })
        {
            string parent = Path.Combine(child, area);
            pins.DirectoryAt(parent);
            foreach (var file in Directory.EnumerateFileSystemEntries(parent))
            {
                if (file == input) continue;
                if (area != target || csv != null || !Path.GetExtension(file).Equals(".csv", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException();
                csv = VerifiedPaths.Child(parent, Path.GetFileName(file));
            }
        }
        if (csv == null) throw new InvalidDataException();
        var (stream, identity) = pins.Read(csv);
        if (identity.Size <= 0 || identity.Size > max) throw new InvalidDataException();
        ValidateCsv(stream);
        VerifiedPaths.Recheck(stream, csv, identity);
        return csv;
    }

    internal static void ValidateCsv(Stream stream)
    {
        ResultValidation.Check("result.csv", stream);
        stream.Position = 0;
        // 공용 문법·열 수 검사 후 서버의 UTF-8-sig, 물리행·필드 상한과 공백 행 규칙까지 대조한다.
        // 바이트나 UTF-16 코드 단위 대신 Unicode 스칼라 수로 제한한다.
        using var text = new StreamReader(stream, new UTF8Encoding(false, true), false, 65536, true);
        if (text.Peek() == '\uFEFF') text.Read();
        const int maxLine = 1 << 20, maxField = 1 << 17;
        bool quoted = false, content = false, any = false, header = false, record = false;
        int line = 0, field = 0;
        void EndRow()
        {
            if (!any || !header && !content) throw new InvalidDataException();
            if (header && content) record = true;
            header = true;
            content = any = false;
            field = 0;
        }

        int c;
        while ((c = text.Read()) >= 0)
        {
            if (char.IsLowSurrogate((char)c)) continue;
            if (++line > maxLine) throw new InvalidDataException();
            if (c is '\r' or '\n')
            {
                bool crlf = c == '\r' && text.Peek() == '\n';
                if (crlf)
                {
                    text.Read();
                    if (++line > maxLine) throw new InvalidDataException();
                }
                line = 0;
                if (!quoted) EndRow();
                else if ((field += crlf ? 2 : 1) > maxField) throw new InvalidDataException();
                continue;
            }
            any = true;
            if (c == '"')
            {
                if (!quoted || text.Peek() != '"') { quoted = !quoted; continue; }
                text.Read();
                if (++line > maxLine) throw new InvalidDataException();
            }
            else if (!quoted && c == ',') { field = 0; continue; }
            if (++field > maxField) throw new InvalidDataException();
            if (!char.IsWhiteSpace((char)c)) content = true;
        }
        if (any) EndRow();
        if (!record) throw new InvalidDataException();
    }
}
