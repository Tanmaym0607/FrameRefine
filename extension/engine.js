globalThis.FrameRefineEngine = class FrameRefineEngine {
  static modes=['Efficient','Balanced','Quality','Aggressive'];
  static levels={efficient:0,balanced:1,max:2,aggressive:3,experimental:3,adaptive:3};
  static levelFor(mode,limit){
    return mode==='adaptive'?limit:this.levels[mode];
  }
  // The CSS box is a destination, never a reason to discard source pixels.
  // For a player smaller than the source, reconstruct up to the monitor's
  // native fit. Keep an already larger source at its original resolution.
  static renderSize(sw,sh,pw,ph,dw,dh,upscale,even){
    const visible=Math.min(pw/sw,ph/sh);
    const fit=Math.min(dw/sw,dh/sh);
    // Keep the driver surface at the true player size on the way into
    // fullscreen. Forcing monitor fit early can prevent overlay promotion.
    const target=upscale && visible<=1.04 ? Math.max(visible,fit) : visible;
    const step=even?2:1;
    const size=(source,view)=>Math.ceil(Math.max(source,view,Math.round(source*target))/step)*step;
    return [size(sw,pw),size(sh,ph)];
  }

  // "Save compute": a video with at least the pixels of its player gains nothing
  // from upscaling, so it is not cleaned up or sharpened either. Sizes in pixels
  // of the display. Rounding may add one or two.
  static spared(settings,sw,sh,pw,ph){
    return !!settings.saveNative && settings.upscale!==false && sw>0 && sh>0 && pw>0 && ph>0 && pw<=sw*1.01+1 && ph<=sh*1.01+1;
  }

  // Only the final video plane is fitted. All reconstruction, history and
  // motion buffers keep the render size, even in a small browser window.
  static videoSize(ow,oh,pw,ph,upscale){
    if(!upscale)return [ow,oh];
    const even=n=>Math.max(2,n-n%2);
    return [Math.min(ow,even(pw)),Math.min(oh,even(ph))];
  }

  get modelName() {
    if(this.fgOnly)return 'Original picture';
    if(this.lite)return 'Transformer Lite';
    if(!this.model)return this.modelStatus==='compiling'?'Loading AI':this.refined?'Spatial + residual':'Spatial';
    return 'FSRCNNX '+this.model+(this.refined?' + residual':'')+(this.views>1?' · '+this.views+' views'+(this.cascade?' + 4×':''):'');
  }

  static rateFor(settings,refreshHz,intervalMs) {
    if(settings.fgEngine==='lsfg')return 1;
    // The target includes real frames. Never throttle the source to meet a cap.
    const dynamic=settings.frames===0;
    const hz=dynamic && settings.dynamicFps>0?Math.min(settings.dynamicFps,refreshHz):refreshHz;
    const limit=Math.max(1,hz*intervalMs/1000);
    return dynamic?limit:Math.min(settings.frames,limit);
  }

  // Averages of whole slots, for a target that is not a multiple of the source.
  dynamicSteps(rate) {
    // Carry fractional slots forward. At 24 → 60 fps we alternate 2 and 3
    // total presentations instead of scheduling 3 on every input frame.
    this.slotRemainder+=rate-1;
    const extra=Math.floor(this.slotRemainder+1e-8);
    this.slotRemainder=Math.max(0,this.slotRemainder-extra);
    return 1+extra;
  }

  // The trained weights of Transformer Lite, or null. The same file for the
  // overlay, the dashboard and the extension.
  static async lite(read=()=>fetch('models/lite.frl').then(r=>r.ok?r.arrayBuffer():null)) {
    try{const data=await read();return data?FrameRefineLite.parse(data):null;}
    catch(e){console.warn('Transformer Lite',e.message);return null;}
  }
  // The four choices of the menus. "adaptive" is always the mode of the host:
  // transformer: Lite, always. cnn: Lite, and the CNN when the PC cannot keep up.
  // plain: only the CNN, which steps through its modes. Any other mode is a fixed
  // one of the CNN.
  static liteWish(settings) {
    if(settings.upscale===false || settings.mode!=='adaptive' || settings.architecture==='plain')return null;
    return settings.architecture==='transformer'?'first':'auto';
  }

  static async create(canvas, hdr, fault) {
    if (!navigator.gpu) throw Error('WebGPU unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Hardware WebGPU unavailable');
    // Half precision needs half the registers, and twice the speed on AMD.
    // Timestamps say how long each part of Transformer Lite takes.
    const requiredFeatures=['shader-f16','timestamp-query'].filter(name=>adapter.features?.has(name));
    const device = await adapter.requestDevice({requiredFeatures});
    const engine = new this(device, fault);
    engine.adapter = adapter.info?.vendor || 'GPU';
    try {
      await engine.configure(canvas,hdr);
      return engine;
    } catch (error) {
      engine.destroy();
      throw error;
    }
  }

  constructor(device, fault) {
    this.device = device;
    this.fault = fault;
    this.resources = [];
    this.networks = {};
    this.groups = new Map();
    this.pipelines = {};
    this.refused = {};
    this.real = {};
    this.known = {};
    this.resetHistory();
    device.lost.then(() => {if (!this.closed) fault('GPU disconnected');});
    device.onuncapturederror = e => {
      if (this.closed) return;
      console.error('FrameRefine GPU',e.error.message);
      fault('GPU processing unavailable');
    };
  }

  async configure(canvas, hdr) {
    this.canvas = canvas;
    this.hdr = hdr;
    const ctx = this.context = canvas.getContext('webgpu');
    const d = this.device;
    const format = hdr ? 'rgba16float' : navigator.gpu.getPreferredCanvasFormat();
    const config = {device:d,format,alphaMode:'opaque'};
    if (hdr) {
      if (!matchMedia('(dynamic-range: high)').matches) throw Error('HDR display required');
      config.colorSpace='display-p3-linear';
      config.toneMapping={mode:'extended'};
    }
    ctx.configure(config);
    if (hdr) {
      const actual = ctx.getConfiguration?.();
      if (actual?.toneMapping?.mode!=='extended' || actual?.colorSpace!==config.colorSpace)
        throw Error('HDR output unavailable');
    }
    this.uniform = d.createBuffer({size:64,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    this.values = new Float32Array(16);
    this.sampler = d.createSampler({minFilter:'linear',magFilter:'linear'});
    if(d.features?.has('timestamp-query'))this.meter={used:0,busy:false,set:d.createQuerySet({type:'timestamp',count:32}),
      from:d.createBuffer({size:256,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC}),
      to:d.createBuffer({size:256,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ})};
    const shaders = globalThis.FrameRefineShaders;
    const module = d.createShaderModule({code:shaders.present});
    this.display = await d.createRenderPipelineAsync({label:'present',
      layout:'auto', vertex:{module,entryPoint:'vertex'},
      fragment:{module,entryPoint:'fragment',targets:[{format}]}
    });
    await Promise.all(['decode','playerDecode',...hdr?['playerPacked']:[],'restoreY','restoreX','compose','clean','adaptive','edges','edgesFull','reconstruct','motion','history','stabilize'].map(async name => {
      this.pipelines[name] = await this.compile(shaders[name],name);
    }));
    const table=shaders.adaptiveTable();
    this.filters=d.createBuffer({size:table.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
    d.queue.writeBuffer(this.filters,0,table);
    // Eight bits per color hold an SDR picture and take half the bandwidth.
    this.compact=hdr?'rgba16float':'rgba8unorm';
    const showModule=d.createShaderModule({label:'fgShow',code:shaders.fgShow});
    this.mixer=await d.createRenderPipelineAsync({label:'fgShow',layout:'auto',vertex:{module:showModule,entryPoint:'vertex'},
      fragment:{module:showModule,entryPoint:'fragment',targets:[{format}]}});
    await Promise.all(Object.entries({...shaders.frameGen,fgFinish:shaders.fgFinish(this.compact),
      keep:shaders.decode.replace('rgba16float',this.compact),
      playerKeep:shaders.playerDecode.replace('rgba16float',this.compact)}).map(async([name,code])=>{
      this.pipelines[name]=await this.compile(code,name);
    }));
    await Promise.all(Object.entries(shaders.ensemble).map(async ([name,code])=>{
      this.pipelines[name]=await this.compile(code,name);
    }));
  }

  compile(code, label) {
    const module = this.device.createShaderModule({label,code});
    return this.device.createComputePipelineAsync({label,layout:'auto',compute:{module,entryPoint:'main'}});
  }

  async setResidual(payload) {
    const hash=payload?.sha256;
    if(this.requested===hash)return;
    this.requested=hash;
    this.refiner=null;
    if(!hash)return;
    try{
      const bytes=Uint8Array.from(atob(payload.data),c=>c.charCodeAt(0));
      if(bytes.length!==4976)throw Error('Unexpected weight count');
      const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
      if(Array.from(digest,n=>n.toString(16).padStart(2,'0')).join('')!==hash)throw Error('Model checksum');
      const weights=new Float32Array(bytes.buffer);
      if(weights.some(n=>!Number.isFinite(n)||Math.abs(n)>16))throw Error('Model range');
      const shaders=FrameRefineShaders.residual(weights);
      const pipelines=await Promise.all(shaders.map((s,i)=>this.compile(s,'Residual '+i)));
      if(!this.closed && hash===this.requested)this.refiner={hash,pipelines};
    }catch(err){if(!this.closed)console.warn('Using baseline FSRCNNX',err.message);}
  }

  // Aggressive also runs the model on mirrored views and on a second scale.
  // Their shaders are compiled when that preset first asks for them.
  prepareModel(width,extras=width===16) {
    if (!width || this.networks[width]?.wanted>=+extras+1) return;
    const network = this.networks[width] ??= {wanted:0,jobs:[]};
    if (network.status==='failed') return;
    const known=network.wanted;
    network.wanted=+extras+1;
    network.status='compiling';
    // Compile separately from presentation. Keep the spatial renderer running
    // until every pass of the selected model is available.
    network.source ??= FrameRefineShaders.stages(FrameRefineModels[width],!!this.device.features?.has('shader-f16'))
      .map(({views,...stage})=>({...stage,code:views,views:{}}));
    network.jobs.push(...network.source.flatMap(stage=>Object.entries(stage.code)
      .filter(([view])=>view?extras:!known).map(async ([view,{code,gather}])=>{
        stage.views[view]={gather,pipeline:await this.compile(code,stage.label+' '+view)};
      })));
    Promise.all(network.jobs).then(() => {
      network.stages=network.source;
      network.extras ||= extras;
      if(network.wanted===+extras+1)network.status='ready';
    }).catch(error => {
      if (!this.closed) console.warn('FrameRefine model unavailable',error);
      network.status='failed';
    });
  }

  // ---- Transformer Lite -------------------------------------------------------
  // Takes the place of the CNN once it is ready and as long as it is fast enough
  // for this video. Until then, and otherwise, the CNN keeps running.
  // opts.lite: 'first' stays with Lite, whatever it costs, 'auto' uses the CNN when
  // Lite is too slow, 'file' has all the time it needs, anything else is the CNN.
  // Too slow is a matter of time only: what Lite takes for a picture of this size
  // against what the video leaves for one. 20 ms are too long for 60 FPS and fit
  // into 30 FPS. Generated frames need a part of that time as well.
  liteFor(w,h,{lite:wish,interval,rate,ow,oh}) {
    const model=this.liteModel,key=w+'x'+h;
    if(!model || !wish){this.dropLite();return null;}
    this.wish=wish;
    const now=performance.now(),busy=(wish==='auto'?rate:this.allowed(rate))>1.05;
    // The time between two frames, and how much of it Lite may take.
    const share=interval*(busy?.8:1);
    this.asked={share};
    let refused=this.refused[key];
    // A slower video or no generated frames any more: a new question.
    if(refused?.share && share>1.2*refused.share){delete this.refused[key];refused=null;}
    if(refused && now<refused.until){this.liteNote=refused.note;return null;}
    // For files 32-bit is fast enough and any size is fine.
    const large=w*h>2560*1600;
    if(wish!=='file' && (large || !this.device.features?.has('shader-f16'))){
      this.dropLite();
      this.liteNote=large?'Transformer Lite works on live videos up to 1440p. This one is larger, so the CNN is used.':
        'Transformer Lite needs a newer graphics card, so the CNN is used.';
      return null;
    }
    // What the rest of a real frame and the generated ones leave.
    const besides=.8+.7*ow*oh/2e6,room=busy?1.25*(interval*.66-besides):interval-besides;
    // The test ran on an idle card, which is slower. The real video decides.
    // Once it was too slow it has to fit clearly, or both take turns on the limit.
    const most=wish==='auto'?room*(this.declined===key?.88:1):Infinity;
    const known=this.net?.key===key?this.net.ms:this.known[key];
    const slow=(ms,left)=>'Transformer Lite needs about '+ms.toFixed(0)+' ms per frame here. This video leaves '+Math.max(1,left).toFixed(0)+' ms'+(busy?' with frame generation':'')+', so the CNN is used.';
    if(known>most){
      this.dropLite();
      this.declined=key;
      this.liteNote=slow(known,room);
      return null;
    }
    this.declined='';
    if(wish==='auto'){
      // What it took in a real video of this size, with everything else running.
      const real=this.real[key];
      if(real && now>real.until)delete this.real[key];
      else if(real && real.ms>share){
        this.dropLite();
        this.liteNote=slow(real.ms,share);
        return null;
      }
      const over=this.lite && this.net?.key===key && this.gpuMs>share && now>(this.settled??Infinity);
      this.over=over?this.over||now:0;
      // The frame rate comes first. Fewer generated frames because of Lite are no
      // way out here, only a sign that it is too slow.
      const short=busy && this.lite && this.relief>0 && now>(this.settled??Infinity);
      this.short=short?this.short||now:0;
      if(short && now-this.short>3000){
        this.short=0;
        this.refuseLite('Your PC could not reach the target frame rate with Transformer Lite in this video, so the CNN is used.');
        return null;
      }
      if(over && now-this.over>1500){
        this.over=0;
        this.refuseLite(slow(this.gpuMs,share));
        return null;
      }
    }
    if(this.net?.key!==key){
      this.dropLite();
      this.prepareLite(w,h).catch(()=>{});
      return null;
    }
    const {net}=this;
    if(!net.ms)return null;
    if(wish==='file'){net.pieces??=this.cutLite(net,Infinity);return net;}
    this.liteNote=this.behind?'Your PC cannot keep up with Transformer Lite in this video, so frames are lost. Adaptive switches to the CNN then.':'';
    // Only generated frames have to get through in between.
    if(net.cut!==busy){net.cut=busy;net.pieces=this.cutLite(net,busy?1.2:Infinity);this.tally=null;}
    return net;
  }
  dropLite() {
    if(this.net){
      // Its last picture may still be needed until the next one is planned.
      if(this.lite){this.release();this.allocation='';this.lite=null;}
      this.net.destroy();this.net=null;
    }
    this.liteNote='';
  }
  refuseLite(note,pause=300000) {
    if(!this.net)return;
    const {key}=this.net,until=performance.now()+pause;
    if(this.lite && this.gpuMs && pause<Infinity)this.real[key]={ms:this.gpuMs,until};
    this.dropLite();
    this.refused[key]={note,until,share:pause<Infinity?this.asked?.share:0};
    this.liteNote=note;
  }
  // timed: false for files, where nobody asks how fast it is.
  async prepareLite(w,h,timed=true) {
    const net=this.net=new FrameRefineLite(this.device,this.liteModel,w,h);
    net.key=w+'x'+h;
    this.liteNote='Preparing Transformer Lite…';
    try{
      const {liteCarry,liteShow}=FrameRefineShaders;
      await Promise.all([net.prepare(),...Object.entries({liteCarry,liteShow}).map(async([name,code])=>{this.pipelines[name]??=await this.compile(code,name);})]);
      net.times=timed?await net.measure():net.steps.map(()=>.4);
      net.ms=net.times.reduce((a,b)=>a+b);
      if(timed)this.known[net.key]=net.ms;
      net.output={id:this.ids=(this.ids||0)+1,view:net.result.createView()};
      if(this.net===net)this.liteNote='';
      return net;
    }catch(e){
      if(this.net!==net)throw e;
      console.warn('Transformer Lite',e.message);
      this.refuseLite('Transformer Lite could not start, so the CNN is used.',Infinity);
      throw e;
    }
  }
  // Pieces of a few milliseconds. The first one also moves the last result.
  cutLite(net,limit) {
    const pieces=[];
    // The first piece also measures the motion.
    let from=0,used=.9;
    net.times.forEach((ms,i)=>{
      used+=ms;
      const next=net.times[i+1];
      if(next!==undefined && used+next<=limit)return;
      const start=from,end=from=i+1,cost=used;used=0;
      pieces.push(Object.assign(pass=>{
        if(!start)this.carry(pass);
        net.record(pass,{pic:this.raw.view,old:this.carried.view,fit:this.fit.view},start,end);
      },{ms:cost}));
    });
    return pieces;
  }
  carry(pass) {
    // At this point the new vectors wait behind the ones on the screen.
    this.step(pass,'liteCarry',[this.raw,this.rawOld,this.net.output,this.motion.prior],[this.carried,this.fit]);
  }

  texture(width,height,format='rgba16float') {
    const texture = this.device.createTexture({
      size:[width,height],format,
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|(this.inspect?GPUTextureUsage.COPY_SRC:0)
    });
    this.resources.push(texture);
    return {id:this.ids=(this.ids||0)+1,width,height,texture,view:texture.createView()};
  }

  release() {
    this.job?.drop();
    for (const t of this.resources) t.destroy();
    this.resources=[];
    this.motion=this.visible=null;
    this.spare={};
    this.groups=new Map();
    this.settled=undefined;
    this.relief=this.strain=this.late=this.raised=this.usual=0;
    this.patience=1500;
    this.resetHistory();
  }

  resetHistory() {
    this.job?.drop();
    this.slotRemainder=0;
    this.history=false;
    this.priorMotion=false;
    this.measured=this.primed=this.mixing=this.due=false;
    this.lastGenerated=-Infinity;
    this.start=0;
    this.shown=1;
    this.splitLate=false;
  }

  // For another video or another size of the player. The shaders stay.
  renew() {
    this.release();
    this.allocation='';this.lite=null;
    this.tired=false;this.behind=0;this.refused={};
    this.submitted=this.extra=0;
    this.busy=!!this.pending;
  }
  destroy() {
    this.closed=true;
    this.net?.destroy();
    this.release();
    this.context?.unconfigure();
    this.device.destroy();
  }

  allocate(w,h,ow,oh,model,views=1,cascade=false,aggressive=false,trial=false,full=null,restore=null,lite=null) {
    this.refined=!lite && (trial || (aggressive && !!model)) && !!this.refiner;
    const key=[w,h,ow,oh,model,views,+cascade,+aggressive,+this.fgOnly,+trial,this.refined?this.refiner.hash:'',full,restore?.key,+!!lite,+!!this.adaptive].join('/');
    if (this.allocation===key) return;
    this.release();
    this.allocation=key;
    this.gpuMs=0;
    this.passes=[];
    if(this.fgOnly){
      // Two copies of the picture. Nothing larger than the source is stored.
      // HDR is scaled in linear light, on the way in, so it needs the full size.
      const size=!this.hdr && w<=ow && h<=oh?[w,h]:[ow,oh];
      this.old=this.texture(...size,this.compact);
      this.current=this.texture(...size,this.compact);
      this.full=this.restore=this.raw=null;
      this.views=1;this.cascade=false;
      return;
    }
    this.raw=this.texture(w,h);
    if(lite){
      // The frame before this one, the last result moved to this one, and how
      // well it fits. Lite steadies the picture itself, so nothing else is kept.
      this.rawOld=this.texture(w,h);
      this.carried=this.texture(w,h);
      this.fit=this.texture(w,h);
      this.full=full?this.texture(...full):null;
      this.fresh=this.texture(ow,oh);
      this.current=this.texture(ow,oh);
      this.restore=restore?this.planRestore(restore,...full,true):null;
      this.views=1;this.cascade=false;
      return;
    }
    this.base=this.texture(w,h);
    this.full=full?this.texture(...full):null;
    this.fresh=this.texture(ow,oh);
    this.restore=restore?this.planRestore(restore,...full):null;
    this.old=this.texture(ow,oh);
    this.older=this.texture(ow,oh);
    this.current=this.texture(ow,oh);
    this.views=views;
    this.cascade=cascade;
    const block=views>1?8:12;
    this.flow=this.texture(Math.ceil(ow/block),Math.ceil(oh/block));
    this.inverse=this.texture(this.flow.width,this.flow.height);
    this.priorFlow=this.texture(this.flow.width,this.flow.height);
    const outputs=Array.from({length:aggressive?4:2},()=>this.texture(w,h));
    this.passes.push({name:'edges',pipeline:this.pipelines[aggressive?'edgesFull':'edges'],inputs:[this.base],outputs});
    this.edges=aggressive?outputs:[outputs[0],outputs[1],outputs[0],outputs[1]];
    const pool=[];
    this.prediction=this.planNetwork(this.base,model,pool);
    if(this.adaptive){
      this.prediction=this.texture(w,h);
      this.passes.push({pipeline:this.pipelines.adaptive,inputs:[this.base,{view:{buffer:this.filters}}],output:this.prediction,block:2});
    }
    if(!model && trial){
      this.prediction=this.texture(w,h);
      this.passes.push({pipeline:this.pipelines.spatial,inputs:[this.base],output:this.prediction});
    }
    if(views>1){
      // Every view uses the same trained weights. Reuse the feature maps,
      // keeping only the final packed prediction for each orientation.
      const predictions=[this.prediction];
      for(const view of views===4?['x','y','xy']:['xy'])predictions.push(this.planNetwork(this.base,model,pool,view));
      this.prediction=pool.pop();
      this.passes.push({pipeline:this.pipelines['fuse'+views],inputs:predictions,output:this.prediction});
    }
    if(this.refined){
      const [first,second,last]=this.refiner.pipelines;
      const step=(pipeline,count,...inputs)=>{
        const outputs=Array.from({length:count},()=>this.texture(w,h));
        this.passes.push({pipeline,inputs,outputs});
        return outputs;
      };
      const features=step(second,2,...step(first,2,this.base,this.prediction));
      [this.prediction]=step(last,1,...features,this.prediction);
    }
    this.highPass=this.prediction;
    if(cascade){
      this.highPass=this.planNetwork(this.prediction,model,[],'packed');
    }
  }

  // The view is '', a mirrored 'x', 'y' or 'xy', or 'packed' to work on the 2x
  // lattice of an earlier prediction.
  planNetwork(input,model,pool,view='') {
    const scale=view==='packed'?2:1;
    const maps=new Map([[-1,input]]);
    const stages=this.networks[model]?.stages || [];
    let result=input;
    // Reuse feature maps immediately after their last read.
    for (const [i,stage] of stages.entries()) {
      const inputs=stage.inputs.map(id=>maps.get(id));
      const outputs=stage.outputs.map(id=>{
        maps.set(id,result=pool.pop() || this.texture(input.width*scale,input.height*scale));
        return result;
      });
      this.passes.push({...stage.views[i?'':view],block:2,inputs,outputs});
      for (const id of stage.inputs) {
        if (id>=0 && !stages.slice(i+1).some(s=>s.inputs.includes(id)))pool.push(maps.get(id));
      }
    }
    return result;
  }

  bind(pass,pipeline,inputs,withParams=true) {
    const resources=inputs.map(t=>t.view || t);
    if (withParams) resources.unshift({buffer:this.uniform},this.sampler);
    pass.setPipeline(pipeline);
    // The engine's own textures alternate between a few arrangements. Keep a
    // binding object for each until they are replaced. Video frames are new.
    const known=inputs.every(t=>t.id);
    const saved=this.groups.get(pipeline) || {};
    const key=known && inputs.map(t=>t.id).join();
    let group=known && saved[key];
    if(!group){
      group=this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
        entries:resources.map((resource,binding)=>({binding,resource}))});
      if(known){saved[key]=group;this.groups.set(pipeline,saved);}
    }
    pass.setBindGroup(0,group);
  }

  run(encoder, name, inputs, output) {
    const basic=typeof name==='string';
    this.compute(encoder,pass=>{
      this.bind(pass,basic?this.pipelines[name]:name,[...inputs,output],basic);
      pass.dispatchWorkgroups(Math.ceil(output.width/8),Math.ceil(output.height/8));
    });
  }

  // Everything needed to turn a captured, enlarged picture into the frame the
  // browser started from. See restore.js.
  planRestore({w,h,x,y,wx,wy},width,height,lite=false) {
    const d=this.device;
    const buffer=(data,usage)=>{
      const b=d.createBuffer({size:data.byteLength,usage:usage|GPUBufferUsage.COPY_DST});
      d.queue.writeBuffer(b,0,data);
      this.resources.push(b);
      return {buffer:b};
    };
    const left=Math.max(0,Math.round(x[0])),top=Math.max(0,Math.round(y[0]));
    const right=Math.min(width,Math.round(x[1])),bottom=Math.min(height,Math.round(y[1]));
    return {
      column:this.texture(width,h),inner:this.texture(right-left,bottom-top),innerOld:lite?this.texture(right-left,bottom-top):null,
      part:[x[0]/width,y[0]/height,(x[1]-x[0])/width,(y[1]-y[0])/height],
      wx:buffer(wx.data,GPUBufferUsage.STORAGE),wy:buffer(wy.data,GPUBufferUsage.STORAGE),
      box:buffer(new Float32Array([left,top,right-left,bottom-top]),GPUBufferUsage.UNIFORM),
      exact:buffer(new Float32Array([x[0],y[0],x[1]-x[0],y[1]-y[0]]),GPUBufferUsage.UNIFORM)
    };
  }
  recover(encoder,captured) {
    const {column,wx,wy}=this.restore;
    this.pass(encoder,'restoreY',[captured.view||captured,wy],column);
    this.pass(encoder,'restoreX',[column.view,wx],this.raw);
  }
  pass(encoder,name,resources,output) {
    const pipeline=this.pipelines[name];
    // Slot 0 holds the parameters and slot 1 the sampler, where a pass uses them.
    const entries=[...resources,output.view].map((resource,i)=>({binding:i+2,resource}));
    entries.unshift(name==='compose'?{binding:1,resource:this.sampler}:{binding:0,resource:{buffer:this.uniform}});
    this.compute(encoder,pass=>{
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
      pass.dispatchWorkgroups(Math.ceil(output.width/8),Math.ceil(output.height/8));
    });
  }

  runNetworkPass(encoder,step) {
    // Sources and targets in the network are fixed until the next allocation.
    // Reuse the binding objects for all views and every subsequent frame.
    const {pipeline,inputs,gather,block=1}=step;
    const outputs=step.outputs || [step.output];
    step.group ??= this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:[...[...inputs,...outputs].map(t=>t.view),...gather?[this.sampler]:[]].map((resource,binding)=>({binding,resource}))});
    this.compute(encoder,pass=>{
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,step.group);
      pass.dispatchWorkgroups(Math.ceil(outputs[0].width/8/block),Math.ceil(outputs[0].height/8/block));
    });
  }

  // A frame records all its work in one compute pass. Starting a pass for
  // every step makes the driver flush the GPU's caches more than it has to.
  compute(target,record) {
    if(!target.beginComputePass){record(target);return;}
    const pass=target.beginComputePass();
    record(pass);
    pass.end();
  }

  process(video, opts) {
    this.flush();
    const {ow,oh,level,interval,rate,compare}=opts;
    const w=video.videoWidth, h=video.videoHeight;
    if (Math.max(w,h,ow,oh)>this.device.limits.maxTextureDimension2D)
      throw Error('Player exceeds GPU limits');
    const scale=Math.min(ow/w,oh/h);
    this.fgOnly=opts.upscale===false;
    const desired=!this.fgOnly && level>0 && (scale>1.001 || (opts.player && !opts.nativeFit)) ? (level>=2?16:8) : 0;
    this.prepareModel(desired,level>=3);
    const network=this.networks[desired];
    if(this.tired){this.tired=false;this.refuseLite('Your PC could not keep up with Transformer Lite in this video, so the CNN is used.');}
    const lite=!this.fgOnly && (scale>1.001 || opts.player && !opts.nativeFit)?this.liteFor(w,h,opts):null;
    this.lite=lite;
    const model=!lite && network?.stages && network.status!=='failed' ? desired : 0;
    const aggressive=!this.fgOnly && !lite && level>=3;
    // Efficient enlarges with filters that follow the edges.
    this.adaptive=!this.fgOnly && !lite && level===0 && !opts.trial && scale>1.001;
    const effort=opts.effort??2;
    // Keep the full 16-channel network and temporal/detail passes at HD.
    // At high input rates a second mirrored evaluation can exceed the
    // whole frame budget. Use the same path with and without interpolation.
    const fastHD=w*h>=1500000 && (interval<22 || opts.fastSource);
    const views=aggressive && model && network.extras && !fastHD && effort>=0?(w*h<=640*1024 && effort>0?4:2):1;
    const cascade=views>1 && scale>=2.5 && effort===2;
    // Screen capture can work on a smaller grid than the captured picture.
    // Keep the captured pixels for the original side of a comparison.
    const restore=this.fgOnly?null:opts.restore;
    const full=restore || compare && !this.fgOnly && opts.captured?.[0]>w?opts.captured:null;
    this.allocate(w,h,ow,oh,model,views,cascade,aggressive,!!opts.trial && !this.fgOnly,full,restore,lite);
    const [width,height]=opts.plane||[ow,oh];
    const resized=this.canvas.width!==width || this.canvas.height!==height;
    if (this.canvas.width!==width) this.canvas.width=width;
    if (this.canvas.height!==height) this.canvas.height=height;
    const d=this.device;
    const external=opts.player || d.importExternalTexture({source:video,colorSpace:this.hdr?'display-p3':'srgb'});
    const temporal=lite || level===0?0:level===1?.19:aggressive?.26:.24;
    const sharpness=level===0?.26:level===1?.32:aggressive?(model?.57:.72):.64;
    const cleanup=(h<=360?.65:h<=720?.4:.23)*(level===0?.7:aggressive?.38:level===2?.81:1);
    // The first frame only fills the motion pictures.
    const wants=this.allowed(rate)>1.05;
    if(rate>1.05 || lite)this.prepareMotion(width,height,!!lite);
    const generation=wants && this.primed;
    // Real frames use the same vectors however many frames are generated, so
    // that saving under load never changes them.
    const steady=!!lite || !this.fgOnly && temporal>0 && rate>1.05;
    this.values.set([ow,oh,+(this.history && (!lite || this.measured)),sharpness,cleanup,temporal,+this.hdr,
      generation?0:1,compare?(opts.split??50)/100:0,+(!!model || this.refined || !!lite || this.adaptive),+(level>=2),+this.priorMotion,opts.white || 1,+aggressive,+cascade,
      +(width!==ow || height!==oh)]);
    // Where the video is in the picture whose motion is measured.
    if(lite)[this.values[3],this.values[4],this.values[5],this.values[11]]=this.restore?.part||[0,0,1,1];
    d.queue.writeBuffer(this.uniform,0,this.values);
    // Everything after the prediction. It changes what is on the screen.
    const rest=(encoder,enc,staged)=>this.complete(encoder,enc,{level,interval,rate,wants,steady,temporal,resized,model,desired},staged);
    if(this.meter && !this.meter.busy)this.meter.used=0;
    const encoder=d.createCommandEncoder();
    // Taken apart, the frame goes in one go.
    const parts=!wants && this.dissect(encoder),enc=parts||encoder.beginComputePass(this.stamp());
    const unpack=opts.player?.packed?'playerPacked':'playerDecode';
    if(this.fgOnly){
      // Keep the source pixels. No reconstruction or history blend.
      this.values.fill(0,3,6);
      this.values[8]=this.values[10]=0;
      d.queue.writeBuffer(this.uniform,0,this.values);
      [this.old,this.current]=[this.current,this.old];
      this.run(enc,opts.player?opts.player.packed?unpack:'playerKeep':'keep',[external],this.current);
      if(wants)this.measure(enc,this.current);
    }else{
      if(lite){
        // What is on the screen stays there until the last piece.
        [this.raw,this.rawOld]=[this.rawOld,this.raw];
        if(this.full && this.visible===this.full){
          const {width,height}=this.full;
          this.spare.full??=this.texture(width,height);
          [this.full,this.spare.full]=[this.spare.full,this.full];
        }
      }
      if(this.restore)this.recover(enc,external);
      else this.run(enc,opts.player?unpack:'decode',[external],this.raw);
      if(this.full)this.run(enc,unpack,[external],this.full);
      if(lite){
        // Lite needs longer than one refresh of a fast display. In one go the
        // generated frames would wait for it, so it goes in short pieces.
        // Generated frames move the whole picture, so with black bars around the
        // video its motion is measured with them. See part() in shaders.js.
        this.measure(enc,this.restore?this.full:this.raw,true);
        this.stage(encoder,enc,rest);
        return;
      }
      this.run(enc,'clean',[this.raw],this.base);
      for(const step of this.passes)this.runNetworkPass(enc,step);
    }
    rest(encoder,enc);
  }

  complete(encoder,enc,{level,interval,rate,wants,steady,temporal,resized,model,desired},staged) {
    const d=this.device,generation=wants && this.primed;
    if(staged){
      // Refreshes and settings used the parameters since the first piece.
      this.values[2]=+(this.history && this.measured);this.values[7]=generation?0:1;
      d.queue.writeBuffer(this.uniform,0,this.values);
    }
    this.visible=this.full||this.raw||this.current;
    if(this.lite){
      const {restore}=this;
      if(restore)[restore.inner,restore.innerOld]=[restore.innerOld,restore.inner];
      this.step(enc,'liteShow',[this.raw,this.net.output,restore?.innerOld||this.current,this.motion.prior,this.fit],[restore?.inner||this.fresh]);
      if(this.restore)this.pass(enc,'compose',[this.restore.inner.view,this.full.view,this.raw.view,this.restore.box,this.restore.exact],this.fresh);
      [this.current,this.fresh]=[this.fresh,this.current];
      this.motion.turn();
      this.priorMotion=this.priorSmall=false;
    }else if(!this.fgOnly){
    this.run(enc,'reconstruct',[this.base,this.prediction,this.highPass,...this.edges],this.restore?.inner||this.fresh);
    if(this.restore)this.pass(enc,'compose',[this.restore.inner.view,this.full.view,this.raw.view,this.restore.box,this.restore.exact],this.fresh);
    [this.older,this.old,this.current]=[this.old,this.current,this.older];
    const vectors=steady && this.measured;
    if(wants || steady)this.measure(enc,this.fresh);
    if(vectors){
      // Steady the picture with the vectors measured for the generated frames.
      const {flow,prior,inverse}=this.motion;
      this.values[11]=+this.priorSmall;
      d.queue.writeBuffer(this.uniform,0,this.values);
      if(level>=2)this.run(enc,'history',[this.fresh,this.old,this.older,flow,inverse,prior],this.current);
      else this.run(enc,'stabilize',[this.fresh,this.old,flow],this.current);
      this.priorMotion=false;
    }else if (this.history && temporal>0) {
      [this.priorFlow,this.flow]=[this.flow,this.priorFlow];
      this.run(enc,'motion',[this.fresh,this.old],this.flow);
      if(level>=2){
        this.run(enc,'motion',[this.old,this.fresh],this.inverse);
        this.run(enc,'history',[this.fresh,this.old,this.older,this.flow,this.inverse,this.priorFlow],this.current);
      }else this.run(enc,'stabilize',[this.fresh,this.old,this.flow],this.current);
      this.priorMotion=true;
    } else {
      this.priorMotion=false;
      [this.current,this.fresh]=[this.fresh,this.current];
    }
    this.priorSmall=vectors;
    }
    if(wants)this.finish(enc);
    enc.end();
    this.readStamps(encoder);
    this.measured=wants || steady;
    this.mixing=generation;
    this.history=true;
    this.primed=wants;
    // Generated frames follow the display. Leave the drawing to the next
    // refresh, unless it is the only chance to show this picture.
    if(!this.schedule(generation?this.allowed(rate):1,interval) || resized){this.shown=generation?0:1;this.due=false;this.submitted=(this.submitted||0)+1;this.draw(encoder);}
    else this.submit(encoder);
    this.model=model;
    this.modelStatus=this.networks[desired]?.status;
  }

  // One real frame in pieces. A generated frame starts right after a refresh and
  // has to be done before the next one, so only a little work may be ahead of it.
  // This page hears too late what the GPU has finished, so it goes by the clock:
  // the measured time of every piece and the rhythm of the display. What is on
  // the screen does not change until the last piece.
  stage(encoder,enc,rest) {
    this.flush();
    const {pieces}=this.lite,start=performance.now();
    let end;
    const job=this.job={next:0,done:new Promise(resolve=>end=resolve)};
    this.busy=true;
    this.pending=(this.pending||0)+1;
    // What the test says, corrected by what the video shows.
    const all=pieces.reduce((sum,p)=>sum+p.ms,this.closing),pace=Math.min(3,Math.max(.7,(this.gpuMs||all)/all));
    const cost=()=>(pieces[job.next]?.ms??this.closing)*pace;
    const step=()=>{
      const last=job.next===pieces.length;
      const target=encoder||this.device.createCommandEncoder({label:last?'Lite end':'Lite '+job.next});
      const pass=enc||target.beginComputePass(this.stamp());
      encoder=enc=null;
      this.load(cost());
      if(last){
        this.job=null;this.quiet=true;rest(target,pass,true);this.quiet=false;
        return true;
      }
      pieces[job.next++](pass);
      // Without generated frames there is one piece, and the end goes with it.
      if(pieces.length===1){encoder=target;enc=pass;return step();}
      pass.end();
      this.device.queue.submit([target.finish()]);
      return false;
    };
    const finish=()=>this.device.queue.onSubmittedWorkDone().then(()=>{
      this.busy=--this.pending>0;
      // Late is fine as long as it keeps up. Lost frames count, see pressure().
      if(this.measured || this.relief)this.pressure(Math.min(1.5,.6*(performance.now()-start)/this.interval));
      end();
    });
    // refresh: when the next generated frame may start.
    job.fill=refresh=>{
      const tick=this.tick||1000/60,most=refresh+Math.max(1,tick-2.5);
      let sent=0;
      while(this.job===job && (!sent || Math.max(this.free||0,performance.now())+cost()<=most)){
        // A late GPU gets nothing more, unless there is nothing left to do.
        if(!sent && (this.free||0)>most)return;
        sent++;
        if(step()){finish();return;}
      }
    };
    // A setting changed or the next frame is here. Send everything that is left.
    job.rush=()=>{while(!step());finish();};
    // Another video, another place in it or another size. This picture is void.
    job.drop=()=>{this.job=null;this.busy=--this.pending>0;end();};
    const now=performance.now(),tick=this.tick||1000/60,since=now-(this.lastTick??now);
    // In a hidden window there are no refreshes to go by.
    if(pieces.length===1 || since>100)job.rush();
    else{
      job.fill(Math.max(now,(this.lastTick??now)+tick));
      setTimeout(()=>{if(this.job===job)job.rush();},100);
    }
  }
  // The GPU is expected to be busy until then.
  load(ms) {this.free=Math.max(this.free||0,performance.now())+ms;}
  // Motion, the display and the picture of generated frames, in ms.
  get closing() {return .4+.5*this.fresh.width*this.fresh.height/2e6;}

  // Now and then one real frame is taken apart: every shader gets a pass and two
  // timestamps of its own. For the status, to see where the time goes.
  dissect(encoder) {
    const m=this.meter;
    if(!m || m.busy || this.job || performance.now()<(this.nextLook||0))return null;
    const d=this.device,most=64;
    m.parts??={set:d.createQuerySet({type:'timestamp',count:2*most}),
      from:d.createBuffer({size:16*most,usage:GPUBufferUsage.QUERY_RESOLVE|GPUBufferUsage.COPY_SRC}),
      to:d.createBuffer({size:16*most,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ})};
    if(m.reading)return null;
    this.nextLook=performance.now()+4000;
    const {parts}=m,names=[];let pass;
    const next=label=>{
      pass?.end();
      const at=names.length<most?names.push(label)-1:-1;
      pass=encoder.beginComputePass(at<0?undefined:{timestampWrites:{querySet:parts.set,beginningOfPassWriteIndex:2*at,endOfPassWriteIndex:2*at+1}});
    };
    return {
      setPipeline:p=>{next(p.label);pass.setPipeline(p);},
      setBindGroup:(...a)=>pass.setBindGroup(...a),
      dispatchWorkgroups:(...a)=>pass.dispatchWorkgroups(...a),
      end:()=>{
        pass?.end();
        const n=names.length;
        encoder.resolveQuerySet(parts.set,0,2*n,parts.from,0);
        encoder.copyBufferToBuffer(parts.from,0,parts.to,0,16*n);
        m.reading=true;
        Promise.resolve().then(()=>parts.to.mapAsync(GPUMapMode.READ,0,16*n)).then(()=>{
          const t=new BigUint64Array(parts.to.getMappedRange(0,16*n)),sum={};
          names.forEach((name,i)=>{
            // The layers of a network count as one.
            const key=/^Lite (block|first|last)/.test(name)?name.slice(5,10):/ \S*$/.test(name) && !/^Lite/.test(name)?'CNN':name.replace('Lite ','');
            sum[key]=(sum[key]||0)+Math.max(0,Number(t[2*i+1]-t[2*i])/1e6);
          });
          parts.to.unmap();m.reading=false;
          this.anatomy=Object.entries(sum).filter(([,ms])=>ms>=.05).map(([k,ms])=>k+' '+ms.toFixed(1)).join(' ');
        }).catch(()=>{});
      }
    };
  }

  // How long the GPU works on a real frame, for the status. One frame at a time,
  // and only on cards with a clock.
  stamp() {
    const m=this.meter;
    if(!m || m.busy || m.used>=30)return undefined;
    const at=m.used;m.used+=2;
    return {timestampWrites:{querySet:m.set,beginningOfPassWriteIndex:at,endOfPassWriteIndex:at+1}};
  }
  readStamps(encoder) {
    const m=this.meter;
    if(!m || m.busy || !m.used)return;
    const {used}=m;
    encoder.resolveQuerySet(m.set,0,used,m.from,0);
    encoder.copyBufferToBuffer(m.from,0,m.to,0,8*used);
    m.busy=true;m.used=0;
    // The commands are sent in this turn.
    Promise.resolve().then(()=>m.to.mapAsync(GPUMapMode.READ,0,8*used)).then(()=>{
      const t=new BigUint64Array(m.to.getMappedRange(0,8*used));
      let sum=0;
      for(let i=0;i<used;i+=2)if(t[i+1]>t[i])sum+=Number(t[i+1]-t[i])/1e6;
      m.to.unmap();m.busy=false;
      if(sum>0 && sum<1000)this.gpuMs=this.gpuMs?.9*this.gpuMs+.1*sum:sum;
    }).catch(()=>{});
  }
  flush() {this.job?.rush();}
  // Resolves when the picture of the last process() is finished.
  finished() {return this.job?.done || this.device.queue.onSubmittedWorkDone();}

  // Move the comparison line on the picture already on the GPU.
  setSplit(percent) {
    if(this.closed || !this.history || !this.current || !this.values[8])return;
    this.values[8]=percent/100;
    this.device.queue.writeBuffer(this.uniform,0,this.values);
    // During a fast drag the last position can arrive while the GPU is busy.
    this.splitLate=this.syntheticBusy;
    if(!this.syntheticBusy)this.draw(this.device.createCommandEncoder(),true);
  }

  // ---- Frame generation -----------------------------------------------------
  get generating() {return performance.now()-this.lastGenerated<450;}

  // Real frames always win. When the GPU falls behind, first measure motion
  // on a coarser grid, then generate half as many frames, then none.
  allowed(rate) {
    return this.relief>=3?1:this.relief===2?Math.min(rate,1+(rate-1)/2):rate;
  }
  // Called after every real frame with the share of its interval that passed
  // until the GPU was done, and by the players when a real frame was lost.
  pressure(share) {
    // Nothing waits for a file.
    if(this.lite && this.wish==='file')return;
    const now=performance.now();
    this.relief??=0;
    // Compiling shaders and filling caches is not a slow GPU.
    if(Object.values(this.networks||{}).some(n=>n.status==='compiling') || this.net && !this.net.ms)this.settled=now+2000;
    this.settled??=now+1500;
    if(now<this.settled)return;
    // Lost frames show at once. A late one may only have come too close to the one
    // before it, as in a browser that is busy for a moment, so that has to last.
    this.late=share>1 && share<2?(this.late||0)+1:Math.max(0,(this.late||0)-.5);
    this.strain=share>=2?(this.strain||0)+1:Math.max(0,(this.strain||0)-.25);
    if(this.late>=8){this.strain=Math.max(5,this.strain);this.late=0;}
    if(this.lite){
      // Two or three lost frames a second never add up to strain, but they show.
      const tally=this.tally??={frames:0,lost:0};
      tally.frames++;tally.lost+=share>=2;
      if(tally.frames>=120){
        // Once can be anything. Twice in a row is this video.
        const often=tally.lost>=3;
        if(often && tally.often)this.strain=5;
        this.tally={frames:0,lost:0,often};
      }
    }
    if(share>.9)this.calm=now;
    if(this.behind && now-this.behind>5000)this.behind=0;
    if(this.strain>=5 && now-(this.changed||0)>700){
      if(this.lite && this.wish==='auto'){
        this.strain=0;this.changed=now;
        // Not now: this frame is not finished yet.
        this.tired=true;
        return;
      }
      if(this.lite && (this.relief>=3 || !this.primed)){this.strain=0;this.changed=now;this.behind=now;return;}
      // Going back up failed. Wait longer before the next attempt. The first
      // seconds do not count: the page and other programs still load then.
      if(now-this.settled>10000 && this.raised && now-this.raised<4000)this.patience=Math.min(24000,(this.patience||1500)*2);
      if(this.relief<3)this.relief+=this.fgOnly || this.relief?1:2;
      this.strain=0;this.changed=this.calm=now;this.raised=0;
    }else if(this.relief>0 && now-Math.max(this.changed||0,this.calm||0)>(this.patience||1500)){
      this.relief--;this.changed=this.raised=now;
    }
  }

  prepareMotion(width,height,later=false) {
    if(this.motion?.key===width+'x'+height)return;
    this.releaseMotion();
    this.planMotion(width,height,later);
    this.measured=this.primed=false;
  }
  releaseMotion() {
    if(!this.motion)return;
    const own=this.motion.textures;
    own.forEach(t=>t.destroy());
    this.resources=this.resources.filter(t=>!own.includes(t));
    this.groups.clear();
  }
  // later: with a second set, for vectors that are measured long before they show.
  planMotion(width,height,later) {
    const first=this.resources.length;
    const {width:w,height:h}=this.fgOnly?this.current:this.fresh;
    const ratio=Math.max(1,Math.round(Math.sqrt(w*h/230400)));
    const plan=this.motion={key:width+'x'+height,levels:[]};
    let size=[Math.ceil(w/ratio),Math.ceil(h/ratio)];
    for(;;){
      const grid=size.map(n=>Math.ceil(n/4));
      plan.levels.push({now:this.texture(...size),before:this.texture(...size),
        forward:this.texture(...grid),back:this.texture(...grid),next:later?this.texture(...size):null});
      if(Math.max(...size)<=48)break;
      size=size.map(n=>Math.ceil(n/2));
    }
    const grid=plan.levels[0].forward;
    for(const name of ['flow','prior','inverse','moment'])plan[name]=this.texture(grid.width,grid.height);
    plan.cut=this.texture(1,1);
    if(later){
      plan.inverseNext=this.texture(grid.width,grid.height);
      plan.cutNext=this.texture(1,1);
    }
    // Without contrast or fitting to add, the frame itself is what is shown.
    if(!this.fgOnly){
      plan.ready=this.texture(width,height,this.compact);
      plan.readyOld=this.texture(width,height,this.compact);
    }
    plan.textures=this.resources.slice(first);
  }

  step(pass,name,inputs,outputs) {
    this.bind(pass,this.pipelines[name],[...inputs,...outputs]);
    const {width,height}=outputs[0];
    pass.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(height/8));
  }

  // Motion between the previous and this real frame, in both directions.
  // Records into the open compute pass of the frame.
  // later: leave everything on the screen alone. turn() shows the new vectors.
  measure(pass,picture,later=false) {
    const plan=this.motion,{levels}=plan;
    const turn=()=>{
      for(const level of levels){
        if(later)[level.before,level.now,level.next]=[level.now,level.next,level.before];
        else [level.now,level.before]=[level.before,level.now];
      }
    };
    if(!later)turn();
    const pictures=level=>later?[level.next,level.now]:[level.now,level.before];
    for(const [i,level] of levels.entries())
      this.step(pass,i?'fgHalf':'fgSmall',[i?pictures(levels[i-1])[0]:picture],[pictures(level)[0]]);
    const known=this.measured;
    if(known){
      const finest=this.fgOnly && this.relief>=1?1:0;
      let coarse;
      for(let i=levels.length-1;i>=finest;i--){
        const {forward,back}=levels[i],pair=pictures(levels[i]);
        this.step(pass,coarse?i?'fgMid':'fgLast':'fgTop',coarse?[...pair,coarse.forward,coarse.back]:pair,[forward,back]);
        coarse=levels[i];
      }
      const middle=levels[Math.max(finest,levels.length-3)],cut=later?plan.cutNext:plan.cut;
      this.step(pass,'fgCut',[middle.forward,...pictures(middle)],[cut]);
      this.step(pass,'fgTidy',[coarse.forward,coarse.back,...pictures(levels[0]),cut],[plan.prior,later?plan.inverseNext:plan.inverse]);
    }
    const vectors=()=>{
      if(!known)return;
      [plan.flow,plan.prior]=[plan.prior,plan.flow];
      if(later){
        [plan.inverse,plan.inverseNext]=[plan.inverseNext,plan.inverse];
        [plan.cut,plan.cutNext]=[plan.cutNext,plan.cut];
      }
    };
    if(later)plan.turn=()=>{turn();vectors();};
    else vectors();
  }
  finish(pass) {
    if(this.fgOnly)return;
    const plan=this.motion;
    [plan.ready,plan.readyOld]=[plan.readyOld,plan.ready];
    this.step(pass,'fgFinish',[this.current],[plan.ready]);
  }

  // Returns whether interpolate() will show this frame. The clock follows the
  // average arrival, so that a late frame does not make the motion uneven.
  schedule(rate,interval) {
    const now=performance.now();
    // The display had no room for the last pair. Show this one right away.
    const missed=this.due && now-(this.lastShow||0)>2.2*interval;
    if(rate<=1.05){
      this.start=0;this.interval=interval;
      return false;
    }
    const expected=this.start+(this.interval||interval);
    const off=now-expected;
    this.start=this.start && Math.abs(off)<.6*interval?expected+.08*off:now;
    this.interval=interval;
    this.whole=Math.abs(rate-Math.round(rate))<.001;
    this.rate=this.whole?Math.round(rate):rate;
    // The newest picture of the last pair opens this one.
    this.shown=this.shown===1?0:-1;
    this.due=true;
    return !missed;
  }

  // Called with every refresh of the display.
  interpolate(time) {
    this.tween(time);
    this.job?.fill?.(time+(this.tick||1000/60));
  }
  tween(time) {
    const tick=time-(this.lastTick??time);
    this.lastTick=time;
    // The usual gap between refreshes, not the odd long one.
    if(tick>2 && tick<45)this.tick=this.tick?Math.min(this.tick*1.02,.9*this.tick+.1*tick):tick;
    if(!this.start || this.closed || this.syntheticBusy)return;
    const slot=this.interval/this.rate,half=.5*(this.tick||0);
    const progress=(time-this.start)/this.interval;
    let phase;
    if(this.whole){
      phase=Math.min(1,Math.max(0,Math.floor(progress*this.rate+half/slot))/this.rate);
    }else{
      if(slot>this.tick*1.1){
        if(time<this.nextSlot-half && time>this.nextSlot-2*slot)return;
        this.nextSlot=Math.max((this.nextSlot||0)+slot,time+slot-half);
      }
      // Close to a real frame, show the real frame.
      phase=Math.min(1,Math.max(0,progress));
      if(phase<.2/this.rate)phase=0;
      else if(phase>1-.2/this.rate)phase=1;
    }
    if(phase<=this.shown)return;
    this.show(phase);
    if(phase>0 && phase<1){
      this.extra=(this.extra||0)+1;
      this.lastGenerated=performance.now();
    }
  }

  show(phase) {
    this.shown=phase;
    this.lastShow=performance.now();
    this.due=false;
    this.values[7]=phase;
    this.device.queue.writeBuffer(this.uniform,0,this.values);
    const encoder=this.device.createCommandEncoder();
    if(phase>0 && phase<1){
      const {levels,flow,inverse,cut,moment}=this.motion;
      const {now,before}=levels[Math.min(1,levels.length-1)];
      const pass=encoder.beginComputePass();
      this.step(pass,'fgMoment',[now,before,flow,inverse,cut],[moment]);
      pass.end();
    }
    this.draw(encoder,true);
    this.submitted=(this.submitted||0)+1;
  }

  draw(encoder,synthetic=false) {
    const pass=encoder.beginRenderPass({colorAttachments:[{
      view:this.context.getCurrentTexture().createView(),loadOp:'clear',
      clearValue:[0,0,0,1],storeOp:'store'
    }]});
    const mixed=this.mixing,raw=this.visible||this.current;
    const [pipeline,...textures]=mixed || this.fgOnly?
      [this.mixer,this.motion?.ready||this.current,this.motion?.readyOld||this.old,mixed?this.motion.moment:this.old,raw]:
      [this.display,this.current,raw];
    this.bind(pass,pipeline,textures);
    pass.draw(3);
    pass.end();
    this.submit(encoder,synthetic);
  }
  submit(encoder,synthetic=false) {
    this.device.queue.submit([encoder.finish()]);
    const start=performance.now(),interval=this.interval;
    // Let an incoming real frame queue behind two cheap draws at most. Never
    // drop a source frame just because an interpolation is still finishing.
    if(synthetic){
      // With Lite the page hears later that they are done.
      const most=this.lite?2:1;
      this.load(.6);
      this.flying=(this.flying||0)+1;
      this.syntheticBusy=this.flying>most;
      this.device.queue.onSubmittedWorkDone().then(()=>{
        this.syntheticBusy=--this.flying>most;
        if(this.splitLate && !this.syntheticBusy)this.setSplit(this.values[8]*100);
      });
    }else if(!this.quiet){ // stage() counts its frame itself, once
      this.busy=true;
      this.pending=(this.pending||0)+1;
      this.device.queue.onSubmittedWorkDone().then(()=>{
        this.busy=--this.pending>0;
        // Two frames close together make the interval short for a moment.
        this.usual=this.usual?.98*this.usual+.02*interval:interval;
        if(this.measured || this.relief)this.pressure((performance.now()-start)/Math.max(interval,this.usual));
      });
    }
  }
};
