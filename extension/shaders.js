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
    let c = sampleAt(base,uv);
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
  const present = common + `
    @group(0) @binding(2) var current: texture_2d<f32>;
    @group(0) @binding(3) var previous: texture_2d<f32>;
    @group(0) @binding(4) var flow: texture_2d<f32>;
    @group(0) @binding(5) var raw: texture_2d<f32>;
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
    struct ScreenPoint { @builtin(position) pos:vec4f, @location(0) uv:vec2f }
    @vertex fn vertex(@builtin(vertex_index) i:u32)->ScreenPoint{
      let v=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
      return ScreenPoint(vec4f(v[i],0,1),v[i]*vec2f(.5,-.5)+vec2f(.5));
    }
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
      var detailUV=uv;
      if(u.phase<1. && u.history>0.) {
        let flow0=sampleAt(flow,uv);
        let v=sampleAt(flow,uv-(1.-u.phase)*flow0.xy);
        let a=sampleAt(previous,uv+u.phase*v.xy);
        let b=sampleAt(current,uv-(1.-u.phase)*v.xy);
        let nearest=select(sampleAt(previous,uv).rgb,rgb,u.phase>=.5);
        let weight=v.z*(1.-smoothstep(.04,.22,length(a.rgb-b.rgb)));
        rgb=mix(nearest,mix(a.rgb,b.rgb,u.phase),weight);
        detailUV+=weight*select(-(1.-u.phase),u.phase,u.phase<.5)*v.xy;
      }
      if(u.aggressive>.5){
        let k=vec2i(detailUV*u.size);
        if(u.phase<.5){rgb+=vec3f(detailAt(previous,k));}
        else{rgb+=vec3f(detailAt(current,k));}
      }
      if(u.compare>0. && uv.x<u.compare) {rgb=sampleAt(raw,uv).rgb;}
      if(u.compare>0. && abs(uv.x-u.compare)<footprint.x) {rgb=vec3f(.42,.96,.84);}
      if(u.hdr>.5){
        let magnitude=abs(rgb);
        rgb=sign(rgb)*select(magnitude/12.92,pow((magnitude+.055)/1.055,vec3f(2.4)),magnitude>vec3f(.04045));
      }
      return vec4f(rgb,1.);
    }
  `;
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
  return {residual,decode,playerDecode,restoreY:undo(true),restoreX:undo(false),compose,clean,network,stages,ensemble,edges:edges(false),edgesFull:edges(true),reconstruct,motion,history,stabilize,present};
})();
