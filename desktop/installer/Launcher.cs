using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.IO.MemoryMappedFiles;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyVersion(Stamp.Version + ".0")]
[assembly: AssemblyFileVersion(Stamp.Version + ".0")]
[assembly: AssemblyInformationalVersion(Stamp.Version)]
[assembly: AssemblyProduct("ArkFlow")]
[assembly: AssemblyTitle("ArkFlow 설치")]

namespace ArkFlow.Desktop
{
    // PKG-01. 원본 설치기의 기본 경로가 부트스트랩과 겹치므로 항상 별도 경로를 지정한다.
    internal static class Launcher
    {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
        private const string RegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\ArkFlow";

        [STAThread]
        private static int Main(string[] args)
        {
            bool trial = args.Length != 0;
            try
            {
                Marshal.ThrowExceptionForHR(SetCurrentProcessExplicitAppUserModelID("ArkFlow.Desktop"));
                string profile;
                if (trial)
                {
                    if (args.Length != 2 || args[0] != "--sandbox") return 2;
                    profile = Path.GetFullPath(args[1]);
                    if (args[1] != profile || !Directory.Exists(profile) || !Deployment.IsTrial(profile)
                        || !Path.GetFileName(profile).StartsWith("ArkFlow-M1C-", StringComparison.Ordinal)
                        || !String.Equals(Path.GetDirectoryName(profile), Path.GetTempPath().TrimEnd('\\'),
                            StringComparison.OrdinalIgnoreCase)) return 2;
                    CheckPath(profile);
                }
                else
                {
                    string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                    if (!Path.IsPathRooted(local)) return 2;
                    profile = Path.Combine(local, "ArkFlow");
                }

                var destination = Deployment.ProgramFolder(profile, trial);
                var target = Path.Combine(destination, "current", "ArkFlow.exe");
                string parameters = trial ? "--sandbox \"" + profile + "\"" : "";
                using (Deployment.Enter(profile))
                {
                    CheckDestination(destination);
                    string home = Path.GetDirectoryName(destination);
                    string programs = trial ? Path.Combine(home, "Programs") :
                        Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                    string desktop = trial ? Path.Combine(home, "Desktop") :
                        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                    ShellLinks.Ensure(programs, target, parameters, false);
                    ShellLinks.Ensure(desktop, target, parameters, false);
                    if (new DriveInfo(Path.GetPathRoot(destination)).AvailableFreeSpace < 1000000000L ||
                        new DriveInfo(Path.GetPathRoot(Path.GetTempPath())).AvailableFreeSpace < 700000000L)
                        throw new IOException();
                    int result = ShowProgress(destination, parameters);
                    if (result != 0) throw new InstallError(result);
                    CheckDestination(destination);
                    if (!File.Exists(target)) throw new IOException();
                    ShellLinks.Ensure(programs, target, parameters, true);
                    ShellLinks.Ensure(desktop, target, parameters, true);
                }
                if (!trial) Process.Start(new ProcessStartInfo(target) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(target) });
                return 0;
            }
            catch (Exception e)
            {
                var failure = e as InstallError;
                int code = failure == null ? 1 : failure.Code;
                if (!trial) MessageBox.Show(code == 3 ?
                    "작업공간을 닫거나 백업하는 데 실패했습니다. 기존 프로그램을 유지합니다." :
                    "설치를 완료할 수 없습니다. 설치 위치, 기존 바로가기 및 디스크 공간을 확인해 주세요.",
                    "ArkFlow", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return code;
            }
        }

        private sealed class InstallError : Exception
        {
            internal readonly int Code;
            internal InstallError(int code) { Code = code; }
        }

        private static void CheckPath(string path)
        {
            for (var p = new DirectoryInfo(path); p != null; p = p.Parent)
                if (p.Exists && (p.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
        }

        private static void RejectLinks(string path)
        {
            foreach (string item in Directory.GetFileSystemEntries(path))
            {
                var flags = File.GetAttributes(item);
                if ((flags & FileAttributes.ReparsePoint) != 0) throw new IOException();
                if ((flags & FileAttributes.Directory) != 0) RejectLinks(item);
            }
        }

        private static void CheckDestination(string path)
        {
            CheckPath(path);
            using (var existing = Registry.CurrentUser.OpenSubKey(RegistryPath))
            {
                bool present = Directory.Exists(path) && Directory.GetFileSystemEntries(path).Length != 0;
                if (existing == null && !present) return;
                if (existing == null || !String.Equals(path, existing.GetValue("InstallLocation") as string,
                        StringComparison.OrdinalIgnoreCase) ||
                    !File.Exists(Path.Combine(path, "Update.exe")) ||
                    !File.Exists(Path.Combine(path, "current", "sq.version"))) throw new IOException();
                // 설치기 소유 경로 밖의 파일 또는 연결 지점이 섞였으면 자동 덮어쓰기를 금지한다.
                foreach (string item in Directory.GetFileSystemEntries(path))
                    switch (Path.GetFileName(item))
                    {
                        case "current": case "packages": case "Update.exe": case "ArkFlow.exe": break;
                        default: throw new IOException();
                    }
                RejectLinks(path);
                CheckPath(Path.Combine(path, "current"));
                if (!File.ReadAllText(Path.Combine(path, "current", "sq.version")).Contains("<id>ArkFlow</id>")) throw new IOException();
            }
        }

        private static int ShowProgress(string path, string arguments)
        {
#if BRAND_SPLASH
            return ReleaseSplash.Show(installing => Install(path, arguments, installing));
#else
            Application.EnableVisualStyles();
            int result = 1;
            using (var window = new Form {
                Text = "ArkFlow", StartPosition = FormStartPosition.CenterScreen,
                ClientSize = new System.Drawing.Size(410, 120), ControlBox = false,
                FormBorderStyle = FormBorderStyle.FixedDialog, BackColor = System.Drawing.Color.White })
            {
                var label = new Label { Text = "작업공간을 확인하고 있습니다.", Width = 370, Height = 24, Top = 26, Left = 24 };
                window.Controls.Add(label);
                window.Controls.Add(new ProgressBar { Left = 24, Top = 70, Height = 8, Width = 362, Style = ProgressBarStyle.Marquee });
                window.Shown += async delegate
                {
                    try
                    {
                        result = await Task.Run(() => Install(path, arguments,
                            () => window.BeginInvoke((Action)(() => label.Text = "ArkFlow를 설치하고 있습니다."))));
                    }
                    catch { result = 1; }
                    finally { window.Close(); }
                };
                Application.Run(window);
            }
            return result;
#endif
        }

        private static int Install(string path, string arguments, Action installing)
        {
            string temp = Path.Combine(Path.GetTempPath(), "ArkFlow-Package-" + Guid.NewGuid().ToString("N"));
            CheckPath(temp);
            if (Directory.Exists(temp)) throw new IOException();
            Directory.CreateDirectory(temp);
            try
            {
                string payload = Path.Combine(temp, "Setup.exe");
                using (var source = Assembly.GetExecutingAssembly().GetManifestResourceStream("Payload"))
                using (var output = new FileStream(payload, FileMode.CreateNew, FileAccess.Write)) source.CopyTo(output);
                using (var input = new FileStream(payload, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var sha = SHA256.Create())
                {
                    if (BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "") != Stamp.Hash) throw new InvalidDataException();
                    // 동일 바이트로 검증한 설치 패키지에서 백업에 필요한 호스트와 서버만 가져온다.
                    using (var mapped = MemoryMappedFile.CreateFromFile(input, null, 0, MemoryMappedFileAccess.Read,
                            HandleInheritability.None, true))
                    using (var view = mapped.CreateViewStream(Stamp.Offset, 0, MemoryMappedFileAccess.Read))
                    using (var zip = new ZipArchive(view, ZipArchiveMode.Read))
                    {
                        const string prefix = "lib/app/";
                        foreach (var item in zip.Entries)
                        {
                            if (!item.FullName.StartsWith(prefix, StringComparison.Ordinal)) continue;
                            string key = item.FullName.Substring(prefix.Length);
                            if (key.Length == 0 || key.EndsWith("/") || key.StartsWith("analysis-pack/") ||
                                key.StartsWith("wwwroot/") || key.StartsWith("notices/") || key == "sq.version") continue;
                            string name = Path.GetFullPath(Path.Combine(temp, key));
                            if (!name.StartsWith(temp + "\\", StringComparison.OrdinalIgnoreCase) ||
                                key.IndexOf(':') >= 0) throw new IOException();
                            Directory.CreateDirectory(Path.GetDirectoryName(name));
                            using (var source = item.Open())
                            using (var dest = new FileStream(name, FileMode.CreateNew, FileAccess.Write)) source.CopyTo(dest);
                        }
                    }
                    if (Run(Path.Combine(temp, "ArkFlow.exe"), "--backup-only " + arguments, temp) != 0) return 3;
                    CheckDestination(path);
                    installing();
                    return Run(payload, "--silent --installto \"" + path + "\" --log \"" + Path.Combine(temp,"setup.log") + "\"", temp) == 0 ? 0 : 4;
                }
            }
            finally
            {
                if ((File.GetAttributes(temp) & FileAttributes.ReparsePoint) == 0)
                    Directory.Delete(temp, true);
            }
        }

        private static int Run(string program, string args, string folder)
        {
            var info = new ProcessStartInfo(program, args) { UseShellExecute = false, WorkingDirectory = folder };
            using (var process = Process.Start(info)) { process.WaitForExit(); return process.ExitCode; }
        }
    }
}
