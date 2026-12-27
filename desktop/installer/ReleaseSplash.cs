using System;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;

namespace ArkFlow.Desktop
{
    // PKG-01. 백업 확인부터 프로그램 교체까지 오프라인 설치기 안에서만 표시한다.
    internal static class ReleaseSplash
    {
        internal static int Show(Func<Action, int> install)
        {
            int result = 1;
            var brand = new BitmapImage();
            using (var source = Assembly.GetExecutingAssembly().GetManifestResourceStream("Brand"))
            {
                brand.BeginInit();
                brand.CacheOption = BitmapCacheOption.OnLoad;
                brand.StreamSource = source;
                brand.EndInit();
                brand.Freeze();
            }
            if (brand.PixelWidth != 1016 || brand.PixelHeight != 284) throw new InvalidDataException();
            var body = new StackPanel { Width = 508 };
            body.Children.Add(new Image { Width = 508, Height = 142, Source = brand });
            var status = new TextBlock { Text = "작업공간과 백업 상태를 확인하고 있습니다.",
                FontSize = 14, Foreground = new SolidColorBrush(Color.FromRgb(15, 23, 42)) };
            var version = new TextBlock { Text = "v" + Stamp.Version, Foreground = Brushes.SlateGray, FontSize = 13 };
            var line = new DockPanel { Margin = new Thickness(32, 18, 32, 15) };
            DockPanel.SetDock(version, Dock.Right);
            line.Children.Add(version);
            line.Children.Add(status);
            body.Children.Add(line);
            var slide = new TranslateTransform();
            var track = new Border { Height = 5, ClipToBounds = true, CornerRadius = new CornerRadius(2.5),
                Margin = new Thickness(32, 0, 32, 32), Background = new SolidColorBrush(Color.FromRgb(228,233,245)),
                Child = new Border { Width = 140, HorizontalAlignment = HorizontalAlignment.Left,
                    CornerRadius = new CornerRadius(2.5), RenderTransform = slide,
                    Background = new LinearGradientBrush(Color.FromRgb(79,70,229), Color.FromRgb(124,58,237), 0) } };
            body.Children.Add(track);
            var window = new Window { Title = "ArkFlow 설치", WindowStyle = WindowStyle.None,
                ResizeMode = ResizeMode.NoResize, WindowStartupLocation = WindowStartupLocation.CenterScreen,
                SizeToContent = SizeToContent.WidthAndHeight, UseLayoutRounding = true, Background = Brushes.White,
                FontFamily = new FontFamily("Malgun Gothic"), Content = new Border {
                    BorderThickness = new Thickness(1), BorderBrush = new SolidColorBrush(Color.FromRgb(203,213,225)),
                    Child = body } };
            window.SourceInitialized += delegate
            {
                var surface = (System.Windows.Interop.HwndSource)PresentationSource.FromVisual(window);
                surface.CompositionTarget.RenderMode = System.Windows.Interop.RenderMode.SoftwareOnly;
            };
            bool finished = false;
            window.Closing += (sender, e) => e.Cancel = !finished;
            window.Loaded += async delegate
            {
                slide.BeginAnimation(TranslateTransform.XProperty, new DoubleAnimation(-140, 444,
                    TimeSpan.FromSeconds(1.25)) { RepeatBehavior = RepeatBehavior.Forever });
                try
                {
                    result = await Task.Run(() => install(() => window.Dispatcher.BeginInvoke(
                        (Action)(() => status.Text = "ArkFlow를 설치하고 있습니다."))));
                }
                catch { result = 1; }
                finally { finished = true; window.Close(); }
            };
            window.ShowDialog();
            return result;
        }
    }
}
