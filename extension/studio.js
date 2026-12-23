// Pictures and video files, processed on this PC. Nothing is saved before a place is chosen.
window.openImageStudio=function(state){
  const $=id=>document.getElementById(id);
  if($('imageFile')){$('studio').refresh();return;}
  $('studio').innerHTML=`
    <article>
      <div class="topline"><h2>Image &amp; video</h2><small>Works offline · saved only where you choose</small></div>
      <div class="toolbar">
        <button id="chooseImage">Open file</button>
        <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp,video/mp4,video/webm,video/quicktime,video/x-matroska,.mkv,.mov,.m4v" hidden id="imageFile">
        <label><span class="caption">Architecture<button class="info" type="button" id="aboutImage" aria-label="About this model">i</button></span><select id="imageArchitecture"><option value="transformer">Transformer</option><option value="lite">Transformer Lite</option><option value="cnn">CNN</option></select></label>
        <label id="imageModelBox">Model<select id="imageModel">
          <option value="efficient">Efficient</option><option value="balanced">Balanced</option>
          <option value="max">Quality</option><option value="aggressive">Aggressive</option>
        </select></label>
        <label>Scale<select id="imageScale"><option value="2">2×</option><option value="3">3×</option><option value="4">4×</option></select></label>
        <span class="end"><button id="pause" hidden>Pause</button>
        <button id="processImage" disabled class="primary">Upscale</button>
        <button id="saveImage" disabled>Save PNG</button>
        <button id="convert" hidden class="primary">Convert video</button></span>
      </div>
      <p class="help" id="imageHelp" hidden></p>
      <div class="links"><span id="imageStatus" role="status">Choose a picture or a video.</span></div>
      <progress id="progress" hidden></progress>
      <div id="viewport" class="viewport">
        <div id="empty" class="empty"><h2>Drop a picture or a video here</h2><p class="note">Compare the original and the result before you save anything.</p></div>
        <canvas tabindex="0" hidden id="picture" class="picture" aria-label="Comparison preview"></canvas>
      </div>
      <div class="actions" id="frameRow" hidden><small>Frame</small>
        <input aria-label="Frame to preview" type="range" min="0" max="1000" value="0" id="frameAt"><small id="frameTime"></small></div>
      <div class="actions"><small>Original</small>
        <input aria-label="Comparison divider" type="range" min="0" max="100" value="50" id="wipe" disabled>
        <small>Upscaled</small><button id="zoom" disabled>100%</button>
      </div>
      <p class="note" id="imageNote"></p>
      <div class="row" id="coresRow" hidden><span class="note" id="coresNote"></span><button id="coresGet">Download</button></div>
    </article>`;
  const cores=globalThis.FrameRefineAi;
  const model=$('imageModel'),scale=$('imageScale'),canvas=$('picture'),box=$('viewport'),wipe=$('wipe');
  const report=text=>$('imageStatus').textContent=text;
  const live=state?.residual;
  const info={efficient:'Spatial resampling and edge cleanup without a neural network.',balanced:'FSRCNNX 8-channel reconstruction.',
    max:'FSRCNNX 16-channel reconstruction. Still images use spatial detail without temporal blending.',
    aggressive:'16-channel neural ensemble with context-based texture synthesis. At 3× and 4× it also runs a second neural stage. Inferred details can be inaccurate.'};
  const architecture=$('imageArchitecture'),transformer=()=>architecture.value==='transformer',light=()=>architecture.value==='lite';
  const learned='Your own trained Transformer. It compares every area with its surroundings and stays faithful to the original. Best quality, and by far the slowest.';
  const quick=()=>movie?'The small model that also runs in live video. It uses the frames before, so the picture is calm. Much faster than the Transformer, made for long videos.':
    'The small model that also runs in live video. Much faster than the Transformer, which still gives the better picture.';
  let lite=null;
  // Only the CNN has modes.
  const chosen=()=>transformer() || light()?'max':model.value;
  const loaded={};
  model.value=info[state?.settings?.mode]?state.settings.mode:'max';
  let source,filename,output,movie,cancelled=false,running=false,converting=false,zoom=false;
  const progress=$('progress');
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  // Let the page breathe. Timers slow down to one a second in a hidden window.
  const lane=new MessageChannel(),turns=[];
  lane.port1.onmessage=()=>turns.shift()();
  const breathe=()=>new Promise(resolve=>{turns.push(resolve);lane.port2.postMessage(0);});
  const clock=s=>{s=Math.max(0,Math.round(s));const h=Math.floor(s/3600),m=Math.floor(s/60)%60;
    return h?h+' h '+m+' min':m?m+' min'+(m<10?' '+s%60+' s':''):s+' s';};
  const run=$('processImage');
  // How good the transformer is, and whether it is there.
  function describe(){
    const on=transformer(),found=loaded.max;
    $('imageModelBox').hidden=on || light();
    architecture.querySelector('[value=lite]').hidden=!lite;
    run.disabled=!running && (!source || on && !found?.head);
    run.textContent=running?'Cancel':movie?'Preview frame':'Upscale';
    $('saveImage').hidden=!!movie || running;
    $('convert').hidden=!movie || running;
    $('convert').disabled=on && !found?.head;
    run.classList.toggle('primary',!movie);
    $('pause').hidden=!converting;
    $('frameRow').hidden=!movie || converting;
    $('coresRow').hidden=!on || !cores?.card || cores.installed && !cores.problem;
    $('coresGet').hidden=!!cores?.installed;
    $('coresGet').disabled=cores?.percent!=null;
    $('coresNote').textContent=cores?.installed?'The AI cores are not used: '+cores.problem:cores?.percent!=null?'Downloading '+cores.percent+'%':
      cores?.problem || 'Your RTX card can do this faster on its AI cores. That needs NVIDIA\'s engine, 81 MB, downloaded once from pypi.org.';
    if(!on){$('imageNote').textContent='';return;}
    if(!found?.head){
      $('imageNote').textContent=found?.message || 'The Transformer is not trained yet. It appears here on its own once training has made a first version.';
      return;
    }
    const {hours,gain={},better,data}=found.head,gains=Object.values(gain);
    const mean=gains.reduce((a,b)=>a+b,0)/Math.max(1,gains.length);
    $('imageNote').textContent=[hours!=null?'Trained for '+hours+' hours':'',
      gains.length?(mean>=0?'+':'')+mean.toFixed(2)+' dB against the CNN on pictures it has never seen':'',
      better?'':'Not better than the CNN yet',data?'Data: '+data:''].filter(Boolean).join(' · ');
  }
  // Training replaces these files, so look again whenever the tab opens.
  async function find(name){
    try{
      const answer=await fetch('https://models.framerefine.local/'+name+'.frt',{cache:'no-store'});
      if(!answer.ok)throw 0;
      loaded[name]=FrameRefineTransformer.parse(await answer.arrayBuffer());
    }catch(e){loaded[name]=e instanceof Error && !(e instanceof TypeError)?e:null;}
  }
  cores?.onchange(describe);
  $('coresGet').onclick=()=>cores.install().catch(()=>{});
  $('studio').refresh=async()=>{
    cores?.ask();
    await find('max');
    lite??=await FrameRefineEngine.lite();
    // Without a trained model there is nothing to choose.
    if(!source && !loaded.max?.head)architecture.value='cnn';
    describe();
  };
  const help=()=>{$('imageHelp').textContent=transformer()?learned:light()?quick():info[model.value];describe();};
  $('aboutImage').onclick=()=>{$('imageHelp').hidden=!$('imageHelp').hidden;help();};
  help();
  function layout(){
    if(!source)return;
    const im=output||source;
    const fit=zoom?1:Math.min(box.clientWidth/im.width,box.clientHeight/im.height);
    canvas.style.width=Math.floor(im.width*fit)+'px';canvas.style.height=Math.floor(im.height*fit)+'px';
    canvas.classList.toggle('actual',zoom);
  }
  new ResizeObserver(layout).observe(box);
  function draw(){
    if(!source)return;
    const im=output||source;
    if(canvas.width!==im.width||canvas.height!==im.height){canvas.width=im.width;canvas.height=im.height;}
    const ctx=canvas.getContext('2d'),w=canvas.width,h=canvas.height,cut=output?Math.round(w*wipe.value/100):w;
    ctx.clearRect(0,0,w,h);
    if(cut>0)ctx.drawImage(source,0,0,w,h);
    if(cut<w){
      ctx.clearRect(cut,0,w-cut,h);
      ctx.drawImage(output,cut,0,w-cut,h,cut,0,w-cut,h);
      if(cut){ctx.fillStyle='#c7bdff';ctx.fillRect(cut,0,Math.max(1,Math.round(w/box.clientWidth*1.5)),h);}
    }
    layout();
  }
  const about=()=>filename+' · '+source.width+' × '+source.height+(movie?' · '+Math.round(movie.fps*100)/100+' FPS · '+clock(movie.duration):'');
  function reset(){
    output=null;wipe.disabled=$('saveImage').disabled=true;
    if(source){draw();report(about());}
    help();
  }
  architecture.onchange=model.onchange=scale.onchange=reset;
  $('chooseImage').onclick=()=>$('imageFile').click();
  $('imageFile').onchange=e=>load(e.target.files[0]);
  async function load(file){
    if(!file||running)return;
    try{
      if(/^image\/(png|jpeg|webp|bmp)$/.test(file.type)){
        const image=await createImageBitmap(file);
        close();source=image;
      }else if(/^video\//.test(file.type) || /\.(mp4|m4v|mov|mkv|webm)$/i.test(file.name)){
        report('Reading the video…');
        const next=await openMovie(file);
        close();movie=next;source=next.first;$('frameAt').value=0;$('frameTime').textContent=clock(0);
      }else throw Error('Choose a PNG, JPEG, WebP or BMP picture, or an MP4, MOV, MKV or WebM video.');
      filename=file.name;
      $('empty').hidden=true;canvas.hidden=false;$('zoom').disabled=false;
      reset();
    }catch(e){report(e.message || 'This file cannot be opened.');}
  }
  function close(){source?.close();movie?.input.dispose();source=movie=null;}
  async function openMovie(file){
    const M=Mediabunny,input=new M.Input({source:new M.BlobSource(file),formats:M.ALL_FORMATS});
    try{
      const track=await input.getPrimaryVideoTrack().catch(()=>null);
      if(!track)throw Error('No video was found in this file.');
      if(await track.hasHighDynamicRange())throw Error('HDR videos cannot be converted yet. Choose an SDR video.');
      if(!await track.canDecode())throw Error('Windows cannot play the format of this video ('+(track.codec||'unknown')+').');
      const start=await track.getFirstTimestamp(),duration=await input.computeDuration()-start;
      const fps=(await track.computePacketStats(100)).averagePacketRate;
      const sink=new M.CanvasSink(track),grab=async t=>createImageBitmap((await sink.getCanvas(start+t)).canvas);
      return {file,input,track,duration,fps,grab,first:await grab(0)};
    }catch(e){input.dispose();throw e;}
  }
  let seeking=0;
  $('frameAt').oninput=async()=>{
    const t=$('frameAt').value/1000*Math.max(0,movie.duration-1/movie.fps),own=++seeking,from=movie;
    $('frameTime').textContent=clock(t);
    try{
      const next=await from.grab(t);
      if(own!==seeking || from!==movie || running)return next.close();
      source.close();source=next;reset();
    }catch{}
  };
  box.ondragover=e=>{e.preventDefault();box.classList.add('drag');};
  box.ondragleave=()=>box.classList.remove('drag');
  box.ondrop=e=>{e.preventDefault();box.classList.remove('drag');load(e.dataTransfer.files[0]);};
  wipe.oninput=draw;
  const slide=e=>{
    if(!output)return;
    const b=canvas.getBoundingClientRect();wipe.value=100*(e.clientX-b.left)/b.width;draw();
  };
  canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId);slide(e);};
  canvas.onpointermove=e=>{if(canvas.hasPointerCapture(e.pointerId))slide(e);};
  $('zoom').onclick=()=>{zoom=!zoom;$('zoom').textContent=zoom?'Fit':'100%';layout();};
  $('saveImage').onclick=()=>output.toBlob(blob=>{
    if(!blob){report('PNG export failed.');return;}
    const link=document.createElement('a');
    link.href=URL.createObjectURL(blob);
    link.download=filename.replace(/\.[^.]+$/,'')+'-'+(transformer()?'transformer':light()?'transformer-lite':model.value)+'-'+scale.value+'x.png';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  },'image/png');
  const surface=(w,h)=>{
    const canvas=document.createElement('canvas');
    canvas.width=w;canvas.height=h;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    if(!ctx)throw Error('Unable to allocate the output image.');
    return [canvas,ctx];
  };
  // Go on without them. The picture is the same, it only takes longer.
  const withoutCores=e=>{cores.problem=e.message;console.warn('AI cores',e.message);describe();};
  // Starting the transformer takes a while, so keep it for the next picture.
  let kept;
  // null when the AI cores do it.
  async function neuralTransformer(w,h,passes){
    if(cores?.usable){
      try{await cores.prepare(w,h,passes,!movie);return null;}
      catch(e){withoutCores(e);}
    }
    const {head}=loaded.max,key=[head.date,head.hours,head.steps].join();
    if(kept && (kept.key!==key || kept.net.error)){kept.net.destroy();kept=null;}
    kept??={key,net:await FrameRefineTransformer.create(loaded.max)};
    return kept.net;
  }
  // Doubles the picture, twice for 3x and 4x. null when cancelled. The canvas
  // has width x height and belongs to the caller until the next picture.
  async function withTransformer(engine,source,width,height,step){
    const {width:w,height:h}=source,passes=width<=w*2?1:2;
    // Transparent pixels would bring their hidden color into the edges.
    const flat=new OffscreenCanvas(w,h),ctx=flat.getContext('2d',{alpha:false,willReadFrequently:!!cores?.usable});
    ctx.fillStyle='#808080';ctx.fillRect(0,0,w,h);ctx.drawImage(source,0,0);
    if(cores?.usable){
      try{
        const k=2*passes,bytes=await cores.enlarge(ctx.getImageData(0,0,w,h).data,w,h,passes,!movie,(done,total)=>step?.(done-1,total,0,1));
        if(!bytes || cancelled)return null;
        const large=new OffscreenCanvas(k*w,k*h);
        large.getContext('2d',{alpha:false}).putImageData(new ImageData(bytes,k*w,k*h),0,0);
        if(k*w===width && k*h===height)return large;
        const result=new OffscreenCanvas(width,height),to=result.getContext('2d',{alpha:false});
        to.imageSmoothingQuality='high';to.drawImage(large,0,0,width,height);
        return result;
      }catch(e){
        withoutCores(e);
        if(cancelled)return null;
      }
    }
    engine??=await neuralTransformer(w,h,passes);
    let picture=engine.texture(w,h);
    engine.device.queue.copyExternalImageToTexture({source:flat},{texture:picture},[w,h]);
    for(let pass=0;pass<passes;pass++){
      const larger=await engine.double(picture,async(done,total)=>{
        step?.(done,total,pass,passes);
        await breathe();
        return !cancelled;
      }).finally(()=>picture.destroy());
      if(!larger)return null;
      picture=larger;
    }
    const shown=engine.show(picture);
    if(shown.width===width && shown.height===height)return shown;
    const result=new OffscreenCanvas(width,height),to=result.getContext('2d',{alpha:false});
    to.imageSmoothingQuality='high';
    to.drawImage(shown,0,0,width,height);
    return result;
  }
  const tiles=(done,total,pass,passes)=>{
    progress.max=total*passes;progress.value=done+pass*total;
    report('Processing tile '+(done+1)+' / '+total+(passes>1?' · pass '+(pass+1)+' of 2':''));
  };
  async function neural(engine,level,failed){
    if(!level)return;
    const width=level===1?8:16;
    engine.prepareModel(width);
    while(engine.networks[width].status==='compiling'&&!cancelled&&!failed())await wait(30);
    if(!cancelled && engine.networks[width].status!=='ready')throw Error('Neural model unavailable.');
  }
  // Transformer Lite in the live engine, with all the time it needs.
  async function neuralLite(engine,w,h){
    engine.liteModel=lite;
    await engine.prepareLite(w,h,false);
  }
  // A picture of any size at 2x with Transformer Lite, in tiles. The model works
  // on squares of four pixels, so every tile starts on one.
  async function liteTwice(engine,gpu,picture,note,failed){
    const w=picture.width,h=picture.height,W=Math.ceil(w/4)*4,H=Math.ceil(h/4)*4,span=960,pad=48;
    const flat=new OffscreenCanvas(W,H),x=flat.getContext('2d',{alpha:false});
    // The last pixels again, where the picture ends inside a square.
    if(W>w)x.drawImage(picture,w-1,0,1,h,w,0,W-w,h);
    if(H>h)x.drawImage(picture,0,h-1,w,1,0,h,w,H-h);
    if(W>w && H>h)x.drawImage(picture,w-1,h-1,1,1,w,h,W-w,H-h);
    x.drawImage(picture,0,0);
    const tw=Math.min(W,span+2*pad),th=Math.min(H,span+2*pad),nx=Math.ceil(W/span),ny=Math.ceil(H/span),d=engine.device;
    await neuralLite(engine,tw,th);
    const made=new OffscreenCanvas(2*w,2*h),to=made.getContext('2d',{alpha:false});
    const texture=d.createTexture({size:[tw,th],format:'rgba8unorm',
      usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT}),player={view:texture.createView()};
    try{
      for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
        if(cancelled)return null;
        const px=i*span,py=j*span,sx=Math.max(0,Math.min(W-tw,px-pad)),sy=Math.max(0,Math.min(H-th,py-pad));
        d.queue.copyExternalImageToTexture({source:flat,origin:[sx,sy]},{texture},[tw,th]);
        engine.resetHistory();
        engine.process({videoWidth:tw,videoHeight:th},{level:3,player,ow:2*tw,oh:2*th,upscale:true,interval:40,rate:1,compare:false,lite:'file'});
        engine.flush();
        const cw=2*Math.min(span,W-px),ch=2*Math.min(span,H-py);
        to.drawImage(gpu,2*(px-sx),2*(py-sy),cw,ch,2*px,2*py,cw,ch);
        await d.queue.onSubmittedWorkDone();
        if(failed())throw Error(failed());
        note(j*nx+i+1,nx*ny);
        await breathe();
      }
      return made;
    }finally{texture.destroy();}
  }
  const pace=()=>light()?{lite:'file'}:{};
  $('pause').onclick=()=>{
    if(gate){gate();gate=null;$('pause').textContent='Pause';}
    else{let open;hold=new Promise(resolve=>open=resolve);gate=open;$('pause').textContent='Continue';report('Paused');}
  };
  let gate=null,hold=null;
  const working=on=>window.chrome?.webview?.postMessage({type:'working',value:on});
  $('convert').onclick=async()=>{
    if(running || !movie)return;
    const M=Mediabunny,factor=Number(scale.value),w=await movie.track.getDisplayWidth(),h=await movie.track.getDisplayHeight();
    // Video needs even sizes.
    const ow=Math.floor(w*factor/2)*2,oh=Math.floor(h*factor/2)*2,learnt=transformer(),level=FrameRefineEngine.levelFor(chosen(),3);
    const bitrate=Math.round(Math.min(150e6,Math.max(6e6,ow*oh*movie.fps*.1)));
    let handle;
    try{
      handle=await showSaveFilePicker({id:'framerefine-video',startIn:'videos',suggestedName:movie.file.name.replace(/\.[^.]+$/,'')+'-'+factor+'x.mp4',
        types:[{description:'MP4 video',accept:{'video/mp4':['.mp4']}}]});
    }catch(e){if(e.name!=='AbortError')report(e.message);return;}
    cancelled=false;running=converting=true;gate=hold=null;$('pause').textContent='Pause';
    const controls=[architecture,model,scale,$('chooseImage'),$('frameAt')];
    controls.forEach(el=>el.disabled=true);
    describe();progress.hidden=false;progress.max=1;progress.value=0;report('Preparing…');working(true);
    let engine,texture,error,conversion,writer,input,saved=false;
    try{
      const codec=await M.getFirstEncodableVideoCodec(ow*oh<=4096*2304?['avc','hevc','av1','vp9']:['hevc','av1','vp9'],{width:ow,height:oh,quality:new M.Quality(bitrate)});
      if(!codec)throw Error('This PC cannot write a video of '+ow+' × '+oh+'. Choose a smaller scale.');
      const gpu=document.createElement('canvas'),lost=()=>error;
      if(learnt)engine=await neuralTransformer(w,h,factor>2?2:1);
      else{
        engine=await FrameRefineEngine.create(gpu,false,reason=>error=reason);
        const limit=engine.device.limits.maxTextureDimension2D;
        if(Math.max(ow,oh)>limit)throw Error('The graphics card cannot make pictures larger than '+limit+' pixels. Choose a smaller scale.');
        if(light())await neuralLite(engine,w,h);
        else await neural(engine,level,lost);
        texture=engine.device.createTexture({size:[w,h],format:'rgba8unorm',
          usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});
      }
      if(cancelled)return;
      const [flat,ctx]=surface(w,h),player=texture && {view:texture.createView()};
      const total=Math.max(1,Math.round(movie.duration*movie.fps));
      let done=0,spent=0;
      input=new M.Input({source:new M.BlobSource(movie.file),formats:M.ALL_FORMATS});
      // Only a finished video is put into the file. Until then it can be thrown away.
      writer=await handle.createWritable();
      const output=new M.Output({format:new M.Mp4OutputFormat({fastStart:false}),target:new M.StreamTarget(new WritableStream({write:part=>writer.write(part)}),{chunked:true})});
      conversion=await M.Conversion.init({input,output,showWarnings:false,
        video:{codec,bitrate,forceTranscode:true,alpha:'discard',processedWidth:ow,processedHeight:oh,allowRotationMetadata:false,process:async sample=>{
          if(hold){await hold;hold=null;}
          if(cancelled)return null;
          if(error)throw Error(error);
          const began=performance.now(),{timestamp,duration}=sample;
          ctx.clearRect(0,0,w,h);sample.draw(ctx,0,0,w,h);
          let made;
          if(learnt)made=await withTransformer(engine,flat,ow,oh);
          else{
            engine.device.queue.copyExternalImageToTexture({source:flat},{texture},[w,h]);
            engine.process({videoWidth:w,videoHeight:h},{level,effort:2,player,ow,oh,upscale:true,interval:40,rate:1,compare:false,...pace()});
            engine.flush();
            made=gpu;
          }
          if(!made)return null;
          // Copy at once. The picture of a GPU canvas is gone after this turn.
          const frame=new VideoFrame(made,{timestamp:Math.round(timestamp*1e6),duration:Math.round(duration*1e6),alpha:'discard'});
          await engine?.device.queue.onSubmittedWorkDone();
          spent+=performance.now()-began;done++;
          progress.value=done/total;
          if(!hold)report('Frame '+done+' of about '+total+' · '+(1000*done/spent).toFixed(1)+' FPS'+(done>4?' · '+clock(spent/done*Math.max(0,total-done)/1000)+' left':''));
          return new M.VideoSample(frame);
        }}});
      const dropped=conversion.discardedTracks.filter(t=>t.track.type==='audio' || t.track.isAudioTrack?.());
      if(!conversion.isValid)throw Error('This video cannot be converted.');
      await conversion.execute();
      if(cancelled)return;
      await writer.close();
      saved=true;progress.value=1;
      report('Saved '+handle.name+' · '+ow+' × '+oh+' · '+done+' frames in '+clock(spent/1000)+(dropped.length?' · the sound could not be copied':''));
    }catch(e){if(!cancelled)report(e.message||'Converting failed.');}
    finally{
      // An unfinished file is thrown away.
      if(!saved){
        await conversion?.cancel?.().catch(()=>{});
        await writer?.abort?.().catch(()=>{});
        // Windows made an empty file when the place was chosen.
        try{if(!(await handle.getFile()).size)await handle.remove();}catch{}
      }
      input?.dispose();texture?.destroy();if(!learnt)engine?.destroy();working(false);
      controls.forEach(el=>el.disabled=false);
      running=converting=false;progress.hidden=true;describe();
      if(cancelled)report('Cancelled. Nothing was saved.');
    }
  };
  run.onclick=async()=>{
    if(running){cancelled=true;cores?.stop();gate?.();gate=null;return;}
    cancelled=false;running=true;describe();
    const controls=[architecture,model,scale,$('chooseImage'),$('frameAt')];
    controls.forEach(el=>el.disabled=true);
    reset();progress.hidden=false;progress.value=0;
    let engine,texture,error;
    try{
      const factor=Number(scale.value),level=FrameRefineEngine.levelFor(chosen(),3);
      const w=source.width,h=source.height,peak=(transformer() || light() && !movie) && factor===3?4:factor;
      if(Math.max(w,h)*peak>32767||w*h*peak*peak>90000000)throw Error('Output exceeds the canvas limit. Choose a smaller scale or crop the input.');
      const gpu=document.createElement('canvas');
      report('Preparing GPU…');
      if(transformer()){
        const net=await neuralTransformer(w,h,factor>2?2:1);
        if(cancelled)return;
        const began=performance.now(),made=await withTransformer(net,source,w*factor,h*factor,tiles);
        if(!made || cancelled)return;
        const [result,ctx]=surface(w*factor,h*factor);
        ctx.drawImage(made,0,0);
        ctx.globalCompositeOperation='destination-in';
        ctx.drawImage(source,0,0,result.width,result.height);
        ctx.globalCompositeOperation='source-over';
        output=result;wipe.disabled=$('saveImage').disabled=false;draw();
        const seconds=(performance.now()-began)/1000;
        report(w+' × '+h+' → '+result.width+' × '+result.height+' · Transformer'+(cores?.usable?' on the AI cores, '+cores.kind:'')+' · '+seconds.toFixed(seconds<10?2:0)+' s'+(movie?' · the whole video takes about '+clock(seconds*movie.duration*movie.fps):''));
        return;
      }
      engine=await FrameRefineEngine.create(gpu,false,reason=>error=reason);
      if(light() && !movie){
        const passes=factor>2?2:1,began=performance.now();
        let made=source;
        for(let k=0;k<passes;k++){
          made=await liteTwice(engine,gpu,made,(done,all)=>{progress.max=all;progress.value=done;
            report('Processing tile '+done+' / '+all+(passes>1?' · pass '+(k+1)+' of 2':''));},()=>error);
          if(!made || cancelled)return;
        }
        const [result,ctx]=surface(w*factor,h*factor);
        ctx.imageSmoothingQuality='high';
        ctx.drawImage(made,0,0,result.width,result.height);
        ctx.globalCompositeOperation='destination-in';
        ctx.drawImage(source,0,0,result.width,result.height);
        ctx.globalCompositeOperation='source-over';
        output=result;wipe.disabled=$('saveImage').disabled=false;draw();
        const seconds=(performance.now()-began)/1000;
        report(w+' × '+h+' → '+result.width+' × '+result.height+' · Transformer Lite · '+seconds.toFixed(seconds<10?2:0)+' s');
        return;
      }
      if(light()){
        await neuralLite(engine,w,h);
        if(cancelled)return;
        texture=engine.device.createTexture({size:[w,h],format:'rgba8unorm',
          usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});
        engine.device.queue.copyExternalImageToTexture({source},{texture},[w,h]);
        const [result,ctx]=surface(w*factor,h*factor),began=performance.now();
        engine.process({videoWidth:w,videoHeight:h},{level,player:{view:texture.createView()},ow:w*factor,oh:h*factor,upscale:true,interval:40,rate:1,compare:false,lite:'file'});
        engine.flush();
        ctx.drawImage(gpu,0,0);
        await engine.device.queue.onSubmittedWorkDone();
        if(error)throw Error(error);
        output=result;wipe.disabled=false;draw();
        const spent=performance.now()-began;
        report(w+' × '+h+' → '+result.width+' × '+result.height+' · Transformer Lite'+(movie?' · the whole video takes about '+clock(spent/1000*movie.duration*movie.fps):''));
        return;
      }
      await neural(engine,level,()=>error);
      if(cancelled)return;
      if(level===3 && live)await engine.setResidual(live);
      const result=document.createElement('canvas');
      result.width=w*factor;result.height=h*factor;
      const ctx=result.getContext('2d');
      if(!ctx)throw Error('Unable to allocate the output image.');
      // Extend each tile into its neighbors. Keep a fixed convolution grid and
      // discard padding before stitching, including the 4x cascade border.
      const span=320,pad=32,nx=Math.ceil(w/span),ny=Math.ceil(h/span);
      const tw=Math.min(w,span+2*pad),th=Math.min(h,span+2*pad);
      const d=engine.device;
      texture=d.createTexture({size:[tw,th],format:'rgba8unorm',
        usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});
      const player={view:texture.createView()};
      progress.max=nx*ny;
      for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
        if(cancelled)return;
        if(error)throw Error(error);
        const x=i*span,y=j*span,sx=Math.max(0,Math.min(w-tw,x-pad)),sy=Math.max(0,Math.min(h-th,y-pad));
        d.queue.copyExternalImageToTexture({source,origin:[sx,sy]},{texture},[tw,th]);
        engine.resetHistory();
        engine.process({videoWidth:tw,videoHeight:th},{level,effort:2,player,ow:tw*factor,oh:th*factor,upscale:true,interval:40,rate:1,compare:false});
        const cw=Math.min(span,w-x)*factor,ch=Math.min(span,h-y)*factor;
        ctx.drawImage(gpu,(x-sx)*factor,(y-sy)*factor,cw,ch,x*factor,y*factor,cw,ch);
        await d.queue.onSubmittedWorkDone();
        progress.value++;
        report('Processing tile '+progress.value+' / '+progress.max);
        if(i%3===0)await breathe();
      }
      if(error)throw Error(error);
      if(cancelled)return;
      ctx.globalCompositeOperation='destination-in';
      ctx.drawImage(source,0,0,result.width,result.height);
      output=result;wipe.disabled=$('saveImage').disabled=false;draw();
      report(w+' × '+h+' → '+result.width+' × '+result.height+' · '+engine.modelName);
    }catch(e){report(e.message||'Processing failed.');}
    finally{
      texture?.destroy();engine?.destroy();
      controls.forEach(el=>el.disabled=false);
      running=false;progress.hidden=true;describe();
      if(cancelled)report('Cancelled');
    }
  };
  $('studio').refresh();
};
