using System.Diagnostics;
using System.IO;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace ArkFlow.Desktop;

internal static class ToolImages
{
    // 파일명 변경 외에 내부 버전 리소스·어셈블리 이름도 확인한다.
    private static readonly Regex Relay = new(
        @"(?:^|[^\p{L}\d])(?:cmd|powershell(?:_ise)?|pwsh|conhost|wscript|cscript|mshta|rundll32|regsvr32|msiexec|wmic|msbuild|dotnet|csc|vbc|installutil|wsl|bash|sh|zsh|perl|ruby|lua|py|pythonw?|php|node|deno|javaw?|jjs|curl|certutil|explorer|cmstp|forfiles|schtasks|hh|presentationhost|odbcconf|regasm|regsvcs|msdt|msdeploy|command processor|script host|script interpreter)[.\d]*(?:$|[^\p{L}\d])",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static (string Hash, ToolDll[] Dlls) Read(VerifiedPaths pins, string executable, string[] libraries)
    {
        if (libraries.Length > 32) throw new InvalidDataException();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in libraries)
        {
            string name = Path.GetFileName(path);
            if (!names.Add(name) || !name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase) ||
                SystemLibrary(name)) throw new InvalidDataException("중복되거나 허용할 수 없는 DLL입니다.");
        }
        var dlls = libraries.OrderBy(Path.GetFileName, StringComparer.OrdinalIgnoreCase)
            .Select(path => new ToolDll(Path.GetFileName(path), path, Inspect(path, true))).ToArray();
        return (Inspect(executable, false), dlls);

        string Inspect(string path, bool library)
        {
            if (!Path.IsPathFullyQualified(path) || Path.GetFullPath(path) != path ||
                path.IndexOfAny(['"', '<', '>', '|', '%', '!', '^', '&', ';', '\u0060']) >= 0 ||
                !path.EndsWith(library ? ".dll" : ".exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("로컬 실행 파일과 명시적으로 선택한 DLL만 가능합니다.");
            VerifiedPaths.CheckVolume(path, AppContext.BaseDirectory);
            VerifiedPaths.Child(Path.GetDirectoryName(path)!, Path.GetFileName(path));
            var (f, id) = pins.Read(path);
            if (id.Size is < 64 or > 536870912) throw new InvalidDataException();
            using var pe = new PEReader(f, PEStreamOptions.LeaveOpen);
            var file = pe.PEHeaders.CoffHeader;
            if (pe.PEHeaders.PEHeader is not { } header ||
                file.Machine is not (Machine.Amd64 or Machine.I386) ||
                file.Characteristics.HasFlag(Characteristics.Dll) != library ||
                !file.Characteristics.HasFlag(Characteristics.ExecutableImage) ||
                header.Subsystem is not (Subsystem.WindowsCui or Subsystem.WindowsGui))
                throw new InvalidDataException("지원되는 Windows 실행 파일을 선택하세요.");
            var v = FileVersionInfo.GetVersionInfo(path);
            if (!library && new[]{Path.GetFileName(path), v.OriginalFilename, v.InternalName, v.ProductName, v.FileDescription}
                .Any(n => n != null && Relay.IsMatch(n)))
                throw new InvalidDataException("셸·인터프리터·명령 중계기는 허용하지 않습니다.");
            CheckImports(pe, header.ImportTableDirectory, names, false);
            CheckImports(pe, header.DelayImportTableDirectory, names, true);
            if (pe.HasMetadata)
            {
                var metadata = pe.GetMetadataReader();
                if (!metadata.IsAssembly || !library && Relay.IsMatch(metadata.GetString(metadata.GetAssemblyDefinition().Name)))
                    throw new InvalidDataException();
                foreach (var reference in metadata.AssemblyReferences)
                {
                    var target = metadata.GetAssemblyReference(reference);
                    string n = metadata.GetString(target.Name);
                    string key = Convert.ToHexStringLower(metadata.GetBlobBytes(target.PublicKeyOrToken));
                    if ((n is "mscorlib" or "System" or "netstandard" || n.StartsWith("System.", StringComparison.Ordinal))
                        && key is "b77a5c561934e089" or "b03f5f7f11d50a3a" or "cc7b13ffcd2ddd51") continue;
                    if (!names.Contains(n + ".dll"))
                        throw new InvalidDataException("관리형 종속성을 동반 DLL에 명시하세요.");
                }
            }
            f.Position = 0;
            string hash = Convert.ToHexStringLower(SHA256.HashData(f));
            VerifiedPaths.Recheck(f, path, id);
            return hash;
        }
    }

    private static bool SystemLibrary(string name) =>
        name.StartsWith("api-ms-win-", StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("ext-ms-win-", StringComparison.OrdinalIgnoreCase) ||
        File.Exists(Path.Combine(Environment.SystemDirectory, name));

    private static void CheckImports(PEReader pe, DirectoryEntry dir, HashSet<string> names, bool delayed)
    {
        if (dir.Size == 0 && dir.RelativeVirtualAddress == 0) return;
        int width = delayed ? 32 : 20;
        if (dir.Size < width || dir.Size > 1048576) throw new InvalidDataException();
        var table = pe.GetSectionData(dir.RelativeVirtualAddress).GetReader(0, dir.Size);
        while (table.RemainingBytes >= width)
        {
            int offset = table.Offset;
            if (delayed && table.ReadInt32() is not (0 or 1)) throw new InvalidDataException();
            table.Offset = offset + (delayed ? 4 : 12);
            int rva = table.ReadInt32();
            if (rva == 0) return;
            var raw = pe.GetSectionData(rva).GetReader();
            int len = 0;
            while (raw.ReadByte() != 0) if (++len > 255) throw new InvalidDataException();
            raw.Offset = 0;
            string name = Encoding.ASCII.GetString(raw.ReadBytes(len));
            if (!Regex.IsMatch(name, @"\A[a-zA-Z0-9_+.-]+\.dll\z", RegexOptions.IgnoreCase) ||
                !names.Contains(name) && !SystemLibrary(name))
                throw new InvalidDataException("앱 종속성을 동반 DLL에 명시하세요.");
            table.Offset = offset + width;
        }
        throw new InvalidDataException("잘못된 종속성 목록입니다.");
    }
}
