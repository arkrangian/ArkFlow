using System.Windows;
using System.Windows.Interop;

namespace ArkFlow.Desktop;

internal static class DialogSurface
{
    // 가속 합성 표면이 비어 있어도 승인 내용과 설정을 읽을 수 있게 한다.
    // 보조 창의 HWND에만 적용한다. 작업대와 웹 화면의 렌더러는 그대로 둔다.
    internal static void Bind(Window dialog) => dialog.SourceInitialized += (_, _) =>
    {
        var source = (HwndSource)PresentationSource.FromVisual(dialog);
        source.CompositionTarget.RenderMode = RenderMode.SoftwareOnly;
    };
}
