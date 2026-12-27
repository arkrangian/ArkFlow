using System.ComponentModel;
using System.IO;

namespace ArkFlow.Desktop;

internal enum RunPhase { InspectPack, InspectTree, Install, Probe, Stage, Run, ValidateOutput, Publish }

// 외부 경로, 예외 메시지, 도구 출력은 진단으로 복사하지 않는다.
// 원래 예외 형식과 호출 스택을 유지하며 가장 먼저 확인한 실패 단계를 전달한다.
internal sealed class RunDiagnostic
{
    private static readonly object Key = new();
    private static readonly string Version = typeof(RunDiagnostic).Assembly.GetName().Version!.ToString(3);
    public string Stage { get; }
    public string Code { get; }
    public string Text { get; }
    public string Guidance { get; }

    private RunDiagnostic(RunPhase stage, string code, string detail, string guidance)
    {
        Stage = stage.ToString();
        Code = code;
        Guidance = guidance;
        Text = $"app={Version} | stage={Stage} | code={code} | env={AnalysisEnvironment.ExpectedHash[..12]} | detail={detail}";
    }

    internal T Mark<T>(T error) where T : Exception
    {
        if (!error.Data.Contains(Key)) error.Data[Key] = this;
        return error;
    }

    public static RunDiagnostic UnexpectedEntry => new(RunPhase.InspectTree, "ENV_CORRUPT", "unexpected_entry",
        "분석 환경에 등록되지 않은 파일이 있습니다. 환경을 점검한 후 복구해 주세요.");
    public static RunDiagnostic OutputProbeWrite => new(RunPhase.Probe, "PATH_BLOCKED", "output_probe_write_failed",
        "격리 환경에서 점검용 CSV를 기록할 수 없습니다. 저장 위치의 쓰기 권한을 확인해 주세요.");
    public static RunDiagnostic OutputProbeRead => new(RunPhase.Probe, "PATH_BLOCKED", "output_probe_read_failed",
        "점검용 CSV를 읽을 수 없거나 내용이 일치하지 않습니다. 파일 접근 권한과 보안 정책을 확인해 주세요.");
    public static RunDiagnostic OutputProbeCleanup => new(RunPhase.Probe, "PATH_BLOCKED", "output_probe_cleanup_failed",
        "출력 점검 폴더를 정리할 수 없습니다. 파일을 사용하는 프로그램을 닫고 다시 시도해 주세요.");
    public static RunDiagnostic LowSpace(RunPhase stage) => new(stage, "DISK_LOW", "space_low",
        "데이터 저장 드라이브의 여유 공간이 부족합니다. 공간을 확보한 후 다시 시도해 주세요.");
    public static RunDiagnostic Recovery(RunPhase stage) => new(stage, "RECOVERY_REQUIRED", "recovery_needed",
        "이전 분석의 격리 상태를 확인할 수 없습니다. 원본을 보존한 채 앱을 다시 열어 복구해 주세요.");
    public static RunDiagnostic Blocked(RunPhase stage) => new(stage, "PATH_BLOCKED", "access_denied",
        "분석 경로에 접근할 수 없습니다. 저장 위치의 권한과 연결된 폴더 여부를 확인해 주세요.");

    public static RunDiagnostic Describe(Exception error, RunPhase stage)
    {
        if (error.Data[Key] is RunDiagnostic first) return first;
        int status = error is Win32Exception native ? native.NativeErrorCode : error.HResult & 0xffff;
        if (error is IOException or Win32Exception && status is 39 or 112) return LowSpace(stage);
        if (error is UnauthorizedAccessException or PathTooLongException ||
            error is IOException or Win32Exception && status is 5 or 32 or 33) return Blocked(stage);
        if (error is InvalidOperationException { Message: "RECOVERY_REQUIRED" }) return Recovery(stage);
        return At(stage);
    }

    public static RunDiagnostic At(RunPhase stage) => stage switch
    {
        RunPhase.InspectPack => new(stage, "PACK_MISMATCH", "pack_invalid",
            "설치본의 분석팩이 누락되었거나 검증에 실패했습니다. 같은 버전의 설치본을 다시 설치해 주세요."),
        RunPhase.InspectTree or RunPhase.Install => new(stage, "ENV_CORRUPT", "tree_invalid",
            "분석 환경 파일을 확인하지 못했습니다. 환경을 점검한 후 복구해 주세요."),
        RunPhase.Probe or RunPhase.Run => new(stage, "ISOLATION_FAILED", "isolation_failed",
            "격리 실행을 확인할 수 없어 중단했습니다. 분석 환경과 Windows 보안 설정을 확인해 주세요."),
        RunPhase.ValidateOutput or RunPhase.Publish => new(stage, "INVALID_OUTPUT", "output_invalid",
            "결과 파일을 확인하거나 게시할 수 없습니다. 형식과 크기, 출력 경로를 확인해 주세요."),
        _ => new(stage, "STAGE_FAILED", "stage_failed",
            "실행 준비를 마치지 못했습니다. 입력 파일의 변경 여부와 저장 위치를 확인한 후 다시 시도해 주세요.")
    };

    public static RunDiagnostic ForRun(RunOutcome? outcome)
    {
        if (outcome is { ErrorCode: "RECOVERY_REQUIRED" } or { RemainingProcesses: not 0 })
            return Recovery(RunPhase.Run);
        if (outcome?.Diagnostic != null) return outcome.Diagnostic;
        return outcome?.ErrorCode switch
        {
            "INVALID_OUTPUT" => At(RunPhase.ValidateOutput),
            "LIMIT" => new(RunPhase.Run, "LIMIT", "limit_reached",
                "실행 제한에 도달했습니다. 입력 규모나 출력 크기를 줄여 주세요."),
            "PROCESS_ERROR" => new(RunPhase.Run, "PROCESS_ERROR", "process_error",
                "분석이 오류로 종료되었습니다. 실행 기록에서 오류 내용을 확인해 주세요."),
            _ when outcome?.State == "success" => At(RunPhase.Publish),
            _ => At(RunPhase.Run)
        };
    }
}
