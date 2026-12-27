using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace ArkFlow.Desktop;

// LOG-02. 파이프의 첫 부분과 최신 부분만 보관하며 디스크 한도에 도달해도 끝까지 읽는다.
internal sealed class CapturedStream(int capacity)
{
    private readonly byte[] _head = new byte[capacity];
    private readonly byte[] _tail = new byte[capacity];
    private int _first;
    private int _last;
    private int _next;
    private long _total;
    private long _stored;
    private bool _diskError;
    public bool Incomplete { get; set; }

    public object Stats => new
    {
        total_bytes = _total, head_bytes = _first, tail_bytes = _last, stored_bytes = _stored,
        disk_error = _diskError, drain_incomplete = Incomplete
    };

    public void Read(Stream source, string? log, long maxDiskBytes = 16L * 1024 * 1024)
    {
        FileStream? disk = null;
        if (log != null)
        {
            try { disk = new FileStream(log, FileMode.CreateNew, FileAccess.Write, FileShare.Read); }
            catch (Exception) { _diskError = true; }
        }
        try
        {
            var buffer = new byte[16384];
            int length;
            while ((length = source.Read(buffer)) > 0)
            {
                Append(buffer.AsSpan(0, length));
                int portion = (int)Math.Min(length, maxDiskBytes - _stored);
                if (disk != null && !_diskError && portion > 0)
                {
                    try
                    {
                        disk.Write(buffer.AsSpan(0, portion));
                        _stored += portion;
                    }
                    catch (Exception) { _diskError = true; }
                }
            }
        }
        catch (Exception) { Incomplete = true; }
        finally
        {
            try { disk?.Dispose(); }
            catch (Exception) { _diskError = true; }
        }
    }

    internal void Append(ReadOnlySpan<byte> chunk)
    {
        _total += chunk.Length;
        int take = Math.Min(chunk.Length, _head.Length - _first);
        chunk[..take].CopyTo(_head.AsSpan(_first));
        _first += take;
        chunk = chunk[take..];
        while (!chunk.IsEmpty)
        {
            take = Math.Min(chunk.Length, _tail.Length - _next);
            chunk[..take].CopyTo(_tail.AsSpan(_next));
            _next = (_next + take) % _tail.Length;
            _last = Math.Min(_tail.Length, _last + take);
            chunk = chunk[take..];
        }
    }

    public long Total => _total;

    // 호스트 전송 JSON과 최종 프롬프트는 이스케이프 규칙이 다르다. 자를 때는 실제 대상 규칙을 쓴다.
    public (string Text, long Omitted) Excerpt(int budget, Func<Rune, int>? units = null)
    {
        if (units == null)
        {
            budget -= 2;
            units = scalar => scalar.IsAscii
                ? JsonEncodedText.Encode(scalar.ToString()).EncodedUtf8Bytes.Length
                : scalar.Utf16SequenceLength * 6;
        }
        byte[] retained = new byte[_first + _last];
        _head.AsSpan(0, _first).CopyTo(retained);
        int start = _last == _tail.Length ? _next : 0;
        _tail.AsSpan(start, _last - start).CopyTo(retained.AsSpan(_first));
        _tail.AsSpan(0, start).CopyTo(retained.AsSpan(_first + _last - start));
        bool continuous = _total == retained.Length;
        if (continuous && Trim(retained, budget, false, units) == retained.Length)
            return (Encoding.UTF8.GetString(retained), 0);

        const string omitted = "\n…[중략]…\n";
        foreach (var scalar in omitted.EnumerateRunes()) budget -= units(scalar);
        int firstUnits = 3 * budget / 5;
        var head = continuous ? retained.AsSpan() : retained.AsSpan(0, _first);
        int first = Trim(head, firstUnits, false, units);
        var tail = retained.AsSpan(continuous ? first : _first);
        int last = Trim(tail, budget - firstUnits, true, units);
        return (Encoding.UTF8.GetString(head[..first]) + omitted + Encoding.UTF8.GetString(tail[^last..]),
            _total - first - last);
    }

    private static int Trim(ReadOnlySpan<byte> bytes, int budget, bool end, Func<Rune, int> units)
    {
        int consumed = 0;
        while (!bytes.IsEmpty)
        {
            Rune scalar;
            int n;
            if (end) Rune.DecodeLastFromUtf8(bytes, out scalar, out n);
            else Rune.DecodeFromUtf8(bytes, out scalar, out n);
            // 잘못된 바이트는 UTF-8 대체 문자로 세되 원본 누락량은 바이트 단위를 유지한다.
            if (n <= 0 || (budget -= units(scalar)) < 0) break;
            consumed += n;
            bytes = end ? bytes[..^n] : bytes[n..];
        }
        return consumed;
    }
}

internal sealed class RunStreams
{
    private readonly CapturedStream _output = new(128 * 1024);
    private readonly CapturedStream _error = new(32 * 1024);
    private volatile bool _badPipe;
    private readonly Channel<string> _queue = Channel.CreateBounded<string>(
        new BoundedChannelOptions(32) { FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true });
    private Task _readers = Task.CompletedTask;
    private Task _display = Task.CompletedTask;
    public bool Incomplete => _badPipe || _output.Incomplete || _error.Incomplete;
    public object LogStats => new { stdout = _output.Stats, stderr = _error.Stats };
    // 최종 JSON 문자열은 비ASCII 문자를 보존하고 비신뢰 태그 문자만 별도 이스케이프한다.
    private static int RelayUnits(Rune scalar) => scalar.Value switch
    {
        '<' or '>' or '&' => 6,
        '"' or '\\' or '\b' or '\f' or '\n' or '\r' or '\t' => 2,
        < 32 => 6,
        _ => scalar.Utf16SequenceLength
    };

    public object RelayExcerpt(string state, int? exitCode, string? errorCode)
    {
        const int totalBudget = 16_000;
        int fixedUnits = "<execution_log></execution_log>".Length + JsonSerializer.Serialize(new
        {
            state, exit_code = exitCode, error_code = errorCode, stdout = "", stderr = "",
            stdout_omitted_bytes = 0, stderr_omitted_bytes = 0
        }).Length;
        int available = totalBudget - fixedUnits;
        var error = Fit(_error, _output.Total > 0 ? Math.Min(4000, available) : available);
        foreach (var scalar in error.Text.EnumerateRunes()) available -= RelayUnits(scalar);
        var output = Fit(_output, available - ExtraDigits(error.Omitted));
        return new { stdout = output.Text, stderr = error.Text,
            stdout_omitted_bytes = output.Omitted, stderr_omitted_bytes = error.Omitted };

        static int ExtraDigits(long count) => count.ToString(System.Globalization.CultureInfo.InvariantCulture).Length - 1;
        static (string Text, long Omitted) Fit(CapturedStream source, int budget)
        {
            var value = source.Excerpt(budget, RelayUnits);
            if (value.Omitted == 0) return value;
            // 누락량의 자릿수도 예산에 포함한다. 예약분 증가로 자릿수가 바뀌면 다시 계산한다.
            int reserved = 0;
            while (ExtraDigits(value.Omitted) > reserved)
            {
                reserved = ExtraDigits(value.Omitted);
                value = source.Excerpt(budget - reserved, RelayUnits);
            }
            return value;
        }
    }

    // 로컬 도구가 인자를 출력해도 도구 경로와 명령줄은 기록·중계하지 않는다.
    public void DrainPrivate(AnalysisJob job) =>
        _readers = Task.WhenAll(Worker(() => job.Output.CopyTo(Stream.Null)),
            Worker(() => job.Error.CopyTo(Stream.Null)));

    public void Start(AnalysisJob job, string recordRoot, Action<string>? onEvent) =>
        Start(job.Output, job.Error, job.Events, recordRoot, onEvent);

    internal void Start(Stream output, Stream error, Stream events, string recordRoot, Action<string>? onEvent)
    {
        _readers = Task.WhenAll(
            Worker(() => _output.Read(output, Path.Combine(recordRoot, "stdout.log"))),
            Worker(() => _error.Read(error, Path.Combine(recordRoot, "stderr.log"), 4L * 1024 * 1024)),
            Worker(() => ReadEvents(events)));
        _display = Task.Run(async () =>
        {
            await foreach (var line in _queue.Reader.ReadAllAsync())
            {
                try { onEvent?.Invoke(line); }
                catch (Exception) { /* 표시 오류는 실행 권한이나 종료 상태에 영향을 주지 않는다. */ }
            }
        });
    }

    public async Task DrainAsync()
    {
        try { await _readers.WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (Exception)
        {
            _badPipe = true;
            _output.Incomplete = _error.Incomplete = true;
        }
        finally { _queue.Writer.TryComplete(); }
        await Task.WhenAny(_display, Task.Delay(200));
    }

    private static Task Worker(Action action) =>
        Task.Factory.StartNew(action, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);

    private void ReadEvents(Stream source)
    {
        try
        {
            var recent = new Queue<(long Time, EventKind Kind)>();
            var buffer = new byte[8192];
            var line = new byte[8192];
            int length = 0;
            int read;
            while ((read = source.Read(buffer)) > 0)
            {
                foreach (byte value in buffer.AsSpan(0, read))
                {
                    if (value != 10)
                    {
                        if (length < line.Length)
                            line[length++] = value;
                        continue;
                    }
                    long now = Stopwatch.GetTimestamp();
                    while (recent.TryPeek(out var oldest) && now - oldest.Time >= Stopwatch.Frequency)
                        recent.Dequeue();
                    if (length < line.Length && recent.Count < 20 && ValidEvent(line.AsMemory(0, length), out var kind))
                    {
                        // 1초 창 안에서 빠른 청크가 완료·출력 알림 몫을 소진하지 않게 한다.
                        int reserved = 0;
                        if (kind != EventKind.Complete && !recent.Any(e => e.Kind == EventKind.Complete)) reserved++;
                        if (kind != EventKind.Output && !recent.Any(e => e.Kind == EventKind.Output)) reserved++;
                        if (recent.Count + reserved < 20)
                        {
                            recent.Enqueue((now, kind));
                            _queue.Writer.TryWrite(Encoding.UTF8.GetString(line, 0, length));
                        }
                    }
                    length = 0;
                }
            }
        }
        catch (Exception) { _badPipe = true; }
    }

    private enum EventKind { Normal, Complete, Output }

    internal static bool ValidEvent(ReadOnlyMemory<byte> bytes) => ValidEvent(bytes, out _);

    private static bool ValidEvent(ReadOnlyMemory<byte> bytes, out EventKind kind)
    {
        kind = EventKind.Normal;
        if (bytes.Length is 0 or >= 8192)
            return false;
        try
        {
            using var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions
                { MaxDepth = 2, AllowDuplicateProperties = false });
            var value = doc.RootElement;
            var type = value.GetProperty("type").GetString();
            int count = value.EnumerateObject().Count();
            bool valid = type switch
            {
                "stage" => count == 2 && Text("text"),
                "metric" => count == 3 && Text("name") && double.IsFinite(Number("value")),
                "progress" => count == 3 && Number("total") > 0 && double.IsFinite(Number("total"))
                    && Number("current") >= 0 && Number("current") <= Number("total"),
                "register_output" => count == 2 && Text("path") &&
                    value.GetProperty("path").GetString()!.Split('/').All(part =>
                        part is not ("" or "." or "..") && part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0),
                _ => false
            };
            if (valid && type == "progress" && Number("current") == Number("total")) kind = EventKind.Complete;
            if (valid && type == "register_output") kind = EventKind.Output;
            return valid;

            bool Text(string key) => !string.IsNullOrWhiteSpace(value.GetProperty(key).GetString());
            double Number(string key) => value.GetProperty(key).GetDouble();
        }
        catch (Exception) { return false; }
    }
}
