using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using static ArkFlow.Desktop.Snapshot;

namespace ArkFlow.Desktop;

// INP-02. 두 규격을 별도 DTO로 검사한다. 승인한 표 외의 필드는 역직렬화 단계에서 거절한다.
internal static partial class TableInput
{
    private sealed record Table(int Schema, string InputId, string TableId, string DocumentId, long Version,
        string SheetId, string SheetName, string RangeA1, string LayoutType, string Name, Row[] Records);
    private sealed record Row(int RecordIndex, JsonElement Group, string? GroupCell, Cell[] Cells);
    private sealed record Cell(string Key, string Label, JsonElement Value, string? Unit, double Scale,
        string SourceCell, string? LabelCell);
    private sealed record Grid(int Schema, string InputId, string TableId, string DocumentId, long Version,
        string SheetId, string SheetName, string RangeA1, string LayoutType, string Name, string? Note,
        string[] Cols, string[] Merges, GridRow[] Rows);
    private sealed record GridRow(int R, JsonElement[] V, Dictionary<string,string>? Fmt = null);

    public static void Check(Stream json, Source source)
    {
        json.Position = 0;
        using var doc = JsonDocument.Parse(json, new JsonDocumentOptions { AllowDuplicateProperties = false });
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("schema", out var schema)
            || schema.ValueKind != JsonValueKind.Number || !schema.TryGetInt32(out int version))
            throw new InvalidDataException();
        if (version == 2)
        {
            var grid = root.Deserialize<Grid>(EngineClient.Json) ?? throw new InvalidDataException();
            Identity(source, grid.InputId, grid.TableId, grid.DocumentId, grid.Version);
            Require(grid.LayoutType == "raw_grid" && !string.IsNullOrWhiteSpace(grid.SheetId)
                && !string.IsNullOrWhiteSpace(grid.SheetName) && !string.IsNullOrWhiteSpace(grid.Name));
            if (grid.Note is { } note)
                Require(note.EnumerateRunes().Count() <= 500 &&
                    !note.Any(c => char.IsControl(c) || c is '\u2028' or '\u2029'));
            CheckGrid(grid);
            return;
        }
        Require(version == 1);
        var table = root.Deserialize<Table>(EngineClient.Json) ?? throw new InvalidDataException();
        Identity(source, table.InputId, table.TableId, table.DocumentId, table.Version);
        Require(table.LayoutType is "column_header" or "row_header" or "key_value");
        int index = 0;
        foreach (var row in table.Records)
        {
            if (row is null) throw new InvalidDataException();
            Require(row.RecordIndex == index++ && Scalar(row.Group));
            foreach (var cell in row.Cells)
                Require(cell is not null && Scalar(cell.Value) && double.IsFinite(cell.Scale) &&
                    cell.Scale > 0 && !string.IsNullOrEmpty(cell.SourceCell));
        }
    }

    private static void Identity(Source source, string input, string table, string document, long version) =>
        Require(input == source.Id && BridgeSession.IsId(table) && BridgeSession.IsId(document) &&
            version > 0 && version.ToString(CultureInfo.InvariantCulture) == source.EntryVersion);

    [GeneratedRegex(@"\A([A-Z]{1,3})([1-9][0-9]{0,6}):([A-Z]{1,3})([1-9][0-9]{0,6})\z")]
    private static partial Regex Address();

    private static int Column(string name)
    {
        Require(name is {Length: >= 1 and <= 3});
        int value = 0;
        foreach (char c in name)
        {
            Require(c is >= 'A' and <= 'Z');
            value = 26 * value + c - 'A' + 1;
        }
        return value;
    }

    private static (int Left, int Top, int Right, int Bottom) Box(string text)
    {
        if (text is null) throw new InvalidDataException();
        var m = Address().Match(text);
        Require(m.Success);
        int left = Column(m.Groups[1].Value), right = Column(m.Groups[3].Value);
        int top = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
        int bottom = int.Parse(m.Groups[4].Value, CultureInfo.InvariantCulture);
        Require(left <= right && right <= 16384 && top <= bottom && bottom <= 1048576);
        return (left, top, right, bottom);
    }

    private static void CheckGrid(Grid grid)
    {
        var bounds = Box(grid.RangeA1);
        int width = bounds.Right - bounds.Left + 1, height = bounds.Bottom - bounds.Top + 1;
        Require(grid.Cols.Length == width && (long)width * height <= 250000 && grid.Rows.Length <= height);
        for (int i = 0; i < width; i++) Require(Column(grid.Cols[i]) == bounds.Left + i);
        // 0은 일반 셀, 1은 병합 기준 셀, 2는 값이 없어야 하는 병합 내부다.
        var merged = new byte[width * height];
        foreach (string range in grid.Merges)
        {
            var b = Box(range);
            Require(b.Left >= bounds.Left && b.Right <= bounds.Right && b.Top >= bounds.Top && b.Bottom <= bounds.Bottom);
            for (int r = b.Top; r <= b.Bottom; r++)
            for (int c = b.Left; c <= b.Right; c++)
            {
                int idx = (r - bounds.Top) * width + c - bounds.Left;
                Require(merged[idx] == 0);
                merged[idx] = (byte)(r == b.Top && c == b.Left ? 1 : 2);
            }
        }
        int previous = bounds.Top - 1;
        foreach (var row in grid.Rows)
        {
            if (row is null) throw new InvalidDataException();
            Require(row.R > previous && row.R <= bounds.Bottom && row.V.Length == width);
            previous = row.R;
            for (int i = 0; i < width; i++)
                Require(Scalar(row.V[i]) && (merged[(row.R - bounds.Top) * width + i] != 2 ||
                                             row.V[i].ValueKind == JsonValueKind.Null));
            if (row.Fmt is null) continue;
            foreach (var (key, format) in row.Fmt)
                Require(int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out int offset)
                    && offset >= 0 && offset < width && offset.ToString(CultureInfo.InvariantCulture) == key
                    && !string.IsNullOrWhiteSpace(format) && format.EnumerateRunes().Count() <= 4096);
        }
    }

    private static bool Scalar(JsonElement value) =>
        value.ValueKind is JsonValueKind.Null or JsonValueKind.String or JsonValueKind.True or JsonValueKind.False ||
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number) && double.IsFinite(number);
}
