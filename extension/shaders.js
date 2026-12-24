// All textures store RGB plus perceptual luma in alpha until presentation.
globalThis.FrameRefineShaders = (() => {
  const common = `
    struct Params {
      size: vec2f, history: f32, strength: f32,
      cleanup: f32, temporal: f32, hdr: f32, phase: f32,
      compare: f32, neural: f32, detail: f32, hasOlder: f32,
      white:f32, aggressive:f32, cascade:f32, fitVideo:f32
    }
    @group(0) @binding(0) var<uniform> u: Params;
    @group(0) @binding(1) var linearSampler: sampler;
    fn luma(rgb: vec3f) -> f32 {
      return dot(rgb, select(vec3f(.2126,.7152,.0722),vec3f(.229,.692,.079),u.hdr>0.0));
    }
    fn read(t: texture_2d<f32>, xy: vec2i) -> vec4f {
      return textureLoad(t,clamp(xy,vec2i(0),vec2i(textureDimensions(t))-1),0);
    }
    fn sampleAt(t: texture_2d<f32>, pos: vec2f) -> vec4f {
      return textureSampleLevel(t,linearSampler,pos,0.0);
    }
  `;
  function compute(bindings, body, extra='') {
    return common + bindings.map((name,i) =>
      `@group(0) @binding(${i+2}) var ${name}: ${name==='video'?'texture_external':'texture_2d<f32>'};`).join('\n') + `
      @group(0) @binding(${bindings.length+2}) var dest: texture_storage_2d<rgba16float,write>;
      ${extra}
      @compute @workgroup_size(8,8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let dim = textureDimensions(dest);
        if (any(id.xy>=dim)) {return;}
        let p = vec2i(id.xy);
        let uv = (vec2f(p)+0.5)/vec2f(dim);
        ${body}
      }`;
  }

  const decode = compute(['video'], `
    let ratio = vec2f(textureDimensions(video))/vec2f(dim);
    let count = vec2i(clamp(ceil(ratio-0.05),vec2f(1),vec2f(4)));
    var rgb = vec3f(0);
    for (var y=0;y<count.y;y++){
      for (var x=0;x<count.x;x++){
        let off = (vec2f(f32(x),f32(y))+0.5)/vec2f(count)-0.5;
        rgb += textureSampleBaseClampToEdge(video,linearSampler,uv+off/vec2f(dim)).rgb;
      }
    }
    rgb /= f32(count.x*count.y);
    textureStore(dest,p,vec4f(rgb,luma(rgb)));
  `);
  const playerDecode=compute(['sourceImage'], `
    var rgb=sampleAt(sourceImage,uv).rgb;
    if(u.hdr>.5){
      // Windows Graphics Capture uses linear scRGB, 1.0 = 80 nits. Convert
      // to linear Display P3 relative to the monitor's configured SDR white.
      rgb=mat3x3f(.82259,.0332,.01709, .17753,.96678,.0724, 0.,0.,.9103)*rgb / max(1.,u.white);
      let mag=abs(rgb);
      rgb=sign(rgb)*select(12.92*mag,1.055*pow(mag,vec3f(1./2.4))-.055,mag>vec3f(.0031308));
    }
    textureStore(dest,p,vec4f(rgb,luma(rgb)));
  `);
  // The same picture as 10-bit PQ in BT.2020, half the size of scRGB floats.
  // Written by PlayerCapture.cs for native HDR video. Filters in linear light,
  // as the sampler does with scRGB.
  const playerPacked=compute(['sourceImage'], `
    _=linearSampler;
    let at=uv*vec2f(textureDimensions(sourceImage))-.5;
    let corner=vec2i(floor(at));let part=at-floor(at);
    let top=mix(light(corner),light(corner+vec2i(1,0)),part.x);
    let low=mix(light(corner+vec2i(0,1)),light(corner+vec2i(1,1)),part.x);
    var rgb=mat3x3f(1.34357825,-.06529745,.00282179, -.28217967,1.07578792,-.01959849, -.06139858,-.01049046,1.0167767)
      *mix(top,low,part.y)*125./max(1.,u.white);
    let mag=abs(rgb);
    rgb=sign(rgb)*select(12.92*mag,1.055*pow(mag,vec3f(1./2.4))-.055,mag>vec3f(.0031308));
    textureStore(dest,p,vec4f(rgb,luma(rgb)));
  `,`fn light(xy:vec2i)->vec3f{
    // SMPTE ST 2084, 1.0 = 10000 nits.
    let v=pow(read(sourceImage,xy).rgb,vec3f(1./78.84375));
    return pow(max(v-.8359375,vec3f(0.))/(18.8515625-18.6875*v),vec3f(1./.1593017578125));
  }`);
  // Undo a browser's enlargement, one axis at a time. The weights come from
  // restore.js. Works on gamma coded colors, as the browser did.
  const undo=(vertical)=>common+`
    @group(0) @binding(2) var src: texture_2d<f32>;
    @group(0) @binding(3) var<storage> weights: array<f32>;
    @group(0) @binding(4) var dest: texture_storage_2d<rgba16float,write>;
    fn code(x:vec3f)->vec3f{
      if(u.hdr<.5){return x;}
      let v=x/max(1.,u.white);let m=abs(v);
      return sign(v)*select(12.92*m,1.055*pow(m,vec3f(1./2.4))-.055,m>vec3f(.0031308));
    }
    fn display(x:vec3f)->vec3f{
      if(u.hdr<.5){return x;}
      let m=abs(x);
      let v=mat3x3f(.82259,.0332,.01709, .17753,.96678,.0724, 0.,0.,.9103)*
        (sign(x)*select(m/12.92,pow((m+.055)/1.055,vec3f(2.4)),m>vec3f(.04045)));
      let n=abs(v);
      return sign(v)*select(12.92*n,1.055*pow(n,vec3f(1./2.4))-.055,n>vec3f(.0031308));
    }
    @compute @workgroup_size(8,8)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      let dim=textureDimensions(dest);
      if(any(id.xy>=dim)){return;}
      let p=vec2i(id.xy);
      let stride=i32(arrayLength(&weights)/dim.${vertical?'y':'x'});
      let row=p.${vertical?'y':'x'}*stride;
      let start=i32(weights[row]);
      var sum=vec3f(0.);
      for(var i=0;i<stride-1;i++){
        sum+=weights[row+1+i]*${vertical?'code(read(src,vec2i(p.x,start+i)).rgb)':'read(src,vec2i(start+i,p.y)).rgb'};
      }
      ${vertical?'':'sum=display(clamp(sum,vec3f(0.),vec3f(select(1.,4.,u.hdr>.5))));'}
      textureStore(dest,p,vec4f(sum,${vertical?'1.':'luma(sum)'}));
    }`;
  // Buttons and subtitles are not part of the video. Where the recovered frame
  // does not explain the captured picture, show the captured picture.
  const compose=common+`
    @group(0) @binding(2) var inner: texture_2d<f32>;
    @group(0) @binding(3) var full: texture_2d<f32>;
    @group(0) @binding(4) var raw: texture_2d<f32>;
    @group(0) @binding(5) var<uniform> box: vec4f;
    @group(0) @binding(6) var<uniform> exact: vec4f;
    @group(0) @binding(7) var dest: texture_storage_2d<rgba16float,write>;
    @compute @workgroup_size(8,8)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      if(any(id.xy>=textureDimensions(dest))){return;}
      let p=vec2i(id.xy);
      let shown=read(full,p);
      let q=p-vec2i(box.xy);
      if(any(q<vec2i(0)) || any(q>=vec2i(box.zw))){textureStore(dest,p,shown);return;}
      var off=0.;
      for(var i=0;i<9;i++){
        let at=p+2*vec2i(i%3-1,i/3-1);
        let d=abs(read(full,at).rgb-sampleAt(raw,(vec2f(at)+.5-exact.xy)/exact.zw).rgb);
        off=max(off,max(d.r,max(d.g,d.b)));
      }
      textureStore(dest,p,mix(read(inner,q),shown,smoothstep(.03,.07,off)));
    }`;
  // Edge-aware low-amplitude filtering suppresses quantization steps in flat
  // gradients, with added weight along probable codec block boundaries.
  const clean = compute(['raw'], `
    let c = sampleAt(raw,uv);
    var sum = c.rgb;
    var total = 1.0;
    for (var i=0;i<8;i++){
      let axis = array<vec2i,8>(vec2i(1,0),vec2i(0,1),vec2i(-1,0),vec2i(0,-1),
        vec2i(2,0),vec2i(0,2),vec2i(-2,0),vec2i(0,-2))[i];
      let a = read(raw,p+axis);
      let dist = abs(a.a-c.a);
      let border = any((p+axis)/8 != p/8);
      let limit = (.025+.025*u.cleanup)*select(1.0,1.45,border);
      let weight = (1.0-smoothstep(.004,limit,dist))*select(1.,.4,i>=4);
      sum += a.rgb*weight;
      total += weight;
    }
    let rgb = mix(c.rgb,sum/total,u.cleanup);
    textureStore(dest,p,vec4f(luma(rgb),rgb));
  `);
  function network(layer) {
    const reads = layer.inputs.map((name,i) => `
      @group(0) @binding(${i}) var tex${i}: texture_2d<f32>;
      fn read${i}(p: vec2i) -> vec4f {
        return textureLoad(tex${i},clamp(p,vec2i(0),vec2i(textureDimensions(tex${i}))-1),0);
      }`).join('\n');
    return reads+`
      @group(0) @binding(${layer.inputs.length}) var dest: texture_storage_2d<rgba16float,write>;
      @compute @workgroup_size(8,8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        if (any(id.xy>=textureDimensions(dest))) {return;}
        let p = vec2i(id.xy);
        ${layer.code}
        textureStore(dest,p,res);
      }`;
  }
  // Turn a model into as few passes as possible, with unchanged arithmetic.
  // Layers that read the same neighbourhood share one shader and one set of
  // texture reads, with an output for each feature map. An invocation covers
  // 2x2 pixels, because neighbours need mostly the same inputs. A 1x1 layer runs
  // directly on the values its shader has just computed. WebGPU guarantees
  // four storage textures per shader, which is exactly the widest layer.
  function stages(model,f16=false) {
    const latest={LUMA:-1},stages=[];
    const layers=model.map((layer,id)=>{
      const from=layer.inputs.map(name=>latest[name]);
      latest[layer.name]=id;
      const lines=layer.code.trim().split('\n');
      const terms=[];
      let tail='';
      for(const line of lines.slice(1)){
        const m=/^res \+= (?:((?:vec4f|mat4x4f)\([^)]*\)) \* )?read(\d)\(p\+vec2i\(([^)]*)\)\)(\.x)?;$/.exec(line);
        if(m){
          const [x,y=x]=m[3].split(',').map(Number);
          terms.push({weight:m[1],numbers:m[1]?.slice(m[1].indexOf('(')+1,-1).split(',').map(Number),from:from[m[2]],x,y,red:!!m[4]});
        }else tail+=line;
      }
      return {id,from,bias:lines[0].replace('var res','').replace(';',''),terms,tail};
    });
    for(const layer of layers){
      const stage=stages.at(-1);
      const inner=stage?layer.terms.filter(t=>stage.some(l=>l.id===t.from)):[];
      const sibling=stage && !inner.length && layer.terms.some(t=>stage[0].from.includes(t.from));
      const pointwise=inner.length && layer.terms.every(t=>!t.x && !t.y);
      if(sibling || pointwise)stage.push(layer);
      else stages.push([layer]);
    }
    const make=(type,inputs,outputs,body,sampler)=>`${type==='f16'?'enable f16;':''}
      alias V=vec4<${type}>;
      alias M=mat4x4<${type}>;
      ${inputs.map((_,i)=>`@group(0) @binding(${i}) var t${i}: texture_2d<f32>;`).join('\n')}
      ${outputs.map((_,i)=>`@group(0) @binding(${inputs.length+i}) var o${i}: texture_storage_2d<rgba16float,write>;`).join('\n')}
      ${sampler?`@group(0) @binding(${inputs.length+outputs.length}) var near: sampler;`:''}
      @compute @workgroup_size(8,8)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        let dim=textureDimensions(o0);
        let p=vec2i(id.xy)*2;
        if(any(p>=vec2i(dim))){return;}
        let end=vec2i(textureDimensions(t0))-1;
        ${body}
      }`;
    const V=w=>w.replace(/^vec4f/,'V').replace(/^mat4x4f/,'M');
    const read=(map,x,y)=>`V(textureLoad(t${map},clamp(p+vec2i(${x},${y}),vec2i(0),end),0))`;
    return stages.map((stage,index)=>{
      // The ends of the network carry the picture itself. Rounding there shows
      // as single steps in flat areas, so they always use full precision.
      const half=f16 && index>0 && index<stages.length-1;
      const type=half?'f16':'f32';
      const own=new Set(stage.map(l=>l.id));
      const outputs=stage.filter(l=>l.id===layers.length-1 ||
        stages.slice(index+1).some(s=>s.some(m=>m.from.includes(l.id)))).map(l=>l.id);
      const inputs=[...new Set(stage.flatMap(l=>l.terms.map(t=>t.from)))].filter(id=>!own.has(id));
      const first=stage.filter(l=>!l.from.some(id=>own.has(id)));
      const then=stage.filter(l=>l.from.some(id=>own.has(id)));
      const info={inputs,outputs,label:'Network '+index};
      // Values of one pixel: r<layer>, or r<layer>_<x><y> inside a block.
      const activate=(l,at)=>l.tail.replace(/vec4f/g,'V').replace(/\bres\b/g,'r'+l.id+at)+'\n';
      const start=(l,at)=>`var r${l.id+at}=V${l.bias.slice(l.bias.indexOf('('))};\n`;
      const finish=(at,x,y)=>then.map(l=>start(l,at)+l.terms.map(t=>
        `r${l.id+at}+=${t.weight?V(t.weight)+'*':''}${own.has(t.from)?'r'+t.from+at:read(inputs.indexOf(t.from),x,y)};\n`).join('')+activate(l,at)).join('')+
        outputs.map((id,i)=>`textureStore(o${i},p+vec2i(${x},${y}),vec4f(r${id+at}));\n`).join('');
      const four=[[0,0],[0,1],[1,0],[1,1]];

      if(stage[0].terms[0].red){
        // The first layer looks at 5x5 luminance values. A 2x2 block of
        // results needs 6x6 of them, which is nine reads. Mirrored views and
        // the packed 2x lattice of the second scale are read in place.
        const views={};
        for(const view of ['','x','y','xy','packed']){
          const flipX=view.includes('x'), flipY=view.includes('y') && view!=='packed', packed=view==='packed';
          let code='let size=vec2f(dim);\n';
          for(let x=0;x<3;x++)for(let y=0;y<3;y++){
            const g=`g${x}${y}`;
            if(packed){
              code+=`var ${g}=textureLoad(t0,clamp(p/2+vec2i(${x-1},${y-1}),vec2i(0),end),0);\n`;
              // Repeat the outermost lattice line, not the outermost texel.
              if(x===0)code+=`if(p.x==0){${g}=${g}.xyxy;}\n`;
              if(x===2)code+=`if(p.x/2==end.x){${g}=${g}.zwzw;}\n`;
              if(y===0)code+=`if(p.y==0){${g}=${g}.xxzz;}\n`;
              if(y===2)code+=`if(p.y/2==end.y){${g}=${g}.yyww;}\n`;
            }else{
              const at=`vec2f(p)+vec2f(${2*x-1},${2*y-1})`;
              code+=`let ${g}=textureGather(0,t0,near,${view?`vec2f(${flipX?'size.x-':''}(${at}).x,${flipY?'size.y-':''}(${at}).y)`:`(${at})`}/size);\n`;
            }
          }
          const value=(x,y)=>{
            const right=(x&1)!==+flipX, low=(y&1)!==+flipY;
            return `${type}(g${(x+2)>>1}${(y+2)>>1}.${packed?'xyzw'[(x&1)*2+(y&1)]:low?(right?'y':'x'):(right?'z':'w')})`;
          };
          for(const [x,y] of four){
            const at='_'+x+y;
            for(const l of first)code+=start(l,at)+`r${l.id+at}+=${l.terms.map(t=>V(t.weight)+'*'+value(t.x+x,t.y+y)).join('+\n')};\n`+(l.tail?activate(l,at):'');
            code+=finish(at,x,y);
          }
          views[view]={code:make(type,inputs,outputs,code,!packed),gather:!packed};
        }
        return {...info,views};
      }

      // Winograd's F(2x2,3x3): the same convolution for a 2x2 block of
      // results with 16 products per channel pair in place of 36, and 16 reads
      // of each map in place of 36. Half precision keeps every input map in
      // registers at once. Full precision takes them one after the other, for
      // the same number of registers and a few more additions.
      const maps=[...new Set(first.flatMap(l=>l.terms.map(t=>inputs.indexOf(t.from))))];
      const G=[[1,0,0],[.5,.5,.5],[.5,-.5,.5],[0,0,1]];
      const lines=['%0-%2','%1+%2','%2-%1','%1-%3'];
      let code='';
      for(const l of first)for(const [x,y] of four)code+=start(l,'_'+x+y);
      for(const group of half?[maps]:maps.map(m=>[m])){
        code+='{\n';
        for(const i of group)for(let x=0;x<4;x++){
          for(let y=0;y<4;y++)code+=`let x${i}${x}${y}=${read(i,x-1,y-1)};\n`;
          for(let b=0;b<4;b++)code+=`let y${i}${x}${b}=${lines[b].replace(/%(\d)/g,`x${i}${x}$1`)};\n`;
        }
        for(let a=0;a<4;a++){
          for(let b=0;b<4;b++){
            for(const i of group)code+=`let d${i}${a}${b}=${lines[a].replace(/%(\d)/g,`y${i}$1${b}`)};\n`;
            for(const l of first)code+=`let m${l.id}_${a}${b}=`+group.map(i=>{
              const sum=Array(16).fill(0);
              for(const t of l.terms)if(t.from===inputs[i]){
                const w=G[a][t.x+1]*G[b][t.y+1];
                if(w)t.numbers.forEach((n,k)=>sum[k]+=n*w);
              }
              return `M(${sum.map(n=>n.toFixed(10)).join(',')})*d${i}${a}${b}`;
            }).join('+')+';\n';
          }
          for(const l of first){
            const m=b=>`m${l.id}_${a}${b}`;
            code+=`let u${l.id}_${a}0=${m(0)}+${m(1)}+${m(2)};let u${l.id}_${a}1=${m(1)}-${m(2)}-${m(3)};\n`;
            for(const y of [0,1]){
              if(a<3)code+=`r${l.id}_0${y}+=u${l.id}_${a}${y};`;
              if(a>0)code+=`r${l.id}_1${y}${a===1?'+':'-'}=u${l.id}_${a}${y};`;
            }
          }
        }
        code+='}\n';
      }
      for(const [x,y] of four){
        const at='_'+x+y;
        for(const l of first)if(l.tail)code+=activate(l,at);
        code+=finish(at,x,y);
      }
      return {...info,views:{'':{code:make(type,inputs,outputs,code)}}};
    });
  }
  // Mirrored views read a flipped input. Undo BOTH the pixel
  // transform and the packed subpixel permutation before averaging views.
  const viewPass=(count,code)=>network({inputs:Array.from({length:count}),code:
    'let end=vec2i(textureDimensions(tex0))-vec2i(1);'+code});
  const ensemble={
    // Bilinear 2x subpixel centers give the Efficient training head a cheap
    // explicit spatial prediction. Production Efficient stays shader-only.
    spatial:viewPass(1,`
      let center=read0(p).x;
      var res=vec4f(0.);
      for(var i=0;i<4;i++){
        let d=vec2i((i/2)*2-1,(i%2)*2-1);
        let a=read0(clamp(p+vec2i(d.x,0),vec2i(0),end)).x;
        let b=read0(clamp(p+vec2i(0,d.y),vec2i(0),end)).x;
        res[i]=(9.*center+3.*(a+b)+read0(clamp(p+d,vec2i(0),end)).x)/16.;
      }`),
    fuse2:viewPass(2,'let res=.5*(read0(p)+read1(end-p).wzyx);'),
    fuse4:viewPass(4,`
      let a=read0(p);
      let b=read1(vec2i(end.x-p.x,p.y)).zwxy;
      let c=read2(vec2i(p.x,end.y-p.y)).yxwz;
      let d=read3(end-p).wzyx;
      let mean=.25*(a+b+c+d);
      let mid=.5*((a+b+c+d)-min(min(a,b),min(c,d))-max(max(a,b),max(c,d)));
      let res=mix(mean,mid,.25);`)
  };
  // Neighbour differences of the source, once per source pixel. They are linear,
  // so sampling them between pixels gives what sampling every neighbour would.
  const edges=full=>`
    @group(0) @binding(0) var base: texture_2d<f32>;
    ${(full?['cross','wide','shape','wideY']:['cross','wide']).map((name,i)=>
      `@group(0) @binding(${i+1}) var ${name}: texture_storage_2d<rgba16float,write>;`).join('\n')}
    @compute @workgroup_size(8,8)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      let p=vec2i(id.xy);
      let end=vec2i(textureDimensions(base))-1;
      if(any(p>end)){return;}
      let left=textureLoad(base,max(p-vec2i(1,0),vec2i(0)),0);
      let right=textureLoad(base,min(p+vec2i(1,0),end),0);
      let top=textureLoad(base,max(p-vec2i(0,1),vec2i(0)),0);
      let bottom=textureLoad(base,min(p+vec2i(0,1),end),0);
      let far=.25*(textureLoad(base,max(p-vec2i(2,0),vec2i(0)),0).x+textureLoad(base,min(p+vec2i(2,0),end),0).x+
                   textureLoad(base,max(p-vec2i(0,2),vec2i(0)),0).x+textureLoad(base,min(p+vec2i(0,2),end),0).x);
      textureStore(cross,p,vec4f(left.x,right.x,top.x,bottom.x));
      textureStore(wide,p,vec4f(right.yzw-left.yzw,far));
      ${full?`let c=textureLoad(base,p,0).x;
      textureStore(shape,p,vec4f(c,right.x-left.x,bottom.x-top.x,4.*c-left.x-right.x-top.x-bottom.x));
      textureStore(wideY,p,vec4f(bottom.yzw-top.yzw,0.));`:''}
    }`;
  // Subpixel index = x*2+y per FSRCNNX aggregation pass. Sample the packed
  // prediction directly so the second scale can be non-integral.
  const reconstruct = compute(['base','prediction','highPass','cross','wide','shape','wideY'], `
    let n = vec2f(textureDimensions(base));
    let d = 1./n;
    var c = sampleAt(base,uv);
    let around = sampleAt(cross,uv);
    let left = around.x;
    let right = around.y;
    let top = around.z;
    let bottom = around.w;
    let low = min(min(left,right),min(top,bottom));
    let high = max(max(left,right),max(top,bottom));
    let contrast = high-low;
    let fine = u.detail>.5 && u.strength>.5;
    var y = c.x;
    if(u.aggressive<.5){
      // A sharp cubic instead of blending two pixels. It takes four more reads.
      // Aggressive gains nothing from it on compressed video and flickers more.
      let at=uv*n-.5;let o=floor(at);let f=at-o;
      let w0=f*(-.5+f*(1.-.5*f));let w3=f*f*(-.5+.5*f);
      let w1=1.+f*f*(-2.5+1.5*f);let w2=f*(.5+f*(2.-1.5*f));
      let w=w1+w2;let mid=(o+.5+w2/w)*d;let a=(o-.5)*d;let b=(o+2.5)*d;
      let sum=sampleAt(base,mid)*w.x*w.y+sampleAt(base,vec2f(a.x,mid.y))*w0.x*w.y+sampleAt(base,vec2f(b.x,mid.y))*w3.x*w.y
        +sampleAt(base,vec2f(mid.x,a.y))*w.x*w0.y+sampleAt(base,vec2f(mid.x,b.y))*w.x*w3.y;
      let all=w.x*w.y+(w0.x+w3.x)*w.y+w.x*(w0.y+w3.y);
      c=sum/all;y=c.x;
    }
    if(u.neural>0.0) {
      var predictionY:f32;
      if(all(dim==2*textureDimensions(base))) {
        // Exact 2x output hits the sample centers.
        predictionY = subpixel(p);
      } else {
        let coord = uv*(n*2.)-.5;
        let a = vec2i(floor(coord));
        let f = fract(coord);
        // Resample the predicted 2x lattice with a bounded cubic filter at
        // non-integer scales.
        let v = lattice(a-1);
        let mid = mix(vec2f(v[1].y,v[2].y),vec2f(v[1].z,v[2].z),f.x);
        predictionY = mix(mid.x,mid.y,f.y);
        let cubic=vec4f(catmull(v[0],f.x),catmull(v[1],f.x),catmull(v[2],f.x),catmull(v[3],f.x));
        predictionY+=clamp(catmull(cubic,f.y)-predictionY,-.024,.024);
      }
      if(u.cascade>.5){
        // A second neural stage predicts a 4x lattice. Limit the innovation
        // near flat areas and strong edges to avoid amplifying codec noise.
        let pos=uv*n*4.-.5;
        let origin=vec2i(floor(pos));
        let t=fract(pos);
        let a0=mix(four(origin),four(origin+vec2i(1,0)),t.x);
        let a1=mix(four(origin+vec2i(0,1)),four(origin+vec2i(1,1)),t.x);
        let limit=.005+.036*smoothstep(.014,.18,contrast);
        predictionY+=clamp(mix(a0,a1,t.y)-predictionY,-limit,limit)*.78;
      }
      if(u.aggressive>.5){
        // Back-project the DC error of the packed 2x prediction. Bilinear
        // interpolation of the error keeps fractional scaling continuous.
        let mean=dot(sampleAt(prediction,uv),vec4f(.25));
        let correction=clamp(c.x-mean,-.022,.022);
        predictionY+=correction*.22*(1.-smoothstep(.32,.72,contrast));
      }
      let trust = select(select(.92,.95,fine),select(.58,.72,fine),u.hdr>0.);
      y = mix(y,clamp(predictionY,min(low,y)-.012,max(high,y)+.012),trust);
    }
    let gain = u.strength*smoothstep(.013,.16,contrast)*(1.-.65*smoothstep(.4,.9,contrast));
    var residual = clamp((y-.25*(left+right+top+bottom))*gain,-.035,.035);
    if(fine) {
      // A second, wider band restores weak local texture. Reduce the
      // contribution at strong edges and bound overshoot in the final clamp.
      let near=.25*(left+right+top+bottom);
      let textureWeight=smoothstep(.018,.085,contrast)*(1.-smoothstep(.15,.34,contrast));
      var far=near;
      if(textureWeight>0.){far=sampleAt(wide,uv).w;}
      // The learned prediction has already restored sharp edges. Emphasize
      // contrast where it still looks like the filtered input, not its overshoot.
      let confidence=smoothstep(.005,.04,abs(y-c.x));
      let boost=select(1.,.78-.18*confidence,u.neural>0.);
      residual=boost*(residual+clamp(.15*(near-far)+.17*(c.x-near),-.015,.015)*textureWeight);
    }
    if(u.aggressive>.5 && u.neural>.5){
      // Suppress double sharpening on edges already separated by the CNN.
      // Preserve weak texture where the network stayed close to the source.
      let edge=smoothstep(.003,.028,abs(y-c.x));
      residual*=1.-.78*edge;
    }
    if(u.aggressive>.5 && contrast>.012 && contrast<.36){
      // Self-examples. Compare the local luminance, gradient and curvature
      // against nearby patches, then synthesize the donor's fine band at
      // twice its frequency. Neighbor weights vary continuously across frames.
      let here=vec4f(c.x,right-left,bottom-top,4.*c.x-left-right-top-bottom);
      var total=.18;
      var detail=0.;
      for(var i=0;i<4;i++){
        let sign=select(-1.,1.,i>=2);
        let delta=select(vec2f(3.,1.),vec2f(-1.,3.),i%2==1)*sign*d;
        let v=uv+delta;
        let there=sampleAt(shape,v);
        let diff=(there-here)*vec4f(7.,6.,6.,3.);
        let weight=1./(1.+dot(diff,diff));
        let phase=fract(uv*n)-.5;
        let sub=v+phase*d;
        var band:f32;
        if(u.neural<=.5){band=sampleAt(base,sub).x-there.x;}
        else{
          let packed=sampleAt(prediction,sub);
          let t=smoothstep(vec2f(-.5),vec2f(.5),phase);
          let highRes=mix(mix(packed.x,packed.y,t.y),mix(packed.z,packed.w,t.y),t.x);
          band=highRes-dot(packed,vec4f(.25));
        }
        // Window to zero on cell boundaries to avoid seams.
        let envelope=1.-smoothstep(.26,.5,max(abs(phase.x),abs(phase.y)));
        detail+=weight*clamp(band,-.045,.045)*envelope;
        total+=weight;
      }
      let mask=smoothstep(.012,.068,contrast)*(1.-smoothstep(.16,.36,contrast));
      residual+=.46*mask*clamp(detail/total*1.25+here.w*.053,-.024,.024);
    }
    y = clamp(y+residual,min(c.x,low)-.008,max(c.x,high)+.008);
    var color=c.yzw+(y-c.x);
    if(u.aggressive>.5 && u.neural>.5 && contrast>.01){
      // Local luma/chroma regression transfers only correlated color edges.
      // Work in opponent color so the neural luminance stays unchanged.
      let dx=right-left;
      let dy=bottom-top;
      let slope=((sampleAt(wide,uv).xyz-dx)*dx+(sampleAt(wideY,uv).xyz-dy)*dy)/(dx*dx+dy*dy+.0025);
      color+=clamp(slope*(y-c.x)*.64,vec3f(-.024),vec3f(.024));
    }
    textureStore(dest,p,vec4f(color,y));
  `,`
    fn four(xy:vec2i)->f32{
      let q=clamp(xy,vec2i(0),vec2i(textureDimensions(highPass))*2-1);
      return textureLoad(highPass,q/2,0)[(q.x%2)*2+q.y%2];
    }
    // The packed prediction, continued past its borders by the last line.
    fn cell(q:vec2i,end:vec2i,border:bool)->vec4f{
      var v=textureLoad(prediction,clamp(q,vec2i(0),end),0);
      if(border){
        v=select(select(v,v.xyxy,q.x<0),v.zwzw,q.x>end.x);
        v=select(select(v,v.xxzz,q.y<0),v.yyww,q.y>end.y);
      }
      return v;
    }
    // Four by four values of the 2x lattice, as rows. They always lie within
    // nine texels, so nothing is read twice.
    fn line(a:vec4f,b:vec4f,c:vec4f,odd:bool)->array<vec4f,2>{
      return array<vec4f,2>(select(vec4f(a.xz,b.xz),vec4f(a.z,b.xz,c.x),odd),
        select(vec4f(a.yw,b.yw),vec4f(a.w,b.yw,c.y),odd));
    }
    fn lattice(xy:vec2i)->array<vec4f,4>{
      let q=xy>>vec2u(1);
      let odd=(xy&vec2i(1))==vec2i(1);
      let end=vec2i(textureDimensions(prediction))-1;
      let border=any(q<vec2i(0)) || any(q+2>end);
      let r0=line(cell(q,end,border),cell(q+vec2i(1,0),end,border),cell(q+vec2i(2,0),end,border),odd.x);
      let r1=line(cell(q+vec2i(0,1),end,border),cell(q+vec2i(1,1),end,border),cell(q+vec2i(2,1),end,border),odd.x);
      if(!odd.y){return array<vec4f,4>(r0[0],r0[1],r1[0],r1[1]);}
      let r2=line(cell(q+vec2i(0,2),end,border),cell(q+vec2i(1,2),end,border),cell(q+vec2i(2,2),end,border),odd.x);
      return array<vec4f,4>(r0[1],r1[0],r1[1],r2[0]);
    }
    fn catmull(v:vec4f,t:f32)->f32{
      return v.y+.5*t*(v.z-v.x+t*(2.*v.x-5.*v.y+4.*v.z-v.w+t*(3.*(v.y-v.z)+v.w-v.x)));
    }
    fn subpixel(xy:vec2i)->f32{
      let q = clamp(xy,vec2i(0),vec2i(textureDimensions(prediction))*2-1);
      return textureLoad(prediction,q/2,0)[(q.x%2)*2+q.y%2];
    }
  `);
  // Estimate a current-to-previous vector per block with coarse-to-fine
  // search. A bad match (including a cut) has zero confidence.
  const motion = compute(['current','previous'], `
    let stepSize = 1./vec2f(textureDimensions(current));
    var offset = vec2f(0);
    var error = cost(uv,offset,stepSize);
    let initial = error;
    if(u.history>0. && error>.008) {
      for (var radius=8;radius>=1;radius/=2){
        let origin = offset;
        for(var j=-1;j<=1;j++){
          for(var i=-1;i<=1;i++){
            if(i==0 && j==0){continue;}
            let trial = origin+vec2f(f32(i*radius),f32(j*radius))*stepSize;
            let score = cost(uv,trial,stepSize)+.0002*length(trial/stepSize);
            if(score<error){ offset=trial; error=score; }
          }
        }
      }
    }
    if (u.detail>.5 && error>.002) {
      // Two fractional steps resolve texture motion between pixel centers.
      for(var radius=.5;radius>=.25;radius*=.5){
        let origin=offset;
        for(var j=-1;j<=1;j++){
          for(var i=-1;i<=1;i++){
            if(i==0 && j==0){continue;}
            let trial=origin+vec2f(f32(i),f32(j))*radius*stepSize;
            let score=cost(uv,trial,stepSize)+.0002*length(trial/stepSize);
            if(score<error){offset=trial;error=score;}
          }
        }
      }
    }
    let confidence = u.history*(1.-smoothstep(.025,.115,error));
    textureStore(dest,p,vec4f(offset,confidence,initial));
  `,`
    fn cost(center:vec2f,delta:vec2f,px:vec2f)->f32{
      var sum=0.;
      for(var i=-1;i<=1;i++){
        for(var j=-1;j<=1;j++){
          let q=center+vec2f(f32(i),f32(j))*px*3.;
          sum+=abs(sampleAt(current,q).a-sampleAt(previous,q+delta).a);
        }
      }
      return sum/9.;
    }
  `);
  // Forward/backward consistency rejects newly exposed pixels. A second
  // history tap follows the previous frame's vector into the older image.
  const history = compute(['fresh','old','older','flow','inverse','priorFlow'], `
    let c=read(fresh,p);
    let v=sampleAt(flow,uv);
    let q=uv+v.xy;
    let reverse=sampleAt(inverse,q);
    let mismatch=length((v.xy+reverse.xy)*u.size);
    let inside=all(q>=vec2f(0)) && all(q<=vec2f(1));
    let reliable=select(0.,min(v.z,reverse.z)*(1.-smoothstep(.65,3.5,mismatch)),inside);
    var mean=vec3f(0);
    var square=vec3f(0);
    for(var j=-1;j<=1;j++){
      for(var i=-1;i<=1;i++){
        let neighbor=read(fresh,p+vec2i(i,j)).rgb;
        mean+=neighbor;
        square+=neighbor*neighbor;
      }
    }
    mean/=9.;
    let sigma=sqrt(max(vec3f(0),square/9.-mean*mean));
    let radius=1.25*sigma+.006;
    let a=sampleAt(old,q);
    let earlier=sampleAt(priorFlow,q);
    let b=sampleAt(older,q+earlier.xy);
    let agree=earlier.z*(1.-smoothstep(.015,.11,length(a.rgb-b.rgb)))*u.hasOlder;
    var estimate=mix(a.rgb,b.rgb,.32*agree);
    if(u.aggressive>.5){
      // Compare aligned samples against the current observation. Reject
      // occlusions and disagreeing history at scene cuts and moving edges.
      let scale=.0008+dot(sigma,sigma)*.28;
      let wa=exp(-dot(a.rgb-c.rgb,a.rgb-c.rgb)/scale);
      let wb=exp(-dot(b.rgb-c.rgb,b.rgb-c.rgb)/scale)*agree*.7;
      estimate=(a.rgb*wa+b.rgb*wb+c.rgb*.12)/(wa+wb+.12);
    }
    let clipped=clamp(estimate,mean-radius,mean+radius);
    let trust=reliable*(1.-smoothstep(.035,.18,length(c.rgb-estimate)));
    // Retain current-frame detail where the aligned history would soften
    // moving lettering or high-contrast edges.
    let preserve=select(1.,1.-.82*smoothstep(.025,.18,length(sigma)),u.aggressive>.5);
    let rgb=mix(c.rgb,clipped,trust*u.temporal*preserve);
    textureStore(dest,p,vec4f(rgb,luma(rgb)));
  `);
  const stabilize = compute(['fresh','old','flow'], `
    let c=read(fresh,p);
    let v=sampleAt(flow,uv);
    let prior=sampleAt(old,uv+v.xy);
    let delta = prior.rgb-c.rgb;
    let trust = v.z*(1.-smoothstep(.018,.11,length(delta)));
    let rgb=c.rgb+clamp(delta,vec3f(-.04),vec3f(.04))*u.temporal*trust;
    textureStore(dest,p,vec4f(rgb,luma(rgb)));
  `);
  const screenDetail=`
    // Restore local contrast at the display pixel scale, after reconstruction.
    // Keep the correction out of history to avoid feedback and accumulated halos.
    fn detailAt(t:texture_2d<f32>,pos:vec2i)->f32{
      let c=read(t,pos).a;
      let dx=vec2i(1,0);
      let dy=vec2i(0,1);
      let m=vec4f(read(t,pos-dx).a,read(t,pos+dx).a,
                  read(t,pos-dy).a,read(t,pos+dy).a);
      let w=vec4f(read(t,pos-3*dx).a,read(t,pos+3*dx).a,
                  read(t,pos-3*dy).a,read(t,pos+3*dy).a);
      let lo=min(min(m.x,m.y),min(m.z,m.w));
      let hi=max(max(m.x,m.y),max(m.z,m.w));
      let range=max(c,hi)-min(c,lo);
      let middle=dot(m,vec4f(.25));
      let outer=dot(w,vec4f(.25));
      let strength=smoothstep(.009,.055,range)*(1.-.72*smoothstep(.26,.76,range))*
        select(1.,.70,u.neural>.5);
      let delta=((c-middle)*.76+(middle-outer)*.18)*strength;
      // Bound the extremes using local support. Black/white letters cannot
      // acquire bright or dark fringes outside the immediate edge.
      let margin=min(.010,range*.095)*(1.-smoothstep(.19,.5,range));
      let limit=min(.052,range*.23);
      return clamp(delta,max(-limit,min(0.,lo-c)-margin),min(limit,max(0.,hi-c)+margin));
    }
  `;
  const screenVertex=`
    struct ScreenPoint { @builtin(position) pos:vec4f, @location(0) uv:vec2f }
    @vertex fn vertex(@builtin(vertex_index) i:u32)->ScreenPoint{
      let v=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
      return ScreenPoint(vec4f(v[i],0,1),v[i]*vec2f(.5,-.5)+vec2f(.5));
    }
    fn screenColor(color:vec3f)->vec4f{
      var rgb=color;
      if(u.hdr>.5){
        let magnitude=abs(rgb);
        rgb=sign(rgb)*select(magnitude/12.92,pow((magnitude+.055)/1.055,vec3f(2.4)),magnitude>vec3f(.04045));
      }
      return vec4f(rgb,1.);
    }
  `;
  const present = common + `
    @group(0) @binding(2) var current: texture_2d<f32>;
    @group(0) @binding(3) var raw: texture_2d<f32>;
    ${screenDetail}
    ${screenVertex}
    @fragment fn fragment(point:ScreenPoint)->@location(0) vec4f{
      let uv=select(point.pos.xy/u.size,point.uv,u.fitVideo>.5);
      let footprint=fwidth(point.uv);
      var rgb:vec3f;
      if(u.fitVideo>.5){
        // Integrate the reconstructed picture over the player pixel.
        let d=max(vec2f(0.),footprint-vec2f(1.)/u.size)*.5;
        let e=d*vec2f(1.,-1.);
        rgb=(sampleAt(current,uv-d)+sampleAt(current,uv+d)+
             sampleAt(current,uv-e)+sampleAt(current,uv+e)).rgb*.25;
      }else{rgb=textureLoad(current,vec2i(point.pos.xy),0).rgb;}
      if(u.aggressive>.5){rgb+=vec3f(detailAt(current,vec2i(uv*u.size)));}
      if(u.compare>0. && uv.x<u.compare) {rgb=sampleAt(raw,uv).rgb;}
      if(u.compare>0. && abs(uv.x-u.compare)<footprint.x) {rgb=vec3f(.42,.96,.84);}
      return screenColor(rgb);
    }
  `;
  // ---- Frame generation ----------------------------------------------------
  // Motion is measured on a small picture (about 640 pixels wide) whatever the
  // output size is, in both directions, from coarse to fine. Vectors are stored
  // relative to the picture size, so every pass can sample them with uv.
  const small=(bindings,outputs,body,extra='',format='rgba16float')=>common+bindings.map((name,i)=>
    `@group(0) @binding(${i+2}) var ${name}: texture_2d<f32>;`).join('\n')+outputs.map((name,i)=>
    `@group(0) @binding(${bindings.length+2+i}) var ${name}: texture_storage_2d<${format},write>;`).join('\n')+`
    ${extra}
    @compute @workgroup_size(8,8)
    fn main(@builtin(global_invocation_id) id: vec3u) {
      let dim=textureDimensions(${outputs[0]});
      if(any(id.xy>=dim)){return;}
      let p=vec2i(id.xy);
      let uv=(vec2f(p)+.5)/vec2f(dim);
      // Every pass gets the same first two bindings, used or not.
      _=u.size;_=linearSampler;
      ${body}
    }`;
  // Average the source pixels behind one small pixel. Two bilinear reads per
  // axis cover up to four source pixels. Keeps luma and part of the chroma.
  const fgSmall=small(['src'],['dest'],`
    let ratio=vec2f(textureDimensions(src))/vec2f(dim);
    let n=vec2i(clamp(ceil(ratio*.5-.05),vec2f(1.),vec2f(4.)));
    var rgb=vec3f(0.);
    for(var y=0;y<n.y;y++){for(var x=0;x<n.x;x++){
      let off=(vec2f(f32(x),f32(y))+.5)/vec2f(n)-.5;
      rgb+=sampleAt(src,uv+off/vec2f(dim)).rgb;
    }}
    rgb=clamp(rgb/f32(n.x*n.y),vec3f(0.),vec3f(1.5));
    let y=luma(rgb);
    textureStore(dest,p,vec4f(y,.4*(rgb.b-y),.4*(rgb.r-y),1.));
  `);
  // Median of medians, close enough to a true median and much cheaper.
  const middle=`
    fn within(q:vec2f)->bool{return all(q>=vec2f(0.)) && all(q<=vec2f(1.));}
    fn mid(a:vec2f,b:vec2f,c:vec2f)->vec2f{return max(min(a,b),min(max(a,b),c));}
    fn around(t:texture_2d<f32>,p:vec2i,d:i32)->vec2f{
      var v:array<vec2f,3>;
      for(var y=0;y<3;y++){v[y]=mid(read(t,p+vec2i(-d,(y-1)*d)).xy,read(t,p+vec2i(0,(y-1)*d)).xy,read(t,p+vec2i(d,(y-1)*d)).xy);}
      return mid(v[0],v[1],v[2]);
    }`;
  const fgHalf=small(['src'],['dest'],`
    let d=1./vec2f(textureDimensions(src));
    textureStore(dest,p,.25*(sampleAt(src,uv-d)+sampleAt(src,uv+d)+
      sampleAt(src,uv+vec2f(d.x,-d.y))+sampleAt(src,uv+vec2f(-d.x,d.y))));
  `);
  // One 8x8 window per 4x4 cell. Candidates come from the coarser level, then
  // a short local search. 'top' searches everything, 'last' adds a gradient
  // step for sub-pixel motion.
  const search=kind=>small(kind==='top'?['now','before']:['now','before','coarseF','coarseB'],['outF','outB'],`
    let px=1./vec2f(textureDimensions(now));
    textureStore(outF,p,estimate(now,before,${kind==='top'?'':'coarseF,'}uv,px));
    textureStore(outB,p,estimate(before,now,${kind==='top'?'':'coarseB,'}uv,px));
  `,`
    var<private> block:array<vec3f,16>;
    var<private> pull:f32;
    var<private> edge:f32;
    const DIRECTIONS=array<vec2f,8>(vec2f(1.,0.),vec2f(-1.,0.),vec2f(0.,1.),vec2f(0.,-1.),vec2f(1.,1.),vec2f(-1.,-1.),vec2f(1.,-1.),vec2f(-1.,1.));
    fn tap(i:i32)->vec2f{return vec2f(vec2i(i&3,i>>2)*2-3);}
    fn cost(t:texture_2d<f32>,at:vec2f,px:vec2f)->f32{
      var sum=0.;
      for(var i=0;i<16;i++){
        let q=at+tap(i)*px;
        let d=abs(block[i]-sampleAt(t,q).xyz);
        // Outside the picture nothing is known. Let the neighbours decide.
        let e=d.x+d.y+d.z;
        sum+=select(e,min(e,edge),!within(q));
      }
      return sum/16.;
    }
    // Neighbours move alike. Small corrections are free, a repeated texture
    // is not a reason to jump to the next repetition.
    fn apart(v:vec2f,guess:vec2f,px:vec2f)->f32{
      return pull*clamp(length((v-guess)/px)-${kind==='last'?'1.':'0.'},0.,16.);
    }
    ${kind==='last'?`
    var<private> slope:array<vec2f,16>;
    // Sub-pixel motion from the brightness gradient. Two steps are enough.
    fn settle(b:texture_2d<f32>,start:vec3f,guess:vec2f,uv:vec2f,px:vec2f)->vec3f{
      var at=start;
      if(at.z<.0015){return at;}
      var h=vec3f(1e-4,0.,1e-4);
      for(var i=0;i<16;i++){let g=slope[i];h+=vec3f(g.x*g.x,g.x*g.y,g.y*g.y);}
      let det=h.x*h.z-h.y*h.y;
      for(var k=0;k<2;k++){
        var r=vec2f(0.);
        for(var i=0;i<16;i++){r+=slope[i]*(block[i].x-sampleAt(b,uv+at.xy+tap(i)*px).x);}
        let v=at.xy+clamp(vec2f(h.z*r.x-h.y*r.y,h.x*r.y-h.y*r.x)/det,vec2f(-1.),vec2f(1.))*px;
        let e=cost(b,uv+v,px)+apart(v,guess,px);
        if(e>=at.z){break;}
        at=vec3f(v,e);
      }
      return at;
    }`:''}
    fn estimate(a:texture_2d<f32>,b:texture_2d<f32>,${kind==='top'?'':'coarse:texture_2d<f32>,'}uv:vec2f,px:vec2f)->vec4f{
      var mean=0.;
      for(var i=0;i<16;i++){block[i]=sampleAt(a,uv+tap(i)*px).xyz;mean+=block[i].x/16.;}
      // Weigh neighbours against the contrast of this cell.
      var contrast=0.;
      for(var i=0;i<16;i++){contrast+=abs(block[i].x-mean)/16.;}
      pull=${kind==='top'?'.0015':'.0003'}+${kind==='last'?'.02':'.04'}*contrast;
      edge=${kind==='top'?'9.':'.02+1.2*contrast'};
      ${kind==='last'?`for(var i=0;i<16;i++){
        let q=uv+tap(i)*px;
        slope[i]=.5*vec2f(sampleAt(a,q+vec2f(px.x,0.)).x-sampleAt(a,q-vec2f(px.x,0.)).x,
                          sampleAt(a,q+vec2f(0.,px.y)).x-sampleAt(a,q-vec2f(0.,px.y)).x);
      }`:''}
      let still=cost(b,uv,px);
      var best=vec2f(0.);
      var error=still;
      ${kind==='top'?`
      for(var y=-4;y<=4;y++){for(var x=-4;x<=4;x++){
        let o=vec2f(f32(x),f32(y));
        let e=cost(b,uv+o*px,px)+pull*length(o);
        if(e<error){error=e;best=o*px;}
      }}`:`
      // The parent cell and its neighbours on the side of this cell.
      let at=uv*vec2f(textureDimensions(coarse));
      let side=select(vec2f(-1.),vec2f(1.),fract(at)>vec2f(.5));
      let parent=vec2i(at);
      let guess=around(coarse,parent,1);
      error+=apart(best,guess,px);
      for(var i=0;i<${kind==='last'?4:6};i++){
        let o=array<vec2f,6>(vec2f(0.),vec2f(1.,0.),vec2f(0.,1.),vec2f(1.,1.),vec2f(-1.,0.),vec2f(0.,-1.))[i]*side;
        let v=select(read(coarse,parent+vec2i(o)).xy,guess,i==0);
        if(i>0 && all(abs(v-guess)<.25*px)){continue;}
        let e=cost(b,uv+v,px)+apart(v,guess,px);
        if(e<error){error=e;best=v;}
      }
      ${kind==='mid'?`
      for(var r=2.;r>=1.;r-=1.){`:'{let r=1.;'}
        let origin=best;
        for(var i=0;i<${kind==='mid'?8:4};i++){
          let v=origin+DIRECTIONS[i]*r*px;
          let e=cost(b,uv+v,px)+apart(v,guess,px);
          if(e<error){error=e;best=v;}
        }
      }`}
      ${kind==='last'?`
      var found=settle(b,vec3f(best,error),guess,uv,px);
      if(found.z>.004 && length(found.xy/px)>2. && within(uv+found.xy)){
        // Not a good match. The coarse levels can mistake a repeated texture or
        // a caption, so look again around no motion, without their advice.
        var again=vec3f(0.,0.,still);
        for(var r=4.;r>=1.;r*=.5){
          let origin=again.xy;
          for(var i=0;i<8;i++){
            let v=origin+DIRECTIONS[i]*r*px;
            let e=cost(b,uv+v,px)+.2*apart(v,vec2f(0.),px);
            if(e<again.z){again=vec3f(v,e);}
          }
        }
        again=settle(b,again,again.xy,uv,px);
        if(again.z<1.1*found.z){found=again;}
      }
      best=found.xy;error=found.z;
      // Do not follow film grain or noise in a still picture.
      if(still<1.15*error+.0015){best=vec2f(0.);error=still;}`:''}
      return vec4f(best,min(error,still),still);
    }
  `+middle);
  // Mean matching error of the whole picture. A new scene matches nowhere.
  const fgCut=common+`
    @group(0) @binding(2) var matched: texture_2d<f32>;
    @group(0) @binding(3) var now: texture_2d<f32>;
    @group(0) @binding(4) var before: texture_2d<f32>;
    @group(0) @binding(5) var dest: texture_storage_2d<rgba16float,write>;
    @compute @workgroup_size(1)
    fn main(){
      _=u.size;
      let n=vec2i(textureDimensions(matched));
      var sum=0.;var bad=0.;var spread=0.;
      for(var y=0;y<n.y;y++){for(var x=0;x<n.x;x++){
        let e=textureLoad(matched,vec2i(x,y),0).z;
        sum+=e;bad+=step(.04,e);
        let c=(vec2f(f32(x),f32(y))+.5)/vec2f(n);let d=1.5/vec2f(n);
        spread+=abs(sampleAt(now,c+d).x-sampleAt(now,c-d).x)+abs(sampleAt(before,c+d).x-sampleAt(before,c-d).x);
      }}
      let k=1./f32(n.x*n.y);
      let mean=sum*k;
      let cut=smoothstep(.45,.65,bad*k);
      textureStore(dest,vec2i(0),vec4f(cut,mean,bad*k,.5*spread*k));
    }`;
  // Remove lone wrong vectors, then compare both directions. z is how well the
  // cell matched, w whether the other direction agrees (visible in both).
  const fgTidy=small(['rawF','rawB','now','before','cut'],['outF','outB'],`
    let px=.25/vec2f(dim);
    let seen=1.-read(cut,vec2i(0)).x;
    let f=tidy(rawF,now,before,uv,px);
    let b=tidy(rawB,before,now,uv,px);
    textureStore(outF,p,vec4f(f.xy,seen*(1.-smoothstep(.025,.115,f.z)),agree(rawB,uv,f.xy,px)));
    textureStore(outB,p,vec4f(b.xy,seen*(1.-smoothstep(.025,.115,b.z)),agree(rawF,uv,b.xy,px)));
  `,`
    fn agree(t:texture_2d<f32>,uv:vec2f,v:vec2f,px:vec2f)->f32{
      let off=length((v+sampleAt(t,uv+v).xy)/px);
      let inside=all(uv+v>=vec2f(0.)) && all(uv+v<=vec2f(1.));
      return select(0.,1.-smoothstep(1.,3.,off-.05*length(v/px)),inside);
    }
    fn tidy(t:texture_2d<f32>,a:texture_2d<f32>,b:texture_2d<f32>,uv:vec2f,px:vec2f)->vec3f{
      let at=vec2i(uv*vec2f(textureDimensions(t)));
      var v:array<vec4f,9>;
      for(var i=0;i<9;i++){v[i]=read(t,at+vec2i(i%3-1,i/3-1));}
      let m=mid(mid(v[0].xy,v[1].xy,v[2].xy),mid(v[3].xy,v[4].xy,v[5].xy),mid(v[6].xy,v[7].xy,v[8].xy));
      var sum=vec3f(0.);var total=0.;
      for(var i=0;i<9;i++){
        let d=(v[i].xy-m)/px;
        let far=dot(d,d);
        let w=1./((v[i].z+.004)*(1.+4.*far*far));
        sum+=w*v[i].xyz;total+=w;
      }
      sum/=total;
      // A wider vote. Where the surroundings agree on another vector that fits
      // this cell about as well, a repeated texture has misled the search.
      let wide=around(t,at,5);
      if(length((sum.xy-wide)/px)>1.){
        var e=vec2f(0.);
        for(var i=0;i<16;i++){
          let q=uv+vec2f(vec2i(i&3,i>>2)*2-3)*px;
          let c=sampleAt(a,q).xyz;
          let h=abs(c-sampleAt(b,q+sum.xy).xyz);
          // No opinion on what has left the picture.
          let g=select(h,abs(c-sampleAt(b,q+wide).xyz),within(q+wide));
          e+=vec2f(g.x+g.y+g.z,h.x+h.y+h.z)/16.;
        }
        if(e.x<1.25*e.y+.003){return vec3f(wide,e.x);}
      }
      return sum;
    }
  `+middle);
  // The motion of what is visible in each cell at the generated moment, tested
  // against both pictures. z is the share of the newer picture: 0 or 1 where
  // the content exists in one picture only. w is the remaining error.
  const fgMoment=small(['now','before','flowF','flowB','cut'],['dest'],`
    let t=u.phase;
    let px=1./vec2f(textureDimensions(now));
    let f0=sampleAt(flowF,uv);
    let b0=sampleAt(flowB,uv);
    var tried:array<vec2f,13>;
    var best=vec4f(0.);
    var lowest=1e3;
    var count=0;
    for(var i=0;i<13;i++){
      var m=vec2f(0.);
      if(i==0){m=-sampleAt(flowF,uv-(1.-t)*f0.xy).xy;}
      else if(i==1){m=sampleAt(flowB,uv-t*b0.xy).xy;}
      else if(i==2){m=-f0.xy;}
      else if(i==3){m=b0.xy;}
      else if(i<12){
        let k=i-4;
        let q=p+array<vec2i,4>(vec2i(1,0),vec2i(0,1),vec2i(-1,0),vec2i(0,-1))[k&3]*select(2,5,k>3);
        if((k&1)==0){m=-read(flowF,q).xy;}else{m=read(flowB,q).xy;}
      }
      var known=false;
      for(var j=0;j<count;j++){known=known||all(abs(m-tried[j])<.4*px);}
      if(known){continue;}
      tried[count]=m;count++;
      let s=judge(uv,m,t,px);
      if(s.x<lowest){lowest=s.x;best=vec4f(m,s.y,s.z);}
    }
    textureStore(dest,p,vec4f(best.xyz,best.w+read(cut,vec2i(0)).x));
  `,`
    // x: score, y: share of the newer picture, z: error that lowers confidence.
    fn judge(uv:vec2f,m:vec2f,t:f32,px:vec2f)->vec3f{
      let pa=uv-t*m;
      let pb=uv+(1.-t)*m;
      let b=sampleAt(flowB,pa);
      let f=sampleAt(flowF,pb);
      let offA=min(8.,length((m-b.xy)/px));
      let offB=min(8.,length((m+f.xy)/px));
      var photo=0.;
      for(var i=0;i<9;i++){
        let o=vec2f(vec2i(i%3-1,i/3-1))*1.5*px;
        let d=abs(sampleAt(before,pa+o).xyz-sampleAt(now,pb+o).xyz);
        photo+=d.x+d.y+d.z;
      }
      photo/=9.;
      let inA=all(pa>=vec2f(0.)) && all(pa<=vec2f(1.));
      let inB=all(pb>=vec2f(0.)) && all(pb<=vec2f(1.));
      let both=photo+.004*(offA+offB)+select(.2,0.,inA && inB);
      let onlyA=.03+.01*offA+.04*b.w+select(1.,0.,inA);
      let onlyB=.03+.01*offB+.04*f.w+select(1.,0.,inB);
      if(both<=min(onlyA,onlyB)){return vec3f(both,t,photo);}
      if(onlyA<=onlyB){return vec3f(onlyA,0.,.01*offA);}
      return vec3f(onlyB,1.,.01*offB);
    }
  `);
  // ---- Transformer Lite ------------------------------------------------------
  // Four numbers of a pixel are its 2 x 2 brightnesses, row by row.
  const lattice=`
    // Four by four values of the doubled picture from a on, as rows.
    fn lattice(t:texture_2d<f32>,a:vec2i,end:vec2i)->array<vec4f,4>{
      var rows:array<vec4f,4>;
      for(var y=0;y<4;y++){
        let gy=clamp(a.y+y,0,2*end.y+1);let cy=gy>>1u;let low=(gy&1)==1;
        for(var x=0;x<4;x++){
          let gx=clamp(a.x+x,0,2*end.x+1);
          rows[y][x]=textureLoad(t,vec2i(gx>>1u,cy),0)[(gx&1)+select(0,2,low)];
        }
      }
      return rows;
    }`;
  // The motion of the video inside the measured picture. The four numbers have
  // other names for the CNN.
  const part=`
    fn part(t:texture_2d<f32>,uv:vec2f)->vec2f{
      let size=vec2f(u.temporal,u.hasOlder);
      return sampleAt(t,vec2f(u.strength,u.cleanup)+uv*size).xy/size;
    }`;
  // The last result moved to this frame, and how far Lite may trust it. The same
  // as carry() and fit() of the training.
  const liteCarry=small(['now','before','last','flow'],['old','fit'],`
    let n=vec2f(dim);let end=vec2i(dim)-1;
    let v=part(flow,uv)*u.history;
    var off=0.;
    for(var y=-1;y<=1;y++){for(var x=-1;x<=1;x++){
      let at=uv+vec2f(f32(x),f32(y))/n;
      off+=abs(read(now,p+vec2i(x,y)).a-sampleAt(before,at+v).a);
    }}
    off/=9.*.06;
    let seen=all(uv+v>=vec2f(0.)) && all(uv+v<=vec2f(1.));
    let start=vec2f(p*2)+v*n*2.;let a=vec2i(floor(start));let t=start-floor(start);
    let r=cells(last,a,end);
    let top=mix(r[0].xy,r[0].yz,t.x);let mid=mix(r[1].xy,r[1].yz,t.x);let low=mix(r[2].xy,r[2].yz,t.x);
    textureStore(old,p,vec4f(mix(top,mid,t.y),mix(mid,low,t.y)));
    // Lite has learned from pairs of frames. With full trust in its own results
    // small errors grow from frame to frame, with a third they do not.
    let sure=select(0.,exp(-off*off),seen)*u.history;
    textureStore(fit,p,vec4f(.3*sure,sure,0.,1.));
  `,part+`
    // Three by three values. They lie in four texels.
    fn cells(t:texture_2d<f32>,a:vec2i,end:vec2i)->array<vec3f,3>{
      let q=a>>vec2u(1);let odd=a&vec2i(1);
      let k=textureLoad(t,clamp(q,vec2i(0),end),0);let l=textureLoad(t,clamp(q+vec2i(1,0),vec2i(0),end),0);
      let m=textureLoad(t,clamp(q+vec2i(0,1),vec2i(0),end),0);let o=textureLoad(t,clamp(q+vec2i(1,1),vec2i(0),end),0);
      let rows=array<vec4f,4>(vec4f(k.xy,l.xy),vec4f(k.zw,l.zw),vec4f(m.xy,o.xy),vec4f(m.zw,o.zw));
      var r:array<vec3f,3>;
      for(var i=0;i<3;i++){let w=rows[i+odd.y];r[i]=select(w.xyz,w.yzw,odd.x==1);}
      return r;
    }`);
  // The result at the size of the player, with the color of the frame.
  const liteShow=small(['base','made','shown','flow','fit'],['dest'],`
    let n=vec2f(textureDimensions(base));let end=vec2i(n)-1;
    var y:f32;
    if(all(dim==2*vec2u(n))){let v=textureLoad(made,p/2,0);y=v[(p.x&1)+2*(p.y&1)];}
    else{
      // Bounded cubic filter, as for the CNN.
      let at=uv*n*2.-.5;let a=vec2i(floor(at));let f=at-floor(at);
      let v=lattice(made,a-1,end);
      let flat=mix(mix(v[1].y,v[1].z,f.x),mix(v[2].y,v[2].z,f.x),f.y);
      y=flat+clamp(catmull(vec4f(catmull(v[0],f.x),catmull(v[1],f.x),catmull(v[2],f.x),catmull(v[3],f.x)),f.y)-flat,-.03,.03);
    }
    // Color comes from places of the same brightness, not across an edge.
    let k=vec3f(.2126,.7152,.0722);let d=.8/n;
    var sum=vec3f(0.);var total=0.;
    for(var i=0;i<5;i++){
      let c=sampleAt(base,uv+vec2f(vec2i(i&1,i>>1)*2-1)*d*f32(i<4)).rgb;
      let l=dot(c,k);let e=(l-y)*14.;let w=1./(1.+e*e);
      sum+=w*(c-l);total+=w;
    }
    var rgb=y+sum/total;
    if(u.history>.5){
      // Noise changes from frame to frame, the scene does not. Small differences
      // to the last picture are halved where nothing moves, less where it does.
      let v=part(flow,uv);
      let past=sampleAt(shown,uv+v).rgb-rgb;
      let far=dot(abs(past),k)/.035;
      rgb+=past*sampleAt(fit,uv).y*exp(-far*far)*mix(.5,.2,min(1.,length(v*n)));
    }
    textureStore(dest,p,vec4f(rgb,luma(rgb)));
  `,lattice+part+`
    fn catmull(v:vec4f,t:f32)->f32{
      return v.y+.5*t*(v.z-v.x+t*(2.*v.x-5.*v.y+4.*v.z-v.w+t*(3.*(v.y-v.z)+v.w-v.x)));
    }`);
  // The picture as it reaches the screen, stored once per real frame: fitted to
  // the player and with display-scale contrast. Generated frames reuse it.
  const fgFinish=format=>small(['current'],['dest'],`
    let at=select((vec2f(p)+.5)/u.size,uv,u.fitVideo>.5);
    var rgb=read(current,p).rgb;
    if(u.fitVideo>.5){
      let d=max(vec2f(0.),1./vec2f(dim)-1./u.size)*.5;
      let e=d*vec2f(1.,-1.);
      rgb=(sampleAt(current,at-d)+sampleAt(current,at+d)+
           sampleAt(current,at-e)+sampleAt(current,at+e)).rgb*.25;
    }
    if(u.aggressive>.5){rgb+=vec3f(detailAt(current,vec2i(at*u.size)));}
    textureStore(dest,p,vec4f(rgb,1.));
  `,screenDetail,format);
  // Real and generated pictures while frame generation is on. Three reads for
  // a generated pixel, one for a real one.
  const fgShow=common+`
    @group(0) @binding(2) var current: texture_2d<f32>;
    @group(0) @binding(3) var previous: texture_2d<f32>;
    @group(0) @binding(4) var moment: texture_2d<f32>;
    @group(0) @binding(5) var raw: texture_2d<f32>;
    ${screenVertex}
    @fragment fn fragment(point:ScreenPoint)->@location(0) vec4f{
      let uv=point.uv;
      let footprint=fwidth(uv);
      var rgb:vec3f;
      if(u.phase>=1.){rgb=sampleAt(current,uv).rgb;}
      else if(u.phase<=0.){rgb=sampleAt(previous,uv).rgb;}
      else{
        let m=sampleAt(moment,uv);
        let a=sampleAt(previous,uv-u.phase*m.xy).rgb;
        let b=sampleAt(current,uv+(1.-u.phase)*m.xy).rgb;
        // Two sharp pictures that disagree look worse mixed than either one.
        let gap=length(a-b);
        rgb=mix(a,b,mix(m.z,step(.5,m.z),smoothstep(.08,.3,gap)));
        let sure=1.-smoothstep(.05,.13,m.w);
        if(gap>.12 || sure<.99){
          // Captions and logos stay where they are while the picture moves.
          let c=sampleAt(previous,uv).rgb;
          let d=sampleAt(current,uv).rgb;
          let still=sure*max(smoothstep(.01,.03,m.w),smoothstep(.02,.2,abs(m.z-u.phase)))*smoothstep(.12,.35,gap)*(1.-smoothstep(.2,.5,length(c-d)/(gap+.02)));
          rgb=mix(select(d,c,u.phase<.5),rgb,sure);
          rgb=mix(rgb,mix(c,d,u.phase),still);
        }
      }
      if(u.compare>0. && uv.x<u.compare){rgb=sampleAt(raw,uv).rgb;}
      if(u.compare>0. && abs(uv.x-u.compare)<footprint.x){rgb=vec3f(.42,.96,.84);}
      return screenColor(rgb);
    }`;
  // Torch stores [out,in,y,x] then bias. Each output texture holds
  // four packed channels. Only numeric constants enter the shader from the local file.
  function residual(weights){
    const shaders=[];
    let start=0;
    for(const [channels,outputs] of [[5,8],[8,8],[8,4]]){
      const bias=start+channels*outputs*9, last=outputs===4;
      const vector=index=>'vec4f('+[0,1,2,3].map(n=>weights[index(n)].toExponential(8)).join(',')+')';
      // Both halves of a layer read the same pixels. Compute them together.
      const parts=last?[0]:[0,4];
      let code=parts.map(first=>`var r${first}=${vector(n=>bias+first+n)};`).join('');
      for(let k=0;k<9;k++){
        const pos='p+vec2i('+(k%3-1)+','+(Math.floor(k/3)-1)+')';
        code+='let a'+k+'=read0('+pos+');let b'+k+'=read1('+pos+');';
        for(let i=0;i<channels;i++){
          const sample=channels===5?(i?'b'+k+'['+(i-1)+']':'a'+k+'.x'):(i<4?'a':'b')+k+'['+(i%4)+']';
          for(const first of parts)code+=`r${first}+=${sample}*${vector(n=>start+((first+n)*channels+i)*9+k)};`;
        }
      }
      code+=last?'let res=read2(p)+clamp(r0,vec4f(-.08),vec4f(.08));':
        'let res=max(r0,vec4f(0.));textureStore(second,p,max(r4,vec4f(0.)));';
      shaders.push(network({inputs:Array(last?3:2).fill(0),code})+
        (last?'':'\n@group(0) @binding(3) var second: texture_storage_2d<rgba16float,write>;'));
      start=bias+outputs;
    }
    return shaders;
  }
  // Efficient: 96 filters of 13 pixels, one for each direction, strength and clearness of
  // the edge around a pixel. Fitted once on films and photos (tools/eco-fit.py),
  // nothing is learned on the PC. Two by two pixels share their reads. The result
  // is packed like the prediction of the CNN.
  const adaptive=(()=>{
    const range=(n,f)=>Array.from({length:n},(_,i)=>f(i)),l=(x,y)=>'l'+x+y;
    const near=range(25,i=>[i%5-2,(i/5|0)-2]).filter(([a,b])=>Math.abs(a)+Math.abs(b)<3);
    let body='let p=vec2i(id.xy)*2;let size=vec2i(textureDimensions(base));if(any(p>=size)){return;}let end=size-1;';
    for(let y=0;y<6;y++)for(let x=0;x<6;x++)body+=`let ${l(x,y)}=textureLoad(base,clamp(p+vec2i(${x-2},${y-2}),vec2i(0),end),0).x;`;
    for(let y=1;y<5;y++)for(let x=1;x<5;x++)body+=`let g${x}${y}=.5*vec2f(${l(x+1,y)}-${l(x-1,y)},${l(x,y+1)}-${l(x,y-1)});let t${x}${y}=vec3f(g${x}${y}*g${x}${y},g${x}${y}.x*g${x}${y}.y);`;
    for(let y=2;y<4;y++)for(let x=2;x<4;x++){
      const c=l(x,y),sum=range(9,i=>{const a=i%3,b=i/3|0;return (2-Math.abs(a-1))*(2-Math.abs(b-1))/16+'*t'+(x+a-1)+(y+b-1);}).join('+');
      body+=`{let k=kind(${sum})*13;let v=${c}`+near.map(([a,b],i)=>a||b?`+w[k+${i}]*(${l(x+a,y+b)}-${c})`:'').join('')+
        `;textureStore(dest,p+vec2i(${x-2},${y-2}),v);}`;
    }
    return `@group(0) @binding(0) var base:texture_2d<f32>;
      @group(0) @binding(1) var<storage,read> w:array<vec4f>;
      @group(0) @binding(2) var dest:texture_storage_2d<rgba16float,write>;
      fn kind(t:vec3f)->i32{
        let d=t.x-t.y;let r=sqrt(d*d+4.*t.z*t.z);
        let a=sqrt(max(.5*(t.x+t.y+r),0.));let b=sqrt(max(.5*(t.x+t.y-r),0.));
        // atan2 of two zeros is not defined.
        var angle=0.;if(r>1e-12){angle=.5*atan2(2.*t.z,d);}
        let turn=i32(floor((angle/3.14159265+1.)*8.+.5))%8;
        let strong=i32(a>.012)+i32(a>.035)+i32(a>.1);
        let clear=(a-b)/(a+b+1e-4);
        return turn+8*(strong+4*(i32(clear>.25)+i32(clear>.55)));
      }
      @compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) id:vec3u){${body}}`;
  })();
  const adaptiveTable=()=>Float32Array.from(new Int16Array(Uint8Array.from(atob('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'),c=>c.charCodeAt(0)).buffer),v=>v/8192);
  return {residual,adaptive,adaptiveTable,decode,playerDecode,playerPacked,restoreY:undo(true),restoreX:undo(false),compose,clean,network,stages,ensemble,edges:edges(false),edgesFull:edges(true),reconstruct,motion,history,stabilize,present,liteCarry,liteShow,
    frameGen:{fgSmall,fgHalf,fgTop:search('top'),fgMid:search('mid'),fgLast:search('last'),fgCut,fgTidy,fgMoment},fgFinish,fgShow};
})();
