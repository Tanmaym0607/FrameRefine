Add-Type -AssemblyName System.Drawing
$icons = @()
foreach ($size in 16,32,48,128,256) {
    $bitmap = [Drawing.Bitmap]::new($size, $size)
    $g = [Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = 'AntiAlias'
    $g.ScaleTransform($size / 64.0, $size / 64.0)
    $path = [Drawing.Drawing2D.GraphicsPath]::new()
    foreach ($arc in @(@(1,1,180),@(35,1,270),@(35,35,0),@(1,35,90))) {
        $path.AddArc($arc[0], $arc[1], 28, 28, $arc[2], 90)
    }
    $path.CloseFigure()
    $brush = [Drawing.Drawing2D.LinearGradientBrush]::new([Drawing.Point]::new(9,4),[Drawing.Point]::new(52,60),[Drawing.ColorTranslator]::FromHtml('#89fbe0'),[Drawing.ColorTranslator]::FromHtml('#42bcee'))
    $g.FillPath($brush,$path)
    $pen = [Drawing.Pen]::new([Drawing.ColorTranslator]::FromHtml('#0b1a29'),5)
    $pen.LineJoin = 'Round'
    $g.DrawLines($pen,[Drawing.Point[]]@('16,33','16,17','32,17'))
    $g.DrawLines($pen,[Drawing.Point[]]@('32,47','48,47','48,31'))
    $g.DrawLines($pen,[Drawing.Point[]]@('21,43','43,21','43,31'))
    $g.DrawLine($pen,33,21,43,21)
    $stream = [IO.MemoryStream]::new()
    $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
    $icons += ,$stream.ToArray()
    if ($size -in 16,48,128) {[IO.File]::WriteAllBytes("$pwd/extension/$size.png",$stream.ToArray())}
    $g.Dispose()
    $bitmap.Dispose()
    $stream.Dispose()
    $path.Dispose()
    $brush.Dispose()
    $pen.Dispose()
}
$writer = [IO.BinaryWriter]::new([IO.File]::Create("$pwd/extension/icon.ico"))
$writer.Write([int]65536)
$writer.Write([uint16]$icons.Count)
$offset = 6 + 16 * $icons.Count
$i = 0
foreach ($s in 16,32,48,128,0) {
    $writer.Write([int]($s * 257))
    $writer.Write([int]2097153)
    $writer.Write([int]$icons[$i].Length)
    $writer.Write([int]$offset)
    $offset += $icons[$i++].Length
}
foreach ($bytes in $icons) {$writer.Write([byte[]]$bytes)}
$writer.Dispose()
