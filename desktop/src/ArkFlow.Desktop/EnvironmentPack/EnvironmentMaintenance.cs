using System.IO;

namespace ArkFlow.Desktop;

// ENV-01. 명시적 복구는 손상된 같은 버전만 격리한다. 신규 설치는 항상 원래 최종 경로에서 실행한다.
internal sealed partial class AnalysisEnvironment
{
    internal const string LegacyHash = "a6f9ec04a4ef7d18fcb17670ef8879638164987ddd4d78b3d50080d7d2b1f72e";
    internal const string PreviousHash = "dd2c7dcecac19ecd31d20746449f2bf78346ce9879308cc138b9acf6bf0ad990";
    // 고정 공급물과 설치 목록이 표준 환경과 같고 SDK만 다른 버전이다.
    private static readonly (string Hash, string Sdk)[] KnownLegacy = [
        (LegacyHash, "ef31b037ba3be545b576c6b1ae0f89fff0bbb7f2f1179d7ee30326f47167afb7"),
        (PreviousHash, "a97ebc48b755794c683531b044ca8f635727997e2f4f621a09d92b0c1ca873dc")
    ];
    private string Rollback => _home + ".rollback";

    private IEnumerable<(string Directory, string Sdk, byte[] Owner)> LegacyEnvironments()
    {
        foreach (var (hash, sdk) in KnownLegacy)
        {
            if (hash == ExpectedHash) continue;
            var path = Path.Combine(Path.GetDirectoryName(_home)!, hash);
            if (Directory.Exists(path))
                yield return (path, sdk, Owner(hash));
        }
    }

    internal bool HasLegacy()
    {
        foreach (var (path, _, owner) in LegacyEnvironments())
        {
            try
            {
                using var pins = new PackFiles();
                pins.Pin(path);
                CheckOwner(Path.Combine(path, Completed), owner);
                if (!File.Exists(Path.Combine(path, Partial))) return true;
            }
            catch (Exception e) when (e is IOException or InvalidDataException or UnauthorizedAccessException)
            {
                // 확인할 수 없는 경로는 정리 가능 여부 표시에 사용하지 않는다.
            }
        }
        return false;
    }

    private void RemoveLegacy(Pack pack, CancellationToken cancellation)
    {
        foreach (var (path, sdk, owner) in LegacyEnvironments())
        {
            var files = new Dictionary<string, string>(pack.Files) { ["Lib/site-packages/arkflow.py"] = sdk };
            ChangeTree(path, pack with { Files = files }, owner, Completed, cancellation: cancellation);
        }
    }

    private bool RotateDamaged(Pack pack, byte[] owner, CancellationToken cancellation)
    {
        if (!Directory.Exists(_home)) return false;
        try
        {
            using var pins = new PackFiles();
            pins.Pin(_home);
            if (!File.Exists(Path.Combine(_home, Completed))) return false;
            CheckOwner(Path.Combine(_home, Completed), owner);
            InspectTree(pins, pack, Completed, cancellation);
            return false;
        }
        catch (InvalidDataException)
        {
            // 해시 손상과 누락에만 대응한다. 외부 항목·소유자·링크는 아래 전체 대조에서도 거절된다.
            ChangeTree(_home, pack, owner, Completed, destination: Rollback, cancellation: cancellation);
            return true;
        }
    }

    private void RecoverRepair(Pack pack, byte[] owner)
    {
        if (!Directory.Exists(Rollback)) return;
        using (var previous = new PackFiles(Rollback))
        {
            previous.Pin(Rollback);
            CheckOwner(Path.Combine(Rollback, Completed), owner);
            InspectTree(previous, pack, Completed, default, allowIncomplete: true, directory: Rollback);
            if (!Directory.Exists(_home))
            {
                previous.MoveRoot(_home);
                return;
            }
            bool completed;
            using (var current = new PackFiles())
            {
                current.Pin(_home);
                completed = File.Exists(Path.Combine(_home, Completed));
                if (completed)
                {
                    CheckOwner(Path.Combine(_home, Completed), owner);
                    InspectTree(current, pack, Completed, default);
                }
            }
            if (!completed)
            {
                ChangeTree(_home, pack, owner, Partial);
                previous.MoveRoot(_home);
                return;
            }
        }
        // 이미 완료 표식이 확정된 상태에서 중단된 경우다.
        ChangeTree(Rollback, pack, owner, Completed);
    }

    private void ChangeTree(string path, Pack pack, byte[] owner, string marker,
        string? destination = null, CancellationToken cancellation = default)
    {
        using var pins = new PackFiles(path, removing: destination is null);
        pins.Pin(path);
        string stamp = Path.Combine(path, marker);
        CheckOwner(stamp, owner);
        InspectTree(pins, pack, marker, cancellation, allowIncomplete: path == _home || path == Rollback, directory: path);
        cancellation.ThrowIfCancellationRequested();
        // 검사가 모두 끝난 뒤 파일을 변경하는 동안에는 취소로 반쪽 정리가 되지 않게 한다.
        if (destination != null) pins.MoveRoot(destination);
        else pins.RemoveRoot(stamp, owner);
    }
}
