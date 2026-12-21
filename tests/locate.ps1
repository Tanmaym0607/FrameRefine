# Checks video detection in real browsers without the extension.
param([Parameter(Mandatory)][string]$App)
$ErrorActionPreference='Stop'
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public static class Front{
 [DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);
 public static string Title(){var s=new StringBuilder(256);GetWindowText(GetForegroundWindow(),s,256);return s.ToString();}
}
'@
$page=([Uri](Resolve-Path "$PSScriptRoot/locate-page.html").Path).AbsoluteUri
$failed=0
$browsers=[ordered]@{
  chrome="$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
  edge="${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
  firefox="$env:ProgramFiles\Mozilla Firefox\firefox.exe"
}
foreach($name in $browsers.Keys){
  $exe=$browsers[$name]
  if(-not (Test-Path $exe)){"SKIP $name is not installed";continue}
  $data=Join-Path $env:RUNNER_TEMP "locate-$name"
  New-Item -ItemType Directory -Force $data | Out-Null
  if($name -eq 'firefox'){
    'user_pref("browser.aboutwelcome.enabled",false);user_pref("datareporting.policy.dataSubmissionEnabled",false);user_pref("browser.shell.checkDefaultBrowser",false);user_pref("termsofuse.bypassNotification",true);' | Set-Content "$data/user.js"
    $arguments=@('-no-remote','-profile',$data,$page)
  }else{$arguments=@("--user-data-dir=$data",'--no-first-run','--no-default-browser-check','--window-position=0,0','--window-size=1020,720',$page)}
  $process=Start-Process $exe -ArgumentList $arguments -PassThru
  $title=''
  for($i=0;$i -lt 60 -and $title -notmatch 'FRTEST';$i++){
    Start-Sleep -Milliseconds 500
    $window=Get-Process | Where-Object {$_.MainWindowTitle -match 'FRTEST'} | Select-Object -First 1
    if($window){[Front]::SetForegroundWindow($window.MainWindowHandle) | Out-Null}
    $title=[Front]::Title()
  }
  Start-Sleep 2
  $title=[Front]::Title()
  $output=Join-Path $env:RUNNER_TEMP "$name.json"
  Start-Process $App -ArgumentList '--locate-video',$output -Wait
  $report=Get-Content $output -Raw
  "$name title: $title"
  "$name found: $report"
  $found=($report | ConvertFrom-Json).result
  if($title -match 'FRTEST (-?\d+) (-?\d+) (\d+) (\d+)' -and $found){
    $x=[int]$Matches[1];$y=[int]$Matches[2];$w=[int]$Matches[3];$h=[int]$Matches[4]
    $size=[Math]::Abs($found.w-$w) -le 6 -and [Math]::Abs($found.h-$h) -le 6
    $place=[Math]::Abs($found.x-$x) -le 12 -and [Math]::Abs($found.y-$y) -le 12
    if($size -and $place){"PASS $name"}else{"FAIL $name";$failed++}
  }else{"FAIL $name";$failed++}
  Get-Process | Where-Object {$_.Path -eq $exe} | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep 2
}
if($failed){throw "$failed browser checks failed"}
