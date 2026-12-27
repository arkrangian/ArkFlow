using Microsoft.Web.WebView2.Core;
using System.ComponentModel;
using System.IO;
using System.Windows;

namespace ArkFlow.Desktop;

public sealed partial class MainWindow : Window
{
    private readonly Bootstrap _bootstrap;
    private readonly bool _prompt;
    private string _root = "";
    private readonly CancellationTokenSource _lifetime = new();
    private ExecutionCoordinator? _runs;
    private LocalEngine? _engine;
    private TrustedPage? _page;
    private bool _starting;
    private bool _closing;
    private bool _terminated;
    private RunDiagnostic? _diagnostic;

    internal MainWindow(Bootstrap bootstrap, bool prompt)
    {
        _bootstrap = bootstrap;
        _prompt = prompt;
        InitializeComponent();
#if DIAGNOSTIC_ACCEPTANCE
        MinWidth = 520;
        MinHeight = 440;
        Width = 830;
        Height = 574;
#else
        Width = Math.Min(Width, SystemParameters.WorkArea.Width);
        Height = Math.Min(Height, SystemParameters.WorkArea.Height);
#endif
        StateChanged += (_, _) => UpdateFrame();
        SizeChanged += (_, _) => UpdateFrame();
        DpiChanged += (_, _) => UpdateFrame();
    }

    private void UpdateFrame()
    {
        // HwndHost가 일반 창의 크기 조절 영역을 가리지 않도록 한다.
        Frame.Margin = WindowState == WindowState.Maximized
            ? MonitorFrame.MaximizedInsets(this) : new Thickness(6);
    }

    private void OnMinimize(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;
    private void OnMaximize(object sender, RoutedEventArgs e) =>
        WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;

    private void OnDrag(object sender, System.Windows.Input.MouseButtonEventArgs e)
    {
        if (e.ClickCount == 2) OnMaximize(sender, e);
        else if (e.LeftButton == System.Windows.Input.MouseButtonState.Pressed) DragMove();
    }

    public void BringForward()
    {
        if (WindowState == WindowState.Minimized)
            WindowState = WindowState.Normal;
        Activate();
    }

    private async void OnFirstRender(object? sender, EventArgs e)
    {
        // 최초 저장 위치 모달을 열기 전에 소유 창과 작업 표시줄 단추가 실제로 표시되어야 한다.
        ContentRendered -= OnFirstRender;
        await StartAsync();
    }

    private async void OnRetry(object sender, RoutedEventArgs e) => await StartAsync();
    private void OnCloseClick(object sender, RoutedEventArgs e) => Close();

    private async Task StartAsync()
    {
        if (_starting || _closing)
            return;
        _starting = true;
        _diagnostic = null;
        Actions.Visibility = Visibility.Collapsed;
        Progress.Visibility = Visibility.Visible;
        Heading.Text = "ArkFlow";
        Description.Text = "이 PC에서 개인 작업공간을 준비하고 있습니다.";
        Title = "ArkFlow · 준비 중";
        try
        {
            await ClearAsync();
            if (_closing)
                return;
            if (!HasBrowserRuntime())
            {
                MissingRuntime();
                return;
            }

            if (_root.Length == 0)
            {
                var selected = _bootstrap.Read() ?? (_prompt ? _bootstrap.Select(this) : _bootstrap.Profile);
                if (selected is null) { Close(); return; }
                _root = selected;
            }
            if (_closing) return;
            if (!await Task.Run(() => AnalysisRecovery.Recover(_root)))
            {
                var issue = RunDiagnostic.Recovery(RunPhase.Run);
                ShowIssue("격리 상태 확인 필요", issue.Guidance, issue);
                return;
            }
            if (_closing) return;
            await Task.Run(() => BatchJournal.Inspect(_root));
            _engine = new LocalEngine(AppContext.BaseDirectory, _root);
            _engine.Disconnected += Disconnected;
            var access = await _engine.ReadyAsync(_lifetime.Token);
            if (_closing)
                return;
            _runs = new ExecutionCoordinator(this, _root, _engine.Client);
            await TrustedPage.SyncToolsAsync(_engine.Client, new ToolRegistry(_root), _lifetime.Token);
            if (_closing) return;
            var page = new TrustedPage(this, _engine.Client, _root, _bootstrap, _runs);
            _page = page;
            Surface.Children.Add(page.Browser);
            // 웹 문서 탐색 전에 숨겨진 호스트의 실제 배치를 확정한다.
            Surface.UpdateLayout();
            page.Diagnosed += ShowResult;
            await page.NavigateAsync(_bootstrap.Profile, access);
        }
        catch (WebView2RuntimeNotFoundException) { MissingRuntime(); }
        catch (DllNotFoundException) { MissingRuntime(); }
        catch (Exception error)
        {
            if (!_closing)
            {
                var issue = RunDiagnostic.Describe(error, RunPhase.Stage);
                if (issue.Code == "STAGE_FAILED") ShowResult(false);
                else ShowIssue("작업공간 확인 필요", issue.Guidance, issue);
            }
        }
        finally
        {
            _starting = false;
        }
    }

    private static bool HasBrowserRuntime()
    {
        try
        {
            return !string.IsNullOrWhiteSpace(CoreWebView2Environment.GetAvailableBrowserVersionString());
        }
        catch (Exception)
        {
            return false;
        }
    }

    private void MissingRuntime() => ShowIssue("WebView2 설치 필요",
        "화면을 열려면 WebView2 Runtime이 필요합니다. 오프라인 Evergreen Standalone 설치 관리자(x64)로 설치한 후 다시 확인해 주세요. 앱 구성 파일이 누락된 경우 ArkFlow를 복구해 주세요.");

    private void Disconnected() => ShowResult(false);

    private void ShowResult(bool ok)
    {
        if (_closing)
            return;
        if (!ok)
        {
            _ = _runs?.StopAsync();
            ShowIssue("연결 확인 필요", "개인 작업공간에 연결하지 못했습니다. 앱 구성 파일과 저장소 상태를 확인한 후 다시 시도해 주세요.");
            return;
        }
#if DIAGNOSTIC_ACCEPTANCE
        Title = "ArkFlow · 연결 완료";
        SystemBar.Visibility = Visibility.Visible;
        Surface.Margin = new Thickness(0, 38, 0, 0);
#else
        Title = "ArkFlow";
        SystemBar.Visibility = Visibility.Collapsed;
#endif
        Notice.Visibility = Visibility.Collapsed;
        Surface.Visibility = Visibility.Visible;
#if !DIAGNOSTIC_ACCEPTANCE
        // 작업대의 준비 응답을 받은 뒤 첫 배치·렌더를 먼저 처리한다.
        if (_runs is { } runs)
            _ = Dispatcher.InvokeAsync(() =>
            {
                if (!_closing && _runs == runs && Surface.IsVisible)
                    _ = runs.PrewarmAsync(_lifetime.Token);
            }, System.Windows.Threading.DispatcherPriority.Loaded);
#endif
#if ISOLATION_ACCEPTANCE
        if (_engine != null && _runs != null)
            _ = Trial.Run(this, _root, _engine.Client, _runs, _lifetime.Token);
#endif
    }

    private void OnCopyDiagnostic(object sender, RoutedEventArgs args)
    {
        if (_diagnostic == null) return;
        try
        {
            Clipboard.SetText(_diagnostic.Text);
            CopyDiagnostic.Content = "복사됨";
        }
        catch (System.Runtime.InteropServices.ExternalException)
        {
            CopyDiagnostic.Content = "복사 재시도";
        }
    }

    private void ShowIssue(string heading, string description, RunDiagnostic? diagnostic = null)
    {
        if (_closing)
            return;
        Surface.Visibility = Visibility.Collapsed;
        SystemBar.Visibility = Visibility.Visible;
        Notice.Visibility = Visibility.Visible;
        Progress.Visibility = Visibility.Collapsed;
        _diagnostic = diagnostic ?? RunDiagnostic.At(RunPhase.Stage);
        CopyDiagnostic.Content = "진단 정보 복사";
        Actions.Visibility = Visibility.Visible;
        Title = "ArkFlow · " + heading;
        Heading.Text = heading;
        Description.Text = description;
    }

    private async Task ClearAsync()
    {
        if (_runs is { } runs)
        {
            await runs.StopAsync();
            _runs = null;
        }
        if (_page is { } page)
        {
            _page = null;
            page.Diagnosed -= ShowResult;
            await page.StopAsync();
            Surface.Children.Remove(page.Browser);
            page.Dispose();
        }
        if (_engine is { } engine)
        {
            _engine = null;
            engine.Disconnected -= Disconnected;
            await engine.DisposeAsync();
        }
        Surface.Visibility = Visibility.Hidden;
    }

    private async void OnClosing(object? sender, CancelEventArgs e)
    {
        if (_terminated)
            return;
        e.Cancel = true;
        if (_closing)
            return;
        if (_runs?.Running == true && MessageBox.Show(this, "분석을 중지하고 종료하시겠습니까?",
                "실행 중지 후 종료", MessageBoxButton.OKCancel, MessageBoxImage.Question,
                MessageBoxResult.Cancel) != MessageBoxResult.OK) return;
        _closing = true;
        _page?.BeginClose();
        // 닫기 콜백 안에서 중첩 Close가 발생하지 않게 먼저 디스패처로 돌아간다.
        await Task.Yield();
        bool approved = false;
        try
        {
            if (_runs is { Busy: true } active) await active.StopAsync();
            approved = _page == null || await _page.PrepareCloseAsync();
        }
        finally
        {
            if (!approved)
            {
                _closing = false;
                _page?.Browser.Focus();
            }
        }
        if (!approved) return;
        _lifetime.Cancel();
        try
        {
            await ClearAsync();
        }
        finally
        {
            _lifetime.Dispose();
            _terminated = true;
            Close();
        }
    }
}
