using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows;

namespace ArkFlow.Desktop;

internal sealed partial class TrustedPage(Window owner, EngineClient client, string dataRoot, Bootstrap bootstrap, ExecutionCoordinator runs) : IDisposable
{
    internal const string Host = "arkflow.example";
    internal const string Origin = "https://" + Host;
    internal const string Home = Origin + "/index.html";
    private readonly WebView2 _browser = new();
    private ulong _navigation;
    private BridgeSession? _session;
    private Task _transfer = Task.CompletedTask;
    private CancellationTokenSource? _cancel;
    private bool _stopped;
    private bool _preparing;
    private readonly CloseGate _gate = new();
    private string? _nextRoot;

    public event Action<bool>? Diagnosed;
    public WebView2 Browser => _browser;

    public static bool Allows(string uri, int port, string method = "GET")
    {
        if (uri is Home or Origin + "/diagnostic.js" or Origin + "/surface.css" or Origin + "/favicon.ico")
            return method == "GET";
        string api = $"http://127.0.0.1:{port}/api/v1/";
        if (!uri.StartsWith(api, StringComparison.Ordinal)) return false;
        string resource = uri[api.Length..];
        if (resource == "projects") return method is "POST" or "OPTIONS";
        var parts = resource.Split('/');
        return method is "GET" or "OPTIONS" &&
            (resource is "health" or "projects?limit=1" ||
             parts is ["projects", var project, "data?path=&limit=1"] && BridgeSession.IsId(project))
            || method is "POST" or "OPTIONS" &&
            parts is ["imports", var import, "cancel"] && BridgeSession.IsId(import);
    }

    public async Task NavigateAsync(string profileRoot, EngineAccess access)
    {
        var profile = Path.Combine(profileRoot, "WebView2");
        var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
        if (_stopped) return;
        await _browser.EnsureCoreWebView2Async(environment);
        if (_stopped) return;
        var imports = new NativeImport(dataRoot, client, profileRoot);
        var core = _browser.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreDefaultScriptDialogsEnabled = false;
        core.Settings.IsWebMessageEnabled = true;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.IsNonClientRegionSupportEnabled = true;
        _browser.AllowExternalDrop = true;
        core.SetVirtualHostNameToFolderMapping(Host, Path.Combine(AppContext.BaseDirectory, "wwwroot"),
            CoreWebView2HostResourceAccessKind.Deny);
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) =>
        {
#if DIAGNOSTIC_ACCEPTANCE
            if (!Allows(e.Request.Uri, access.Port, e.Request.Method))
#else
            if (!WorkbenchPolicy.Allows(e.Request.Uri, access.Port, e.Request.Method))
#endif
                e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "Cache-Control: no-store");
        };
        core.NewWindowRequested += (_, e) => e.Handled = true;
        core.FrameNavigationStarting += (_, e) => e.Cancel = true;
        core.DownloadStarting += (_, e) => Download(imports, e);
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.NavigationStarting += (_, e) =>
        {
            if (_stopped || e.Uri != Home || e.IsRedirected || _session is { Ready: true })
            {
                e.Cancel = true;
                return;
            }
            ResetSession();
            _navigation = e.NavigationId;
        };
        core.NavigationCompleted += (_, e) =>
        {
            if (_stopped || _navigation == 0 || _navigation != e.NavigationId) return;
            if (!e.IsSuccess || core.Source != Home)
            {
                Diagnosed?.Invoke(false);
                return;
            }
            _session = new BridgeSession(_navigation);
            Send(_session, new { port = access.Port, session_token = access.Token, generation = _session.Generation });
        };
        // 최상위 CoreWebView2 이벤트만 구독한다. 프레임 전용 메시지는 전달하지 않는다.
        core.WebMessageReceived += (sender, e) =>
        {
            if (_session is not { } session || !session.Allows(_navigation, sender is CoreWebView2, e.Source, core.Source))
                return;
            BridgeRequest? request = null;
            try
            {
                string message = e.WebMessageAsJson;
                var objects = e.AdditionalObjects;
                if (!session.Ready)
                {
                    if (objects is { Count: > 0 }) return;
                    if (message == JsonSerializer.Serialize("ready." + session.Generation))
                    {
                        session.Ready = true;
                        Diagnosed?.Invoke(true);
                        StateChanged(owner, EventArgs.Empty);
                    }
                    else if (message == JsonSerializer.Serialize("unavailable." + session.Generation))
                        Diagnosed?.Invoke(false);
                    return;
                }

                request = session.Read(message, objects?.Count ?? 0);
                if (request.Command == "close_result")
                {
                    var result = request.Payload.Deserialize<CloseResult>(EngineClient.Json) ?? throw new JsonException();
                    if (!_gate.Resolve(result)) Reject(session, request, "STALE_REQUEST");
                    else Send(session, new { request_id = request.RequestId, ok = true });
                    return;
                }
                if (request.Command == "storage_location")
                {
                    Send(session, new { request_id = request.RequestId, ok = true, result = new { data_root = dataRoot } });
                    return;
                }
                if (request.Command == "stop_execution")
                {
                    var stop = request.Stop();
                    if (_runningId != stop.ExecutionId || _cancel == null)
                        Reject(session, request, "STALE_REQUEST");
                    else
                    {
                        _cancel.Cancel();
                        Send(session, new { request_id = request.RequestId, ok = true, result = new { stopped = true } });
                    }
                    return;
                }
                if (request.Command is "analysis_status" or "analysis_repair" or "analysis_cleanup" or
                    "tool_settings" or "list_resumable" or "review_proposal" or "change_location" or "export_item" or "open_folder" or "open_csv_sheet" or "export_csv_xlsx" or "drop_import" or "pick_import")
                {
                    if (_preparing || !_transfer.IsCompleted || _nextRoot != null)
                    {
                        Reject(session, request, "BUSY");
                        return;
                    }
                    if (request.Command is "analysis_status" or "analysis_repair" or "analysis_cleanup")
                    {
                        _transfer = ManageAnalysisAsync(session, request);
                        return;
                    }
                    if (request.Command is "tool_settings" or "list_resumable")
                    {
                        _transfer = SettingsAsync(session, request, request.Tools());
                        return;
                    }
                    if (request.Command == "review_proposal")
                    {
                        _transfer = ReviewAsync(session, request, request.Review());
                        return;
                    }
                    if (request.Command == "change_location")
                    {
                        _transfer = SelectLocationAsync(session, request);
                        return;
                    }
                    if (request.Command is "export_item" or "open_folder" or "open_csv_sheet" or "export_csv_xlsx")
                    {
                        var item = request.Item();
                        _transfer = ItemAsync(imports, session, request, item);
                        return;
                    }
                    var target = request.Import();
                    var paths = request.Command == "drop_import"
                        ? BridgeSession.Sources(target, objects ?? []) : null;
                    _transfer = ImportAsync(imports, session, request, target, paths);
                    return;
                }
                Send(session, new { request_id = request.RequestId, ok = true });
                owner.Dispatcher.InvokeAsync(() =>
                {
                    if (!Current(session)) return;
                    switch (request.Command)
                    {
                        case "window_minimize": owner.WindowState = WindowState.Minimized; break;
                        case "window_toggle_maximize":
                            owner.WindowState = owner.WindowState == WindowState.Maximized
                                ? WindowState.Normal : WindowState.Maximized;
                            break;
                        case "window_close": owner.Close(); break;
                    }
                });
            }
            catch (Exception error)
            {
                if (request != null)
                    Reject(session, request, error is IncompleteDropException or COMException
                        ? "PICK_REQUIRED" : "BAD_REQUEST");
            }
        };
        core.ProcessFailed += (_, _) =>
        {
            ResetSession();
            if (!_stopped) Diagnosed?.Invoke(false);
        };
        owner.StateChanged += StateChanged;
        core.Navigate(Home);
    }

    private async Task ImportAsync(NativeImport imports, BridgeSession session, BridgeRequest request,
        ImportTarget target, string[]? dropped)
    {
        using var cancel = new CancellationTokenSource();
        _cancel = cancel;
        var id = request.RequestId;
        try
        {
            // WebView2 콜백을 반환한 다음에만 모달 선택기를 연다.
            await Task.Yield();
            if (!Current(session)) return;
            string[]? paths = dropped ?? Pick(target.Kinds[0]);
            if (paths == null)
            {
                Reject(session, request, "CANCELLED");
                return;
            }
            cancel.Token.ThrowIfCancellationRequested();
            var report = await imports.CopyAsync(target.ProjectId, target.Target, target.TargetVersion, paths,
                cancel.Token, (import, done, total) =>
                {
                    owner.Dispatcher.InvokeAsync(() =>
                    {
                        if (_cancel == cancel)
                            Send(session, session.Notification("import_progress", new
                            { request_id = id, import_id = import, done_bytes = done, total_bytes = total }));
                    });
                }, dropped == null ? null : target.Kinds);
            Send(session, new { request_id = id, ok = true, result = report });
        }
        catch (Exception error)
        {
            Reject(session, request, error switch
            {
                IncompleteDropException => "PICK_REQUIRED",
                OperationCanceledException when cancel.IsCancellationRequested => "CANCELLED",
                InvalidOperationException { Message: "VERSION_CONFLICT" or "QUOTA_EXCEEDED" or "BUSY" }
                    => error.Message,
                _ => "IMPORT_FAILED"
            });
        }
        finally { _cancel = null; }
    }

    private string[]? Pick(string kind)
    {
        if (kind == "folder")
        {
            var picker = new OpenFolderDialog
            {
                Title = "폴더 선택", Multiselect = true, AddToRecent = false, DereferenceLinks = false
            };
            return picker.ShowDialog(owner) == true ? picker.FolderNames : null;
        }
        var files = new OpenFileDialog
        {
            Title = "파일 선택", Multiselect = true, AddToRecent = false, DereferenceLinks = false
        };
        return files.ShowDialog(owner) == true ? files.FileNames : null;
    }

    private void StateChanged(object? sender, EventArgs e)
    {
        if (_session is { Ready: true } session)
            Send(session, session.Notification("window_state_changed",
                new { state = owner.WindowState.ToString().ToLowerInvariant() }));
    }

    private bool Current(BridgeSession session) =>
        _session == session && !_stopped && _navigation == session.Navigation && _browser.CoreWebView2.Source == Home;

    private void Reject(BridgeSession session, BridgeRequest request, string code) =>
        Send(session, new { request_id = request.RequestId, ok = false, error = new { code } });

    private void Send(BridgeSession session, object message)
    {
        try
        {
            if (Current(session)) _browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message));
        }
        catch (Exception error) when (error is InvalidOperationException or COMException)
        {
            ResetSession();
            if (!_stopped) Diagnosed?.Invoke(false);
        }
    }

    private void ResetSession()
    {
        _gate.Abort();
        _session = null;
        _cancel?.Cancel();
    }

    public Task StopAsync()
    {
        _stopped = true;
        owner.StateChanged -= StateChanged;
        ResetSession();
        return _transfer;
    }

    public void Dispose()
    {
        _ = StopAsync();
        _browser.Dispose();
    }
}
