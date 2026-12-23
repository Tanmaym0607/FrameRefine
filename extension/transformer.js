// The transformer for pictures and video files. The same model as model.py of
// the training. The picture stays on the graphics card from start to end.
globalThis.FrameRefineTransformer = class FrameRefineTransformer {
  static pad=32;

  // Weights are data only: a JSON header and 32-bit floats. Check every shape.
  static parse(buffer) {
    const bytes=new Uint8Array(buffer),view=new DataView(buffer);
    if(bytes.length<8 || String.fromCharCode(...bytes.subarray(0,4))!=='FRT1')throw Error('This is not a FrameRefine transformer.');
    const size=view.getUint32(4,true);
    if(size>1e6 || 8+size>bytes.length)throw Error('The transformer file is damaged.');
    const head=JSON.parse(new TextDecoder().decode(bytes.subarray(8,8+size)));
    const {dim,groups,floats}=head;
    if(head.version!==1 || ![32,48,64].includes(dim) || !(groups>=1 && groups<=12) || !(floats>0) || 8+size+floats*4!==bytes.length)
      throw Error('This transformer does not match the app version.');
    const data=new Float32Array(buffer.slice(8+size));
    if(!data.every(Number.isFinite))throw Error('The transformer file is damaged.');
    const get=(name,...shape)=>{
      const [at,is]=head.tensors[name]||[];
      if(!is || is.join()!==shape.join() || at<0 || at+shape.reduce((a,b)=>a*b,1)>floats)throw Error('The transformer file is incomplete.');
      return data.subarray(at,at+shape.reduce((a,b)=>a*b,1));
    };
    return {head,dim,groups,get};
  }

  static async create(model,options) {
    const adapter=await navigator.gpu?.requestAdapter({powerPreference:'high-performance'});
    if(!adapter || adapter.info?.isFallbackAdapter)throw Error('WebGPU is not available.');
    const most=adapter.limits,requiredLimits={};
    for(const name of ['maxTextureDimension2D','maxStorageBufferBindingSize','maxBufferSize'])requiredLimits[name]=most[name];
    const requiredFeatures=['shader-f16'].filter(f=>adapter.features.has(f));
    const device=await adapter.requestDevice({requiredFeatures,requiredLimits});
    try {return await new this(device,model,options).prepare();}
    catch(e){device.destroy();throw e;}
  }

  constructor(device,model,{tile,half=true}={}) {
    Object.assign(this,{device,model,buffers:[],half:half && device.features.has('shader-f16')});
    // Large tiles waste less on their borders. Every buffer has to fit.
    const room=Math.min(device.limits.maxStorageBufferBindingSize,device.limits.maxBufferSize);
    this.tile=tile || [448,320,192].find(t=>t*t*model.dim*(this.half?2:4)<=room) || 192;
    device.lost.then(info=>{if(!this.closed)this.error='The GPU stopped: '+(info.message||info.reason);});
    device.onuncapturederror=e=>{this.error??=e.error.message;};
  }

  buffer(size,usage=GPUBufferUsage.STORAGE) {
    const b=this.device.createBuffer({size:Math.max(16,size),usage:usage|GPUBufferUsage.COPY_DST});
    this.buffers.push(b);
    return b;
  }
  weights(values,half=this.half) {
    const data=half?new Uint16Array(values.length):Float32Array.from(values);
    if(half)for(let i=0;i<values.length;i++)data[i]=FrameRefineTransformer.half(values[i]);
    const b=this.buffer(data.byteLength,GPUBufferUsage.UNIFORM);
    this.device.queue.writeBuffer(b,0,data);
    return b;
  }
  static half(value) {
    const c=this.cell??={f:new Float32Array(1)};c.u??=new Uint32Array(c.f.buffer);c.f[0]=value;
    const u=c.u[0],sign=u>>>16&0x8000;let e=(u>>>23&255)-112,m=u&0x7fffff;
    if(e>=31)return sign|0x7bff;
    if(e<=0){if(e<-10)return sign;m|=0x800000;const s=14-e;return sign|(m>>s)+(m>>s-1&1);}
    return sign|Math.min(0x7bff,(e<<10|m>>13)+(m>>12&1));
  }
  // PyTorch keeps [out, in, ...]. The shaders multiply 4 x 4 blocks.
  matrix(values,outs,ins,taps=1) {
    const o4=outs/4,i4=Math.ceil(ins/4),m=new Float32Array(o4*taps*i4*16);
    let at=0;
    for(let o=0;o<o4;o++)for(let k=0;k<taps;k++)for(let i=0;i<i4;i++)
      for(let c=0;c<4;c++)for(let r=0;r<4;r++,at++)
        if(4*i+c<ins)m[at]=values[((4*o+r)*ins+4*i+c)*taps+k];
    return m;
  }

  async prepare() {
    const {dim:d,groups,get}=this.model,D=d/4,h=3*d,H=h/4,heads=d/16,A=this.tile,{half,device}=this;
    const S=half?'vec4<f16>':'vec4f',M=half?'mat4x4<f16>':'mat4x4f',F=half?'f16':'f32',wide=half?'rgba16float':'rgba32float';
    const code=(io,body,extra='',count=D)=>`${half?'enable f16;':''}
      alias S=${S};alias M=${M};alias F=${F};
      const D=${D};const N=${count};
      struct Spot{at:vec2i,to:vec2i,size:vec2i,step:vec2i,area:vec2i};
      ${[...io,['spot','Spot','uniform']].map(([name,type,kind='read'],i)=>`@group(0) @binding(${i}) var${kind==='uniform'?'<uniform>':kind==='plain'?'':`<storage,${kind}>`} ${name}:${type};`).join('\n')}
      ${extra}
      fn place(p:vec2i)->i32{return p.y*spot.area.x+p.x;}
      @compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u,@builtin(local_invocation_index) me:u32){
        ${body}
      }`;
    const U=(name,type,n)=>[name,`array<${type},${n}>`,'uniform'],X=(name,kind)=>[name,'array<S>',kind];
    const loop=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join('');
    // sum over ins of matrix * vector, one line for each output.
    const dense=(out,weight,bias,from,outs,ins,first=0)=>`for(var o=0;o<${outs};o++){var s=S(${bias}[o]);for(var i=0;i<${ins};i++){s+=${weight}[${first}+o*${ins}+i]*${from}[i];}${out}[o]=s;}\n`;
    // Layer norm in full precision. n gets the scaled features of v.
    const norm=(v,scale,shift,at)=>`{var sum=vec4f(0.);for(var i=0;i<D;i++){sum+=vec4f(${v}[i]);}
      let mean=dot(sum,vec4f(1.))/${d}.;var spread=0.;
      for(var i=0;i<D;i++){let c=vec4f(${v}[i])-mean;spread+=dot(c,c);}
      let k=inverseSqrt(spread/${d}.+1e-5);
      for(var i=0;i<D;i++){n[i]=S((vec4f(${v}[i])-mean)*k)*S(${scale}[${at}+i])+S(${shift}[${at}+i]);}}\n`;
    const pack=half?v=>v:v=>`pack(${v})`,open=half?v=>v:v=>`open(${v})`;
    const shared=`var<workgroup> keys:array<${half?S:'vec2u'},${64*D}>;var<workgroup> values:array<${half?S:'vec2u'},${64*D}>;
      ${half?'':'fn pack(v:vec4f)->vec2u{return vec2u(pack2x16float(v.xy),pack2x16float(v.zw));}fn open(v:vec2u)->vec4f{return vec4f(unpack2x16float(v.x),unpack2x16float(v.y));}'}`;
    // 64 pixels that look at each other are one workgroup: a window of 8 x 8, or
    // every 8th pixel of a 64 x 64 area. Their keys and values are shared, so
    // each pixel is read once. The first half of the next step is done as well.
    const look=(far,move)=>code([U('scale','vec4f',2*D),U('shift','vec4f',2*D),U('ask',M,3*D*D),U('askBias','vec4f',3*D),U('out',M,D*D),U('outBias','vec4f',D),
      U('away','vec4f',225),U('wide',M,H*D),U('wideBias','vec4f',H),X('x','read_write'),['w',`texture_storage_2d_array<${wide},write>`,'plain']],`
        let l=vec2i(local.xy);let g=vec2i(group.xy);
        let r=${far?'(g/8)*64+g%8+l*8':'g*8+l'};
        let p=(r+${move})%spot.area;let at=place(p)*D;
        var x0:array<S,D>;for(var i=0;i<D;i++){x0[i]=x[at+i];}
        var n:array<S,D>;
        ${norm('x0','scale','shift',0)}
        var q:array<vec4f,D>;
        for(var o=0;o<D;o++){
          var a=S(askBias[o]);var b=S(askBias[D+o]);var c=S(askBias[2*D+o]);
          for(var i=0;i<D;i++){a+=ask[o*D+i]*n[i];b+=ask[(D+o)*D+i]*n[i];c+=ask[(2*D+o)*D+i]*n[i];}
          q[o]=.25*vec4f(a);keys[i32(me)*D+o]=${pack('b')};values[i32(me)*D+o]=${pack('c')};
        }
        workgroupBarrier();
        // Scores need full precision, they get large in the first step.
        var score:array<vec4f,64>;var top=vec4f(-1e9);
        for(var t=0;t<64;t++){
          let far=l-vec2i(t%8,t/8)+7;let k=t*D;
          let v=vec4f(${Array.from({length:4},(_,j)=>j<heads?Array.from({length:4},(_,m)=>`dot(q[${4*j+m}],vec4f(${open(`keys[k+${4*j+m}]`)}))`).join('+'):'0.').join(',\n            ')})+away[far.y*15+far.x];
          score[t]=v;top=max(top,v);
        }
        var sum=vec4f(0.);var y:array<S,D>;
        for(var t=0;t<64;t++){
          let e=exp(score[t]-top);sum+=e;let f=S(e);let k=t*D;
          ${loop(D,i=>`y[${i}]+=f[${i>>2}]*${open(`values[k+${i}]`)};`)}
        }
        let f=S(1./max(sum,vec4f(1e-9)));
        ${loop(D,i=>`y[${i}]*=f[${i>>2}];`)}
        for(var o=0;o<D;o++){var s=S(outBias[o]);for(var i=0;i<D;i++){s+=out[o*D+i]*y[i];}x0[o]+=s;x[at+o]=x0[o];}
        ${norm('x0','scale','shift','D')}
        for(var o=0;o<${H};o++){var s=S(wideBias[o]);for(var i=0;i<D;i++){s+=wide[o*D+i]*n[i];}textureStore(w,p,o,vec4f(s));}`,shared);
    const image=['to',`texture_storage_2d_array<${wide},write>`,'plain'],read=name=>[name,'texture_2d_array<f32>','plain'];
    const gate=(memory,end)=>code([U('near','vec4f',9*H),U('nearBias','vec4f',H),U('leave',M,D*H/2),U('leaveBias','vec4f',D),['w','texture_2d_array<f32>','plain'],X('x','read_write'),
      ...memory?[U('scale','vec4f',D),U('shift','vec4f',D),U('ask',M,4*D),U('askBias','vec4f',4),U('keys',M,16*4),U('values',M,D*16)]:[],...end?[image]:[]],`
        let p=vec2i(group.xy)*8+vec2i(local.xy);let at=place(p)*D;
        var v:array<S,${H}>;for(var c=0;c<${H};c++){v[c]=S(nearBias[c]);}
        for(var k=0;k<9;k++){
          let q=p+vec2i(k%3-1,k/3-1);
          if(any(q<vec2i(0)) || any(q>=spot.area)){continue;}
          for(var c=0;c<${H};c++){v[c]+=S(near[k*${H}+c])*S(textureLoad(w,q,c,0));}
        }
        for(var i=0;i<${H/2};i++){
          let b=v[i+${H/2}];
          v[i]*=.5*b*(1.+tanh(clamp(.7978845608*(b+.044715*b*b*b),S(-9.),S(9.))));
        }
        var x0:array<S,D>;
        for(var o=0;o<D;o++){var s=S(leaveBias[o])+x[at+o];for(var i=0;i<${H/2};i++){s+=leave[o*${H/2}+i]*v[i];}x0[o]=s;}
        ${memory?`var n:array<S,D>;
        ${norm('x0','scale','shift',0)}
        var q:array<S,4>;
        ${dense('q','ask','askBias','n',4,'D')}
        var e:array<vec4f,16>;var top=-1e9;
        for(var m=0;m<16;m++){
          var s=vec4f(0.);for(var i=0;i<4;i++){s+=vec4f(keys[m*4+i]*q[i]);}
          s*=.25;e[m]=s;top=max(top,max(max(s.x,s.y),max(s.z,s.w)));
        }
        var sum=0.;var f:array<S,16>;for(var m=0;m<16;m++){let s=exp(e[m]-top);sum+=dot(s,vec4f(1.));f[m]=S(s);}
        let part=F(1./sum);
        for(var o=0;o<D;o++){var s=S(0.);for(var m=0;m<16;m++){s+=values[o*16+m]*f[m];}x0[o]+=s*part;}`:''}
        for(var o=0;o<D;o++){${end?'textureStore(to,p,o,vec4f(x0[o]));':'x[at+o]=x0[o];'}}`);
    const taps=(outs,ins,from,edge=`if(any(q<vec2i(0)) || any(q>=spot.area)){continue;}`)=>`
        for(var k=0;k<9;k++){let q=p+vec2i(k%3-1,k/3-1);${edge}
          ${from}
          for(var o=0;o<${outs};o++){for(var i=0;i<${ins};i++){y[o]+=weight[(o*9+k)*${ins}+i]*z[i];}}}`;
    // The picture goes on like a mirror behind its edges.
    const mirror=`fn pixel(q:vec2i)->vec3f{let last=spot.size-1;let r=abs(q)%max(2*last,vec2i(1));return textureLoad(picture,min(r,2*last-r),0).rgb;}`;
    const sources={
      enter:code([U('weight',M,D*9),U('bias','vec4f',D),['picture','texture_2d<f32>','plain'],X('x','read_write'),X('keep','read_write')],`
        let p=vec2i(group.xy)*8+vec2i(local.xy);let at=place(p)*D;var y:array<S,N>;for(var o=0;o<N;o++){y[o]=S(bias[o]);}
        ${taps('D',1,'let z=array<S,1>(S(vec4f(pixel(spot.at+q),0.)));')}
        for(var o=0;o<D;o++){x[at+o]=y[o];keep[at+o]=y[o];}`,mirror),
      // Its weights are too large for one uniform, so each row has its own.
      gather:code([...[0,1,2].map(i=>U('weight'+i,M,3*D*D)),U('bias','vec4f',D),read('source'),X('keep','read'),image],`
        let p=vec2i(group.xy)*8+vec2i(local.xy);let at=place(p)*D;var y:array<S,N>;for(var o=0;o<N;o++){y[o]=S(bias[o])+keep[at+o];}
        ${loop(3,row=>`for(var k=0;k<3;k++){let q=p+vec2i(k-1,${row-1});if(any(q<vec2i(0)) || any(q>=spot.area)){continue;}
          var z:array<S,D>;for(var i=0;i<D;i++){z[i]=S(textureLoad(source,q,i,0));}
          for(var o=0;o<D;o++){for(var i=0;i<D;i++){y[o]+=weight${row}[(k*D+o)*D+i]*z[i];}}}`)}
        for(var o=0;o<D;o++){textureStore(to,p,o,vec4f(y[o]));}`),
      // The tile without its border, straight into the enlarged picture.
      leave:code([U('weight',M,3*9*D),U('bias','vec4f',3),['picture','texture_2d<f32>','plain'],read('last'),['dest','texture_storage_2d<rgba8unorm,write>','plain']],`
        let inner=vec2i(group.xy)*8+vec2i(local.xy);let p=inner+${FrameRefineTransformer.pad};let to=spot.to+inner;
        if(any(inner>=spot.step) || any(to>=spot.size)){return;}
        var y:array<S,N>;for(var o=0;o<N;o++){y[o]=S(bias[o]);}
        ${taps(3,'D','var z:array<S,D>;for(var i=0;i<D;i++){z[i]=S(textureLoad(last,q,i,0));}')}
        let base=pixel(spot.at+p);
        for(var k=0;k<4;k++){textureStore(dest,to*2+vec2i(k%2,k/2),vec4f(vec3f(f32(y[0][k]),f32(y[1][k]),f32(y[2][k]))+base,1.));}`,mirror,3)
    };
    for(const far of [0,1])for(const odd of [0,1])sources['look'+far+odd]=look(far,odd?(far?32:4):0);
    sources.gate=gate(false);sources.remember=gate(true);sources.finish=gate(true,true);
    const pipelines={};
    await Promise.all(Object.entries(sources).map(async([name,text])=>{
      pipelines[name]=await device.createComputePipelineAsync({label:name,layout:'auto',
        compute:{module:device.createShaderModule({label:name,code:text}),entryPoint:'main'}});
    }));
    if(this.closed)throw Error('Closed');
    this.pipelines=pipelines;
    const floats=n=>this.buffer(A*A*n*(half?2:4));
    const x=floats(d),keep=floats(d);
    // As an image, because the next step reads its neighbours: four times faster.
    const images=[H,D,D].map(layers=>device.createTexture({size:[A,A,layers],format:wide,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING}));
    const [w,found,last]=images.map(t=>t.createView({dimension:'2d-array'}));
    this.buffers.push(...images);
    this.spot=this.buffer(48,GPUBufferUsage.UNIFORM);
    const W=a=>this.weights(a),V=a=>this.weights(a,false),two=(a,b)=>{const c=new Float32Array(a.length+b.length);c.set(a);c.set(b,a.length);return c;};
    const linear=(name,outs,ins)=>[W(this.matrix(get(name+'.weight',outs,ins),outs,ins)),V(get(name+'.bias',outs))];
    const conv=(name,outs,ins)=>[W(this.matrix(get(name+'.weight',outs,ins,3,3),outs,ins,9)),V(get(name+'.bias',outs))];
    this.steps=[];
    const step=(name,...buffers)=>this.steps.push([pipelines[name],this.group(pipelines[name],[...buffers,this.spot])]);
    for(let g=0;g<groups;g++)for(const far of [0,1]){
      const at=g*5+far*2,a='parts.'+at,f='parts.'+(at+1),m='parts.'+(g*5+4);
      // Four heads together for each place.
      const place=get(a+'.place',heads,225),spot=new Float32Array(900);
      for(let i=0;i<225;i++)for(let j=0;j<heads;j++)spot[i*4+j]=place[j*225+i];
      const spots=this.buffer(3600,GPUBufferUsage.UNIFORM);device.queue.writeBuffer(spots,0,spot);
      step('look'+far+g%2,V(two(get(a+'.norm.weight',d),get(f+'.norm.weight',d))),V(two(get(a+'.norm.bias',d),get(f+'.norm.bias',d))),
        ...linear(a+'.qkv',3*d,d),...linear(a+'.out',d,d),spots,...linear(f+'.enter',h,d),x,w);
      const near=get(f+'.near.weight',h,1,3,3),n=new Float32Array(h*9);
      for(let c=0;c<h;c++)for(let t=0;t<9;t++)n[t*h+c]=near[c*9+t];
      const more=[];
      if(far){
        const values=get(m+'.values',64,d),turned=new Float32Array(64*d);
        for(let i=0;i<64;i++)for(let c=0;c<d;c++)turned[c*64+i]=values[i*d+c];
        more.push(V(get(m+'.norm.weight',d)),V(get(m+'.norm.bias',d)),...linear(m+'.ask',16,d),
          W(this.matrix(get(m+'.keys',64,16),64,16)),W(this.matrix(turned,d,64)));
      }
      const end=far && g===groups-1;
      step(end?'finish':far?'remember':'gate',V(n),V(get(f+'.near.bias',h)),...linear(f+'.leave',d,h/2),w,x,...more,...end?[found]:[]);
    }
    const all=this.matrix(get('gather.weight',d,d,3,3),d,d,9),sorted=new Float32Array(all.length),row=16*D;
    for(let o=0;o<D;o++)for(let k=0;k<9;k++)sorted.set(all.subarray((o*9+k)*row,(o*9+k+1)*row),(k*D+o)*row);
    step('gather',...[0,1,2].map(i=>W(sorted.subarray(3*i*D*row,3*(i+1)*D*row))),V(get('gather.bias',d)),found,keep,last);
    this.first=[...conv('enter',d,3)];this.final=conv('leave',12,d);
    Object.assign(this,{x,keep,last});
    return this;
  }
  group(pipeline,list) {
    return this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:list.map((r,binding)=>({binding,resource:r instanceof GPUBuffer?{buffer:r}:r}))});
  }

  texture(width,height,format='rgba8unorm') {
    return this.device.createTexture({size:[width,height],format,
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC|GPUTextureUsage.RENDER_ATTACHMENT});
  }
  // Doubles a texture. each(done,total) returns false to stop. null when stopped.
  async double(from,each=()=>true) {
    const {device:d,tile:A}=this,{width:w,height:h}=from,most=d.limits.maxTextureDimension2D;
    if(Math.max(w,h)*2>most)throw Error('The graphics card cannot make pictures larger than '+most+' pixels. Choose a smaller scale.');
    const pad=FrameRefineTransformer.pad,step=A-2*pad,nx=Math.ceil(w/step),ny=Math.ceil(h/step),to=this.texture(2*w,2*h);
    const running=[];
    try {
      for(let i=0;i<nx*ny;i++){
        if(!await each(i,nx*ny)){to.destroy();return null;}
        if(this.error)throw Error(this.error);
        const at=[i%nx*step,Math.floor(i/nx)*step],left=[w-at[0],h-at[1]];
        // At the right and bottom the rest of the picture is enough.
        const area=left.map(n=>Math.min(A,Math.ceil((n+2*pad)/64)*64));
        d.queue.writeBuffer(this.spot,0,new Int32Array([at[0]-pad,at[1]-pad,...at,w,h,step,step,...area]));
        const p=this.pipelines,first=[p.enter,this.group(p.enter,[...this.first,from.createView(),this.x,this.keep,this.spot])];
        const final=[p.leave,this.group(p.leave,[...this.final,from.createView(),this.last,to.createView(),this.spot])];
        const all=[first,...this.steps,final];
        // Short pieces of work keep the desktop responsive on slow GPUs.
        for(let k=0;k<all.length;k+=5){
          const encoder=d.createCommandEncoder(),pass=encoder.beginComputePass();
          for(const [pipeline,group] of all.slice(k,k+5)){
            pass.setPipeline(pipeline);pass.setBindGroup(0,group);
            const size=pipeline===p.leave?left.map(n=>Math.min(step,n)):area;
            pass.dispatchWorkgroups(Math.ceil(size[0]/8),Math.ceil(size[1]/8));
          }
          pass.end();d.queue.submit([encoder.finish()]);
        }
        // The next tile is ready to go while this one is calculated.
        running.push(d.queue.onSubmittedWorkDone());
        if(running.length>1)await running.shift();
      }
      await Promise.all(running);
      if(this.error)throw Error(this.error);
      return to;
    }catch(e){to.destroy();throw e;}
  }

  // Shows a texture on the engine's own canvas and gives the texture back.
  show(texture) {
    const c=this.canvas??=document.createElement('canvas'),{width,height}=texture;
    const context=this.context??=c.getContext('webgpu');
    if(c.width!==width || c.height!==height || !this.shown){
      c.width=width;c.height=height;this.shown=true;
      context.configure({device:this.device,format:'rgba8unorm',alphaMode:'opaque',usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});
    }
    const encoder=this.device.createCommandEncoder();
    encoder.copyTextureToTexture({texture},{texture:context.getCurrentTexture()},[width,height]);
    this.device.queue.submit([encoder.finish()]);
    texture.destroy();
    return c;
  }

  destroy() {
    this.closed=true;
    for(const b of this.buffers)b.destroy();
    this.device.destroy();
  }
};
