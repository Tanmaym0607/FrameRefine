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
 // clear: see-through for the mouse too, like a graphics driver overlay.
 // ghost: WS_EX_NOREDIRECTIONBITMAP without any content. Nothing to see, but
 //  the mouse hits it, like a full-screen window of a Windows App SDK app.
 // cloaked: in front and visible for GetWindow, but not shown by Windows.
 // below: an ordinary full-screen window that the browser covers.
 // solid, raised: small windows on the video, always on top or just in front.
 class Cover:Form{
  readonly string kind;
  public Cover(string k,Rectangle area){kind=k;FormBorderStyle=FormBorderStyle.None;ShowInTaskbar=false;StartPosition=FormStartPosition.Manual;
   TopMost=kind!="below"&&kind!="raised";Bounds=area.IsEmpty?Screen.PrimaryScreen.Bounds:area;BackColor=Color.Magenta;if(kind=="clear")TransparencyKey=Color.Magenta;}
  protected override bool ShowWithoutActivation{get{return true;}}
  protected override CreateParams CreateParams{get{var c=base.CreateParams;c.ExStyle|=0x08000080;if(TopMost)c.ExStyle|=8;if(kind=="ghost")c.ExStyle|=0x00200000;return c;}}
  protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);int on=1;if(kind=="cloaked")DwmSetWindowAttribute(Handle,13,ref on,4);}
 }
 [DllImport("dwmapi.dll")]static extern int DwmSetWindowAttribute(IntPtr h,int attribute,ref int value,int size);
 [DllImport("user32.dll")]static extern bool SetWindowPos(IntPtr h,IntPtr after,int x,int y,int w,int height,uint flags);
 static Cover form;
 public static void Show(string kind,Rectangle area){var t=new Thread(()=>{form=new Cover(kind,area);Application.Run(form);});t.SetApartmentState(ApartmentState.STA);t.IsBackground=true;t.Start();Thread.Sleep(1500);
  if(kind=="raised")form.Invoke(new Action(()=>{SetWindowPos(form.Handle,new IntPtr(-1),0,0,0,0,0x13);SetWindowPos(form.Handle,new IntPtr(-2),0,0,0,0,0x13);}));}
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
function Check($name,$options,[string]$Cover,[switch]$Settings,[int]$Shortcut=1,$expect){
  $data=Join-Path $env:RUNNER_TEMP "overlay-$Label-$name"
  New-Item -ItemType Directory -Force $data | Out-Null
  $all=@{mode='efficient';power='always';compare=$true;split=50;indicator=$true;players=$true;upscale=$true;frames=1;fgEngine='lsfg'}
  foreach($key in $options.Keys){$all[$key]=$options[$key]}
  $all | ConvertTo-Json | Set-Content "$data/settings.json"
  $env:FR_TEST_DATA=$data
  $small=$Cover -in 'solid','raised'
  if($Cover -and -not $small){[Win]::Show($Cover,[System.Drawing.Rectangle]::Empty);"$name cover window: $([Win]::State())"}
  $process=Start-Process $App -ArgumentList '--tray' -PassThru
  Front
  Start-Sleep 25
  # The page keeps the place of its video in the title.
  $title=(Get-Process chrome -ErrorAction SilentlyContinue | Where-Object {$_.MainWindowTitle -match 'FRTEST'} | Select-Object -First 1).MainWindowTitle
  $video=if($title -match 'FRTEST (\d+) (\d+) (\d+) (\d+) END'){[System.Drawing.Rectangle]::new($Matches[1],$Matches[2],$Matches[3],$Matches[4])}
  if($small){
    $place=[System.Drawing.Rectangle]::new($video.X+80,$video.Y+100,160,120)
    [Win]::Show($Cover,$place);"$name cover window: $([Win]::State()) at $place"
    Start-Sleep 4
  }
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
  $capture=if($status){$json=$status | ConvertFrom-Json;"suspended=$($json.suspended) $($json.capture) | $(@($json.history)[-1].reason)"}else{'no status'}
  $good=$capture -match $expect
  if($Cover){
    # Really on screen: the divider button over the video, and the small window
    # over the enhanced picture.
    $button=$bitmap.GetPixel($video.X+$video.Width/2,$video.Y+$video.Height/2+9)
    $capture+=" | divider $($button.R),$($button.G),$($button.B)"
    if([Math]::Abs($button.R-23)+[Math]::Abs($button.G-25)+[Math]::Abs($button.B-35) -gt 30){$good=$false}
    if($small){
      $spot=$bitmap.GetPixel($place.X+80,$place.Y+60)
      $capture+=" window $($spot.R),$($spot.G),$($spot.B)"
      if($spot.R -lt 240 -or $spot.G -gt 15 -or $spot.B -lt 240){$good=$false}
    }
  }
  if(-not $good){$script:failed++}
  "$(if($good){'PASS'}else{'FAIL'}) $Label $name | $capture"
  if($json.pipeline){"  $($json.pipeline)"}
  Stop-Process $process -Force
  Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  if($Cover){[Win]::Uncover()}
  Start-Sleep 2
}
# The app always starts paused. One press of the shortcut starts it.
Check startup @{} -Shortcut 0 -expect 'no status|suspended=True .*picture=none'
Check plain @{} -expect 'picture=shown '
Check covered @{} -Cover clear -expect 'picture=shown '
Check ghost @{} -Cover ghost -expect 'picture=shown .*under pwsh \('
Check cloaked @{} -Cover cloaked -expect 'picture=shown '
Check below @{} -Cover below -expect 'picture=shown '
Check solid @{} -Cover solid -expect 'picture=shown .*under pwsh \('
Check raised @{} -Cover raised -expect 'picture=shown .*under pwsh \('
Check settings @{} -Settings -expect 'picture=shown under settings'
Check shortcut-on @{suspended=$true;frames=1} -expect 'suspended=False .*picture=shown '
Check shortcut-off-on @{} -Shortcut 3 -expect 'suspended=False .*picture=shown '
Check shortcut-off @{} -Shortcut 2 -expect 'suspended=True '
Check aggressive @{mode='aggressive'} -expect 'picture=shown '
# A small, slow video leaves time to generate frames in software.
Open "$page#slow"
Check generation @{frames=3;upscale=$false} -expect 'picture=shown .* \d+ / (1[2-9]|2\d|3\d) fps'
Check generation-upscaling @{frames=3} -expect 'picture=shown '
Get-Process chrome -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if($failed -and -not $ReportOnly){throw "$failed overlay checks failed"}
