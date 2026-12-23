using System;
using System.Windows;
using System.IO;
using System.Threading;
using Microsoft.Win32;
using System.Windows.Threading;

namespace FrameRefine;
static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        if(args.Length==1 && args[0]=="--lsfg-worker"){LsfgNative.Run();return;}
        if(args.Length==2 && args[0]=="--locate-video"){LocateTest.Run(args[1]);return;}
        if(args.Length==2 && args[0]=="--pack-test"){LocateTest.Pack(args[1]);return;}
        if(args.Length is 2 or 3 && args[0]=="--ai-test"){AiTest.Run(args[1],args.Length==3?args[2]:null);return;}
        if(args.Length==1 && args[0]=="--ai-engine"){AiWorker.Run();return;}
        if(args.Length>0 && args[0]==Bridge.Extension){
            try {Bridge.Relay(false).GetAwaiter().GetResult();}
            catch(Exception e) when(e is IOException or TimeoutException or InvalidDataException or UnauthorizedAccessException){}
            return;
        }
        using var single=new Mutex(true,@"Local\"+Bridge.Pipe,out var owner);
        if(!owner){
            if(!Array.Exists(args,x=>x=="--tray"))
                try{Bridge.Relay(true).GetAwaiter().GetResult();} catch(IOException){} catch(TimeoutException){}
            return;
        }

        Directory.CreateDirectory(Bridge.Folder);
        string paused=Path.Combine(Bridge.Folder,"paused");
        File.Delete(paused);
        var app=new Application {ShutdownMode=ShutdownMode.OnExplicitShutdown};
        var coordinator=new Coordinator();
        using var cancel=new CancellationTokenSource();
        _=coordinator.Listen(cancel.Token);
        var main=new Dashboard(coordinator);
        coordinator.Show+=main.Reveal;
        void OnPower(object? sender, PowerModeChangedEventArgs e)=>app.Dispatcher.BeginInvoke(coordinator.Power);
        SystemEvents.PowerModeChanged+=OnPower;
        coordinator.Power();
        using var players=new Players(coordinator);
        using var lsfg=new LsfgController(coordinator);
        using var updater=new Updater(coordinator,()=>main.Working || main.IsVisible && main.WindowState!=WindowState.Minimized,()=>app.Shutdown());
        main.Track(updater);
        using var tray=new System.Windows.Forms.NotifyIcon {
            Text="FrameRefine AI Upscaler",Visible=true,
            Icon=System.Drawing.Icon.ExtractAssociatedIcon(Environment.ProcessPath!),
            ContextMenuStrip=new System.Windows.Forms.ContextMenuStrip()
        };
        tray.MouseClick+=(_,e)=>{if(e.Button==System.Windows.Forms.MouseButtons.Left)main.Reveal();};
        tray.ContextMenuStrip.Items.Add("Open FrameRefine",null,(_,_)=>main.Reveal());
        tray.ContextMenuStrip.Items.Add("Disable enhancement",null,(_,_)=>coordinator.Save(coordinator.Settings with {Power="off"}));
        tray.ContextMenuStrip.Items.Add("Pause all enhancement and quit",null,(_,_)=>{
            File.WriteAllText(paused,"Launch FrameRefine to resume.");
            app.Shutdown();
        });
        var timer=new DispatcherTimer {Interval=TimeSpan.FromSeconds(2)};
        timer.Tick+=(_,_)=>{coordinator.Power();main.UpdateGpu();};
        timer.Start();
        if(args.Length==2 && args[0]=="--preview")main.PreviewFile=args[1];
        if(!Array.Exists(args,x=>x=="--tray"))main.Reveal();
        app.Run();
        cancel.Cancel();
        SystemEvents.PowerModeChanged-=OnPower;
    }
}
