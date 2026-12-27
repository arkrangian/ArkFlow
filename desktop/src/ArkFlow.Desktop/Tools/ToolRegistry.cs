using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace ArkFlow.Desktop;

internal sealed record ToolHead(string ToolId, string Label, string[] Extensions, string ConfigSha256);
internal sealed record ToolDll(string Name, string Path, string Sha256);
internal sealed record ToolConfig(string ToolId, string Label, string ExePath, string ExeSha256, ToolDll[] Dlls,
    string[] ArgvTemplate, string[] InputExts, string[] OutputExts, string OutputMode, int TimeoutMs,
    Limits Limits, string MatchPolicy, int BatchWallMs, long BatchOutputBytes)
{
    [JsonIgnore] public string ConfigSha256 =>
        Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(this, EngineClient.Json)));
    [JsonIgnore] public ToolHead Head => new(ToolId, Label, InputExts, ConfigSha256);

    public string[] Arguments(string ext) => ArgvTemplate.Select(a => a switch
    {
        "{input}" => @"..\input\input_0001" + ext,
        "{output}" => @"..\output\result.csv",
        "{output_dir}" => @"..\output",
        _ => a
    }).ToArray();

    public string Preview(string ext) =>
        string.Join(' ', Arguments(ext).Prepend(Path.GetFileName(ExePath)).Select(ToolCommand.Quote));

    public static ToolConfig Create(string id, string label, string command, string[] libraries,
        string[] extensions, string mode, int timeout = 120000, int batchWallMs = 1800000,
        long batchOutputBytes = 4294967296)
    {
        var parts = ToolCommand.Parse(command);
        string[] argv = parts[1..];
        ToolCommand.CheckArguments(argv);
        if (argv.Contains("{output}") || argv.Contains("{output_dir}")) mode = "explicit";
        if (!Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,64}\z") || label.Length is 0 or > 80 ||
            label.Trim() != label || label.Any(c => char.IsControl(c) || char.GetUnicodeCategory(c) ==
                System.Globalization.UnicodeCategory.Format) || label.IndexOfAny(['\\','/',':','<','>']) >= 0 ||
            mode is not ("explicit" or "beside_input" or "working_directory") ||
            timeout is < 1000 or > 600000 || batchWallMs is < 1000 or > 1800000 ||
            batchOutputBytes is < 1 or > 4294967296 || extensions.Length is < 1 or > 32 ||
            extensions.Distinct(StringComparer.OrdinalIgnoreCase).Count() != extensions.Length ||
            extensions.Any(e => !Regex.IsMatch(e, @"\A\.[a-zA-Z0-9]{1,16}\z") ||
                Regex.IsMatch(e, @"\A\.(exe|dll|bat|cmd|com|ps1|vbs|lnk|msi|scr|js|sys)\z", RegexOptions.IgnoreCase)))
            throw new InvalidDataException("도구 ID, 표시명, 입력 확장자 또는 제한을 확인하세요.");
        using var files = new VerifiedPaths();
        var (hash, dlls) = ToolImages.Read(files, parts[0], libraries);
        return new(id, label, parts[0], hash, dlls, argv, extensions.Select(e => e.ToLowerInvariant()).ToArray(),
            [".csv"], mode, timeout, new Limits(1073741824, 60000, timeout, 1073741824, 1),
            "one_csv", batchWallMs, batchOutputBytes);
    }

    public void Verify(VerifiedPaths pins)
    {
        var (hash, dlls) = ToolImages.Read(pins, ExePath, Dlls.Select(d => d.Path).ToArray());
        if (hash != ExeSha256 || !dlls.SequenceEqual(Dlls)) throw new InvalidDataException("도구 파일이 변경되었습니다.");
    }
}

// 파일에는 합성 표본으로 동작이 확인된 구성만 보관한다.
internal sealed class ToolRegistry(string root)
{
    private readonly string _file = Path.Combine(root, "Settings", "tools.dat");
    private static byte[] Entropy => "ArkFlow.LocalTools.v1"u8.ToArray();

    private ToolConfig[] Load()
    {
        using var pins = new VerifiedPaths();
        pins.DirectoryAt(Path.GetDirectoryName(_file)!, true);
        if (!File.Exists(_file)) return [];
        var (stream, id) = pins.Read(_file);
        if (id.Size is <= 0 or > 4194304) throw new InvalidDataException();
        var blob = new byte[id.Size];
        stream.ReadExactly(blob);
        var json = ProtectedData.Unprotect(blob, Entropy, DataProtectionScope.CurrentUser);
        try { return JsonSerializer.Deserialize<ToolConfig[]>(json, EngineClient.Json) ?? throw new InvalidDataException(); }
        finally { CryptographicOperations.ZeroMemory(json); }
    }

    // 예전 등록부의 대소문자 충돌은 두 항목 모두 비공개로 남기되 설정창에서 삭제할 수 있다.
    internal static IEnumerable<ToolConfig> Unambiguous(ToolConfig[] tools) =>
        tools.GroupBy(t => t.ToolId, StringComparer.OrdinalIgnoreCase)
            .Where(group => group.Count() == 1).Select(group => group.Single());

    public ToolHead[] Heads()
    {
        var result = new List<ToolHead>();
        foreach (var item in Unambiguous(Load()))
        {
            try
            {
                using var files = new VerifiedPaths();
                item.Verify(files);
                result.Add(item.Head);
            }
            catch (Exception) { /* 변경되거나 사라진 도구를 공개하지 않는다. */ }
        }
        return result.ToArray();
    }

    public ToolConfig Require(string toolId, string configSha256)
    {
        var item = Unambiguous(Load()).SingleOrDefault(t => t.ToolId == toolId && t.ConfigSha256 == configSha256)
            ?? throw new InvalidDataException("등록 상태가 변경되었습니다.");
        using var pins = new VerifiedPaths();
        item.Verify(pins);
        return item;
    }

    internal ToolConfig[] Entries() => Load();
    internal void Remove(string id) => Replace(Load().Where(t => t.ToolId != id).ToArray());

    internal void SaveVerified(ToolConfig tool, string testedHash)
    {
        using var files = new VerifiedPaths();
        tool.Verify(files);
        if (tool.ConfigSha256 != testedHash) throw new InvalidDataException("테스트한 설정과 다릅니다.");
        var items = Load();
        if (items.Any(t => !string.Equals(t.ToolId, tool.ToolId, StringComparison.Ordinal) &&
            string.Equals(t.ToolId, tool.ToolId, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidDataException("대소문자만 다른 도구 ID를 등록할 수 없습니다.");
        Replace(items.Where(t => t.ToolId != tool.ToolId).Append(tool).ToArray());
    }

    private void Replace(ToolConfig[] tools)
    {
        if (tools.Length > 100) throw new InvalidDataException();
        var data = JsonSerializer.SerializeToUtf8Bytes(tools, EngineClient.Json);
        byte[] blob;
        try { blob = ProtectedData.Protect(data, Entropy, DataProtectionScope.CurrentUser); }
        finally { CryptographicOperations.ZeroMemory(data); }
        if (blob.Length > 4194304) throw new InvalidDataException();
        using var pins = new VerifiedPaths();
        pins.DirectoryAt(Path.GetDirectoryName(_file)!, true);
        var tmp = _file + "." + Guid.NewGuid().ToString("N");
        using (var f = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            f.Write(blob);
            f.Flush(true);
        }
        File.Move(tmp, _file, true);
    }
}
