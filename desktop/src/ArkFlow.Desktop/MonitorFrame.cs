using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;

namespace ArkFlow.Desktop;

// HST-01. 최대화 시 작업 표시줄 방향과 모니터 배율을 반영해 실제로 잘리는 비클라이언트 영역만 뺀다.
internal static class MonitorFrame
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo { public int Size; public Rect Screen, Work; public int Flags; }

    [DllImport("user32.dll")] private static extern bool GetWindowRect(nint h, out Rect rect);
    [DllImport("user32.dll")] private static extern nint MonitorFromWindow(nint h, uint flags);
    [DllImport("user32.dll")] private static extern bool GetMonitorInfoW(nint monitor, ref MonitorInfo info);

    public static Thickness MaximizedInsets(Window owner)
    {
        var window = new WindowInteropHelper(owner).Handle;
        var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>() };
        if (window == 0 || !GetWindowRect(window, out var rect) ||
            !GetMonitorInfoW(MonitorFromWindow(window, 2), ref info))
            return new Thickness(0);
        var dpi = VisualTreeHelper.GetDpi(owner);
        var safe = info.Work;
        return new Thickness(Math.Max(0, safe.Left - rect.Left) / dpi.DpiScaleX,
            Math.Max(0, safe.Top - rect.Top) / dpi.DpiScaleY,
            Math.Max(0, rect.Right - safe.Right) / dpi.DpiScaleX,
            Math.Max(0, rect.Bottom - safe.Bottom) / dpi.DpiScaleY);
    }
}
