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
        float4 vertex(uint i:SV_VertexID):SV_Position
        {
            // Clockwise. The default state skips triangles that face away.
            return float4(i==2?3.0:-1.0,i==1?3.0:-1.0,0.0,1.0);
        }
        float4 pixel(float4 pos:SV_Position):SV_Target
        {
            float3 c=source.Load(int3(int2(pos.xy),0)).rgb;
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
    readonly int width,height;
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
        this.context=context;this.width=width;this.height=height;
        // A driver that rounds or converts in its own way must not change colors.
        if(check)Check(device,context);
        vertex=device.CreateVertexShader(Compile("vertex","vs_4_0"));
        pixel=device.CreatePixelShader(Compile("pixel","ps_4_0"));
        var desc=new Texture2DDescription{Width=(uint)width,Height=(uint)height,MipLevels=1,ArraySize=1,
            Format=Format.R16G16B16A16_Float,Usage=ResourceUsage.Default,BindFlags=BindFlags.ShaderResource,SampleDescription=new SampleDescription(1,0)};
        source=device.CreateTexture2D(desc);
        view=device.CreateShaderResourceView(source);
        desc.Format=Format.R10G10B10A2_UNorm;
        desc.BindFlags=BindFlags.RenderTarget;
        result=device.CreateTexture2D(desc);
        target=device.CreateRenderTargetView(result);
    }

    public void Pack(Texture input,Box crop)
    {
        context.CopySubresourceRegion(source,0,0,0,0,input,0,crop);
        context.OMSetRenderTargets(target);
        context.RSSetViewport(0,0,width,height);
        context.IASetInputLayout(null);
        context.IASetPrimitiveTopology(PrimitiveTopology.TriangleList);
        context.VSSetShader(vertex);
        context.PSSetShader(pixel);
        context.PSSetShaderResource(0,view);
        context.Draw(3,0);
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
        using var input=device.CreateTexture2D(desc);
        fixed(Half* pointer=data)context.UpdateSubresource(input,0,null,(IntPtr)pointer,(uint)(data.Length*2),0);
        desc.Format=Format.R10G10B10A2_UNorm;
        desc.Usage=ResourceUsage.Staging;
        desc.BindFlags=BindFlags.None;
        desc.CPUAccessFlags=CpuAccessFlags.Read;
        using var staging=device.CreateTexture2D(desc);
        packer.Pack(input,new Box(0,0,0,colors.Length,1,1));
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
        target?.Dispose();view?.Dispose();vertex?.Dispose();pixel?.Dispose();source?.Dispose();result?.Dispose();
    }
}
