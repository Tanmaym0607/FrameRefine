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

  static async create(canvas, hdr, fault) {
    if (!navigator.gpu) throw Error('WebGPU unavailable');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Hardware WebGPU unavailable');
    // Half precision needs half the registers, and twice the speed on AMD.
    const half=['shader-f16'].filter(name=>adapter.features?.has(name));
    const device = await adapter.requestDevice({requiredFeatures:half});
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
    await Promise.all(['decode','playerDecode','restoreY','restoreX','compose','clean','edges','edgesFull','reconstruct','motion','history','stabilize'].map(async name => {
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

  texture(width,height) {
    const texture = this.device.createTexture({
      size:[width,height],format:'rgba16float',
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.STORAGE_BINDING|(this.inspect?GPUTextureUsage.COPY_SRC:0)
    });
    this.resources.push(texture);
    return {id:this.ids=(this.ids||0)+1,width,height,texture,view:texture.createView()};
  }

  release() {
    for (const t of this.resources) t.destroy();
    this.resources=[];
    this.groups=new Map();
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

  allocate(w,h,ow,oh,model,views=1,cascade=false,aggressive=false,trial=false,full=null,restore=null) {
    this.refined=(trial || (aggressive && !!model)) && !!this.refiner;
    const key=[w,h,ow,oh,model,views,+cascade,+aggressive,+this.fgOnly,+trial,this.refined?this.refiner.hash:'',full,restore?.key].join('/');
    if (this.allocation===key) return;
    this.release();
    this.allocation=key;
    if(!this.fgOnly){
      this.raw=this.texture(w,h);
      this.base=this.texture(w,h);
    }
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
    this.passes=[];
    if(this.fgOnly)return;
    const outputs=Array.from({length:aggressive?4:2},()=>this.texture(w,h));
    this.passes.push({name:'edges',pipeline:this.pipelines[aggressive?'edgesFull':'edges'],inputs:[this.base],outputs});
    this.edges=aggressive?outputs:[outputs[0],outputs[1],outputs[0],outputs[1]];
    const pool=[];
    this.prediction=this.planNetwork(this.base,model,pool);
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
  planRestore({w,h,x,y,wx,wy},width,height) {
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
      column:this.texture(width,h),inner:this.texture(right-left,bottom-top),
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
    const {ow,oh,level,interval,rate,compare,stable}=opts;
    const w=video.videoWidth, h=video.videoHeight;
    if (Math.max(w,h,ow,oh)>this.device.limits.maxTextureDimension2D)
      throw Error('Player exceeds GPU limits');
    const scale=Math.min(ow/w,oh/h);
    this.fgOnly=opts.upscale===false;
    const desired=!this.fgOnly && level>0 && (scale>1.001 || (opts.player && !opts.nativeFit)) ? (level>=2?16:8) : 0;
    this.prepareModel(desired,level>=3);
    const network=this.networks[desired];
    const model=network?.stages && network.status!=='failed' ? desired : 0;
    const aggressive=!this.fgOnly && level>=3;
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
    this.allocate(w,h,ow,oh,model,views,cascade,aggressive,!!opts.trial && !this.fgOnly,full,restore);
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
    const encoder=d.createCommandEncoder(), enc=encoder.beginComputePass();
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
      if(this.restore)this.recover(enc,external);
      else this.run(enc,opts.player?'playerDecode':'decode',[external],this.raw);
      if(this.full)this.run(enc,'playerDecode',[external],this.full);
    this.run(enc,'clean',[this.raw],this.base);
    for (const step of this.passes) this.runNetworkPass(enc,step);
    this.run(enc,'reconstruct',[this.base,this.prediction,this.highPass,...this.edges],this.restore?.inner||this.fresh);
    if(this.restore)this.pass(enc,'compose',[this.restore.inner.view,this.full.view,this.raw.view,this.restore.box,this.restore.exact],this.fresh);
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
    enc.end();
    this.draw(encoder);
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

  // Move the comparison line on the picture already on the GPU.
  setSplit(percent) {
    if(this.closed || !this.history || !this.current || !this.values[8])return;
    this.values[8]=percent/100;
    this.device.queue.writeBuffer(this.uniform,0,this.values);
    if(!this.syntheticBusy)this.draw(this.device.createCommandEncoder(),true);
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
    this.bind(pass,this.display,[this.current,this.old,this.flow,this.fgOnly?this.current:this.full||this.raw]);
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
