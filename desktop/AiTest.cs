using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace FrameRefine;

// FrameRefine.exe --ai-test <folder>: how fast is a model on the AI cores, and
// is its picture right? Each model runs in a process of its own.
static unsafe class AiTest
{
    record Result(string Model,string? Error,double Start,double First,double Frame,double Slowest,double Match,int Height,int Width);

    public static void Run(string folder,string? model=null)
    {
        if(model!=null){One(folder,model);return;}
        string report=Path.Combine(folder,"report.json"),log=Path.Combine(folder,"progress.txt");
        void Say(string text)=>File.AppendAllText(log,text+Environment.NewLine);
        File.WriteAllText(log,"");
        var all=new List<JsonElement>();
        try{
            int shown=-10;
            if(!AiPackage.Installed)Say("Downloading NVIDIA's AI engine, 77 MB, once...");
            AiPackage.Install(p=>{if(p>=shown+10){shown=p;Say("  "+p+"%");}}).GetAwaiter().GetResult();
            foreach(var name in new[]{"16bit-512x512","fp8-512x512","16bit-1152x1984","fp8-1152x1984"}){
                string part=Path.Combine(folder,name+".json");
                Say("Testing "+name+"...");
                File.Delete(part);
                var start=new ProcessStartInfo(Environment.ProcessPath!){UseShellExecute=false,CreateNoWindow=true};
                foreach(var a in new[]{"--ai-test",folder,name})start.ArgumentList.Add(a);
                using var child=Process.Start(start)!;
                bool ended=child.WaitForExit(240000);
                if(!ended)child.Kill(true);
                string text=File.Exists(part)?File.ReadAllText(part):JsonSerializer.Serialize(new Result(name,ended?"Stopped with code "+child.ExitCode:"Took more than 4 minutes",0,0,0,0,0,0,0));
                File.Delete(part);
                all.Add(JsonSerializer.Deserialize<JsonElement>(text));
                var r=JsonSerializer.Deserialize<Result>(text)!;
                Say(r.Error!=null?"  "+r.Error:$"  {r.Frame:0.0} ms, start {r.Start/1000:0.0} s"+(r.Match>0?$", picture {r.Match:0.0} dB":""));
            }
            Say("Finished.");
        }catch(Exception e){Say("Stopped: "+e.Message);}
        File.WriteAllText(report,JsonSerializer.Serialize(all,new JsonSerializerOptions{WriteIndented=true}));
    }

    // The name ends with height x width of the picture that goes in.
    static void One(string folder,string name)
    {
        string part=Path.Combine(folder,name+".json");
        var size=name[(name.LastIndexOf('-')+1)..].Split('x');
        int h=int.Parse(size[0]),w=int.Parse(size[1]),oh=2*h-128,ow=2*w-128;
        Result result;
        try{
            var clock=Stopwatch.StartNew();
            // The same model as the app makes from the trained weights.
            string file=Path.Combine(folder,name+".onnx");
            File.WriteAllBytes(file,new AiModel(Path.Combine(Bridge.Folder,"transformer","max.frt")).Write(h,w,oh,ow,name.StartsWith("fp8")));
            using var engine=new AiEngine(Path.Combine(AiPackage.Folder,"onnxruntime.dll"),file,true);
            double started=clock.Elapsed.TotalMilliseconds;
            byte* x=(byte*)NativeMemory.AllocZeroed((nuint)(4L*h*w)),y=(byte*)NativeMemory.AllocZeroed((nuint)(4L*oh*ow));
            string sample=Path.Combine(folder,$"in-{h}x{w}.rgb"),wanted=Path.Combine(folder,$"out-{h}x{w}.rgb");
            byte[]? picture=File.Exists(sample)?File.ReadAllBytes(sample):null;
            for(long i=0;i<(long)h*w;i++){for(int c=0;c<3;c++)x[4*i+c]=picture!=null?picture[3*i+c]:(byte)(i%w/7+i/w/5+40*c);x[4*i+3]=255;}
            nint a=engine.Bytes(x,(nuint)(4L*h*w),new long[]{1,h,w,4}),b=engine.Bytes(y,(nuint)(4L*oh*ow),new long[]{1,oh,ow,4});
            clock.Restart();engine.Run(a,b);double first=clock.Elapsed.TotalMilliseconds;
            var times=new List<double>();
            var whole=Stopwatch.StartNew();
            while(times.Count<5 || times.Count<60 && whole.ElapsedMilliseconds<4000){clock.Restart();engine.Run(a,b);times.Add(clock.Elapsed.TotalMilliseconds);}
            times.Sort();
            double match=0;
            if(picture!=null && File.Exists(wanted)){
                var want=File.ReadAllBytes(wanted);double sum=0;long n=(long)oh*ow;
                for(long i=0;i<n;i++)for(int c=0;c<3;c++){double d=y[4*i+c]-want[3*i+c];sum+=d*d;}
                match=sum==0?99:10*Math.Log10(65025/(sum/(3*n)));
            }
            result=new(name,null,started,first,times[times.Count/2],times[^1],match,h,w);
        }catch(Exception e){result=new(name,e.Message,0,0,0,0,0,h,w);}
        File.WriteAllText(part,JsonSerializer.Serialize(result));
    }
}
