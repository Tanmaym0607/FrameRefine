using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Threading;
using System.Windows.Forms;
using System.Text.Json;
using System.Linq;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Web.WebView2.Core;
using Windows.Media.Control;

namespace FrameRefine;

sealed class Players : IDisposable
{
    readonly DispatcherTimer timer=new(){Interval=TimeSpan.FromMilliseconds(250)};
    readonly Coordinator owner;
    readonly VideoSelection selection;
    GlobalSystemMediaTransportControlsSessionManager? sessions;
    async void ConnectMedia()
    {
        try { sessions=await GlobalSystemMediaTransportControlsSessionManager.RequestAsync(); }
        catch(Exception e) { Trace("Media session discovery unavailable "+e.Message); }
    }
    bool Playing(string name)
    {
        if(sessions==null)return false;
        foreach(var session in sessions.GetSessions()){
            var id=session.SourceAppUserModelId;
            if(!id.Contains(name,StringComparison.OrdinalIgnoreCase) &&
               !(name=="msedge" && id.Contains("MicrosoftEdge",StringComparison.OrdinalIgnoreCase)))continue;
            var playback=session.GetPlaybackInfo();
            if(playback?.PlaybackStatus==GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing &&
                playback.PlaybackType!=Windows.Media.MediaPlaybackType.Music)return true;
        }
        return false;
    }
    PlayerOverlay? overlay;
    long retry,browserRetry;
    BrowserVideo? browser;
    // null: the browser reports no session. Muted pages often have none.
    bool? BrowserPlaying(string name)
    {
        if(sessions==null)return null;
        bool any=false;
        foreach(var session in sessions.GetSessions()){
            var id=session.SourceAppUserModelId;
            // Firefox registers a hash of its install folder.
            if(!id.Contains(name,StringComparison.OrdinalIgnoreCase) && !(name=="msedge" && id.Contains("MicrosoftEdge",StringComparison.OrdinalIgnoreCase)) &&
               !(name=="firefox" && id.Length==16 && id.All(char.IsAsciiHexDigit)))continue;
            any=true;
            if(session.GetPlaybackInfo()?.PlaybackStatus==GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing)return true;
        }
        return any?false:null;
    }
    // Works without the extension. When the extension reports a video it wins,
    // because it receives the original frames before the browser enlarges them.
    PlayerTarget? FindBrowser(PlayerTarget? page)
    {
        if(page==null || !owner.Enabled){DropBrowser();return null;}
        owner.Status();
        if(browser!=null && !browser.Matches(page)){
            if(browser.Failure!=null){Trace("Browser video "+browser.Failure);browserRetry=Environment.TickCount64+5000;}
            DropBrowser();
        }
        if(browser==null){
            if(Environment.TickCount64<browserRetry)return null;
            try{browser=new BrowserVideo(page);}
            catch(Exception e){Trace("Browser video "+e.Message);browserRetry=Environment.TickCount64+5000;lastFailure=e.Message;return null;}
        }
        bool? playing=BrowserPlaying(page.Name);
        // A paused video keeps its enhanced still, as with the extension.
        browser.Playing=playing!=null;
        // Playback state and rectangle only, for browser-status.json.
        owner.CaptureStatus=$"{page.Name} session={playing?.ToString()??"none"} hdr={page.Hdr} page={page.Video.Width}x{page.Video.Height} checks={browser.Checks} "+
            $"video={browser.Current?.Video.ToString()??"none"} picture={overlay?.Showing??"none"} state={owner.Local?.State??"none"} {owner.Local?.Source} > {owner.Local?.Output} {owner.Local?.Fps:0} / {owner.Local?.Rendered:0} fps {owner.Local?.Ms:0.0} ms {owner.Local?.Reason} {lastFailure}";
        return browser.Current is {} video?video with{Name=PlayerTarget.BrowserTitle(video.Name)}:null;
    }
    string lastFailure="";
    IntPtr lastBrowser;
    // The browser in front, or the last one while the FrameRefine window is
    // open over it, so changed settings show on the video right away.
    PlayerTarget? FrontPage()
    {
        PlayerTarget? page;
        if(PlayerTarget.OwnWindowInFront())page=lastBrowser==IntPtr.Zero?null:PlayerTarget.Browser(lastBrowser);
        else page=PlayerTarget.Browser();
        lastBrowser=page?.Handle??IntPtr.Zero;
        return page!=null && owner.ExtensionPlaying(page.Name)?null:page;
    }
    void DropBrowser(){browser?.Dispose();browser=null;}
    internal static void Trace(string text)
    {
        if(Environment.GetEnvironmentVariable("FR_PLAYER_TRACE")=="1")
            File.AppendAllText(Path.Combine(Bridge.Folder,"player.log"),DateTime.Now.ToString("HH:mm:ss.fff")+" "+text+"\n");
    }
    public Players(Coordinator coordinator)
    {
        owner=coordinator;
        selection=new VideoSelection(owner);
        ConnectMedia();
        timer.Tick+=Check;
        timer.Start();
    }
    void Check(object? sender,EventArgs e)
    {
        try {
            var native=owner.NativeBrowser();
            var chosen=owner.Settings.Players?selection.Current:null;
            var page=native==null && chosen==null && owner.Settings.Players?FrontPage():null;
            var next=native ?? chosen ?? FindBrowser(page) ?? (owner.Settings.Players && page==null?
                PlayerTarget.Find(Playing,owner.BrowserPlaying):null);
            owner.NativeCapture=native!=null;
            // Keep the resume shortcut available while a browser video is paused.
            selection.UpdateFocus(native!=null?null:next ?? (page!=null && owner.Settings.Suspended?page:null));
            if(!owner.Enabled)next=null;
            if(overlay!=null && next!=overlay.Target)Stop();
            if(next!=null && !PlayerTarget.BrowserWindow(next.Handle) && owner.Settings is { FgEngine:"lsfg",Upscale:false }){
                if(overlay!=null)Stop();
                owner.PlayerStatus(new("External","Original picture · LSFG",Hdr:next.Hdr,Fullscreen:IsFull(next)),next.Handle);
                return;
            }
            if(next==null){
                if(owner.Local!=null)owner.PlayerStatus(null);
                return;
            }
            if(overlay==null && Environment.TickCount64>=retry){
                Trace(next.ToString());
                owner.PlayerStatus(new("Starting","Preparing "+next.Name+" video"));
                overlay=new PlayerOverlay(next,owner);
                overlay.Show();
            }
            if(overlay?.Failure is string reason){
                lastFailure=reason.Length>300?reason[..300]:reason;
                Trace(reason);
                Stop();
                owner.PlayerStatus(new("Unsupported","Player enhancement unavailable"));
                retry=Environment.TickCount64+1500;
            }
            overlay?.RefreshPlayback();
        }catch(Exception ex){selection.UpdateFocus(null);Trace(ex.ToString());Stop();retry=Environment.TickCount64+2500;}
    }
    internal static bool IsFull(PlayerTarget target){
        var screen=Screen.FromHandle(target.Handle).Bounds;
        return target.Frame.Contains(screen) && (target.NativeVideo || target.Video.Width>=screen.Width*.8 && target.Video.Height>=screen.Height*.65);
    }
    void Stop()
    {
        var surface=overlay;
        overlay=null;
        surface?.Dispose();
        owner.PlayerStatus(null);
    }
    public void Dispose(){timer.Stop();selection.Dispose();DropBrowser();Stop();}
}

sealed class PlayerOverlay:Form
{
    public readonly PlayerTarget Target;
    public string? Failure {get;private set;}
    readonly Coordinator owner;
    readonly WebView2 view=new(){Dock=DockStyle.Fill};
    CoreWebView2SharedBuffer? buffer;
    PlayerCapture? capture;
    long lastFrame;
    string? sentHash;
    int frames;
    bool closed,covered,below;
    string? coveredBy;
    SplitHandle? handle;
    // For browser-status.json.
    public string Showing=>covered?"hidden behind "+coveredBy:Opacity>.5?below?"shown under settings":"shown":"preparing";
    readonly bool inBrowser;
    Options? stillSettings;
    const string Url="https://renderer.framerefine.local/player.html";

    public PlayerOverlay(PlayerTarget target,Coordinator coordinator)
    {
        Target=target;
        owner=coordinator;
        inBrowser=!target.NativeVideo && PlayerTarget.BrowserWindow(target.Handle);
        FormBorderStyle=FormBorderStyle.None;
        ShowInTaskbar=false;
        StartPosition=FormStartPosition.Manual;
        AutoScaleMode=AutoScaleMode.None;
        Bounds=target.Video;
        TopMost=true;
        Opacity=0;
        Controls.Add(view);
        Shown+=Initialize;
    }
    protected override bool ShowWithoutActivation=>true;
    protected override CreateParams CreateParams {
        get {
            var cp=base.CreateParams;
            // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_TOPMOST
            // Windows Forms skips TopMost for a window shown without focus.
            cp.ExStyle|=0x080800A8;
            return cp;
        }
    }
    async void Initialize(object? sender,EventArgs e)
    {
        try {
            // The automated check renders in software.
            var options=Bridge.Isolated?new CoreWebView2EnvironmentOptions(Environment.GetEnvironmentVariable("FR_TEST_BROWSER")):null;
            var environment=await CoreWebView2Environment.CreateAsync(null,Path.Combine(Bridge.Folder,"Renderer"),options);
            if(closed)return;
            await view.EnsureCoreWebView2Async(environment);
            if(closed)return;
            var core=view.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled=false;
            core.Settings.AreDevToolsEnabled=false;
            core.Settings.AreBrowserAcceleratorKeysEnabled=false;
            core.Settings.IsZoomControlEnabled=false;
            core.Settings.AreHostObjectsAllowed=false;
            core.SetVirtualHostNameToFolderMapping("renderer.framerefine.local",Path.Combine(AppContext.BaseDirectory,"extension"),
                CoreWebView2HostResourceAccessKind.Deny);
            core.NavigationStarting+=(_,arg)=>arg.Cancel=arg.Uri!=Url;
            core.ProcessFailed+=(_,arg)=>Failure=arg.ProcessFailedKind.ToString();
            core.WebMessageReceived+=Message;
            core.Navigate(Url);
        }catch(Exception ex){if(!closed)Failure=ex.ToString();}
    }
    void Message(object? sender,CoreWebView2WebMessageReceivedEventArgs e)
    {
        if(closed || e.Source!=Url)return;
        try {
            using var json=JsonDocument.Parse(e.WebMessageAsJson);
            var message=json.RootElement;
            switch(message.GetProperty("type").GetString()){
                case "ready":
                    var core=view.CoreWebView2;
                    int width=Target.Video.Width,height=Target.Video.Height;
                    buffer=core.Environment.CreateSharedBuffer(checked((ulong)width*(ulong)height*(Target.Hdr?8UL:4UL)));
                    core.PostSharedBufferToScript(buffer,CoreWebView2SharedBufferAccess.ReadOnly,
                        JsonSerializer.Serialize(new {width,height,hdr=Target.Hdr,white=Target.WhiteScale,nativeWidth=Target.InputWidth,nativeHeight=Target.InputHeight}));
                    break;
                case "start":
                    Players.Trace("Renderer ready");
                    capture=new PlayerCapture(Target,buffer!.Buffer,()=>owner.Settings.Upscale && !Target.NativeVideo,(ts,half)=>Post(()=>Present(ts,half)),reason=>Post(()=>Failure=reason));
                    break;
                case "consumed":
                    capture?.Consumed();
                    break;
                case "shown":
                    if(++frames>=2 && Opacity<.5 && !covered)Opacity=.999;
                    lastFrame=Environment.TickCount64;
                    break;
                case "stats":
                    var stats=message.GetProperty("metrics").Deserialize<Metrics>(Bridge.Json);
                    Players.Trace(message.GetRawText());
                    if(stats!=null)owner.PlayerStatus(stats with{Adapter=Target.Name+" · "+stats.Adapter,Fullscreen=Players.IsFull(Target),Path=Target.NativeVideo?"Native HDR · scRGB":inBrowser?"Screen capture":stats.Path},Target.Handle);
                    break;
                case "error": Failure=message.GetProperty("reason").GetString();break;
            }
        }catch(Exception ex){Failure=ex.ToString();}
    }
    void Post(Action action)
    {
        if(closed)return;
        try {BeginInvoke(()=>{if(!closed)action();});}
        catch(InvalidOperationException){}
    }
    void Present(long timestamp,bool half)
    {
        if(!owner.Enabled || (!owner.Settings.Players && !Target.NativeVideo) || half && !owner.Settings.Upscale){capture?.Consumed();return;}
        try {
            if(sentHash!=owner.Model?.Sha256){
                view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {residual=owner.Model},Bridge.Json));
                sentHash=owner.Model?.Sha256;
            }
            var settings=Target.NativeVideo || PlayerTarget.BrowserWindow(Target.Handle)
                ? owner.Settings with {FgEngine="builtin"} : owner.Settings;
            view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {timestamp,half,settings,lsfgActive=owner.LsfgActive},Bridge.Json));
        }catch(Exception ex){Failure=ex.Message;}
    }
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd,uint command);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd,IntPtr after,int x,int y,int width,int height,uint flags);
    bool CoveredByPlayer(){
        // A renderer recreating its swap chain can move above the overlay.
        for(var h=GetWindow(Handle,3);h!=IntPtr.Zero;h=GetWindow(h,3))
            if(h==Target.Handle)return true;
        return false;
    }
    public void RefreshPlayback()
    {
        // Step aside for menus and dialogs. The capture keeps running below.
        // With the FrameRefine window in front, sit directly above the browser.
        if(inBrowser){
            bool own=PlayerTarget.OwnWindowInFront();
            if(own!=below){
                below=own;
                SetWindowPos(Handle,new IntPtr(own?-2:-1),0,0,0,0,0x0013);
            }
            if(own && GetWindow(Target.Handle,3)!=Handle){
                var above=GetWindow(Target.Handle,3);
                SetWindowPos(Handle,above,0,0,0,0,0x0013);
            }
            coveredBy=own?null:Target.Covered();
            if(covered!=(coveredBy!=null)){
                covered=!covered;
                if(covered)Opacity=0;
                else if(frames>=2)Opacity=.999;
            }
            if(Opacity>.5 && !own && owner.Settings is {Compare:true,Upscale:true}){
                handle??=new SplitHandle(owner);
                handle.Follow(Bounds);
            }else{handle?.Dispose();handle=null;}
        }
        if(Opacity>.5 && Target.Foreground && !owner.LsfgActive && CoveredByPlayer())
            SetWindowPos(Handle,new IntPtr(-1),0,0,0,0,0x0013);
        // A still page sends no frames. Push changed settings and keep the picture:
        // BrowserVideo removes this window when the video moves or disappears.
        if(inBrowser && lastFrame!=0 && stillSettings!=owner.Settings){
            stillSettings=owner.Settings;
            try{view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {still=true,settings=owner.Settings with{FgEngine="builtin"}},Bridge.Json));}
            catch(Exception ex){Failure=ex.Message;}
        }
        if(!inBrowser && lastFrame!=0 && Environment.TickCount64-lastFrame>1100){
            Opacity=0;
            frames=0;
            lastFrame=0;
            owner.PlayerStatus(null);
        }
    }
    protected override void Dispose(bool disposing)
    {
        if(disposing && !closed){
            closed=true;
            handle?.Dispose();
            capture?.Dispose();
            buffer?.Dispose();
        }
        base.Dispose(disposing);
    }
}
