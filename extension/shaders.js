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
  // Efficient: 96 small filters, one for each direction, strength and clearness of
  // the edge around a pixel. Fitted once on films and photos (tools/eco-fit.py),
  // nothing is learned on the PC. Two by two pixels share their reads. The result
  // is packed like the prediction of the CNN.
  const adaptive=(()=>{
    const range=(n,f)=>Array.from({length:n},(_,i)=>f(i)),l=(x,y)=>'l'+x+y;
    let body='let p=vec2i(id.xy)*2;let size=vec2i(textureDimensions(base));if(any(p>=size)){return;}let end=size-1;';
    for(let y=0;y<6;y++)for(let x=0;x<6;x++)body+=`let ${l(x,y)}=textureLoad(base,clamp(p+vec2i(${x-2},${y-2}),vec2i(0),end),0).x;`;
    for(let y=1;y<5;y++)for(let x=1;x<5;x++)body+=`let g${x}${y}=.5*vec2f(${l(x+1,y)}-${l(x-1,y)},${l(x,y+1)}-${l(x,y-1)});let t${x}${y}=vec3f(g${x}${y}*g${x}${y},g${x}${y}.x*g${x}${y}.y);`;
    for(let y=2;y<4;y++)for(let x=2;x<4;x++){
      const c=l(x,y),sum=range(9,i=>{const a=i%3,b=i/3|0;return (2-Math.abs(a-1))*(2-Math.abs(b-1))/16+'*t'+(x+a-1)+(y+b-1);}).join('+');
      body+=`{let k=kind(${sum})*25;let v=${c}`+range(25,i=>`+w[k+${i}]*(${l(x-2+i%5,y-2+(i/5|0))}-${c})`).filter((_,i)=>i!==12).join('')+
        `;textureStore(dest,p+vec2i(${x-2},${y-2}),v);}`;
    }
    return `@group(0) @binding(0) var base:texture_2d<f32>;
      @group(0) @binding(1) var<uniform> w:array<vec4f,2400>;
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
