using Microsoft.Win32;
using System.IO;
using System.Windows;

namespace ArkFlow.Desktop;

internal sealed partial class Bootstrap
{
    public string? Select(Window owner)
    {
        var dialog = new LocationDialog(this) { Owner = owner };
        return dialog.ShowDialog() == true ? dialog.Root : null;
    }
}

internal partial class LocationDialog : Window
{
    private readonly Bootstrap _bootstrap;
    public string? Root { get; private set; }

    public LocationDialog(Bootstrap bootstrap)
    {
        InitializeComponent();
        DialogSurface.Bind(this);
        _bootstrap = bootstrap;
        DataRoot.Text = bootstrap.Profile;
        DataRoot.TextChanged += (_, _) => Issue.Visibility = Visibility.Collapsed;
    }

    private void UseDefault(object sender, RoutedEventArgs e) => DataRoot.Text = _bootstrap.Profile;

    private void Browse(object sender, RoutedEventArgs e)
    {
        try
        {
            var dialog = new OpenFolderDialog
            {
                Title = "데이터 저장 위치 선택",
                InitialDirectory = _bootstrap.Profile,
                AddToRecent = false,
                DereferenceLinks = false
            };
            if (dialog.ShowDialog(this) == true) DataRoot.Text = dialog.FolderName;
        }
        catch (Exception)
        {
            ShowIssue("폴더를 열 수 없습니다. 저장 위치를 직접 입력해 주세요.");
        }
    }

    private void Start(object sender, RoutedEventArgs e)
    {
        try
        {
            Root = _bootstrap.Choose(DataRoot.Text);
            DialogResult = true;
        }
        catch (InvalidDataException ex) { ShowIssue(ex.Message); }
        catch (Exception ex) when (ex is IOException or ArgumentException or UnauthorizedAccessException)
        {
            ShowIssue("이 PC의 고정 NTFS 드라이브에서 쓰기 가능한 폴더를 선택해 주세요. 연결된 폴더나 사용 중인 작업공간은 열 수 없습니다.");
        }
    }

    private void ShowIssue(string text)
    {
        Issue.Text = text;
        Issue.Visibility = Visibility.Visible;
        DataRoot.Focus();
    }
}
