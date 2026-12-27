using System.ComponentModel;
using System.IO;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class DiagnosticTests
{
    [Theory]
    [InlineData("InspectPack", "PACK_MISMATCH")]
    [InlineData("InspectTree", "ENV_CORRUPT")]
    [InlineData("Install", "ENV_CORRUPT")]
    [InlineData("Probe", "ISOLATION_FAILED")]
    [InlineData("Stage", "STAGE_FAILED")]
    [InlineData("Run", "ISOLATION_FAILED")]
    [InlineData("ValidateOutput", "INVALID_OUTPUT")]
    [InlineData("Publish", "INVALID_OUTPUT")]
    public void ENV_01_OnlyBoundedSummaryIsCopied(string stage, string code)
    {
        var error = new InvalidDataException("token=private nonce=test private-folder/notes.json");
        var first = RunDiagnostic.Describe(error, Enum.Parse<RunPhase>(stage));
        first.Mark(error);
        RunDiagnostic.At(RunPhase.Stage).Mark(error);
        var issue = RunDiagnostic.Describe(error, RunPhase.Run);
        var version = typeof(MainWindow).Assembly.GetName().Version!.ToString(3);
        Assert.Equal(stage, issue.Stage);
        Assert.Equal(code, issue.Code);
        Assert.StartsWith($"app={version} | stage={stage} | code={code} | env={AnalysisEnvironment.ExpectedHash[..12]} | detail=", issue.Text);
        Assert.Matches("detail=[a-z_]+$", issue.Text);
        Assert.DoesNotContain("private", issue.Text);
        Assert.DoesNotContain("nonce", issue.Text);
        Assert.DoesNotContain(AnalysisEnvironment.ExpectedHash, issue.Text);
        Assert.NotEmpty(issue.Guidance);
    }

    [Fact]
    public void ENV_01_DiskPermissionRecoveryAndProbeAreDistinct()
    {
        Assert.Equal("DISK_LOW", RunDiagnostic.Describe(new Win32Exception(112), RunPhase.Install).Code);
        Assert.Equal("DISK_LOW", RunDiagnostic.Describe(new IOException("", unchecked((int)0x80070027)), RunPhase.Stage).Code);
        Assert.Equal("PATH_BLOCKED", RunDiagnostic.Describe(new UnauthorizedAccessException(), RunPhase.Stage).Code);
        Assert.Equal("PATH_BLOCKED", RunDiagnostic.Describe(new Win32Exception(5), RunPhase.Install).Code);
        Assert.Equal("RECOVERY_REQUIRED", RunDiagnostic.Describe(new InvalidOperationException("RECOVERY_REQUIRED"), RunPhase.Run).Code);
        Assert.Equal("Probe", RunDiagnostic.OutputProbeWrite.Stage);
        Assert.EndsWith("detail=output_probe_write_failed", RunDiagnostic.OutputProbeWrite.Text);
    }

    [Theory]
    [InlineData("output_probe_write_failed")]
    [InlineData("output_probe_read_failed")]
    [InlineData("output_probe_cleanup_failed")]
    public void BRG_01_ErrorAndConfirmedFailureKeepDifferentReceipts(string detail)
    {
        var diagnostic = detail switch
        {
            "output_probe_write_failed" => RunDiagnostic.OutputProbeWrite,
            "output_probe_read_failed" => RunDiagnostic.OutputProbeRead,
            _ => RunDiagnostic.OutputProbeCleanup
        };
        var failure = diagnostic.Mark(new IOException("private-folder/probe.csv nonce=private"));
        var version = typeof(MainWindow).Assembly.GetName().Version!.ToString(3);
        Assert.Equal($"app={version} | stage=Probe | code=PATH_BLOCKED | env={AnalysisEnvironment.ExpectedHash[..12]} | detail={detail}",
            RunDiagnostic.Describe(failure, RunPhase.Install).Text);
        var outcome = new RunOutcome("failed", null, "ISOLATION_FAILED", new(0,0,0),
            new { }, new { stderr = "private" }, 0) { Diagnostic = diagnostic };
        var pending = new RunResult("id", "failed", outcome, null);
        JsonElement Reply(RunResult run) => JsonSerializer.SerializeToElement(TrustedPage.ReviewResponse("request", run));
        var before = Reply(pending);
        Assert.False(before.GetProperty("ok").GetBoolean());
        var error = before.GetProperty("error");
        Assert.Equal("Probe", error.GetProperty("stage").GetString());
        Assert.Equal("PATH_BLOCKED", error.GetProperty("code").GetString());
        Assert.Equal(diagnostic.Text, error.GetProperty("diagnostic").GetString());
        var confirmed = pending with { Receipt = JsonSerializer.SerializeToElement(new { }) };
        var after = Reply(confirmed);
        Assert.True(after.GetProperty("ok").GetBoolean());
        Assert.DoesNotContain("private", after.GetRawText());
        var result = after.GetProperty("result");
        Assert.Equal("id", result.GetProperty("execution_id").GetString());
        Assert.Equal("failed", result.GetProperty("state").GetString());
        Assert.Equal(diagnostic.Text, result.GetProperty("diagnostic").GetString());
        Assert.Equal("RECOVERY_REQUIRED", RunDiagnostic.ForRun(outcome with { RemainingProcesses = 1 }).Code);
        Assert.Equal("Publish", RunDiagnostic.ForRun(outcome with { State = "success", ErrorCode = null, Diagnostic = null }).Stage);
        Assert.False(Reply(confirmed with { State = "success" }).GetProperty("result").TryGetProperty("diagnostic", out _));
    }
}
