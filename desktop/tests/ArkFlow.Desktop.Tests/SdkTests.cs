using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class SdkTests
{
    [Fact]
    public async Task INP_03_ISO_04_WideChunksAndSavedFilesInsideRealContainer()
    {
        var source = new DirectoryInfo(AppContext.BaseDirectory);
        while (source != null && !File.Exists(Path.Combine(source.FullName, "version.json")))
            source = source.Parent;
        var area = Path.Combine(source!.FullName, "sandbox", "v122");
        var id = Guid.NewGuid().ToString("N");
        var root = Path.Combine(area, "analysis-cache", id);
        var check = Path.Combine(root, "Analysis", "checks", id);
        var stage = Path.Combine(check, "stage");
        var record = Path.Combine(check, "record");
        var file = Path.Combine(stage, "input", "src_01", "wide.csv");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        Directory.CreateDirectory(record);
        try
        {
            var env = new AnalysisEnvironment(root, Path.Combine(area, "analysis-pack"));
            var python = await env.EnsureAsync();
            using (var csv = new StreamWriter(file, false, new UTF8Encoding(false)))
            {
                csv.WriteLine(string.Join(',', Enumerable.Range(0, 2001).Select(i => "c" + i)));
                var tail = string.Concat(Enumerable.Repeat(",0", 1999)) + ",12";
                for (int i = 0; i < 5000; ++i) csv.WriteLine(i + tail);
            }
            using var stream = File.OpenRead(file);
            var hash = Convert.ToHexStringLower(SHA256.HashData(stream));
            var input = new RunInput("src_01", "file", "wide.csv", hash, file);
            var job = new IsolatedRun(id, Path.GetDirectoryName(python)!, python, stage, record, [input]);
            File.WriteAllText(Path.Combine(stage, "script.py"), """
                import arkflow, openpyxl, pandas as pd
                path, = arkflow.inputs()
                rows = subtotal = chunks = 0
                for part in arkflow.read_csv_chunks(path, stage="여러 열"):
                    assert part.shape[1] == 2001
                    rows += len(part)
                    chunks += 1
                    subtotal += int(part.c0.sum())
                    assert part.c2000.eq(12).all()
                assert rows == 5000 and chunks > 1 and subtotal == sum(range(5000))
                assert path.stat().st_size > 16*1024*1024
                save = arkflow.save_output
                save("집계/결과.json", {"rows":rows, "sum":subtotal, "chunks":chunks})
                save("row.csv", pd.DataFrame({"n": [rows]}))
                save("text.txt", "확인")
                save("irregular.csv", b"1,2\n3\n")
                book = openpyxl.Workbook()
                book.active["A1"] = rows
                target = save("result.xlsx", book)
                assert openpyxl.load_workbook(target).active["A1"].value == rows
                assert sum(len(p) for p in arkflow.read_csv_chunks(path, usecols=[0,2000])) == rows
                """, new UTF8Encoding(false));
            var events = new List<JsonElement>();
            var outcome = await AnalysisRunner.RunAsync(job, _ => Task.FromResult(true), CancellationToken.None,
                onEvent: line => events.Add(JsonSerializer.Deserialize<JsonElement>(line)));
            Assert.True(outcome.State == "success", $"{outcome.ErrorCode} {outcome.ExitCode} {outcome.RelayExcerpt}");
            Assert.Equal(0, outcome.RemainingProcesses);
            Assert.InRange(outcome.Sample.PeakMemoryBytes, 1, job.MemoryBytes);
            var progress = events.Where(e => e.GetProperty("type").GetString() == "progress").Last();
            Assert.Equal(progress.GetProperty("total").GetDouble(), progress.GetProperty("current").GetDouble());
            string output = Path.Combine(stage, "output");
            var json = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(Path.Combine(output, "집계", "결과.json")));
            Assert.Equal(12497500, json.GetProperty("sum").GetInt32());
            Assert.Equal("확인", File.ReadAllText(Path.Combine(output, "text.txt")));
            var files = Directory.GetFiles(output, "*", SearchOption.AllDirectories);
            Assert.Equal(5, files.Length);
            foreach (string name in files)
            {
                using var saved = File.OpenRead(name);
                ResultValidation.Check(Path.GetRelativePath(output, name), saved, allowVariableCsvWidth: true);
            }
            File.WriteAllText(Path.Combine(area, "evidence", "sdk-container.json"),
                JsonSerializer.Serialize(new { columns = 2001, rows = 5000, chunks = json.GetProperty("chunks"),
                    bytes = stream.Length, progress_percent = 100, outcome.Sample, outcome.RemainingProcesses }));
        }
        finally { Directory.Delete(root, true); }
    }
}
