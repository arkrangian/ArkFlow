using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Windows.Media.Imaging;
using System.Xml;

namespace ArkFlow.Desktop;

// ISO-04. 실행자가 신고한 형식과 별도로 게시할 파일 핸들에서 직접 확인한다.
internal static class ResultValidation
{
    private const int ImageBytes = 16 << 20;
    private const int WorkbookBytes = 256 << 20;
    private static readonly UTF8Encoding Utf8 = new(false, true);

    internal static void Check(string relativePath, Stream input, bool allowVariableCsvWidth = false)
    {
        long saved = input.Position;
        try
        {
            input.Position = 0;
            var extension = Path.GetExtension(relativePath).ToLowerInvariant();
            switch (extension)
            {
                case ".csv": Text(input, ',', allowVariableCsvWidth); break;
                case ".tsv": Text(input, '\t'); break;
                case ".txt": Text(input, null); break;
                case ".json": Json(input); break;
                case ".png": case ".jpg": case ".jpeg": Image(input, input.Length, extension); break;
                case ".xlsx": Workbook(input); break;
                default: throw Invalid();
            }
        }
        catch (Exception e) when (e is not InvalidDataException and not OutOfMemoryException)
        {
            throw Invalid();
        }
        finally
        {
            input.Position = saved;
        }
    }

    private static InvalidDataException Invalid() => new("결과 파일의 형식이나 내용이 올바르지 않습니다.");

    private static void Text(Stream input, char? delimiter, bool variableWidth = false)
    {
        Span<byte> header = stackalloc byte[4];
        var prefix = header[..input.ReadAtLeast(header, 4, throwOnEndOfStream: false)];
        if (prefix.StartsWith("MZ"u8) || prefix.StartsWith("PK\u0003\u0004"u8))
            throw Invalid();
        input.Position = 0;
        using var reader = new StreamReader(input, Utf8, false, 65536, leaveOpen: true);
        char[] buffer = new char[32768];
        bool first = true, inQuotes = false, afterQuote = false, fieldStart = true, cr = false;
        int expected = 0, fields = 1;
        void EndRow()
        {
            if (!fieldStart || fields != 1)
            {
                if (!variableWidth && expected != 0 && fields != expected)
                    throw Invalid();
                expected = fields;
            }
            fields = 1;
            fieldStart = true;
            afterQuote = false;
        }

        int count;
        while ((count = reader.Read(buffer)) != 0)
        {
            foreach (var ch in buffer.AsSpan(0, count))
            {
                if (first)
                {
                    first = false;
                    if (ch == '\uFEFF')
                        continue;
                }
                if (char.IsControl(ch) && ch is not ('\r' or '\n' or '\t'))
                    throw Invalid();
                if (delimiter is null)
                    continue;
                if (cr)
                {
                    cr = false;
                    if (ch == '\n')
                        continue;
                }
                if (inQuotes)
                {
                    if (ch == '"')
                    {
                        inQuotes = false;
                        afterQuote = true;
                    }
                    continue;
                }
                if (ch == delimiter)
                {
                    fields = checked(fields + 1);
                    afterQuote = false;
                    fieldStart = true;
                }
                else if (ch is '\r' or '\n')
                {
                    EndRow();
                    cr = ch == '\r';
                }
                else if (ch == '"' && (fieldStart || afterQuote))
                {
                    inQuotes = true;
                    afterQuote = false;
                    fieldStart = false;
                }
                else
                {
                    if (afterQuote || ch == '"')
                        throw Invalid();
                    fieldStart = false;
                }
            }
        }
        if (inQuotes)
            throw Invalid();
        EndRow();
        if (delimiter.HasValue && expected == 0)
            throw Invalid();
    }

    private static void Json(Stream input)
    {
        if (input.Length > 16 << 20)
            throw Invalid();
        // 배열 길이에 비례해 메모리를 사용하지 않도록 미완성 토큰만 다음 청크로 옮긴다.
        var bytes = new byte[65536];
        int used = 0;
        var state = new JsonReaderState();
        while (true)
        {
            int count = input.Read(bytes.AsSpan(used));
            used += count;
            var reader = new Utf8JsonReader(bytes.AsSpan(0, used), count == 0, state);
            while (reader.Read())
                if (reader.TokenType is JsonTokenType.String or JsonTokenType.PropertyName)
                    _ = Utf8.GetCharCount(reader.ValueSpan);
            if (count == 0)
                return;
            state = reader.CurrentState;
            used -= (int)reader.BytesConsumed;
            bytes.AsSpan((int)reader.BytesConsumed, used).CopyTo(bytes);
            if (used == bytes.Length)
            {
                if (used >= 16 << 20)
                    throw Invalid();
                Array.Resize(ref bytes, used * 2);
            }
        }
    }

    private static void Image(Stream input, long length, string extension)
    {
        if (length is < 8 or > ImageBytes)
            throw Invalid();
        byte[] bytes = new byte[length];
        input.ReadExactly(bytes);
        if (input.ReadByte() != -1)
            throw Invalid();
        using var image = new MemoryStream(bytes, writable: false);
        const BitmapCreateOptions flags = BitmapCreateOptions.IgnoreColorProfile;
        const BitmapCacheOption cache = BitmapCacheOption.None;
        BitmapDecoder decoder;
        if (extension == ".png")
        {
            if (!bytes.AsSpan().StartsWith(new byte[] {137, 80, 78, 71, 13, 10, 26, 10}) ||
                !bytes.AsSpan().EndsWith(new byte[] {73, 69, 78, 68, 174, 66, 96, 130}))
                throw Invalid();
            decoder = new PngBitmapDecoder(image, flags, cache);
        }
        else
        {
            if (!bytes.AsSpan().StartsWith(new byte[] {255, 216, 255}) || !bytes.AsSpan().EndsWith(new byte[] {255, 217}))
                throw Invalid();
            decoder = new JpegBitmapDecoder(image, flags, cache);
        }
        var frame = decoder.Frames.Single();
        if ((long)frame.PixelWidth * frame.PixelHeight is < 1 or > 20_000_000)
            throw Invalid();
        var stride = checked((frame.PixelWidth * frame.Format.BitsPerPixel + 7) / 8);
        var rows = Math.Clamp((1024 * 1024) / stride, 1, frame.PixelHeight);
        var buffer = new byte[checked(stride * rows)];
        for (var y = 0; y < frame.PixelHeight; y += rows)
            frame.CopyPixels(new(0, y, frame.PixelWidth, Math.Min(rows, frame.PixelHeight - y)), buffer, stride, 0);
    }

    private static void Workbook(Stream input)
    {
        Span<byte> signature = stackalloc byte[4];
        input.ReadExactly(signature);
        if (!signature.SequenceEqual("PK\u0003\u0004"u8))
            throw Invalid();
        input.Position = 0;
        using var archive = new ZipArchive(input, ZipArchiveMode.Read, leaveOpen: true);
        if (archive.Entries.Count is < 5 or > 10000)
            throw Invalid();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long size = 0;
        foreach (var entry in archive.Entries)
        {
            var path = entry.FullName;
            if (entry.IsEncrypted || (entry.ExternalAttributes >> 16 & 0xf000) == 0xa000 ||
                path.Contains('\\') || path.Contains(':') || path.Any(char.IsControl) ||
                path.TrimEnd('/').Split('/').Any(s => s is "." or ".." or "") ||
                !seen.Add(path.Normalize()) || entry.Length > WorkbookBytes - size)
                throw Invalid();
            size += entry.Length;
        }

        var sheets = new HashSet<string>();
        var targets = new Dictionary<string, string>();
        bool document = false, contentType = false;
        const string Spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        const string Rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
        foreach (var entry in archive.Entries)
        {
            var path = entry.FullName;
            if (entry.Name.Length == 0 && entry.Length == 0)
                continue;
            using var body = entry.Open();
            string suffix = Path.GetExtension(path).ToLowerInvariant();
            if (path.StartsWith("xl/media/", StringComparison.Ordinal) && suffix is ".png" or ".jpg" or ".jpeg")
            {
                Image(body, entry.Length, suffix);
                continue;
            }
            if (entry.Length == 0 || suffix is not (".xml" or ".rels") ||
                !(path.StartsWith("xl/", StringComparison.Ordinal) ||
                  path.StartsWith("docProps/", StringComparison.Ordinal) ||
                  path is "[Content_Types].xml" or "_rels/.rels"))
                throw Invalid();
            using var xml = XmlReader.Create(body, new XmlReaderSettings {
                DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null, MaxCharactersInDocument = entry.Length
            });
            while (xml.Read())
            {
                if (xml.NodeType != XmlNodeType.Element)
                    continue;
                if (xml.Depth == 0)
                {
                    if (path == "xl/workbook.xml" && (xml.LocalName != "workbook" || xml.NamespaceURI != Spreadsheet))
                        throw Invalid();
                    if (path.StartsWith("xl/worksheets/", StringComparison.Ordinal) && suffix == ".xml" &&
                        (xml.LocalName != "worksheet" || xml.NamespaceURI != Spreadsheet))
                        throw Invalid();
                }

                switch (xml.LocalName)
                {
                    case "Override" when path == "[Content_Types].xml": case "Default" when path == "[Content_Types].xml":
                        var type = xml.GetAttribute("ContentType") ?? throw Invalid();
                        if (type.Contains("macro", StringComparison.OrdinalIgnoreCase) ||
                            type.Contains("vba", StringComparison.OrdinalIgnoreCase) ||
                            type.Contains("activeX", StringComparison.OrdinalIgnoreCase))
                            throw Invalid();
                        if (path == "[Content_Types].xml" && xml.GetAttribute("PartName") == "/xl/workbook.xml")
                            contentType = type == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml";
                        break;
                    case "Relationship":
                        var target = xml.GetAttribute("Target") ?? throw Invalid();
                        var category = xml.GetAttribute("Type") ?? throw Invalid();
                        if (xml.GetAttribute("TargetMode") is not (null or "Internal") ||
                            target.Contains(':') || target.Contains('\\') || target.StartsWith("//", StringComparison.Ordinal) ||
                            category.Split('/').Last() is not ("worksheet" or "officeDocument" or "styles" or "theme" or
                            "sharedStrings" or "calcChain" or "extended-properties" or "core-properties" or
                            "image" or "drawing" or "table"))
                            throw Invalid();
                        if (path == "_rels/.rels" && category == Rel + "/officeDocument")
                            document = target.TrimStart('/') == "xl/workbook.xml";
                        if (path == "xl/_rels/workbook.xml.rels" && category == Rel + "/worksheet")
                            targets.Add(xml.GetAttribute("Id") ?? throw Invalid(),
                                target.StartsWith('/') ? target[1..] : "xl/" + target);
                        break;
                    case "sheet":
                        if (path != "xl/workbook.xml" || xml.NamespaceURI != Spreadsheet ||
                            xml.GetAttribute("state") is not (null or "visible") ||
                            !sheets.Add(xml.GetAttribute("id", Rel) ?? throw Invalid()))
                            throw Invalid();
                        break;
                    case "f": case "definedName":
                        if (xml.IsEmptyElement)
                            break;
                        var expression = xml.ReadString();
                        if (expression.IndexOfAny(['[', ']', '|']) >= 0 ||
                            expression.Contains("WEBSERVICE", StringComparison.OrdinalIgnoreCase) ||
                            expression.Contains("HYPERLINK", StringComparison.OrdinalIgnoreCase))
                            throw Invalid();
                        break;
                    case "externalReference": case "oleObject": case "control": case "connection":
                    case "externalLink": case "ddeLink": case "webPublishObject":
                        throw Invalid();
                }
            }
        }
        if (!document || !contentType || sheets.Count == 0 || !sheets.SetEquals(targets.Keys) ||
            targets.Values.Any(path => !path.StartsWith("xl/worksheets/", StringComparison.Ordinal) ||
                !path.EndsWith(".xml", StringComparison.Ordinal) || archive.GetEntry(path) is null))
            throw Invalid();
    }
}
