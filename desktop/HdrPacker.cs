using System;
using System.Runtime.InteropServices;
using System.Text;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;
using Vortice.Mathematics;
using Device=Vortice.Direct3D11.ID3D11Device;
using Texture=Vortice.Direct3D11.ID3D11Texture2D;

namespace FrameRefine;

// Turns a captured scRGB picture into 10-bit PQ in BT.2020, on the GPU. That is
// how HDR video is stored, so it costs at most the rounding of one more 10-bit
// step, and halves the memory traffic. playerPacked in shaders.js undoes it.
sealed class HdrPacker:IDisposable
{
    const string Code="""
        Texture2D<float4> source:register(t0);
        cbuffer place:register(b0){int2 corner;}
        float4 vertex(uint i:SV_VertexID):SV_Position
        {
            // Clockwise. The default state skips triangles that face away.
            return float4(i==2?3.0:-1.0,i==1?3.0:-1.0,0.0,1.0);
        }
        float4 pixel(float4 pos:SV_Position):SV_Target
        {
            float3 c=source.Load(int3(int2(pos.xy)+corner,0)).rgb;
            // Linear BT.709 to linear BT.2020, 1.0 = 10000 nits.
            float3 light=float3(
                dot(c,float3(0.62740390,0.32928304,0.04331307)),
                dot(c,float3(0.06909729,0.91954040,0.01136232)),
                dot(c,float3(0.01639144,0.08801331,0.89559525)))/125.0;
            float3 p=pow(saturate(light),0.1593017578125);
            return float4(pow((0.8359375+18.8515625*p)/(1.0+18.6875*p),78.84375),1.0);
        }
        """;
    [DllImport("d3dcompiler_47.dll")]
    static extern int D3DCompile(byte[] source,nint size,IntPtr name,IntPtr defines,IntPtr include,
        [MarshalAs(UnmanagedType.LPStr)]string entry,[MarshalAs(UnmanagedType.LPStr)]string target,uint flags,uint effects,out IntPtr code,out IntPtr errors);

    readonly ID3D11DeviceContext context;
    readonly Texture source,result;
    readonly ID3D11ShaderResourceView view;
    readonly ID3D11RenderTargetView target;
    readonly ID3D11VertexShader vertex;
    readonly ID3D11PixelShader pixel;
    readonly ID3D11Buffer place;
    readonly Device device;
    readonly int width,height;
    // Reads the captured picture where it is. Copying it first moved 30 MB for
    // each update of a 2560 x 1440 window, and Lite had to wait for that.
    bool direct=true;
    public bool Direct=>direct;
    public Texture Result=>result;

    static unsafe byte[] Compile(string entry,string target)
    {
        var text=Encoding.ASCII.GetBytes(Code);
        int error=D3DCompile(text,text.Length,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,entry,target,0,0,out var code,out var messages);
        if(messages!=IntPtr.Zero)Marshal.Release(messages);
        Marshal.ThrowExceptionForHR(error);
        try {
            // ID3DBlob: IUnknown (3), GetBufferPointer, GetBufferSize
            var methods=*(void***)code;
            var data=((delegate* unmanaged[Stdcall]<IntPtr,IntPtr>)methods[3])(code);
            var size=((delegate* unmanaged[Stdcall]<IntPtr,nint>)methods[4])(code);
            return new ReadOnlySpan<byte>((void*)data,checked((int)size)).ToArray();
        }finally{Marshal.Release(code);}
    }

    public HdrPacker(Device device,ID3D11DeviceContext context,int width,int height,bool check=true)
    {
        this.context=context;this.device=device;this.width=width;this.height=height;
        // A driver that rounds or converts in its own way must not change colors.
        if(check)Check(device,context);
        vertex=device.CreateVertexShader(Compile("vertex","vs_4_0"));
        pixel=device.CreatePixelShader(Compile("pixel","ps_4_0"));
        place=device.CreateBuffer(new BufferDescription(16,BindFlags.ConstantBuffer));
        var desc=new Texture2DDescription{Width=(uint)width,Height=(uint)height,MipLevels=1,ArraySize=1,
            Format=Format.R16G16B16A16_Float,Usage=ResourceUsage.Default,BindFlags=BindFlags.ShaderResource,SampleDescription=new SampleDescription(1,0)};
        source=device.CreateTexture2D(desc);
        view=device.CreateShaderResourceView(source);
        desc.Format=Format.R10G10B10A2_UNorm;
        desc.BindFlags=BindFlags.RenderTarget;
        result=device.CreateTexture2D(desc);
        target=device.CreateRenderTargetView(result);
    }

    (int X,int Y) at;
    bool placed;
    public void Pack(Texture input,Box crop)
    {
        ID3D11ShaderResourceView? seen=null;
        if(direct)
            try{
                var desc=input.Description;
                if((desc.BindFlags&BindFlags.ShaderResource)!=0 && desc.SampleDescription.Count==1 && desc.Format==Format.R16G16B16A16_Float)
                    seen=device.CreateShaderResourceView(input);
                else direct=false;
            }catch(Exception e){direct=false;Players.Trace("Direct capture "+e.Message);}
        Span<int> corner=stackalloc int[4];
        if(seen!=null){corner[0]=(int)crop.Left;corner[1]=(int)crop.Top;}
        else context.CopySubresourceRegion(source,0,0,0,0,input,0,crop);
        if(corner[0]!=at.X || corner[1]!=at.Y || !placed){
            context.UpdateSubresource(corner,place);
            at=(corner[0],corner[1]);placed=true;
        }
        context.OMSetRenderTargets(target);
        context.RSSetViewport(0,0,width,height);
        context.IASetInputLayout(null);
        context.IASetPrimitiveTopology(PrimitiveTopology.TriangleList);
        context.VSSetShader(vertex);
        context.PSSetShader(pixel);
        context.PSSetConstantBuffer(0,place);
        context.PSSetShaderResource(0,seen??view);
        context.Draw(3,0);
        // The picture goes back to Windows, so nothing here may hold on to it.
        context.PSUnsetShaderResource(0);
        seen?.Dispose();
    }

    internal static uint Encode(double r,double g,double b)
    {
        static uint Pq(double light)
        {
            double p=Math.Pow(Math.Clamp(light/125,0,1),.1593017578125);
            return (uint)Math.Round(1023*Math.Pow((.8359375+18.8515625*p)/(1+18.6875*p),78.84375));
        }
        return Pq(.62740390*r+.32928304*g+.04331307*b)|Pq(.06909729*r+.91954040*g+.01136232*b)<<10|Pq(.01639144*r+.08801331*g+.89559525*b)<<20|3u<<30;
    }

    static unsafe void Check(Device device,ID3D11DeviceContext context)
    {
        float[][] colors=[[0,0,0],[.001f,.001f,.001f],[.0125f,.01f,.02f],[.2f,.2f,.2f],[1,1,1],[2.5375f,2.5375f,2.5375f],[2.5f,.1f,.05f],[.05f,3,.1f],
            [.1f,.05f,4],[5,4,3],[12.5f,12.5f,12.5f],[25,10,2],[50,50,50],[1.66f,-.12f,-.018f],[-.58f,1.13f,-.1f],[125,125,125]];
        using var packer=new HdrPacker(device,context,colors.Length,1,false);
        var data=new Half[colors.Length*4];
        for(int i=0;i<colors.Length;i++){
            for(int c=0;c<3;c++)data[i*4+c]=(Half)colors[i][c];
            data[i*4+3]=(Half)1;
        }
        var desc=packer.source.Description;
        // Not in the corner, as a video in a window is not either.
        desc.Width+=3;desc.Height+=2;
        using var input=device.CreateTexture2D(desc);
        fixed(Half* pointer=data)context.UpdateSubresource(input,0,new Box(3,2,0,3+colors.Length,3,1),(IntPtr)pointer,(uint)(data.Length*2),0);
        desc.Width-=3;desc.Height-=2;
        desc.Format=Format.R10G10B10A2_UNorm;
        desc.Usage=ResourceUsage.Staging;
        desc.BindFlags=BindFlags.None;
        desc.CPUAccessFlags=CpuAccessFlags.Read;
        using var staging=device.CreateTexture2D(desc);
        packer.Pack(input,new Box(3,2,0,3+colors.Length,3,1));
        context.CopyResource(staging,packer.result);
        var mapped=context.Map(staging,0,MapMode.Read,Vortice.Direct3D11.MapFlags.None);
        try {
            for(int i=0;i<colors.Length;i++){
                uint got=((uint*)mapped.DataPointer)[i],want=Encode((double)data[i*4],(double)data[i*4+1],(double)data[i*4+2]);
                for(int shift=0;shift<30;shift+=10)
                    if(Math.Abs((int)(got>>shift&1023)-(int)(want>>shift&1023))>1)
                        throw new NotSupportedException($"color {i}: {got:x} for {want:x}");
            }
        }finally{context.Unmap(staging,0);}
    }
    public void Dispose()
    {
        target?.Dispose();view?.Dispose();vertex?.Dispose();pixel?.Dispose();source?.Dispose();result?.Dispose();place?.Dispose();
    }
}
