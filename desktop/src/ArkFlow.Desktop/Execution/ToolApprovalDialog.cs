using System.IO;
using System.Text;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;

namespace ArkFlow.Desktop;

internal sealed class ToolApprovalDialog : Window
{
    internal ToolApprovalDialog(Window owner, ToolSnapshot snapshot)
    {
        var config = snapshot.Config;
        var p = snapshot.Plan;
        Owner = owner;
        DialogSurface.Bind(this);
        ShowInTaskbar = false;
        Title = "ArkFlow · 로컬 도구 실행 승인";
        Width = Math.Min(790, SystemParameters.WorkArea.Width - 30);
        Height = Math.Min(650, SystemParameters.WorkArea.Height - 30);
        MinHeight = 320;
        MinWidth = 440;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        var panel = new DockPanel { Margin = new Thickness(22) };
        var cancel = new Button { Content = "취소", IsCancel = true, MinWidth = 90 };
        var approve = new Button { Content = "목록 확인 후 실행", Margin = new Thickness(10,0,0,0), MinWidth = 160 };
        AutomationProperties.SetAutomationId(approve, "ApproveTool");
        AutomationProperties.SetAutomationId(cancel, "CancelTool");
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Height = 36, HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new Thickness(0,16,0,0), Children = { cancel, approve } };
        DockPanel.SetDock(actions, Dock.Bottom);
        panel.Children.Add(actions);
        var done = snapshot.Journal?.Completed.Length ?? 0;
        var heading = new TextBlock { Text = p.Kind == "tool_test" ? "합성 표본 테스트 · 프로젝트에 저장하지 않습니다" :
            $"{config.Label}   ·   {snapshot.Jobs.Count - done}개 실행   /   {done}개 완료", FontSize = 19, FontWeight = FontWeights.SemiBold,
            TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0,0,0,12) };
        DockPanel.SetDock(heading, Dock.Top);
        panel.Children.Add(heading);
        var text = new StringBuilder()
            .AppendLine($"도구  {config.ToolId}   ·   {config.OutputMode}   ·   CSV 1개씩")
            .AppendLine($"전체 {snapshot.Jobs.Count}개 · 실행 입력 {snapshot.Jobs.Skip(done).Sum(x => x.Size):N0} B")
            .AppendLine($"누적 출력 상한 {snapshot.Ceiling:N0} B   ·   개별 {Math.Min(config.TimeoutMs, snapshot.Timeout)/1000}초   ·   전체 {snapshot.Timeout/1000}초")
            .AppendLine($"개별 메모리 1 GiB · CPU 60초   /   전체 CPU {p.Limits.CpuMs/1000}초")
            .AppendLine(p.Kind == "tool_test" ? "테스트 종료 후 결과 폐기" : $"게시  Data_Folder/output/{p.BatchId ?? p.ExecutionId}/")
            .AppendLine().AppendLine(config.ExePath).AppendLine("EXE SHA-256  " + config.ExeSha256)
            .AppendLine("설정 SHA-256  " + config.ConfigSha256);
        foreach (var dll in config.Dlls) text.AppendLine($"{dll.Name}   {dll.Sha256}");
        text.AppendLine().AppendLine("격리된 사본에 적용할 인자");
        foreach (var ext in snapshot.Jobs.Skip(done).Select(x => Path.GetExtension(x.FullPath)).Distinct())
            text.AppendLine(config.Preview(ext));
        text.AppendLine().AppendLine("승인 목록");
        foreach (var (i, item) in snapshot.Jobs.Index())
            text.AppendLine($"{(i < done ? "[완료]" : "[실행]")} {item.PairId}   {item.Display}   ({item.Size:N0} B)").AppendLine(item.Sha256);
        var details = new TextBox { Text = text.ToString(), IsReadOnly = true, TextWrapping = TextWrapping.Wrap,
            Padding = new Thickness(12), VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        AutomationProperties.SetAutomationId(details, "ToolApprovalDetails");
        panel.Children.Add(details);
        Content = panel;
        Loaded += (_, _) => Keyboard.Focus(cancel);
        PreviewKeyDown += (_, e) => { if (e.Key == Key.Enter) e.Handled = true; };
        approve.Click += (_, _) => DialogResult = true;
    }
}
