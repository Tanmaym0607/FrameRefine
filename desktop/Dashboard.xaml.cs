using System;
using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Input;
using System.Windows.Shell;
using System.Windows.Automation;
using System.Windows.Media.Imaging;
using System.Text.Json;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace FrameRefine;

public partial class Dashboard: Window
{
    readonly Coordinator owner;
    static readonly string Base=AppContext.BaseDirectory;
    const string Domain="dashboard.framerefine.local";
    const string Page="https://"+Domain+"/dashboard.html";
    WebView2? view;
    bool ready;
    AiHost? ai;
    string gpu="—",last="";
    internal string? PreviewFile;
    internal bool Working {get;private set;}
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern uint SetThreadExecutionState(uint state);
    internal Updater? Updates;
    internal void Track(Updater updater){Updates=updater;updater.Changed+=Refresh;}
    internal Dashboard(Coordinator coordinator)
    {
        InitializeComponent();
        owner=coordinator;
        Height=Math.Min(Height,SystemParameters.WorkArea.Height);
        Width=Math.Min(Width,SystemParameters.WorkArea.Width);
        StateChanged+=(_,_)=>{
            if(WindowState==WindowState.Minimized)return;
            lastState=WindowState;
            bool maximized=WindowState==WindowState.Maximized;
            SizeButton.Content=maximized?"\uE923":"\uE922";
            SizeButton.ToolTip=maximized?"Restore":"Maximize";
            AutomationProperties.SetName(SizeButton,SizeButton.ToolTip.ToString());
        };
        PreviewKeyDown+=(_,e)=>{
            if(Keyboard.Modifiers!=ModifierKeys.None)return;
            if(e.Key!=Key.F11 && !(fullScreen && e.Key==Key.Escape))return;
            e.Handled=true;
            if(!e.IsRepeat)SetFullScreen(!fullScreen);
        };
        var logo=Path.Combine(Base,"extension","128.png");
        if(File.Exists(logo))Logo.Source=new BitmapImage(new Uri(logo));
        owner.Changed+=Refresh;
        Closing+=(_,e)=>{
            if(!Application.Current.Dispatcher.HasShutdownStarted){e.Cancel=true;Hide();}
            else{ai?.Dispose();view?.Dispose();}
        };
    }
    public async void Reveal()
    {
        Show();
        if(WindowState==WindowState.Minimized)WindowState=lastState;
        Activate();
        if(view!=null){Refresh();return;}
        try{
            view=new WebView2{DefaultBackgroundColor=System.Drawing.Color.FromArgb(21,22,25)};
            PanelHost.Children.Add(view);
            var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(Bridge.Folder,"Dashboard"));
            await view.EnsureCoreWebView2Async(env);
            var core=view.CoreWebView2;
            core.Settings.AreBrowserAcceleratorKeysEnabled=false;
            core.Settings.AreDevToolsEnabled=false;
            core.Settings.AreDefaultContextMenusEnabled=false;
            core.Settings.AreHostObjectsAllowed=false;
            core.Settings.IsZoomControlEnabled=false;
            core.SetVirtualHostNameToFolderMapping(Domain,Path.Combine(Base,"extension"),CoreWebView2HostResourceAccessKind.Deny);
            // Trained transformers. The page only reads them.
            string models=Path.Combine(Bridge.Folder,"transformer");
            Directory.CreateDirectory(models);
            core.SetVirtualHostNameToFolderMapping("models.framerefine.local",models,CoreWebView2HostResourceAccessKind.Allow);
            core.NavigationStarting+=(_,e)=>{e.Cancel=e.Uri!=Page;ready=false;};
            core.NewWindowRequested+=(_,e)=>e.Handled=true;
            core.DownloadStarting+=(_,e)=>{
                if(!e.DownloadOperation.Uri.StartsWith("blob:https://"+Domain+"/",StringComparison.Ordinal)){
                    e.Cancel=true;return;
                }
                var save=new Microsoft.Win32.SaveFileDialog{Title="Save picture",Filter="PNG image|*.png",
                    FileName=Path.GetFileName(e.ResultFilePath),DefaultExt=".png",OverwritePrompt=true};
                if(save.ShowDialog(this)==true && Path.GetExtension(save.FileName).Equals(".png",StringComparison.OrdinalIgnoreCase)){
                    e.ResultFilePath=save.FileName;e.Handled=true;
                }else e.Cancel=true;
            };
            core.WebMessageReceived+=Receive;
            ai=new AiHost(env,core);
            core.Navigate(Page);
        }catch(Exception ex){Notice.Text=ex.Message;if(view!=null)PanelHost.Children.Remove(view);view?.Dispose();view=null;}
    }
    async void Receive(object? sender,CoreWebView2WebMessageReceivedEventArgs e)
    {
        if(e.Source!=Page)return;
        try{
            var m=JsonSerializer.Deserialize<Message>(e.WebMessageAsJson,Bridge.Json);
            switch(m?.Type){
                case "ready":
                    ready=true;last="";Refresh();
                    if(PreviewFile!=null){
                        await Task.Delay(450);
                        using var output=File.Create(PreviewFile);
                        await view!.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,output);
                        Application.Current.Shutdown();
                    }
                    break;
                case "change":owner.Change(m.Field,m.Value);break;
                case "startup":ToggleStartup(m.Value.GetBoolean());Refresh();break;
                case "folder":Open("extension");break;
                case "scale":owner.PressScale();break;
                case "update":
                    if(UpdateReady)Process.Start(new ProcessStartInfo(UpdateFile){UseShellExecute=true,WindowStyle=ProcessWindowStyle.Minimized});
                    else Updates?.Install();
                    break;
                case "checkUpdate":if(Updates!=null)await Updates.Check(true);break;
                // A file is being converted. Keep the PC awake and do not update meanwhile.
                case "working":Working=m.Value.GetBoolean();SetThreadExecutionState(Working?0x80000001:0x80000000);break;
                case "ai":if(ai!=null)await ai.Handle(m.Value);break;
                case "togglePair":owner.TogglePair();break;
                case "toggleFG":owner.Toggle(true);break;
                case "toggleUpscale":owner.Toggle(false);break;
            }
        }catch(Exception ex){MessageBox.Show(this,ex.Message,"FrameRefine");}
    }
    public void UpdateGpu()
    {
        if(!IsVisible)return;
        gpu=owner.Current?.State=="Active"?Gpu.Read():"—";
        Refresh();
    }
    static readonly string UpdateFile=Path.Combine(Base,"Finish-Update.cmd");
    static bool UpdateReady=>File.Exists(Path.Combine(Base,"FrameRefine.dll.new")) && File.Exists(UpdateFile);
    void Refresh()
    {
        if(!ready || !IsVisible || view?.CoreWebView2==null)return;
        string data=JsonSerializer.Serialize(new{owner.Settings,owner.Online,owner.Enabled,owner.PowerAllowed,
            stats=owner.Current,owner.LsfgActive,owner.LsfgStatus,owner.CaptureHint,owner.Error,
            startup=File.Exists(StartupPath),owner.Connections,owner.Scale,updateReady=UpdateReady || Updates?.State.State=="ready",update=Updates?.State,gpu,residual=owner.Model},Bridge.Json);
        if(last==data)return;
        view.CoreWebView2.PostWebMessageAsJson(data);
        last=data;
    }
    static readonly string StartupPath=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),"FrameRefine.lnk");
    void ToggleStartup(bool enabled)
    {
        try {
            string exe=Environment.ProcessPath!;
            dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell")!)!;
            dynamic link=shell.CreateShortcut(StartupPath);
            if(File.Exists(StartupPath) && !string.Equals((string)link.TargetPath,exe,StringComparison.OrdinalIgnoreCase))
                throw new IOException("This shortcut belongs to another application.");
            if(enabled){
                link.TargetPath=exe;
                link.WorkingDirectory=AppContext.BaseDirectory;
                link.Arguments="--tray";
                link.Save();
            }else File.Delete(StartupPath);
        }catch(Exception ex){
            MessageBox.Show("Could not update startup. "+ex.Message,"FrameRefine");
        }
        last="";
    }
    bool fullScreen;
    WindowState lastState, beforeFullScreen;
    WindowChrome? chrome;

    void ToggleSize(object sender,RoutedEventArgs e)
    {
        WindowState=WindowState==WindowState.Maximized?WindowState.Normal:WindowState.Maximized;
    }
    void ToggleFull(object sender,RoutedEventArgs e)=>SetFullScreen(!fullScreen);

    void SetFullScreen(bool enter)
    {
        if(fullScreen==enter)return;
        fullScreen=enter;
        if(enter){
            beforeFullScreen=WindowState;
            chrome=WindowChrome.GetWindowChrome(this);
            WindowState=WindowState.Normal;
            WindowChrome.SetWindowChrome(this,null);
            WindowStyle=WindowStyle.None;
            ResizeMode=ResizeMode.NoResize;
            WindowState=WindowState.Maximized;
        }else{
            WindowState=WindowState.Normal;
            ResizeMode=ResizeMode.CanResize;
            WindowStyle=WindowStyle.SingleBorderWindow;
            WindowChrome.SetWindowChrome(this,chrome);
            WindowState=beforeFullScreen;
        }
        SizeButton.Visibility=enter?Visibility.Collapsed:Visibility.Visible;
        FullButton.Content=enter?"\uE73F":"\uE740";
        FullButton.ToolTip=enter?"Exit full screen (Esc)":"Full screen (F11)";
        AutomationProperties.SetName(FullButton,FullButton.ToolTip.ToString());
    }
    void Minimize(object sender,RoutedEventArgs e)=>WindowState=WindowState.Minimized;
    void CloseWindow(object sender,RoutedEventArgs e)=>Hide();
    void Guide(object sender,RoutedEventArgs e)=>Open("Setup.html");
    void Open(string relative)
    {
        var path=Path.Combine(Base,relative);
        if(File.Exists(path)||Directory.Exists(path))Process.Start(new ProcessStartInfo(path){UseShellExecute=true});
        else MessageBox.Show("Open the installed copy of FrameRefine to use this shortcut.","FrameRefine");
    }
}
