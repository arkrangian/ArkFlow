using System;
using System.IO;
using System.Text;
using System.Threading;

internal static class ConvertSample
{
    private static int Main(string[] args)
    {
        try { return Convert(args); }
        catch { return 99; }
    }

    private static int Convert(string[] args)
    {
        string input = null, output = null, option = null;
        bool work = false;
        for (int i = 0; i < args.Length; ++i)
        {
            if (args[i] == "--input") input = args[++i];
            else if (args[i] == "--output") output = args[++i];
            else if (args[i] == "--out-dir") output = Path.Combine(args[++i], "result.csv");
            else if (args[i] == "--work") work = true;
            else if (args[i] == "--name") { if (args[++i] != "two words") return 96; }
            else if (args[i].StartsWith("--")) option = args[i].Substring(2);
            else if (input == null) input = args[i];
            else return 97;
        }
        if (input == null || !Path.GetFileName(input).StartsWith("input_0001.")) return 98;
        if (output == null)
            output = work ? "result.csv" : Path.Combine(Path.GetDirectoryName(input), "result.csv");
        string text = File.ReadAllText(input).Trim();
        string mode = option ?? text;
        if (mode == "fail") return 42;
        if (mode == "wait") Thread.Sleep(20000);
        if (mode == "delay") Thread.Sleep(2000);
        if (mode == "zero") return 0;
        if (mode == "edit")
        {
            try { File.AppendAllText(input, "changed"); return 21; }
            catch (UnauthorizedAccessException) { }
            catch (IOException) { }
            try { File.Delete(input); return 22; }
            catch (UnauthorizedAccessException) { }
            catch (IOException) { }
        }
        int x;
        if (!int.TryParse(text, out x)) x = 15;
        string data = "sample\n" + SampleMath.Twice(x) + "\n";
        if (mode == "invalid") data = "sample\n\"bad\n";
        if (mode == "ragged") data = "Field,Value\n3\n4,5,6\n";
        if (mode == "large") data += new string('a', 100000) + "\n";
        File.WriteAllText(output, data, new UTF8Encoding(false));
        if (mode == "two")
            File.WriteAllText(Path.Combine(Path.GetDirectoryName(Path.GetFullPath(output)), "extra.csv"), data);
        return 0;
    }
}
