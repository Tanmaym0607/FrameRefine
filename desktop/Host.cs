using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Linq;
using System.Security.Principal;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace FrameRefine;

record Options(string Mode="balanced", string Preset="detail", string Power="ac", int Frames=1, bool Compare=false,
    bool Indicator=true, bool Players=true, int DynamicFps=0, bool Upscale=true, int LastFrames=0,
    string FgEngine="builtin", int FlowScale=100, bool OriginalSdr=false, bool DrawFps=false,
    bool LsHdr=true,int CaptureApi=1,int Latency=3,bool Suspended=false,int Split=50,bool NativeHdr=true,
    bool ShowFps=true,bool FgIndicator=true,bool AutoUpdate=true,string Architecture="cnn",
    // Leaves videos alone that already have the pixels of their player.
    bool SaveNative=false)
{
    public bool Valid => Split is >=1 and <=99 && Mode is "efficient" or "balanced" or "max" or "aggressive" or "adaptive" or "experimental" &&
        FgEngine is "builtin" or "lsfg" && FlowScale is >=25 and <=100 && CaptureApi is 0 or 1 && Latency is >=1 and <=3 &&
        Preset is "detail" or "stability" && Power is "ac" or "always" or "off" && Frames is >=0 and <=6 &&
        Architecture is "cnn" or "plain" or "transformer" && LastFrames is 0 or (>=2 and <=6) && DynamicFps is >=0 and <=1000;
}

record Metrics(string State, string Reason="", string Source="", string Output="", double Fps=0, double Rendered=0,
    double Ms=0, string Mode="", string Model="", bool Hdr=false, int Refresh=0, string Adapter="", bool Interpolating=false,
    string Viewport="",string Path="",int Generated=0,string Client="",bool Fullscreen=false,bool Focused=false,bool Playing=false,string Timing="",string Note="");
record Message(string Type, Options? Settings, double Score, Metrics? Stats, PlayerBounds? Bounds, string? Field=null, JsonElement Value=default, bool? Scaled=null);
record State(Options Settings,bool Online,bool Enabled,bool Selected,Metrics? Stats,Residual? Residual,DisplayInfo? Display,bool LsfgActive,string LsfgStatus,ScaleInfo? Scale=null,int ScaleRequest=0,bool ScaleOn=false);
record ScaleInfo(bool On,int Count,string Notice,string Key);
record Residual(string Sha256,string Data)
{
    public static Residual? Load()
    {
        try {
            var file=new FileInfo(Path.Combine(Bridge.Folder,"aggressive.json"));
            if(!file.Exists || file.Length>8192)return null;
            var r=JsonSerializer.Deserialize<Residual>(File.ReadAllText(file.FullName),Bridge.Json);
            if(r?.Data==null)return null;
            var bytes=Convert.FromBase64String(r.Data);
            if(bytes.Length!=1244*4 || Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes))!=r.Sha256)return null;
            foreach(float x in MemoryMarshal.Cast<byte,float>(bytes.AsSpan()))
                if(!float.IsFinite(x) || Math.Abs(x)>16)return null;
            return r;
        }catch(Exception e) when(e is IOException or UnauthorizedAccessException or FormatException or JsonException){return null;}
    }
}

static class Bridge
{
    public const string Extension="chrome-extension://ebjmhdgloobmhhfjdakbjajiemnlfabg/";
    public static readonly bool Isolated=Environment.GetEnvironmentVariable("FR_ISOLATED_TEST")=="1";
    public static readonly string Pipe="FrameRefine.v1."+WindowsIdentity.GetCurrent().User!.Value+(Isolated?".fixture":"");
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public static readonly string Folder=Environment.GetEnvironmentVariable("FR_TEST_DATA") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"FrameRefine");
    public static readonly string Prefs=Path.Combine(Folder,"settings.json");

    public static Options Load()
    {
        try {
            string text=File.ReadAllText(Prefs);
            var value=JsonSerializer.Deserialize<Options>(text,Json);
            // One switch used to control the preset and the frame rate together.
            if(value!=null && !text.Contains("\"showFps\"",StringComparison.Ordinal))
                value=value with{ShowFps=value.Indicator,FgIndicator=value.Indicator};
            // These choices are no longer offered.
            if(value?.Valid==true) return value with{FgEngine="builtin",OriginalSdr=false,Preset="detail",Mode=value.Mode=="experimental"?"aggressive":value.Mode};
        } catch(Exception e) when(e is IOException or JsonException or UnauthorizedAccessException) {}
        return new();
    }

    // Chrome transports length-prefixed UTF-8 over redirected standard handles.
    // The current-user pipe receives the same bounded frames.
    public static async Task<byte[]> ReadAsync(Stream stream, CancellationToken token)
    {
        byte[] size=new byte[4];
        await stream.ReadExactlyAsync(size,token);
        int length=BitConverter.ToInt32(size);
        if (length<=0 || length>16384) throw new InvalidDataException();
        var payload=new byte[length];
        await stream.ReadExactlyAsync(payload,token);
        return payload;
    }
    public static async Task WriteAsync(Stream stream,byte[] payload,CancellationToken token)
    {
        await stream.WriteAsync(BitConverter.GetBytes(payload.Length),token);
        await stream.WriteAsync(payload,token);
        await stream.FlushAsync(token);
    }

    public static async Task Relay(bool open)
    {
        using var pipe=new NamedPipeClientStream(".",Pipe,PipeDirection.InOut,PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly);
        byte[]? first=null;
        using var input=open?Stream.Null:Console.OpenStandardInput();
        try {
            await pipe.ConnectAsync(open?2000:300);
        } catch(TimeoutException) when(!open) {
            var quit=Path.Combine(Folder,"paused");
            if(File.Exists(quit)){
                // Only the extension popup's explicit Resume action may undo Quit.
                first=await ReadAsync(input,default);
                if(!first.AsSpan().SequenceEqual("{\"type\":\"resume\"}"u8))return;
            }
            Process.Start(new ProcessStartInfo(Environment.ProcessPath!,"--tray"){UseShellExecute=false,CreateNoWindow=true});
            await pipe.ConnectAsync(6000);
        }
        if(open){
            await WriteAsync(pipe,"{\"type\":\"open\"}"u8.ToArray(),default);
            await ReadAsync(pipe,default);
            return;
        }
        using var output=Console.OpenStandardOutput();
        while(true) {
            var payload=first ?? await ReadAsync(input,default);
            first=null;
            await WriteAsync(pipe,payload,default);
            var response=await ReadAsync(pipe,default);
            await WriteAsync(output,response,default);
        }
    }
}

sealed class Coordinator
{
    [DllImport("kernel32.dll")]
    static extern bool GetSystemPowerStatus(out PowerStatus status);
    [StructLayout(LayoutKind.Sequential)]
    struct PowerStatus {public byte Line,Battery,Percent,Saver; public uint Left,Full;}

    // Every start is paused, also with Windows, after an update and when the
    // extension opens the app. Scale or a shortcut begins, never the last session.
    public Options Settings {get;private set;}=Bridge.Load() with{Suspended=true};
    public bool Online {get;private set;}
    public bool Enabled => !Settings.Suspended && (Settings.Upscale || Settings.Frames!=1) && PowerAllowed;
    public bool PowerAllowed => Settings.Power=="always" || (Settings.Power=="ac" && Online);
    public event Action? Changed;
    public event Action? Show;
    public int Connections => clients.Count;
    public string? Error {get;private set;}
    private sealed record Report(double Score,Metrics? Stats,long At,IntPtr Window,double Reported,bool? Scaled,string Browser,long Used);
    // A video in a window nobody is using keeps playing as it is and leaves the
    // GPU to the game or app in front. Short visits elsewhere do not count.
    static bool InUse(Report r)=>Environment.TickCount64-r.Used<1200;
    public IntPtr VideoWindow => Local!=null?localWindow:clients.GetValueOrDefault(Winner)?.Window??IntPtr.Zero;
    IntPtr localWindow;
    public bool LsfgActive {get;private set;}
    public string LsfgStatus {get;private set;}="";
    public void SetLsfg(string status,bool active=false)
    {
        if(status==LsfgStatus && active==LsfgActive)return;
        LsfgStatus=status;LsfgActive=active;
        Changed?.Invoke();
    }
    private readonly Dictionary<Guid,Report> clients=new();
    Guid Winner => clients.Where(x=>x.Value.Score>0 && Environment.TickCount64-x.Value.At<3000)
        .OrderByDescending(x=>x.Value.Score).FirstOrDefault().Key;
    public Metrics? Local {get;private set;}
    // Scale resumes the same state that Shift + Alt + S pauses. Selected marks
    // a window picked with Scale or the capture shortcuts.
    public bool Selected {get;set;}
    public bool BrowserVideo => Winner!=Guid.Empty;
    public int ScaleCount {get;private set;}
    string scaleNotice="";
    public bool Scaling => Enabled && (Selected || Current!=null);
    public ScaleInfo Scale => new(Scaling,ScaleCount,scaleNotice,ScaleKey);
    // The shortcut that works. Another program can own Shift + Alt + S.
    public string ScaleKey {get;private set;}="Shift + Alt + S";
    public void Shortcut(string key)
    {
        if(ScaleKey==key)return;
        ScaleKey=key;
        Changed?.Invoke();
    }
    public event Action? ScalePressed;
    public void PressScale()=>ScalePressed?.Invoke();
    public void ScaleStatus(int count,string notice="")
    {
        ScaleCount=count;scaleNotice=notice;
        Changed?.Invoke();
    }
    public bool Resume()
    {
        bool none=!Settings.Upscale && Settings.Frames==1;
        if(none || Settings.Suspended)Save(Settings with{Upscale=Settings.Upscale || none,Suspended=false});
        return Enabled;
    }
    // The exact divider position while it is dragged. Settings keep whole percents.
    double? dragged;
    public double SplitAt => dragged is {} x && (int)Math.Round(x)==Settings.Split?x:Settings.Split;
    public event Action<double>? SplitMoved;
    public void DragSplit(double percent,bool done)
    {
        dragged=percent;
        if(done && (int)Math.Round(percent)!=Settings.Split)Save(Settings with{Split=(int)Math.Round(percent)});
        SplitMoved?.Invoke(percent);
    }
    public void Suspend(){if(!Settings.Suspended)Save(Settings with{Suspended=true});}
    public bool NativeCapture {get;set;}
    public PlayerTarget? NativeBrowser(){
        if(!Enabled || !Settings.Upscale || !Settings.NativeHdr || Settings.OriginalSdr ||
            !clients.TryGetValue(Winner,out var client) || client.Window==IntPtr.Zero ||
            // Paused as well: the enhanced still stays, as with every other video.
            client.Stats is not {State:"Original",Path:"Native HDR",Hdr:true,Fullscreen:true,Focused:true} ||
            client.Window!=PlayerBounds.FocusedBrowser())return null;
        var target=PlayerTarget.WindowTarget();
        if(target==null || !target.Hdr || client.Window!=target.Handle)return null;
        // Capture the entire presented picture, skipping letterbox bars. Work on the
        // decoded grid only when it fits the screen. Never halve native HDR.
        var dims=client.Stats.Source?.Split('×');
        if(dims?.Length!=2 || !int.TryParse(dims[0],out int sw) || !int.TryParse(dims[1],out int sh)
           || sw is <64 or >16384 || sh is <64 or >16384)return null;
        var rect=target.Video;
        double zoom=Math.Min((double)rect.Width/sw,(double)rect.Height/sh);
        // Nothing to enlarge and no frames to add: no capture at all.
        if(Settings.SaveNative && Settings.Frames==1 && zoom<=1.01)return null;
        int w=(int)Math.Round(sw*zoom), h=(int)Math.Round(sh*zoom);
        if(w<100 || h<64)return null;
        return target with{Name="Native HDR",NativeVideo=true, InputWidth=Math.Min(sw,w),InputHeight=Math.Min(sh,h),
            Video=new(rect.X+(rect.Width-w)/2,rect.Y+(rect.Height-h)/2,w,h)};
    }
    // When the extension cannot enhance a page, screen capture still may.
    // Protected video looks black to a capture, so leave that one alone.
    static bool Handles(Report r)=>r.Stats is not {State:"Unsupported"} || r.Stats.Reason=="Protected video";
    public bool BrowserPlaying => clients.TryGetValue(Winner,out var browser) && Handles(browser);
    // Whether the extension is on a video in this browser. A video in Brave
    // must not stop screen capture in Chrome. Unknown browsers count as this one.
    public bool ExtensionPlaying(string browser)=>clients.Values.Any(r=>r.Score>0 && Environment.TickCount64-r.At<3000 &&
        (r.Browser=="" || r.Browser==browser) && Handles(r));
    // The extension is connected in this browser and sees no video. It loses one
    // for a moment when a Short or a Reel is swiped, and for longer when it is
    // paused. Quiet is the time since it last had one.
    public bool ExtensionWaiting(string browser,out long quiet)
    {
        quiet=Environment.TickCount64-lastVideo;
        var own=clients.Values.Where(r=>Environment.TickCount64-r.At<3000 && (r.Browser=="" || r.Browser==browser)).ToList();
        return own.Count>0 && own.All(r=>r.Reported<=0);
    }
    long lastVideo=-60000;
    public string CaptureHint {get;set;}="";
    public Metrics? Current => Enabled?Local ?? clients.GetValueOrDefault(Winner)?.Stats:null;
    public void PlayerStatus(Metrics? metrics,IntPtr window=default)
    {
        localWindow=window;
        if(Local==metrics)return;
        Local=metrics;
        Changed?.Invoke();
    }
    readonly System.Windows.Threading.Dispatcher ui=System.Windows.Threading.Dispatcher.CurrentDispatcher;

    public Residual? Model {get;private set;}
    DateTime modelStamp;
    public void Power()
    {
        var stamp=File.GetLastWriteTimeUtc(Path.Combine(Bridge.Folder,"aggressive.json"));
        if(modelStamp!=stamp){modelStamp=stamp;Model=Residual.Load();}
        Online=GetSystemPowerStatus(out var state) && state.Line==1;
        Changed?.Invoke();
    }
    // Windows and the page can both report one press. The second would undo it.
    long lastPair=-1000;
    bool Again()
    {
        var now=Environment.TickCount64;
        if(now-lastPair<180)return true;
        lastPair=now;
        return false;
    }
    // Shift + Alt + S. Players decides, because it knows what is on screen.
    public event Action? PairPressed;
    public void PressPair(){if(!Again())PairPressed?.Invoke();}
    // The Pause and Resume button.
    public void TogglePair()
    {
        if(Again())return;
        var s=Settings;
        if(s.Upscale || s.Frames!=1)Save(s with{Suspended=!s.Suspended});
    }
    // While everything is paused, a shortcut starts its effect. The switches in
    // the window only change the setting then.
    public void Toggle(bool generation,bool shortcut=false)
    {
        var s=Settings;
        bool start=shortcut && s.Suspended;
        if(start)s=s with{Suspended=false};
        if(generation)s=s with{Frames=s.Frames==1?s.LastFrames:start?s.Frames:1};
        else s=s with{Upscale=start || !s.Upscale};
        Save(s);
    }
    internal void Change(string? field,JsonElement value)
    {
        var s=Settings;
        Save(field switch {
            "upscale"=>s with { Upscale=value.GetBoolean() },
            "mode"=>s with { Mode=value.GetString()!, Upscale=true },
            "architecture"=>s with { Architecture=value.GetString()! },
            "power"=>s with { Power=value.GetString()! },
            "frames"=>s with { Frames=value.GetInt32() },
            "fgEngine"=>s with { FgEngine=value.GetString()! },
            "nativeHdr"=>s with { NativeHdr=value.GetBoolean() },
            "saveNative"=>s with { SaveNative=value.GetBoolean() },
            "flowScale"=>s with { FlowScale=value.GetInt32() },
            "players"=>s with { Players=value.GetBoolean() },
            "captureApi"=>s with { CaptureApi=value.GetInt32() },
            "latency"=>s with { Latency=value.GetInt32() },
            "lsHdr"=>s with { LsHdr=value.GetBoolean() },
            "drawFps"=>s with { DrawFps=value.GetBoolean() },
            "dynamicFps"=>s with { DynamicFps=value.GetInt32() },
            "indicator"=>s with { Indicator=value.GetBoolean() },
            "fgIndicator"=>s with { FgIndicator=value.GetBoolean() },
            "autoUpdate"=>s with { AutoUpdate=value.GetBoolean() },
            "showFps"=>s with { ShowFps=value.GetBoolean() },
            "split"=>s with { Split=value.GetInt32() },
            "compare"=>s with { Compare=value.GetBoolean(), Split=value.GetBoolean() && s.Split is <15 or >85 ? 50 : s.Split },
            _=>s
        });
    }
    public void Save(Options settings)
    {
        if(!settings.Valid)return;
        if(settings.Mode=="experimental")settings=settings with{Mode="aggressive"};
        settings=settings with { LastFrames=settings.Frames!=1 ? settings.Frames :
            Settings.Frames!=1 ? Settings.Frames : Settings.LastFrames };
        try {
            Directory.CreateDirectory(Bridge.Folder);
            File.WriteAllText(Bridge.Prefs+".new",JsonSerializer.Serialize(settings,Bridge.Json));
            File.Move(Bridge.Prefs+".new",Bridge.Prefs,true);
            Settings=settings;
            Error=null;
        } catch(Exception e) when(e is IOException or UnauthorizedAccessException) {
            Error="Could not save settings";
        }
        Changed?.Invoke();
    }

    public async Task Listen(CancellationToken cancellation)
    {
        while(!cancellation.IsCancellationRequested){
            var server=new NamedPipeServerStream(Bridge.Pipe,PipeDirection.InOut,-1,
                PipeTransmissionMode.Byte,PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly);
            try {
                await server.WaitForConnectionAsync(cancellation).ConfigureAwait(false);
                _=Serve(server,cancellation);
            } catch(OperationCanceledException){server.Dispose();return;}
            catch(IOException){server.Dispose();await Task.Delay(250);}
        }
    }

    // The last connection state, for troubleshooting. No page or video names.
    long statusAt;
    public string CaptureStatus {get;set;}="";
    // Where frames go on the way from the capture to the display, once a second.
    // The latest timings, oldest first, so that a full screen session can still be
    // read after leaving it.
    readonly Queue<string> timings=new();
    string pipeline="";
    public string Pipeline {
        get=>pipeline;
        set{
            pipeline=value;
            if(value=="")return;
            timings.Enqueue(DateTime.Now.ToString("HH:mm:ss ")+value+" | "+Gpu.Speed());
            while(timings.Count>30)timings.Dequeue();
        }
    }
    // The latest changes of the browser picture, oldest first.
    public sealed record Step(string Time,string Picture,string Area,string Reason);
    readonly Queue<Step> history=new();
    Step? lastStep;
    public bool Note(string picture,string area,string reason)
    {
        if(lastStep?.Picture==picture && lastStep.Area==area && lastStep.Reason==reason)return false;
        history.Enqueue(lastStep=new(DateTime.Now.ToString("HH:mm:ss.fff"),picture,area,reason));
        while(history.Count>40)history.Dequeue();
        return true;
    }
    public bool Status()
    {
        if(Environment.TickCount64-statusAt<1000)return false;
        statusAt=Environment.TickCount64;
        try {
            File.WriteAllText(Path.Combine(Bridge.Folder,"browser-status.json"),JsonSerializer.Serialize(new{
                time=DateTime.Now.ToString("HH:mm:ss"),gpu=Gpu.Speed(),capture=CaptureStatus,pipeline=Pipeline,app=typeof(Coordinator).Assembly.GetName().Version?.ToString(3),
                Enabled,Settings.Suspended,Settings.Power,Online,browsers=clients.Values.Select(r=>new{
                    r.Browser,r.Score,r.Reported,inUse=InUse(r),r.Scaled,window=r.Window!=IntPtr.Zero,age=Environment.TickCount64-r.At,
                    r.Stats?.State,r.Stats?.Reason,r.Stats?.Client,r.Stats?.Source,r.Stats?.Output,r.Stats?.Viewport,r.Stats?.Mode,r.Stats?.Path,r.Stats?.Fps,r.Stats?.Rendered,r.Stats?.Ms,r.Stats?.Refresh,r.Stats?.Timing}),
                history,timings
            },Bridge.Json));
            return true;
        }catch(Exception e) when(e is IOException or UnauthorizedAccessException){return false;}
    }

    [DllImport("kernel32.dll")] static extern bool GetNamedPipeClientProcessId(IntPtr pipe,out uint process);
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr process,int kind,[Out]IntPtr[] info,int size,IntPtr length);
    // The browser starts the messaging host, sometimes through cmd.exe.
    static string BrowserOf(NamedPipeServerStream pipe)
    {
        try {
            if(!GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(),out uint pid))return "";
            var info=new IntPtr[6];
            for(int i=0;i<4 && pid!=0;i++){
                using var process=Process.GetProcessById((int)pid);
                string name=process.ProcessName.ToLowerInvariant();
                if(PlayerTarget.KnownBrowser(name))return name;
                if(NtQueryInformationProcess(process.Handle,0,info,6*IntPtr.Size,IntPtr.Zero)!=0)break;
                pid=(uint)info[5];
            }
        }catch(Exception e) when(e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception){}
        return "";
    }

    async Task Serve(NamedPipeServerStream server,CancellationToken token)
    {
        using var pipe=server;
        var id=Guid.NewGuid();
        var probe=new DisplayProbe();
        string browser=BrowserOf(server);
        DisplayInfo? display=null;
        long woke=0;
        int wake=0;
        try {
            while(!token.IsCancellationRequested) {
                var payload=await Bridge.ReadAsync(pipe,token).ConfigureAwait(false);
                var message=JsonSerializer.Deserialize<Message>(payload,Bridge.Json) ?? throw new InvalidDataException();
                var state=await ui.InvokeAsync(()=>{
                    if(message.Type=="open")Show?.Invoke();
                    if(message.Type=="settings" && message.Settings!=null)Save(message.Settings);
                    bool key=message.Field=="shortcut";
                    if(message.Type=="togglePair"){if(key)PressPair();else TogglePair();}
                    if(message.Type=="scale")PressScale();
                    if(message.Type=="toggleUpscale" || message.Type=="toggleFG")Toggle(message.Type=="toggleFG",key);
                    if(message.Type=="change"){
                        try {Change(message.Field,message.Value);}
                        catch(Exception e) when(e is InvalidOperationException or FormatException){}
                    }
                    if(message.Type=="report"){
                        double score=message.Score;
                        IntPtr window=IntPtr.Zero;
                        bool shortcut=message.Bounds?.Shortcut==true;
                        if((Enabled || shortcut) && score>0){
                            if(message.Bounds?.Visible(out window)==false)score=0;
                            if(window==IntPtr.Zero && message.Bounds!=null && (shortcut || message.Stats is {Fullscreen:true,Focused:true}))
                                window=PlayerBounds.FocusedBrowser();
                            display=probe.Read(window);
                        }
                        long used=score<=0 || !clients.TryGetValue(id,out var before) || PlayerTarget.InUse(window,browser)?Environment.TickCount64:before.Used;
                        if(message.Score>0)lastVideo=Environment.TickCount64;
                        clients[id]=new(score,message.Stats,Environment.TickCount64,window,message.Score,message.Scaled,browser,used);
                        // Extension 1.9.0 waits for a request per tab. A browser can
                        // keep it in memory after an update, so ask on its behalf.
                        if(message.Scaled==false && message.Score>0 && Enabled && Environment.TickCount64-woke>1500){
                            woke=Environment.TickCount64;wake++;
                        }
                        Status();
                        Changed?.Invoke();
                    }
                    return new State(Settings,Online,Enabled,(NativeCapture || Local?.State is not ("Active" or "Paused")) && Winner==id && InUse(clients[id]),Current,Model,display,LsfgActive && (message.Type!="report" || Winner==id && Local==null),LsfgStatus,Scale,wake,wake>0);
                });
                await Bridge.WriteAsync(pipe,JsonSerializer.SerializeToUtf8Bytes(state,Bridge.Json),token).ConfigureAwait(false);
            }
        } catch(Exception e) when(e is IOException or JsonException or InvalidDataException or OperationCanceledException or ObjectDisposedException) {}
        finally {
            if(!ui.HasShutdownStarted)await ui.InvokeAsync(()=>{clients.Remove(id);Changed?.Invoke();});
        }
    }
}

static class Gpu
{
    [StructLayout(LayoutKind.Sequential)]
    struct Memory {public ulong Total,Free,Used;}
    [StructLayout(LayoutKind.Sequential)]
    struct Usage {public uint Core,Memory;}
    [DllImport("nvml.dll")] static extern int nvmlInit_v2();
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetHandleByIndex_v2(uint index,out IntPtr handle);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetMemoryInfo(IntPtr handle,out Memory info);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetUtilizationRates(IntPtr handle,out Usage usage);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetPowerUsage(IntPtr handle,out uint watts);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetArchitecture(IntPtr handle,out uint architecture);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetClockInfo(IntPtr handle,int type,out uint mhz);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetMaxClockInfo(IntPtr handle,int type,out uint mhz);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetTemperature(IntPtr handle,int sensor,out uint degrees);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetEnforcedPowerLimit(IntPtr handle,out uint watts);
    [DllImport("nvml.dll")] static extern int nvmlDeviceGetCurrentClocksThrottleReasons(IntPtr handle,out ulong reasons);
    // How fast the card runs right now, and what holds it back. Only read, for
    // browser-status.json: a laptop can halve its speed without any other sign.
    public static string Speed()
    {
        string load=Read();
        if(unavailable)return load;
        try{
            var items=new List<string>{load};
            if(nvmlDeviceGetClockInfo(handle,0,out uint now)==0 && nvmlDeviceGetMaxClockInfo(handle,0,out uint top)==0)items.Add($"core {now} of {top} MHz");
            if(nvmlDeviceGetClockInfo(handle,2,out now)==0 && nvmlDeviceGetMaxClockInfo(handle,2,out top)==0)items.Add($"memory {now} of {top} MHz");
            if(nvmlDeviceGetTemperature(handle,0,out uint degrees)==0)items.Add(degrees+" C");
            if(nvmlDeviceGetEnforcedPowerLimit(handle,out uint limit)==0)items.Add($"limit {limit/1000.0:F0} W");
            if(nvmlDeviceGetCurrentClocksThrottleReasons(handle,out ulong why)==0){
                var names=new (ulong Bit,string Name)[]{(1,"idle"),(2,"set clocks"),(4,"power limit"),(8,"hardware slowdown"),(0x20,"warm"),(0x40,"hot"),(0x80,"power brake"),(0x100,"display clocks")};
                var held=names.Where(n=>(why&n.Bit)!=0).Select(n=>n.Name).ToArray();
                items.Add(held.Length>0?"held back by: "+string.Join(", ",held):"not held back");
            }
            return string.Join("  ·  ",items);
        }catch(Exception e) when(e is DllNotFoundException or EntryPointNotFoundException){return load;}
    }
    // 2: AI cores that know FP8 (RTX 40, RTX 50), 1: 16 bits (RTX 20, RTX 30), 0: none.
    public static int Cores()
    {
        Read();
        try{return !unavailable && nvmlDeviceGetArchitecture(handle,out uint a)==0 && a<100?a>=8?2:a>=6?1:0:0;}
        catch(Exception e) when(e is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException){return 0;}
    }
    static IntPtr handle;
    static bool unavailable;
    public static string Read()
    {
        if(unavailable)return "Unavailable";
        try {
            if(handle==IntPtr.Zero && (nvmlInit_v2()!=0 || nvmlDeviceGetHandleByIndex_v2(0,out handle)!=0)){
                unavailable=true;return "Unavailable";
            }
            var items=new List<string>();
            if(nvmlDeviceGetUtilizationRates(handle,out var usage)==0)items.Add(usage.Core+"%");
            if(nvmlDeviceGetMemoryInfo(handle,out var mem)==0)items.Add($"{mem.Used/1073741824.0:F1} GB");
            if(nvmlDeviceGetPowerUsage(handle,out uint power)==0)items.Add($"{power/1000.0:F0} W");
            return items.Count>0?string.Join("  ·  ",items):"Unavailable";
        } catch(Exception e) when(e is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException){
            unavailable=true;return "Unavailable";
        }
    }
}
