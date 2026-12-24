using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Threading;
using System.Windows.Forms;
using System.Text.Json;
using System.Linq;
using Microsoft.Win32;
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
    int browserFailures;
    VideoMemory memory=new();
    IntPtr memoryWindow;
    PlayerTarget? lastPage;
    long pageSince;
    // A window that changes size can refuse a capture for a moment.
    void BrowserFailed(string reason)
    {
        Trace("Browser video "+reason);
        lastFailure=reason;
        browserRetry=Environment.TickCount64+(++browserFailures<12?200:5000);
    }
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
        if(page==null || !owner.Enabled && !Holding && !asking){DropBrowser();return null;}
        owner.Status();
        if(browser!=null && !browser.Matches(page)){
            if(browser.Failure!=null)BrowserFailed(browser.Failure);
            DropBrowser();
        }
        // The remembered video belongs to one window.
        if(memoryWindow!=page.Handle){memoryWindow=page.Handle;memory=new();lastPage=null;}
        if(page!=lastPage){
            if(lastPage!=null)pageSince=Environment.TickCount64;
            lastPage=page;
        }
        if(browser==null){
            // Fullscreen can pass through several sizes. Wait for the last one.
            if(Environment.TickCount64<browserRetry || Environment.TickCount64-pageSince<100)return null;
            try{browser=new BrowserVideo(page,memory:memory);}
            catch(Exception e){BrowserFailed(e.Message);return null;}
        }
        if(browser.Checks>8)browserFailures=0;
        bool? playing=BrowserPlaying(page.Name);
        // A paused video keeps its enhanced still, as with the extension.
        browser.Playing=playing!=null;
        // Playback state and rectangle only, for browser-status.json.
        owner.CaptureStatus=$"{page.Name} session={playing?.ToString()??"none"} hdr={page.Hdr} page={page.Video.Width}x{page.Video.Height} checks={browser.Checks} "+
            $"video={browser.Current?.Video.ToString()??"none"} picture={overlay?.Showing??"none"} state={owner.Local?.State??"none"} {owner.Local?.Source} > {owner.Local?.Output} {owner.Local?.Fps:0} / {owner.Local?.Rendered:0} fps {owner.Local?.Ms:0.0} ms {owner.Local?.Reason} {owner.Local?.Adapter} {lastFailure}";
        return browser.Current is {} video?video with{Name=PlayerTarget.BrowserTitle(video.Name)}:null;
    }
    string lastFailure="";
    bool unsaved;
    void Record()
    {
        string area=(browser?.Current??(overlay is {Parked:false} o?o.Target:null)) is {} v?$"{v.Video.X},{v.Video.Y} {v.Video.Width}x{v.Video.Height}":"none";
        if(browser==null && overlay is not {InBrowser:true} && area=="none" && !owner.Enabled)return;
        if(overlay is {Parked:false,Opacity:>.5})lastFailure="";
        string page=lastPage is {} p && browser!=null?$" page {p.Video.Width}x{p.Video.Height}":"";
        unsaved|=owner.Note(overlay?.Showing??"none",area,$"{browser?.Reason??"no browser video"}{page}{(owner.Settings.Compare?" split":"")}{(owner.Enabled?"":" off")}{(overlay is {Parked:false,Cover:{Length:>0} above}?" "+above:"")} {lastFailure}".TrimEnd());
        if(unsaved && owner.Status())unsaved=false;
    }
    // The timer below runs four times a second. A window that changes size or
    // moves must not keep the old picture on top until then.
    readonly DispatcherTimer watch=new(DispatcherPriority.Input){Interval=TimeSpan.FromMilliseconds(40)};
    long quickUntil,lastQuick;
    Rectangle watched;
    IntPtr watchedWindow;
    void Watch(object? sender,EventArgs e)
    {
        var window=overlay is {InBrowser:true} o?o.Target.Handle:browser!=null?memoryWindow:IntPtr.Zero;
        if(window==IntPtr.Zero && Environment.TickCount64>=quickUntil)return;
        var now=window==IntPtr.Zero?watched:BrowserVideo.Corners(window);
        bool changed=window!=IntPtr.Zero && window==watchedWindow && now!=watched;
        if(window!=IntPtr.Zero){watchedWindow=window;watched=now;}
        if(changed){
            overlay?.Conceal();
            quickUntil=Environment.TickCount64+3000;
        }
        if(changed || Environment.TickCount64<quickUntil && Environment.TickCount64-lastQuick>=110 && overlay is not {Parked:false,Opacity:>.5}){
            lastQuick=Environment.TickCount64;
            Check(null,EventArgs.Empty);
        }
    }
    // Plugging in or unplugging can switch the graphics card or the refresh
    // rate. A capture can then stop without an error, so start it again.
    bool online;
    long renewAt;
    readonly Dispatcher ui=Dispatcher.CurrentDispatcher;
    void DisplayChanged(object? sender,EventArgs e)=>ui.BeginInvoke(()=>{if(renewAt==0)renewAt=Environment.TickCount64+300;});
    void Renew()
    {
        if(renewAt==0 || Environment.TickCount64<renewAt)return;
        renewAt=0;
        DropBrowser();
        browserFailures=0;
        browserRetry=retry=0;
        // A browser picture waits until the video is found again.
        if(overlay is {InBrowser:false} or {Movable:false})Stop();
    }
    // Say once for each time on battery why nothing happens, and only over a
    // video. Finding one needs a capture, so look for ten seconds at a time.
    bool explain,asking,played;
    int looks;
    PlayerTarget? asked;
    bool PowerPaused=>!owner.Online && owner.Settings is {Power:"ac",Suspended:false} && (owner.Settings.Upscale || owner.Settings.Frames!=1);
    void Ask(PlayerTarget? page)
    {
        asking=false;
        if(!explain || page==null || !PowerPaused || PlayerTarget.OwnWindowInFront())return;
        bool plays=BrowserPlaying(page.Name)==true;
        if(page!=asked || plays && !played)looks=0;
        asked=page;
        played=plays;
        asking=looks++<40;
    }
    void Explain(PlayerTarget page)
    {
        explain=asking=false;
        Toast.Say("FrameRefine is paused on battery. Change this in Settings, Power.",page.Video);
    }
    Options? seenSettings;
    // Show a changed setting, such as the split preview, at once.
    void SettingsChanged()
    {
        if(online!=owner.Online){
            online=owner.Online;
            explain=!online;
            asked=null;
            renewAt=Environment.TickCount64+1000;
        }
        if(ReferenceEquals(seenSettings,owner.Settings))return;
        seenSettings=owner.Settings;
        if(overlay is {Parked:false,Held:false} && owner.Enabled)
            try{overlay.RefreshPlayback();}catch(Exception e){Trace(e.ToString());}
    }
    IntPtr lastBrowser;
    long lastSeen;
    // The browser in front, or the last one while the FrameRefine window is
    // open over it, so changed settings show on the video right away.
    PlayerTarget? FrontPage()
    {
        PlayerTarget? page;
        bool own=PlayerTarget.OwnWindowInFront();
        // The taskbar comes to the front for a moment while switching windows.
        bool passing=!own && PlayerTarget.ShellInFront();
        if(!own && !passing){
            page=PlayerTarget.Browser();
            lastBrowser=page?.Handle??IntPtr.Zero;
            lastSeen=Environment.TickCount64;
        }else page=lastBrowser!=IntPtr.Zero && (own || Environment.TickCount64-lastSeen<700)?PlayerTarget.Browser(lastBrowser):null;
        if(page==null || owner.ExtensionPlaying(page.Name))return null;
        // The extension sees the page itself. Between two videos, and while one is
        // paused, a search of the screen would only find something else. Search
        // when Windows still reports playback, or when the shortcut asks for it.
        if(searching==0 && overlay is not {InBrowser:true,Parked:false} &&
            owner.ExtensionWaiting(page.Name,out long quiet) && (quiet<4000 || BrowserPlaying(page.Name)!=true))return null;
        return page;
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
        owner.PairPressed+=Pair;
        owner.SplitMoved+=split=>overlay?.MoveSplit(split);
        ConnectMedia();
        online=owner.Online;
        explain=!online;
        owner.Changed+=SettingsChanged;
        SystemEvents.DisplaySettingsChanged+=DisplayChanged;
        timer.Tick+=Check;
        timer.Start();
        watch.Tick+=Watch;
        watch.Start();
    }
    // Pausing keeps a browser picture ready for two minutes, so the shortcut
    // brings it back at once.
    long heldSince;
    bool Holding=>owner.Settings.Suspended && owner.PowerAllowed && overlay?.InBrowser==true && Environment.TickCount64-heldSince<120000;
    long searching;
    // Whether the window in front, or the browser behind FrameRefine, is scaled.
    bool Shown(PlayerTarget? page)=>owner.Enabled && (owner.Selected || (page==null?owner.Local!=null:
        overlay is {InBrowser:true,Held:false,Parked:false} || owner.ExtensionPlaying(page.Name)));
    static void Say(string text,PlayerTarget? page)=>Toast.Say(text,
        (page ?? PlayerTarget.WindowTarget())?.Video ?? Screen.FromPoint(Cursor.Position).Bounds);
    // Shift+Alt+S does at once what the Scale button does after its countdown,
    // or stops when the window is scaled.
    void Pair()
    {
        try {
            var page=PlayerTarget.Browser(PlayerTarget.OwnWindowInFront()?lastBrowser:default);
            if(Shown(page)){
                selection.Unscale();
                searching=0;
                Say("FrameRefine off",page);
            }else{
                string notice=selection.ScaleForeground(page);
                bool extension=page!=null && owner.ExtensionPlaying(page.Name);
                bool on=owner.Enabled && (page==null?notice=="":extension || owner.Settings.Players);
                Say(on?"FrameRefine on":notice!=""?notice:"No video found here",page);
                if(on && page!=null && !extension){
                    searching=Environment.TickCount64;
                    Check(null,EventArgs.Empty);
                    browser?.Hurry();
                }
            }
            Check(null,EventArgs.Empty);
        }catch(Exception e){Trace(e.ToString());}
    }
    void Answer(PlayerTarget? page)
    {
        if(searching==0)return;
        if(page==null || overlay is {Parked:false})searching=0;
        else if(Environment.TickCount64-searching>3500){
            searching=0;
            Toast.Say("No video found here. Play it, or press Ctrl+Alt+F9 to select it",page.Video);
        }
    }
    bool checking;
    void Check(object? sender,EventArgs e)
    {
        if(checking)return;
        checking=true;
        try {
            Renew();
            var native=owner.NativeBrowser();
            var chosen=owner.Settings.Players?selection.Current:null;
            var page=native==null && chosen==null && owner.Settings.Players?FrontPage():null;
            Ask(page);
            var next=native ?? chosen ?? FindBrowser(page) ?? (owner.Settings.Players && page==null?
                PlayerTarget.Find(Playing,owner.BrowserPlaying):null);
            if(page!=null && explain && PowerPaused && !PlayerTarget.OwnWindowInFront()){
                if(next!=null || overlay is {InBrowser:true,Parked:false})Explain(page);
                next=null;
            }
            owner.NativeCapture=native!=null;
            // Keep the shortcuts available while a browser video is paused.
            selection.UpdateFocus(native!=null?null:next ?? (page!=null && owner.Settings.Suspended?page:null));
            Answer(page);
            if(owner.Enabled)heldSince=Environment.TickCount64;
            if(!owner.Enabled && Holding && next==overlay!.Target){
                overlay.Hold(true);
                if(owner.Local!=null)owner.PlayerStatus(null);
                return;
            }
            if(!owner.Enabled)next=null;
            // A browser video that moved or went away keeps its renderer for a
            // while. Starting one takes longer than finding the video again.
            if(overlay!=null && (next!=overlay.Target || overlay.Parked)){
                if(!overlay.Movable || !owner.Enabled || chosen!=null || !(next==null?overlay.Waiting<8000:
                    next.Handle==overlay.Target.Handle && next.NativeVideo==overlay.Target.NativeVideo))Stop();
                else if(next==null)overlay.Park();
                else{
                    Trace(next.ToString());
                    owner.PlayerStatus(new("Starting","Preparing "+next.Name+" video"));
                    overlay.Retarget(next);
                }
            }
            overlay?.Hold(false);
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
                retry=Environment.TickCount64+(reason.Contains("dimensions changed") || reason=="Capture device lost"?200:1500);
            }
            overlay?.RefreshPlayback();
        }catch(Exception ex){selection.UpdateFocus(null);Trace(ex.ToString());Stop();retry=Environment.TickCount64+2500;}
        finally{checking=false;Record();}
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
    public void Dispose(){timer.Stop();watch.Stop();owner.Changed-=SettingsChanged;owner.PairPressed-=Pair;SystemEvents.DisplaySettingsChanged-=DisplayChanged;selection.Dispose();DropBrowser();Stop();}
}

sealed class PlayerOverlay:Form
{
    public PlayerTarget Target {get;private set;}
    public string? Failure {get;private set;}
    readonly Coordinator owner;
    readonly WebView2 view=new(){Dock=DockStyle.Fill};
    CoreWebView2SharedBuffer? buffer;
    PlayerCapture? capture;
    long lastFrame;
    string? sentHash;
    int frames;
    bool closed,covered,below;
    // The window above the browser that the picture sits under, if any.
    PlayerTarget.Cover? cover;
    IntPtr settled;
    int misplaced;
    (string Name,string Text) coverInfo;
    // For browser-status.json. Written once for each window.
    public string Cover=>cover==null?"":"under "+coverInfo.Text;
    SplitHandle? handle;
    // For browser-status.json.
    public string Showing=>Parked?"waiting":covered?"hidden behind "+coverInfo.Name:Opacity>.5?(below?"shown under settings":"shown")+(handle!=null?" with divider":""):"preparing";
    readonly bool inBrowser;
    public bool InBrowser=>inBrowser;
    public bool Held {get;private set;}
    long heldAt;
    Options? stillSettings;
    const string Url="https://renderer.framerefine.local/player.html";
    // Every area gets a fresh page in the same renderer. Messages from the page
    // before it carry another address and are ignored.
    int round;
    long movedAt,parkedAt;
    // The video is gone for now. Hidden, without a capture.
    public bool Parked {get;private set;}
    public long Waiting=>Parked?Environment.TickCount64-parkedAt:0;
    public bool Movable=>(inBrowser || Target.NativeVideo) && !closed && Failure==null && view.CoreWebView2!=null;
    public void Conceal()
    {
        Opacity=0;
        frames=0;
        DropHandle();
    }
    void DropHandle()
    {
        var old=handle;
        handle=null;
        old?.Dispose();
    }
    public void Park()
    {
        if(Parked)return;
        Parked=true;
        parkedAt=Environment.TickCount64;
        round++;
        Conceal();
        capture?.Dispose();
        capture=null;
        if(owner.Local!=null)owner.PlayerStatus(null);
    }
    public void Retarget(PlayerTarget next)
    {
        Conceal();
        capture?.Dispose();
        capture=null;
        Parked=Held=covered=false;
        sentHash=null;
        cover=null;
        misplaced=0;
        stillSettings=null;
        lastFrame=0;
        Target=next;
        Bounds=next.Video;
        round++;
        // A paused video draws once. That one is enough after a moment.
        movedAt=heldAt=Environment.TickCount64;
        // The page stays, with its compiled shaders. Loading it anew cost two to
        // three seconds of lost frames after every change of size.
        Again();
    }
    void Again()
    {
        try{view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {again=round},Bridge.Json));}
        catch(Exception ex){Failure=ex.Message;}
    }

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
            // Laptops with two GPUs would start this on the slow one. Chromium has
            // used both spellings. The automated check renders in software.
            var options=new CoreWebView2EnvironmentOptions(Bridge.Isolated?Environment.GetEnvironmentVariable("FR_TEST_BROWSER"):
                "--force_high_performance_gpu --force-high-performance-gpu");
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
            string models=Path.Combine(Bridge.Folder,"transformer");
            Directory.CreateDirectory(models);
            core.SetVirtualHostNameToFolderMapping("models.framerefine.local",models,CoreWebView2HostResourceAccessKind.Allow);
            core.NavigationStarting+=(_,arg)=>arg.Cancel=arg.Uri!=Url;
            core.ProcessFailed+=(_,arg)=>Failure=arg.ProcessFailedKind.ToString();
            core.WebMessageReceived+=Message;
            core.Navigate(Url);
        }catch(Exception ex){if(!closed)Failure=ex.ToString();}
    }
    void Message(object? sender,CoreWebView2WebMessageReceivedEventArgs e)
    {
        if(closed || Parked || e.Source!=Url)return;
        try {
            using var json=JsonDocument.Parse(e.WebMessageAsJson);
            var message=json.RootElement;
            // Work from before the last move may still report.
            if(!message.TryGetProperty("round",out var own) || own.GetInt32()!=round){
                // The page finished loading after the video had moved.
                if(message.GetProperty("type").GetString()=="ready")Again();
                return;
            }
            switch(message.GetProperty("type").GetString()){
                case "ready":
                    var core=view.CoreWebView2;
                    int width=Target.Video.Width,height=Target.Video.Height;
                    // The page is done with the old one.
                    buffer?.Dispose();
                    buffer=core.Environment.CreateSharedBuffer((ulong)PlayerCapture.SlotBytes(width,height,Target.Hdr)*PlayerCapture.Slots);
                    core.PostSharedBufferToScript(buffer,CoreWebView2SharedBufferAccess.ReadOnly,
                        JsonSerializer.Serialize(new {width,height,hdr=Target.Hdr,white=Target.WhiteScale,nativeWidth=Target.InputWidth,nativeHeight=Target.InputHeight,browser=inBrowser}));
                    break;
                case "start":
                    Players.Trace("Renderer ready");
                    int current=round;
                    void Now(Action action)=>Post(()=>{if(current==round)action();});
                    bool native=Target.NativeVideo;
                    capture?.Dispose();
                    capture=new PlayerCapture(Target,buffer!.Buffer,()=>owner.Settings.Upscale && !native,shot=>Now(()=>Present(shot)),reason=>Now(()=>Failure=reason));
                    break;
                case "consumed":
                    capture?.Consumed(message.TryGetProperty("slot",out var used)?used.GetInt32():0);
                    break;
                case "shown":
                    lastFrame=Environment.TickCount64;
                    if(++frames>=2 && Opacity<.5 && !covered && !Held){
                        Opacity=.999;
                        // Brings the divider with it.
                        RefreshPlayback();
                    }
                    break;
                case "stats":
                    var stats=message.GetProperty("metrics").Deserialize<Metrics>(Bridge.Json);
                    Players.Trace(message.GetRawText());
                    if(stats!=null)owner.Pipeline=$"{(Target.NativeVideo?"native HDR":inBrowser?"browser window":"player window")}: {capture?.Report()} | {stats.Timing}, input {stats.Fps:0}, output {stats.Rendered:0}, display {stats.Refresh} Hz, {stats.Adapter}";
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
    // Hidden but ready. A paused video sends no new frame, so its picture is
    // still right after a moment. Otherwise wait for the next one.
    public void Hold(bool hold)
    {
        if(Held==hold)return;
        Held=hold;
        if(capture!=null)capture.Paused=hold;
        heldAt=Environment.TickCount64;
        if(hold){Opacity=0;DropHandle();}
        else frames=Math.Min(frames,1);
    }
    public void MoveSplit(double split)
    {
        if(closed || lastFrame==0)return;
        try{view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {split},Bridge.Json));}
        catch(Exception ex){Failure=ex.Message;}
    }
    // Settings keep the old position until the button is released.
    double Split=>handle?.Dragged ?? owner.SplitAt;
    void Present(PlayerCapture.Delivery shot)
    {
        if(!owner.Enabled || (!owner.Settings.Players && !Target.NativeVideo) || shot.Half && !owner.Settings.Upscale){capture?.Consumed(shot.Slot);return;}
        try {
            if(sentHash!=owner.Model?.Sha256){
                view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {residual=owner.Model},Bridge.Json));
                sentHash=owner.Model?.Sha256;
            }
            var settings=Target.NativeVideo || PlayerTarget.BrowserWindow(Target.Handle)
                ? owner.Settings with {FgEngine="builtin"} : owner.Settings;
            view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {timestamp=shot.Time,half=shot.Half,factor=shot.Factor,slot=shot.Slot,lost=shot.Lost,packed=shot.Packed,settings,split=Split,lsfgActive=owner.LsfgActive},Bridge.Json));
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
        if(Parked)return;
        if(capture?.Lost==true){Failure="Capture device lost";return;}
        if(movedAt!=0){
            if(lastFrame!=0)movedAt=0;
            else if(Environment.TickCount64-movedAt>8000)Failure="The renderer did not start again";
        }
        // Stay below menus, dialogs and other windows over the video.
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
            bool hide=false;
            if(own)cover=null;
            else{
                bool placed=Target.Layer(Handle,handle?.Handle ?? IntPtr.Zero,ref settled,out var now);
                if(now?.Window!=cover?.Window){
                    cover=now;
                    if(now!=null)coverInfo=PlayerTarget.Describe(now);
                }
                misplaced=placed || now==null?0:misplaced+1;
                // The picture could not get below that window. Hide it, unless
                // the user watches fullscreen and the window may well be empty.
                hide=misplaced>=2 && (now!.Own || now.Plain && now.Share>.01 || !(Target.Foreground && Players.IsFull(Target)));
            }
            if(covered!=hide){
                covered=!covered;
                if(covered)Opacity=0;
                else if(frames>=2)Opacity=.999;
            }
            if(Opacity<.5 && !covered && frames==1 && lastFrame!=0 && Environment.TickCount64-heldAt>300 && heldAt!=0){frames=2;Opacity=.999;}
        }
        if(Opacity>.5 && !below && !owner.LsfgActive && owner.Settings is {Compare:true,Upscale:true}){
            bool added=handle==null;
            handle??=new SplitHandle(owner);
            handle.Follow(Bounds);
            // A new window starts in front of everything.
            if(added && cover!=null)SetWindowPos(handle.Handle,cover.Window,0,0,0,0,0x0213);
        }else DropHandle();
        if(!inBrowser && Opacity>.5 && Target.Foreground && !owner.LsfgActive && CoveredByPlayer())
        {
            SetWindowPos(Handle,new IntPtr(-1),0,0,0,0,0x0013);
            if(handle!=null)SetWindowPos(handle.Handle,new IntPtr(-1),0,0,0,0,0x0013);
        }
        // A still page sends no frames. Push changed settings and keep the picture:
        // BrowserVideo removes this window when the video moves or disappears.
        if((inBrowser || Target.NativeVideo) && lastFrame!=0 && stillSettings!=owner.Settings){
            stillSettings=owner.Settings;
            try{view.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new {still=true,split=Split,settings=owner.Settings with{FgEngine="builtin"}},Bridge.Json));}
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
            DropHandle();
            capture?.Dispose();
            buffer?.Dispose();
        }
        base.Dispose(disposing);
    }
}
