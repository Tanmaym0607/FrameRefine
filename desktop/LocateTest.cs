using System;
using System.IO;
using System.Text.Json;
using System.Threading;
using Vortice.Direct3D;

namespace FrameRefine;

// Automated check: report the video found in the foreground browser. Records
// only its rectangle. Used by the release build on a machine without a GPU.
static class LocateTest
{
    // The 10-bit HDR conversion against the same formula on the CPU.
    public static void Pack(string output)
    {
        string result="PASS";
        try {
            Vortice.Direct3D11.D3D11.D3D11CreateDevice(null,DriverType.Warp,Vortice.Direct3D11.DeviceCreationFlags.BgraSupport,
                new[]{FeatureLevel.Level_11_0},out Vortice.Direct3D11.ID3D11Device device,out Vortice.Direct3D11.ID3D11DeviceContext context).CheckError();
            using(device)using(context)using(new HdrPacker(device,context,2560,1440)){}
        }catch(Exception e){result=e.ToString();}
        File.WriteAllText(output,result);
    }
    public static void Run(string output)
    {
        string error="";
        object? result=null;
        int checks=0;
        try {
            var page=PlayerTarget.Browser() ?? throw new InvalidOperationException("No browser in front");
            BrowserVideo Open(){
                try{return new BrowserVideo(page);}
                catch{return new BrowserVideo(page,DriverType.Warp);}
            }
            using var video=Open();
            video.Playing=true;
            for(int i=0;i<80;i++){
                Thread.Sleep(100);
                if(video.Failure!=null)throw new InvalidOperationException(video.Failure);
            }
            checks=video.Checks;
            if(video.Current is {} found)
                result=new{found.Name,x=found.Video.X,y=found.Video.Y,w=found.Video.Width,h=found.Video.Height,covered=found.Covered()!=null};
        }catch(Exception e){error=e.ToString();}
        File.WriteAllText(output,JsonSerializer.Serialize(new{error,checks,result}));
    }
}
