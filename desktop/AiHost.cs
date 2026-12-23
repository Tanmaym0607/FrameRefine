using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace FrameRefine;

// Between the page and the engine process. Pictures go through two blocks of
// memory that the page, this process and the engine all see, so that a frame
// of 33 MB is never copied on the way. Everything here runs on the window's thread.
sealed class AiHost : IDisposable
{
    readonly CoreWebView2Environment environment;
    readonly CoreWebView2 page;
    readonly Dispatcher window=Dispatcher.CurrentDispatcher;
    readonly DispatcherTimer idle=new(){Interval=TimeSpan.FromSeconds(90)};
    CoreWebView2SharedBuffer? input,output;
    Process? engine;
    bool installing;

    [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(nint from,nint handle,nint to,out nint made,uint access,bool inherit,uint options);
    [DllImport("kernel32.dll")] static extern nint GetCurrentProcess();

    public AiHost(CoreWebView2Environment environment,CoreWebView2 page)
    {
        this.environment=environment;this.page=page;
        // Gives the graphics memory back to games and videos.
        idle.Tick+=(_,_)=>{Close();Say(new{state="closed"});};
    }
    void Say(object ai)=>page.PostWebMessageAsJson(JsonSerializer.Serialize(new{ai},Bridge.Json));

    public async Task Handle(JsonElement order)
    {
        string cmd=order.GetProperty("cmd").GetString()??"";
        try{
            switch(cmd){
                case "state":Say(new{state="state",card=Gpu.Cores()>0,fp8=Gpu.Cores()>1,installed=AiPackage.Installed});break;
                case "install":
                    if(installing)break;
                    installing=true;
                    try{
                        await AiPackage.Install(percent=>window.BeginInvoke(()=>Say(new{state="installing",percent})));
                        Say(new{state="installed"});
                    }finally{installing=false;}
                    break;
                case "open":Open(order);break;
                case "frame":idle.Stop();Send(new{cmd});break;
                case "stop":Send(new{cmd});break;
                case "close":Close();break;
            }
        }catch(Exception e){Say(new{state="failed",text=e.Message});}
    }

    void Open(JsonElement order)
    {
        Close();
        int width=order.GetProperty("width").GetInt32(),height=order.GetProperty("height").GetInt32(),passes=order.GetProperty("passes").GetInt32();
        if(width is <1 or >8192 || height is <1 or >8192 || passes is not (1 or 2))throw new ArgumentException("Wrong picture size.");
        long small=4L*width*height,large=small*(passes==1?4:16);
        input=environment.CreateSharedBuffer((ulong)small);output=environment.CreateSharedBuffer((ulong)large);
        var start=new ProcessStartInfo(Environment.ProcessPath!){UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true};
        start.ArgumentList.Add("--ai-engine");
        var made=Process.Start(start)!;
        engine=made;
        made.EnableRaisingEvents=true;
        made.Exited+=(_,_)=>window.BeginInvoke(()=>{
            if(engine!=made)return;
            Close();Say(new{state="failed",text="The AI engine stopped."});
        });
        made.OutputDataReceived+=(_,e)=>{if(e.Data!=null)window.BeginInvoke(()=>{
            if(engine!=made)return;
            if(e.Data.Contains("\"state\":\"done\"",StringComparison.Ordinal) || e.Data.Contains("\"state\":\"ready\"",StringComparison.Ordinal)){idle.Stop();idle.Start();}
            page.PostWebMessageAsJson("{\"ai\":"+e.Data+"}");
        });};
        made.BeginOutputReadLine();
        page.PostSharedBufferToScript(input,CoreWebView2SharedBufferAccess.ReadWrite,"{\"ai\":\"input\"}");
        page.PostSharedBufferToScript(output,CoreWebView2SharedBufferAccess.ReadOnly,"{\"ai\":\"output\"}");
        Send(new{cmd="open",model=Path.Combine(Bridge.Folder,"transformer","max.frt"),cache=Path.Combine(AiPackage.Folder,"cache"),
            input=Give(made,input),inputSize=small,output=Give(made,output),outputSize=large,width,height,passes,
            any=order.TryGetProperty("any",out var any) && any.GetBoolean(),fp8=Gpu.Cores()>1});
    }
    // The same memory, as a handle that is valid in the other process.
    static string Give(Process to,CoreWebView2SharedBuffer buffer)
    {
        if(!DuplicateHandle(GetCurrentProcess(),buffer.FileMappingHandle.DangerousGetHandle(),to.Handle,out nint made,0,false,2))
            throw new InvalidOperationException("The memory cannot be shared.");
        return "h:"+made;
    }
    void Send(object order)
    {
        if(engine==null)throw new InvalidOperationException("The AI engine is not running.");
        engine.StandardInput.WriteLine(JsonSerializer.Serialize(order,Bridge.Json));
        engine.StandardInput.Flush();
    }
    void Close()
    {
        idle.Stop();
        var old=engine;engine=null;
        if(old!=null){
            try{old.Kill();}catch(Exception e) when(e is InvalidOperationException or System.ComponentModel.Win32Exception){}
            old.Dispose();
        }
        input?.Dispose();output?.Dispose();input=output=null;
    }
    public void Dispose()=>Close();
}
