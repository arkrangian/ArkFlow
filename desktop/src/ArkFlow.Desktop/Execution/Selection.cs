using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;
using static ArkFlow.Desktop.Snapshot;

namespace ArkFlow.Desktop;

internal sealed record MemberRef(string InputId, string Path);
internal sealed record SelectionPair(string PairId, MemberRef Source, MemberRef ToolInput);
internal sealed record Selection(int Schema, SelectionPair[] Pairs)
{
    internal static bool ValidId(string id) => Regex.IsMatch(id, @"\A[A-Za-z0-9_-]{1,48}\z");

    internal static (Source Source, SourceFile File) Member(Source[] sources, MemberRef key)
    {
        var source = sources.Single(s => s.Id == key.InputId && s.Kind == "folder" && s.ViewId == null);
        VerifiedPaths.Child("", key.Path);
        return (source, source.Files.Single(f => f.RelativePath == key.Path));
    }

    // SEL-01. 모델이 새로 지정한 경로는 허용하지 않는다. 최초 승인한 스냅샷 안에서만 해석한다.
    public static SelectionPair[] Parse(Stream stream, Source[] sources)
    {
        Require(stream.Length is > 0 and <= 1048576);
        stream.Position = 0;
        var list = JsonSerializer.Deserialize<Selection>(stream, EngineClient.Json) ?? throw new InvalidDataException();
        Require(list.Schema == 2 && list.Pairs.Length is >= 1 and <= 200);
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pair in list.Pairs)
        {
            Require(ValidId(pair.PairId) && ids.Add(pair.PairId));
            VerifiedPaths.Child("", pair.PairId);
            foreach (var key in new[] { pair.Source, pair.ToolInput })
            {
                var (source, file) = Member(sources, key);
                Require(used.Add(Path.Combine(source.Path.Replace('/', '\\'), file.RelativePath.Replace('/', '\\'))));
            }
        }
        return list.Pairs;
    }

    private sealed record ViewFile(string PairId, string SourcePath, string SourceSha256, string StagedName);
    private sealed record View(int Schema, ViewFile[] Files);

    internal static void CheckView(VerifiedPaths pins, string origin, Source source)
    {
        var meta = source.Files.Single(f => f.RelativePath == "manifest.json");
        Require(meta.SourcePath == "manifest.json" && meta.SizeBytes is > 0 and <= 1048576);
        var (stream, id) = pins.Read(Path.Combine(origin, "manifest.json"));
        Require(id.Size == meta.SizeBytes);
        var view = JsonSerializer.Deserialize<View>(stream, EngineClient.Json) ?? throw new InvalidDataException();
        Require(view.Schema == 2 && view.Files.Length is > 0 and <= 200 && view.Files.Length + 1 == source.Files.Length);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in view.Files)
        {
            Require(ValidId(f.PairId) && seen.Add(f.PairId) && Path.GetFileNameWithoutExtension(f.StagedName) == f.PairId);
            var item = source.Files.Single(x => x.RelativePath == f.StagedName);
            Require(f.SourceSha256 == item.Sha256 && f.SourcePath == item.SourcePath);
            if (source.Path == "converted_results")
                Require(f.SourcePath == $"output/{source.ViewId}/{f.PairId}/result.csv");
        }
    }
}
