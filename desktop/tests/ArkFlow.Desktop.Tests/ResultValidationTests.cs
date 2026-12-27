using System.IO;
using System.IO.Compression;
using System.Text;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Xunit;

namespace ArkFlow.Desktop.Tests;

public sealed class ResultValidationTests
{
    [Theory]
    [InlineData("record.csv", "\uFEFFkey,value\r\na,\"before\n\"\"after\"\"\"\r\n")]
    [InlineData("record.tsv", "key\tvalue\none\t7")]
    [InlineData("info.json", "{\"ok\":true,\"text\":\"표본\"}")]
    [InlineData("info.txt", "요약\n42")]
    public void ISO_04_ValidTextPreservesHandlePosition(string name, string value)
    {
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes(value));
        stream.Position = stream.Length;
        ResultValidation.Check(name, stream);
        Assert.Equal(stream.Length, stream.Position);
    }

    [Theory]
    [InlineData("record.csv", "key,value\n2")]
    [InlineData("record.tsv", "key\t\"open")]
    [InlineData("record.csv", "MZ\0")]
    [InlineData("record.exe", "key,value")]
    [InlineData("record.json", "[]{}")]
    [InlineData("record.json", "{\"data\":}")]
    [InlineData("record.xlsx", "PK")]
    [InlineData("record.png", "표본")]
    public void ISO_04_RejectsWrongFormat(string name, string value)
    {
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes(value));
        Assert.Throws<InvalidDataException>(() => ResultValidation.Check(name, stream));
        Assert.Equal(0, stream.Position);
    }

    [Fact]
    public void ISO_04_BAT_01_OnlyPythonCsvAcceptsVariableRecordWidth()
    {
        const string text = "title\r\nname,value\r\n\"first\nsecond\",5,8\r\none";
        using var data = new MemoryStream(Encoding.UTF8.GetBytes(text));
        ResultValidation.Check("result.CSV", data, allowVariableCsvWidth: true);
        Assert.Throws<InvalidDataException>(() => ResultValidation.Check("result.csv", data));
        Assert.Throws<InvalidDataException>(() => ToolRunner.ValidateCsv(data));
        Assert.Equal(0, data.Position);

        var temp = Directory.CreateTempSubdirectory("ArkFlow-Widths-");
        try
        {
            var output = temp.CreateSubdirectory("output");
            File.WriteAllText(Path.Combine(output.FullName, "result.csv"), text);
            var run = new IsolatedRun("test", "", "", temp.FullName, "", []);
            Assert.Single(Snapshot.Outputs(run, []));
            var tool = run with { Tool = new ToolLaunch([], false, "") };
            Assert.Throws<InvalidDataException>(() => Snapshot.Outputs(tool, []));
        }
        finally { temp.Delete(true); }
    }

    [Theory]
    [InlineData("report.csv", "")]
    [InlineData("report.csv", "\r\n")]
    [InlineData("report.csv", "one,two\n\"open")]
    [InlineData("report.csv", "one\n\"end\"bad,2")]
    [InlineData("report.csv", "one,two\n\0")]
    [InlineData("report.csv", "MZ")]
    [InlineData("report.tsv", "one\ttwo\n1")]
    public void ISO_04_VariableCsvDoesNotWeakenFormatChecks(string name, string text)
    {
        using var data = new MemoryStream(Encoding.UTF8.GetBytes(text));
        Assert.Throws<InvalidDataException>(() => ResultValidation.Check(name, data, allowVariableCsvWidth: true));
    }

    [Fact]
    public void ISO_04_JsonCrossesChunkBoundaryAndRejectsBadBytes()
    {
        using var json = new MemoryStream(Encoding.UTF8.GetBytes("[\"" + new string('a', 130000) + "\"]"));
        ResultValidation.Check("data.json", json);
        json.Position = 90000;
        json.WriteByte(0xff);
        Assert.Throws<InvalidDataException>(() => ResultValidation.Check("data.json", json));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void ISO_04_DOC_03_ImageMustDecodeWithRightExtension(bool png)
    {
        using var image = new MemoryStream();
        BitmapEncoder encoder = png ? new PngBitmapEncoder() : new JpegBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(BitmapSource.Create(2, 2, 96, 96, PixelFormats.Bgr24,
            null, new byte[12], 6)));
        encoder.Save(image);
        ResultValidation.Check(png ? "sample.png" : "sample.jpeg", image);
        Assert.Throws<InvalidDataException>(() => ResultValidation.Check(png ? "sample.jpg" : "sample.png", image));
        image.SetLength(image.Length - 2);
        Assert.Throws<InvalidDataException>(() => ResultValidation.Check(png ? "sample.png" : "sample.jpg", image));
    }

    [Fact]
    public void ISO_04_XLS_01_RejectsHiddenSheetsExternalReferencesAndInvalidMembers()
    {
        using var good = Workbook("visible");
        ResultValidation.Check("sample.xlsx", good);
        foreach (var variant in new[] {"hidden", "veryHidden", "external", "macro", "duplicate", "escape", "object"})
        {
            using var bad = Workbook(variant);
            Assert.Throws<InvalidDataException>(() => ResultValidation.Check("sample.xlsx", bad));
        }
    }

    private static MemoryStream Workbook(string variant)
    {
        const string api = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
        const string ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
        var stream = new MemoryStream();
        using var file = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        var state = variant is "hidden" or "veryHidden" ? variant : "visible";
        var target = variant == "external" ? "External" : "Internal";
        void Add(string path, string xml)
        {
            using var part = file.CreateEntry(path).Open();
            part.Write(Encoding.UTF8.GetBytes(xml));
        }
        Add("[Content_Types].xml", "<Types><Override PartName='/xl/workbook.xml' " +
            "ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'/></Types>");
        Add("_rels/.rels", $"<Relationships><Relationship Type='{api}/officeDocument' Target='xl/workbook.xml'/></Relationships>");
        Add("xl/workbook.xml", $"<workbook xmlns='{ns}' xmlns:r='{api}'><sheets><sheet state='{state}' " +
            "name='Sheet' sheetId='1' r:id='r1'/></sheets></workbook>");
        Add("xl/_rels/workbook.xml.rels", $"<Relationships><Relationship Id='r1' Type='{api}/worksheet' " +
            $"TargetMode='{target}' Target='worksheets/sheet1.xml'/></Relationships>");
        Add("xl/worksheets/sheet1.xml", $"<worksheet xmlns='{ns}'><sheetData/></worksheet>");
        if (variant == "macro") Add("xl/vbaProject.bin", "MZ");
        if (variant == "duplicate") Add("xl/WORKBOOK.xml", "<workbook/>");
        if (variant == "escape") Add("../xl/part.xml", "<data/>");
        if (variant == "object") Add("xl/part.xml", "<oleObject/>");
        return stream;
    }
}
