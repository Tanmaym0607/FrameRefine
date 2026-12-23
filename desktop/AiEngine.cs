using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

namespace FrameRefine;

// NVIDIA's part, 81 MB. Downloaded once, never inside the app.
static class AiPackage
{
    public static readonly string Folder=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"FrameRefine","ai","1.23.2");
    sealed record Part(string Name,string Url,string Hash,long Size,string[] Files);
    static readonly Part[] Parts={
        // The CUDA runtime is small but the other part cannot load without it.
        new("CUDA runtime","https://files.pythonhosted.org/packages/59/df/e7c3a360be4f7b93cee39271b792669baeb3846c58a4df6dfcf187a7ffab/nvidia_cuda_runtime_cu12-12.9.79-py3-none-win_amd64.whl",
            "8e018af8fa02363876860388bd10ccb89eb9ab8fb0aa749aaf58430a9f7c4891",3591604,new[]{"cudart64_12.dll"}),
        new("TensorRT for RTX","https://files.pythonhosted.org/packages/fa/0b/07ba42b7cc39bedf36978bec377c7bf829ec8718b0d4d60cd1363dff0501/onnxruntime_trt_rtx-1.23.2-cp313-cp313-win_amd64.whl",
            "6c7e27ed5e029f569d71fe816e763bc7f970c069dc111114b3920a169e1ff9f9",81716984,
            new[]{"onnxruntime.dll","onnxruntime_providers_nv_tensorrt_rtx.dll","onnxruntime_providers_shared.dll","tensorrt_rtx_1_2.dll","tensorrt_onnxparser_rtx_1_2.dll"})
    };
    static bool Has(Part part)=>Array.TrueForAll(part.Files,f=>File.Exists(Path.Combine(Folder,f)));
    public static bool Installed=>Array.TrueForAll(Parts,Has);
    // What is still to be fetched, in MB.
    public static int Missing {get{long sum=0;foreach(var p in Parts)if(!Has(p))sum+=p.Size;return (int)Math.Ceiling(sum/1048576d);}}

    // Fetches what is missing, checks it and unpacks only the libraries and licenses.
    public static async Task Install(Action<int>? progress=null)
    {
        Directory.CreateDirectory(Folder);
        long total=0,done=0;
        foreach(var p in Parts)if(!Has(p))total+=p.Size;
        using var client=new HttpClient{Timeout=TimeSpan.FromMinutes(30)};
        foreach(var p in Parts){
            if(Has(p))continue;
            string file=Path.Combine(Folder,"package.part");
            using(var answer=await client.GetAsync(p.Url,HttpCompletionOption.ResponseHeadersRead)){
                answer.EnsureSuccessStatusCode();
                using var from=await answer.Content.ReadAsStreamAsync();
                using var to=File.Create(file);
                var block=new byte[1<<17];
                for(int n;(n=await from.ReadAsync(block))>0;){await to.WriteAsync(block.AsMemory(0,n));done+=n;progress?.Invoke((int)Math.Min(100,100*done/total));}
            }
            string hash;
            using(var read=File.OpenRead(file))hash=Convert.ToHexString(await SHA256.HashDataAsync(read));
            if(!hash.Equals(p.Hash,StringComparison.OrdinalIgnoreCase)){
                File.Delete(file);
                throw new InvalidDataException("The downloaded AI engine is damaged. Try again.");
            }
            using(var zip=ZipFile.OpenRead(file))
                foreach(var entry in zip.Entries){
                    bool license=entry.Name is "LICENSE" or "License.txt" or "ThirdPartyNotices.txt";
                    if(!license && Array.IndexOf(p.Files,entry.Name)<0)continue;
                    // Under another name first, so that a half written library never counts.
                    string target=Path.Combine(Folder,license?p.Name+" "+entry.Name:entry.Name);
                    entry.ExtractToFile(target+".part",true);
                    File.Move(target+".part",target,true);
                }
            File.Delete(file);
        }
    }
}

// Runs a model on the AI cores of an RTX card through ONNX Runtime and
// TensorRT for RTX. Always in a process of its own: a crash in there must not
// take the app down.
sealed unsafe class AiEngine : IDisposable
{
    // ---- ONNX Runtime's C interface -------------------------------------------
    // One table of functions in a fixed order. New versions only add to its end.
    [StructLayout(LayoutKind.Sequential)] struct Base {public delegate* unmanaged<uint,void**> GetApi;public delegate* unmanaged<byte*> Version;}
    readonly void** api;
    readonly nint env,options,session,memory;
    readonly List<nint> pinned=new();

    static byte[] Utf8(string s)=>Encoding.UTF8.GetBytes(s+"\0");
    void Check(void* status)
    {
        if(status==null)return;
        string text=Marshal.PtrToStringUTF8((nint)((delegate* unmanaged<void*,byte*>)api[2])(status))??"Unknown error";
        ((delegate* unmanaged<void*,void>)api[93])(status);
        throw new InvalidOperationException(text);
    }

    public string Version {get;}

    // rtx: false runs on the processor, only to compare results.
    public AiEngine(string library,string model,bool rtx,IReadOnlyDictionary<string,string>? settings=null)
    {
        nint lib=NativeLibrary.Load(library);
        // Loaded in order, so that a missing part has a name in the message.
        if(rtx)foreach(var name in new[]{"cudart64_12.dll","tensorrt_rtx_1_2.dll","tensorrt_onnxparser_rtx_1_2.dll"}){
            string file=Path.Combine(Path.GetDirectoryName(library)!,name);
            if(!NativeLibrary.TryLoad(file,out _))throw new DllNotFoundException(name+" could not be loaded.");
        }
        var root=((delegate* unmanaged<Base*>)NativeLibrary.GetExport(lib,"OrtGetApiBase"))();
        Version=Marshal.PtrToStringUTF8((nint)root->Version())??"";
        api=root->GetApi(23);
        if(api==null)throw new NotSupportedException("The AI engine has another version.");
        nint made;
        fixed(byte* name=Utf8("FrameRefine"))Check(((delegate* unmanaged<int,byte*,nint*,void*>)api[3])(2,name,&made));
        env=made;
        Check(((delegate* unmanaged<nint*,void*>)api[10])(&made));options=made;
        // Its own improvements do not know FP8 and break the model.
        Check(((delegate* unmanaged<nint,int,void*>)api[23])(options,0));
        if(rtx){
            settings??=new Dictionary<string,string>();
            var keys=new List<nint>();var values=new List<nint>();
            foreach(var (k,v) in settings){keys.Add(Marshal.StringToCoTaskMemUTF8(k));values.Add(Marshal.StringToCoTaskMemUTF8(v));}
            fixed(byte* name=Utf8("NvTensorRtRtx"))
            fixed(nint* k=keys.ToArray(),v=values.ToArray())
                Check(((delegate* unmanaged<nint,byte*,nint*,nint*,nuint,void*>)api[216])(options,name,k,v,(nuint)keys.Count));
            // Say so instead of quietly using the processor.
            fixed(byte* k=Utf8("session.disable_cpu_ep_fallback"),v=Utf8("1"))
                Check(((delegate* unmanaged<nint,byte*,byte*,void*>)api[130])(options,k,v));
        }
        nint path=OperatingSystem.IsWindows()?Marshal.StringToHGlobalUni(model):Marshal.StringToCoTaskMemUTF8(model);
        Check(((delegate* unmanaged<nint,nint,nint,nint*,void*>)api[7])(env,path,options,&made));session=made;
        Check(((delegate* unmanaged<int,int,nint*,void*>)api[69])(0,0,&made));memory=made;
    }

    // A tensor on top of memory that stays where it is.
    public nint Tensor(void* data,nuint bytes,long[] shape,bool half)
    {
        nint value;
        fixed(long* s=shape)Check(((delegate* unmanaged<nint,void*,nuint,long*,nuint,int,nint*,void*>)api[49])(memory,data,bytes,s,(nuint)shape.Length,half?10:1,&value));
        pinned.Add(value);
        return value;
    }
    // Whole numbers of 32 bits.
    public nint Whole(int* data,long[] shape)
    {
        long count=1;foreach(long n in shape)count*=n;
        nint value;
        fixed(long* s=shape)Check(((delegate* unmanaged<nint,void*,nuint,long*,nuint,int,nint*,void*>)api[49])(memory,data,(nuint)(4*count),s,(nuint)shape.Length,6,&value));
        pinned.Add(value);
        return value;
    }
    // RGBA pixels, each as one whole number.
    public nint Pixels(byte* data,int height,int width)
    {
        nint value;
        fixed(long* s=new long[]{1,1,height,width})Check(((delegate* unmanaged<nint,void*,nuint,long*,nuint,int,nint*,void*>)api[49])(memory,data,(nuint)(4L*height*width),s,4,6,&value));
        pinned.Add(value);
        return value;
    }
    public void Run(nint input,nint output)
    {
        fixed(byte* from=Utf8("picture"),to=Utf8("larger")){
            byte* a=from,b=to;nint result=output;
            Check(((delegate* unmanaged<nint,nint,byte**,nint*,nuint,byte**,nuint,nint*,void*>)api[9])(session,0,&a,&input,1,&b,1,&result));
        }
    }
    public void Dispose()
    {
        foreach(var value in pinned)((delegate* unmanaged<nint,void>)api[96])(value);
        ((delegate* unmanaged<nint,void>)api[94])(memory);
        ((delegate* unmanaged<nint,void>)api[95])(session);
        ((delegate* unmanaged<nint,void>)api[100])(options);
        ((delegate* unmanaged<nint,void>)api[92])(env);
    }
}
