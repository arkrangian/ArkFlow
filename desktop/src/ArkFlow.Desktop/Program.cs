using System.IO;
using System.Runtime.InteropServices;
using System.Windows;

namespace ArkFlow.Desktop;

internal static class Program
{
    internal const string AppId = "ArkFlow.Desktop";

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    internal static void SetIdentity() =>
        Marshal.ThrowExceptionForHR(SetCurrentProcessExplicitAppUserModelID(AppId));

    [STAThread]
    public static int Main(string[] args)
    {
        bool backup = args is ["--backup-only", ..];
        try
        {
            SetIdentity();
#if ISOLATION_ACCEPTANCE
            if (args is not ["--sandbox", _]) return 2;
#endif
            // 설치 훅에서는 사용자 프로필과 웹 런타임을 열지 않는다.
            if (!backup && args is not ["--sandbox", ..] && File.Exists(Path.Combine(AppContext.BaseDirectory, "sq.version")))
            {
                Velopack.VelopackApp.Build().SetAutoApplyOnStartup(false).SetAppUserModelId(AppId).Run();
                if (args.Length > 0) return 2;
            }
            if (backup) args = args[1..];
            // 셸이 격리 설치본의 바로가기 인자를 유실해도 실사용 프로필로 전환하지 않는다.
            if (args.Length == 0 && File.Exists(Path.Combine(AppContext.BaseDirectory, "sq.version")) &&
                !Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory).Equals(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "ArkFlowApp", "current"), StringComparison.OrdinalIgnoreCase)) return 2;
            string profile = WorkspaceLocation.Resolve(args);
            bool sandbox = args.Length != 0;
            var installRoot = Deployment.ProgramFolder(profile, sandbox);
            using var gate = backup ? null : Deployment.Enter(profile);
            using var bootstrap = new Bootstrap(profile, sandbox, installRoot);
            using var instance = SingleInstance.Open(profile, replace: backup);
            if (instance is null) return backup ? 3 : 0;
            if (backup)
            {
                bootstrap.Backup();
                return 0;
            }

            bool prompt = !sandbox || Deployment.IsTrial(profile);
            var app = new Application { ShutdownMode = ShutdownMode.OnMainWindowClose };
            var window = new MainWindow(bootstrap, prompt);
            instance.Listen(() => app.Dispatcher.InvokeAsync(window.BringForward),
                            () => app.Dispatcher.InvokeAsync(window.Close));
            gate!.Dispose();
            return app.Run(window);
        }
        catch (ArgumentException)
        {
            // 잘못된 진단 인자를 기본 작업공간으로 대신하지 않는다.
            return 2;
        }
        catch
        {
            if (backup || args.Length > 0) return 1;
            MessageBox.Show("작업공간을 열 수 없습니다. 다른 세션에서 사용 중이거나 설치를 진행 중인지 확인해 주세요.",
                "ArkFlow", MessageBoxButton.OK, MessageBoxImage.Warning);
            return 1;
        }
    }
}

internal static class WorkspaceLocation
{
    public static string Resolve(string[] args)
    {
        if (args.Length == 0)
        {
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(local))
                throw new IOException();
            return Path.Combine(local, "ArkFlow");
        }

        if (args is not ["--sandbox", var candidate] || !Path.IsPathFullyQualified(candidate) ||
            candidate.StartsWith(@"\\", StringComparison.Ordinal))
            throw new ArgumentException();

        var folder = new DirectoryInfo(Path.TrimEndingDirectorySeparator(Path.GetFullPath(candidate)));
        var parent = folder.Parent;
        bool inSandbox = parent?.Name.Equals("profiles", StringComparison.OrdinalIgnoreCase) == true &&
            (parent.Parent?.Name.ToLowerInvariant() is "m1a" or "m1b" or "m1c" or "m2" or "m3" or "m4" or "m5" or "v111" or "v112" or "v113" or "v114" or "v120" or "v121" or "v122") &&
            parent.Parent.Parent?.Name.Equals("sandbox", StringComparison.OrdinalIgnoreCase) == true;
        bool temporary = parent?.FullName.Equals(Path.TrimEndingDirectorySeparator(Path.GetTempPath()),
            StringComparison.OrdinalIgnoreCase) == true &&
            (folder.Name.StartsWith("ArkFlow-M1A-", StringComparison.OrdinalIgnoreCase) ||
             folder.Name.StartsWith("ArkFlow-M1B-", StringComparison.OrdinalIgnoreCase) ||
             Deployment.IsTrial(folder.FullName));
        if (!inSandbox && !temporary)
            throw new ArgumentException();

        for (var dir = folder; dir is not null; dir = dir.Parent)
        {
            if (!dir.Exists || dir.Attributes.HasFlag(FileAttributes.ReparsePoint))
                throw new ArgumentException();
        }
        return folder.FullName;
    }
}
