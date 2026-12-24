// Transformer Lite as steps for the graphics card. The same model as lite.py of
// the training. Inputs are written out by name and outputs run in loops: that
// starts in seconds and is faster than code with everything written out.
globalThis.FrameRefineLite = class FrameRefineLite {
  // Weights are data only: a JSON header and floats, 32-bit in version 1 and
  // 16-bit in version 2.
  static parse(buffer) {
    const bytes=new Uint8Array(buffer),view=new DataView(buffer);
    if(bytes.length<8 || String.fromCharCode(...bytes.subarray(0,4))!=='FRL1')throw Error('This is not a Transformer Lite file.');
    const size=view.getUint32(4,true);
    if(size>1e6 || 8+size>bytes.length)throw Error('The Lite file is damaged.');
    const head=JSON.parse(new TextDecoder().decode(bytes.subarray(8,8+size)));
    const {dim,wide,edge,blocks,look,small,floats}=head,sharp=!!head.sharp;
    const count=(n,a,b)=>Number.isInteger(n) && n>=a && n<=b;
    if(![1,2].includes(head.version) || !count(dim,8,64) || dim%4 || !count(wide,16,128) || wide%4 || !count(edge,0,4) || !count(blocks,1,12) ||
      !Array.isArray(look) || !look.every(i=>count(i,0,blocks-1)) || ![16,32,48,64].includes(small) || 8+size+floats*(head.version===2?2:4)!==bytes.length)
      throw Error('This Lite file does not match the app version.');
    const rest=buffer.slice(8+size),data=head.version===2?Float32Array.from(new Uint16Array(rest),FrameRefineLite.whole):new Float32Array(rest);
    if(!data.every(Number.isFinite))throw Error('The Lite file is damaged.');
    const get=(name,...shape)=>{
      const [at,is]=head.tensors[name]||[],n=shape.reduce((a,b)=>a*b,1);
      if(!is || is.join()!==shape.join() || at<0 || at+n>floats)throw Error('The Lite file is incomplete: '+name);
      return data.subarray(at,at+n);
    };
    return {head,dim,wide,edge,blocks,look,small,sharp,get};
  }

  constructor(device,model,width,height) {
    // Two and four picture pixels are one place, so the size is a multiple of 4.
    Object.assign(this,{device,model,width:Math.ceil(width/4)*4,height:Math.ceil(height/4)*4,textures:[],buffers:[]});
    this.half=!!device.features?.has('shader-f16');
  }

  // ---- The shaders -------------------------------------------------------------
  sources() {
    const {dim:C4,wide:D4,edge,blocks,look,small,sharp,get}=this.model,C=C4/4,D=D4/4,E=2*D,{half}=this;
    const S=half?'vec4<f16>':'vec4f',M=half?'mat4x4<f16>':'mat4x4f',F=half?'f16':'f32';
    const steps=[],rep=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join(''),sum=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join('+');
    // 4 x 4 pieces of a matrix: out groups x in groups, values from f(out,in).
    const pieces=(outs,ins,f)=>{const a=new Float32Array(outs*ins*16);let at=0;
      for(let o=0;o<outs;o++)for(let i=0;i<ins;i++)for(let c=0;c<4;c++)for(let r=0;r<4;r++)a[at++]=f(4*o+r,4*i+c);return a;};
    // name, uniforms [name,values,kind], inputs and outputs [name in the shader, texture], body
    const add=(name,uniforms,ins,outs,body,{size=2,per=size,extra='',flat=[],groups,full=false}={})=>{
      const s=full?'vec4f':S,m=full?'mat4x4f':M;let at=0;
      const code=`${half?'enable f16;':''}
      alias S=${s};alias M=${m};
      ${uniforms.map(([n,v,mat])=>`@group(0) @binding(${at++}) var<uniform> ${n}:array<${mat?'M':'vec4f'},${v.length/(mat?16:4)}>;`).join('\n')}
      ${ins.map(([n])=>`@group(0) @binding(${at++}) var ${n}:texture_2d${flat.includes(n)?'':'_array'}<f32>;`).join('\n')}
      ${outs.map(([n])=>`@group(0) @binding(${at++}) var ${n}:texture_storage_2d${flat.includes(n)?'':'_array'}<rgba16float,write>;`).join('\n')}
      ${extra}
      @compute @workgroup_size(8,8) fn main(@builtin(workgroup_id) group:vec3u,@builtin(global_invocation_id) id:vec3u,
        @builtin(local_invocation_id) local:vec3u,@builtin(local_invocation_index) me:u32){
        let q=vec2i(id.xy);const end=vec2i(${this.width/size-1},${this.height/size-1});
        ${body}
      }`;
      steps.push({name,uniforms:uniforms.map(([,v,mat])=>({v,small:!!mat && !full})),ins,outs,flat,code,per,groups});
    };
    // 3 x 3 layer for a 2 x 2 block of places (Winograd). read: input group i at a
    // place. write: what to do with the four results r0 to r3 of output group o.
    const G=[[1,0,0],[.5,.5,.5],[.5,-.5,.5],[0,0,1]];
    const conv=(name,w,bias,ins,outs,read,write,inputs,outputs,options)=>{
      const W=new Float32Array(16*outs*ins*16);
      for(let o=0;o<outs;o++)for(let y=0;y<4;y++)for(let x=0;x<4;x++)
        W.set(pieces(1,ins,(r,c)=>{let v=0;for(let j=0;j<3;j++)for(let k=0;k<3;k++)v+=G[y][j]*G[x][k]*w[((4*o+r)*ins*4+c)*9+j*3+k];return v;}),((o*16+y*4+x)*ins)*16);
      let s='let p=q*2;';
      for(let i=0;i<ins;i++){
        for(let y=0;y<4;y++){const v=x=>`a${i}_${y}${x}`;s+=rep(4,x=>`let ${v(x)}=${read(i,`clamp(p+vec2i(${x-1},${y-1}),vec2i(0),end)`)};`)+
          `let b${i}_${y}0=${v(0)}-${v(2)};let b${i}_${y}1=${v(1)}+${v(2)};let b${i}_${y}2=${v(2)}-${v(1)};let b${i}_${y}3=${v(1)}-${v(3)};`;}
        for(let x=0;x<4;x++){const v=y=>`b${i}_${y}${x}`;s+=`let d${i}_0${x}=${v(0)}-${v(2)};let d${i}_1${x}=${v(1)}+${v(2)};let d${i}_2${x}=${v(2)}-${v(1)};let d${i}_3${x}=${v(1)}-${v(3)};`;}
      }
      s+=`for(var o=0;o<${outs};o++){let b=S(bias[o]);let k=o*${16*ins};`+rep(16,n=>`let m${n>>2}${n&3}=${sum(ins,i=>`w[k+${n*ins+i}]*d${i}_${n>>2}${n&3}`)};`)+
        rep(4,y=>`let u${y}=m${y}0+m${y}1+m${y}2;let v${y}=m${y}1-m${y}2-m${y}3;`)+
        `let r0=u0+u1+u2+b;let r1=v0+v1+v2+b;let r2=u1-u2-u3+b;let r3=v1-v2-v3+b;${write}}`;
      add(name,[['w',W,1],['bias',bias,0]],inputs,outputs,s,options);
    };
    const four=[[0,0],[1,0],[0,1],[1,1]];
    // 24 numbers for each 2 x 2 pixels: 4 brightness, 16 of the last result, 2 color,
    // trust and its opposite. big: the picture enlarged without a model.
    // sharp: with the cubic of Efficient, as newer files were trained. Else soft.
    const side=sharp?6:4,first=sharp?2:1;
    const enlarge=sharp?`let i=14+bx+by*6;
          for(var s=0;s<4;s++){let dx=(s&1)*2-1;let dy=(s>>1)*12-6;
            for(var j=-1;j<3;j++){let r=i+dy*j;v[s]+=k4[j+1]*dot(k4,vec4f(l[r-dx],l[r],l[r+dx],l[r+2*dx]));}}`:
      `let i=5+bx+by*4;
          for(var s=0;s<4;s++){let dx=(s&1)*2-1;let dy=(s>>1)*2-1;v[s]=(9.*l[i]+3.*(l[i+dx]+l[i+dy*4])+l[i+dx+dy*4])/16.;}`;
    const own=[0,1].flatMap(y=>[0,1].map(x=>`l[${(first+y)*side+first+x}]`)).join();
    add('pack',[],[['pic','pic'],['old','old'],['fit','fit']],[['o','packed'],['big','big']],`
        let p=q*2;let last=vec2i(textureDimensions(pic))-1;let k=vec3f(.2126,.7152,.0722);
        ${sharp?'let k4=vec4f(-9.,111.,29.,-3.)/128.;':''}
        var l:array<f32,${side*side}>;for(var y=0;y<${side};y++){for(var x=0;x<${side};x++){l[y*${side}+x]=dot(textureLoad(pic,clamp(p+vec2i(x,y)-${first},vec2i(0),last),0).rgb,k);}}
        var color=vec2f(0.);var trust=0.;for(var i=0;i<4;i++){let a=min(p+vec2i(i&1,i>>1),last);color+=textureLoad(pic,a,0).rb;trust+=textureLoad(fit,a,0).x;}
        let m=vec4f(${own});let mean=dot(m,vec4f(.25));trust*=.25;
        textureStore(o,q,0,m);var news:array<vec4f,4>;
        for(var n=0;n<4;n++){
          let bx=n&1;let by=n>>1;var v=vec4f(0.);${enlarge}
          let a=min(p+vec2i(bx,by),last);textureStore(big,p+vec2i(bx,by),v);news[n]=(textureLoad(old,a,0)-v)*textureLoad(fit,a,0).x;
        }
        textureStore(o,q,1,vec4f(news[0].xy,news[1].xy));textureStore(o,q,2,vec4f(news[0].zw,news[1].zw));
        textureStore(o,q,3,vec4f(news[2].xy,news[3].xy));textureStore(o,q,4,vec4f(news[2].zw,news[3].zw));
        textureStore(o,q,5,vec4f(color*.25-mean,trust,1.-trust));`,{per:2,flat:['pic','old','fit','big'],full:true});
    const texel=(name,i,at)=>`S(textureLoad(${name},${at},${i},0))`;
    // The file has color before the last result, the pass above behind it.
    const raw=get('enter.weight',C4,24,3,3),sorted=new Float32Array(raw.length);
    for(let c=0;c<C4;c++)for(let i=0;i<24;i++){const j=i<4||i>21?i:i<20?i+2:i-16;sorted.set(raw.subarray((c*24+j)*9,(c*24+j)*9+9),(c*24+i)*9);}
    conv('enter',sorted,get('enter.bias',C4),6,C,(i,at)=>texel('a',i,at),four.map(([x,y],n)=>`textureStore(t,p+vec2i(${x},${y}),o,vec4f(r${n}));`).join(''),[['a','packed']],[['t','first']],{per:4});
    const more=four.map(([x,y],n)=>`{let at=p+vec2i(${x},${y});textureStore(t,at,o,textureLoad(a,at,o,0)+vec4f(max(r${n},S(0.))));}`).join('');
    const refine=(name,from,to)=>conv(name,get(name+'.weight',C4,C4,3,3),get(name+'.bias',C4),C,C,(i,at)=>texel('a',i,at),more,[['a',from]],[['t',to]],{per:4});
    let y='first';
    for(let i=0;i<edge;i++){refine('first.'+i,y,'e'+i);y='e'+i;}

    // Blocks. Between them are z, the features, and w, the wide ones of the next block.
    const looks=i=>look.includes(i);
    const widen=(b,v)=>{const n='look.'+b;return {
      uniforms:[['ns',get(n+'.norm2.scale',D4,1,1),0],['en',pieces(E,D,(o,i)=>get(n+'.enter.weight',2*D4,D4,1,1)[o*D4+i]),1],['eb',get(n+'.enter.bias',2*D4),0]],
      body:`{let r=${F}(inverseSqrt((${sum(D,i=>`dot(vec4f(${v(i)}),vec4f(${v(i)}))`)})/${D4}.+1e-5));${rep(D,i=>`let n${i}=${v(i)}*S(ns[${i}])*r;`)}
          for(var o=0;o<${E};o++){let k=o*${D};textureStore(wo,at,o,vec4f(S(eb[o])+${sum(D,i=>`en[k+${i}]*n${i}`)}));}}`};};
    {
      const w=get('down.weight',D4,C4,2,2),next=looks(0)?null:widen(0,i=>'z'+i);
      add('down',[['dw',pieces(D,4*C,(o,i)=>{const x=i>>2,n=Math.floor(x/C),c=(x%C)*4+(i&3);return w[(o*C4+c)*4+n];}),1],['db',get('down.bias',D4),0],...next?.uniforms||[]],
        [['y',y]],[['zo','z0'],...next?[['wo','w0']]:[]],`let at=q;const over=vec2i(${this.width/2-1},${this.height/2-1});
        ${four.map(([a,b],n)=>`let p${n}=min(q*2+vec2i(${a},${b}),over);`).join('')}
        ${rep(4*C,i=>`let k${i}=${texel('y',i%C,'p'+Math.floor(i/C))};`)}
        var made:array<S,${D}>;for(var o=0;o<${D};o++){let k=o*${4*C};let v=S(db[o])+${sum(4*C,i=>`dw[k+${i}]*k${i}`)};made[o]=v;textureStore(zo,q,o,vec4f(v));}
        ${rep(D,i=>`let z${i}=made[${i}];`)}
        ${next?.body||''}`,{size:4});
    }
    for(let b=0;b<blocks;b++){
      const n='look.'+b,last=b===blocks-1;
      if(looks(b))this.ask(b,{add,get,pieces,widen,texel,rep,sum,S,F,D,E,D4,small,far:true,moved:look.indexOf(b)%2===1?16:0});
      const next=last||looks(b+1)?null:widen(b+1,i=>'z'+i),near=get(n+'.near.weight',2*D4,1,3,3),turned=new Float32Array(near.length);
      for(let c=0;c<2*D4;c++)for(let k=0;k<9;k++)turned[k*2*D4+c]=near[c*9+k];
      const up=last && {w:get('up.weight',4*C4,D4,1,1),b:get('up.bias',4*C4)};
      // Channel 4c+n belongs to place n of a 2 x 2 block.
      const spread=new Float32Array(4*C4);if(last)for(let k=0;k<4*C4;k++)spread[(k%4)*C4+(k>>2)]=up.b[k];
      add('block '+b,[['ne',turned,0],['nb',get(n+'.near.bias',2*D4),0],['le',pieces(D,D,(o,i)=>get(n+'.leave.weight',D4,D4,1,1)[o*D4+i]),1],['lb',get(n+'.leave.bias',D4),0],
        ...next?.uniforms||[],...last?[['uw',pieces(4*C,D,(o,i)=>{const place=Math.floor(o/C4),c=o%C4;return up.w[(4*c+place)*D4+i];}),1],['ub',spread,0]]:[]],
        [['zi',(looks(b)?'a':'z')+b],['wi','w'+b],...last?[['yi',y]]:[]],last?[['yo','b']]:[['zo','z'+(b+1)],...next?[['wo','w'+(b+1)]]:[]],`let at=q;
        ${rep(E,i=>`var h${i}=S(nb[${i}]);`)}
        for(var k=0;k<9;k++){let p=clamp(q+vec2i(k%3-1,k/3-1),vec2i(0),end);let j=k*${E};${rep(E,i=>`h${i}+=S(ne[j+${i}])*${texel('wi',i,'p')};`)}}
        ${rep(D,i=>`let j${i}=h${i}*max(h${i+D},S(0.));`)}
        var made:array<S,${D}>;for(var o=0;o<${D};o++){let k=o*${D};let v=S(textureLoad(zi,q,o,0))+S(lb[o])+${sum(D,i=>`le[k+${i}]*j${i}`)};made[o]=v;${last?'':'textureStore(zo,q,o,vec4f(v));'}}
        ${rep(D,i=>`let z${i}=made[${i}];`)}
        ${next?.body||''}
        ${last?`for(var n=0;n<4;n++){let p=q*2+vec2i(n&1,n>>1);for(var o=0;o<${C};o++){let k=n*${C}+o;textureStore(yo,p,o,textureLoad(yi,p,o,0)+vec4f(S(ub[k])+${sum(D,i=>`uw[k*${D}+${i}]*z${i}`)}));}}`:''}`,{size:4});
    }
    y='b';
    for(let i=0;i<edge;i++){refine('last.'+i,y,'l'+i);y='l'+i;}
    // 16 numbers of a place are 4 x 4 pixels of the result: one of the four pictures
    // pixels each time two rows of two. Every output group is one row of four.
    conv('leave',get('leave.weight',16,C4,3,3),get('leave.bias',16),C,4,(i,at)=>`(${texel('a',i,at)}+${texel('f',i,at)})`,
      `row[o]=array<S,4>(r0,r1,r2,r3);`,[['a',y],['f','first'],['big','big']],[['out','result']],{per:4,flat:['big','out']});
    const leave=steps.at(-1);
    leave.code=leave.code.replace('let p=q*2;','let p=q*2;var row:array<array<S,4>,4>;').replace(/\}\s*$/,`
        for(var n=0;n<4;n++){for(var j=0;j<4;j++){
          let v=select(row[(j>>1)*2][n].xy,row[(j>>1)*2][n].zw,(j&1)==1);let u=select(row[(j>>1)*2+1][n].xy,row[(j>>1)*2+1][n].zw,(j&1)==1);
          let at=(p+vec2i(n&1,n>>1))*2+vec2i(j&1,j>>1);
          textureStore(out,at,textureLoad(big,at,0)+vec4f(vec4<f32>(vec4<${F}>(v,u))));
        }}
      }`);
    return steps;
  }

  // 64 places ask each other: every fourth one of 32 x 32, one workgroup each.
  ask(b,{add,get,pieces,widen,texel,rep,sum,S,F,D,E,D4,small,moved}) {
    const n='look.'+b,K=small/4,heads=small/16,w=get(n+'.qkv.weight',3*small,D4,1,1),v=get(n+'.out.weight',D4,small,1,1),next=widen(b,i=>'z'+i);
    const place=get(n+'.place',heads,225),spots=new Float32Array(900);
    for(let i=0;i<225;i++)for(let j=0;j<heads;j++)spots[i*4+j]=place[j*225+i];
    add('look '+b,[['ls',get(n+'.norm.scale',D4,1,1),0],['aw',pieces(3*K,D,(o,i)=>w[o*D4+i]),1],['ab',get(n+'.qkv.bias',3*small),0],['away',spots,0],
      ['ow',pieces(D,K,(o,i)=>v[o*small+i]),1],['ob',get(n+'.out.bias',D4),0],...next.uniforms],[['zi','z'+b]],[['zo','a'+b],['wo','w'+b]],`
        let l=vec2i(local.xy);let g=vec2i(group.xy);
        // The places behind the edge repeat the last ones.
        let at=(g/4)*32+g%4+l*4-${moved};let source=clamp(at,vec2i(0),end);
        ${rep(D,i=>`let x${i}=${texel('zi',i,'source')};`)}
        var m:array<S,${D}>;{let r=${F}(inverseSqrt((${sum(D,i=>`dot(vec4f(x${i}),vec4f(x${i}))`)})/${D4}.+1e-5));${rep(D,i=>`m[${i}]=x${i}*S(ls[${i}])*r;`)}}
        var ask:array<S,${K}>;
        for(var o=0;o<${3*K};o++){var s=S(ab[o]);for(var i=0;i<${D};i++){s+=aw[o*${D}+i]*m[i];}
          if(o<${K}){ask[o]=s*.25;}else if(o<${2*K}){keys[i32(me)*${K}+o-${K}]=s;}else{values[i32(me)*${K}+o-${2*K}]=s;}}
        workgroupBarrier();
        var score:array<vec4f,64>;var top=vec4f(-1e9);
        for(var t=0;t<64;t++){let f=l-vec2i(t%8,t/8)+7;let k=t*${K};
          let v=vec4f(${[0,1,2,3].map(j=>j<heads?sum(4,i=>`dot(vec4f(ask[${4*j+i}]),vec4f(keys[k+${4*j+i}]))`):'0.').join(',')})+away[f.y*15+f.x];score[t]=v;top=max(top,v);}
        var all=vec4f(0.);${rep(K,i=>`var y${i}=S(0.);`)}
        for(var t=0;t<64;t++){let e=exp(score[t]-top);all+=e;let f=S(e);let k=t*${K};${rep(K,i=>`y${i}+=f[${i>>2}]*values[k+${i}];`)}}
        let f=S(1./max(all,vec4f(1e-9)));${rep(K,i=>`y${i}*=f[${i>>2}];`)}
        if(any(at!=source)){return;}
        ${rep(D,o=>`let z${o}=x${o}+S(ob[${o}])+${sum(K,i=>`ow[${o*K+i}]*y${i}`)};textureStore(zo,at,${o},vec4f(z${o}));`)}
        ${next.body}`,{size:4,extra:`var<workgroup> keys:array<S,${64*K}>;var<workgroup> values:array<S,${64*K}>;`,
        groups:[this.width/4,this.height/4].map(v=>Math.ceil((v+moved)/32)*4)});
  }

  // ---- On the graphics card -----------------------------------------------------
  async prepare() {
    const d=this.device,steps=this.sources();
    const layers={packed:6,z:this.model.wide/4,a:this.model.wide/4,w:this.model.wide/2},one=['big','result'];
    const size=name=>{const kind=name.replace(/\d+$/,'');return one.includes(name)?[1,1]:kind==='z'||kind==='a'||kind==='w'?[4,layers[kind]]:[2,layers[name]||this.model.dim/4];};
    // An image is used again as soon as its last reader is done.
    const free=[],images={},reads={};
    steps.forEach((step,i)=>step.ins.forEach(([,name])=>{reads[name]=i;}));
    const image=name=>images[name]??=(()=>{
      const [per,count]=size(name),key=per+'/'+count,known=free.findIndex(f=>f.key===key);
      if(known>=0)return free.splice(known,1)[0];
      const texture=d.createTexture({label:'Lite '+name,size:[this.width/per,this.height/per,count],format:'rgba16float',
        usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC});
      this.textures.push(texture);
      return {key,texture};
    })();
    // These come from outside.
    const feeds=['pic','old','fit'];
    this.steps=await Promise.all(steps.map(async step=>{
      const module=d.createShaderModule({label:'Lite '+step.name,code:step.code});
      const pipeline=await d.createComputePipelineAsync({label:'Lite '+step.name,layout:'auto',compute:{module,entryPoint:'main'}});
      return {...step,pipeline};
    }));
    if(this.closed)throw Error('Closed');
    for(const [i,step] of this.steps.entries()){
      const uniforms=step.uniforms.map(({v,small})=>{
        const data=small && this.half?Uint16Array.from(v,FrameRefineLite.half):Float32Array.from(v);
        const b=d.createBuffer({size:data.byteLength,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
        d.queue.writeBuffer(b,0,data);this.buffers.push(b);return {buffer:b};
      });
      const view=([name,texture])=>feeds.includes(texture)?texture:image(texture).texture.createView({dimension:step.flat.includes(name)?'2d':'2d-array'});
      step.bind=feed=>d.createBindGroup({layout:step.pipeline.getBindGroupLayout(0),
        entries:[...uniforms,...[...step.ins,...step.outs].map(view)].map((resource,binding)=>({binding,resource:typeof resource==='string'?feed[resource]:resource}))});
      if(!step.ins.some(([,t])=>feeds.includes(t)))step.group=step.bind();
      for(const [,name] of step.ins)if(reads[name]===i && images[name])free.push(images[name]);
      const {per}=step;
      step.size=step.groups||[this.width,this.height].map(v=>Math.ceil(v/per/8));
    }
    this.result=images.result.texture;
    return this;
  }
  // Records steps into an open compute pass. feed: views of the picture, the last
  // result moved to this frame (four numbers a pixel) and how well it fits.
  record(pass,feed,from=0,to=this.steps.length) {
    for(const step of this.steps.slice(from,to)){
      pass.setPipeline(step.pipeline);
      pass.setBindGroup(0,step.group||step.bind(feed));
      pass.dispatchWorkgroups(...step.size);
    }
  }
  // Milliseconds of every step on this graphics card, the fastest of a few runs.
  // Done on an empty picture, one step at a time, so a playing video goes on.
  async measure(runs=6) {
    const d=this.device,n=this.steps.length,times=Array(n).fill(Infinity),own=[];
    const make=()=>{const t=d.createTexture({size:[this.width,this.height],format:'rgba16float',usage:GPUTextureUsage.TEXTURE_BINDING});own.push(t);return t.createView();};
    const feed={pic:make(),old:make(),fit:make()},clock=!!d.features?.has('timestamp-query');
    let set,from,to;
    if(clock){
      set=d.createQuerySet({type:'timestamp',count:2*n});
      from=d.createBuffer({size:16*n,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC});
      to=d.createBuffer({size:16*n,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      own.push(set,from,to);
    }
    try{
      let limit=Infinity;
      for(let run=0;run<runs && !this.closed && performance.now()<limit;run++){
        for(let i=0;i<n && !this.closed;i++){
          const encoder=d.createCommandEncoder({label:'Lite test'});
          const pass=encoder.beginComputePass(clock?{timestampWrites:{querySet:set,beginningOfPassWriteIndex:2*i,endOfPassWriteIndex:2*i+1}}:undefined);
          this.record(pass,feed,i,i+1);pass.end();
          if(clock && i===n-1){encoder.resolveQuerySet(set,0,2*n,from,0);encoder.copyBufferToBuffer(from,0,to,0,16*n);}
          const start=performance.now();
          d.queue.submit([encoder.finish()]);
          await d.queue.onSubmittedWorkDone();
          // The first run also loads the shaders.
          if(!clock && run)times[i]=Math.min(times[i],performance.now()-start);
        }
        if(clock && !this.closed){
          await to.mapAsync(GPUMapMode.READ);
          const t=new BigUint64Array(to.getMappedRange());
          for(let i=0;i<n;i++)if(run && t[2*i+1]>=t[2*i])times[i]=Math.min(times[i],Number(t[2*i+1]-t[2*i])/1e6);
          to.unmap();
        }
        // Two runs are enough on a card that is far too slow anyway.
        if(run)limit=Math.min(limit,performance.now()+500);
      }
    }finally{for(const o of own)o.destroy();}
    if(this.closed)throw Error('Closed');
    return times.map(t=>Number.isFinite(t)?Math.max(t,.02):1);
  }
  destroy() {
    this.closed=true;
    for(const t of this.textures)t.destroy();
    for(const b of this.buffers)b.destroy();
  }
  static whole(bits) {
    const sign=bits&0x8000?-1:1,e=bits>>>10&31,m=bits&1023;
    return sign*(e===31?(m?NaN:Infinity):e?2**(e-15)*(1+m/1024):2**-14*m/1024);
  }
  static half(value) {
    const c=FrameRefineLite.cell??={f:new Float32Array(1)};c.u??=new Uint32Array(c.f.buffer);c.f[0]=value;
    const u=c.u[0],sign=u>>>16&0x8000;let e=(u>>>23&255)-112,m=u&0x7fffff;
    if(e>=31)return sign|0x7bff;
    if(e<=0){if(e<-10)return sign;m|=0x800000;const s=14-e;return sign|(m>>s)+(m>>s-1&1);}
    return sign|Math.min(0x7bff,(e<<10|m>>13)+(m>>12&1));
  }
};
