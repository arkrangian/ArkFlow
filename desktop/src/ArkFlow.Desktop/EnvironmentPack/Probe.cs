using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

internal sealed partial class AnalysisEnvironment
{
    // 사용자 코드와 승인 대상은 이 단계에 전달하지 않는다. 해시가 고정된 설치본만 실행한다.
    internal const string Diagnostic = """
        import importlib.metadata as metadata
        import sys
        from pip._vendor.packaging.requirements import Requirement
        import numpy, pandas, openpyxl, arkflow

        assert sys.version_info[:3] == (3, 14, 11)
        for name in ("numpy", "pandas", "openpyxl", "python-dateutil", "tzdata", "et-xmlfile", "six"):
            for value in metadata.requires(name) or ():
                dependency = Requirement(value)
                if not dependency.marker or dependency.marker.evaluate({"extra": ""}):
                    assert dependency.specifier.contains(metadata.version(dependency.name))
        item, = arkflow.inputs()
        label, = arkflow.input_meta()
        assert label["id"] == "src_01" and label["kind"] == "file"
        assert item.read_bytes() == b"verified"
        try:
            item.write_bytes(b"denied")
        except PermissionError:
            pass
        else:
            raise RuntimeError("입력 사본 보호 실패")
        assert item.read_bytes() == b"verified"
        try:
            arkflow.save_output("probe.csv", "a,b\n1,2\n")
        except OSError as error:
            raise SystemExit(74 if error.errno == 28 else 73)
        arkflow.stage("probe_ok")
        """;

    private async Task ProbeAsync(string python, CancellationToken cancellation)
    {
        var checks = Path.Combine(_dataRoot, "Analysis", "checks");
        var id = Guid.NewGuid().ToString("N");
        string directory = Path.Combine(checks, id);
        string stage = Path.Combine(directory, "stage");
        string record = Path.Combine(directory, "record");
        string source = Path.Combine(stage, "input", "src_01", "probe.txt");
        using var pins = new PackFiles();
        pins.Pin(checks, true);
        if (Directory.Exists(directory))
            throw new IOException("점검 경로에 다른 기록이 있습니다.");
        Directory.CreateDirectory(record);
        Directory.CreateDirectory(Path.GetDirectoryName(source)!);
        File.WriteAllBytes(source, "verified"u8);
        File.WriteAllText(Path.Combine(stage, "script.py"), Diagnostic, new UTF8Encoding(false));
        var input = new RunInput("src_01", "file", "probe.txt",
            Convert.ToHexStringLower(SHA256.HashData("verified"u8)), source);
        var job = new IsolatedRun(id, _home, python, stage, record, [input]);
        var receipt = new ProbeReceipt();
        var outcome = await AnalysisRunner.RunAsync(job, _ => Task.FromResult(true), cancellation,
            onEvent: receipt.Observe).ConfigureAwait(false);
        // 격리가 남아 있으면 복구에 필요한 저널과 사본을 보존한다.
        if (outcome.RemainingProcesses != 0 || outcome.ErrorCode == "RECOVERY_REQUIRED" ||
            File.Exists(Path.Combine(record, AnalysisIsolation.FileName)))
            throw RunDiagnostic.Recovery(RunPhase.Probe).Mark(new IOException("분석 환경 격리 점검의 복구가 필요합니다."));

        bool verified = false;
        try
        {
            cancellation.ThrowIfCancellationRequested();
            receipt.Verify(outcome, stage);
            verified = true;
        }
        finally
        {
            try { await CleanupProbeAsync(directory).ConfigureAwait(false); }
            catch (IOException) when (!verified) { /* 최초 실패의 진단을 유지한다. */ }
        }
    }

    internal sealed class ProbeReceipt
    {
        private bool _ready;
        private bool _registered;

        public void Observe(string line)
        {
            using var message = JsonDocument.Parse(line);
            var value = message.RootElement;
            switch (value.GetProperty("type").GetString())
            {
                case "stage": _ready |= value.GetProperty("text").GetString() == "probe_ok"; break;
                case "register_output": _registered |= value.GetProperty("path").GetString() == "probe.csv"; break;
            }
        }

        public void Verify(RunOutcome outcome, string stage)
        {
            if (outcome.ExitCode == 73)
                throw RunDiagnostic.OutputProbeWrite.Mark(new IOException("격리된 출력 파일을 기록할 수 없습니다."));
            if (outcome.ExitCode == 74)
                throw RunDiagnostic.LowSpace(RunPhase.Probe).Mark(new IOException("저장 공간이 부족합니다."));
            if (outcome.State != "success" || outcome.ExitCode != 0 || outcome.ErrorCode is not null)
                throw new InvalidDataException("격리 환경에서 분석 모듈 또는 읽기 전용 입력을 확인하지 못했습니다.");

            // 실행 종료 후 실제 게시와 같은 고정 핸들로 내용과 형식을 모두 확인한다.
            try
            {
                using var pins = new VerifiedPaths();
                string path = Path.Combine(stage, "output", "probe.csv");
                var (stream, identity) = pins.Read(path);
                ReadOnlySpan<byte> expected = "a,b\n1,2\n"u8;
                if (identity.Size != expected.Length) throw new InvalidDataException();
                Span<byte> bytes = stackalloc byte[expected.Length];
                stream.ReadExactly(bytes);
                if (!bytes.SequenceEqual(expected)) throw new InvalidDataException();
                ResultValidation.Check("probe.csv", stream, allowVariableCsvWidth: true);
                VerifiedPaths.Recheck(stream, path, identity);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidDataException)
            {
                throw RunDiagnostic.OutputProbeRead.Mark(error);
            }
            if (!_ready || !_registered)
                throw new InvalidDataException("격리 환경에서 출력 등록과 완료 신호를 모두 확인하지 못했습니다.");
        }
    }

    internal static async Task CleanupProbeAsync(string directory)
    {
        const int attempts = 5;
        for (int attempt = 1; ; attempt++)
        {
            try
            {
                Directory.Delete(directory, true);
                return;
            }
            catch (DirectoryNotFoundException) when (!Directory.Exists(directory)) { return; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                if (attempt == attempts)
                    throw RunDiagnostic.OutputProbeCleanup.Mark(new IOException("출력 점검 폴더를 정리할 수 없습니다.", error));
                await Task.Delay(100).ConfigureAwait(false);
            }
        }
    }
}
