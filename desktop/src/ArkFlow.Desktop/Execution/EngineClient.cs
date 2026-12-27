using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace ArkFlow.Desktop;

internal sealed class EngineClient : IDisposable
{
    private readonly HttpClient _client;
    private readonly BootSession _session;
    private readonly EngineAccess _access;
    internal static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true
    };

    internal EngineClient(EngineAccess access, BootSession session)
    {
        _session = session;
        _access = access;
        _client = new HttpClient(new HttpClientHandler
        {
            UseProxy = false, UseCookies = false, AllowAutoRedirect = false
        })
        {
            BaseAddress = new Uri($"http://127.0.0.1:{access.Port}/api/v1/"),
            Timeout = TimeSpan.FromMinutes(5),
            MaxResponseContentBufferSize = 32 << 20
        };
    }

    public async Task<JsonElement> Request(HttpMethod method, string path, object? payload = null,
        bool web = false, CancellationToken cancellation = default, RunSample? sample = null)
    {
        if (path.StartsWith('/') || path.Contains(':') || path.Contains('\\') || path.Contains(".."))
            throw new ArgumentException();
        using var request = new HttpRequestMessage(method, path);
        if (web) request.Headers.Add("Origin", TrustedPage.Origin);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer",
            web ? _access.Token : _session.NativeToken);
        if (method != HttpMethod.Get) request.Headers.Add("Idempotency-Key", Guid.NewGuid().ToString("D"));
        // N 채널에서 전달하는 관측값이다. 요청 본문·승인 해시와 분리한다.
        if (sample is not null && !web && path.StartsWith("executions/", StringComparison.Ordinal))
            request.Headers.Add("X-ArkFlow-Job", FormattableString.Invariant(
                $"{sample.ElapsedMs},{sample.CpuPercent:F4},{sample.PeakMemoryBytes}"));
        if (payload is not null)
        {
            request.Content = payload is ReadOnlyMemory<byte> utf8
                ? new ReadOnlyMemoryContent(utf8)
                : new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(payload, Json));
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        }
        using var response = await _client.SendAsync(request, cancellation);
        var bytes = await response.Content.ReadAsByteArrayAsync(cancellation);
        if (response.StatusCode == System.Net.HttpStatusCode.NoContent) return default;
        var value = JsonSerializer.Deserialize<JsonElement>(bytes, Json);
        if (!response.IsSuccessStatusCode)
            throw new InvalidOperationException(value.GetProperty("error").GetProperty("code").GetString());
        return value;
    }

    public Task<JsonElement> Post(string path, object? body = null, CancellationToken token = default) =>
        Request(HttpMethod.Post, path, body, cancellation: token);

    public void Dispose() => _client.Dispose();
}
