using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace FrameRefine;

// Other ways to put the same sums, to find the fastest for NVIDIA's engine.
// All of them make sets of 64 pixels once for each attention, before its norm,
// and leave the scores in 16 bits. "a" is the base, other letters change it:
// b Whole: attention is one ONNX operator, which the engine may not split up.
// c Picture: the numbers lie as planes between the steps and Transpose makes the
//   sets. Otherwise they are a list of pixels and Gather sorts them in one step.
// d Dense: the wide layers are MatMul on the list. Otherwise 1 x 1 convolutions
//   on planes, so that no wide tensor turns.
sealed record AiPlan(bool Whole,bool Picture,bool Dense)
{
    public static AiPlan? Named(string letters)=>letters.Any(x=>x is <'a' or >'d')?null:new(letters.Contains('b'),letters.Contains('c'),letters.Contains('d'));
}

// Writes a trained transformer (.frt) as an ONNX model for one picture size.
// The same sums as model.py of the training. Nothing is trained or measured
// here: FP8 reaches so far that one range fits every layer after its norm.
sealed class AiModel
{
    // Every picture gets this many mirrored pixels around it.
    public const int Pad=32;
    // FP8 keeps about one digit. These steps need more: the first one works on
    // very large numbers, and the last ones draw the picture. Without FP8 there,
    // the 11 test pictures lose 0.02 dB instead of 0.38.
    static readonly string[] Precise={"parts.0.","parts.1.","parts.28.","gather"};
    // Largest numbers in front of the layers, measured on photos and text. FP8
    // is as exact at 1/1000 of them, so other models fit as well.
    const float Range=16f,ScoreRange=.5f;

    readonly Dictionary<string,(int At,int[] Shape)> tensors=new();
    readonly float[] data;
    public readonly int Dim,Groups;
    public readonly string Key;

    public AiModel(string file)
    {
        byte[] bytes=File.ReadAllBytes(file);
        if(bytes.Length<8 || Encoding.ASCII.GetString(bytes,0,4)!="FRT1")throw new InvalidDataException("This is not a FrameRefine transformer.");
        int size=BitConverter.ToInt32(bytes,4);
        if(size is <=0 or >1000000 || 8+size>bytes.Length)throw new InvalidDataException("The transformer file is damaged.");
        using var head=JsonDocument.Parse(bytes.AsMemory(8,size));
        var root=head.RootElement;
        Dim=root.GetProperty("dim").GetInt32();Groups=root.GetProperty("groups").GetInt32();
        int floats=root.GetProperty("floats").GetInt32();
        if(root.GetProperty("version").GetInt32()!=1 || Dim is not (32 or 48 or 64) || Groups is <1 or >12 || floats<=0 || 8L+size+4L*floats!=bytes.Length)
            throw new InvalidDataException("This transformer does not match the app version.");
        data=MemoryMarshal.Cast<byte,float>(bytes.AsSpan(8+size)).ToArray();
        foreach(var t in root.GetProperty("tensors").EnumerateObject()){
            var shape=t.Value[1].EnumerateArray().Select(v=>v.GetInt32()).ToArray();
            int at=t.Value[0].GetInt32();
            if(at<0 || shape.Any(v=>v<=0) || at+shape.Aggregate(1L,(a,b)=>a*b)>floats)throw new InvalidDataException("The transformer file is incomplete.");
            tensors[t.Name]=(at,shape);
        }
        Key=Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes))[..16];
    }

    // ---- Protobuf, only what ONNX needs ----------------------------------------
    sealed class Writer
    {
        public readonly MemoryStream Out=new();
        void Var(ulong v){while(v>127){Out.WriteByte((byte)(v&127|128));v>>=7;}Out.WriteByte((byte)v);}
        public Writer Int(int field,long v){Var((ulong)field<<3);Var((ulong)v);return this;}
        public Writer Float(int field,float v){Var((ulong)field<<3|5);Out.Write(BitConverter.GetBytes(v));return this;}
        public Writer Bytes(int field,ReadOnlySpan<byte> v){Var((ulong)field<<3|2);Var((ulong)v.Length);Out.Write(v);return this;}
        public Writer Text(int field,string v)=>Bytes(field,Encoding.UTF8.GetBytes(v));
        public Writer Part(int field,Writer v)=>Bytes(field,v.Out.GetBuffer().AsSpan(0,(int)v.Out.Length));
    }
    enum Kind {Int=6,Float=1,Byte=2,Long=7,Half=10,Eight=17}
    static Writer Tensor(string name,Kind kind,ReadOnlySpan<int> shape,ReadOnlySpan<byte> raw)
    {
        var t=new Writer();
        foreach(int d in shape)t.Int(1,d);
        return t.Int(2,(int)kind).Text(8,name).Bytes(9,raw);
    }
    static Writer Value(string name,Kind kind,params int[] shape)
    {
        var dims=new Writer();
        foreach(int d in shape)dims.Part(1,new Writer().Int(1,d));
        return new Writer().Text(1,name).Part(2,new Writer().Part(1,new Writer().Int(1,(int)kind).Part(2,dims)));
    }

    // ---- Graph -----------------------------------------------------------------
    Writer graph=new();
    int made;
    bool half,eight;
    readonly Dictionary<string,string> rounded=new();
    readonly HashSet<string> known=new();

    string Add(string op,string[] inputs,params (string Name,object Value)[] attributes)=>Many(op,inputs,1,attributes)[0];
    string[] Many(string op,string[] inputs,int outputs,params (string Name,object Value)[] attributes)
    {
        var node=new Writer();
        foreach(var i in inputs)node.Text(1,i);
        var names=Enumerable.Range(0,outputs).Select(_=>"v"+made++).ToArray();
        foreach(var o in names)node.Text(2,o);
        node.Text(3,op+made).Text(4,op);
        foreach(var (name,value) in attributes){
            var a=new Writer().Text(1,name);
            switch(value){
                case int v:a.Int(3,v).Int(20,2);break;
                case float v:a.Float(2,v).Int(20,1);break;
                case string v:a.Text(4,v).Int(20,3);break;
                case int[] v:foreach(int x in v)a.Int(8,x);a.Int(20,7);break;
            }
            node.Part(5,a);
        }
        graph.Part(1,node);
        return names;
    }
    string Constant(string name,Kind kind,int[] shape,ReadOnlySpan<byte> raw)
    {
        if(known.Add(name))graph.Part(5,Tensor(name,kind,shape,raw));
        return name;
    }
    string Longs(params int[] values)=>Constant("i"+string.Join("_",values),Kind.Long,new[]{values.Length},MemoryMarshal.AsBytes<long>(values.Select(v=>(long)v).ToArray()));
    string Whole(int value)=>Constant("w"+value,Kind.Int,Array.Empty<int>(),MemoryMarshal.AsBytes<int>(new[]{value}));
    string Number(float value,bool full=false)=>Numbers("n"+value.ToString("R",System.Globalization.CultureInfo.InvariantCulture)+(full?"f":""),new[]{value},Array.Empty<int>(),full);
    // The numbers of the model: 16 bits, or 32 to compare results.
    string Numbers(string name,ReadOnlySpan<float> values,int[] shape,bool full=false)
    {
        if(!half || full)return Constant(name,Kind.Float,shape,MemoryMarshal.AsBytes(values));
        var small=new Half[values.Length];
        for(int i=0;i<small.Length;i++)small[i]=(Half)values[i];
        return Constant(name,Kind.Half,shape,MemoryMarshal.AsBytes<Half>(small));
    }
    ReadOnlySpan<float> Read(string name,out int[] shape)
    {
        if(!tensors.TryGetValue(name,out var t))throw new InvalidDataException("The transformer file is incomplete.");
        shape=t.Shape;
        return data.AsSpan(t.At,shape.Aggregate(1,(a,b)=>a*b));
    }
    string Weight(string name){var v=Read(name,out var shape);return Numbers(name,v,shape);}
    // Rows and columns swapped, as MatMul wants the weights of a linear layer.
    string Turned(string name)
    {
        var v=Read(name,out var s);var t=new float[v.Length];
        for(int r=0;r<s[0];r++)for(int c=0;c<s[1];c++)t[c*s[0]+r]=v[r*s[1]+c];
        return Numbers(name+".turned",t,new[]{s[1],s[0]});
    }
    bool Eight(string layer)=>eight && !Precise.Any(p=>layer.StartsWith(p,StringComparison.Ordinal));
    // Rounds to FP8 and back. The engine then does the matrix work between in FP8.
    string Round(string value,float top)
    {
        if(rounded.TryGetValue(value,out var done))return done;
        string unit=Number(top/448),zero=Constant("zero8",Kind.Eight,Array.Empty<int>(),new byte[1]);
        return rounded[value]=Add("DequantizeLinear",new[]{Add("QuantizeLinear",new[]{value,unit,zero}),unit,zero});
    }
    // The nearest FP8 number (E4M3).
    static float Eighth(float x)
    {
        float step=MathF.Pow(2,MathF.Floor(MathF.Log2(Math.Max(Math.Abs(x),1/64f)))-3);
        return MathF.Round(x/step)*step;
    }
    string RoundWeight(string name,string value)=>Round(value,Unit(Read(name,out _))*448);
    string Reshape(string x,params int[] shape)=>Add("Reshape",new[]{x,Longs(shape)});
    string Turn(string x,params int[] order)=>Add("Transpose",new[]{x},("perm",order));
    string Cut(string x,int axis,int from,int to)=>Add("Slice",new[]{x,Longs(from),Longs(to),Longs(axis)});
    string Linear(string x,string name)
    {
        string w=Turned(name+".weight");
        if(Eight(name)){x=Round(x,Range);w=RoundWeight(name+".weight",w);}
        return Add("Add",new[]{Add("MatMul",new[]{x,w}),Weight(name+".bias")});
    }
    string Conv(string x,string name,int groups=1)
    {
        string w=Weight(name+".weight");
        if(Eight(name) && groups==1 && name=="gather"){x=Round(x,Range);w=RoundWeight(name+".weight",w);}
        return Add("Conv",new[]{x,w,Weight(name+".bias")},("pads",new[]{1,1,1,1}),("group",groups),("kernel_shape",new[]{3,3}));
    }
    string Norm(string x,string name)=>Add("LayerNormalization",new[]{x,Weight(name+".norm.weight"),Weight(name+".norm.bias")},("axis",-1),("epsilon",1e-5f));
    // Moves the picture around its edges, as torch.roll does.
    string Roll(string x,int by,int size,int axis)
    {
        int at=by>0?size-by:-by;
        return Add("Concat",new[]{Cut(x,axis,at,size),Cut(x,axis,0,at)},("axis",axis));
    }

    // ---- The same sums in fewer moves ------------------------------------------
    // Rounds like Round, but every reader gets its own way back from FP8: only a
    // DequantizeLinear right in front of the matrix work melts into it.
    string Fine(string value,float unit)
    {
        string u=Number(unit),zero=Constant("zero8",Kind.Eight,Array.Empty<int>(),new byte[1]);
        if(!rounded.TryGetValue(value,out var small))rounded[value]=small=Add("QuantizeLinear",new[]{value,u,zero});
        return Add("DequantizeLinear",new[]{small,u,zero});
    }
    // The unit of weights decides where the steps fall. Take the best of nine.
    static float Unit(ReadOnlySpan<float> v)
    {
        float top=0,best=0;double least=double.MaxValue;
        foreach(float x in v)top=Math.Max(top,Math.Abs(x));
        for(int i=0;i<9;i++){
            float unit=top/448*MathF.Pow(2,i/8f);double error=0;
            foreach(float x in v){double e=x-Eighth(x/unit)*unit;error+=e*e;}
            if(error<least){least=error;best=unit;}
        }
        return best;
    }
    // x times weights (rows give, columns take) plus bias. As a convolution x is
    // planes, otherwise the last axis is the one that is worked on.
    string Layer(string x,string name,float[] weight,float[] bias,int rows,bool planes=false)
    {
        int columns=weight.Length/rows;string w,b;
        if(planes){
            w=Numbers(name+".planes",weight,new[]{rows,columns,1,1});b=Numbers(name+".add",bias,new[]{rows});
        }else{
            var t=new float[weight.Length];
            for(int r=0;r<rows;r++)for(int c=0;c<columns;c++)t[c*rows+r]=weight[r*columns+c];
            w=Numbers(name+".list",t,new[]{columns,rows});b=Numbers(name+".add",bias,new[]{rows});
        }
        if(Eight(name)){x=Fine(x,Range/448);w=Fine(w,Unit(weight));}
        return planes?Add("Conv",new[]{x,w,b},("kernel_shape",new[]{1,1})):Add("Add",new[]{Add("MatMul",new[]{x,w}),b});
    }
    string Layer(string x,string name,bool planes=false)
    {
        var w=Read(name+".weight",out var s).ToArray();
        return Layer(x,name,w,Read(name+".bias",out _).ToArray(),s[0],planes);
    }
    // One of the three equal parts of the layer that asks, offers and answers.
    string Third(string x,string name,int part)
    {
        var w=Read(name+".weight",out var s);var b=Read(name+".bias",out _);int rows=s[0]/3,all=rows*s[1];
        return Layer(x,name+"."+"qkv"[part],w.Slice(part*all,all).ToArray(),b.Slice(part*rows,rows).ToArray(),rows);
    }
    // Attention in sets of 64: count x 64 x Dim in and out.
    string Attend(string t,int index,bool whole)
    {
        string name="parts."+index,z=Norm(t,name),q=Third(z,name+".qkv",0),k=Third(z,name+".qkv",1),v=Third(z,name+".qkv",2);
        int heads=Dim/16;
        string Heads(string x,params int[] order)=>Turn(Reshape(x,-1,64,heads,16),order);
        v=Heads(v,0,2,1,3);
        // The first step works on numbers too large for 16 bits, see Precise.
        bool full=index==0 && half;
        if(full){
            string small=Number(1/64f),score=Add("MatMul",new[]{Add("Mul",new[]{Heads(q,0,2,1,3),small}),Add("Mul",new[]{Heads(k,0,2,3,1),small})});
            score=Add("Mul",new[]{Add("Cast",new[]{score},("to",(int)Kind.Float)),Number(1024,true)});
            score=Add("Softmax",new[]{Add("Add",new[]{score,Mask(name,heads,true)})},("axis",-1));
            z=Add("MatMul",new[]{Add("Cast",new[]{score},("to",(int)Kind.Half)),v});
        }else if(whole){
            z=Add("Attention",new[]{Heads(q,0,2,1,3),Heads(k,0,2,1,3),v,Mask(name,heads,false)},("scale",.25f));
        }else{
            // Exactly this order is what the engine knows as one step. Its version
            // in FP8 needs heads twice as wide and no table, so this stays 16 bits.
            string score=Add("MatMul",new[]{Add("Mul",new[]{Heads(q,0,2,1,3),Number(.25f)}),Heads(k,0,2,3,1)});
            z=Add("MatMul",new[]{Add("Softmax",new[]{Add("Add",new[]{score,Mask(name,heads,false)})},("axis",-1)),v});
        }
        return Add("Add",new[]{t,Layer(Reshape(Turn(z,0,2,1,3),-1,64,Dim),name+".out")});
    }
    // From normed planes to what the step adds, also planes.
    string Spread(string z,string name)
    {
        z=Conv(Layer(z,name+".enter",true),name+".near",3*Dim);
        var two=Many("Split",new[]{z},2,("axis",1),("num_outputs",2));
        return Layer(Add("Mul",new[]{two[0],Add("Gelu",new[]{two[1]},("approximate","tanh"))}),name+".leave",true);
    }
    // Two layers without anything between them are one.
    string Remember(string x,int index)
    {
        string name="parts."+index;
        var ask=Read(name+".ask.weight",out var s);var more=Read(name+".ask.bias",out _);
        var keys=Read(name+".keys",out var k);var values=Read(name+".values",out _);
        int inner=s[0],count=k[0];
        var w=new float[count*Dim];var b=new float[count];
        for(int p=0;p<count;p++)for(int j=0;j<inner;j++){
            float by=.25f*keys[p*inner+j];b[p]+=by*more[j];
            for(int c=0;c<Dim;c++)w[p*Dim+c]+=by*ask[j*Dim+c];
        }
        string z=Add("Softmax",new[]{Layer(Norm(x,name),name+".find",w,b,count)},("axis",-1)),v=Weight(name+".values");
        if(Eight(name)){z=Fine(z,1/448f);v=Fine(v,Unit(values));}
        return Add("Add",new[]{x,Add("MatMul",new[]{z,v})});
    }
    // Planes to sets of 64 and back, each with one Transpose.
    string Sets(string y,bool far,int shift,int H,int W)
    {
        if(shift>0)y=Roll(Roll(y,-shift,H,2),-shift,W,3);
        y=far?Turn(Reshape(y,Dim,H/64,8,8,W/64,8,8),1,3,4,6,2,5,0):Turn(Reshape(y,Dim,H/8,8,W/8,8),1,3,2,4,0);
        return Reshape(y,H*W/64,64,Dim);
    }
    string Planes(string t,bool far,int shift,int H,int W)
    {
        t=far?Turn(Reshape(t,H/64,8,W/64,8,8,8,Dim),6,0,4,1,2,5,3):Turn(Reshape(t,H/8,W/8,8,8,Dim),4,0,2,1,3);
        t=Reshape(t,1,Dim,H,W);
        return shift>0?Roll(Roll(t,shift,H,2),shift,W,3):t;
    }
    // Which pixel stands at which place of the sets, and the other way round.
    (string There,string Back) Order(bool far,int shift,int H,int W)
    {
        string name=$"order{(far?64:8)}.{shift}";
        if(!known.Contains(name)){
            var there=new int[H*W];var back=new int[H*W];
            for(int y=0;y<H;y++)for(int x=0;x<W;x++){
                int set=far?((y/64*8+y%8)*(W/64)+x/64)*8+x%8:y/8*(W/8)+x/8,place=far?y/8%8*8+x/8%8:y%8*8+x%8;
                int from=(y+shift)%H*W+(x+shift)%W;
                there[set*64+place]=from;back[from]=set*64+place;
            }
            Constant(name,Kind.Int,new[]{H*W},MemoryMarshal.AsBytes<int>(there));
            Constant(name+".back",Kind.Int,new[]{H*W},MemoryMarshal.AsBytes<int>(back));
        }
        return (name,name+".back");
    }
    // All blocks, from planes to planes. Dense means nothing for a Picture.
    string Blocks(string y,AiPlan plan,int H,int W)
    {
        int n=H*W/64;
        if(!plan.Picture)y=Reshape(Turn(y,0,2,3,1),1,H*W,Dim);
        for(int g=0;g<Groups;g++){
            for(int k=0;k<4;k+=2){
                bool far=k==2;int index=g*5+k,shift=g%2==0?0:far?32:4;string next="parts."+(index+1);
                if(plan.Picture){
                    string t=Sets(y,far,shift,H,W);
                    // It works on each pixel alone, so it needs no move of its own.
                    if(k==0 && g>0)t=Remember(t,index-1);
                    t=Attend(t,index,plan.Whole);
                    string normed=Planes(Norm(t,next),far,shift,H,W);
                    y=Add("Add",new[]{Planes(t,far,shift,H,W),Spread(normed,next)});
                }else{
                    var (there,back)=Order(far,shift,H,W);
                    string t=Reshape(Add("Gather",new[]{y,there},("axis",1)),n,64,Dim);
                    y=Add("Gather",new[]{Reshape(Attend(t,index,plan.Whole),1,H*W,Dim),back},("axis",1));
                    string z=Norm(y,next);
                    if(!plan.Dense)z=Reshape(Turn(Spread(Turn(Reshape(z,1,H,W,Dim),0,3,1,2),next),0,2,3,1),1,H*W,Dim);
                    else{
                        z=Turn(Conv(Turn(Reshape(Layer(z,next+".enter"),1,H,W,3*Dim),0,3,1,2),next+".near",3*Dim),0,2,3,1);
                        var two=Many("Split",new[]{Reshape(z,1,H*W,3*Dim)},2,("axis",2),("num_outputs",2));
                        z=Layer(Add("Mul",new[]{two[0],Add("Gelu",new[]{two[1]},("approximate","tanh"))}),next+".leave");
                    }
                    y=Add("Add",new[]{y,z});
                }
            }
            if(!plan.Picture)y=Remember(y,g*5+4);
        }
        if(plan.Picture)y=Remember(Reshape(Turn(y,0,2,3,1),1,H*W,Dim),Groups*5-1);
        return Turn(Reshape(y,1,H,W,Dim),0,3,1,2);
    }

    // Where the parts of a frame are: H x W is the padded size, both multiples of 64.
    public static int Round64(int n)=>(n+2*Pad+63)/64*64;

    // bytes: RGBA pixels go in and out, otherwise numbers from 0 to 1 as planes.
    // outH, outW: the part of the enlarged picture to give back, from its corner.
    public byte[] Write(int H,int W,int outH,int outW,bool fp8,bool half=true,bool bytes=true,AiPlan? plan=null)
    {
        if(H%64!=0 || W%64!=0 || outH>2*H-4*Pad || outW>2*W-4*Pad)throw new ArgumentException("Wrong picture size.");
        this.half=half;eight=fp8;graph=new();made=0;known.Clear();rounded.Clear();
        int D=Dim,heads=D/16;
        var kind=half?Kind.Half:Kind.Float;
        string x="picture";
        if(bytes){
            // NVIDIA's engine takes no bytes. A whole number holds the four bytes of
            // a pixel, always opaque, so without the top byte it is positive.
            string all=Add("Add",new[]{x,Whole(1<<24)}),blue=Add("Div",new[]{all,Whole(1<<16)});
            string rest=Add("Sub",new[]{all,Add("Mul",new[]{blue,Whole(1<<16)})}),green=Add("Div",new[]{rest,Whole(256)});
            string red=Add("Sub",new[]{rest,Add("Mul",new[]{green,Whole(256)})});
            x=Add("Mul",new[]{Add("Cast",new[]{Add("Concat",new[]{red,green,blue},("axis",1))},("to",(int)kind)),Number(1/255f)});
        }
        string picture=x,first=Conv(x,"enter"),y=plan!=null?Blocks(first,plan,H,W):Turn(first,0,2,3,1);
        if(plan==null)for(int g=0;g<Groups;g++)for(int k=0;k<5;k++){
            int index=g*5+k;string name="parts."+index;
            if(k is 0 or 2){
                bool far=k==2;int shift=g%2==0?0:far?32:4;
                string z=Linear(Norm(y,name),name+".qkv");
                if(shift>0)z=Roll(Roll(z,-shift,H,1),-shift,W,2);
                z=far?Turn(Reshape(z,1,H/64,8,8,W/64,8,8,3*D),0,1,3,4,6,2,5,7):Turn(Reshape(z,1,H/8,8,W/8,8,3*D),0,1,3,2,4,5);
                z=Turn(Reshape(z,-1,64,3,heads,16),2,0,3,1,4);
                var parts=Many("Split",new[]{z},3,("axis",0),("num_outputs",3));
                var q=parts.Select(p=>Reshape(p,-1,heads,64,16)).ToArray();
                // Small numbers first, so that 16 bits are enough.
                string small=Number(1/64f),a=Add("Mul",new[]{q[0],small}),b=Turn(Add("Mul",new[]{q[1],small}),0,1,3,2),v=q[2];
                bool round=Eight(name+".");
                if(round){a=Round(a,ScoreRange);b=Round(b,ScoreRange);v=Round(v,Range);}
                string score=Add("MatMul",new[]{a,b});
                bool full=index==0 && half;
                if(full)score=Add("Cast",new[]{score},("to",(int)Kind.Float));
                score=Add("Softmax",new[]{Add("Add",new[]{Add("Mul",new[]{score,Number(1024,full)}),Mask(name,heads,full)})},("axis",-1));
                if(full)score=Add("Cast",new[]{score},("to",(int)kind));
                if(round)score=Round(score,1);
                z=Reshape(Turn(Add("MatMul",new[]{score,v}),0,2,1,3),-1,64,D);
                z=far?Turn(Reshape(z,1,H/64,8,W/64,8,8,8,D),0,1,5,2,3,6,4,7):Turn(Reshape(z,1,H/8,W/8,8,8,D),0,1,3,2,4,5);
                z=Reshape(z,1,H,W,D);
                if(shift>0)z=Roll(Roll(z,shift,H,1),shift,W,2);
                y=Add("Add",new[]{y,Linear(z,name+".out")});
            }else if(k is 1 or 3){
                string z=Turn(Conv(Turn(Linear(Norm(y,name),name+".enter"),0,3,1,2),name+".near",3*D),0,2,3,1);
                var two=Many("Split",new[]{z},2,("axis",3),("num_outputs",2));
                y=Add("Add",new[]{y,Linear(Add("Mul",new[]{two[0],Add("Gelu",new[]{two[1]},("approximate","tanh"))}),name+".leave")});
            }else{
                string z=Linear(Norm(y,name),name+".ask"),keys=Turned(name+".keys"),values=Weight(name+".values");
                if(Eight(name)){z=Round(z,Range);keys=RoundWeight(name+".keys",keys);}
                z=Add("Softmax",new[]{Add("Mul",new[]{Add("MatMul",new[]{z,keys}),Number(.25f)})},("axis",-1));
                if(Eight(name)){z=Round(z,1);values=RoundWeight(name+".values",values);}
                y=Add("Add",new[]{y,Add("MatMul",new[]{z,values})});
            }
        }
        y=Add("Add",new[]{Conv(plan!=null?y:Turn(y,0,3,1,2),"gather"),first});
        y=Add("DepthToSpace",new[]{Conv(y,"leave")},("blocksize",2),("mode","CRD"));
        // Every pixel four times, as four channels that become a square of 2 x 2.
        string twice=Reshape(Add("Concat",new[]{picture,picture,picture,picture},("axis",1)),1,4,3,H,W);
        twice=Add("DepthToSpace",new[]{Reshape(Turn(twice,0,2,1,3,4),1,12,H,W)},("blocksize",2),("mode","CRD"));
        y=Add("Slice",new[]{Add("Add",new[]{y,twice}),Longs(2*Pad,2*Pad),Longs(2*Pad+outH,2*Pad+outW),Longs(2,3)});
        y=Add("Clip",new[]{y,Number(0),Number(1)});
        if(bytes){
            var c=Many("Split",new[]{Add("Cast",new[]{Add("Add",new[]{Add("Mul",new[]{y,Number(255)}),Number(.5f)})},("to",(int)Kind.Int))},3,("axis",1),("num_outputs",3));
            y=Add("Add",new[]{Add("Add",new[]{c[0],Add("Mul",new[]{c[1],Whole(256)})}),Add("Sub",new[]{Add("Mul",new[]{c[2],Whole(1<<16)}),Whole(1<<24)})});
        }
        graph.Part(1,new Writer().Text(1,y).Text(2,"larger").Text(3,"last").Text(4,"Identity"));
        graph.Text(2,"FrameRefine");
        graph.Part(11,bytes?Value("picture",Kind.Int,1,1,H,W):Value("picture",kind,1,3,H,W));
        graph.Part(12,bytes?Value("larger",Kind.Int,1,1,outH,outW):Value("larger",kind,1,3,outH,outW));
        return new Writer().Int(1,10).Text(2,"FrameRefine").Part(7,graph).Part(8,new Writer().Text(1,"").Int(2,plan?.Whole==true?23:20)).Out.ToArray();
    }
    // What a place in a set of 64 adds to its score, from the table of distances.
    string Mask(string name,int heads,bool full)
    {
        var place=Read(name+".place",out _);
        var mask=new float[heads*64*64];
        for(int m=0;m<heads;m++)for(int a=0;a<64;a++)for(int b=0;b<64;b++)
            mask[(m*64+a)*64+b]=place[m*225+(a/8-b/8+7)*15+a%8-b%8+7];
        return Numbers(name+".mask"+(full?"f":""),mask,new[]{1,heads,64,64},full);
    }
}
