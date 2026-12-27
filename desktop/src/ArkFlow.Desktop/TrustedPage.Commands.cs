using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using System.Diagnostics;
using System.IO;
using System.Windows;

namespace ArkFlow.Desktop;

internal sealed partial class TrustedPage
{
    public void BeginClose()
    {
        _preparing = true;
        _cancel?.Cancel();
    }

    public async Task<bool> PrepareCloseAsync()
    {
        BeginClose();
        try
        {
            await _transfer;
        }
        catch (Exception)
        {
            _preparing = false;
            _nextRoot = null;
            return false;
        }
#if DIAGNOSTIC_ACCEPTANCE
        return true;
#else
        if (_session is not { Ready: true } session) return true;
        var accepted = await _gate.AskAsync(
            id => Send(session, session.Notification("prepare_close", new { request_id = id })),
            id => Send(session, session.Notification("close_cancelled", new { request_id = id })),
            () => CommitClose(session));
        if (!accepted)
        {
            _nextRoot = null;
            _preparing = false;
        }
        return accepted;
#endif
    }

    private bool CommitClose(BridgeSession session)
    {
        if (!Current(session)) return false;
        if (_nextRoot == null) return true;
        try
        {
            bootstrap.ChangeLocation(dataRoot, _nextRoot);
            return true;
        }
        catch (Exception)
        {
            MessageBox.Show(owner, "저장 위치를 변경할 수 없습니다. 비어 있는 로컬 폴더 또는 기존 작업공간을 선택해 주세요.",
                "ArkFlow", MessageBoxButton.OK, MessageBoxImage.Warning);
            return false;
        }
    }

    private async Task SelectLocationAsync(BridgeSession session, BridgeRequest request)
    {
        await Task.Yield();
        if (!Current(session) || _preparing) return;
        try
        {
            var picker = new OpenFolderDialog
            {
                Title = "새 데이터 저장 위치 선택", InitialDirectory = dataRoot,
                AddToRecent = false, DereferenceLinks = false
            };
            if (picker.ShowDialog(owner) != true ||
                MessageBox.Show(owner, $"저장 후 앱을 닫고 다음 실행부터 이 폴더를 열까요?\n{picker.FolderName}\n\n기존 데이터는 원래 위치에 남습니다.",
                    "저장 위치 변경", MessageBoxButton.OKCancel, MessageBoxImage.Question,
                    MessageBoxResult.Cancel) != MessageBoxResult.OK)
            {
                Reject(session, request, "CANCELLED");
                return;
            }
            if (!Current(session) || _preparing) return;
            _nextRoot = picker.FolderName;
            Send(session, new { request_id = request.RequestId, ok = true });
            _ = owner.Dispatcher.InvokeAsync(owner.Close);
        }
        catch (Exception) { Reject(session, request, "BAD_REQUEST"); }
    }

    private async Task ItemAsync(NativeImport imports, BridgeSession session, BridgeRequest request, DataItem item)
    {
        using var stop = new CancellationTokenSource();
        _cancel = stop;
        try
        {
            await Task.Yield();
            if (!Current(session) || _preparing) return;
            if (request.Command == "open_csv_sheet")
            {
                var result = await imports.OpenSheetAsync(item, stop.Token);
                if (Current(session)) Send(session, new { request_id = request.RequestId, ok = true, result });
                return;
            }
            if (request.Command == "open_folder")
            {
                await imports.OpenFolder(item, stop.Token, folder =>
                {
                    var explorer = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(
                        Environment.SpecialFolder.Windows), "explorer.exe")) { UseShellExecute = false };
                    explorer.ArgumentList.Add(folder);
                    Process.Start(explorer)?.Dispose();
                });
            }
            else if (request.Command == "export_csv_xlsx")
            {
                var picker = new SaveFileDialog
                {
                    Title = "CSV를 Excel 통합 문서로 내보내기", FileName = Path.ChangeExtension(Path.GetFileName(item.Path), ".xlsx"),
                    Filter = "Excel 통합 문서 (*.xlsx)|*.xlsx", DefaultExt = ".xlsx",
                    AddToRecent = false, DereferenceLinks = false, OverwritePrompt = false
                };
                if (picker.ShowDialog(owner) != true)
                {
                    Reject(session, request, "CANCELLED");
                    return;
                }
                if (!Current(session) || _preparing) return;
                await imports.ExportWorkbookAsync(item, picker.FileName, stop.Token);
            }
            else
            {
                var picker = new SaveFileDialog
                {
                    Title = "새 파일로 내보내기", FileName = Path.GetFileName(item.Path),
                    AddToRecent = false, DereferenceLinks = false, OverwritePrompt = false
                };
                if (picker.ShowDialog(owner) != true)
                {
                    Reject(session, request, "CANCELLED");
                    return;
                }
                await imports.ExportAsync(item.ProjectId, item.Path, item.EntryVersion, picker.FileName, stop.Token);
            }
            Send(session, new { request_id = request.RequestId, ok = true });
        }
        catch (Exception error)
        {
            Reject(session, request, error switch
            {
                InvalidOperationException { Message: "VERSION_CONFLICT" or "INVALID_OUTPUT" or "TOO_LARGE" or
                    "INVALID_CSV" or "FILE_EXISTS" or "QUOTA_EXCEEDED" } => error.Message,
                InvalidDataException { Message: "VERSION_CONFLICT" } => "VERSION_CONFLICT",
                IOException { Message: "FILE_EXISTS" } => "FILE_EXISTS",
                OperationCanceledException => "CANCELLED",
                _ => "TRANSFER_FAILED"
            });
        }
        finally { _cancel = null; }
    }

    // XLS-01 · UI-05. 같은 출처의 허용된 형식만 네이티브 선택창에서 새 파일로 내보낸다.
    internal static (string Title, string Filter)? ExportKind(string name) => Path.GetExtension(name).ToLowerInvariant() switch
    {
        ".xlsx" => ("통합 문서 내보내기", "Excel 통합 문서 (*.xlsx)|*.xlsx"),
        ".md" => ("스킬 내보내기", "스킬 문서 (*.md)|*.md"),
        ".py" => ("Python 코드 내보내기", "Python 스크립트 (*.py)|*.py"),
        _ => null
    };
    private void Download(NativeImport imports, CoreWebView2DownloadStartingEventArgs e)
    {
        var op = e.DownloadOperation;
        var name = Path.GetFileName(e.ResultFilePath);
        e.Handled = true;
        if (_session is not { Ready: true } session || !Current(session) || _preparing || !_transfer.IsCompleted ||
            !WorkbenchPolicy.Blob(op.Uri) || ExportKind(name) is null)
        {
            e.Cancel = true;
            return;
        }
        _transfer = SaveBlobAsync(imports, session, name, e);
    }

    private async Task SaveBlobAsync(NativeImport imports, BridgeSession session, string name,
        CoreWebView2DownloadStartingEventArgs args)
    {
        using var stop = new CancellationTokenSource();
        _cancel = stop;
        var op = args.DownloadOperation;
        var deferral = args.GetDeferral();
        var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Notify(object? sender, object state)
        {
            if (op.State != CoreWebView2DownloadState.InProgress)
                done.TrySetResult(op.State == CoreWebView2DownloadState.Completed);
        }

        using var pins = new VerifiedPaths();
        string? partial = null;
        try
        {
            await Task.Yield();
            var (title, filter) = ExportKind(name) ?? throw new IOException();
            string extension = Path.GetExtension(name);
            var picker = new SaveFileDialog
            {
                Title = title, Filter = filter,
                FileName = name, DefaultExt = extension, OverwritePrompt = false,
                AddToRecent = false, DereferenceLinks = false
            };
            if (!Current(session) || _preparing || picker.ShowDialog(owner) != true)
            {
                args.Cancel = true;
                return;
            }
            string target = picker.FileName;
            imports.CheckExternal(target);
            if (!Path.GetExtension(target).Equals(extension, StringComparison.OrdinalIgnoreCase) || File.Exists(target))
                throw new IOException();
            var folder = Path.GetDirectoryName(target)!;
            if (!Path.EndsInDirectorySeparator(folder)) pins.DirectoryAt(folder);
            partial = Path.Combine(folder, Guid.NewGuid().ToString("N") + extension);
            args.ResultFilePath = partial;
            op.StateChanged += Notify;
            deferral.Complete();
            deferral = null;
            using var registration = stop.Token.Register(() => { op.Cancel(); done.TrySetResult(false); });
            if (!await done.Task.WaitAsync(TimeSpan.FromMinutes(2))) throw new IOException();
            using (pins.Read(partial).File) { }
            File.Move(partial, target, overwrite: false);
            partial = null;
        }
        catch (Exception)
        {
            if (deferral != null) args.Cancel = true;
            else if (op.State == CoreWebView2DownloadState.InProgress) op.Cancel();
            if (!_preparing)
                MessageBox.Show(owner, "파일을 저장하지 못했습니다. 다른 폴더 또는 새 파일 이름을 선택해 주세요.",
                    "ArkFlow", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            deferral?.Complete();
            op.StateChanged -= Notify;
            if (partial != null) try { File.Delete(partial); } catch (Exception) { }
            _cancel = null;
        }
    }
}
