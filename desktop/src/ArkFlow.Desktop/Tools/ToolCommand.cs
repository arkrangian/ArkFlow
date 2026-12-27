using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace ArkFlow.Desktop;

// TOOL-01. 한 가지 Windows argv 규칙으로 읽고 쓴다. 셸 또는 환경 변수 확장은 없다.
internal static class ToolCommand
{
    public static string[] Parse(string text)
    {
        if (text.Length is 0 or > 16384 || text.Any(c => char.IsControl(c) && c != '\t'))
            throw new InvalidDataException("명령은 한 줄만 허용됩니다.");
        var result = new List<string>();
        int i = 0;
        while (i < text.Length)
        {
            if (text[i] is ' ' or '\t') { ++i; continue; }
            var word = new StringBuilder();
            bool quoted = false;
            while (i < text.Length && (quoted || text[i] is not (' ' or '\t')))
            {
                int start = i;
                while (i < text.Length && text[i] == '\\') ++i;
                int slashes = i - start;
                if (i < text.Length && text[i] == '"')
                {
                    word.Append('\\', slashes / 2);
                    if ((slashes & 1) != 0) word.Append('"');
                    else
                    {
                        if (quoted && i + 1 < text.Length && text[i + 1] == '"')
                            throw new InvalidDataException("연속된 따옴표를 확인하세요.");
                        quoted = !quoted;
                    }
                    ++i;
                }
                else
                {
                    word.Append('\\', slashes);
                    if (i < text.Length && (quoted || text[i] is not (' ' or '\t'))) word.Append(text[i++]);
                }
            }
            if (quoted) throw new InvalidDataException("닫히지 않은 따옴표입니다.");
            result.Add(word.ToString());
        }
        if (result.Count is 0 or > 64) throw new InvalidDataException("인자 개수를 확인하세요.");
        return result.ToArray();
    }

    public static string Quote(string word)
    {
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in word)
        {
            if (c == '\\') { ++slashes; continue; }
            quoted.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
            slashes = 0;
        }
        return quoted.Append('\\', 2 * slashes).Append('"').ToString();
    }

    public static void CheckArguments(string[] argv)
    {
        if (argv.Count(a => a == "{input}") != 1 ||
            argv.Count(a => a is "{output}" or "{output_dir}") > 1 ||
            argv.Any(a => a is not ("{input}" or "{output}" or "{output_dir}") &&
                (!Regex.IsMatch(a, @"\A[\p{L}\p{Nd}_+-][\p{L}\p{Nd} ._+=,-]{0,255}\z") ||
                 a.Contains("..") || Regex.IsMatch(a,
                     @"\.(?:ps1|bat|cmd|vbs|exe|dll|com|js|wsf|py|sh|msi)(?:\s|\z)", RegexOptions.IgnoreCase))))
            throw new InvalidDataException("입력 1개, 출력 최대 1개, 고정 옵션과 상수만 사용할 수 있습니다.");
    }
}
