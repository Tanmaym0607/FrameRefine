// Local WebView2 renderer. The shared buffer holds a few pictures. Each frame
// message names the slot that it owns, and "consumed" returns the slot right
// after the upload, so that capture, upload and rendering overlap.
(() => {
  const bridge=window.chrome?.webview;
  if(!bridge)return;
  // The host counts how often the video moved to another place or size. Everything
  // here says which one it belongs to. The engine stays, because compiling its
  // shaders takes seconds.
  let round=0,stop,kept;
  const post=(type,data={},own=round)=>bridge.postMessage({type,round:own,...data});
  bridge.addEventListener('message',({data})=>{
    if(!Number.isInteger(data?.again))return;
    round=data.again;
    stop?.();
    post('ready');
  });
  const fault=reason=>post('error',{reason:String(reason)});
  addEventListener('error',e=>fault(e.message));
  addEventListener('unhandledrejection',e=>fault(e.reason));
  const canvas=document.querySelector('canvas');
  const indicator=new FrameRefineIndicator(canvas);
  bridge.addEventListener('sharedbufferreceived',async e=>{
    const memory=e.getBuffer();
    const {width,height,hdr,white,nativeWidth,nativeHeight,browser}=e.additionalData;
    const pitch=(columns,size)=>Math.ceil(columns*size/256)*256;
    const slotBytes=pitch(width,hdr?8:4)*height;
    stop?.();
    const own=round;
    let engine=kept;kept=null;
    if(!engine || engine.hdr!==hdr || engine.closed){
      engine?.destroy();
      engine=await FrameRefineEngine.create(canvas,hdr,reason=>fault(reason));
    }else engine.renew();
    if(own!==round){kept=engine;return;}
    const send=(type,data)=>post(type,data,own);
    const source={videoWidth:width,videoHeight:height};
    let texture,player,grid,warmup,uploadW,uploadH;
    let last,interval=1000/30,known=0,odd=0,fastUntil=0,tick=0,hz=60,measured=0,uploading=0,skips=0,received=0;
    let lastDone=0,lastSlot=0,dropped=0,missing=0,count=0;
    let rates,prevExtra=0,refreshes=0,counted=0;
    let levelCap=3,effort=2,lastReport=0,prevCount=0,good=0,selected;
    let waiting,current,arrived=0,drawn='',shape,split;
    // Browser capture shares the GPU with the page. When a preset cannot keep
    // up, give up work in this order instead of dropping frames: extra passes,
    // a slightly smaller working size, then a lighter preset. The badge shows
    // the preset in use. Shrinking further would lose more than it restores.
    const steps=[[2,1,3],[0,1,3],[-1,1,3],[-1,1.25,3],[-1,1.5,3],[-1,1.25,1],[-1,1.5,1],[-1,1.25,0],[-1,1.5,0]];
    // Only Adaptive may change the preset. A chosen one stays, and gives up no
    // more than its extra passes.
    let load=0,easy=0,floor=0,loadKey='',fixed=false;
    const most=()=>fixed?2:steps.length-1,step=()=>steps[Math.min(load,most())];
    const levelNow=mode=>Math.min(FrameRefineEngine.levelFor(mode,levelCap),browser?step()[2]:3);
    function remember(level){
      const key='work/'+level+'/'+Math.round(width*height/4e5)+'/'+(plan?.h||0);
      if(key===loadKey)return;
      loadKey=key;easy=floor=0;
      try{load=Math.min(steps.length-1,Math.max(0,+localStorage.getItem(key)||0));}catch{load=0;}
    }
    function setLoad(next){
      load=Math.max(0,Math.min(most(),next));easy=0;measured=0;warmup=true;
      try{localStorage.setItem(loadKey,load);}catch{}
    }
    const captured=()=>[uploadW,uploadH];
    // The original frame behind an enlarged browser video. See restore.js.
    let plan=null,fitting=false,nextLook=0,tries=0,misses=0;
    const codes=!browser?null:hdr?Float32Array.from({length:65536},(_,h)=>{
      const e=h>>10&31,m=h&1023,v=(h&0x8000?0:e?2**(e-15)*(1+m/1024):2**-14*m/1024)/Math.max(1,white);
      return v<=.0031308?12.92*v:1.055*Math.min(v,64)**(1/2.4)-.055;
    }):Float32Array.from({length:256},(_,i)=>i/255);
    const pixels=!browser?null:hdr?new Uint16Array(memory):new Uint8Array(memory);
    // Large pictures through writeTexture get new memory from the driver every
    // time: 28 ms for a 2560 x 1600 HDR picture on an RTX 5060. The same picture
    // through buffers that stay in use takes 5 ms.
    const bytes=new Uint8Array(memory);
    let ring=[],made=0,ringBytes=0;
    function upload(offset,row){
      const {device}=engine,size=row*uploadH;
      if(ringBytes!==size){
        for(const b of ring)b.buffer.destroy();
        ring=[];made=0;ringBytes=size;
      }
      let entry=ring.findIndex(b=>b.ready);
      if(entry>=0)entry=ring.splice(entry,1)[0];
      else if(made<4){
        made++;
        entry={buffer:device.createBuffer({label:'upload',size,usage:GPUBufferUsage.MAP_WRITE|GPUBufferUsage.COPY_SRC,mappedAtCreation:true})};
      }else{
        // All of them are still with the GPU.
        device.queue.writeTexture({texture},memory,{offset,bytesPerRow:row},[uploadW,uploadH]);
        return;
      }
      const {buffer}=entry;
      new Uint8Array(buffer.getMappedRange()).set(bytes.subarray(offset,offset+size));
      buffer.unmap();
      const encoder=device.createCommandEncoder();
      encoder.copyBufferToTexture({buffer,bytesPerRow:row},{texture},[uploadW,uploadH]);
      device.queue.submit([encoder.finish()]);
      entry.ready=false;
      ring.push(entry);
      buffer.mapAsync(GPUMapMode.WRITE).then(()=>{entry.ready=true;},()=>{});
    }
    const release=data=>send('consumed',{slot:data.slot});
    // One picture on the GPU and one behind it. With only one, the GPU waits
    // for every upload, and a 60 FPS source falls behind at once.
    // Lite works in pieces between the refreshes. The next picture waits for the last one.
    const room=()=>(engine.pending||0)<2 && !engine.job;
    function samples(count){
      const row=pitch(width,hdr?8:4)/(hdr?2:1),from=lastSlot*row*height+1;
      const line=(n,at)=>Float64Array.from({length:n},(_,i)=>codes[pixels[at(i)+from]]);
      const spot=(n,k,to)=>Math.floor(n*(.08+to*k/(count-1)));
      return {columns:Array.from({length:count},(_,k)=>{const x=spot(width,k,.84);return line(height,y=>y*row+x*4);}),
        rows:Array.from({length:count},(_,k)=>{const y=spot(height,k,.8);return line(width,x=>y*row+x*4);})};
    }
    function usePlan(next){
      plan=next;tries=misses=0;
      if(current){setGrid(current,false,lastFactor);drawn='';}
    }
    // Called while the captured picture is in shared memory.
    function look(settings){
      const now=performance.now();
      if(!browser || fitting || settings.upscale===false || now<nextLook)return;
      nextLook=now+(plan?1500:tries<4?1200:5000);
      const R=globalThis.FrameRefineRestore;
      if(plan){
        // YouTube changes quality on its own. Two misses in a row start over.
        const {columns}=samples(8);
        const off=R.error(columns,height,plan.y[0],plan.y[1],plan.h);
        misses=off>Math.max(3*plan.error,.7/255)?misses+1:0;
        if(misses<2)return;
        usePlan(null);nextLook=0;
        return;
      }
      tries++;fitting=true;
      const {columns,rows}=samples(24);
      R.fit(columns,rows,width,height,()=>new Promise(r=>setTimeout(r))).then(f=>{
        fitting=false;
        if(!f?.h)return;
        usePlan({...f,key:[f.w,f.h,...f.x,...f.y].join(),wx:R.weights(width,...f.x,f.w),wy:R.weights(height,...f.y,f.h)});
      }).catch(e=>{fitting=false;console.warn('Original size',e.message);});
    }
    let lastFactor=1;
    function setGrid(settings,half,factor){
      const restored=usable() && settings.upscale!==false;
      const shrink=settings.upscale===false?1:Math.min(3,factor*(browser?step()[1]:1));
      const next=[half,restored?plan.key:shrink].join('/');
      if(grid===next)return;
      grid=next;
      const inputW=half?width/2:width,inputH=half?height/2:height;
      source.videoWidth=nativeWidth||(restored?plan.w:Math.min(inputW,Math.max(160,2*Math.round(width/shrink/2))));
      source.videoHeight=nativeHeight||(restored?plan.h:Math.min(inputH,Math.max(90,2*Math.round(height/shrink/2))));
    }
    // 10-bit pictures are too coarse to undo a browser's enlargement.
    const usable=()=>player?.packed?null:plan;
    // The file is read when a setting first asks for Lite.
    let asked=false,note='';
    const wish=settings=>FrameRefineEngine.liteWish(settings);
    // Only native HDR tells the size of its video here.
    const economy=settings=>nativeWidth && FrameRefineEngine.spared(settings,nativeWidth,nativeHeight,width,height)?{...settings,upscale:false}:settings;
    function choose(settings){
      if(asked || !wish(settings))return;
      asked=true;
      FrameRefineEngine.lite().then(model=>{
        engine.liteModel=model;drawn='';
        if(!model)note='The file of Transformer Lite is missing. The CNN is used.';
      });
    }
    const found=()=>usable()?'Original '+plan.w+' × '+plan.h+' recovered':browser?'Original size not found':'';
    const times=[];
    let closed=false;
    function refresh(now){
      if(closed)return;
      const elapsed=now-tick;
      if(elapsed>3 && elapsed<44){
        times.push(elapsed);
        if(times.length>=40){
          hz=Math.round(1000/times.sort((a,b)=>a-b)[12]);
          times.length=0;
        }
      }
      tick=now;refreshes++;
      if(rates && now-lastReport>1500){rates=null;indicator.counter.remove();}
      if(waiting && room())render(waiting);
      // The refresh time is even. The moment this script runs is not.
      engine.interpolate(now);
      requestAnimationFrame(refresh);
    }
    requestAnimationFrame(refresh);
    // Paused videos and slides send one frame. Draw it again once the model is
    // ready or a setting changes, without generated frames.
    const timer=setInterval(()=>{
      if(!player || !current || engine.busy || performance.now()-arrived<350)return;
      // The last picture stays in shared memory while the video is paused.
      if(!plan && tries<4 && !player.packed)look(current);
      const level=levelNow(current.mode);
      const key=[engine.networks[level===1?8:16]?.status,engine.refiner?.hash,current.architecture,!!engine.liteModel,engine.net?.ms,engine.liteNote,current.mode,current.preset,current.upscale,current.compare,current.indicator,current.fgIndicator,current.frames,grid].join('/');
      if(drawn===key)return;
      drawn=key;
      engine.resetHistory();
      engine.process(source,{upscale:current.upscale,ow:width,oh:height,level,effort:browser?step()[0]:effort,rate:1,captured:captured(),restore:usable(),lite:wish(current),interval,compare:current.compare,split:split??current.split,
        player,white,nativeFit:!!nativeWidth});
      engine.finished().then(()=>{
        indicator.update(current,level,null,0,0,!!engine.lite);
        send('shown');
        send('stats',{metrics:{state:'Paused',reason:['Enhanced still · '+engine.modelName,found()].filter(Boolean).join(' · '),source:source.videoWidth+' × '+source.videoHeight,
          output:width+' × '+height,adapter:engine.adapter,mode:current.upscale===false?'FG':FrameRefineEngine.modes[level],refresh:hz,hdr,model:engine.modelName,note:note||engine.liteNote||''}});
      });
    },150);
    const listen=event=>{
      if(event.data?.again!==undefined)return;
      if('residual' in event.data){engine.setResidual(event.data.residual);return;}
      if(event.data.split!==undefined && event.data.split!==split){
        split=event.data.split;
        // Paused video has no next frame to pick this up.
        if(!event.data.timestamp)engine.setSplit(split);
      }
      if(event.data.still){current=economy({...event.data.settings,split});choose(current);return;}
      if(!event.data.timestamp)return;
      const settings=event.data.settings=economy(event.data.settings);
      const {timestamp,half,factor=1,packed=false,lost=0}=event.data;
      if(split!==undefined)settings.split=split;
      choose(settings);
      fixed=settings.mode!=='adaptive';
      const wanted=FrameRefineEngine.levelFor(settings.mode,levelCap);
      if(browser)remember(settings.upscale===false?'fg':wanted);
      settings.lsfgActive=event.data.lsfgActive;
      current=settings;arrived=performance.now();drawn='';
      lastFactor=factor;
      const layout=half+'/'+packed;
      if(shape!==layout){
        texture?.destroy();
        shape=layout;
        uploadW=half?width/2:width;
        uploadH=half?height/2:height;
        texture=engine.device.createTexture({size:[uploadW,uploadH],
          format:packed?'rgb10a2unorm':hdr?'rgba16float':'bgra8unorm',usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING});
        player={view:texture.createView(),packed};
      }
      setGrid(settings,half,factor);
      const key=[settings.mode,settings.architecture,settings.preset,grid,settings.upscale,settings.fgEngine,settings.frames,settings.dynamicFps].join('/');
      if(selected!==key){
        rates=null;lastReport=0;prevCount=engine.submitted||0;prevExtra=engine.extra||0;
        selected=key;levelCap=3;effort=2;engine.resetHistory();warmup=true;
      }
      // The capture says how many pictures it lost before this one. Without
      // that, a 60 FPS source that loses every second picture looks like 30,
      // gets the slower path for 30 FPS video, and never recovers.
      const gap=(timestamp-last)/1000,delta=gap/(1+lost);
      missing+=lost;
      if(lost)engine.pressure?.(2);
      if(delta>3 && delta<145){
        // Learn a new rate within a few frames, then follow it slowly.
        odd=known && Math.abs(delta-interval)>.35*interval?odd+1:0;
        if(odd>3)known=odd=0;
        known++;
        const share=Math.max(.1,1/known);
        interval=(1-share)*interval+share*delta;
        if(interval<22)fastUntil=performance.now()+3000;
      }
      if(!(gap>3 && gap<145)){
        engine.resetHistory();
        // A pause is not a slow second. Short holds keep the counter running.
        if(!(gap<1200)){known=0;rates=null;lastReport=0;prevCount=engine.submitted||0;prevExtra=engine.extra||0;}
      }
      last=timestamp;
      received++;
      // Keep a frame that arrives early. A paused video sends no other one.
      if(!room()){
        if(waiting){skips++;dropped++;engine.pressure?.(2);release(waiting);}
        waiting=event.data;
        return;
      }
      if(waiting){skips++;dropped++;release(waiting);}
      render(event.data);
    };
    bridge.addEventListener('message',listen);
    stop=()=>{
      stop=null;closed=true;waiting=null;
      clearInterval(timer);
      bridge.removeEventListener('message',listen);
      engine.resetHistory();
      texture?.destroy();
      for(const b of ring)b.buffer.destroy();
      bridge.releaseBuffer?.(memory);
      kept=engine;
    };
    function render(data){
      const {settings,slot=0,packed}=data;
      waiting=null;
      const start=performance.now();
      if(!lastReport)lastReport=start;
      const level=levelNow(settings.mode);
      const rate=FrameRefineEngine.rateFor(settings,hz,interval);
      lastSlot=slot;
      if(!packed)look(settings);
      try {
        upload(slot*slotBytes,pitch(uploadW,hdr && !packed?8:4));
      }finally{release(data);}
      const uploaded=performance.now();
      uploading=uploading?.9*uploading+.1*(uploaded-start):uploaded-start;
      count++;
      // Until the rate is known, use the path that keeps up with 60 FPS.
      engine.process(source,{fastSource:known<6 || start<fastUntil,upscale:settings.upscale,ow:width,oh:height,level,effort:browser?step()[0]:effort,captured:captured(),restore:usable(),lite:wish(settings),rate,interval,dynamic:settings.frames===0,compare:settings.compare,split:split??settings.split,
        player,white,nativeFit:!!nativeWidth});
      engine.finished().then(()=>{
        const now=performance.now();
        // The time for this picture, without the wait for the one before it.
        const cost=now-Math.max(uploaded,lastDone);
        lastDone=now;
        measured=measured?.82*measured+.18*cost:cost;
        indicator.update(settings,level,rates,0,0,!!engine.lite);
        send('shown');
        if(waiting && room())render(waiting);
        // A gap in playback clears the interval while this frame is in flight.
        if(!lastReport || now-lastReport<1000)return;
        const seconds=(now-lastReport)/1000;
        const rendered=Math.round((engine.submitted-prevCount)/seconds);
        const fps=Math.round(1000/interval);
        rates={fps,rendered,generating:rate>1.02 && engine.generating && engine.extra>prevExtra && rendered>fps};
        prevExtra=engine.extra||0;
        send('stats',{metrics:{state:'Active',reason:found(),source:source.videoWidth+' × '+source.videoHeight,output:width+' × '+height,
          adapter:engine.adapter,mode:settings.upscale===false?'FG':FrameRefineEngine.modes[level],refresh:hz,
          fps,rendered,ms:Math.round(measured*10)/10,
          timing:'real '+(count/seconds).toFixed(1)+'/s, lost before upload '+missing+', skipped '+dropped+
            ', upload '+uploading.toFixed(1)+' ms, render '+measured.toFixed(1)+' ms, '+(player.packed?'10-bit':hdr?'16-bit':'8-bit')+
            ', page refreshes '+(refreshes/seconds).toFixed(0)+'/s, generated '+(((engine.extra||0)-(counted||0))/seconds).toFixed(1)+'/s, views '+engine.views+', saving '+(engine.relief||0)+(engine.gpuMs?', GPU '+engine.gpuMs.toFixed(1)+' ms':'')+(engine.anatomy?' ('+engine.anatomy+')':'')+(engine.net?.ms?', Lite test '+engine.net.ms.toFixed(1)+' ms in '+(engine.net.pieces?.length||0)+' pieces':''),
          hdr,interpolating:rates.generating,
          model:engine.modelName,note:note||engine.liteNote||''}});
        count=missing=dropped=refreshes=0;counted=engine.extra||0;
        if(engine.lite){
          // The engine hands over to the CNN when Lite is too slow.
          skips=received=0;warmup=false;
          prevCount=engine.submitted||0;lastReport=now;
          return;
        }
        if(browser && !warmup && settings.upscale!==false){
          // Frames wait behind the page's own work, so watch skips as well.
          if(measured>interval*.8 || skips>received*.15){
            if(load>=floor && easy<0)floor=load+1;
            setLoad(load+(measured>interval*2?2:1));
            skips=received=0;prevCount=engine.submitted;lastReport=now;
            return;
          }
          easy=measured<interval*.3 && !skips?Math.max(0,easy)+1:0;
          if(easy>=12 && load>floor){setLoad(load-1);easy=-1;}
        }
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
    }
    send('start');
  });
  post('ready');
})();
