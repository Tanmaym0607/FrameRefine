// Local tiled inference. The PNG export contains only the finished picture.
window.openImageStudio=function(state){
  const $=id=>document.getElementById(id);
  if($('imageFile')){$('studio').refresh();return;}
  $('studio').innerHTML=`
    <article>
      <div class="topline"><h2>Image processing</h2><small>Offline · PNG export</small></div>
      <div class="toolbar">
        <button id="chooseImage">Open image</button>
        <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden id="imageFile">
        <label>Architecture<select id="imageArchitecture"><option value="cnn">CNN</option><option value="transformer">Transformer</option></select></label>
        <label>Model<select id="imageModel">
          <option value="efficient">Efficient</option><option value="balanced">Balanced</option>
          <option value="max">Max Quality</option><option value="aggressive">Aggressive</option>
        </select></label>
        <button class="info" id="aboutImage" aria-label="About image model">i</button>
        <label>Scale<select id="imageScale"><option value="2">2×</option><option value="3">3×</option><option value="4">4×</option></select></label>
        <button id="processImage" disabled class="primary">Upscale</button>
        <button id="saveImage" disabled>Save PNG</button>
      </div>
      <p class="help" id="imageHelp" hidden></p>
      <div class="links"><span id="imageStatus" role="status">Choose a PNG, JPEG, WebP or BMP image.</span>
        <button id="weights">Load test weights</button>
        <input type="file" hidden id="weightFile" accept=".json">
      </div>
      <progress id="progress" hidden></progress>
      <div id="viewport" class="viewport">
        <div id="empty" class="empty"><h2>Drop an image here</h2><p class="note">Compare the original and the processed image at the same scale.</p></div>
        <canvas tabindex="0" hidden id="picture" class="picture" aria-label="Comparison preview"></canvas>
      </div>
      <div class="actions"><small>Original</small>
        <input aria-label="Comparison divider" type="range" min="0" max="100" value="50" id="wipe" disabled>
        <small>Upscaled</small><button id="zoom" disabled>100%</button>
      </div>
      <p class="note" id="imageNote">The divider only affects the preview. Test weights apply to their matching model only. They leave video playback unchanged.</p>
    </article>`;
  const model=$('imageModel'),scale=$('imageScale'),canvas=$('picture'),box=$('viewport'),wipe=$('wipe');
  const report=text=>$('imageStatus').textContent=text;
  const live=state?.residual;
  const info={efficient:'Spatial resampling and edge cleanup without a neural network.',balanced:'FSRCNNX 8-channel reconstruction.',
    max:'FSRCNNX 16-channel reconstruction. Still images use spatial detail without temporal blending.',
    aggressive:'16-channel neural ensemble with context-based texture synthesis. At 3× and 4× it also runs a second neural stage. Inferred details can be inaccurate.'};
  const architecture=$('imageArchitecture'),transformer=()=>architecture.value==='transformer';
  const names={efficient:'Efficient',balanced:'Balanced',max:'Max Quality',aggressive:'Aggressive'};
  const learned={
    efficient:'Smallest transformer. Stays faithful to the picture.',
    balanced:'Compares every area with its surroundings and with similar patterns further away. Stays faithful to the picture.',
    max:'Largest faithful transformer. Slowest.',
    aggressive:'Rebuilds missing detail as a plausible guess. Faces and small text can come out wrong.'};
  const footer=$('imageNote').textContent,loaded={};
  architecture.value=state?.settings?.architecture==='transformer'?'transformer':'cnn';
  model.value=info[state?.settings?.mode]?state.settings.mode:'aggressive';
  let source,filename,output,custom,cancelled=false,running=false,zoom=false;
  const progress=$('progress');
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const run=$('processImage');
  // Which transformers are trained, and how good they are.
  function describe(){
    const on=transformer(),found=loaded[model.value];
    for(const option of model.options)
      option.textContent=names[option.value]+(on && !loaded[option.value]?.head?' · not trained yet':'');
    $('weights').hidden=on;
    run.disabled=!running && (!source || on && !found?.head);
    if(!on){$('imageNote').textContent=footer;return;}
    if(!found?.head){
      $('imageNote').textContent=found?.message || 'This model is not trained yet. It appears here on its own once training has made a first version.';
      return;
    }
    const {hours,gain={},better,data}=found.head,gains=Object.values(gain);
    const mean=gains.reduce((a,b)=>a+b,0)/Math.max(1,gains.length);
    $('imageNote').textContent=[hours!=null?'Trained for '+hours+' hours':'',
      gains.length?(mean>=0?'+':'')+mean.toFixed(2)+' dB against the CNN on pictures it has never seen':'',
      better||model.value==='aggressive'?'':'Not better than the CNN yet',data?'Data: '+data:''].filter(Boolean).join(' · ');
  }
  // Training replaces these files, so look again whenever the tab opens.
  async function find(name){
    try{
      const answer=await fetch('https://models.framerefine.local/'+name+'.frt',{cache:'no-store'});
      if(!answer.ok)throw 0;
      loaded[name]=FrameRefineTransformer.parse(await answer.arrayBuffer());
    }catch(e){loaded[name]=e instanceof Error && !(e instanceof TypeError)?e:null;}
  }
  $('studio').refresh=async()=>{await Promise.all(Object.keys(names).map(find));describe();};
  const help=()=>{$('imageHelp').textContent=(transformer()?learned:info)[model.value];describe();};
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
  function reset(){
    output=null;wipe.disabled=$('saveImage').disabled=true;
    if(source){draw();report(filename+' · '+source.width+' × '+source.height);}
    help();
  }
  architecture.onchange=model.onchange=scale.onchange=reset;
  $('chooseImage').onclick=()=>$('imageFile').click();
  $('imageFile').onchange=e=>load(e.target.files[0]);
  $('weights').onclick=()=>{
    if(custom){custom=null;$('weights').textContent='Load test weights';reset();return;}
    $('weightFile').click();
  };
  $('weightFile').onchange=async e=>{
    const file=e.target.files[0];if(!file)return;
    try{
      if(file.size>8192)throw Error();
      const payload=JSON.parse(await file.text());
      if(typeof payload.data!=='string'||!/^[a-f0-9]{64}$/.test(payload.sha256))throw Error();
      const selected=payload.mode||'aggressive';if(!Object.hasOwn(info,selected))throw Error();
      model.value=selected;custom=payload;$('weights').textContent='Remove '+selected+' weights';reset();report('Test weights selected · verified when processing');
    }catch{report('Choose a FrameRefine candidate-model.json file.');}
    e.target.value='';
  };
  async function load(file){
    if(!file||running)return;
    try{
      if(!/^image\/(png|jpeg|webp|bmp)$/.test(file.type))throw Error('Choose a supported image.');
      const image=await createImageBitmap(file);
      source?.close();source=image;filename=file.name;
      $('empty').hidden=true;canvas.hidden=false;$('zoom').disabled=false;
      reset();
    }catch(e){report(e.message);}
  }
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
    link.download=filename.replace(/\.[^.]+$/,'')+'-'+(transformer()?'transformer-':'')+model.value+'-'+scale.value+'x.png';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  },'image/png');
  const surface=(w,h)=>{
    const canvas=document.createElement('canvas');
    canvas.width=w;canvas.height=h;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    if(!ctx)throw Error('Unable to allocate the output image.');
    return [canvas,ctx];
  };
  // Doubles the picture tile by tile, twice for 3x and 4x. null when cancelled.
  async function withTransformer(factor){
    const engine=await FrameRefineTransformer.create(loaded[model.value]);
    try{
      let picture=source;
      const passes=factor===2?1:2;
      for(let pass=0;pass<passes;pass++){
        const w=picture.width,h=picture.height,[small,from]=surface(w,h);
        // Transparent pixels would bring their hidden color into the edges.
        if(!pass){from.fillStyle='#808080';from.fillRect(0,0,w,h);}
        from.drawImage(picture,0,0);
        const pixels=from.getImageData(0,0,w,h).data;
        const [large,to]=surface(w*2,h*2);
        const finished=await engine.double(pixels,w,h,(bytes,size,edge,x,y,cw,ch)=>
          to.putImageData(new ImageData(bytes,size,size),x-edge,y-edge,edge,edge,cw,ch),async(done,total)=>{
          progress.max=total*passes;progress.value=done+pass*total;
          report('Processing tile '+(done+1)+' / '+total+(passes>1?' · pass '+(pass+1)+' of 2':''));
          await wait(0);
          return !cancelled;
        });
        small.width=0;
        if(!finished)return null;
        picture=large;
      }
      if(factor!==3)return picture;
      const [result,ctx]=surface(source.width*3,source.height*3);
      ctx.imageSmoothingQuality='high';
      ctx.drawImage(picture,0,0,result.width,result.height);
      return result;
    }finally{engine.destroy();}
  }
  run.onclick=async()=>{
    if(running){cancelled=true;return;}
    cancelled=false;running=true;run.textContent='Cancel';
    const controls=[architecture,model,scale,$('chooseImage'),$('weights')];
    controls.forEach(el=>el.disabled=true);
    reset();progress.hidden=false;progress.value=0;
    let engine,texture,error;
    try{
      const factor=Number(scale.value),level=FrameRefineEngine.levelFor(model.value,3);
      const w=source.width,h=source.height,peak=transformer() && factor===3?4:factor;
      if(Math.max(w,h)*peak>32767||w*h*peak*peak>90000000)throw Error('Output exceeds the canvas limit. Choose a smaller scale or crop the input.');
      const gpu=document.createElement('canvas');
      report('Preparing GPU…');
      if(transformer()){
        const result=await withTransformer(factor);
        if(!result || cancelled)return;
        const ctx=result.getContext('2d');
        ctx.globalCompositeOperation='destination-in';
        ctx.drawImage(source,0,0,result.width,result.height);
        ctx.globalCompositeOperation='source-over';
        output=result;wipe.disabled=$('saveImage').disabled=false;draw();
        report(w+' × '+h+' → '+result.width+' × '+result.height+' · Transformer '+names[model.value]);
        return;
      }
      engine=await FrameRefineEngine.create(gpu,false,reason=>error=reason);
      if(level){
        const width=level===1?8:16;
        engine.prepareModel(width);
        while(engine.networks[width].status==='compiling'&&!cancelled&&!error)await wait(30);
        if(cancelled)return;
        if(engine.networks[width].status!=='ready')throw Error('Neural model unavailable.');
      }
      const trial=!!custom && (custom.mode||'aggressive')===model.value;
      if(trial || (level===3 && live)){
        await engine.setResidual(trial?custom:live);
        if(!engine.refiner)throw Error('Weights failed verification. Remove test weights and try again.');
      }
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
        engine.process({videoWidth:tw,videoHeight:th},{level,effort:2,player,ow:tw*factor,oh:th*factor,upscale:true,trial:!!trial,interval:40,rate:1,compare:false});
        const cw=Math.min(span,w-x)*factor,ch=Math.min(span,h-y)*factor;
        ctx.drawImage(gpu,(x-sx)*factor,(y-sy)*factor,cw,ch,x*factor,y*factor,cw,ch);
        await d.queue.onSubmittedWorkDone();
        progress.value++;
        report('Processing tile '+progress.value+' / '+progress.max);
        if(i%3===0)await wait(0);
      }
      if(error)throw Error(error);
      if(cancelled)return;
      ctx.globalCompositeOperation='destination-in';
      ctx.drawImage(source,0,0,result.width,result.height);
      output=result;wipe.disabled=$('saveImage').disabled=false;draw();
      report(w+' × '+h+' → '+result.width+' × '+result.height+' · '+engine.modelName+(trial?' · test weights':''));
    }catch(e){report(e.message||'Processing failed.');}
    finally{
      texture?.destroy();engine?.destroy();
      controls.forEach(el=>el.disabled=false);
      running=false;progress.hidden=true;run.textContent='Upscale';describe();
      if(cancelled)report('Cancelled');
    }
  };
  $('studio').refresh();
};
