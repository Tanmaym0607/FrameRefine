// Just enough of Windows for desktop/Host.cs to run anywhere.
using System;
using System.Drawing;
using System.Threading.Tasks;

namespace System.Windows.Threading
{
    sealed class Dispatcher
    {
        public static readonly Dispatcher CurrentDispatcher=new();
        public bool HasShutdownStarted=>false;
        public Task<T> InvokeAsync<T>(Func<T> action)=>Task.FromResult(action());
        public Task InvokeAsync(Action action){action();return Task.CompletedTask;}
    }
}
namespace FrameRefine
{
    sealed class WindowsIdentity
    {
        public record Id(string Value);
        public Id? User=>new("test");
        public static WindowsIdentity GetCurrent()=>new();
    }
    record DisplayInfo(int Width,int Height,bool Hdr);
    sealed class DisplayProbe{public DisplayInfo? Read(IntPtr window)=>null;}
    record PlayerBounds(bool Shortcut=false)
    {
        public static IntPtr FocusedBrowser()=>IntPtr.Zero;
        public bool Visible(out IntPtr window){window=IntPtr.Zero;return true;}
    }
    record PlayerTarget(IntPtr Handle,string Name,Rectangle Video,bool Hdr,bool NativeVideo=false,int InputWidth=0,int InputHeight=0)
    {
        public static bool KnownBrowser(string name)=>name=="brave";
        public static bool InUse(IntPtr window,string browser)=>true;
        public static PlayerTarget? WindowTarget()=>null;
    }
}
