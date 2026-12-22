using System;
using System.Runtime.InteropServices;
using System.Threading;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;
using Vortice.Mathematics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using WinRT;
using Device=Vortice.Direct3D11.ID3D11Device;
using Texture=Vortice.Direct3D11.ID3D11Texture2D;

namespace FrameRefine;

// Capture only the player HWND. The enhancement is presented by a separate
// window so neither the dashboard nor previous output enter the input stream.
sealed class PlayerCapture : IDisposable
{
    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface CaptureInterop { IntPtr CreateForWindow(IntPtr window,in Guid iid); }
    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Access { IntPtr GetInterface(in Guid iid); }
    [DllImport("d3d11.dll")]
    static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi,out IntPtr result);

    readonly object gate=new();
    readonly Device device;
    readonly ID3D11DeviceContext context;
    readonly IDirect3DDevice runtimeDevice;
    readonly Direct3D11CaptureFramePool pool;
    readonly GraphicsCaptureSession session;
    readonly Texture staging;
    readonly Texture? mipSource,small;
    readonly ID3D11ShaderResourceView? mipView;
    readonly Box crop;
    readonly IntPtr output;
    readonly int width,height,bpp;
    readonly Action<long,bool,double> notify;
    readonly bool native,browser;
    double factor=1,seen=-1;
    bool reduced;
    int inspected;
    public volatile bool Paused;
    readonly Action<string> error;
    bool closed;
    int pending;
    Texture? latest;
    long latestTime;
    volatile bool waiting;
    ulong signature;
    static readonly Guid ItemId=new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    static readonly Guid TextureId=new("6F15AAF2-D208-4E89-9AB4-489535D34F9C");

    readonly Func<bool> upscale;
    public PlayerCapture(PlayerTarget target,IntPtr output,Func<bool> upscale,Action<long,bool,double> notify,Action<string> error)
    {
        native=target.NativeVideo;
        browser=!native && PlayerTarget.BrowserWindow(target.Handle);
        this.upscale=upscale;
        this.output=output;
        this.notify=notify;
        this.error=error;
        width=target.Video.Width;
        height=target.Video.Height;
        bpp=target.Hdr?8:4;
        var interop=GraphicsCaptureItem.As<CaptureInterop>();
        var pointer=interop.CreateForWindow(target.Handle,ItemId);
        GraphicsCaptureItem item;
        try {item=GraphicsCaptureItem.FromAbi(pointer);}
        finally {Marshal.Release(pointer);}
        int x=target.Video.Left-target.Frame.Left;
        int y=target.Video.Top-target.Frame.Top;
        if(x<0 || y<0 || x+width>item.Size.Width || y+height>item.Size.Height)
            throw new InvalidOperationException("Player dimensions changed");
        crop=new Box(x,y,0,x+width,y+height,1);
        D3D11.D3D11CreateDevice(null,Bridge.Isolated?DriverType.Warp:DriverType.Hardware,DeviceCreationFlags.BgraSupport,
            new[]{FeatureLevel.Level_11_0},out device,out context).CheckError();
        try {
            using var dxgi=device.QueryInterface<IDXGIDevice>();
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi.NativePointer,out var inspectable));
            try {runtimeDevice=MarshalInterface<IDirect3DDevice>.FromAbi(inspectable);}
            finally {Marshal.Release(inspectable);}
            staging=device.CreateTexture2D(new Texture2DDescription {
                Width=(uint)width,Height=(uint)height,MipLevels=1,ArraySize=1,
                Format=target.Hdr?Format.R16G16B16A16_Float:Format.B8G8R8A8_UNorm,
                Usage=ResourceUsage.Staging,CPUAccessFlags=CpuAccessFlags.Read,SampleDescription=new SampleDescription(1,0)
            });
            if(!target.NativeVideo && width>=1600 && height>=900 && width%2==0 && height%2==0){
                var desc=staging.Description;
                desc.Width/=2;desc.Height/=2;
                small=device.CreateTexture2D(desc);
                desc.Width*=2;desc.Height*=2;
                desc.Usage=ResourceUsage.Default;
                desc.BindFlags=BindFlags.ShaderResource|BindFlags.RenderTarget;
                desc.CPUAccessFlags=CpuAccessFlags.None;
                desc.MipLevels=2;
                desc.MiscFlags=ResourceOptionFlags.GenerateMips;
                mipSource=device.CreateTexture2D(desc);
                mipView=device.CreateShaderResourceView(mipSource);
            }
            pool=Direct3D11CaptureFramePool.CreateFreeThreaded(runtimeDevice,
                target.Hdr?DirectXPixelFormat.R16G16B16A16Float:DirectXPixelFormat.B8G8R8A8UIntNormalized,2,item.Size);
            session=pool.CreateCaptureSession(item);
            session.IsCursorCaptureEnabled=false;
            BrowserVideo.HideBorder(session);
            pool.FrameArrived+=Arrived;
            session.StartCapture();
        }catch{Dispose();throw;}
    }

    // How much smaller the working picture can be. A browser enlarges the video
    // before it can be captured, so most of these pixels hold no detail of their
    // own. Shrink and restore sample rows, and keep the largest factor that
    // loses little. Returns 0 for a picture without enough edges to tell.
    static readonly double[] Factors=[3,2.5,2,1.75,1.5,1.25];
    unsafe double Shrinkable(MappedSubresource mapped)
    {
        int n=width-width%2;
        var x=new float[n];var y=new float[n];
        var lost=new double[Factors.Length];
        double change=0;
        int step=Math.Max(3,height/42);
        for(int line=step/2;line<height;line+=step){
            byte* row=(byte*)mapped.DataPointer+line*mapped.RowPitch;
            for(int i=0;i<n;i++)x[i]=bpp==8?MathF.Sqrt(Math.Clamp((float)((Half*)(row+i*8))[1],0,16)):row[i*4+1]/255f;
            for(int i=1;i<n;i++)change+=Math.Abs(x[i]-x[i-1]);
            for(int k=0;k<Factors.Length;k++){
                int m=(int)Math.Round(n/Factors[k]);
                float s=n/(float)m;
                for(int i=0;i<m;i++){
                    float at=Math.Clamp((i+.5f)*s-.5f,0,n-1.001f);int j=(int)at;
                    y[i]=x[j]+(x[j+1]-x[j])*(at-j);
                }
                for(int i=0;i<n;i+=2){
                    float at=Math.Clamp((i+.5f)/s-.5f,0,m-1.001f);int j=(int)at;
                    lost[k]+=2*Math.Abs(y[j]+(y[j+1]-y[j])*(at-j)-x[i]);
                }
            }
        }
        if(change<height/(double)step*1.5)return 0;
        for(int k=0;k<Factors.Length;k++)if(lost[k]<change*.2)return Factors[k];
        return 1;
    }

    void Arrived(Direct3D11CaptureFramePool sender,object args)
    {
        lock(gate){
            if(closed)return;
            try {
                using var frame=sender.TryGetNextFrame();
                if(frame==null || Paused || frame.ContentSize.Width<crop.Right || frame.ContentSize.Height<crop.Bottom)return;
                using var surface=frame.Surface;
                var access=surface.As<Access>();
                using var input=new Texture(access.GetInterface(TextureId));
                long time=frame.SystemRelativeTime.Ticks/10;
                if(Interlocked.CompareExchange(ref pending,1,0)!=0){
                    // The renderer is busy. Keep the newest picture, because a
                    // paused video sends nothing after it.
                    latest??=device.CreateTexture2D(new Texture2DDescription {
                        Width=(uint)width,Height=(uint)height,MipLevels=1,ArraySize=1,Format=staging.Description.Format,
                        Usage=ResourceUsage.Default,SampleDescription=new SampleDescription(1,0)});
                    context.CopySubresourceRegion(latest,0,0,0,0,input,0,crop);
                    latestTime=time;waiting=true;
                    return;
                }
                waiting=false;
                Deliver(input,crop,time);
            } catch(Exception ex){error(ex.Message);}
        }
    }
    public void Consumed()
    {
        Interlocked.Exchange(ref pending,0);
        if(waiting)ThreadPool.QueueUserWorkItem(_=>{
            lock(gate){
                if(closed || !waiting || Paused || Interlocked.CompareExchange(ref pending,1,0)!=0)return;
                waiting=false;
                try {Deliver(latest!,new Box(0,0,0,width,height,1),latestTime);}
                catch(Exception ex){error(ex.Message);}
            }
        });
    }
    void Free()=>Interlocked.Exchange(ref pending,0);

    unsafe void Deliver(Texture input,Box crop,long time)
    {
                bool allowReduction=!native && upscale();
                if(!allowReduction){reduced=false;factor=1;inspected=0;}
                bool inspect=allowReduction && inspected++%90==0;
                if(inspect){
                    context.CopySubresourceRegion(staging,0,0,0,0,input,0,crop);
                    var full=context.Map(staging,0,MapMode.Read,Vortice.Direct3D11.MapFlags.None);
                    double next;
                    try {next=Shrinkable(full);}
                    finally {context.Unmap(staging,0);}
                    // Follow scene changes only when two checks agree.
                    if(next==0)inspected=80;
                    else if(seen<0 || next==seen)factor=next;
                    if(next>0)seen=next;
                    // The renderer needs every pixel to undo a browser's enlargement.
                    reduced=small!=null && factor>=2 && !browser;
                }
                // A paused video sends one frame. Use the same frame after the check.
                bool half=reduced;
                var readback=half?small!:staging;
                if(half){
                    context.CopySubresourceRegion(mipSource!,0,0,0,0,input,0,crop);
                    context.GenerateMips(mipView!);
                    context.CopySubresourceRegion(readback,0,0,0,0,mipSource!,1);
                }else if(!inspect)context.CopySubresourceRegion(staging,0,0,0,0,input,0,crop);
                var mapped=context.Map(readback,0,MapMode.Read,Vortice.Direct3D11.MapFlags.None);
                int rows=half?height/2:height,columns=half?width/2:width;
                try {
                    // Detect duplicate compositor frames and paused playback
                    // before touching the large buffer shared with WebView2.
                    ulong hash=14695981039346656037;
                    for(int y=5;y<rows;y+=17){
                        byte* src=(byte*)mapped.DataPointer+y*mapped.RowPitch;
                        for(int x=7;x<columns;x+=23)
                            hash=(hash^*(uint*)(src+x*bpp))*1099511628211;
                    }
                    if(signature==hash){Free();return;}
                    signature=hash;
                    int bytes=columns*bpp;
                    for(int y=0;y<rows;y++)
                        Buffer.MemoryCopy((byte*)mapped.DataPointer+y*mapped.RowPitch,(byte*)output+y*bytes,bytes,bytes);
                }finally{context.Unmap(readback,0);}
                notify(time,half,factor);
    }
    // The graphics card was switched off or reset. No more frames arrive then,
    // which looks the same as a paused video.
    public bool Lost {get{
        // A frame is on its way right now, so nothing is lost.
        if(!Monitor.TryEnter(gate))return false;
        try{return !closed && device.DeviceRemovedReason.Failure;}
        finally{Monitor.Exit(gate);}
    }}
    public void Dispose()
    {
        lock(gate){if(closed)return;closed=true;}
        if(pool!=null)pool.FrameArrived-=Arrived;
        session?.Dispose();
        pool?.Dispose();
        mipView?.Dispose();
        mipSource?.Dispose();
        small?.Dispose();
        latest?.Dispose();
        staging?.Dispose();
        runtimeDevice?.Dispose();
        context?.Dispose();
        device?.Dispose();
    }
}
