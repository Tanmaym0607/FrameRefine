globalThis.FrameRefineEngine = class FrameRefineEngine {
  static modes=['Efficient','Balanced','Max Quality','Aggressive'];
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

  // Only the final video plane is fitted. All reconstruction, history and
  // motion buffers keep the render size, even in a small browser window.
  static videoSize(ow,oh,pw,ph,upscale){
    if(!upscale)return [ow,oh];
    const even=n=>Math.max(2,n-n%2);
    return [Math.min(ow,even(pw)),Math.min(oh,even(ph))];
  }

  get modelName() {
    if(this.fgOnly)return 'Original picture';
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

  dynamicSteps(rate) {
    // Carry fractional slots forward. At 24 → 60 fps we alternate 2 and 3
    // total presentations instead of scheduling 3 on every input frame.
    this.slotRemainder+=rate-1;
    const extra=Math.floor(this.slotRemainder+1e-8);
    this.slotRemainder=Math.max(0,this.slotRemainder-extra);
    return 1+extra;
  }

  // Classify the renderer Chromium actually chose. Never select another
  // adapter or infer a vendor from the display on hybrid laptops.
  static isAmdVendor(vendor) {
    return /^(?:amd|ati|advanced micro devices|radeon)\b|^(?:0x)?1002$/i.test((vendor||'').trim());
  }

  static async create(canvas, hdr, fault) {
    if (!navigator.gpu) throw Error('WebGPU unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Hardware WebGPU unavailable');
    const device = await adapter.requestDevice();
    const engine = new this(device, fault);
    const vendor = adapter.info?.vendor || 'GPU';
    engine.amd = this.isAmdVendor(vendor);
    engine.adapter = engine.amd ? 'AMD' : vendor;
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
    this.pipelines = {};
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
    const shaders = globalThis.FrameRefineShaders;
    const module = d.createShaderModule({code:shaders.present});
    this.display = await d.createRenderPipelineAsync({
      layout:'auto', vertex:{module,entryPoint:'vertex'},
      fragment:{module,entryPoint:'fragment',targets:[{format}]}
    });
    await Promise.all(['decode','playerDecode','clean','reconstruct','motion','history','stabilize'].map(async name => {
      this.pipelines[name] = await this.compile(shaders[name],name);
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

  prepareModel(width) {
    if (!width || this.networks[width]) return;
    const network = this.networks[width] = {status:'compiling'};
    const model = globalThis.FrameRefineModels[width];
    // Compile separately from presentation. Keep the spatial renderer running
    // until every pass of the selected model is available.
    Promise.all(model.map(async layer => ({
      ...layer,pipeline:await this.compile(FrameRefineShaders.network(layer),layer.name)
    }))).then(layers => {
      network.layers=layers;
      network.status='ready';
    }).catch(error => {
      if (!this.closed) console.warn('FrameRefine model unavailable',error);
      network.status='failed';
    });
  }

  texture(width,height) {
    const texture = this.device.createTexture({
      size:[width,height],format:'rgba16float',
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|(this.inspect?GPUTextureUsage.COPY_SRC:0)
    });
    this.resources.push(texture);
    return {width,height,texture,view:texture.createView()};
  }

  release() {
    for (const t of this.resources) t.destroy();
    this.resources=[];
    this.resetHistory();
  }

  resetHistory() {
    this.slotRemainder=0;
    this.history=false;
    this.priorMotion=false;
    this.lastGenerated=-Infinity;
    this.start=0;
    this.next=0;
  }

  destroy() {
    this.closed=true;
    this.release();
    this.context?.unconfigure();
    this.device.destroy();
  }

  allocate(w,h,ow,oh,model,views=1,cascade=false,aggressive=false,trial=false) {
    this.refined=(trial || (aggressive && !!model)) && !!this.refiner;
    const key=[w,h,ow,oh,model,views,+cascade,+this.fgOnly,+trial,this.refined?this.refiner.hash:''].join('/');
    if (this.allocation===key) return;
    this.release();
    this.allocation=key;
    if(!this.fgOnly){
      this.raw=this.texture(w,h);
      this.base=this.texture(w,h);
    }
    // Shared-memory Radeon devices need only two full frames for FG alone.
    // Clear references from prior full reconstruction sessions on a toggle.
    if(this.amd && this.fgOnly){
      this.raw=this.base=this.fresh=this.older=this.inverse=this.priorFlow=null;
      this.highPass=this.prediction=null;
      this.old=this.texture(ow,oh);
      this.current=this.texture(ow,oh);
      this.flow=this.texture(Math.ceil(ow/12),Math.ceil(oh/12));
      this.passes=[];
      this.views=views;
      this.cascade=cascade;
      return;
    }
    this.fresh=this.texture(ow,oh);
    this.old=this.texture(ow,oh);
    this.older=this.texture(ow,oh);
    this.current=this.texture(ow,oh);
    this.views=views;
    this.cascade=cascade;
    const block=views>1?8:12;
    this.flow=this.texture(Math.ceil(ow/block),Math.ceil(oh/block));
    this.inverse=this.texture(this.flow.width,this.flow.height);
    this.priorFlow=this.texture(this.flow.width,this.flow.height);
    this.passes=[];
    if(this.fgOnly)return;
    const pool=[];
    this.prediction=this.planNetwork(this.base,model,pool);
    if(!model && trial){
      this.prediction=this.texture(w,h);
      this.passes.push({pipeline:this.pipelines.spatial,inputs:[this.base],output:this.prediction});
    }
    if(views>1){
      // Every view uses the same trained weights. Reuse the feature maps,
      // keeping only the final packed prediction for each orientation.
      const predictions=[this.prediction], mirrored=(this.amd && pool.pop()) || this.texture(w,h);
      for(const op of views===4?['flipX','flipY','flipXY']:['flipXY']){
        this.passes.push({pipeline:this.pipelines[op],inputs:[this.base],output:mirrored});
        predictions.push(this.planNetwork(mirrored,model,pool));
      }
      this.prediction=mirrored;
      this.passes.push({pipeline:this.pipelines['fuse'+views],inputs:predictions,output:mirrored});
    }
    if(this.refined){
      const [a,b,c,d,e]=this.refiner.pipelines;
      const step=(pipeline,...inputs)=>{
        // Only take dead source-size feature maps. The cascade owns a
        // separate pool at double resolution.
        const output=(this.amd && pool.pop()) || this.texture(w,h);
        this.passes.push({pipeline,inputs,output});
        return output;
      };
      const x=step(a,this.base,this.prediction), y=step(b,this.base,this.prediction);
      this.prediction=step(e,step(c,x,y),step(d,x,y),this.prediction);
    }
    this.highPass=this.prediction;
    if(cascade){
      const lattice=this.texture(w*2,h*2);
      this.passes.push({pipeline:this.pipelines.unpack,inputs:[this.prediction],output:lattice});
      this.highPass=this.planNetwork(lattice,model,[]);
    }
  }

  planNetwork(input,model,pool) {
    const slots={LUMA:input};
    const layers=this.networks[model]?.layers || [];
    // Reuse feature maps immediately after their last read. Some FSRCNNX
    // layers overwrite a name, so each pass retains its exact bound views.
    for (const [i,layer] of layers.entries()) {
      const inputs=layer.inputs.map(name=>slots[name]);
      const output=pool.pop() || this.texture(input.width,input.height);
      this.passes.push({pipeline:layer.pipeline,inputs,output});
      slots[layer.name]=output;
      for (const name of layer.inputs) {
        if (name==='LUMA') continue;
        const next=layers.slice(i+1).find(l=>l.inputs.includes(name)||l.name===name);
        if (!next?.inputs.includes(name)) {
          pool.push(slots[name]);
          delete slots[name];
        }
      }
    }
    return slots.SUBCONV1 || input;
  }

  bind(pass,pipeline,inputs,withParams=true) {
    const resources=inputs.map(t=>t.view || t);
    if (withParams) resources.unshift({buffer:this.uniform},this.sampler);
    const entries=resources.map((resource,binding)=>({binding,resource}));
    pass.setPipeline(pipeline);
    pass.setBindGroup(0,this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries}));
  }

  run(encoder, name, inputs, output) {
    const pass=encoder.beginComputePass();
    const basic=typeof name==='string';
    this.bind(pass,basic?this.pipelines[name]:name,[...inputs,output],basic);
    pass.dispatchWorkgroups(Math.ceil(output.width/8),Math.ceil(output.height/8));
    pass.end();
  }

  runNetworkPass(encoder,step) {
    // Sources and targets in the network are fixed until the next allocation.
    // Reuse the binding objects for all views and every subsequent frame.
    const {pipeline,inputs,output}=step;
    step.group ??= this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:[...inputs,output].map((t,binding)=>({binding,resource:t.view}))});
    const pass=encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0,step.group);
    pass.dispatchWorkgroups(Math.ceil(output.width/8),Math.ceil(output.height/8));
    pass.end();
  }

  process(video, opts) {
    const {ow,oh,level,interval,rate,compare,stable}=opts;
    const w=video.videoWidth, h=video.videoHeight;
    if (Math.max(w,h,ow,oh)>this.device.limits.maxTextureDimension2D)
      throw Error('Player exceeds GPU limits');
    const scale=Math.min(ow/w,oh/h);
    this.fgOnly=opts.upscale===false;
    const desired=!this.fgOnly && level>0 && (scale>1.001 || (opts.player && !opts.nativeFit)) ? (level>=2?16:8) : 0;
    this.prepareModel(desired);
    const model=this.networks[desired]?.status==='ready' ? desired : 0;
    const aggressive=!this.fgOnly && level>=3;
    const effort=opts.effort??2;
    // Keep the full 16-channel network and temporal/detail passes at HD.
    // At high input rates a second mirrored evaluation can exceed the
    // whole frame budget. Use the same path with and without interpolation.
    const fastHD=w*h>=1500000 && (interval<22 || opts.fastSource);
    const views=aggressive && model && !fastHD?(w*h<=640*1024 && effort>0?4:2):1;
    const cascade=views>1 && scale>=2.5 && effort===2;
    this.allocate(w,h,ow,oh,model,views,cascade,aggressive,!!opts.trial && !this.fgOnly);
    const [width,height]=opts.plane||[ow,oh];
    if (this.canvas.width!==width) this.canvas.width=width;
    if (this.canvas.height!==height) this.canvas.height=height;
    const d=this.device;
    const external=opts.player || d.importExternalTexture({source:video,colorSpace:this.hdr?'display-p3':'srgb'});
    const temporal=level===0?0:level===1?.19:aggressive?.26:stable?.46:.24;
    const sharpness=level===0?.26:level===1?.32:aggressive?(model?.57:.72):stable?.24:.64;
    const cleanup=(h<=360?.65:h<=720?.4:.23)*(level===0?.7:aggressive?.38:level===2&&!stable?.81:1);
    const generation=rate>1.02 && this.history;
    this.values.set([ow,oh,+this.history,sharpness,cleanup,temporal,+this.hdr,
      generation?0:1,compare?(opts.split??50)/100:0,+(!!model || this.refined),+(level>=2),+this.priorMotion,opts.white || 1,+aggressive,+cascade,
      +(width!==ow || height!==oh)]);
    d.queue.writeBuffer(this.uniform,0,this.values);
    const enc=d.createCommandEncoder();
    if(this.fgOnly){
      // Decode directly into the presentation grid. Only motion vectors and
      // intermediate frames are computed, with no reconstruction or history blend.
      this.values.fill(0,3,6);
      this.values[8]=this.values[10]=0;
      d.queue.writeBuffer(this.uniform,0,this.values);
      [this.old,this.current]=[this.current,this.old];
      this.run(enc,opts.player?'playerDecode':'decode',[external],this.current);
      if(generation)this.run(enc,'motion',[this.current,this.old],this.flow);
    }else{
      this.run(enc,opts.player?'playerDecode':'decode',[external],this.raw);
    this.run(enc,'clean',[this.raw],this.base);
    for (const step of this.passes) this.runNetworkPass(enc,step);
    this.run(enc,'reconstruct',[this.base,this.prediction,this.highPass],this.fresh);
    [this.older,this.old,this.current]=[this.old,this.current,this.older];
    if (this.history && (generation || temporal>0)) {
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
    }
    this.draw(enc);
    this.history=true;
    this.start=generation?performance.now():0;
    this.interval=interval;
    // Fractional multipliers also occur with fixed FG near the refresh cap.
    this.steps=generation?this.dynamicSteps(rate):1;
    this.next=1;
    this.model=model;
    this.modelStatus=this.networks[desired]?.status;
    this.submitted=(this.submitted||0)+1;
  }

  get generating() {return performance.now()-this.lastGenerated<450;}
  interpolate(time) {
    // Queue one interpolation behind the source in the same ordered WebGPU
    // queue. Waiting for the full upscaler fence misses the 2x slot at 60 Hz.
    if (!this.start || this.syntheticBusy || this.closed) return;
    const progress=(time-this.start)/this.interval;
    // Leave the last part of each interval free for the incoming real frame.
    if(progress>=1 || this.next>=this.steps || (1-progress)*this.interval<1)return;
    // Select the nearest phase for this display tick. Skip expired phases.
    const index=Math.min(this.steps-1,Math.max(0,Math.round(progress*this.steps)));
    if (index<this.next || index>=this.steps) return;
    this.next=index+1;
    this.values[7]=index/this.steps;
    this.device.queue.writeBuffer(this.uniform,0,this.values);
    this.draw(this.device.createCommandEncoder(),true);
    this.submitted++;
    this.lastGenerated=performance.now();
    this.extra=(this.extra||0)+1;
  }

  draw(encoder,synthetic=false) {
    const pass=encoder.beginRenderPass({colorAttachments:[{
      view:this.context.getCurrentTexture().createView(),loadOp:'clear',
      clearValue:[0,0,0,1],storeOp:'store'
    }]});
    this.bind(pass,this.display,[this.current,this.old,this.flow,this.fgOnly?this.current:this.raw]);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
    // Let an incoming real frame queue behind one intermediate draw. Never
    // drop a source frame just because an interpolation is still finishing.
    if(synthetic){
      this.syntheticBusy=true;
      this.device.queue.onSubmittedWorkDone().then(()=>{
        this.syntheticBusy=false;

      });
    }else{
      this.busy=true;
      this.pending=(this.pending||0)+1;
      this.device.queue.onSubmittedWorkDone().then(()=>{this.busy=--this.pending>0;});
    }
  }
};
