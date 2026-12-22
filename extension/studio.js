// Local tiled inference. The PNG export contains only the finished picture.
window.openImageStudio=function(state){
  const $=id=>document.getElementById(id);
  if($('imageFile'))return;
  $('studio').innerHTML=`
    <article>
      <div class="topline"><h2>Image processing</h2><small>Offline · PNG export</small></div>
      <div class="toolbar">
        <button id="chooseImage">Open image</button>
        <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden id="imageFile">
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
      <p class="note">The divider only affects the preview. Test weights apply to their matching model only. They leave video playback unchanged.</p>
    </article>`;
  const model=$('imageModel'),scale=$('imageScale'),canvas=$('picture'),box=$('viewport'),wipe=$('wipe');
  const report=text=>$('imageStatus').textContent=text;
  const live=state?.residual;
  const info={efficient:'Spatial resampling and edge cleanup without a neural network.',balanced:'FSRCNNX 8-channel reconstruction.',
    max:'FSRCNNX 16-channel reconstruction. Still images use spatial detail without temporal blending.',
    aggressive:'16-channel neural ensemble with context-based texture synthesis. At 3× and 4× it also runs a second neural stage. Inferred details can be inaccurate.'};
  model.value=info[state?.settings?.mode]?state.settings.mode:'aggressive';
  let source,filename,output,custom,cancelled=false,running=false,zoom=false;
  const progress=$('progress');
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const run=$('processImage');
  const help=()=>{$('imageHelp').textContent=info[model.value];};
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
  model.onchange=scale.onchange=reset;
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
      $('empty').hidden=true;canvas.hidden=false;run.disabled=false;$('zoom').disabled=false;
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
    link.download=filename.replace(/\.[^.]+$/,'')+'-'+model.value+'-'+scale.value+'x.png';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  },'image/png');
  run.onclick=async()=>{
    if(running){cancelled=true;return;}
    cancelled=false;running=true;run.textContent='Cancel';
    const controls=[model,scale,$('chooseImage'),$('weights')];
    controls.forEach(el=>el.disabled=true);
    reset();progress.hidden=false;progress.value=0;
    let engine,texture,error;
    try{
      const factor=Number(scale.value),level=FrameRefineEngine.levelFor(model.value,3);
      const w=source.width,h=source.height;
      if(Math.max(w,h)*factor>32767||w*h*factor*factor>90000000)throw Error('Output exceeds the canvas limit. Choose a smaller scale or crop the input.');
      const gpu=document.createElement('canvas');
      report('Preparing GPU…');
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
      running=false;progress.hidden=true;run.textContent='Upscale';
      if(cancelled)report('Cancelled');
    }
  };
};
