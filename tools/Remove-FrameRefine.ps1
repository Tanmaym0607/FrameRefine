$ErrorActionPreference='Stop'
$root=Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\FrameRefine'
if ($PSScriptRoot -ne $root -or (Get-Item -LiteralPath $root).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {throw 'Unexpected installation path.'}
$manifest=Join-Path $root 'host.json'
if ((Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).path -ne (Join-Path $root 'FrameRefine.exe')) {throw 'Invalid manifest.'}
if (Get-Process -Name FrameRefine -ErrorAction SilentlyContinue) {throw 'Quit FrameRefine from the tray first.'}
if ((Read-Host 'Remove FrameRefine from your Windows account? Type YES to confirm') -ne 'YES') {return}
$browsers=@('Google\Chrome','Microsoft\Edge','Chromium','BraveSoftware\Brave-Browser')
$other=Join-Path $root 'browser-roots.txt'
if(Test-Path -LiteralPath $other){
    $browsers+=Get-Content -LiteralPath $other | Where-Object {$_ -match '^[a-z0-9][a-z0-9 ._-]*(\\[a-z0-9][a-z0-9 ._-]*){0,2}$'}
}
foreach ($browser in ($browsers | Select-Object -Unique)) {
    $key="HKCU:\Software\$browser\NativeMessagingHosts\com.framerefine.desktop"
    if ((Test-Path -LiteralPath $key) -and (Get-Item -LiteralPath $key).GetValue('') -eq $manifest) {
        Remove-Item -LiteralPath $key
    }
}
$shell=New-Object -ComObject WScript.Shell
foreach($folder in 'Programs','Startup'){
    $shortcut=Join-Path ([Environment]::GetFolderPath($folder)) 'FrameRefine.lnk'
    if((Test-Path -LiteralPath $shortcut) -and ($shell.CreateShortcut($shortcut).TargetPath -eq (Join-Path $root 'FrameRefine.exe'))){
        Remove-Item -LiteralPath $shortcut
    }
}
Set-Location -LiteralPath $env:LOCALAPPDATA
Remove-Item -LiteralPath $root -Recurse -Force
