param([Parameter(Mandatory=$true)][string]$Target)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName WindowsBase, PresentationCore
# Workbench .brand-mark · 19:5 radius, 135 degree accent gradient.
$visual = [Windows.Media.DrawingVisual]::new()
$dc = $visual.RenderOpen()
function New-Brush([string]$hex) {
    return [Windows.Media.SolidColorBrush]::new([Windows.Media.ColorConverter]::ConvertFromString($hex))
}
function Write-Label([string]$value, [string]$family, [double]$size, [string]$color, [double]$x, [double]$y) {
    $text = [Windows.Media.FormattedText]::new($value, [Globalization.CultureInfo]::InvariantCulture,
        [Windows.FlowDirection]::LeftToRight, [Windows.Media.Typeface]::new($family), $size, (New-Brush $color), 2.0)
    $dc.DrawText($text, [Windows.Point]::new($x, $y))
}
$dc.DrawRectangle([Windows.Media.Brushes]::White, $null, [Windows.Rect]::new(0,0,508,142))
$accent = [Windows.Media.LinearGradientBrush]::new(
    [Windows.Media.ColorConverter]::ConvertFromString('#4f46e5'),
    [Windows.Media.ColorConverter]::ConvertFromString('#7c3aed'), 45)
$dc.DrawRoundedRectangle($accent, $null, [Windows.Rect]::new(32,34,44,44), 11.5, 11.5)
Write-Label 'A' 'Segoe UI Bold' 26 '#ffffff' 44.6 37
Write-Label 'ArkFlow' 'Segoe UI Semibold' 33 '#0f172a' 87 31
Write-Label 'Engineering Data Workspace' 'Segoe UI' 15 '#475569' 32 91

$dc.PushClip([Windows.Media.RectangleGeometry]::new([Windows.Rect]::new(266,0,242,142)))
$grid = [Windows.Media.Pen]::new((New-Brush '#e4e9f5'),0.65)
foreach($x in (0..8)) {
    foreach($y in (0..4)) {
        $dc.DrawEllipse((New-Brush '#d4d9f1'), $null,[Windows.Point]::new((284+28*$x),(16+28*$y)),1,1)
    }
}
$curves = @(
    @('#c7d2fe', 'M260,81 C317,81 327,128 368,128 C426,128 441,39 520,39'),
    @('#a5b4fc', 'M280,112 C341,112 353,30 410,30 C443,30 457,93 518,93'),
    @('#4f46e5', 'M284,100 L312,100 L340,72 L368,72 L396,44 L424,72 L452,72 L480,16 L518,16')
)
foreach ($pair in $curves) {
    $pen = [Windows.Media.Pen]::new((New-Brush $pair[0]), 1.8)
    $dc.DrawGeometry($null,$pen,[Windows.Media.Geometry]::Parse($pair[1]))
}
foreach ($pt in @(@(312,100),@(340,72),@(396,44),@(452,72),@(480,16))) {
    $dc.DrawEllipse([Windows.Media.Brushes]::White,$pen,[Windows.Point]::new($pt[0],$pt[1]),3.2,3.2)
}
$dc.Pop()
$dc.Close()
$bitmap = [Windows.Media.Imaging.RenderTargetBitmap]::new(1016,284,192,192,[Windows.Media.PixelFormats]::Pbgra32)
$bitmap.Render($visual)
$encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
$encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
$stream = [IO.File]::Create($Target)
try { $encoder.Save($stream) } finally { $stream.Dispose() }
