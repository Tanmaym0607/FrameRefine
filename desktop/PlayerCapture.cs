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
    readonly Action<long,bool> notify;
    bool reduced;
    int inspected;
    readonly Action<string> error;
    bool closed;
    int pending;
    ulong signature;
    static readonly Guid ItemId=new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    static readonly Guid TextureId=new("6F15AAF2-D208-4E89-9AB4-489535D34F9C");

    readonly Func<bool> upscale;
    public PlayerCapture(PlayerTarget target,IntPtr output,Func<bool> upscale,Action<long,bool> notify,Action<string> error)
    {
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
    public void Consumed()=>Interlocked.Exchange(ref pending,0);

    // Sample the curvature of visible edges. Only already-soft, enlarged
    // pictures use a smaller reconstruction grid. Recheck on scene changes.
    unsafe bool Enlarged(MappedSubresource mapped)
    {
        double change=0,curvature=0;
        for(int y=7;y<height-1;y+=19){
            byte* row=(byte*)mapped.DataPointer+y*mapped.RowPitch;
            for(int x=4;x<width-2;x+=13){
                byte* p=row+x*bpp;
                float a,b,c;
                if(bpp==8){
                    a=(float)((Half*)p)[-3];b=(float)((Half*)p)[1];c=(float)((Half*)p)[5];
                }else{
                    a=p[-3]/255f;b=p[1]/255f;c=p[5]/255f;
                }
                double edge=Math.Abs(c-a);
                if(edge<.025)continue;
                change+=edge;
                curvature+=Math.Abs(2*b-a-c);
            }
        }
        return change>3 && curvature/change<(reduced?.67:.46);
    }

    unsafe void Arrived(Direct3D11CaptureFramePool sender,object args)
    {
        lock(gate){
            if(closed)return;
            try {
                using var frame=sender.TryGetNextFrame();
                if(frame==null || frame.ContentSize.Width<crop.Right || frame.ContentSize.Height<crop.Bottom ||
                    Interlocked.CompareExchange(ref pending,1,0)!=0)return;
                using var surface=frame.Surface;
                var access=surface.As<Access>();
                using var input=new Texture(access.GetInterface(TextureId));
                bool allowReduction=upscale();
                if(!allowReduction)reduced=false;
                bool inspect=allowReduction && small!=null && inspected++%90==0;
                if(inspect){
                    context.CopySubresourceRegion(staging,0,0,0,0,input,0,crop);
                    var full=context.Map(staging,0,MapMode.Read,Vortice.Direct3D11.MapFlags.None);
                    try {reduced=Enlarged(full);}
                    finally {context.Unmap(staging,0);}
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
                    if(signature==hash){Consumed();return;}
                    signature=hash;
                    int bytes=columns*bpp;
                    for(int y=0;y<rows;y++)
                        Buffer.MemoryCopy((byte*)mapped.DataPointer+y*mapped.RowPitch,(byte*)output+y*bytes,bytes,bytes);
                }finally{context.Unmap(readback,0);}
                notify(frame.SystemRelativeTime.Ticks/10,half);
            } catch(Exception ex){error(ex.Message);}
        }
    }
    public void Dispose()
    {
        lock(gate){if(closed)return;closed=true;}
        if(pool!=null)pool.FrameArrived-=Arrived;
        session?.Dispose();
        pool?.Dispose();
        mipView?.Dispose();
        mipSource?.Dispose();
        small?.Dispose();
        staging?.Dispose();
        runtimeDevice?.Dispose();
        context?.Dispose();
        device?.Dispose();
    }
}
