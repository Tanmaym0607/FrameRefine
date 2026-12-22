using System;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;

namespace FrameRefine;

record UpdateState(string State,string Text,string Current,string Available="",int Percent=0);

// Follows the GitHub releases while automatic updates are on. Downloads in the
// background and installs once no video or fullscreen app is running.
sealed class Updater : IDisposable
{
    static readonly string Folder=Path.Combine(Bridge.Folder,"updates");
    static readonly string Attempt=Path.Combine(Folder,"attempt.json");
    static readonly Version Current=UpdateFeed.Plain(typeof(Updater).Assembly.GetName().Version!);
    static readonly TimeSpan Every=TimeSpan.FromMinutes(30);
    record Tried(string Version,int Count,bool Window);

    readonly Coordinator owner;
    readonly Func<bool> windowOpen;
    readonly Action quit;
    readonly HttpClient client=new(){Timeout=TimeSpan.FromMinutes(20)};
    readonly CancellationTokenSource closing=new();
    readonly DispatcherTimer timer=new(){Interval=TimeSpan.FromSeconds(5)};
    long nextCheck=Environment.TickCount64+20000,quietSince=Environment.TickCount64;
    bool busy,known;
    Release? ready;
    Tried? tried;
    public UpdateState State {get;private set;}
    public event Action? Changed;

    public Updater(Coordinator coordinator,Func<bool> dashboardOpen,Action shutdown)
    {
        owner=coordinator;windowOpen=dashboardOpen;quit=shutdown;
        client.DefaultRequestHeaders.UserAgent.ParseAdd("FrameRefine/"+Current);
        client.DefaultRequestHeaders.Accept.ParseAdd("application/vnd.github+json");
        State=new("idle","",Current.ToString());
        Review();
        timer.Tick+=(_,_)=>Tick();
        timer.Start();
    }
    // What became of the last installation.
    void Review()
    {
        try {
            if(!File.Exists(Attempt))return;
            tried=JsonSerializer.Deserialize<Tried>(File.ReadAllText(Attempt));
            if(tried==null || !Version.TryParse(tried.Version,out var version))return;
            if(version<=Current){
                tried=null;
                Set("idle","Updated to "+Current);
                // The installer may still be closing. It goes next time then.
                foreach(var file in Directory.GetFiles(Folder))
                    try{File.Delete(file);}catch(IOException){}catch(UnauthorizedAccessException){}
            }else Set("error",$"Version {version} could not be installed. See update.log.");
        }catch(Exception e) when(e is IOException or UnauthorizedAccessException or JsonException){}
    }
    void Set(string state,string text,string available="",int percent=0)
    {
        State=new(state,text,Current.ToString(),available,percent);
        Changed?.Invoke();
    }
    void Tick()
    {
        bool playing=owner.LsfgActive || owner.Current?.State is "Active" or "Starting";
        if(playing || FullscreenInFront())quietSince=Environment.TickCount64;
        if(!owner.Settings.AutoUpdate || busy)return;
        if(ready!=null){
            // Two failed installations of one version are enough.
            bool given=tried?.Version==ready.Version.ToString() && tried.Count>=2;
            if(!given && !windowOpen() && Environment.TickCount64-quietSince>60000)Install();
        }
        if(Environment.TickCount64>=nextCheck)_=Check(false);
    }
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window,int index);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window,out System.Drawing.Rectangle rect);
    static bool FullscreenInFront()
    {
        var window=GetForegroundWindow();
        // With a hidden taskbar a maximized window also covers the screen.
        if(window==IntPtr.Zero || (GetWindowLong(window,-16)&0x01000000)!=0 || PlayerTarget.ShellInFront() || !GetWindowRect(window,out var r))return false;
        // A Windows RECT holds right and bottom where Rectangle has width and height.
        var screen=System.Windows.Forms.Screen.FromHandle(window).Bounds;
        return r.X<=screen.Left && r.Y<=screen.Top && r.Width>=screen.Right && r.Height>=screen.Bottom && !PlayerTarget.DesktopInFront();
    }
    // Also used by the Check now button, which works with automatic updates off.
    public async Task Check(bool asked)
    {
        if(busy)return;
        busy=true;
        nextCheck=Environment.TickCount64+(long)Every.TotalMilliseconds;
        try {
            if(asked)Set("checking","Checking GitHub…");
            string json=await client.GetStringAsync(UpdateFeed.Api,closing.Token);
            var newest=UpdateFeed.Newest(json,Current);
            known=true;
            if(newest==null){ready=null;if(asked || State.State!="error")Set("idle","FrameRefine is up to date");return;}
            if(ready!=newest){
                Set("downloading","Downloading "+newest.Version,newest.Version.ToString());
                var ui=Dispatcher.CurrentDispatcher;
                await UpdateFeed.Download(client,newest,Folder,percent=>ui.BeginInvoke(()=>{
                    if(State.State=="downloading")Set("downloading",$"Downloading {newest.Version} · {percent}%",newest.Version.ToString(),percent);
                }),closing.Token);
                ready=newest;
            }
            Set("ready",tried?.Version==newest.Version.ToString()?$"Version {newest.Version} could not be installed. See update.log.":
                owner.Settings.AutoUpdate?$"Version {newest.Version} installs when no video is playing":$"Version {newest.Version} is ready",newest.Version.ToString());
        }catch(OperationCanceledException) when(closing.IsCancellationRequested){}
        catch(Exception e) when(e is HttpRequestException or IOException or InvalidDataException or OperationCanceledException or JsonException or
            UnauthorizedAccessException or InvalidOperationException or System.Collections.Generic.KeyNotFoundException){
            // Being offline is normal. Only say so when the user asked.
            if(asked || known)Set("error",e is InvalidDataException?e.Message:"Could not reach GitHub. Trying again later.");
        }finally{busy=false;}
    }
    public void Install()
    {
        if(ready is not {} release || busy)return;
        try {
            string file=UpdateFeed.FileFor(release,Folder);
            // Keep the file open for reading, so nothing can swap it between the check and the start.
            using var guard=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read);
            if(!UpdateFeed.Verified(guard,release)){ready=null;nextCheck=0;Set("error","The download did not match its checksum.");return;}
            bool window=windowOpen();
            int count=tried?.Version==release.Version.ToString()?tried.Count+1:1;
            tried=new(release.Version.ToString(),count,window);
            File.WriteAllText(Attempt,JsonSerializer.Serialize(tried));
            Process.Start(new ProcessStartInfo(file,window?"--update --window":"--update"){UseShellExecute=false,WorkingDirectory=Folder});
            quit();
        }catch(Exception e) when(e is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception){
            Set("error","The update could not start. "+e.Message);
        }
    }
    public void Dispose(){timer.Stop();closing.Cancel();client.Dispose();}
}
