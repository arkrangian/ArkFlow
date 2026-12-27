using System.IO;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class SnapshotTests
{
    private static string Id() => Guid.NewGuid().ToString("D");
    private static readonly ExecutionRequest Request = new(Id(), Id(), Id(), 2);
    private static readonly byte[] Sample = "표본"u8.ToArray();
    private const string Code = "print('합성 입력')\n";

    private static Plan MakePlan(string? original = null)
    {
        using var pins = new VerifiedPaths();
        string version = new string('d', 64);
        if (original != null)
        {
            var (stream, id) = pins.Read(original);
            version = Snapshot.EntryVersion(stream, id);
        }
        var file = new SourceFile("sample.txt", Sample.Length, version, EntryVersion: version);
        var source = new Source("src_01", "file", file.RelativePath, file.RelativePath,
            version, file.Sha256, [file]);
        var manifest = JsonSerializer.SerializeToUtf8Bytes(new[] { source }, EngineClient.Json);
        return new(Request.ProposalId, Request.ConversationId, 2, "run_python", "입력 읽기",
            ["src_01"], Code, Snapshot.Digest(Encoding.UTF8.GetBytes(Code)),
            new(2L << 30, 600000, 600000, 4L << 30, 200),
            DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds(), "prepared", Request.ProjectId!,
            Id(), Id(), AnalysisEnvironment.ExpectedHash, Snapshot.Digest(manifest), Convert.ToBase64String(manifest));
    }

    private static JsonElement Wrap(Plan plan, string? checksum = null)
    {
        byte[] raw = JsonSerializer.SerializeToUtf8Bytes(plan, EngineClient.Json);
        return JsonSerializer.SerializeToElement(new
        {
            plan_bytes_base64 = Convert.ToBase64String(raw),
            plan_sha256 = checksum ?? Snapshot.Digest(raw)
        });
    }

    [Fact]
    public void ISO_01_EnvelopeAndPlanAreIndependentlyChecked()
    {
        var p = MakePlan();
        using var valid = new Snapshot(Wrap(p), Request);
        Assert.Throws<InvalidDataException>(() => new Snapshot(Wrap(p,"bad"), Request));
        foreach (var invalid in new[] {
            p with { ProjectId=Id() }, p with { Generation=1 }, p with { ConversationId=Id() },
            p with { ProposalId=Id() }, p with { ManifestSha256="a" }, p with { Code=Code.Trim() },
            p with { Inputs=["src_02"] }, p with { Limits=p.Limits with { CpuMs=600001 } },
            p with { Limits=p.Limits with { MemoryBytes=(2L << 30) + 1 } },
            p with { Limits=p.Limits with { WallMs=600001 } },
            p with { ExecutionId=".." }, p with { ExpiresAt=0 }, p with { EnvironmentSha256="b" }
        })
            Assert.Throws<InvalidDataException>(() => new Snapshot(Wrap(invalid), Request));
    }

    [Fact]
    public void ISO_03_UnexpectedStagedFileCannotBeApproved()
    {
        var root = Directory.CreateTempSubdirectory("ArkFlow-Input-");
        try
        {
            var project = root.CreateSubdirectory(Path.Combine("Workspace", "projects", Request.ProjectId!));
            var data = project.CreateSubdirectory("Data_Folder");
            string original = Path.Combine(data.FullName,"sample.txt");
            File.WriteAllBytes(original, Sample);
            var p = MakePlan(original);
            project.CreateSubdirectory(Path.Combine(".internal","executions",p.ExecutionId));
            project.CreateSubdirectory(Path.Combine(".internal","staging",p.ExecutionId));
            using var snap = new Snapshot(Wrap(p), Request);
            var run = snap.Stage(root.FullName, Path.Combine(root.FullName,"python.exe"), default);
            snap.VerifyStaged(default);
            Assert.Equal(Code, File.ReadAllText(Path.Combine(run.StageRoot, "script.py")));
            // 승인 창을 열 때 원본·일반 사본 파일 핸들은 닫혀 있고 읽기는 사본만 사용한다.
            string staged = Assert.Single(run.Inputs).Path;
            using (File.Open(staged, FileMode.Open, FileAccess.Read, FileShare.None)) { }
            File.WriteAllBytes(original, []);
            Assert.Equal(Sample, File.ReadAllBytes(staged));
            snap.VerifyStaged(default);
            Assert.Throws<IOException>(() => File.WriteAllBytes(Path.Combine(run.StageRoot, "script.py"), []));
            Assert.Throws<IOException>(() => Directory.Move(data.FullName, data.FullName + "-renamed"));
            File.WriteAllText(Path.Combine(run.StageRoot, "input", "extra.txt"), "추가");
            Assert.Throws<InvalidDataException>(() => snap.VerifyStaged(default));
            File.Delete(Path.Combine(run.StageRoot, "input", "extra.txt"));
            File.WriteAllBytes(staged, []);
            Assert.Throws<InvalidDataException>(() => snap.VerifyStaged(default));
            Assert.Empty(File.ReadAllBytes(original));
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public void ISO_01_ChangedMetadataFailsBeforeStagingEvenWithSameSize()
    {
        var root = Directory.CreateTempSubdirectory("ArkFlow-Input-");
        try
        {
            var project = root.CreateSubdirectory(Path.Combine("Workspace", "projects", Request.ProjectId!));
            string original = Path.Combine(project.CreateSubdirectory("Data_Folder").FullName, "sample.txt");
            File.WriteAllBytes(original, Sample);
            var p = MakePlan(original);
            project.CreateSubdirectory(Path.Combine(".internal", "executions", p.ExecutionId));
            project.CreateSubdirectory(Path.Combine(".internal", "staging", p.ExecutionId));
            File.SetLastWriteTimeUtc(original, DateTime.UtcNow.AddHours(-1));
            using var snap = new Snapshot(Wrap(p), Request);
            Assert.Throws<InvalidDataException>(() => snap.Stage(root.FullName, Path.Combine(root.FullName, "python.exe"), default));
        }
        finally { root.Delete(true); }
    }

    [Theory]
    [InlineData("../path")]
    [InlineData("/absolute")]
    [InlineData("sub//empty")]
    [InlineData("sub/CoM1.dat")]
    [InlineData("sub/aux.")]
    [InlineData("sub/name:other")]
    public void DAT_01_NativeChildRejectsAliases(string path) =>
        Assert.Throws<InvalidDataException>(() => VerifiedPaths.Child("base", path));
}
