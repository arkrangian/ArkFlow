using System.Windows;
using System.Windows.Input;

namespace ArkFlow.Desktop;

internal partial class ApprovalDialog : Window
{
    internal ApprovalDialog(MainWindow owner, Snapshot snapshot)
    {
        InitializeComponent();
        DialogSurface.Bind(this);
        Owner = owner;
        var bounds = SystemParameters.WorkArea;
        Height = Math.Max(MinHeight, Math.Min(Height, bounds.Height - 16));
        Width = Math.Max(MinWidth, Math.Min(Width, bounds.Width - 16));
        var p = snapshot.Plan;
        Explanation.Text = p.Explanation;
        Script.Text = p.Code;
        Digest.Text = $"SHA-256   {p.CodeSha256}";
        var limit = p.Limits;
        ResourcesText.Text = $"메모리 {limit.MemoryBytes / 1048576:N0} MiB   ·   CPU {limit.CpuMs/1000d:g}초   ·   시간 {limit.WallMs/1000d:g}초   ·   결과 {limit.MaxFiles}개 / {limit.OutputBytes:N0} B";
        Location.Text = $"결과 폴더   Data_Folder/output/{p.ExecutionId}/";
        static string Kind(Source s) => s.Kind switch
        {
            "table" => $"AI 표 · 버전 {s.EntryVersion}",
            "folder" => "폴더",
            _ => "파일"
        };
        InputList.Text = string.Join("\n", snapshot.Sources.Select(s =>
            $"{s.Label}  ·  {Kind(s)}  ·  {s.Files.Length:N0}개  ·  {s.Files.Sum(f => f.SizeBytes):N0} B"));
        Manifest.Text = string.Join("\n\n", snapshot.Sources.Select(s =>
            $"[{s.Id}] {s.Path}\n{s.Sha256}\n" +
            string.Join("\n", s.Files.Select(f => $"  {f.RelativePath}  ({f.SizeBytes:N0} B)\n  {f.Sha256}"))));
        if (p.SkillSha256 != null) Manifest.Text += $"\n\nSkill SHA-256  {p.SkillSha256}";
        PreviewKeyDown += (_, e) => { if (e.Key == Key.Enter) e.Handled = true; };
        ContentRendered += (_, _) => Keyboard.Focus(Cancel);
        Approve.Click += (_, _) => DialogResult = true;
    }
}
