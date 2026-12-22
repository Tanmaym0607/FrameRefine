using System;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using WinRT;

namespace FrameRefine;

// Watches the foreground browser window for a playing video when the extension
// is not handling one. Reads a sparse grid of the window about eight times a
// second. Frames stay in memory and are never saved.
sealed class BrowserVideo : IDisposable
{
    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface CaptureInterop { IntPtr CreateForWindow(IntPtr window,in Guid iid); }
    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Access { IntPtr GetInterface(in Guid iid); }
    [DllImport("d3d11.dll")]
    static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi,out IntPtr result);
    static readonly Guid ItemId=new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    static readonly Guid TextureId=new("6F15AAF2-D208-4E89-9AB4-489535D34F9C");

    readonly object gate=new();
    readonly PlayerTarget window;
    readonly ID3D11Device device;
    readonly ID3D11DeviceContext context;
    readonly IDirect3DDevice runtimeDevice;
    readonly Direct3D11CaptureFramePool pool;
    readonly GraphicsCaptureSession session;
    readonly ID3D11Texture2D staging;
    readonly VideoLocator locator=new();
    readonly Point origin;
    readonly Timer timer;
    Rectangle? found;
    bool closed,fresh;
    public volatile bool Playing;
    public int Checks {get;private set;}
    public string? Failure {get;private set;}

    public BrowserVideo(PlayerTarget target,DriverType driver=DriverType.Hardware)
    {
        if(Bridge.Isolated)driver=DriverType.Warp;
        window=target;
        var interop=GraphicsCaptureItem.As<CaptureInterop>();
        var pointer=interop.CreateForWindow(target.Handle,ItemId);
        GraphicsCaptureItem item;
        try {item=GraphicsCaptureItem.FromAbi(pointer);}
        finally {Marshal.Release(pointer);}
        origin=new(target.Video.Left-target.Frame.Left,target.Video.Top-target.Frame.Top);
        if(origin.X<0 || origin.Y<0 || origin.X+target.Video.Width>item.Size.Width || origin.Y+target.Video.Height>item.Size.Height)
            throw new InvalidOperationException("Browser dimensions changed");
        D3D11.D3D11CreateDevice(null,driver,DeviceCreationFlags.BgraSupport,
            new[]{FeatureLevel.Level_11_0},out device,out context).CheckError();
        try {
            using var dxgi=device.QueryInterface<IDXGIDevice>();
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi.NativePointer,out var inspectable));
            try {runtimeDevice=MarshalInterface<IDirect3DDevice>.FromAbi(inspectable);}
            finally {Marshal.Release(inspectable);}
            staging=device.CreateTexture2D(new Texture2DDescription {
                Width=(uint)target.Video.Width,Height=(uint)target.Video.Height,MipLevels=1,ArraySize=1,Format=Format.B8G8R8A8_UNorm,
                Usage=ResourceUsage.Staging,CPUAccessFlags=CpuAccessFlags.Read,SampleDescription=new SampleDescription(1,0)
            });
            pool=Direct3D11CaptureFramePool.CreateFreeThreaded(runtimeDevice,DirectXPixelFormat.B8G8R8A8UIntNormalized,2,item.Size);
            session=pool.CreateCaptureSession(item);
            session.IsCursorCaptureEnabled=false;
            HideBorder(session);
            pool.FrameArrived+=Arrived;
            session.StartCapture();
            timer=new Timer(Check,null,120,120);
        }catch{Dispose();throw;}
    }

    // Windows 11 can capture without its yellow outline. IGraphicsCaptureSession3
    // is newer than the SDK this app targets. Older systems keep the outline.
    internal static unsafe void HideBorder(GraphicsCaptureSession session)
    {
        try {
            var id=new Guid("F2CDD966-22AE-5EA1-9596-3A289344C3BE");
            var native=((IWinRTObject)session).NativeObject.ThisPtr;
            if(Marshal.QueryInterface(native,in id,out var pointer)!=0)return;
            try {
                // IUnknown (3), IInspectable (3), get_IsBorderRequired, put_IsBorderRequired
                var put=(delegate* unmanaged[Stdcall]<IntPtr,byte,int>)(*(void***)pointer)[7];
                put(pointer,0);
            }finally{Marshal.Release(pointer);}
        }catch(Exception e){Players.Trace("Capture outline "+e.Message);}
    }

    public void Hurry(){lock(gate)locator.Hurry();}
    public bool Matches(PlayerTarget target)=>Failure==null && target.Handle==window.Handle && target.Frame==window.Frame &&
        target.Video==window.Video && target.Hdr==window.Hdr;

    public PlayerTarget? Current {
        get {
            lock(gate){
                if(found is not {} r)return null;
                r.Offset(window.Video.Location);
                return window with{Video=r};
            }
        }
    }

    // Keep only the newest frame. The timer sets the reading rate, so a 60 FPS
    // page costs one texture copy per check instead of one per frame.
    void Arrived(Direct3D11CaptureFramePool sender,object args)
    {
        lock(gate){
            if(closed)return;
            try {
                using var frame=sender.TryGetNextFrame();
                if(frame==null || fresh)return;
                if(frame.ContentSize.Width<origin.X+window.Video.Width || frame.ContentSize.Height<origin.Y+window.Video.Height)return;
                using var surface=frame.Surface;
                using var input=new ID3D11Texture2D(surface.As<Access>().GetInterface(TextureId));
                context.CopySubresourceRegion(staging,0,0,0,0,input,0,new Vortice.Mathematics.Box(origin.X,origin.Y,0,
                    origin.X+window.Video.Width,origin.Y+window.Video.Height,1));
                fresh=true;
            }catch(Exception e){Failure=e.Message;}
        }
    }
    void Check(object? _)
    {
        // A slow check skips the next turn instead of queueing behind it.
        if(!Monitor.TryEnter(gate))return;
        try {
            if(closed || Failure!=null)return;
            Checks++;
            // The compositor sends nothing for a still window. The last picture
            // is still in the texture and counts as an unchanged check.
            if(Checks==1 && !fresh)return;
            var mapped=context.Map(staging,0,MapMode.Read,Vortice.Direct3D11.MapFlags.None);
            try {found=locator.Update(mapped.DataPointer,(int)mapped.RowPitch,window.Video.Width,window.Video.Height,Playing);}
            finally {context.Unmap(staging,0);}
            fresh=false;
        }catch(Exception e){Failure=e.Message;}
        finally{Monitor.Exit(gate);}
    }
    public void Dispose()
    {
        lock(gate){if(closed)return;closed=true;found=null;}
        timer?.Dispose();
        if(pool!=null)pool.FrameArrived-=Arrived;
        session?.Dispose();
        pool?.Dispose();
        staging?.Dispose();
        runtimeDevice?.Dispose();
        context?.Dispose();
        device?.Dispose();
    }
}
