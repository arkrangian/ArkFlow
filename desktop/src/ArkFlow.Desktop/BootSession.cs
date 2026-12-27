using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

internal sealed class BootSession : IDisposable
{
    private readonly byte[] _nonce = RandomNumberGenerator.GetBytes(32);
    private readonly byte[] _hostToken = RandomNumberGenerator.GetBytes(32);
    private bool _written;
    private bool _verified;

    private static string Encode(byte[] bytes) => Convert.ToBase64String(bytes)
        .TrimEnd('=').Replace('+', '-').Replace('/', '_');

    internal string NativeToken => _verified ? Encode(_hostToken) : throw new InvalidOperationException();

    public void SendOnce(Stream input)
    {
        if (_written)
            throw new InvalidOperationException();
        _written = true;
        var request = JsonSerializer.SerializeToUtf8Bytes(new { v = 1, nonce = Encode(_nonce), host_token = Encode(_hostToken) });
        try
        {
            input.Write(request);
            input.WriteByte(10);
            input.Flush();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(request);
        }
    }

    public EngineAccess Verify(ReadOnlyMemory<byte> line)
    {
        if (!_written || _verified)
            throw new InvalidOperationException();
        _verified = true;
        try
        {
            if (line.Length is 0 or > 4096)
                throw new InvalidDataException();
            using var response = JsonDocument.Parse(line, new JsonDocumentOptions
                { MaxDepth = 2, AllowDuplicateProperties = false });
            var fields = response.RootElement;
            if (fields.ValueKind != JsonValueKind.Object || fields.EnumerateObject().Count() != 5 ||
                fields.GetProperty("v").GetInt32() != 1 || !fields.GetProperty("ready").GetBoolean())
                throw new InvalidDataException();
            var port = fields.GetProperty("port").GetInt32();
            var token = fields.GetProperty("session_token").GetString();
            var proof = fields.GetProperty("proof").GetString();
            if (port is < 1 or > 65535 || token is not { Length: 43 } ||
                proof is not { Length: 64 } || proof != proof.ToLowerInvariant() ||
                token == Encode(_hostToken) || token == Encode(_nonce))
                throw new InvalidDataException();

            var rawToken = Convert.FromBase64String(token.Replace('-', '+').Replace('_', '/') + "=");
            if (rawToken.Length != 32 || Encode(rawToken) != token)
                throw new InvalidDataException();

            var message = Encoding.ASCII.GetBytes(FormattableString.Invariant($"v1|{port}|{token}"));
            var expected = HMACSHA256.HashData(_nonce, message);
            if (!CryptographicOperations.FixedTimeEquals(expected, Convert.FromHexString(proof)))
                throw new InvalidDataException();
            return new EngineAccess(port, token);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(_nonce);
        }
    }

    public void Dispose()
    {
        CryptographicOperations.ZeroMemory(_nonce);
        CryptographicOperations.ZeroMemory(_hostToken);
    }
}

internal sealed class EngineAccess(int port, string token)
{
    public int Port { get; } = port;
    public string Token { get; } = token;
}
