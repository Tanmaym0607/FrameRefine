using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace FrameRefine;

// FrameRefine.exe --ai-test <folder>: how fast is a model on the AI cores, and
// is its picture right? Each model runs in a process of its own.
static unsafe class AiTest
{
    // The whole test, in milliseconds.
    const long Limit=340000;
    record Result(string Model,string? Error,double Start,double First,double Frame,double Slowest,double Match,int Height,int Width);

    public static void Run(string folder,string? model=null)
    {
        if(model!=null){One(folder,model);return;}
        string report=Path.Combine(folder,"report.json"),log=Path.Combine(folder,"progress.txt");
        void Say(string text)=>File.AppendAllText(log,text+Environment.NewLine);
        File.WriteAllText(log,"");
        var all=new List<JsonElement>();
        void Report()=>File.WriteAllText(report,JsonSerializer.Serialize(all,new JsonSerializerOptions{WriteIndented=true}));
        // A wrong picture does not count, however fast it is.
        static bool Right(Result? r)=>r is {Error:null} && (r.Match==0 || r.Match>35);
        try{
            int shown=-10;
            if(!AiPackage.Installed)Say("Downloading "+AiPackage.Missing+" MB of NVIDIA's AI engine, once...");
            AiPackage.Install(p=>{if(p>=shown+10){shown=p;Say("  "+p+"%");}}).GetAwaiter().GetResult();
            var limit=Stopwatch.StartNew();
            var done=new Dictionary<string,Result>();
            // The planes versions take the picture as numbers, for the case that
            // whole numbers do not work on the card.
            string planes="";
            Result? Measure(string kind,string size="512x512")
            {
                string name=kind+(kind.StartsWith("try-")?"":planes+"-"+size);
                if(done.TryGetValue(name,out var known))return known;
                // The best comes first, so what does not fit in the time matters least.
                int left=(int)Math.Min(120000,Limit-limit.ElapsedMilliseconds);
                if(left<5000){Say("Left out "+name+", the time is over.");return null;}
                string part=Path.Combine(folder,name+".json");
                Say("Testing "+name+"...");
                File.Delete(part);
                var start=new ProcessStartInfo(Environment.ProcessPath!){UseShellExecute=false,CreateNoWindow=true,RedirectStandardError=true,RedirectStandardOutput=true};
                foreach(var a in new[]{"--ai-test",folder,name})start.ArgumentList.Add(a);
                using var child=Process.Start(start)!;
                var notes=new System.Text.StringBuilder();
                void Note(object _,DataReceivedEventArgs e){if(e.Data!=null)lock(notes)notes.AppendLine(e.Data);}
                child.ErrorDataReceived+=Note;child.OutputDataReceived+=Note;child.BeginErrorReadLine();child.BeginOutputReadLine();
                bool ended=child.WaitForExit(left);
                if(!ended){child.Kill(true);child.WaitForExit(5000);}
                string text=File.Exists(part)?File.ReadAllText(part):JsonSerializer.Serialize(new Result(name,ended?"Stopped with code "+child.ExitCode:"Took more than "+left/1000+" seconds",0,0,0,0,0,0,0));
                File.Delete(part);
                all.Add(JsonSerializer.Deserialize<JsonElement>(text));
                var r=JsonSerializer.Deserialize<Result>(text)!;
                Say(r.Error!=null?"  "+r.Error:$"  {r.Frame:0.0} ms, start {r.Start/1000:0.0} s"+(r.Match>0?$", picture {r.Match:0.0} dB":""));
                lock(notes)File.WriteAllText(Path.Combine(folder,name+".log"),(r.Error??"")+Environment.NewLine+notes);
                Report();
                // The larger models take 70 MB each.
                try{if(!name.StartsWith("try-"))File.Delete(Path.Combine(folder,name+".onnx"));}catch(IOException){}catch(UnauthorizedAccessException){}
                return done[name]=r;
            }
            // First the current model, then the same sums in other orders, see AiPlan.
            var now=Measure("fp8");
            if(now?.Error!=null){planes="-planes";if(Measure("fp8")?.Error!=null)planes="";}
            foreach(var own in Directory.GetFiles(folder,"try-*.onnx"))Measure(Path.GetFileNameWithoutExtension(own));
            var good=new List<(string Kind,double Frame)>();
            void Try(string plan)
            {
                var r=Measure("fp8-"+plan);
                if(Right(r))good.Add((plan,r!.Frame));
            }
            foreach(var plan in new[]{"a","b","c","d"})Try(plan);
            // What helped alone may help together.
            double plain=good.Find(g=>g.Kind=="a").Frame;
            var helped=good.Where(g=>g.Kind!="a" && g.Frame<.97*plain).OrderBy(g=>g.Frame).Select(g=>g.Kind).ToList();
            // "d" changes nothing in "c", so only the faster of the two goes on.
            if(helped.Contains("c") && helped.Contains("d"))helped.Remove(helped.Last(k=>k is "c" or "d"));
            if(helped.Count>1)Try(string.Concat(helped.Order()));
            good.Sort((a,b)=>a.Frame.CompareTo(b.Frame));
            if(good.Count>0){
                string best="fp8-"+good[0].Kind;
                // NVIDIA can record all steps once and replay them.
                var replay=Measure(best+"-replay");
                string extra=Right(replay) && replay!.Frame<good[0].Frame?"-replay":"";
                Measure(best+extra,"1152x1984");
                if(good.Count>1)Measure("fp8-"+good[1].Kind+extra,"1152x1984");
                Measure("16bit-"+good[0].Kind);
            }
            Measure("16bit");Measure("fp8","1152x1984");
            foreach(var (name,r) in done)if(r.Error==null)Say($"{name}: {r.Frame:0.0} ms");
            Say("Finished.");
        }catch(Exception e){Say("Stopped: "+e.Message);}
        Report();
    }

    // The name ends with height x width of the picture that goes in.
    static void One(string folder,string name)
    {
        string part=Path.Combine(folder,name+".json");
        var size=name[(name.LastIndexOf('-')+1)..].Split('x');
        bool planes=name.Contains("planes") || name.StartsWith("try-");
        // fp8-c-replay-512x512: the kind of numbers, the order of the steps, extras.
        var words=name.Split('-');
        var plan=words.Length>2?AiPlan.Named(words[1]):null;
        var settings=new Dictionary<string,string>();
        if(words.Contains("replay"))settings["enable_cuda_graph"]="1";
        int h=int.Parse(size[0]),w=int.Parse(size[1]),oh=2*h-128,ow=2*w-128;
        Result result;
        try{
            var clock=Stopwatch.StartNew();
            // The same model as the app makes from the trained weights.
            string file=Path.Combine(folder,name+".onnx");
            if(!name.StartsWith("try-"))File.WriteAllBytes(file,new AiModel(Path.Combine(Bridge.Folder,"transformer","max.frt")).Write(h,w,oh,ow,name.StartsWith("fp8"),true,!planes,plan));
            using var engine=new AiEngine(Path.Combine(AiPackage.Folder,"onnxruntime.dll"),file,true,settings);
            double started=clock.Elapsed.TotalMilliseconds;
            byte* x=(byte*)NativeMemory.AllocZeroed((nuint)(4L*h*w)),y=(byte*)NativeMemory.AllocZeroed((nuint)(4L*oh*ow));
            string sample=Path.Combine(folder,$"in-{h}x{w}.rgb"),wanted=Path.Combine(folder,$"out-{h}x{w}.rgb");
            byte[]? picture=File.Exists(sample)?File.ReadAllBytes(sample):null;
            for(long i=0;i<(long)h*w;i++){for(int c=0;c<3;c++)x[4*i+c]=picture!=null?picture[3*i+c]:(byte)(i%w/7+i/w/5+40*c);x[4*i+3]=255;}
            long inside=(long)h*w,outside=(long)oh*ow;
            Half* p=null,q=null;nint a,b;
            if(planes){
                p=(Half*)NativeMemory.AllocZeroed((nuint)(6*inside));q=(Half*)NativeMemory.AllocZeroed((nuint)(6*outside));
                for(long i=0;i<inside;i++)for(int c=0;c<3;c++)p[c*inside+i]=(Half)(x[4*i+c]/255f);
                a=engine.Tensor(p,(nuint)(6*inside),new long[]{1,3,h,w},true);b=engine.Tensor(q,(nuint)(6*outside),new long[]{1,3,oh,ow},true);
            }else{
                a=engine.Pixels(x,h,w);b=engine.Pixels(y,oh,ow);
            }
            clock.Restart();engine.Run(a,b);double first=clock.Elapsed.TotalMilliseconds;
            var times=new List<double>();
            var whole=Stopwatch.StartNew();
            while(times.Count<5 || times.Count<60 && whole.ElapsedMilliseconds<3000){clock.Restart();engine.Run(a,b);times.Add(clock.Elapsed.TotalMilliseconds);}
            times.Sort();
            if(planes)for(long i=0;i<outside;i++)for(int c=0;c<3;c++)y[4*i+c]=(byte)Math.Clamp(Math.Round(255*(double)q[c*outside+i]),0,255);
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
