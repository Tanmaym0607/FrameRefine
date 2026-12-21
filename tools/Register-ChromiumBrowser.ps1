# For Chromium distributions with their own documented native messaging location.
param([Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9 ._-]*(\\[a-zA-Z0-9][a-zA-Z0-9 ._-]*){0,2}$')][string]$BrowserRoot)
$ErrorActionPreference='Stop'
$root=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\FrameRefine'
$hostFile=Join-Path $root 'host.json'
$value=Get-Content -LiteralPath $hostFile -Raw | ConvertFrom-Json
if($value.name -ne 'com.framerefine.desktop' -or $value.path -ne (Join-Path $root 'FrameRefine.exe') -or
  !(Test-Path -LiteralPath $value.path -PathType Leaf)){throw 'Install FrameRefine first.'}
$key="Software\$BrowserRoot\NativeMessagingHosts\com.framerefine.desktop"
$target=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($key)
try {
    $existing=$target.GetValue('')
    if($null -ne $existing -and $existing -ne $hostFile){throw 'Another host is registered here.'}
    $list=Join-Path $root 'browser-roots.txt'
    if(!(Test-Path -LiteralPath $list) -or (Get-Content -LiteralPath $list) -notcontains $BrowserRoot){
        Add-Content -LiteralPath $list -Value $BrowserRoot -Encoding ASCII
    }
    $target.SetValue('',$hostFile)
} finally {$target.Dispose()}
Write-Output "Registered FrameRefine for $BrowserRoot. Load the installed extension in this browser."
