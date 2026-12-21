// Local WebView2 renderer. A single shared buffer is owned by the producer
// until a frame message, and returned immediately after the texture upload.
(() => {
  const bridge=window.chrome?.webview;
  if(!bridge)return;
  const send=(type,data={})=>bridge.postMessage({type,...data});
  const fault=reason=>send('error',{reason:String(reason)});
  addEventListener('error',e=>fault(e.message));
  addEventListener('unhandledrejection',e=>fault(e.reason));
  const canvas=document.querySelector('canvas');
  const indicator=new FrameRefineIndicator(canvas);
  bridge.addEventListener('sharedbufferreceived',async e=>{
    const memory=e.getBuffer();
    const {width,height,hdr,white,nativeWidth,nativeHeight}=e.additionalData;
    const engine=await FrameRefineEngine.create(canvas,hdr,fault);
    const source={videoWidth:width,videoHeight:height};
    let texture,player,grid,warmup,uploadW,uploadH;
    let last,interval=1000/30,tick=0,hz=60,measured=0,skips=0,received=0;
    let rates,prevExtra=0;
    let levelCap=3,effort=2,lastReport=0,prevCount=0,good=0,selected;
    const times=[];
    function refresh(now){
      const elapsed=now-tick;
      if(elapsed>3 && elapsed<44){
        times.push(elapsed);
        if(times.length>=40){
          hz=Math.round(1000/times.sort((a,b)=>a-b)[12]);
          times.length=0;
        }
      }
      tick=now;
      if(rates && now-lastReport>1500){rates=null;indicator.counter.remove();}
      engine.interpolate(performance.now());
      requestAnimationFrame(refresh);
    }
    requestAnimationFrame(refresh);
    bridge.addEventListener('message',event=>{
      if('residual' in event.data){engine.setResidual(event.data.residual);return;}
      const {timestamp,settings,half}=event.data;
      settings.lsfgActive=event.data.lsfgActive;
      if(grid!==half){
        texture?.destroy();
        grid=half;
        uploadW=half?width/2:width;
        uploadH=half?height/2:height;
        source.videoWidth=nativeWidth||uploadW;
        source.videoHeight=nativeHeight||uploadH;
        texture=engine.device.createTexture({size:[uploadW,uploadH],
          format:hdr?'rgba16float':'bgra8unorm',usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});
        player={view:texture.createView()};
      }
      const key=[settings.mode,settings.preset,grid,settings.upscale,settings.fgEngine,settings.frames,settings.dynamicFps].join('/');
      if(selected!==key){
        rates=null;lastReport=0;prevCount=engine.submitted||0;prevExtra=engine.extra||0;
        selected=key;levelCap=3;effort=2;engine.resetHistory();warmup=true;
      }
      const delta=(timestamp-last)/1000;
      if(delta>3 && delta<145)interval=.85*interval+.15*delta;
      else {engine.resetHistory();rates=null;lastReport=0;prevCount=engine.submitted||0;prevExtra=engine.extra||0;}
      last=timestamp;
      received++;
      if(engine.busy){
        skips++;
        send('consumed');
        return;
      }
      const start=performance.now();
      if(!lastReport)lastReport=start;
      const level=FrameRefineEngine.levelFor(settings.mode,levelCap);
      const rate=FrameRefineEngine.rateFor(settings,hz,interval);
      try {
        engine.device.queue.writeTexture({texture},memory,{bytesPerRow:uploadW*(hdr?8:4)},
          [uploadW,uploadH]);
      }finally{send('consumed');}
      engine.process(source,{upscale:settings.upscale,ow:width,oh:height,level,effort,rate,interval,dynamic:settings.frames===0,compare:settings.compare,split:settings.split,
        stable:settings.mode==='max' && settings.preset==='stability',player,white,nativeFit:!!nativeWidth});
      engine.device.queue.onSubmittedWorkDone().then(()=>{
        const now=performance.now();
        measured=measured?.82*measured+.18*(now-start):now-start;
        indicator.update(settings.indicator,level,rate>1.02 && engine.generating && rates,0,0,settings);
        send('shown');
        if(now-lastReport<1000)return;
        const rendered=Math.round((engine.submitted-prevCount)*1000/(now-lastReport));
        const fps=Math.round(1000/interval);
        rates=rate>1.02 && engine.generating && engine.extra>prevExtra && rendered>fps?{fps,rendered}:null;
        prevExtra=engine.extra||0;
        send('stats',{metrics:{state:'Active',source:source.videoWidth+' × '+source.videoHeight,output:width+' × '+height,
          adapter:engine.adapter,mode:settings.upscale===false?'FG':FrameRefineEngine.modes[level],refresh:hz,
          fps,rendered,ms:Math.round(measured*10)/10,
          hdr,interpolating:!!rates,
          model:engine.modelName}});
        if(warmup || settings.upscale===false || settings.mode!=='adaptive'){
          warmup=false;
        }else if(skips>received*.08 || measured>interval*.83){
          good=0;
          if(level===3 && engine.views===4)effort=0;
          else if(level>0)levelCap=level-1;
        }else if(skips===0 && measured<interval*.55 && ++good>=6){
          if(levelCap<FrameRefineEngine.levels[settings.mode])levelCap++;
          else if(level===3 && effort<2)effort=2;
          good=0;
        }
        skips=received=0;
        prevCount=engine.submitted;
        lastReport=now;
      });
    });
    send('start');
  });
  send('ready');
})();
