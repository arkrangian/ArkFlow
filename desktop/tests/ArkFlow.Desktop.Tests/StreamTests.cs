using System.IO;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

[Collection("Isolated desktop")]
public sealed class StreamTests
{
    [Fact]
    public async Task LOG_02_StderrStoresFirstFourMiBAndKeepsDrainingToFinalError()
    {
        var dir = Directory.CreateTempSubdirectory("ArkFlow-Stream-");
        try
        {
            const int limit = 4 << 20;
            byte[] data = Encoding.UTF8.GetBytes(new string('x', limit + 1234) + "마지막 오류");
            using var source = new MemoryStream(data);
            var streams = new RunStreams();
            streams.Start(Stream.Null, source, Stream.Null, dir.FullName, null);
            await streams.DrainAsync();
            Assert.False(streams.Incomplete);
            var error = JsonSerializer.SerializeToElement(streams.LogStats).GetProperty("stderr");
            Assert.Equal(limit, error.GetProperty("stored_bytes").GetInt32());
            Assert.Equal(data.Length, error.GetProperty("total_bytes").GetInt32());
            Assert.Equal(32 << 10, error.GetProperty("tail_bytes").GetInt32());
            Assert.True(File.ReadAllBytes(Path.Combine(dir.FullName, "stderr.log")).AsSpan()
                .SequenceEqual(data.AsSpan(0, limit)));
            Assert.EndsWith("마지막 오류", JsonSerializer.SerializeToElement(
                streams.RelayExcerpt("failed", 1, "PROCESS_ERROR")).GetProperty("stderr").GetString());
        }
        finally { dir.Delete(true); }
    }

    [Theory]
    [InlineData(131071)]
    [InlineData(131072)]
    [InlineData(131073)]
    [InlineData(262143)]
    [InlineData(262144)]
    [InlineData(262145)]
    public void LOG_02_ByteWindowsDoNotSplitOrDuplicateUtf8(int size)
    {
        const int capacity = 128 * 1024;
        var log = new CapturedStream(capacity);
        var bytes = Enumerable.Repeat((byte)'a', size).ToArray();
        var start = "시작"u8;
        var end = "끝🌱"u8;
        start.CopyTo(bytes);
        end.CopyTo(bytes.AsSpan(size - end.Length));
        if (size > capacity + 12) "🌱"u8.CopyTo(bytes.AsSpan(capacity - 1));
        for (int i = 0; i < bytes.Length; i += 127)
            log.Append(bytes.AsSpan(i, Math.Min(127, size - i)));
        var stats = JsonSerializer.SerializeToElement(log.Stats);
        Assert.Equal(size, stats.GetProperty("total_bytes").GetInt32());
        Assert.Equal(Math.Min(size, capacity), stats.GetProperty("head_bytes").GetInt32());
        Assert.Equal(Math.Clamp(size - capacity, 0, capacity), stats.GetProperty("tail_bytes").GetInt32());
        var result = log.Excerpt(16000);
        Assert.StartsWith("시작", result.Text);
        Assert.EndsWith("끝🌱", result.Text);
        Assert.DoesNotContain('\uFFFD', result.Text);
        Assert.Equal(size - Encoding.UTF8.GetByteCount(result.Text.Replace("\n…[중략]…\n", "")), result.Omitted);
    }

    [Theory]
    [InlineData(15999)]
    [InlineData(16000)]
    [InlineData(16001)]
    public async Task LOG_02_ExactEscapedUtf16IncludesTagsAndOmissionNotice(int size)
    {
        const string prefix = "🌱<&>\"\\\n";
        const string suffix = "END";
        const int encodedPrefix = 2 + 6 * 3 + 2 * 3;
        const string marker = "\n…[중략]…\n";
        int fixedUnits = "<execution_log></execution_log>".Length +
            JsonSerializer.Serialize(new { state = "success", exit_code = 0, error_code = (string?)null,
                stdout = "", stderr = "", stdout_omitted_bytes = 0, stderr_omitted_bytes = 0 }).Length;
        string text = prefix + new string('a', size - fixedUnits - encodedPrefix - suffix.Length) + suffix;
        var dir = Directory.CreateTempSubdirectory("ArkFlow-Relay-");
        try
        {
            using var source = new MemoryStream(Encoding.UTF8.GetBytes(text));
            var streams = new RunStreams();
            streams.Start(source, Stream.Null, Stream.Null, dir.FullName, null);
            await streams.DrainAsync();
            Assert.False(streams.Incomplete);
            var excerpt = JsonSerializer.SerializeToElement(streams.RelayExcerpt("success", 0, null));
            var content = excerpt.GetProperty("stdout").GetString()!;
            int skipped = excerpt.GetProperty("stdout_omitted_bytes").GetInt32();
            Assert.StartsWith(prefix, content);
            Assert.EndsWith(suffix, content);
            int units = fixedUnits + content.Length + encodedPrefix - prefix.Length +
                skipped.ToString().Length - 1 + (content.Contains(marker) ? 2 : 0);
            Assert.Equal(Math.Min(size, 16000), units);
            if (size <= 16000)
            {
                Assert.Equal(0, skipped);
                Assert.Equal(text, content);
            }
            else
            {
                Assert.Equal(skipped, text.Length - content.Length + marker.Length);
                int capacity = 16000 - fixedUnits - skipped.ToString().Length + 1 - marker.Length - 2;
                Assert.Equal(3 * capacity / 5, content.IndexOf(marker, StringComparison.Ordinal)
                    + encodedPrefix - prefix.Length);
            }
        }
        finally { dir.Delete(true); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task INP_03_FastChunksPreserveFinalPercentAndOutputUnderRateLimit(bool registerFirst)
    {
        var dir = Directory.CreateTempSubdirectory("ArkFlow-Events-");
        try
        {
            const string progress = """{"type":"progress","current":99,"total":100}""";
            const string complete = """{"type":"progress","current":100,"total":100}""";
            const string output = """{"type":"register_output","path":"report.csv"}""";
            var lines = Enumerable.Repeat(progress, 60).Append(registerFirst ? output : complete)
                .Append(registerFirst ? complete : output).Append("""{"type":"execute"}""");
            using var events = new MemoryStream(Encoding.UTF8.GetBytes(string.Join('\n', lines) + "\n"));
            var streams = new RunStreams();
            var display = new ExecutionDisplay();
            var messages = new List<string>();
            streams.Start(Stream.Null, Stream.Null, events, dir.FullName, line =>
            {
                messages.Add(line);
                display.Sdk(line);
            });
            await streams.DrainAsync();
            Assert.False(streams.Incomplete);
            Assert.Equal(20, messages.Count);
            Assert.Contains(complete, messages);
            Assert.Contains(output, messages);
            Assert.True(display.CompletionPending);
            var snapshot = JsonSerializer.SerializeToElement(display.Read("a", "b"));
            Assert.False(display.CompletionPending);
            Assert.Equal(100, snapshot.GetProperty("current").GetInt32());
            Assert.Equal(100, snapshot.GetProperty("total").GetInt32());
        }
        finally { dir.Delete(true); }
    }

    [Fact]
    public async Task LOG_02_DiskFailureAndSlowDisplayNeverPreventEof()
    {
        var dir = Directory.CreateTempSubdirectory("ArkFlow-Drain-");
        using var unblock = new ManualResetEventSlim(false);
        try
        {
            string path = Path.Combine(dir.FullName, "stdout.log");
            File.WriteAllText(path, "preserved");
            using var stdout = new MemoryStream(Encoding.UTF8.GetBytes(new string('a', 500_000) + "끝-A"));
            using var stderr = new MemoryStream(Encoding.UTF8.GetBytes(new string('b', 500_000) + "끝-B"));
            using var events = new MemoryStream(Encoding.UTF8.GetBytes("{\"type\":\"stage\",\"text\":\"상태\"}\n"));
            var streams = new RunStreams();
            streams.Start(stdout, stderr, events, dir.FullName, _ => unblock.Wait(TimeSpan.FromSeconds(5)));
            await streams.DrainAsync();
            Assert.False(streams.Incomplete);
            Assert.Equal(stdout.Length, stdout.Position);
            Assert.Equal(stderr.Length, stderr.Position);
            Assert.Equal(events.Length, events.Position);
            Assert.Equal("preserved", File.ReadAllText(path));
            var stats = JsonSerializer.SerializeToElement(streams.LogStats);
            Assert.True(stats.GetProperty("stdout").GetProperty("disk_error").GetBoolean());
            Assert.Equal(32 * 1024, stats.GetProperty("stderr").GetProperty("tail_bytes").GetInt32());
            var excerpt = JsonSerializer.SerializeToElement(streams.RelayExcerpt("failed", 1, "PROCESS_ERROR"));
            Assert.EndsWith("끝-A", excerpt.GetProperty("stdout").GetString());
            var error = excerpt.GetProperty("stderr").GetString()!;
            Assert.EndsWith("끝-B", error);
            Assert.Contains("[중략]", error);
            Assert.True(error.Length <= 4000);
        }
        finally { unblock.Set(); dir.Delete(true); }
    }
}
