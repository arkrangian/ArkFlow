using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace ArkFlow.Desktop;

// 특수 시험 게시본에서 합성 프로필 하나에 한해 사용한다.
internal static class Trial
{
    public static string? Case(string root) =>
        Path.GetFileName(root).StartsWith("ArkFlow-M1B-", StringComparison.OrdinalIgnoreCase) &&
        Path.GetDirectoryName(root)!.Equals(Path.TrimEndingDirectorySeparator(Path.GetTempPath()), StringComparison.OrdinalIgnoreCase)
            ? Environment.GetEnvironmentVariable("ARKFLOW_M1B_CASE") : null;

    public static async Task Run(MainWindow owner, string root, EngineClient api, ExecutionCoordinator runs, CancellationToken ct)
    {
        var mode = Case(root);
        if (string.IsNullOrEmpty(mode)) return;
        var phase = "프로젝트 준비";
        string final = Path.Combine(root, "trial-" + Guid.NewGuid().ToString("N") + ".json");
        var timer = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            owner.Title = "ArkFlow · 격리 시험 준비";
            if (mode == "recover")
            {
                var projects = Path.Combine(root, "Workspace", "projects");
                var journals = Directory.EnumerateFiles(projects, "state.json", SearchOption.AllDirectories)
                    .Select(f => JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(f))).ToArray();
                bool failed = journals.Any(j => j.TryGetProperty("error_code", out var error) && error.GetString() == "INTERRUPTED");
                bool cleaned = !Directory.EnumerateFiles(projects, "isolation.json", SearchOption.AllDirectories).Any()
                    && Directory.GetDirectories(projects).All(p => !Directory.EnumerateFileSystemEntries(
                        Path.Combine(p, ".internal", "staging")).Any());
                Snapshot.Require(failed && cleaned);
                Save(new { mode, interrupted = failed, staging_cleaned = cleaned, state = "recovered" });
                return;
            }
            var runId = Guid.NewGuid().ToString("N")[..8];
            async Task<string> Create(string name)
            {
                var result = await api.Request(HttpMethod.Post,"projects",new { name = $"{name} {runId}" }, true, ct);
                return result.GetProperty("id").GetString()!;
            }
            var p = await Create("입력");
            var other = await Create("분리");
            async Task<JsonElement> List(string project) =>
                await api.Request(HttpMethod.Get, $"projects/{project}/data?path=", web:true, cancellation:ct);
            phase = "읽기 전용 반입";
            var source = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "ArkFlow-Samples-" + Guid.NewGuid().ToString("N"))).FullName;
            string[] names = ["Group_A","Group_B"];
            var sources = names.Select(n => Directory.CreateDirectory(Path.Combine(source,n)).FullName).ToArray();
            File.WriteAllText(Path.Combine(sources[0],"sample.csv"), "value\n17\n");
            File.WriteAllText(Path.Combine(sources[1],"sample.csv"), "value\n29\n");
            var marker = Path.Combine(source, "marker.txt");
            File.WriteAllText(marker, "합성 표식");
            async Task Import(string project, string[] files)
            {
                var version = (await List(project)).GetProperty("entry_version").GetString()!;
                var report = await new NativeImport(root,api).CopyAsync(project, "", version, files, ct);
                Snapshot.Require(report.GetProperty("items").EnumerateArray().All(x => x.GetProperty("status").GetString()=="imported"));
            }
            await Import(p, sources);
            await Import(other, [marker]);
            phase = "첨부 범위 검증";
            var folderItems = (await List(p)).GetProperty("items").EnumerateArray().ToArray();
            var scope = await api.Request(HttpMethod.Post, $"projects/{p}/conversations", web:true, cancellation:ct);
            var c = scope.GetProperty("conversation_id").GetString()!;
            var targets = names.Select(path => new { kind = "folder", path,
                entry_version=folderItems.Single(x => x.GetProperty("path").GetString()==path).GetProperty("entry_version").GetString() });
            await api.Request(HttpMethod.Put, $"conversations/{c}/scope",
                new { expected_generation = 1, targets, skill_id = (string?)null }, true, ct);
            phase = "합성 제안";
            var proposal = await api.Post($"conversations/{c}/fixture", new { @case = mode, other }, ct);
            Snapshot.Require(proposal.GetProperty("state").GetString() == "pending_approval");
            var events = new List<JsonElement>();
            var samples = new List<RunSample>();
            runs.EventReceived += item => events.Add(JsonSerializer.Deserialize<JsonElement>(item));
            runs.Sampled += item => samples.Add(item);
            phase = "오프라인 환경 및 승인 실행";
            var result = await runs.RunAsync(new(p,c,proposal.GetProperty("proposal_id").GetString()!,2),ct);
            phase = "검증 결과 확인";
            var reportRoot = Path.Combine(root,"Workspace","projects",p);
            var check = Path.Combine(reportRoot,"Data_Folder","output",result.ExecutionId,"check.json");
            var state = Path.Combine(reportRoot,".internal","executions",result.ExecutionId,"state.json");
            var inputs = Path.Combine(Path.GetDirectoryName(state)!,"inputs.json");
            var journal = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(state));
            var record = result.Outcome;
            if (result.Receipt is { } receipt && record is not null)
                Snapshot.Require(receipt.GetProperty("peak_memory_bytes").GetInt64() == record.Sample.PeakMemoryBytes);
            var proof = new {
                mode, state=result.State, result.ExecutionId, code_sha256=proposal.GetProperty("code_sha256"),
                manifest_sha256=Snapshot.Digest(File.ReadAllBytes(inputs)),
                environment_sha256=AnalysisEnvironment.ExpectedHash,
                server_state=journal.GetProperty("state"),
                consumed=journal.TryGetProperty("consumed_at", out _),
                sample=record?.Sample, sample_count=samples.Count,
                max_cpu_percent = samples.Count==0 ? 0 : samples.Max(s=>s.CpuPercent),
                residual=record?.RemainingProcesses, error=record?.ErrorCode, exit=record?.ExitCode,
                logs=record?.LogStats, events,
                total_ms=timer.ElapsedMilliseconds,
                staging_cleaned=!Directory.Exists(Path.Combine(reportRoot,".internal","staging",result.ExecutionId)),
                results=File.Exists(check) ? JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(check)) : (JsonElement?)null
            };
            Save(proof);
        }
        catch (Exception ex)
        {
            if (!ct.IsCancellationRequested)
                Save(new { mode, state="error", phase, error=ex.GetType().Name,
                    detail=ex is InvalidOperationException && System.Text.RegularExpressions.Regex.IsMatch(ex.Message, @"^[A-Z_]+$") ? ex.Message : null,
                    trace=new System.Diagnostics.StackTrace(ex).GetFrames().Select(f => f.GetMethod()?.DeclaringType?.Name).Take(12) });
        }
        void Save(object summary)
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(summary,EngineClient.Json);
            File.WriteAllBytes(final+".part",bytes);
            File.Move(final+".part",final);
            if (!ct.IsCancellationRequested)
            {
                owner.Title = "ArkFlow · 격리 시험 결과";
                var report = new TextBox { IsReadOnly=true, TextWrapping=TextWrapping.Wrap, Margin=new Thickness(20),
                    VerticalScrollBarVisibility=ScrollBarVisibility.Auto, Text=JsonSerializer.Serialize(summary,
                        new JsonSerializerOptions(EngineClient.Json) { WriteIndented=true, Encoder=System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }) };
                var surface = new DockPanel { Margin = new Thickness(18) };
                var details = JsonSerializer.Deserialize<JsonElement>(bytes);
                bool passed = details.GetProperty("state").GetString() == "success";
                var heading = new TextBlock
                {
                    Text = passed ? "격리 실행을 완료했습니다" : "격리 시험 결과",
                    FontWeight = FontWeights.SemiBold, FontSize = 23, Margin = new Thickness(20, 6, 20, 12)
                };
                DockPanel.SetDock(heading, Dock.Top);
                surface.Children.Add(heading);
                if (passed)
                {
                    var values = details.GetProperty("results").GetProperty("values");
                    var info = new TextBlock { Margin = new Thickness(20, 0, 20, 0), FontSize = 15,
                        Text = $"Group_A / sample.csv     {values[0]}       ·       Group_B / sample.csv     {values[1]}\n" +
                            "서로 다른 폴더의 값을 확인했습니다. 원본 쓰기와 네트워크 연결은 차단됐습니다." };
                    DockPanel.SetDock(info, Dock.Top);
                    surface.Children.Add(info);
                }
                surface.Children.Add(report);
                owner.Content = surface;
            }
        }
    }
}
