using System.IO;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class BatchTests : IDisposable
{
    private static string Id() => Guid.NewGuid().ToString("D");
    private readonly string _root = Path.Combine(Path.GetTempPath(), "ArkFlow-" + Id());
    private readonly string _project = Id();
    private readonly string _batch = Id();
    private string Base => Path.Combine(_root, "Workspace", "projects", _project);
    private string Output => Path.Combine(Base, "Data_Folder", "output", _batch);
    private string FileName => Path.Combine(Base, ".internal", "executions", _batch, "batch.json");
    private static readonly byte[] Sample = "sample\n12\n"u8.ToArray();
    private static string Hash => Snapshot.Digest(Sample);
    private BatchRecord Record => new(_project, _batch, "sample", Hash, Hash, Hash, _project,
        Enumerable.Range(1,30).Select(i => new BatchItem($"P{i:000}")).ToArray());

    private string Materialize(string directory)
    {
        Directory.CreateDirectory(directory);
        File.WriteAllBytes(Path.Combine(directory, "result.csv"), Sample);
        return directory;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void BAT_02_RecoverPublicationEitherSideOfMove(bool moved)
    {
        using (var journal = new BatchJournal(Base, _batch, Record))
        {
            journal.Begin(0, Id(), Id(), Id());
            journal.Publishing(0, Hash, Sample.Length);
        }
        if (moved) Materialize(Path.Combine(Output, "P001"));
        using var restart = new BatchJournal(Base, _batch);
        restart.Reconcile();
        Assert.Equal(moved ? "success" : "stopped", restart.Data.Items[0].State);
        Assert.Equal(moved ? 1 : 0, restart.Completed.Length);
        restart.Reconcile();
        Assert.Equal(moved ? 1 : 0, restart.Completed.Length);
    }

    [Fact]
    public void BAT_02_UnexpectedPublishedHashBlocksRecoveryWithoutOverwrite()
    {
        using (var journal = new BatchJournal(Base,_batch,Record))
        {
            journal.Begin(0,Id(),Id(),Id());
            journal.Publishing(0,Hash,Sample.Length);
        }
        string file = Path.Combine(Materialize(Path.Combine(Output,"P001")), "result.csv");
        File.WriteAllText(file,"sample\n13\n");
        using var restart = new BatchJournal(Base,_batch,Record);
        Assert.Throws<InvalidDataException>(restart.Reconcile);
        Assert.Equal("sample\n13\n", File.ReadAllText(file));
        Assert.Empty(restart.Completed);
    }

    [Theory]
    [InlineData("failed")]
    [InlineData("stopped")]
    [InlineData("running")]
    public void BAT_01_BAT_02_FirstFourteenPreservedNewAttemptRemainingOnly(string interruption)
    {
        string first = Id(), proposal = Id();
        using (var journal = new BatchJournal(Base,_batch,Record))
        {
            for(int i = 0; i < 14; ++i)
            {
                journal.Begin(i,proposal,first,Id());
                journal.Publish(i, Materialize(Path.Combine(_root, Id())), new("result.csv",Sample.Length,Hash));
            }
            journal.Begin(14,proposal,first,Id());
            if(interruption != "running") journal.Abort(14, interruption == "stopped","STOPPED");
        }
        string raw = File.ReadAllText(FileName);
        foreach (string forbidden in new[] { "argv", "command", "exe_path", "approval", "dll", _root })
            Assert.DoesNotContain(forbidden,raw,StringComparison.OrdinalIgnoreCase);
        Assert.Throws<InvalidDataException>(() => new BatchJournal(Base,_batch,Record with { ConfigSha256 = new string('b',64) }));
        Assert.Throws<InvalidDataException>(() => new BatchJournal(Base,_batch,Record with { ManifestSha256 = new string('c',64) }));
        using var resume = new BatchJournal(Base,_batch,Record);
        resume.Reconcile();
        Assert.Equal(14,resume.Completed.Length);
        Assert.Throws<InvalidDataException>(() => resume.Begin(0,Id(),Id(),Id()));
        var fresh = Id();
        for (int i = 14; i < 30; ++i)
        {
            resume.Begin(i,Id(),fresh,Id());
            resume.Publish(i,Materialize(Path.Combine(_root,Id())),new("result.csv",Sample.Length,Hash));
        }
        Assert.Equal(30,resume.Completed.Length);
        Assert.Equal(30,resume.Data.Items.Select(x => x.ChildExecutionId).Distinct().Count());
        Assert.All(resume.Data.Items.Take(14), item => Assert.Equal(first,item.ExecutionId));
        Assert.All(resume.Data.Items.Skip(14), item => Assert.Equal(fresh,item.ExecutionId));
    }

    [Fact]
    public void SEL_01_ExactSnapshotAndStrictPairs()
    {
        Source[] sources = new[] {"a","b"}.Select(name => new Source(name,"folder",name,name,"1",Hash,
            [new("s.csv",Sample.Length,Hash),new("t.csv",Sample.Length,Hash)])).ToArray();
        var pair = new SelectionPair("P001",new("a","s.csv"),new("b","s.csv"));
        SelectionPair[] Read(params SelectionPair[] pairs) => Selection.Parse(
            new MemoryStream(JsonSerializer.SerializeToUtf8Bytes(new Selection(2,pairs), EngineClient.Json)),sources);
        Assert.Equal(pair,Assert.Single(Read(pair)));
        Assert.Throws<InvalidDataException>(() => Read(pair,pair with { PairId="P002" }));
        Assert.Throws<InvalidDataException>(() => Read(pair,pair with { PairId="p001", Source=new("a","t.csv"), ToolInput=new("b","t.csv") }));
        Assert.Throws<InvalidDataException>(() => Read(pair with { Source=new("a","../s.csv") }));
        Assert.Throws<InvalidDataException>(() => Read(pair with { PairId="COM1" }));
        Assert.Throws<InvalidDataException>(() => Selection.Parse(new MemoryStream(new byte[1048577]),sources));
        Assert.Throws<JsonException>(() => Selection.Parse(new MemoryStream(Encoding.UTF8.GetBytes(
            "{\"schema\":2,\"schema\":2,\"pairs\":[]}")),sources));
    }

    [Fact]
    public void BRG_01_API_05_ToolTestAndCatalogRemainNative()
    {
        var prefix = "http://127.0.0.1:7091/api/v1/";
        Assert.False(WorkbenchPolicy.Allows(prefix+"tools/catalog",7091,"PUT"));
        Assert.False(WorkbenchPolicy.Allows(prefix+$"projects/{_project}/tools/test-proposals",7091,"POST"));
        Assert.True(WorkbenchPolicy.Allows(prefix+$"batches/{_batch}/resume",7091,"POST"));
        var session = new BridgeSession(1) {Ready=true};
        ToolsRequest Parse(object payload, int count=0) => session.Read(JsonSerializer.Serialize(new
        {
            v=1,request_id=session.Generation+"."+Id(),command="tool_settings",payload
        }),count).Tools();
        Assert.Equal(_project,Parse(new {project_id=_project,action="manage"}).ProjectId);
        Assert.Throws<JsonException>(() => Parse(new {project_id=_project,action="manage",argv="x"}));
        Assert.Throws<JsonException>(() => Parse(new {project_id=_project,action="execute"}));
        Assert.Throws<JsonException>(() => Parse(new {project_id=_project,action="list"},1));
    }

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root,true);
    }
}
