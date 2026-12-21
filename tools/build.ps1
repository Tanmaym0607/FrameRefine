$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
Set-Location -LiteralPath (Split-Path $PSScriptRoot -Parent)
$env:DOTNET_CLI_HOME=Join-Path $PWD '.build/home'
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
$env:NUGET_PACKAGES=Join-Path $PWD '.build/packages'
$env:MSBuildEnableWorkloadResolver='false'
New-Item -ItemType Directory -Force -Path .build,dist | Out-Null
node tools/models.mjs
& ./tools/icon.ps1
$stage=Join-Path $PWD ('.build/stage-'+[Guid]::NewGuid().ToString('N'))
dotnet publish desktop -c Release -p:NuGetAudit=false -p:DebugType=None -o $stage -v minimal
Copy-Item -LiteralPath extension -Destination $stage -Recurse
Copy-Item -LiteralPath tools/models.mjs -Destination "$stage/extension/models"
Copy-Item -LiteralPath Setup.html,tools/Uninstall.cmd,tools/Remove-FrameRefine.ps1,tools/Register-ChromiumBrowser.ps1,desktop/Notices.txt -Destination $stage
$webview=Join-Path $env:NUGET_PACKAGES 'microsoft.web.webview2/1.0.3650.58'
Copy-Item -LiteralPath "$webview/LICENSE.txt" -Destination "$stage/WebView2-LICENSE.txt"
Copy-Item -LiteralPath "$webview/NOTICE.txt" -Destination "$stage/WebView2-NOTICE.txt"
function Compress-PackageFolder([string]$path,[string]$output) {
    $file=[IO.File]::Create($output)
    try {[IO.Compression.ZipFile]::CreateFromDirectory($path,$file,[IO.Compression.CompressionLevel]::Fastest,$false)}
    finally {$file.Dispose()}
}
Compress-PackageFolder "$stage/extension" "$PWD/dist/FrameRefine-Extension.zip"
Compress-PackageFolder $stage "$PWD/.build/package.zip"
dotnet publish setup -c Release -p:NuGetAudit=false -p:DebugType=None -o "$PWD/dist" -v minimal
Copy-Item -LiteralPath Setup.html -Destination dist
Copy-Item -LiteralPath "$stage/extension" -Destination dist -Recurse -Force
Get-ChildItem -LiteralPath dist | Select-Object Name, Length
