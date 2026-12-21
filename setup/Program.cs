using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text.Json;
using System.Windows.Forms;
using Microsoft.Win32;

static class Program
{
    const string Name="FrameRefine";
    const string Host="com.framerefine.desktop";
    static readonly string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs",Name);
    static readonly string Launch=Path.Combine(Root,"FrameRefine.exe");
    static readonly string Manifest=Path.Combine(Root,"host.json");
    static readonly string Shortcut=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),Name+".lnk");
    static readonly string Startup=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup),Name+".lnk");
    static readonly string[] Browsers={@"Software\BraveSoftware\Brave-Browser",@"Software\Google\Chrome",
        @"Software\Microsoft\Edge",@"Software\Chromium"};
    static string Key(string browser)=>browser+@"\NativeMessagingHosts\"+Host;

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        try {
            if(args.Length==2 && args[0]=="--extract"){
                Extract(Path.GetFullPath(args[1]));
                return 0;
            }
            if(args.Length==2 && args[0]=="--install" && (args[1]=="--startup" || args[1]=="--preserve-startup")){
                EnsureStopped();
                Install(args[1]=="--startup" || File.Exists(Startup));
                return 0;
            }
            if(args.Length!=0)return 2;
            var choice=MessageBox.Show("Install FrameRefine AI Upscaler for your Windows account?\n\n"+Root+
                "\n\nSetup adds a Start menu shortcut and connects Brave, Chrome, Edge and Chromium to the desktop app. Enable the extension in each browser.",
                "FrameRefine Setup",MessageBoxButtons.OKCancel,MessageBoxIcon.Information);
            if(choice!=DialogResult.OK)return 0;
            EnsureStopped();
            using var window=new Form{Text="FrameRefine Setup",Width=390,Height=110,StartPosition=FormStartPosition.CenterScreen,
                FormBorderStyle=FormBorderStyle.FixedDialog,ControlBox=false};
            window.Controls.Add(new Label{Text="Installing FrameRefine…",Dock=DockStyle.Fill,TextAlign=System.Drawing.ContentAlignment.MiddleCenter});
            window.Show();
            window.Refresh();
            Install(false);
            window.Hide();
            Process.Start(new ProcessStartInfo(Launch){UseShellExecute=true});
            Process.Start(new ProcessStartInfo(Path.Combine(Root,"Setup.html")){UseShellExecute=true});
            return 0;
        } catch(Exception e) {
            if(args.Length==0)MessageBox.Show(e.Message,"FrameRefine Setup",MessageBoxButtons.OK,MessageBoxIcon.Error);
            else Console.Error.WriteLine(e.Message);
            return 1;
        }
    }
    static void Extract(string path)
    {
        if(Directory.Exists(path))throw new IOException("Extraction folder already exists.");
        using var zip=Assembly.GetExecutingAssembly().GetManifestResourceStream("payload")!;
        ZipFile.ExtractToDirectory(zip,path);
        if(!File.Exists(Path.Combine(path,"FrameRefine.exe")) || !File.Exists(Path.Combine(path,"extension","manifest.json")))
            throw new InvalidDataException("The package is incomplete.");
    }
    static void EnsureStopped()
    {
        if(Process.GetProcessesByName("FrameRefine").Length>0)
            throw new IOException("Quit FrameRefine from its tray menu, then run setup again.");
    }
    static void CreateShortcut(string path,string args)
    {
        dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell")!)!;
        dynamic link=shell.CreateShortcut(path);
        if(File.Exists(path) && !String.Equals((string)link.TargetPath,Launch,StringComparison.OrdinalIgnoreCase))
            throw new IOException("A different shortcut already exists at "+path);
        link.TargetPath=Launch;
        link.WorkingDirectory=Root;
        link.Arguments=args;
        link.Save();
    }
    static void Install(bool startup)
    {
        string stage=Root+"."+Guid.NewGuid().ToString("N");
        string backup=stage+".previous";
        bool old=Directory.Exists(Root);
        if(old && (!File.Exists(Launch) || !File.Exists(Manifest) || File.GetAttributes(Root).HasFlag(FileAttributes.ReparsePoint)))
            throw new IOException("This destination already contains another folder. Choose a clean location by moving it first.");
        var created=new List<string>();
        bool moved=false,installed=false,hadShortcut=File.Exists(Shortcut),hadStartup=File.Exists(Startup);
        try {
            Extract(stage);
            var info=new {name=Host,description="FrameRefine AI Upscaler",path=Launch,type="stdio",
                allowed_origins=new[]{"chrome-extension://ebjmhdgloobmhhfjdakbjajiemnlfabg/"}};
            File.WriteAllText(Path.Combine(stage,"host.json"),JsonSerializer.Serialize(info));
            if(old && File.Exists(Path.Combine(Root,"browser-roots.txt")))
                File.Copy(Path.Combine(Root,"browser-roots.txt"),Path.Combine(stage,"browser-roots.txt"));
            if(old){Directory.Move(Root,backup);moved=true;}
            Directory.Move(stage,Root);
            installed=true;
            foreach(var browser in Browsers){
                string key=Key(browser);
                using var reg=Registry.CurrentUser.CreateSubKey(key);
                if(reg.GetValue("") is string existing && existing!=Manifest)
                    throw new IOException("Another FrameRefine installation is registered at "+existing);
                if(reg.GetValue("")==null)created.Add(key);
                reg.SetValue("",Manifest);
            }
            CreateShortcut(Shortcut,"");
            if(startup)CreateShortcut(Startup,"--tray");
        } catch {
            if(!hadShortcut && File.Exists(Shortcut))File.Delete(Shortcut);
            if(startup && !hadStartup && File.Exists(Startup))File.Delete(Startup);
            foreach(var key in created) Registry.CurrentUser.DeleteSubKey(key,false);
            if(installed)Directory.Move(Root,stage);
            if(moved)Directory.Move(backup,Root);
            throw;
        } finally {
            if(Directory.Exists(stage)) Directory.Delete(stage,true);
        }
        if(moved) Directory.Delete(backup,true);
    }
}
