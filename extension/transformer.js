// The transformer: another way to enlarge a picture than the CNN in models.js.
// The same model as model.py of the training. Pictures go through it tile by
// tile, video as a whole, on the device of the video engine.
globalThis.FrameRefineTransformer = class FrameRefineTransformer {
  static tile=192;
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

  static async create(model) {
    const adapter=await navigator.gpu?.requestAdapter({powerPreference:'high-performance'});
    if(!adapter || adapter.info?.isFallbackAdapter)throw Error('WebGPU is not available.');
    const device=await adapter.requestDevice();
    try {return await new this(device,model).prepare();}
    catch(e){device.destroy();throw e;}
  }

  // live: {width,height,hdr} of a video. Its picture is a texture with RGB, and
  // only the luminance at twice the size comes out, as from the CNN.
  constructor(device,model,live) {
    this.device=device;
    this.model=model;
    this.buffers=[];
    this.live=live;
    const area=n=>live?Math.ceil(n/64)*64:FrameRefineTransformer.tile;
    this.width=area(live?.width);this.height=area(live?.height);
    if(live)return;
    device.lost.then(info=>{if(!this.closed)this.error='The GPU stopped: '+(info.message||info.reason);});
    device.onuncapturederror=e=>{this.error??=e.error.message;};
  }

  buffer(size,data) {
    const b=this.device.createBuffer({size:Math.max(16,size),usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});
    if(data)this.device.queue.writeBuffer(b,0,data);
    this.buffers.push(b);
    return b;
  }
  // PyTorch keeps [out, in, ...]. The shaders multiply 4 x 4 blocks.
  matrix(values,outs,ins,taps=1) {
    const o4=outs/4,i4=Math.ceil(ins/4),m=new Float32Array(o4*taps*i4*16);
    let at=0;
    for(let o=0;o<o4;o++)for(let k=0;k<taps;k++)for(let i=0;i<i4;i++)
      for(let c=0;c<4;c++)for(let r=0;r<4;r++,at++)
        if(4*i+c<ins)m[at]=values[((4*o+r)*ins+4*i+c)*taps+k];
    return this.buffer(m.byteLength,m);
  }
  raw(values){return this.buffer(values.byteLength,Float32Array.from(values));}

  async prepare() {
    const {dim:d,groups,get}=this.model,D=d/4,h=3*d,H=h/4,{live}=this;
    // Half floats between the steps save half the memory traffic of a video.
    const small=!!live && !!this.device.features?.has('shader-f16');
    const io=(list,first=0)=>list.map(([name,type,access='read'],i)=>
      `@group(0) @binding(${first+i}) var<storage,${access}> ${name}: array<${type}>;`).join('\n');
    const main=(bindings,body,extra='')=>`${small?'enable f16;alias S=vec4<f16>;':'alias S=vec4f;'}
      const area=vec2i(${this.width},${this.height});const D:u32=${D}u;
      ${io(bindings)}
      ${extra}
      @compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
        let p=vec2i(id.xy);let at=id.y*u32(area.x)+id.x;
        ${body}
      }`;
    // Normalised features of this pixel, in n.
    const norm=`var<private> n:array<vec4f,D>;
      fn normal(at:u32){
        var sum=vec4f(0.);for(var i=0u;i<D;i++){n[i]=vec4f(x[at*D+i]);sum+=n[i];}
        let mean=dot(sum,vec4f(1.))/f32(4u*D);
        var spread=0.;for(var i=0u;i<D;i++){n[i]-=mean;spread+=dot(n[i],n[i]);}
        let k=inverseSqrt(spread/f32(4u*D)+1e-5);
        for(var i=0u;i<D;i++){n[i]=n[i]*k*scale[i]+shift[i];}
      }`;
    const N=[['scale','vec4f'],['shift','vec4f']],W=[['weight','mat4x4f'],['bias','vec4f']];
    const conv=(ins,outs,finish)=>`
        for(var o=0u;o<${outs}u;o++){
          var sum=bias[o];
          for(var k=0;k<9;k++){
            let q=p+vec2i(k%3-1,k/3-1);
            if(any(q<vec2i(0)) || any(q>=area)){continue;}
            let begin=u32(q.y*area.x+q.x)*${ins}u;let w=(o*9u+u32(k))*${ins}u;
            for(var i=0u;i<${ins}u;i++){sum+=weight[w+i]*vec4f(source[begin+i]);}
          }
          ${finish}
        }`;
    const code={
      enter:main([...W,['source','S'],['dest','S','read_write'],['keep','S','read_write']],
        conv(1,D,'dest[at*D+o]=S(sum);keep[at*D+o]=S(sum);')),
      gather:main([...W,['source','S'],['dest','S','read_write'],['keep','S']],
        conv(D,D,'dest[at*D+o]=S(sum+vec4f(keep[at*D+o]));')),
      ...live?{
      // The picture, continued to whole windows like a mirror.
      take:`${small?'enable f16;alias S=vec4<f16>;':'alias S=vec4f;'}
      @group(0) @binding(0) var picture:texture_2d<f32>;
      @group(0) @binding(1) var<storage,read_write> dest:array<S>;
      @compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){
        let last=vec2i(textureDimensions(picture))-1;
        let q=vec2i(id.xy)%max(2*last,vec2i(1));
        dest[id.y*${this.width}u+id.x]=S(vec4f(clamp(textureLoad(picture,min(q,2*last-q),0).rgb,vec3f(0.),vec3f(1.)),0.));
      }`,
      give:main([...W,['source','S']],`
        if(any(id.xy>=textureDimensions(dest))){return;}
        var color:array<vec4f,3>;
        ${conv(D,3,'color[o]=sum;')}
        let base=textureLoad(picture,p,0).rgb;
        let k=vec3f(${live.hdr?'.229,.692,.079':'.2126,.7152,.0722'});
        // The CNN's order: down first, then right.
        textureStore(dest,p,(dot(base,k)+k.x*color[0]+k.y*color[1]+k.z*color[2]).xzyw);`,`
        @group(0) @binding(3) var picture:texture_2d<f32>;
        @group(0) @binding(4) var dest:texture_storage_2d<rgba16float,write>;`)}:{
      leave:main([...W,['source','S'],['input','S'],['picture','u32','read_write']],`
        var color:array<vec4f,3>;
        ${conv(D,3,'color[o]=sum;')}
        let base=vec4f(input[at]);
        for(var k=0u;k<4u;k++){
          let rgb=vec3f(color[0][k],color[1][k],color[2][k])+base.rgb;
          picture[(id.y*2u+k/2u)*u32(2*area.x)+id.x*2u+k%2u]=pack4x8unorm(vec4f(rgb,1.));
        }`)},
      ask:main([...N,...W,['x','S'],['dest','S','read_write']],`
        normal(at);
        for(var o=0u;o<3u*D;o++){
          var sum=bias[o];for(var i=0u;i<D;i++){sum+=weight[o*D+i]*n[i];}
          dest[at*3u*D+o]=S(sum);
        }`,norm),
      feed:main([...N,...W,['x','S'],['dest','S','read_write']],`
        normal(at);
        for(var o=0u;o<${H}u;o++){
          var sum=bias[o];for(var i=0u;i<D;i++){sum+=weight[o*D+i]*n[i];}
          dest[at*${H}u+o]=S(sum);
        }`,norm),
      gate:main([['near','vec4f'],['offset','vec4f'],...W,['source','S'],['x','S','read_write']],`
        var v:array<vec4f,${H}>;
        for(var c=0u;c<${H}u;c++){v[c]=offset[c];}
        for(var k=0;k<9;k++){
          let q=p+vec2i(k%3-1,k/3-1);
          if(any(q<vec2i(0)) || any(q>=area)){continue;}
          let begin=u32(q.y*area.x+q.x)*${H}u;
          for(var c=0u;c<${H}u;c++){v[c]+=near[c*9u+u32(k)]*vec4f(source[begin+c]);}
        }
        for(var i=0u;i<${H/2}u;i++){
          let b=v[i+${H/2}u];
          v[i]*=.5*b*(1.+tanh(clamp(.7978845608*(b+.044715*b*b*b),vec4f(-20.),vec4f(20.))));
        }
        for(var o=0u;o<D;o++){
          var sum=bias[o];for(var i=0u;i<${H/2}u;i++){sum+=weight[o*${H/2}u+i]*v[i];}
          x[at*D+o]=S(vec4f(x[at*D+o])+sum);
        }`),
      memory:main([...N,...W,['keys','vec4f'],['values','vec4f'],['x','S','read_write']],`
        normal(at);
        var q:array<vec4f,4>;
        for(var o=0u;o<4u;o++){var sum=bias[o];for(var i=0u;i<D;i++){sum+=weight[o*D+i]*n[i];}q[o]=sum;}
        var s:array<f32,64>;var top=-1e9;
        for(var m=0u;m<64u;m++){
          s[m]=.25*(dot(q[0],keys[m*4u])+dot(q[1],keys[m*4u+1u])+dot(q[2],keys[m*4u+2u])+dot(q[3],keys[m*4u+3u]));
          top=max(top,s[m]);
        }
        var sum=0.;for(var m=0u;m<64u;m++){s[m]=exp(s[m]-top);sum+=s[m];}
        for(var i=0u;i<D;i++){
          var v=vec4f(0.);for(var m=0u;m<64u;m++){v+=s[m]*values[m*D+i];}
          x[at*D+i]=S(vec4f(x[at*D+i])+v/sum);
        }`,norm)
    };
    // One pixel asks the 64 pixels of its set. Near: a window of 8 x 8. Far:
    // every 8th pixel of a 64 x 64 area.
    const attention=(far,move)=>main([...W,['place','f32'],['qkv','S'],['x','S','read_write']],`
        let r=(p+area-${move})%area;
        let corner=${far?'(r/64)*64+r%8':'(r/8)*8'};
        let mine=${far?'(r%64)/8':'r%8'};
        var begin:array<u32,64>;var spot:array<u32,64>;
        for(var t=0;t<64;t++){
          let cell=vec2i(t%8,t/8);
          let q=(corner+cell${far?'*8':''}+${move})%area;
          begin[t]=u32(q.y*area.x+q.x)*3u*D;
          let away=mine-cell+7;
          spot[t]=u32(away.y*15+away.x);
        }
        var y:array<vec4f,D>;
        for(var head=0u;head<${d/16}u;head++){
          let a=at*3u*D+head*4u;
          let q0=vec4f(qkv[a]);let q1=vec4f(qkv[a+1u]);let q2=vec4f(qkv[a+2u]);let q3=vec4f(qkv[a+3u]);
          var s:array<f32,64>;var top=-1e9;
          for(var t=0u;t<64u;t++){
            let k=begin[t]+D+head*4u;
            s[t]=.25*(dot(q0,vec4f(qkv[k]))+dot(q1,vec4f(qkv[k+1u]))+dot(q2,vec4f(qkv[k+2u]))+dot(q3,vec4f(qkv[k+3u])))+place[head*225u+spot[t]];
            top=max(top,s[t]);
          }
          var sum=0.;var v0=vec4f(0.);var v1=v0;var v2=v0;var v3=v0;
          for(var t=0u;t<64u;t++){
            let w=exp(s[t]-top);sum+=w;
            let v=begin[t]+2u*D+head*4u;
            v0+=w*vec4f(qkv[v]);v1+=w*vec4f(qkv[v+1u]);v2+=w*vec4f(qkv[v+2u]);v3+=w*vec4f(qkv[v+3u]);
          }
          y[head*4u]=v0/sum;y[head*4u+1u]=v1/sum;y[head*4u+2u]=v2/sum;y[head*4u+3u]=v3/sum;
        }
        for(var o=0u;o<D;o++){
          var sum=bias[o];for(var i=0u;i<D;i++){sum+=weight[o*D+i]*y[i];}
          x[at*D+o]=S(vec4f(x[at*D+o])+sum);
        }`);
    for(const far of [0,1])for(const odd of [0,1])code['look'+far+odd]=attention(far,odd?(far?32:4):0);
    const pipelines={};
    await Promise.all(Object.entries(code).map(async([name,text])=>{
      pipelines[name]=await this.device.createComputePipelineAsync({label:name,layout:'auto',
        compute:{module:this.device.createShaderModule({label:name,code:text}),entryPoint:'main'}});
    }));
    if(this.closed)throw Error('Closed');
    const pixels=this.width*this.height,floats=n=>this.buffer(pixels*n*(small?2:4));
    this.input=floats(4);
    if(!live){
      this.picture=this.buffer(4*pixels*4);
      this.result=this.device.createBuffer({size:4*pixels*4,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
    }
    const x=floats(d),y=floats(d),keep=floats(d),wide=floats(3*d);
    this.steps=[];
    const step=(name,...buffers)=>this.steps.push([pipelines[name],this.device.createBindGroup({label:name,
      layout:pipelines[name].getBindGroupLayout(0),entries:buffers.map((buffer,binding)=>({binding,resource:{buffer}}))})]);
    const linear=(name,outs,ins)=>[this.matrix(get(name+'.weight',outs,ins),outs,ins),this.raw(get(name+'.bias',outs))];
    const conv3=(name,outs,ins)=>[this.matrix(get(name+'.weight',outs,ins,3,3),outs,ins,9),this.raw(get(name+'.bias',outs))];
    const level=name=>[this.raw(get(name+'.norm.weight',d)),this.raw(get(name+'.norm.bias',d))];
    step('enter',...conv3('enter',d,3),this.input,x,keep);
    for(let g=0;g<groups;g++)for(let k=0;k<5;k++){
      const name='parts.'+(g*5+k);
      if(k===4){
        step('memory',...level(name),...linear(name+'.ask',16,d),this.raw(get(name+'.keys',64,16)),this.raw(get(name+'.values',64,d)),x);
      }else if(k%2){
        step('feed',...level(name),...linear(name+'.enter',h,d),x,wide);
        const near=get(name+'.near.weight',h,1,3,3),m=new Float32Array(h*9);
        for(let c=0;c<h;c++)for(let t=0;t<9;t++)m[((c>>2)*9+t)*4+c%4]=near[c*9+t];
        step('gate',this.buffer(m.byteLength,m),this.raw(get(name+'.near.bias',h)),...linear(name+'.leave',d,h/2),wide,x);
      }else{
        step('ask',...level(name),...linear(name+'.qkv',h,d),x,wide);
        step('look'+(k/2)+g%2,...linear(name+'.out',d,d),this.raw(get(name+'.place',d/16,225)),wide,x);
      }
    }
    step('gather',...conv3('gather',d,d),x,y,keep);
    if(live)Object.assign(this,{taking:pipelines.take,giving:pipelines.give,last:[...conv3('leave',12,d),y]});
    else step('leave',...conv3('leave',12,d),y,this.input,this.picture);
    return this;
  }

  // ---- Video ----------------------------------------------------------------
  // The largest buffer that a picture of this size needs.
  static memory({dim},width,height,half) {
    return Math.ceil(width/64)*Math.ceil(height/64)*4096*3*dim*(half?2:4);
  }
  // Both textures stay the same until the next size, so keep the bindings.
  connect(source,dest) {
    const group=(pipeline,...list)=>this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:list.map((r,binding)=>({binding,resource:r instanceof GPUBuffer?{buffer:r}:r}))});
    this.first=group(this.taking,source,this.input);
    this.final=group(this.giving,...this.last,source,dest);
  }
  // Records into an open compute pass. from and to choose steps, for the test run.
  record(pass,from=0,to=this.steps.length+2) {
    const all=[[this.taking,this.first],...this.steps,[this.giving,this.final]];
    for(const [pipeline,group] of all.slice(from,to)){
      pass.setPipeline(pipeline);pass.setBindGroup(0,group);
      pass.dispatchWorkgroups(this.width/8,this.height/8);
    }
  }

  // values: tile x tile x 4 floats. Returns the RGBA bytes of the doubled tile.
  async run(values) {
    const d=this.device,T=FrameRefineTransformer.tile,n=T/8;
    d.queue.writeBuffer(this.input,0,values);
    // Short submissions keep the desktop responsive on slow GPUs.
    for(let i=0;i<this.steps.length;i+=9){
      const encoder=d.createCommandEncoder(),pass=encoder.beginComputePass();
      for(const [pipeline,group] of this.steps.slice(i,i+9)){
        pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(n,n);
      }
      pass.end();
      if(i+9>=this.steps.length)encoder.copyBufferToBuffer(this.picture,0,this.result,0,this.result.size);
      d.queue.submit([encoder.finish()]);
    }
    await this.result.mapAsync(GPUMapMode.READ);
    const bytes=new Uint8ClampedArray(this.result.getMappedRange().slice(0));
    this.result.unmap();
    if(this.error)throw Error(this.error);
    return bytes;
  }

  static mirror(at,size) {
    if(size===1)return 0;
    at=Math.abs(at)%(2*size-2);
    return at>=size?2*size-2-at:at;
  }

  // pixels: RGBA bytes. each(done,total) returns false to stop.
  async double(pixels,w,h,put,each=()=>true) {
    const {tile:T,pad,mirror}=FrameRefineTransformer,step=T-2*pad,values=new Float32Array(T*T*4);
    const nx=Math.ceil(w/step),ny=Math.ceil(h/step);
    for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
      if(!await each(j*nx+i,nx*ny))return false;
      const xs=Array.from({length:T},(_,k)=>mirror(i*step+k-pad,w));
      for(let y=0,at=0;y<T;y++){
        const row=mirror(j*step+y-pad,h)*w;
        for(let x=0;x<T;x++,at+=4){
          const from=(row+xs[x])*4;
          values[at]=pixels[from]/255;values[at+1]=pixels[from+1]/255;values[at+2]=pixels[from+2]/255;
        }
      }
      const cw=2*Math.min(step,w-i*step),ch=2*Math.min(step,h-j*step);
      put(await this.run(values),2*T,2*pad,2*i*step,2*j*step,cw,ch);
    }
    return true;
  }

  destroy() {
    this.closed=true;
    for(const b of this.buffers)b.destroy();
    this.result?.destroy();
    // A video shares the device with its engine.
    if(!this.live)this.device.destroy();
  }
};
