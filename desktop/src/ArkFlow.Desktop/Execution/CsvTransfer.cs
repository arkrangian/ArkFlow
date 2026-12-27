using Microsoft.Win32.SafeHandles;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace ArkFlow.Desktop;

// DAT-01 · XLS-01. 원본 경로는 상대경로만, 변환 출력은 작업 전용 파이프만 사용한다.
internal sealed partial class NativeImport
{
    private const int BodyLimit = 32 << 20;
    private static void PublishNew(SafeFileHandle handle, string destination)
    {
        byte[] name = Encoding.Unicode.GetBytes(destination);
        byte[] info = new byte[20 + name.Length]; // FILE_RENAME_INFO, ReplaceIfExists=false
        BitConverter.TryWriteBytes(info.AsSpan(16), name.Length);
        name.CopyTo(info, 20);
        if (!SetFileInformationByHandle(handle, 3, info, info.Length))
        {
            if (Marshal.GetLastWin32Error() is 80 or 183)
                throw new IOException("FILE_EXISTS");
            throw new IOException("새 파일을 저장할 수 없습니다.");
        }
    }

    private async Task ConvertAsync(DataItem item, bool xlsx, Stream output, CancellationToken cancellation)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
        timeout.CancelAfter(TimeSpan.FromMinutes(3));
        var token = timeout.Token;
        token.ThrowIfCancellationRequested();
        // 서버가 열람을 허용한 실제 항목만 전달하고, 고정 핸들의 버전은 변환기가 다시 검사한다.
        await ConfirmEntry(item.ProjectId, item.Path, item.EntryVersion, token);
        using var job = WindowsJob.Start(AppContext.BaseDirectory, root, csv: true);
        using var stop = token.Register(job.Stop);
        // 자식의 모든 스트림을 닫을 때까지 소비한다. 진단 원문은 브리지에 전달하지 않는다.
        using var errors = new StreamReader(job.Error, Encoding.ASCII);
        var diagnostic = errors.ReadToEndAsync();
        var payload = new { item.ProjectId, item.Path, item.EntryVersion, format = xlsx ? "xlsx" : "sheet" };
        job.Input.Write(JsonSerializer.SerializeToUtf8Bytes(payload, EngineClient.Json));
        job.Input.Dispose();
        var buffer = new byte[65536];
        long remaining = xlsx ? 256L << 20 : BodyLimit + 65536;
        int bytes;
        while ((bytes = job.Output.Read(buffer)) != 0)
        {
            token.ThrowIfCancellationRequested();
            if ((remaining -= bytes) < 0) throw new InvalidOperationException("TOO_LARGE");
            output.Write(buffer, 0, bytes);
        }
        await job.Child.WaitForExitAsync(token);
        string code = (await diagnostic).Trim();
        token.ThrowIfCancellationRequested();
        if (job.Child.ExitCode != 0)
            throw new InvalidOperationException(code is "VERSION_CONFLICT" or "INVALID_OUTPUT" or "TOO_LARGE"
                ? code : "INVALID_CSV");
    }

    internal Task ExportWorkbookAsync(DataItem item, string destination, CancellationToken cancellation) =>
        Task.Run(async () =>
        {
            CheckExternal(destination);
            if (!Path.GetExtension(destination).Equals(".xlsx", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();
            using var pins = new VerifiedPaths();
            string parent = Path.GetDirectoryName(destination)!;
            if (!Path.EndsInDirectorySeparator(parent)) pins.DirectoryAt(parent);
            if (Path.Exists(destination)) throw new InvalidOperationException("FILE_EXISTS");
            string partial = Path.Combine(parent, Guid.NewGuid().ToString("N") + ".partial");
            using var handle = CreateFileW(partial, 0xC0010000, FileShare.None, 0, 1, 0x00200000, 0);
            if (handle.IsInvalid) throw new IOException();
            using var file = new FileStream(handle, FileAccess.ReadWrite);
            try
            {
                await ConvertAsync(item, true, file, cancellation);
                file.Flush(true);
                ResultValidation.Check("out.xlsx", file);
                cancellation.ThrowIfCancellationRequested();
                PublishNew(handle, destination);
            }
            catch
            {
                SetFileInformationByHandle(handle, 4, [1, 0, 0, 0], 4);
                throw;
            }
        }, cancellation);

    internal static string SheetName(string path, int attempt)
    {
        string stem = Path.GetFileNameWithoutExtension(path).Normalize().Trim().TrimEnd('.').TrimEnd();
        if (stem.Length == 0 || stem.Equals("Data_Folder", StringComparison.OrdinalIgnoreCase)) stem = "시트";
        string suffix = attempt <= 1 ? "" : $" ({attempt})";
        int take = Math.Min(stem.Length, 120 - suffix.Length);
        if (char.IsHighSurrogate(stem[take - 1])) take--;
        string name = stem[..take].TrimEnd(' ', '.');
        if (name.Length == 0 || name.Equals("Data_Folder", StringComparison.OrdinalIgnoreCase)) name = "시트";
        return name + suffix;
    }

    // 시트는 제한된 UTF-8 본문을 그대로 전달한다. 숫자나 문자열을 재해석하지 않는다.
    internal static (ReadOnlyMemory<byte> Body, string[] Warnings) DecodeSheet(ReadOnlyMemory<byte> json)
    {
        var reader = new Utf8JsonReader(json.Span);
        if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject) throw new InvalidDataException();
        ReadOnlyMemory<byte> body = default;
        string[]? warnings = null;
        while (reader.Read() && reader.TokenType == JsonTokenType.PropertyName)
        {
            var field = reader.GetString();
            if (!reader.Read()) throw new InvalidDataException();
            if (field == "warnings" && warnings == null && reader.TokenType == JsonTokenType.StartArray)
                warnings = JsonSerializer.Deserialize<string[]>(ref reader, EngineClient.Json);
            else if (field == "body" && body.IsEmpty && reader.TokenType == JsonTokenType.StartObject)
            {
                int start = checked((int)reader.TokenStartIndex);
                reader.Skip();
                body = json[start..checked((int)reader.BytesConsumed)];
            }
            else throw new InvalidDataException();
        }
        if (body.IsEmpty || warnings == null || reader.TokenType != JsonTokenType.EndObject || reader.Read())
            throw new InvalidDataException();
        return (body, warnings);
    }

    internal static ReadOnlyMemory<byte> CreatePayload(string name, ReadOnlyMemory<byte> body)
    {
        var prefix = Encoding.UTF8.GetBytes("{\"kind\":\"sheet\",\"name\":" + JsonSerializer.Serialize(name) + ",\"body\":");
        if (body.Length > BodyLimit - prefix.Length - 1) throw new InvalidOperationException("TOO_LARGE");
        byte[] payload = new byte[prefix.Length + body.Length + 1];
        prefix.CopyTo(payload, 0);
        body.CopyTo(payload.AsMemory(prefix.Length));
        payload[^1] = (byte)'}';
        return payload;
    }

    internal Task<object> OpenSheetAsync(DataItem item, CancellationToken cancellation) =>
        Task.Run<object>(async () =>
        {
            using var data = new MemoryStream();
            await ConvertAsync(item, false, data, cancellation);
            var (body, warnings) = DecodeSheet(data.GetBuffer().AsMemory(0, checked((int)data.Length)));
            for (int attempt = 1; ; attempt++)
            {
                cancellation.ThrowIfCancellationRequested();
                var input = CreatePayload(SheetName(item.Path, attempt), body);
                try
                {
                    var result = await client.Request(HttpMethod.Post, $"projects/{item.ProjectId}/documents",
                        input, web: true, cancellation: cancellation);
                    return new { id = result.GetProperty("id").GetString(), warnings };
                }
                catch (InvalidOperationException error) when (error.Message == "NAME_CONFLICT" && attempt < 100)
                {
                    // 같은 이름에 대한 확정된 충돌만 재시도한다.
                }
            }
        }, cancellation);
}
