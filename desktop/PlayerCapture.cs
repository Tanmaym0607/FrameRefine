using System;
using System.Collections.Generic;
using System.Diagnostics;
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
// Three steps overlap, so that a 60 FPS source stays at 60 while each of them
// takes less than a frame: the capture callback only starts a GPU copy, a
// reader thread waits for it and fills a slot of the shared buffer, and the
// page uploads that slot and gives it back.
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
    // A copy on its way from the GPU. Small holds the same picture at half size.
    sealed class Shot(Texture full):IDisposable
    {
        public readonly Texture Full=full;
        public Texture? Small;
        // 10-bit HDR, made instead of the full copy when nothing needs more.
        public Texture? Packed;
        public readonly AutoResetEvent Done=new(false);
        // How long the graphics card worked on this copy, for the log.
        public ID3D11Query? Clock,Begin,End;
        public long Time,Started;
        // Half: only the small copy was made.
        public bool Inspect,Half,Pack;
        // Newer pictures that this one replaced before the reader saw them.
        public int Skipped;
        public void Dispose(){Full.Dispose();Small?.Dispose();Packed?.Dispose();Clock?.Dispose();Begin?.Dispose();End?.Dispose();Done.Dispose();}
    }
    public const int Slots=3;
    readonly Shot[] shots=new Shot[3];
    // Free, and waiting for the reader with the oldest first.
    readonly Queue<Shot> free=new();
    readonly LinkedList<Shot> queued=new();
    readonly AutoResetEvent work=new(false),returned=new(false);
    readonly Thread reader;
    readonly object slotGate=new();
    int usedSlots;
    readonly long[] sentAt=new long[Slots];
    readonly HdrPacker? packer;
    volatile bool packing;
    readonly ID3D11DeviceContext3? signals;
    readonly Texture? mipSource;
    readonly ID3D11ShaderResourceView? mipView;
    readonly Box crop;
    readonly IntPtr output;
    readonly int width,height,bpp,slotBytes;
    // Rows start at a multiple of 256 bytes, so that the page can hand a slot to
    // the GPU in one piece. player.js expects the same.
    static int Pitch(int bytes)=>(bytes+255)/256*256;
    public static int SlotBytes(int width,int height,bool hdr)=>checked(Pitch(width*(hdr?8:4))*height);
    public readonly record struct Delivery(long Time,bool Half,double Factor,int Slot,int Lost,bool Packed);
    readonly Action<Delivery> notify;
    readonly bool native,browser;
    double factor=1,seen=-1;
    volatile bool reduced;
    // Pictures skipped since the last one that was sent.
    int inspected,missed;
    long lastSent;
    public volatile bool Paused;
    readonly Action<string> error;
    volatile bool closed;
    ulong signature,lastHash;
    // Counters for browser-status.json, since the last Report().
    int arrived,same,delivered,dropped,twins;
    // Windows reports more than the video, such as the page's own controls. Such
    // an extra update is no motion, and must not count as a frame. See FrameFilter.
    readonly FrameFilter filter=new();
    uint[] samples=[];
    // For Report(): the part of the picture that changed, in sent and in left
    // out pictures, and how many were sent early for the rate of the video.
    double sentChange,extraChange,soonChange;
    int soon;
    double readMs,returnMs,copyMs;
    int timed;
    long reported=Stopwatch.GetTimestamp();
    string adapter="";
    static double Since(long start)=>Stopwatch.GetElapsedTime(start).TotalMilliseconds;
    // What the capture did since the last call. "arrived" counts every update of
    // the window, "same" those without a new picture.
    public string Report()
    {
        lock(slotGate){
            double seconds=Math.Max(.001,Since(reported)/1000);
            reported=Stopwatch.GetTimestamp();
            string text=FormattableString.Invariant($"arrived {arrived/seconds:0.0}/s, same {same/seconds:0.0}/s, twins {twins/seconds:0.0}/s, usual gap {filter.Period:0.0} ms, change {100*sentChange/Math.Max(1,delivered):0.0}% new {100*extraChange/Math.Max(1,twins):0.0}% twins, early {soon/seconds:0.0}/s {100*soonChange/Math.Max(1,soon):0.0}%, delivered {delivered/seconds:0.0}/s, lost {dropped/seconds:0.0}/s, read {readMs/Math.Max(1,delivered):0.0} ms, page {returnMs/Math.Max(1,delivered):0.0} ms, copy {copyMs/Math.Max(1,timed):0.00} ms{(packer?.Direct==true?" direct":"")}, {width}x{height} {(packing?"10-bit":bpp==8?"16-bit":"8-bit")}{(reduced?" half":"")} from {adapter}");
            arrived=same=delivered=dropped=twins=soon=0;
            sentChange=extraChange=soonChange=0;
            readMs=returnMs=copyMs=0;timed=0;
            return text;
        }
    }
    static readonly Guid ItemId=new("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    static readonly Guid TextureId=new("6F15AAF2-D208-4E89-9AB4-489535D34F9C");

    readonly Func<bool> upscale;
    public PlayerCapture(PlayerTarget target,IntPtr output,Func<bool> upscale,Action<Delivery> notify,Action<string> error)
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
        slotBytes=SlotBytes(width,height,target.Hdr);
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
            using(var card=dxgi.GetAdapter())adapter=card.Description.Description;
            // The copy must not wait behind a long shader on the same GPU.
            try{dxgi.GPUThreadPriority=7;}catch(Exception e){Players.Trace("Capture priority "+e.Message);}
            signals=context.QueryInterfaceOrNull<ID3D11DeviceContext3>();
            // HDR video is 10-bit PQ already. Send it that way instead of as half
            // floats, which take twice the bandwidth at every step. Upscaling a
            // browser picture needs finer steps to find its original size.
            if(target.Hdr && (native || browser))
                try{packer=new HdrPacker(device,context,width,height);}
                catch(Exception e){Players.Trace("HDR packing unavailable "+e.Message);}
            var desc=new Texture2DDescription {
                Width=(uint)width,Height=(uint)height,MipLevels=1,ArraySize=1,
                Format=packer!=null && native?Format.R10G10B10A2_UNorm:target.Hdr?Format.R16G16B16A16_Float:Format.B8G8R8A8_UNorm,
                Usage=ResourceUsage.Staging,CPUAccessFlags=CpuAccessFlags.Read,SampleDescription=new SampleDescription(1,0)
            };
            for(int i=0;i<shots.Length;i++)free.Enqueue(shots[i]=new Shot(device.CreateTexture2D(desc)));
            foreach(var shot in shots){
                shot.Clock=device.CreateQuery(new QueryDescription(QueryType.TimestampDisjoint));
                shot.Begin=device.CreateQuery(new QueryDescription(QueryType.Timestamp));
                shot.End=device.CreateQuery(new QueryDescription(QueryType.Timestamp));
            }
            if(packer!=null && !native){
                var packed=desc;
                packed.Format=Format.R10G10B10A2_UNorm;
                foreach(var shot in shots)shot.Packed=device.CreateTexture2D(packed);
            }
            // A browser picture always goes at full size. See Deliver.
            if(!native && !browser && width>=1600 && height>=900 && width%2==0 && height%2==0){
                desc.Width/=2;desc.Height/=2;
                foreach(var shot in shots)shot.Small=device.CreateTexture2D(desc);
                desc.Width*=2;desc.Height*=2;
                desc.Usage=ResourceUsage.Default;
                desc.BindFlags=BindFlags.ShaderResource|BindFlags.RenderTarget;
                desc.CPUAccessFlags=CpuAccessFlags.None;
                desc.MipLevels=2;
                desc.MiscFlags=ResourceOptionFlags.GenerateMips;
                mipSource=device.CreateTexture2D(desc);
                mipView=device.CreateShaderResourceView(mipSource);
            }
            reader=new Thread(Read){IsBackground=true,Name="Capture reader",Priority=ThreadPriority.AboveNormal};
            reader.Start();
            pool=Direct3D11CaptureFramePool.CreateFreeThreaded(runtimeDevice,
                target.Hdr?DirectXPixelFormat.R16G16B16A16Float:DirectXPixelFormat.B8G8R8A8UIntNormalized,3,item.Size);
            session=pool.CreateCaptureSession(item);
            session.IsCursorCaptureEnabled=false;
            BrowserVideo.HideBorder(session);
            EveryUpdate(session);
            pool.FrameArrived+=Arrived;
            session.StartCapture();
        }catch{Dispose();throw;}
    }

    // Windows 11 24H2 limits a capture to about 60 updates a second unless told
    // otherwise. On a 144 or 165 Hz display that drops frames of a 60 FPS video,
    // because the limit is rounded up to whole refreshes: 48 or 55 a second.
    static unsafe void EveryUpdate(GraphicsCaptureSession session)
    {
        try {
            var id=new Guid("67C0EA62-1F85-5061-925A-239BE0AC09CB");
            var native=((IWinRTObject)session).NativeObject.ThisPtr;
            if(Marshal.QueryInterface(native,in id,out var pointer)!=0)return;
            try {
                // IUnknown (3), IInspectable (3), get_MinUpdateInterval, put_MinUpdateInterval
                var put=(delegate* unmanaged[Stdcall]<IntPtr,long,int>)(*(void***)pointer)[7];
                int result=put(pointer,TimeSpan.TicksPerMillisecond);
                if(result<0)Players.Trace("Capture interval "+result.ToString("x"));
            }finally{Marshal.Release(pointer);}
        }catch(Exception e){Players.Trace("Capture interval "+e.Message);}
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
                if(frame==null)return;
                Interlocked.Increment(ref arrived);
                if(Paused || frame.ContentSize.Width<crop.Right || frame.ContentSize.Height<crop.Bottom)return;
                using var surface=frame.Surface;
                var access=surface.As<Access>();
                using var input=new Texture(access.GetInterface(TextureId));
                if(free.TryDequeue(out var shot))shot.Skipped=0;
                else{
                    // The reader is behind. Replace the newest picture that it has not
                    // started, because a paused video sends nothing after this one.
                    if(queued.Last==null)return;
                    shot=queued.Last.Value;
                    queued.RemoveLast();
                    shot.Skipped++;
                }
                shot.Time=frame.SystemRelativeTime.Ticks/10;
                shot.Started=Stopwatch.GetTimestamp();
                Copy(input,shot);
                queued.AddLast(shot);
                work.Set();
            } catch(Exception ex){error(ex.Message);}
        }
    }

    // Starts the copy and returns. Shot.Done tells the reader when it is ready.
    void Copy(Texture input,Shot shot)
    {
        bool allowReduction=!native && upscale();
        if(!allowReduction){reduced=false;factor=1;inspected=0;}
        shot.Inspect=allowReduction && inspected++%90==0;
        shot.Half=!shot.Inspect && reduced && shot.Small!=null;
        shot.Pack=packer!=null && (native || !allowReduction);
        packing=shot.Pack;
        context.Begin(shot.Clock);
        context.End(shot.Begin);
        if(shot.Pack){
            packer!.Pack(input,crop);
            context.CopyResource(shot.Packed??shot.Full,packer.Result);
        }else if(!shot.Half)context.CopySubresourceRegion(shot.Full,0,0,0,0,input,0,crop);
        if(shot.Small!=null && (shot.Inspect || shot.Half)){
            context.CopySubresourceRegion(mipSource!,0,0,0,0,input,0,crop);
            context.GenerateMips(mipView!);
            context.CopySubresourceRegion(shot.Small,0,0,0,0,mipSource!,1);
        }
        context.End(shot.End);
        context.End(shot.Clock);
        shot.Done.Reset();
        if(signals!=null)signals.Flush1(ContextType.All,shot.Done.SafeWaitHandle.DangerousGetHandle());
        else context.Flush();
    }

    void Read()
    {
        while(!closed){
            work.WaitOne();
            while(!closed){
                Shot shot;
                lock(gate){
                    if(queued.First==null)break;
                    shot=queued.First.Value;
                    queued.RemoveFirst();
                }
                try {
                    // Without the event, Map below waits for the GPU instead.
                    if(signals!=null)shot.Done.WaitOne(200);
                    Timed(shot);
                    if(!Deliver(shot,false)){
                        // A twin only counts when no other picture follows it, for
                        // example the last one before a pause.
                        bool followed;
                        lock(gate)followed=queued.First!=null;
                        if(!followed){
                            work.WaitOne((int)Math.Clamp(filter.Period*1.3,8,60));
                            lock(gate)followed=queued.First!=null;
                        }
                        if(followed)Interlocked.Increment(ref twins);
                        else if(!closed)Deliver(shot,true);
                    }
                }catch(Exception ex){if(!closed)error(ex.Message);}
                lock(gate)free.Enqueue(shot);
            }
        }
    }

    // Never waits. A copy whose clock is not ready yet is left out.
    void Timed(Shot shot)
    {
        lock(gate){
            if(closed ||
                !context.GetData(shot.Clock!,AsyncGetDataFlags.DoNotFlush,out QueryDataTimestampDisjoint clock) || clock.Disjoint || clock.Frequency==0 ||
                !context.GetData(shot.Begin!,AsyncGetDataFlags.DoNotFlush,out ulong begin) ||
                !context.GetData(shot.End!,AsyncGetDataFlags.DoNotFlush,out ulong end) || end<begin)return;
            double ms=1000.0*(end-begin)/clock.Frequency;
            lock(slotGate){copyMs+=ms;timed++;}
        }
    }

    MappedSubresource Map(Texture texture)
    {
        lock(gate)return context.Map(texture,0,MapMode.Read,Vortice.Direct3D11.MapFlags.None);
    }
    void Unmap(Texture texture){lock(gate)context.Unmap(texture,0);}

    // Returns false for a twin, without sending it, unless the caller insists.
    unsafe bool Deliver(Shot shot,bool insist)
    {
        if(!insist)missed+=shot.Skipped;
        bool half=shot.Half;
        if(shot.Inspect){
            var full=Map(shot.Full);
            double next;
            try {next=Shrinkable(full);}
            finally {Unmap(shot.Full);}
            // Follow scene changes only when two checks agree.
            if(next==0)inspected=80;
            else if(seen<0 || next==seen)factor=next;
            if(next>0)seen=next;
            // The renderer needs every pixel to undo a browser's enlargement.
            half=reduced=shot.Small!=null && factor>=2;
        }
        double scale=factor;
        var readback=half?shot.Small!:shot.Pack?shot.Packed??shot.Full:shot.Full;
        int size=shot.Pack?4:bpp;
        var mapped=Map(readback);
        int rows=half?height/2:height,columns=half?width/2:width;
        int slot;
        double changeOf;
        try {
            // Detect duplicate compositor frames and paused playback
            // before touching the large buffer shared with WebView2.
            ulong hash=14695981039346656037;
            int needed=((rows+11)/17)*((columns+15)/23),at=0,changed=0;
            bool known=samples.Length==needed;
            if(!known)samples=new uint[needed];
            double share=1;
            if(known){
                for(int y=5;y<rows;y+=17){
                    byte* src=(byte*)mapped.DataPointer+y*mapped.RowPitch;
                    for(int x=7;x<columns;x+=23)if(samples[at++]!=*(uint*)(src+x*size))changed++;
                }
                at=0;
                share=changed/(double)needed;
                if(changed>0 && !insist && filter.Extra(shot.Time/1000.0,share,missed==0)){
                    lock(slotGate)extraChange+=share;
                    return false;
                }
            }
            for(int y=5;y<rows;y+=17){
                byte* src=(byte*)mapped.DataPointer+y*mapped.RowPitch;
                for(int x=7;x<columns;x+=23){
                    uint value=*(uint*)(src+x*size);
                    samples[at++]=value;
                    hash=(hash^value)*1099511628211;
                }
            }
            bool fresh=lastHash!=hash;
            lastHash=hash;
            if(signature==hash){Interlocked.Increment(ref same);return true;}
            while((slot=Take())<0){
                // Every slot is still with the page. Move on to a newer picture.
                lock(gate)if(queued.Count>0){if(fresh)missed++;return true;}
                if(closed)return true;
                returned.WaitOne(20);
            }
            signature=hash;
            int bytes=columns*size,pitch=Pitch(bytes);
            byte* target=(byte*)output+(long)slot*slotBytes;
            if(mapped.RowPitch==pitch)Buffer.MemoryCopy((void*)mapped.DataPointer,target,(long)pitch*rows,(long)pitch*rows);
            else for(int y=0;y<rows;y++)
                Buffer.MemoryCopy((byte*)mapped.DataPointer+y*mapped.RowPitch,target+(long)y*pitch,bytes,bytes);
            changeOf=share;
        }finally{Unmap(readback);}
        double gap=(shot.Time-lastSent)/1000.0;
        int gone=(int)filter.Missed(gap,missed);
        lastSent=shot.Time;missed=0;
        lock(slotGate){
            sentChange+=changeOf;
            if(gap<.6*filter.Period){soon++;soonChange+=changeOf;}
            delivered++;
            dropped+=gone;
            readMs+=Since(shot.Started);
            sentAt[slot]=Stopwatch.GetTimestamp();
        }
        notify(new(shot.Time,half,scale,slot,gone,shot.Pack));
        return true;
    }
    int Take()
    {
        lock(slotGate){
            for(int i=0;i<Slots;i++)if((usedSlots&1<<i)==0){
                usedSlots|=1<<i;
                sentAt[i]=0;
                return i;
            }
            return -1;
        }
    }
    // The page has uploaded this slot, or skipped it.
    public void Consumed(int slot)
    {
        if(slot is <0 or >=Slots)return;
        lock(slotGate){
            if((usedSlots&1<<slot)!=0 && sentAt[slot]!=0)returnMs+=Since(sentAt[slot]);
            usedSlots&=~(1<<slot);
        }
        returned.Set();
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
        // The reader writes to memory that the caller releases after this.
        work.Set();returned.Set();
        if(reader?.IsAlive==true)reader.Join();
        // The GPU still signals the copies that it has not finished.
        if(signals!=null)foreach(var shot in queued)shot.Done.WaitOne(100);
        session?.Dispose();
        pool?.Dispose();
        packer?.Dispose();
        mipView?.Dispose();
        mipSource?.Dispose();
        foreach(var shot in shots)shot?.Dispose();
        signals?.Dispose();
        runtimeDevice?.Dispose();
        context?.Dispose();
        device?.Dispose();
        work.Dispose();returned.Dispose();
    }
}
