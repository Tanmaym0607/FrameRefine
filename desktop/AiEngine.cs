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

// NVIDIA's part, 77 MB. Downloaded once, never inside the app.
static class AiPackage
{
    public static readonly string Folder=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"FrameRefine","ai","1.23.2");
    const string Package="https://files.pythonhosted.org/packages/fa/0b/07ba42b7cc39bedf36978bec377c7bf829ec8718b0d4d60cd1363dff0501/onnxruntime_trt_rtx-1.23.2-cp313-cp313-win_amd64.whl";
    const string Hash="6c7e27ed5e029f569d71fe816e763bc7f970c069dc111114b3920a169e1ff9f9";
    static readonly string[] Files={"onnxruntime.dll","onnxruntime_providers_nv_tensorrt_rtx.dll","onnxruntime_providers_shared.dll","tensorrt_rtx_1_2.dll","tensorrt_onnxparser_rtx_1_2.dll"};

    public static bool Installed=>File.Exists(Path.Combine(Folder,"ready"));

    // Fetches the package, checks it and unpacks only the libraries and licenses.
    public static async Task Install(Action<int>? progress=null)
    {
        if(Installed)return;
        Directory.CreateDirectory(Folder);
        string part=Path.Combine(Folder,"package.part");
        using(var client=new HttpClient{Timeout=TimeSpan.FromMinutes(30)}){
            using var answer=await client.GetAsync(Package,HttpCompletionOption.ResponseHeadersRead);
            answer.EnsureSuccessStatusCode();
            long total=answer.Content.Headers.ContentLength??81716984,done=0;
            using var from=await answer.Content.ReadAsStreamAsync();
            using var to=File.Create(part);
            var block=new byte[1<<17];
            for(int n;(n=await from.ReadAsync(block))>0;){await to.WriteAsync(block.AsMemory(0,n));done+=n;progress?.Invoke((int)(100*done/total));}
        }
        using(var file=File.OpenRead(part))
            if(!Convert.ToHexString(await SHA256.HashDataAsync(file)).Equals(Hash,StringComparison.OrdinalIgnoreCase)){
                file.Close();File.Delete(part);
                throw new InvalidDataException("The downloaded AI engine is damaged. Try again.");
            }
        using(var zip=ZipFile.OpenRead(part))
            foreach(var entry in zip.Entries)
                if(Array.IndexOf(Files,entry.Name)>=0 || entry.Name is "LICENSE" or "ThirdPartyNotices.txt")
                    entry.ExtractToFile(Path.Combine(Folder,entry.Name),true);
        File.Delete(part);
        File.WriteAllText(Path.Combine(Folder,"ready"),"");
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
        var root=((delegate* unmanaged<Base*>)NativeLibrary.GetExport(lib,"OrtGetApiBase"))();
        Version=Marshal.PtrToStringUTF8((nint)root->Version())??"";
        api=root->GetApi(23);
        if(api==null)throw new NotSupportedException("The AI engine has another version.");
        nint made;
        fixed(byte* name=Utf8("FrameRefine"))Check(((delegate* unmanaged<int,byte*,nint*,void*>)api[3])(3,name,&made));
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
    public nint Bytes(byte* data,nuint bytes,long[] shape)
    {
        nint value;
        fixed(long* s=shape)Check(((delegate* unmanaged<nint,void*,nuint,long*,nuint,int,nint*,void*>)api[49])(memory,data,bytes,s,(nuint)shape.Length,2,&value));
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
