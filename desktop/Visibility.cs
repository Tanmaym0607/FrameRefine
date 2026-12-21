using System;
using System.Runtime.InteropServices;
using System.Text;

namespace FrameRefine;

// Use the real monitor size even when page zoom or browser privacy
// settings change the screen geometry exposed to JavaScript.
record DisplayInfo(int Width,int Height,bool Hdr);
sealed class DisplayProbe
{
    System.Drawing.Rectangle last;
    DisplayInfo? current;
    long next;
    public DisplayInfo? Read(IntPtr hwnd)
    {
        var screen=hwnd!=IntPtr.Zero?System.Windows.Forms.Screen.FromHandle(hwnd):
            System.Windows.Forms.Screen.AllScreens.Length==1?System.Windows.Forms.Screen.PrimaryScreen:null;
        if(screen==null)return null;
        var bounds=screen.Bounds;
        if(last!=bounds || Environment.TickCount64>=next){
            last=bounds;
            next=Environment.TickCount64+1500;
            current=new(bounds.Width,bounds.Height,PlayerTarget.Color(bounds).Hdr);
        }
        return current;
    }
}

// Chromium reports window geometry in logical pixels, and sample points from
// the lower-left of the viewport in physical pixels (including page zoom).
record PlayerBounds(int Left,int Top,int Width,int Height,int[][] Points,bool Shortcut=false)
{
    [StructLayout(LayoutKind.Sequential)]
    struct Rect { public int Left,Top,Right,Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct Point {public int X,Y;}
    delegate bool WindowCallback(IntPtr window,IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowCallback callback,IntPtr state);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window,out Rect rect);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window,out Rect rect);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window,ref Point point);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder name,int size);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window,uint kind);

    // Brave may report a privacy-rounded or pre-fullscreen outer window.
    // Only allow a focused top-level fullscreen browser covering its monitor.
    internal static IntPtr FocusedBrowser()
    {
        var h=LsfgNative.GetForegroundWindow();
        var name=new StringBuilder(64);
        if(h==IntPtr.Zero || !IsWindowVisible(h) || IsIconic(h) ||
           GetClassName(h,name,name.Capacity)==0 || !GetWindowRect(h,out var rect))return IntPtr.Zero;
        var b=System.Windows.Forms.Screen.FromHandle(h).Bounds;
        // GetWindowRect includes the maximized resize border (11 px at 150%).
        int edge=(int)Math.Ceiling(12*GetDpiForWindow(h)/96.0);
        if(!name.ToString().StartsWith("Chrome_WidgetWin_"))return IntPtr.Zero;
        return Math.Abs(rect.Left-b.Left)<=edge && Math.Abs(rect.Top-b.Top)<=edge &&
               Math.Abs(rect.Right-b.Right)<=edge && Math.Abs(rect.Bottom-b.Bottom)<=edge?h:IntPtr.Zero;
    }
    public bool Visible(out IntPtr browser)
    {
        browser=IntPtr.Zero;
        IntPtr match=IntPtr.Zero;
        if(Width<=0 || Height<=0 || Points is not {Length:>0 and <=9})return false;
        // Match the browser by physical bounds, without reading window titles.
        // With no match (e.g. mixed-DPI virtual screens), use page visibility.
        bool exposed=true;
        EnumWindows((window,_)=>{
            if(!IsWindowVisible(window) || IsIconic(window) || !GetWindowRect(window,out var rect))return true;
            var name=new StringBuilder(64);
            if(GetClassName(window,name,name.Capacity)==0 || name.ToString()!="Chrome_WidgetWin_1")return true;
            double scale=GetDpiForWindow(window)/96.0;
            if(Math.Abs(rect.Left-Left*scale)>16 || Math.Abs(rect.Top-Top*scale)>16 ||
                Math.Abs(rect.Right-rect.Left-Width*scale)>32 || Math.Abs(rect.Bottom-rect.Top-Height*scale)>32)
                return true;
            if(!GetClientRect(window,out var client))return true;
            match=window;
            Point origin=new(){X=0,Y=client.Bottom};
            if(!ClientToScreen(window,ref origin))return true;
            foreach(var sample in Points){
                if(sample is not {Length:2})continue;
                var point=new Point{X=origin.X+sample[0],Y=origin.Y-sample[1]};
                if(GetAncestor(WindowFromPoint(point),2)==window)return false;
            }
            exposed=false;
            return false;
        },IntPtr.Zero);
        browser=match;
        return exposed;
    }
}
