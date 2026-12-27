using Microsoft.Win32;
using System.Globalization;
using System.IO;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace ArkFlow.Desktop;

internal sealed class ToolSettingsDialog : Window
{
    private bool _busy;

    internal ToolSettingsDialog(Window owner, ToolRegistry registry, Func<ToolConfig, string, Task<bool>> test,
        Func<Task> sync)
    {
        Owner = owner;
        DialogSurface.Bind(this);
        ShowInTaskbar = false;
        Title = "로컬 도구 관리";
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Width = 740;
        Height = Math.Min(810, SystemParameters.WorkArea.Height * .9);
        MinWidth = 530;
        MinHeight = 410;
        Background = Brushes.White;
        FontFamily = new FontFamily("Malgun Gothic");
        FontSize = 13;
        var body = new DockPanel { Margin = new Thickness(22, 14, 22, 16) };
        Content = body;
        var footer = new StackPanel();
        DockPanel.SetDock(footer, Dock.Bottom);
        body.Children.Add(footer);
        var status = Id(new TextBlock { TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 10),
            Foreground = Brushes.MidnightBlue }, "ToolStatus");
        footer.Children.Add(status);
        var actions = Row(footer, HorizontalAlignment.Right);
        var testButton = ButtonIn(actions, "검토 후 등록", "ToolTest");
        var done = ButtonIn(actions, "닫기", "ToolDone");
        done.IsCancel = true;
        done.Click += (_, _) => Close();

        var form = new StackPanel { Margin = new Thickness(0, 0, 10, 0) };
        body.Children.Add(new ScrollViewer { Content = form, VerticalScrollBarVisibility = ScrollBarVisibility.Auto });
        form.Children.Add(new TextBlock { Text = "로컬 도구", FontSize = 22, FontWeight = FontWeights.SemiBold });
        Help(form, "선택한 실행 파일과 명시한 DLL만 검증합니다. 합성 표본으로 테스트를 통과한 설정만 대화에서 사용할 수 있습니다.");
        var tools = Row(form);
        var list = Id(new ComboBox { Width = 285, Height = 30 }, "ToolList");
        tools.Children.Add(list);
        var remove = ButtonIn(tools, "선택한 등록 삭제", "ToolRemove");
        var reset = ButtonIn(tools, "새 도구", "ToolNew");
        var basic = Row(form);
        var id = Field(basic, "도구 ID", "ToolId", 185);
        var label = Field(basic, "표시명", "ToolLabel", 190);
        var extension = Field(basic, "입력 확장자 (쉼표 구분)", "ToolExtension", 202);
        extension.Text = ".bin";
        var choose = Row(form);
        var exeButton = ButtonIn(choose, "실행 파일 선택", "ToolChoose");
        var dllButton = ButtonIn(choose, "동반 DLL 선택", "ToolLibraries");
        var command = Field(form, "명령줄 한 줄   ·   {input} 필수   ·   {output} 또는 {output_dir} 선택", "ToolCommand");
        var preview = Help(form, "");
        var libs = Field(form, "동반 DLL   ·   한 줄에 한 경로", "ToolDlls");
        libs.AcceptsReturn = true;
        libs.Height = 54;
        libs.VerticalScrollBarVisibility = ScrollBarVisibility.Auto;
        var options = Row(form);
        var output = Id(new ComboBox { Width = 295, Height = 30, Margin = new Thickness(0, 0, 12, 0),
            ItemsSource = new[] { "출력 인자 없음 · 입력 파일 옆", "출력 인자 없음 · 작업 폴더", "출력 인자 사용" },
            SelectedIndex = 0 }, "ToolMode");
        options.Children.Add(output);
        var fixture = Id(new ComboBox { Width = 270, Height = 30, ItemsSource = new[] { "합성 표본 · 숫자 1 (첫 확장자)" },
            SelectedIndex = 0 }, "ToolSample");
        options.Children.Add(fixture);
        var options2 = Row(form);
        var time = Field(options2, "개별 제한 초 (1~600)", "ToolTimeout", 185);
        var wall = Field(options2, "배치 제한 초 (1~1800)", "BatchTimeout", 190);
        var bytes = Field(options2, "배치 출력 한도 (바이트)", "BatchOutput", 202);
        time.Text = "120";
        wall.Text = "1800";
        bytes.Text = "4294967296";
        Help(form, "입력당 UTF-8 CSV 1개가 필요합니다. 개별 실행은 메모리 1 GiB, CPU 60초, 출력 1 GiB까지 허용합니다.");

        void Refresh()
        {
            list.ItemsSource = registry.Entries();
            list.DisplayMemberPath = "ToolId";
            list.SelectedIndex = -1;
            list.Text = "";
        }
        Refresh();
        list.SelectionChanged += (_, _) =>
        {
            if (list.SelectedItem is not ToolConfig c) return;
            id.Text = c.ToolId;
            label.Text = c.Label;
            extension.Text = string.Join(", ", c.InputExts);
            command.Text = string.Join(' ', c.ArgvTemplate.Prepend(c.ExePath).Select(ToolCommand.Quote));
            libs.Text = string.Join(Environment.NewLine, c.Dlls.Select(d => d.Path));
            output.SelectedIndex = c.OutputMode switch { "beside_input" => 0, "working_directory" => 1, _ => 2 };
            time.Text = (c.TimeoutMs / 1000).ToString();
            wall.Text = (c.BatchWallMs / 1000).ToString();
            bytes.Text = c.BatchOutputBytes.ToString();
            status.Text = "등록 구성 SHA-256 " + c.ConfigSha256;
        };
        reset.Click += (_, _) =>
        {
            list.SelectedIndex = -1;
            id.Text = label.Text = command.Text = libs.Text = status.Text = "";
            extension.Text = ".bin";
            time.Text = "120";
            wall.Text = "1800";
            bytes.Text = "4294967296";
            output.SelectedIndex = 0;
        };
        exeButton.Click += (_, _) =>
        {
            var picker = new OpenFileDialog { Filter = "실행 파일|*.exe" };
            if (picker.ShowDialog(this) == true) command.Text = ToolCommand.Quote(picker.FileName) + " \"{input}\"";
        };
        dllButton.Click += (_, _) =>
        {
            var picker = new OpenFileDialog { Filter = "동반 DLL|*.dll", Multiselect = true };
            if (picker.ShowDialog(this) == true) libs.Text = string.Join(Environment.NewLine, picker.FileNames);
        };
        command.TextChanged += (_, _) =>
        {
            try
            {
                var args = ToolCommand.Parse(command.Text);
                preview.Text = string.Join("\n", args.Select((s, i) => $"argv[{i}]  {s}"));
                bool declared = args.Any(a => a is "{output}" or "{output_dir}");
                output.IsEnabled = !declared;
                if (declared) output.SelectedIndex = 2;
                else if (output.SelectedIndex == 2) output.SelectedIndex = 0;
            }
            catch (InvalidDataException e) { preview.Text = e.Message; }
        };
        Closing += (_, e) => e.Cancel = _busy;
        void Busy(bool value)
        {
            _busy = value;
            form.IsEnabled = testButton.IsEnabled = done.IsEnabled = !value;
        }
        remove.Click += async (_, _) =>
        {
            if (list.SelectedItem is not ToolConfig item) return;
            if (MessageBox.Show(this, "등록을 삭제하시겠습니까? 원본 파일은 유지됩니다.", Title,
                    MessageBoxButton.OKCancel, MessageBoxImage.Question, MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
            Busy(true);
            try
            {
                registry.Remove(item.ToolId);
                Refresh();
                await sync();
                status.Text = "등록 삭제 완료";
            }
            catch { status.Text = "등록 삭제 또는 목록 갱신에 실패했습니다."; }
            finally { Busy(false); }
        };
        testButton.Click += async (_, _) =>
        {
            Busy(true);
            status.Text = "등록 정보를 확인하고 있습니다.";
            try
            {
                string key = id.Text.Trim(), name = label.Text.Trim(), line = command.Text;
                var dlls = libs.Text.Split(['\n','\r'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                var exts = extension.Text.Split(',', StringSplitOptions.TrimEntries);
                string mode = output.SelectedIndex == 1 ? "working_directory" : "beside_input";
                int timeout = checked(int.Parse(time.Text, CultureInfo.InvariantCulture) * 1000);
                int batch = checked(int.Parse(wall.Text, CultureInfo.InvariantCulture) * 1000);
                long bound = long.Parse(bytes.Text, CultureInfo.InvariantCulture);
                var candidate = await Task.Run(() => ToolConfig.Create(key, name, line, dlls, exts, mode, timeout, batch, bound));
                string digest = candidate.ConfigSha256;
                status.Text = "합성 표본 승인 및 실행을 기다리고 있습니다.";
                if (!await test(candidate, "sample"))
                {
                    status.Text = "테스트 실패 또는 승인 취소로 등록하지 않았습니다.";
                    return;
                }
                await Task.Run(() => registry.SaveVerified(candidate, digest));
                Refresh();
                await sync();
                status.Text = "등록 완료 · " + key;
            }
            catch (InvalidDataException) { status.Text = "등록 거절 · 파일 형식, 동반 DLL, 인자, 제한을 확인하세요."; }
            catch { status.Text = "등록 또는 목록 갱신 실패 · 파일과 실행 상태를 확인하세요."; }
            finally { Busy(false); Activate(); }
        };
    }

    private static T Id<T>(T target, string id) where T : DependencyObject
    {
        AutomationProperties.SetAutomationId(target, id);
        return target;
    }

    private static StackPanel Row(Panel parent, HorizontalAlignment side = HorizontalAlignment.Left)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = side, Margin = new Thickness(0, 8, 0, 0) };
        parent.Children.Add(row);
        return row;
    }

    private static TextBlock Help(Panel panel, string text)
    {
        var block = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 2),
            Foreground = Brushes.SlateGray };
        panel.Children.Add(block);
        return block;
    }

    private static TextBox Field(Panel panel, string name, string id, double width = double.NaN)
    {
        var field = new StackPanel { Width = width, Margin = new Thickness(0, 4, 12, 4) };
        panel.Children.Add(field);
        Help(field, name);
        var editor = Id(new TextBox { Padding = new Thickness(5, 5, 5, 5), MaxLength = 16384 }, id);
        AutomationProperties.SetName(editor, name);
        field.Children.Add(editor);
        return editor;
    }

    private static Button ButtonIn(Panel panel, string title, string id)
    {
        var button = Id(new Button { Content = title, Padding = new Thickness(12, 5, 12, 5),
            Margin = new Thickness(6, 0, 0, 0) }, id);
        panel.Children.Add(button);
        return button;
    }
}
