using System.IO;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public class AssistantTests
{
    private static string Id() => Guid.NewGuid().ToString("D");

    [Fact]
    public void BRG_01_AssistantPublicRoutesAndExactReviewCommandsOnly()
    {
        string id = Id();
        bool Allowed(string route, string method) =>
            WorkbenchPolicy.Allows("http://127.0.0.1:6023/api/v1/" + route, 6023, method);
        foreach (var pair in new (string Path, string Method)[] {
            ($"projects/{id}/inventory", "POST"), ($"projects/{id}/profile", "POST"),
            ("skills", "GET"), ("skills", "POST"), ($"skills/{id}", "PUT"), ($"skills/{id}", "DELETE"),
            ($"projects/{id}/conversations", "POST"), ($"conversations/{id}/scope", "PUT"),
            ($"conversations/{id}/prompt", "POST"), ($"conversations/{id}/reply", "POST"),
            ($"conversations/{id}/result", "POST"), ($"conversations/{id}", "DELETE"),
            ($"proposals/{id}", "GET"), ($"proposals/{id}/reject", "POST"),
            ($"executions/{id}", "GET"), ($"executions/{id}/stop", "POST"), ($"executions/{id}/log?offset=0", "GET")
        })
        {
            Assert.True(Allowed(pair.Path, pair.Method));
            Assert.True(Allowed(pair.Path, "OPTIONS"));
        }
        foreach (var path in new[] { $"proposals/{id}/prepare", $"proposals/{id}/consume",
                                      $"executions/{id}/finish", "tools/catalog" })
        {
            Assert.False(Allowed(path, "POST"));
            Assert.False(Allowed(path, "OPTIONS"));
        }
        var session = new BridgeSession(1) { Ready = true };
        BridgeRequest Message(string command, object payload, int objects = 0) =>
            session.Read(JsonSerializer.Serialize(new {
                v = 1, request_id = session.Generation + "." + Id(), command, payload
            }), objects);
        var valid = new { proposal_id = id, generation = 3 };
        Assert.Equal(new ReviewRequest(id, 3), Message("review_proposal", valid).Review());
        Assert.Throws<JsonException>(() => Message("review_proposal", valid, 1));
        Assert.Throws<JsonException>(() => Message("review_proposal",
            new { proposal_id = id, generation = 3, approved = true }).Review());
        Assert.Throws<JsonException>(() => Message("review_proposal",
            new { proposal_id = id, generation = 0 }).Review());
        Assert.Throws<JsonException>(() => Message("review_proposal",
            new { proposal_id = "other", generation = 3 }).Review());
        Assert.Equal(id, Message("stop_execution", new { execution_id = id }).Stop().ExecutionId);
        Assert.Throws<JsonException>(() => Message("stop_execution", new { execution_id = id, argv = "x" }).Stop());
        Assert.NotNull(TrustedPage.ExportKind("표본.py"));
        Assert.NotNull(TrustedPage.ExportKind("스킬.md"));
        Assert.NotNull(TrustedPage.ExportKind("자료.xlsx"));
        Assert.Null(TrustedPage.ExportKind("자료.py.exe"));
    }

    [Fact]
    public void ISO_01_ReviewRequiresServerProposalAndCurrentGeneration()
    {
        var review = new ReviewRequest(Id(), 3);
        var conversation = Id();
        var hash = new string('f', 64);
        JsonElement Pending(int generation, string state = "pending_approval") => JsonSerializer.SerializeToElement(
            new { proposal_id = review.ProposalId, generation, conversation_id = conversation, state,
                kind = "run_python", inputs = new[] { "tbl_02" }, code_sha256 = hash });
        var request = TrustedPage.ResolveReview(review, Pending(3));
        Assert.Equal(hash, request.CodeSha256);
        Assert.Equal(conversation, request.ConversationId);
        Assert.Equal("tbl_02", Assert.Single(request.Inputs!));
        Assert.Throws<InvalidOperationException>(() => TrustedPage.ResolveReview(review, Pending(2)));
        Assert.Throws<InvalidOperationException>(() => TrustedPage.ResolveReview(review, Pending(3, "running")));
        Assert.Throws<InvalidOperationException>(() => TrustedPage.ResolveReview(review with { ProposalId = Id() }, Pending(3)));
    }

    [Theory]
    [InlineData("env_check")]
    [InlineData("env_install")]
    [InlineData("staging")]
    [InlineData("awaiting_approval")]
    public void BRG_01_PreparationCannotAssignExecution(string phase)
    {
        var progress = JsonSerializer.SerializeToElement(ExecutionDisplay.Preparation("p", phase));
        Assert.Equal("p", progress.GetProperty("proposal_id").GetString());
        Assert.Equal(phase, progress.GetProperty("phase").GetString());
        Assert.False(progress.TryGetProperty("execution_id", out _));
    }

    [Fact]
    public void LOG_02_TruncatedPythonErrorIsBoundedAndSeparateFromDiagnostics()
    {
        var outcome = new RunOutcome("failed", 1, "PROCESS_ERROR", new(0,0,0),
            new { stderr = new { total_bytes = 4194305 } }, new { stderr = new string('a', 2048) + "원문" }, 0);
        JsonElement Evaluate(RunOutcome data)
        {
            var run = new RunResult("id", "failed", data, JsonSerializer.SerializeToElement(new { }));
            return JsonSerializer.SerializeToElement(TrustedPage.ReviewResponse("r", run)).GetProperty("result");
        }
        var failed = Evaluate(outcome);
        var tail = failed.GetProperty("stderr_tail").GetString()!;
        Assert.Equal(1024, tail.Length);
        Assert.EndsWith("원문", tail);
        Assert.DoesNotContain("원문", failed.GetProperty("diagnostic").GetString()!);
        var complete = Evaluate(outcome with { LogStats = new { stderr = new { total_bytes = 4194304 } } });
        Assert.Equal(JsonValueKind.Null, complete.GetProperty("stderr_tail").ValueKind);
    }

    [Fact]
    public void INP_03_AdvisoryMetricCannotChangeMeasuredValues()
    {
        var data = new ExecutionDisplay();
        data.Measure(new(541, 19, 123456L));
        data.Sdk("""{"type":"metric","name":"cpu_percent","value":999}""");
        data.Sdk("""{"type":"stage","text":"표본 확인"}""");
        data.Sdk("""{"type":"progress","current":1,"total":2}""");
        data.Sdk("""{"type":"register_output","path":"file.csv"}""");
        var report = JsonSerializer.SerializeToElement(data.Read("x", "y"));
        Assert.Equal("running", report.GetProperty("phase").GetString());
        Assert.Equal("y", report.GetProperty("execution_id").GetString());
        Assert.Equal(19d, report.GetProperty("cpu_percent").GetDouble());
        Assert.Equal(541, report.GetProperty("elapsed_ms").GetInt32());
        Assert.Equal(999d, report.GetProperty("metric").GetProperty("value").GetDouble());
        Assert.Equal("표본 확인", report.GetProperty("stage").GetString());
        Assert.False(report.TryGetProperty("path", out _));
    }

    [Fact]
    public void INP_02_GridChecksIdentityBoundariesAndMergedCells()
    {
        const string input = "tbl_02";
        var source = new Source(input, "table", "표", "tbl_02.json", "4", "", []);
        var valid = JsonSerializer.Serialize(new {
            schema = 2, input_id = input, table_id = Id(), document_id = Id(), version = 4,
            sheet_id = "s1", sheet_name = "Data 1", range_a1 = "B2:D5", layout_type = "raw_grid",
            name = "표", note = "확인", cols = new[]{"B","C","D"}, merges = new[]{"B2:C2"},
            rows = new object[] {new {r = 2, v = new object?[]{ "Group", null, false }},
                new {r = 5, v = new object[]{0, -2.5, 0.12}, fmt = new Dictionary<string,string>{{"2","0%"}}}}
        });
        void Check(string text) => TableInput.Check(new MemoryStream(Encoding.UTF8.GetBytes(text)), source);
        Check(valid);
        foreach (var (key, value) in new[] {
            ("\"schema\":2","\"schema\":3"), ("\"D\"","\"E\""), ("B2:C2","A2:C2"),
            ("B2:C2","B2:C2\",\"B2:C3"), ("\"2\":\"0%\"","\"3\":\"0%\""), ("\"r\":5","\"r\":2"),
            ("\"r\":5","\"r\":6"), ("0.12","1e999"), ("null,false","0,false"), ("null,false","null"),
            ("0.12","{}"), ("raw_grid","column_header"), ("tbl_02","tbl_03") })
        {
            var bad = valid.Replace(key, value);
            Assert.NotEqual(valid, bad);
            Assert.Throws<InvalidDataException>(() => Check(bad));
        }
        Assert.Throws<JsonException>(() => Check(valid[..^1] + ",\"workbook\":{}}"));
        Assert.Throws<JsonException>(() => Check(valid.Replace("\"r\":2", "\"r\":2,\"cells\":[]")));
        Assert.Throws<JsonException>(() => Check(valid.Replace("\"r\":2", "\"r\":2,\"r\":2")));
    }

    private static byte[] Table(string id) => JsonSerializer.SerializeToUtf8Bytes(new
    {
        schema = 1, input_id = id, table_id = Id(), document_id = Id(), version = 7,
        sheet_id = "s1", sheet_name = "Sheet1", range_a1 = "E3:E4", layout_type = "column_header",
        name = "결과표", records = new[] {
            new { record_index = 0, group = (string?)null, group_cell = (string?)null, cells = new[] {
                new { key = "field_01", label = "Sample", value = 31.5, unit = "mm",
                    scale = 1, source_cell = "Sheet1!E4", label_cell = "Sheet1!E3" } } }
        }
    });

    [Fact]
    public void INP_02_ApprovedTableOnlyAndOriginalCodeHashThroughStaging()
    {
        string projectId = Id(), conversation = Id(), proposal = Id(), execution = Id();
        const string code = "if True:\r\n    print('</code>')\r\n";
        var table = Table("tbl_01");
        var file = new SourceFile("tbl_01.json", table.Length, Snapshot.Digest(table));
        var selected = new Source("tbl_01", "table", "결과표", file.RelativePath, "7", file.Sha256, [file]);
        var request = new ExecutionRequest(null, conversation, proposal, 2, Snapshot.Digest(Encoding.UTF8.GetBytes(code)), ["tbl_01"]);
        JsonElement Wrap(Source source)
        {
            var manifest = JsonSerializer.SerializeToUtf8Bytes(new[] { source }, EngineClient.Json);
            var plan = new Plan(proposal, conversation, 2, "run_python", "확인", [source.Id],
                code, request.CodeSha256!, new(1L << 30, 60000, 120000, 4L << 30, 200),
                DateTimeOffset.UtcNow.AddMinutes(2).ToUnixTimeMilliseconds(), "prepared", projectId,
                execution, Id(), AnalysisEnvironment.ExpectedHash, Snapshot.Digest(manifest),
                Convert.ToBase64String(manifest), new string('e', 64));
            var raw = JsonSerializer.SerializeToUtf8Bytes(plan, EngineClient.Json);
            return JsonSerializer.SerializeToElement(new { plan_bytes_base64 = Convert.ToBase64String(raw),
                plan_sha256 = Snapshot.Digest(raw) });
        }
        Assert.Throws<InvalidDataException>(() => new Snapshot(Wrap(selected with { Path = "other.json" }), request));
        Assert.Throws<InvalidDataException>(() => new Snapshot(Wrap(selected with { Kind = "memo" }), request));
        Assert.Throws<InvalidDataException>(() => new Snapshot(Wrap(selected), request with { CodeSha256 = "changed" }));
        Assert.Throws<InvalidDataException>(() => new Snapshot(Wrap(selected), request with { Inputs = ["tbl_02"] }));
        Assert.Throws<InvalidDataException>(() => TableInput.Check(new MemoryStream(Table("tbl_02")), selected));
        Assert.Throws<InvalidDataException>(() => TableInput.Check(new MemoryStream(table), selected with { EntryVersion = "6" }));
        var extra = Encoding.UTF8.GetString(table)[..^1] + ",\"workbook\":{}}";
        Assert.Throws<JsonException>(() => TableInput.Check(new MemoryStream(Encoding.UTF8.GetBytes(extra)), selected));

        var root = Directory.CreateTempSubdirectory("ArkFlow-Table-");
        try
        {
            var project = root.CreateSubdirectory(Path.Combine("Workspace", "projects", projectId));
            var record = project.CreateSubdirectory(Path.Combine(".internal", "executions", execution));
            var stage = project.CreateSubdirectory(Path.Combine(".internal", "staging", execution));
            var data = project.CreateSubdirectory("Data_Folder");
            File.WriteAllText(Path.Combine(data.FullName, file.RelativePath), "other");
            File.WriteAllBytes(Path.Combine(record.FullName, file.RelativePath), table);
            File.WriteAllText(Path.Combine(record.FullName, "memo_02.txt"), "비승인");
            using var snapshot = new Snapshot(Wrap(selected), request);
            var run = snapshot.Stage(root.FullName, Path.Combine(root.FullName, "python.exe"), default);
            snapshot.VerifyStaged(default);
            var path = Assert.Single(Directory.EnumerateFiles(Path.Combine(stage.FullName, "input"), "*", SearchOption.AllDirectories));
            Assert.Equal(path, Assert.Single(run.Inputs).Path);
            Assert.Equal(table, File.ReadAllBytes(path));
            Assert.Throws<IOException>(() => File.WriteAllText(path, "{}"));
            Assert.Equal(request.CodeSha256, Snapshot.Digest(File.ReadAllBytes(Path.Combine(stage.FullName, "script.py"))));
        }
        finally { root.Delete(true); }
    }
}
