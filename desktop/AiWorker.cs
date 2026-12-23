using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace FrameRefine;

// FrameRefine.exe --ai-engine: enlarges pictures on the AI cores, in a process
// of its own. Orders come in as lines of JSON and so do the answers. The
// pictures lie in memory that the page, the app and this process share.
//   {"cmd":"open","model":file,"cache":folder,"input":memory,"inputSize":n,"output":memory,"outputSize":n,
//    "width":w,"height":h,"passes":1 or 2,"fp8":true}
//   {"cmd":"frame"}     input is RGBA, w x h. output gets it 2 or 4 times as large.
//   {"cmd":"stop"}      gives up the frame between two parts.
static unsafe class AiWorker
{
    [DllImport("kernel32.dll",SetLastError=true)] static extern nint MapViewOfFile(nint mapping,uint access,uint high,uint low,nuint bytes);

    public sealed record Order(string Cmd,string? Model=null,string? Cache=null,string? Input=null,long InputSize=0,string? Output=null,long OutputSize=0,
        int Width=0,int Height=0,int Passes=1,bool Any=false,bool Fp8=true,string? Library=null);

    static volatile bool stopped;

    public static void Run()
    {
        using var output=new StreamWriter(Console.OpenStandardOutput()){AutoFlush=true};
        void Say(object answer){lock(output)output.WriteLine(JsonSerializer.Serialize(answer,Json));}
        using var orders=new System.Collections.Concurrent.BlockingCollection<Order>();
        // Reads on its own, so that stop arrives while a frame is calculated.
        new System.Threading.Thread(()=>{
            using var input=new StreamReader(Console.OpenStandardInput());
            while(input.ReadLine() is {} line){
                Order? order=null;
                try{order=JsonSerializer.Deserialize<Order>(line,Json);}catch(JsonException){}
                if(order?.Cmd=="stop")stopped=true;else if(order!=null)orders.Add(order);
            }
            // The app is gone.
            Environment.Exit(0);
        }){IsBackground=true}.Start();
        Job? job=null;
        foreach(var order in orders.GetConsumingEnumerable()){
            try{
                var clock=Stopwatch.StartNew();
                if(order.Cmd=="open"){
                    job?.Dispose();job=null;stopped=false;
                    job=new Job(order,text=>Say(new{state="note",text}));
                    Say(new{state="ready",ms=clock.ElapsedMilliseconds,job.Kind,job.Parts});
                }else if(order.Cmd=="frame" && job!=null){
                    stopped=false;
                    bool finished=job.Frame(part=>Say(new{state="part",part,job.Parts}));
                    Say(new{state=finished?"done":"stopped",ms=clock.Elapsed.TotalMilliseconds});
                }
            }catch(Exception e){Say(new{state="failed",text=e.Message});}
        }
    }
    static readonly JsonSerializerOptions Json=new(JsonSerializerDefaults.Web);

    // h:number is a memory handle that the app duplicated into this process.
    // f:path is a file, for tests.
    static byte* Map(string where,long size)
    {
        if(where.StartsWith("h:",StringComparison.Ordinal)){
            nint view=MapViewOfFile((nint)long.Parse(where[2..]),6,0,0,(nuint)size);
            if(view==0)throw new InvalidOperationException("The shared memory cannot be opened.");
            return (byte*)view;
        }
        var file=MemoryMappedFile.CreateFromFile(where[2..],FileMode.Open,null,size);
        byte* at=null;file.CreateViewAccessor(0,size).SafeMemoryMappedViewHandle.AcquirePointer(ref at);
        return at;
    }

    // One model with memory for the picture that goes in and the one that comes out.
    sealed class Stage : IDisposable
    {
        public readonly int H,W,OutH,OutW;
        public readonly byte* In,Out;
        readonly bool own;
        readonly AiEngine engine;
        readonly nint a,b;
        // whole: the engine writes straight into the finished picture.
        public Stage(string library,string model,int H,int W,int outH,int outW,byte* whole,IReadOnlyDictionary<string,string> settings,bool rtx)
        {
            (this.H,this.W,OutH,OutW)=(H,W,outH,outW);
            engine=new AiEngine(library,model,rtx,settings);
            nuint size=(nuint)(4L*H*W),large=(nuint)(4L*outH*outW);
            In=(byte*)NativeMemory.AlignedAlloc(size,64);
            own=whole==null;Out=own?(byte*)NativeMemory.AlignedAlloc(large,64):whole;
            a=engine.Bytes(In,size,new long[]{1,H,W,4});b=engine.Bytes(Out,large,new long[]{1,outH,outW,4});
        }
        public void Run()=>engine.Run(a,b);
        public void Dispose(){engine.Dispose();NativeMemory.AlignedFree(In);if(own)NativeMemory.AlignedFree(Out);}
    }

    sealed class Job : IDisposable
    {
        readonly byte* input,output;
        readonly byte* between;
        readonly int width,height,passes;
        readonly Stage stage;
        public string Kind {get;}
        public int Parts {get;}

        public Job(Order o,Action<string> note)
        {
            (width,height,passes)=(o.Width,o.Height,o.Passes);
            long pixels=(long)width*height;
            if(width<1 || height<1 || width>8192 || height>8192 || passes is not (1 or 2))throw new ArgumentException("Wrong picture size.");
            if(o.InputSize<4*pixels || o.OutputSize<4*pixels*(passes==1?4:16))throw new ArgumentException("Wrong memory size.");
            input=Map(o.Input!,o.InputSize);output=Map(o.Output!,o.OutputSize);
            var model=new AiModel(o.Model!);
            bool rtx=o.Library==null;
            string library=o.Library??Path.Combine(AiPackage.Folder,"onnxruntime.dll"),models=Path.Combine(o.Cache!,model.Key),built=Path.Combine(o.Cache!,"engines");
            Directory.CreateDirectory(models);Directory.CreateDirectory(built);
            var settings=new Dictionary<string,string>{["nv_runtime_cache_path"]=built};
            Exception? last=null;
            // Whole frames first. If the card has too little memory or cannot do
            // FP8, try smaller parts and 16 bits.
            foreach(var (H,W) in o.Any?Prepared(width,height):Sizes(width,height)){
                foreach(bool eight in o.Fp8?new[]{true,false}:new[]{false}){
                    int outH=2*H-4*AiModel.Pad,outW=2*W-4*AiModel.Pad;
                    if(!o.Any)(outH,outW)=(Math.Min(outH,2*height*passes),Math.Min(outW,2*width*passes));
                    bool whole=outH==2*height && outW==2*width && passes==1;
                    string file=Path.Combine(models,$"{H}x{W}-{outH}x{outW}-{(eight?"fp8":rtx?"16":"32")}.onnx");
                    try{
                        if(!File.Exists(file)){
                            File.WriteAllBytes(file+".part",model.Write(H,W,outH,outW,eight,rtx));
                            File.Move(file+".part",file,true);
                        }
                        var made=new Stage(library,file,H,W,outH,outW,whole?output:null,settings,rtx);
                        // Memory is only taken when the model runs.
                        try{new Span<byte>(made.In,4*H*W).Fill(128);made.Run();}catch{made.Dispose();throw;}
                        stage=made;Kind=eight?"FP8":rtx?"16-bit":"32-bit";
                        Parts=Count(width,height);
                        if(passes==2){between=(byte*)NativeMemory.AlignedAlloc((nuint)(16*pixels),64);Parts+=Count(2*width,2*height);}
                        return;
                    }catch(InvalidOperationException e){last=e;note(e.Message);}
                }
            }
            throw last??new InvalidOperationException("The AI engine cannot start.");
        }
        // For pictures. The engine is built once for each size, which takes a while.
        static IEnumerable<(int H,int W)> Prepared(int width,int height)
        {
            var sizes=new[]{(320,320),(576,576),height>width?(1088,576):(576,1088),height>width?(1984,1152):(1152,1984)};
            int at=Array.FindIndex(sizes,s=>s.Item1-2*AiModel.Pad>=height && s.Item2-2*AiModel.Pad>=width);
            for(int i=at<0?sizes.Length-1:at;i>=0;i--)yield return sizes[i];
        }
        // Whole, then halves of the longer side, never below 256.
        static IEnumerable<(int H,int W)> Sizes(int width,int height)
        {
            int H=AiModel.Round64(height),W=AiModel.Round64(width);
            // More than a 1080p frame at once needs too much memory everywhere.
            while((long)H*W>1152L*1984)Halve(ref H,ref W);
            for(int i=0;i<3;i++){
                yield return (H,W);
                if(Math.Max(H,W)<=256)yield break;
                Halve(ref H,ref W);
            }
        }
        static void Halve(ref int H,ref int W)
        {
            int Half(int n)=>Math.Max(256,AiModel.Round64((n-2*AiModel.Pad+1)/2));
            if(H>=W)H=Half(H);else W=Half(W);
        }
        int StepH=>stage.OutH/2;
        int StepW=>stage.OutW/2;
        int Count(int w,int h)=>((w+StepW-1)/StepW)*((h+StepH-1)/StepH);

        public bool Frame(Action<int> part)
        {
            int done=0;
            if(passes==1)return Double(input,width,height,output,ref done,part);
            return Double(input,width,height,between,ref done,part) && Double(between,2*width,2*height,output,ref done,part);
        }
        bool Double(byte* from,int w,int h,byte* to,ref int done,Action<int> part)
        {
            for(int y=0;y<h;y+=StepH)for(int x=0;x<w;x+=StepW){
                if(stopped)return false;
                Fill(from,w,h,x-AiModel.Pad,y-AiModel.Pad);
                stage.Run();
                if(stage.Out!=to){
                    int rows=Math.Min(stage.OutH,2*(h-y)),bytes=4*Math.Min(stage.OutW,2*(w-x));
                    for(int r=0;r<rows;r++)Buffer.MemoryCopy(stage.Out+4L*r*stage.OutW,to+4L*((2L*y+r)*2*w+2*x),bytes,bytes);
                }
                done++;
                if(Parts>1)part(done);
            }
            return true;
        }
        // Copies a part of the picture. Behind its edges it goes on like a mirror.
        void Fill(byte* from,int w,int h,int left,int top)
        {
            int inside=Math.Max(0,-left),until=Math.Min(stage.W,w-left);
            var line=new int[stage.W];
            for(int x=0;x<stage.W;x++)line[x]=Mirror(left+x,w);
            nint f=(nint)from,t=(nint)stage.In;int W=stage.W;
            System.Threading.Tasks.Parallel.For(0,stage.H,y=>{
                uint* source=(uint*)f+(long)Mirror(top+y,h)*w,dest=(uint*)t+(long)y*W;
                for(int x=0;x<inside;x++)dest[x]=source[line[x]];
                if(until>inside)Buffer.MemoryCopy(source+left+inside,dest+inside,4L*(until-inside),4L*(until-inside));
                for(int x=Math.Max(inside,until);x<W;x++)dest[x]=source[line[x]];
            });
        }
        static int Mirror(int at,int size)
        {
            if(size==1)return 0;
            at=Math.Abs(at)%(2*size-2);
            return at>=size?2*size-2-at:at;
        }
        public void Dispose()
        {
            stage.Dispose();
            if(between!=null)NativeMemory.AlignedFree(between);
        }
    }
}
