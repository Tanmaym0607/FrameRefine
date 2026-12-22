# Plays a video in Chrome without the extension and checks that the enhanced
# picture is really on screen. Uses software rendering, so speed is not checked.
param([Parameter(Mandatory)][string]$App,[string]$Label='new',[string]$Shots="$env:RUNNER_TEMP/shots",[switch]$ReportOnly)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Windows.Forms.Primitives,System.Drawing.Primitives,System.ComponentModel.Primitives,System.Threading.Thread,System.Runtime,netstandard @'
using System;using System.Drawing;using System.Threading;using System.Windows.Forms;using System.Runtime.InteropServices;
public static class Win{
 [DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")]public static extern bool SetProcessDPIAware();
 class Clear:Form{
  public Clear(){FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;TopMost=true;StartPosition=FormStartPosition.Manual;
   Bounds=Screen.PrimaryScreen.Bounds;BackColor=Color.Magenta;TransparencyKey=Color.Magenta;}
  protected override bool ShowWithoutActivation{get{return true;}}
  protected override CreateParams CreateParams{get{var c=base.CreateParams;c.ExStyle|=0x08000088;return c;}}
 }
 static Clear form;
 // A see-through window over the whole screen, like a graphics driver overlay.
 public static void Cover(){var t=new Thread(()=>{form=new Clear();Application.Run(form);});t.SetApartmentState(ApartmentState.STA);t.IsBackground=true;t.Start();Thread.Sleep(1500);}
 public static string State(){return form==null?"missing":form.IsHandleCreated&&form.Visible?"visible "+GetWindowLong(form.Handle,-20).ToString("x"):"hidden";}
 [DllImport("user32.dll")]static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);
 // Shift + Alt + S
 public static void Shortcut(){foreach(byte k in new byte[]{0x10,0x12,0x53})keybd_event(k,0,0,UIntPtr.Zero);Thread.Sleep(60);foreach(byte k in new byte[]{0x53,0x12,0x10})keybd_event(k,0,2,UIntPtr.Zero);}
 [DllImport("user32.dll")]static extern int GetWindowLong(IntPtr h,int i);
 public static void Uncover(){if(form!=null)form.Invoke(new Action(()=>form.Close()));form=null;}
}
'@
[Win]::SetProcessDPIAware() | Out-Null
New-Item -ItemType Directory -Force $Shots | Out-Null
$root=Split-Path $App
# Software WebGPU, only in this copy.
$engine=Join-Path $root 'extension/engine.js'
(Get-Content $engine -Raw).Replace('adapter.info?.isFallbackAdapter','false').Replace('navigator.gpu.requestAdapter()',
  '(await navigator.gpu.requestAdapter({forceFallbackAdapter:true}) ?? await navigator.gpu.requestAdapter())') | Set-Content $engine -NoNewline
$env:FR_TEST_BROWSER='--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist --use-angle=d3d11-warp --disable-gpu-sandbox'
$env:FR_ISOLATED_TEST='1'
$chrome="$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
$page=([Uri](Resolve-Path "$PSScriptRoot/locate-page.html").Path).AbsoluteUri
$profile=Join-Path $env:RUNNER_TEMP "overlay-chrome-$Label"
function Open($address){
  Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep 1
  Start-Process $chrome -ArgumentList "--user-data-dir=$profile",'--no-first-run','--no-default-browser-check','--hide-crash-restore-bubble','--window-position=0,0','--window-size=1020,720',$address
}
$pack=Join-Path $env:RUNNER_TEMP "pack-$Label.txt"
Start-Process $App -ArgumentList '--pack-test',$pack -Wait
$packed=Get-Content $pack -Raw -ErrorAction SilentlyContinue
"HDR in 10 bits: $packed"
Open $page
function Front{
  for($i=0;$i -lt 40;$i++){
    $window=Get-Process chrome -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowTitle -match 'FRTEST'} | Select-Object -First 1
    if($window){[Win]::SetForegroundWindow($window.MainWindowHandle) | Out-Null;return}
    Start-Sleep -Milliseconds 500
  }
  throw 'The test page did not open'
}
$failed=if($packed -match '^PASS'){0}else{1}
function Check($name,$options,[switch]$Cover,[switch]$Settings,[int]$Shortcut,$expect){
  $data=Join-Path $env:RUNNER_TEMP "overlay-$Label-$name"
  New-Item -ItemType Directory -Force $data | Out-Null
  $all=@{mode='efficient';power='always';compare=$true;split=50;indicator=$true;players=$true;upscale=$true;frames=1;fgEngine='lsfg'}
  foreach($key in $options.Keys){$all[$key]=$options[$key]}
  $all | ConvertTo-Json | Set-Content "$data/settings.json"
  $env:FR_TEST_DATA=$data
  if($Cover){[Win]::Cover();"$name cover window: $([Win]::State())"}
  $process=Start-Process $App -ArgumentList '--tray' -PassThru
  Front
  Start-Sleep 25
  for($i=0;$i -lt $Shortcut;$i++){[Win]::Shortcut();Start-Sleep $(if($Shortcut -eq 1){20}else{4})}
  if($Settings){Start-Process $App;Start-Sleep 10}
  $status=Get-Content "$data/browser-status.json" -Raw -ErrorAction SilentlyContinue
  $area=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bitmap=[System.Drawing.Bitmap]::new($area.Width,$area.Height)
  $graphics=[System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.CopyFromScreen(0,0,0,0,$bitmap.Size)
  $bitmap.Save("$Shots/$Label-$name.png")
  if($env:SHOTS_IN_LOG){
    $stream=[IO.MemoryStream]::new();$bitmap.Save($stream,[System.Drawing.Imaging.ImageFormat]::Jpeg)
    "SHOT $Label-$name $([Convert]::ToBase64String($stream.ToArray()))"
  }
  $json=$null
  $capture=if($status){$json=$status | ConvertFrom-Json;"suspended=$($json.suspended) $($json.capture)"}else{'no status'}
  $good=$capture -match $expect
  if(-not $good){$script:failed++}
  "$(if($good){'PASS'}else{'FAIL'}) $Label $name | $capture"
  if($json.pipeline){"  $($json.pipeline)"}
  Stop-Process $process -Force
  Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  if($Cover){[Win]::Uncover()}
  Start-Sleep 2
}
Check plain @{} -expect 'picture=shown '
Check covered @{} -Cover -expect 'picture=shown '
Check settings @{} -Settings -expect 'picture=shown under settings'
Check shortcut-on @{suspended=$true;frames=1} -Shortcut 1 -expect 'suspended=False .*picture=shown '
Check shortcut-off-on @{} -Shortcut 2 -expect 'suspended=False .*picture=shown '
Check shortcut-off @{} -Shortcut 3 -expect 'suspended=True '
Check aggressive @{mode='aggressive'} -expect 'picture=shown '
# A small, slow video leaves time to generate frames in software.
Open "$page#slow"
Check generation @{frames=3;upscale=$false} -expect 'picture=shown .* \d+ / (1[2-9]|2\d|3\d) fps'
Check generation-upscaling @{frames=3} -expect 'picture=shown '
Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if($failed -and -not $ReportOnly){throw "$failed overlay checks failed"}
