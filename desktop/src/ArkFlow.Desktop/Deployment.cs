using System;
using System.IO;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace ArkFlow.Desktop
{
    // 설치기와 앱이 같은 사용자·프로필의 기동 및 교체 시작점을 직렬화한다.
    internal static class Deployment
    {
        public static bool IsTrial(string profile)
        {
            var dir = new DirectoryInfo(profile);
            Guid id;
            return (dir.Parent != null && dir.Parent.Name == "profiles" && dir.Parent.Parent != null &&
                    dir.Parent.Parent.Name == "m1c" && Guid.TryParseExact(dir.Name, "N", out id)) ||
                   (dir.Name.StartsWith("ArkFlow-M1C-", StringComparison.OrdinalIgnoreCase) &&
                    Guid.TryParseExact(dir.Name.Substring(12), "N", out id));
        }

        public static string ProgramFolder(string profile, bool sandbox)
        {
            var home = Path.GetDirectoryName(profile);
            if (home == null) throw new IOException();
            if (sandbox) home = Path.Combine(home, "ArkFlow-Install-" + Path.GetFileName(profile));
            return Path.Combine(home, "ArkFlowApp");
        }

        public static IDisposable Enter(string profile)
        {
            using (var user = WindowsIdentity.GetCurrent())
            using (var hash = SHA256.Create())
            {
                var sid = user.User;
                if (sid == null) throw new IOException();
                var key = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(profile.ToUpperInvariant())));
                bool created;
                var gate = new Mutex(true, @"Global\ArkFlow.Deploy." + sid.Value + "." + key, out created);
                if (created) return new Release(gate);
                gate.Dispose();
                throw new IOException("설치 또는 기동이 진행 중입니다.");
            }
        }

        private sealed class Release : IDisposable
        {
            private readonly Mutex gate;
            private bool released;
            internal Release(Mutex mutex) { gate = mutex; }
            public void Dispose()
            {
                if (released) return;
                gate.ReleaseMutex();
                gate.Dispose();
                released = true;
            }
        }
    }
}
