using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class BootTests
{
    private static byte[] CreateProof(BootSession boot, bool incorrect)
    {
        using var input = new MemoryStream();
        boot.SendOnce(input);
        Assert.Equal(10, input.ToArray()[^1]);
        Assert.Throws<InvalidOperationException>(() => boot.SendOnce(input));
        using var data = JsonDocument.Parse(input.ToArray());
        var hello = data.RootElement;
        Assert.Equal(1, hello.GetProperty("v").GetInt32());
        var nonce = hello.GetProperty("nonce").GetString()!;
        Assert.NotEqual(nonce, hello.GetProperty("host_token").GetString());
        var raw = Convert.FromBase64String(nonce.Replace('-', '+').Replace('_', '/') + "=");
        Assert.Equal(32, raw.Length);
        var token = new string('A', 43);
        if (incorrect)
            raw[0] ^= 1;
        var mac = HMACSHA256.HashData(raw, Encoding.ASCII.GetBytes($"v1|32145|{token}"));
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            v = 1, ready = true, port = 32145, session_token = token, proof = Convert.ToHexStringLower(mac)
        });
    }

    [Fact]
    public void BOOT_01_ProofIsBoundToNonceAndMayOnlyBeUsedOnce()
    {
        using var boot = new BootSession();
        var proof = CreateProof(boot, false);
        var result = boot.Verify(proof);
        Assert.Equal(32145, result.Port);
        Assert.Equal(43, result.Token.Length);
        Assert.Throws<InvalidOperationException>(() => boot.Verify(proof));
    }

    [Fact]
    public void BOOT_01_WrongNonceFailsClosed()
    {
        using var boot = new BootSession();
        var proof = CreateProof(boot, true);
        Assert.Throws<InvalidDataException>(() => boot.Verify(proof));
    }

    [Theory]
    [InlineData("\"v\":1,")]
    [InlineData("\"extra\":true,")]
    public void BOOT_01_DuplicateOrExtraFieldFailsClosed(string field)
    {
        using var boot = new BootSession();
        var proof = Encoding.UTF8.GetString(CreateProof(boot, false));
        var invalid = Encoding.UTF8.GetBytes(proof.Insert(1, field));
        var exception = Record.Exception(() => boot.Verify(invalid));
        Assert.True(exception is InvalidDataException or JsonException);
    }

    [Theory]
    [InlineData("https://arkflow.example/index.html", true)]
    [InlineData("https://arkflow.example/diagnostic.js", true)]
    [InlineData("https://arkflow.example/index.html?q=1", false)]
    [InlineData("https://arkflow.example.invalid/index.html", false)]
    [InlineData("http://127.0.0.1:32145/api/v1/health", true)]
    [InlineData("http://127.0.0.1:12345/api/v1/health", false)]
    [InlineData("http://127.0.0.1:32145/other", false)]
    public void BOOT_02_OriginAndPortAreExact(string uri, bool allowed)
    {
        Assert.Equal(allowed, TrustedPage.Allows(uri, 32145));
    }
}
