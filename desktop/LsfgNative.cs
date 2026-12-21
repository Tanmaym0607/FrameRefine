using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Threading;

namespace FrameRefine;

record FlowSession(long Window,int Frames,int Target,int Flow,bool DrawFps,bool Hdr,int Capture,int Latency);

// ABI of the user's installed Lossless Scaling 3.3.0 x64. Never load a different
// build through this interface. The optional engine stays in its Steam folder.
static class LsfgNative
{
    internal const string Folder=@"C:\Program Files (x86)\Steam\steamapps\common\Lossless Scaling";
    const string Library=Folder+@"\Lossless.dll";
    const string Digest="91BF76C28891DE37B93EBF34C21B4F195DA518A0A6F69E9F5DD642E04BB0D540";
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    delegate void Listener(int status,IntPtr window,int iw,int ih,int ow,int oh,bool resized,float scale,int error);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl,ExactSpelling=true)]
    static extern bool Init(Listener callback);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl,ExactSpelling=true)]
    static extern void UnInit();
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl,ExactSpelling=true)]
    static extern bool Activate(IntPtr hwnd);
    [DllImport(Library,CallingConvention=CallingConvention.Cdecl,ExactSpelling=true)]
    static extern void ApplySettings(int mode,int fit,int type,int subtype,float factor,bool resize,int sharpness,bool vrs,
        int generation,int size,int generationMode,float multiplier,float target,int flowScale,
        bool clip,bool sensitivity,bool hide,bool scaleCursor,int sync,int latency,bool gsync,bool hdr,
        int capture,int queue,bool drawFps,int gpu,int display,int left,int top,int right,int bottom,bool multi,int setup);
    [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
    static readonly Listener Report=(status,hw,iw,ih,ow,oh,resized,scale,error)=>{
        try { Console.WriteLine($"LS:{status}:{error}:{iw}x{ih}:{ow}x{oh}"); }
        catch(IOException){}
    };
    // Run only in an isolated process. A closed parent pipe ends capture.
    internal static void Run()
    {
        if(!Console.IsInputRedirected || !Console.IsOutputRedirected)return;
        try {
            var s=JsonSerializer.Deserialize<FlowSession>(Console.ReadLine()??"");
            if(s==null || s.Window==0 || GetForegroundWindow()!=(IntPtr)s.Window ||
                s.Frames is not (0 or >=2 and <=6) || s.Flow is <25 or >100 ||
                s.Target is <1 or >1000 || s.Capture is <0 or >1 || s.Latency is <1 or >3){
                Console.WriteLine("Invalid session or player lost focus");return;
            }
            if(!File.Exists(Library)){Console.WriteLine("Lossless Scaling missing");return;}
            using var file=File.OpenRead(Library);
            if(Convert.ToHexString(SHA256.HashData(file))!=Digest){
                Console.WriteLine("Unsupported Lossless Scaling build");return;
            }
            if(Process.GetProcessesByName("LosslessScaling").Length!=0){
                Console.WriteLine("Exit Lossless Scaling first");return;
            }
            var dispatcher=Dispatcher.CurrentDispatcher;
            var watchdog=Task.Run(()=>{
                try {Console.ReadLine();} catch(IOException){}
                dispatcher.BeginInvokeShutdown(DispatcherPriority.Send);
            });
            Console.WriteLine("Initializing LSFG");
            bool ready=Init(Report);
            if(!ready){Console.WriteLine("LSFG initialization failed");return;}
            try {
                // Scaling off, LSFG 4 balanced, default sync, VRR, queue 1,
                // auto GPU/display. Cursor capture and input resizing are off.
                ApplySettings(0,0,0,0,1.5f,false,5,true,1,0,s.Frames==0?1:0,s.Frames==0?2:s.Frames,
                    s.Target,s.Flow,false,false,false,false,1,s.Latency,true,s.Hdr,s.Capture,1,s.DrawFps,
                    0,0,0,0,0,0,false,0);
                if(watchdog.IsCompleted || GetForegroundWindow()!=(IntPtr)s.Window)return;
                Console.WriteLine("Starting LSFG");
                if(!Activate((IntPtr)s.Window)){Console.WriteLine("LSFG activation refused");return;}
                Dispatcher.Run();
            } finally { UnInit(); }
        } catch(Exception ex){Console.WriteLine("LSFG failed · "+ex.GetType().Name);}
    }
}
