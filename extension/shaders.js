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
        if(fine) {
          // Resample the predicted 2x lattice with a bounded cubic filter at
          // non-integer scales.
          let v = lattice(a-1);
          let mid = mix(vec2f(v[1].y,v[2].y),vec2f(v[1].z,v[2].z),f.x);
          predictionY = mix(mid.x,mid.y,f.y);
          let cubic=vec4f(catmull(v[0],f.x),catmull(v[1],f.x),catmull(v[2],f.x),catmull(v[3],f.x));
          predictionY+=clamp(catmull(cubic,f.y)-predictionY,-.024,.024);
        } else {
          let row1 = mix(subpixel(a),subpixel(a+vec2i(1,0)),f.x);
          let row2 = mix(subpixel(a+vec2i(0,1)),subpixel(a+vec2i(1,1)),f.x);
          predictionY = mix(row1,row2,f.y);
        }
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
  return {residual,decode,playerDecode,playerPacked,restoreY:undo(true),restoreX:undo(false),compose,clean,network,stages,ensemble,edges:edges(false),edgesFull:edges(true),reconstruct,motion,history,stabilize,present,liteCarry,liteShow,
    frameGen:{fgSmall,fgHalf,fgTop:search('top'),fgMid:search('mid'),fgLast:search('last'),fgCut,fgTidy,fgMoment},fgFinish,fgShow};
})();
