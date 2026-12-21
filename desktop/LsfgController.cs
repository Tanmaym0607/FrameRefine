using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Threading;

namespace FrameRefine;

// One worker per uninterrupted fullscreen session. Only a verified foreground
// player can start it. Never launch the Steam UI or change a global profile.
sealed class LsfgController : IDisposable
{
    readonly Coordinator owner;
    readonly DispatcherTimer timer=new(){Interval=TimeSpan.FromMilliseconds(180)};
    FlowSession? requested;
    Process? child;
    long since;
    bool attempted,stopping;
    public LsfgController(Coordinator coordinator)
    {
        owner=coordinator;
        timer.Tick+=Check;
        timer.Start();
    }
    // DEVMODEW's dmDisplayFrequency field in the current Windows display mode.
    [StructLayout(LayoutKind.Explicit,Size=220)]
    struct DisplayMode {
        [FieldOffset(68)] public ushort Size;
        [FieldOffset(184)] public uint Hz;
    }
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]
    static extern bool EnumDisplaySettings(string device,int mode,ref DisplayMode info);
    static int AutoTarget(IntPtr hwnd){
        var info=new DisplayMode{Size=220};
        string name=System.Windows.Forms.Screen.FromHandle(hwnd).DeviceName;
        return EnumDisplaySettings(name,-1,ref info) && info.Hz is >=20 and <=1000?(int)info.Hz:165;
    }
    void Check(object? sender,EventArgs e)
    {
        var s=owner.Settings;
        var m=owner.Current;
        var hwnd=owner.VideoWindow;
        bool enabled=owner.Enabled && s.FgEngine=="lsfg" && s.Frames!=1;
        // Browser surfaces already interpolate before composition. Starting a second
        // capture worker there can replace the whole display with a black swap chain.
        bool browser=owner.Local==null || owner.NativeCapture || PlayerTarget.BrowserWindow(hwnd);
        var next=enabled && !browser && m is {Fullscreen:true,State:"Active" or "External"} &&
            hwnd!=IntPtr.Zero && hwnd==LsfgNative.GetForegroundWindow()
            ? new FlowSession(hwnd.ToInt64(),s.Frames,s.DynamicFps,
                s.FlowScale,s.Indicator,s.LsHdr && m.Hdr,s.CaptureApi,s.Latency) : null;
        if(next!=requested){
            requested=next;
            since=Environment.TickCount64;
            attempted=false;
            StopWorker();
        }
        if(next==null){
            owner.SetLsfg(!enabled?"":browser && m!=null ?
                (m.Interpolating?"FrameRefine · browser interpolation active":"FrameRefine · waiting for browser frames"):
                m?.State=="Paused"?"LSFG on standby while paused":m?.State=="Original"?"Original playback · LSFG paused":
                m?.Fullscreen==true ? (hwnd==IntPtr.Zero?"LSFG · browser window unavailable":"LSFG · waiting for focus") :
                "LSFG ready · play a focused fullscreen video");
            return;
        }
        if(stopping || Environment.TickCount64-since<550)return;
        if(child!=null){
            if(!owner.LsfgActive && Environment.TickCount64-since>10000){
                StopWorker();
                owner.SetLsfg("LSFG timed out · toggle FG to retry");
            }
            return;
        }
        if(attempted)return;
        attempted=true;
        since=Environment.TickCount64;
        owner.SetLsfg("Starting LSFG 4.0…");
        _=Start(next);
    }
    async Task Start(FlowSession session)
    {
        if(!Directory.Exists(LsfgNative.Folder)){owner.SetLsfg("Lossless Scaling missing");return;}
        using var process=new Process{StartInfo=new ProcessStartInfo(Environment.ProcessPath!,"--lsfg-worker"){
            WorkingDirectory=LsfgNative.Folder,UseShellExecute=false,RedirectStandardOutput=true,
            RedirectStandardInput=true,CreateNoWindow=true}};
        string reason="LSFG stopped · toggle FG to retry";
        try {
            process.Start();
            child=process;
            process.StandardInput.WriteLine(JsonSerializer.Serialize(session.Target==0?session with{ Target=AutoTarget((IntPtr)session.Window) }:session));
            while(await process.StandardOutput.ReadLineAsync() is string line){
                if(child!=process)continue;
                var parts=line.Split(':');
                if(parts.Length==5 && parts[0]=="LS"){
                    if(parts[2]!="0"){
                        reason="LSFG error "+parts[2];
                        StopWorker();owner.SetLsfg(reason);continue;
                    }
                    bool on=parts[1]=="2";
                    owner.SetLsfg(on?"LSFG 4.0 active · "+parts[4]:"Waiting for LSFG",on);
                }else if(line.Length is >0 and <96){
                    reason=line;
                    owner.SetLsfg(line);
                }
            }
            await process.WaitForExitAsync();
            if(process.ExitCode!=0)reason="LSFG exited · "+process.ExitCode;
        }catch(Exception ex) when(ex is IOException or Win32Exception or InvalidOperationException){
            reason="LSFG worker unavailable";
            if(child==process){
                StopWorker();
                try{await process.WaitForExitAsync();}catch(InvalidOperationException){}
            }
            owner.SetLsfg(reason);
        }finally{
            if(child==process){child=null;owner.SetLsfg(reason);}
            if(stopping)stopping=false;
        }
    }
    void StopWorker()
    {
        if(child is not {} p)return;
        child=null;stopping=true;
        owner.SetLsfg("");
        try { p.StandardInput.Close(); } catch(IOException){}
        _=Task.Run(()=>{
            try { if(!p.WaitForExit(2500))p.Kill(); }
            catch(Exception ex) when(ex is InvalidOperationException or Win32Exception){}
        });
    }
    public void Dispose(){timer.Stop();StopWorker();}
}
