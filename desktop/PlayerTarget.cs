using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;

namespace FrameRefine;
record PlayerTarget(IntPtr Handle,string Name,Rectangle Video,Rectangle Frame,bool Hdr,double WhiteScale,bool NativeVideo=false,int InputWidth=0,int InputHeight=0)
{
    [StructLayout(LayoutKind.Sequential)]
    struct Rect {public int Left,Top,Right,Bottom;
        public Rectangle Value=>Rectangle.FromLTRB(Left,Top,Right,Bottom);}
    delegate bool Callback(IntPtr window,IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out int process);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window,out Rect rect);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent,Callback callback,IntPtr data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr handle,StringBuilder name,int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr handle,int attribute,out Rect rect,int size);
    [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags,out uint count,out uint modes);
    [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags,ref uint count,[Out]byte[] paths,ref uint modes,[Out]byte[] info,IntPtr topology);
    [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo([In,Out]uint[] data);
    internal static (bool Hdr,double White) Color(Rectangle video)
    {
        if(GetDisplayConfigBufferSizes(2,out uint count,out uint modes)!=0)return(false,1);
        var paths=new byte[count*72];
        var modesData=new byte[modes*64];
        if(QueryDisplayConfig(2,ref count,paths,ref modes,modesData,IntPtr.Zero)!=0)return(false,1);
        for(int i=0;i<count;i++){
            int start=i*72;
            int mode=BitConverter.ToInt32(paths,start+12);
            if(mode<0 || mode>=modes)continue;
            int pos=mode*64+16;
            var bounds=new Rectangle(BitConverter.ToInt32(modesData,pos+12),BitConverter.ToInt32(modesData,pos+16),
                BitConverter.ToInt32(modesData,pos),BitConverter.ToInt32(modesData,pos+4));
            if(!bounds.Contains(video.Left+video.Width/2,video.Top+video.Height/2))continue;
            uint[] data={15,36,BitConverter.ToUInt32(paths,start+20),BitConverter.ToUInt32(paths,start+24),BitConverter.ToUInt32(paths,start+28),0,0,0,0};
            if(DisplayConfigGetDeviceInfo(data)==0 && data[8]==2){
                data[0]=11;data[1]=24;
                if(DisplayConfigGetDeviceInfo(data)==0 && data[5]>0)return(true,data[5]/1000.0);
            }
        }
        return(false,1);
    }
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback,IntPtr data);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h,int index);
    [DllImport("dwmapi.dll",EntryPoint="DwmGetWindowAttribute")] static extern int GetCloaked(IntPtr handle,int attribute,out int value,int size);
    // Only real browsers. Many chat and music apps share Chromium's window class.
    static readonly Dictionary<string,string> Browsers=new(){
        ["chrome"]="Chrome",["msedge"]="Edge",["brave"]="Brave",["opera"]="Opera",["vivaldi"]="Vivaldi",["chromium"]="Chromium",
        ["arc"]="Arc",["thorium"]="Thorium",["firefox"]="Firefox",["zen"]="Zen",["librewolf"]="LibreWolf",["waterfox"]="Waterfox",["floorp"]="Floorp"
    };
    // The foreground browser's page area, with the process name kept in Name.
    public static PlayerTarget? Browser(IntPtr window=default)
    {
        var target=WindowTarget(window);
        return target!=null && BrowserWindow(target.Handle) && Browsers.ContainsKey(target.Name)?target:null;
    }
    public static bool KnownBrowser(string process)=>Browsers.ContainsKey(process);
    public static string BrowserTitle(string process)=>Browsers.GetValueOrDefault(process,process);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window,uint kind);
    [DllImport("user32.dll")] static extern bool GetLayeredWindowAttributes(IntPtr window,out uint key,out byte alpha,out uint flags);
    [DllImport("user32.dll")] static extern int GetWindowRgnBox(IntPtr window,out Rect box);
    // A window above the browser that takes a part of the video. Share is the
    // part of the video where the mouse would hit it. A window that draws
    // nothing can still be hit, so this alone does not tell what the user sees.
    // Own: a menu or dialog of the browser itself. Plain: an ordinary surface,
    // which cannot be see-through.
    internal sealed record Cover(IntPtr Window,bool TopMost,bool Own,bool Plain,double Share,int Hits);
    static bool TopMost(IntPtr window)=>(GetWindowLong(window,-20)&8)!=0;
    Cover? CoverFrom(IntPtr window)
    {
        if(!IsWindowVisible(window) || IsIconic(window))return null;
        int style=GetWindowLong(window,-20);
        if((style&0x20)!=0)return null; // WS_EX_TRANSPARENT
        GetWindowThreadProcessId(window,out int pid);
        if(pid==Environment.ProcessId || !GetWindowRect(window,out var r))return null;
        if(GetCloaked(window,14,out int cloaked,4)==0 && cloaked!=0)return null;
        // The part DWM shows, without the invisible border for resizing.
        var area=r.Value;
        if(DwmGetWindowAttribute(window,9,out var shown,16)==0)area.Intersect(shown.Value);
        area.Intersect(Video);
        if(area.Width<24 || area.Height<16)return null;
        int alpha=255;
        if((style&0x80000)!=0 && GetLayeredWindowAttributes(window,out _,out byte a,out uint flags) && (flags&2)!=0)alpha=a;
        if(alpha<8 || GetWindowRgnBox(window,out _)==1)return null; // Region without any area
        int hits=0;
        const int across=6,down=5;
        for(int y=0;y<down;y++)for(int x=0;x<across;x++){
            var point=new Point(area.X+(int)(area.Width*(x+.5)/across),area.Y+(int)(area.Height*(y+.5)/down));
            if(GetAncestor(WindowFromPoint(point),2)==window)hits++;
        }
        // Nothing here stops the mouse, such as the overlay of a graphics driver.
        if(hits==0)return null;
        double share=hits/(double)(across*down)*area.Width*area.Height/((double)Video.Width*Video.Height);
        GetWindowThreadProcessId(Handle,out int browser);
        // WS_EX_NOREDIRECTIONBITMAP and WS_EX_LAYERED
        return new(window,(style&8)!=0,pid==browser,(style&0x280000)==0,share,hits);
    }
    // For browser-status.json. No window titles.
    internal static (string Name,string Text) Describe(Cover cover)
    {
        var window=cover.Window;
        string name="window";
        GetWindowThreadProcessId(window,out int pid);
        try{using var process=Process.GetProcessById(pid);name=process.ProcessName;}
        catch(Exception e) when(e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception){}
        static string Text(Rectangle r)=>$"{r.X},{r.Y} {r.Width}x{r.Height}";
        GetWindowRect(window,out var outer);
        string shown=DwmGetWindowAttribute(window,9,out var frame,16)==0 && frame.Value!=outer.Value?" shown "+Text(frame.Value):"";
        string cloaked=GetCloaked(window,14,out int state,4)==0?state.ToString():"unknown";
        string alpha=GetLayeredWindowAttributes(window,out _,out byte a,out uint flags) && (flags&2)!=0?a.ToString():"none";
        return(name,$"{name} ({ClassName(window)}, style {GetWindowLong(window,-16):x8} {GetWindowLong(window,-20):x8}, at {Text(outer.Value)}{shown}, "+
            $"cloaked {cloaked}, alpha {alpha}, hits {cover.Hits}/30)");
    }
    // The lowest window that takes a part of the video, and where the picture is
    // now: Above the browser, and Under every such window.
    internal readonly record struct Order(Cover? Lowest,bool Above,bool Under);
    internal Order Stack(IntPtr picture)
    {
        Cover? lowest=null;
        bool above=false,under=true;
        // From the top down.
        EnumWindows((window,_)=>{
            if(window==Handle)return false;
            if(window==picture){above=true;return true;}
            if(CoverFrom(window) is {} cover){lowest=cover;under=!above;}
            return true;
        },IntPtr.Zero);
        return new(lowest,above,above && under);
    }
    // Menus, prompts and other windows above the browser. For the automated check.
    public string? Covered()=>Stack(IntPtr.Zero).Lowest is {} cover?Describe(cover).Name:null;
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
    // Puts the picture between the browser and the windows above it, so each one
    // covers exactly what it covers without the picture, and a window that draws
    // nothing hides nothing. False when Windows does not allow that place.
    // Settled is the cover the picture was last placed under. It stops a second
    // try for each check when only the topmost flag came out different.
    internal bool Layer(IntPtr picture,IntPtr handle,ref IntPtr settled,out Cover? cover)
    {
        const uint quiet=0x0213; // No move, no size, no activation, no owner change
        var order=Stack(picture);
        cover=order.Lowest;
        bool wanted=cover?.TopMost ?? true;
        if(order.Above && order.Under && (TopMost(picture)==wanted || cover?.Window==settled))return true;
        // A topmost picture stays in front when the browser is clicked. The
        // divider button goes directly above the picture.
        foreach(var window in new[]{picture,handle}){
            if(window==IntPtr.Zero)continue;
            if(cover==null || wanted && !TopMost(window))SetWindowPos(window,new IntPtr(-1),0,0,0,0,quiet);
            if(cover!=null)SetWindowPos(window,cover.Window,0,0,0,0,quiet);
        }
        order=Stack(picture);
        cover=order.Lowest;
        settled=cover?.Window ?? IntPtr.Zero;
        return order.Above && order.Under;
    }
    static string ClassName(IntPtr h)
    {
        var s=new StringBuilder(128);
        GetClassName(h,s,128);
        return s.ToString();
    }
    internal static bool BrowserWindow(IntPtr h)
    {
        var name=ClassName(h);
        return name.StartsWith("Chrome_WidgetWin",StringComparison.Ordinal) || name=="MozillaWindowClass";
    }
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h,out Rect r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h,ref Point origin);
    // The FrameRefine window is in front, for example to change a setting.
    public static bool OwnWindowInFront()
    {
        GetWindowThreadProcessId(GetForegroundWindow(),out int pid);
        return pid==Environment.ProcessId;
    }
    // Whether the user is in the browser window that plays the video, or in the
    // FrameRefine window. A zero handle means any window of that browser.
    public static bool InUse(IntPtr window,string browser)
    {
        if(OwnWindowInFront())return true;
        // Menus, bubbles and dialogs are owned by the window they belong to.
        var h=GetAncestor(GetForegroundWindow(),3);
        if(h==IntPtr.Zero)return false;
        if(h==window)return true;
        if(!BrowserWindow(h))return false;
        try {
            GetWindowThreadProcessId(h,out int pid);
            using var process=Process.GetProcessById(pid);
            string name=process.ProcessName.ToLowerInvariant();
            if(browser==""?!Browsers.ContainsKey(name):name!=browser)return false;
        }catch(Exception e) when(e is ArgumentException or InvalidOperationException){return false;}
        // Another resizable window of the same browser is a different page.
        return window==IntPtr.Zero || (GetWindowLong(h,-16)&0x40000)==0;
    }
    public static bool DesktopInFront()=>ClassName(GetForegroundWindow()) is "Progman" or "WorkerW";
    public static bool ShellInFront()
    {
        var h=GetForegroundWindow();
        return h==IntPtr.Zero || ClassName(h) is "Shell_TrayWnd" or "Shell_SecondaryTrayWnd" or "XamlExplorerHostIslandWindow" or "TaskListThumbnailWnd" or "NotifyIconOverflowWindow" or "TopLevelWindowForOverflowXamlIsland";
    }
    public static PlayerTarget? WindowTarget(IntPtr window=default)
    {
        var h=window!=IntPtr.Zero?window:GetForegroundWindow();
        if(h==IntPtr.Zero || !IsWindowVisible(h) || IsIconic(h) ||
           DwmGetWindowAttribute(h,9,out var bounds,16)!=0 || !GetClientRect(h,out var client))return null;
        GetWindowThreadProcessId(h,out int pid);
        if(pid==Environment.ProcessId || pid<=0)return null;
        using var proc=Process.GetProcessById(pid);
        string name=proc.ProcessName.ToLowerInvariant();
        if(name is "explorer" or "shellexperiencehost" or "searchhost" or "lockapp" or "dwm")return null;
        var origin=new Point();
        if(!ClientToScreen(h,ref origin))return null;
        var video=new Rectangle(origin,client.Value.Size);
        video.Intersect(bounds.Value);
        video.Intersect(System.Windows.Forms.SystemInformation.VirtualScreen);
        if(video.Width<100 || video.Height<64)return null;
        var color=Color(video);
        return new(h,name,video,bounds.Value,color.Hdr,color.White);
    }
    public bool Foreground=>Handle==GetForegroundWindow() && IsWindowVisible(Handle) && !IsIconic(Handle)
        && DwmGetWindowAttribute(Handle,9,out var bounds,16)==0 && Frame==bounds.Value;
    public static PlayerTarget? Find(Func<string,bool> playing,bool browserActive)
    {
        var h=GetForegroundWindow();
        if(h==IntPtr.Zero || !IsWindowVisible(h) || IsIconic(h))return null;
        string root=ClassName(h);
        GetWindowThreadProcessId(h,out int pid);
        using var process=Process.GetProcessById(pid);
        string name=process.ProcessName.ToLowerInvariant();
        if(DwmGetWindowAttribute(h,9,out var bounds,16)!=0)return null;
        if(name is "mpv" or "mpvnet" or "mpv.net")return WindowTarget();
        if(name is not ("mpc-hc" or "mpc-hc64" or "mpc-be" or "mpc-be64" or "vlc")){
            // Limit automatic fallback to a fullscreen browser/player with
            // an active Windows media session. The extension has priority.
            // BrowserVideo locates pictures inside browser windows.
            if(browserActive || Browsers.ContainsKey(name) || !(root.StartsWith("Chrome_WidgetWin") || name is "potplayer" or
                "potplayermini64" or "potplayermini" or "microsoft.media.player" or "mediaplayer"))return null;
            var screen=System.Windows.Forms.Screen.FromHandle(h).Bounds;
            if(Math.Abs(bounds.Left-screen.Left)>2 || Math.Abs(bounds.Top-screen.Top)>2 ||
               Math.Abs(bounds.Right-screen.Right)>2 || Math.Abs(bounds.Bottom-screen.Bottom)>2 || !playing(name))return null;
            return WindowTarget();
        }
        var display=System.Windows.Forms.Screen.FromHandle(h).Bounds;
        // MPC and VLC can switch to an independent top-level renderer or
        // temporarily reparent the video child when entering fullscreen.
        // Use the stable client surface instead of the stale windowed child.
        bool full=Math.Abs(bounds.Left-display.Left)<=2 && Math.Abs(bounds.Top-display.Top)<=2 &&
            Math.Abs(bounds.Right-display.Right)<=2 && Math.Abs(bounds.Bottom-display.Bottom)<=2;
        if(full && (root=="VRWindow" || root.StartsWith("MediaPlayerClassic") ||
           root.StartsWith("VLC video") || name=="vlc" && root.StartsWith("Qt") || root.StartsWith("Afx:"))){
            var surface=WindowTarget();
            if(surface!=null && surface.Video.Width>=display.Width-3 && surface.Video.Height>=display.Height-3)
                return surface with{Name=name=="vlc"?"VLC":name.StartsWith("mpc-be")?"MPC-BE":"MPC-HC"};
        }
        Rectangle video=Rectangle.Empty;
        int best=0;
        EnumChildWindows(h,(child,_)=>{
            if(!IsWindowVisible(child) || !GetWindowRect(child,out var r))return true;
            var cls=ClassName(child);
            int rank=cls=="VRWindow"||cls.StartsWith("VLC video output")?3:
                cls.StartsWith("VLC video main")?2:cls.StartsWith("Afx:") && name!="vlc"?1:0;
            if(rank==0 || rank<best || r.Value.Width<100 || r.Value.Height<64)return true;
            if(rank>best || r.Value.Width*r.Value.Height>video.Width*video.Height){
                video=r.Value;best=rank;
            }
            return true;
        },IntPtr.Zero);
        if(video.IsEmpty && root.StartsWith("VLC video output"))video=bounds.Value;
        if(video.IsEmpty || !video.IntersectsWith(System.Windows.Forms.SystemInformation.VirtualScreen))return null;
        video.Intersect(bounds.Value);
        if(video.Width<100 || video.Height<64)return null;
        var color=Color(video);
        return new(h,name=="vlc"?"VLC":name.StartsWith("mpc-be")?"MPC-BE":"MPC-HC",video,bounds.Value,color.Hdr,color.White);
    }
}
