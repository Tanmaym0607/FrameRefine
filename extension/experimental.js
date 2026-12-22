// Experimental image upscaling: the new transformer next to the existing CNN.
// The Image processing tab and the video renderer do not use this file.
window.openExperimental=function(state){
  const page=document.getElementById('experimental');
  if(page.firstChild){page.refresh();return;}
  page.innerHTML=`
    <article>
      <div class="topline"><h2>Experimental</h2><small>Offline · still images · PNG export</small></div>
      <div class="toolbar">
        <button data-id="choose">Open image</button>
        <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp" hidden data-id="file">
        <label>Architecture<select data-id="architecture"><option value="transformer">Transformer</option><option value="cnn">CNN</option></select></label>
        <label>Model<select data-id="model">
          <option value="efficient">Efficient</option><option value="balanced">Balanced</option>
          <option value="max">Max Quality</option><option value="aggressive">Aggressive</option>
        </select></label>
        <label>Scale<select data-id="scale"><option value="2">2×</option><option value="3">3×</option><option value="4">4×</option></select></label>
        <button data-id="run" disabled class="primary">Upscale</button>
        <button data-id="save" disabled>Save PNG</button>
      </div>
      <p class="help" data-id="about"></p>
      <div class="links"><span data-id="status" role="status">Choose a PNG, JPEG, WebP or BMP image.</span></div>
      <progress data-id="progress" hidden></progress>
      <div class="viewport" data-id="box">
        <div class="empty" data-id="empty"><h2>Drop an image here</h2><p class="note">Compare the original and the result at the same scale.</p></div>
        <canvas tabindex="0" hidden data-id="picture" class="picture" aria-label="Comparison preview"></canvas>
      </div>
      <div class="actions"><small data-id="left">Original</small>
        <input aria-label="Comparison divider" type="range" min="0" max="100" value="50" data-id="wipe" disabled>
        <small data-id="right">Upscaled</small><button data-id="zoom" disabled>100%</button>
      </div>
      <p class="note" data-id="footer"></p>
    </article>`;
  const ui={};
  for(const el of page.querySelectorAll('[data-id]'))ui[el.dataset.id]=el;
  const names={efficient:'Efficient',balanced:'Balanced',max:'Max Quality',aggressive:'Aggressive'};
  const about={
    transformer:{
      efficient:'Smallest transformer. Stays faithful to the picture.',
      balanced:'Compares every area with its surroundings and with similar patterns further away. Stays faithful to the picture.',
      max:'Largest faithful transformer. Slowest.',
      aggressive:'Rebuilds missing detail as a plausible guess. Faces and small text can come out wrong.'},
    cnn:{
      efficient:'Existing preset: resampling and edge cleanup without a neural network.',
      balanced:'Existing preset: FSRCNNX with 8 channels.',
      max:'Existing preset: FSRCNNX with 16 channels.',
      aggressive:'Existing preset: 16-channel ensemble with texture synthesis.'}
  };
  let source,filename,output,running=false,cancelled=false,zoom=false;
  const loaded={},report=text=>ui.status.textContent=text;
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const transformer=()=>ui.architecture.value==='transformer';

  // Training replaces these files, so look again whenever the tab opens.
  async function find(name){
    try{
      const answer=await fetch('https://models.framerefine.local/'+name+'.frt',{cache:'no-store'});
      if(!answer.ok)throw 0;
      loaded[name]=FrameRefineTransformer.parse(await answer.arrayBuffer());
    }catch(e){loaded[name]=e instanceof Error && !(e instanceof TypeError)?e:null;}
  }
  function describe(){
    const name=ui.model.value,found=loaded[name];
    for(const option of ui.model.options)
      option.textContent=names[option.value]+(transformer() && !loaded[option.value]?.head?' · not trained yet':'');
    ui.about.textContent=about[ui.architecture.value][name];
    ui.run.disabled=!running && (!source || transformer() && !found?.head);
    if(!transformer()){ui.footer.textContent='CNN presets are the ones from Image processing, for comparison.';return;}
    if(!found?.head){
      ui.footer.textContent=found?.message || 'This model has no training yet. Run “Train transformer” in the training folder. The model appears here on its own.';
      return;
    }
    const {hours,gain={},better,data}=found.head;
    const mean=Object.values(gain).reduce((a,b)=>a+b,0)/Math.max(1,Object.keys(gain).length);
    ui.footer.textContent=[hours!=null?'Trained for '+hours+' hours':'',
      Object.keys(gain).length?(mean>=0?'+':'')+mean.toFixed(2)+' dB against the CNN on pictures it has never seen':'',
      better||name==='aggressive'?'':'Not better than the CNN yet',data?'Data: '+data:''].filter(Boolean).join(' · ');
  }
  let chosen=false;
  ui.model.addEventListener('change',()=>{chosen=true;});
  page.refresh=async()=>{
    await Promise.all(Object.keys(names).map(find));
    if(!chosen && !running)ui.model.value=['balanced','max','efficient','aggressive'].find(name=>loaded[name]?.head)||'balanced';
    describe();
  };

  function layout(){
    if(!source)return;
    const im=output||source,fit=zoom?1:Math.min(ui.box.clientWidth/im.width,ui.box.clientHeight/im.height);
    ui.picture.style.width=Math.floor(im.width*fit)+'px';ui.picture.style.height=Math.floor(im.height*fit)+'px';
    ui.picture.classList.toggle('actual',zoom);
  }
  new ResizeObserver(layout).observe(ui.box);
  function draw(){
    if(!source)return;
    const im=output||source,canvas=ui.picture;
    if(canvas.width!==im.width||canvas.height!==im.height){canvas.width=im.width;canvas.height=im.height;}
    const ctx=canvas.getContext('2d'),w=canvas.width,h=canvas.height,cut=output?Math.round(w*ui.wipe.value/100):w;
    ctx.clearRect(0,0,w,h);
    if(cut>0){ctx.imageSmoothingQuality='high';ctx.drawImage(source,0,0,w,h);}
    if(cut<w){
      ctx.clearRect(cut,0,w-cut,h);
      ctx.drawImage(output,cut,0,w-cut,h,cut,0,w-cut,h);
      if(cut){ctx.fillStyle='#c7bdff';ctx.fillRect(cut,0,Math.max(1,Math.round(w/ui.box.clientWidth*1.5)),h);}
    }
    layout();
  }
  function reset(){
    output=null;ui.wipe.disabled=ui.save.disabled=true;ui.right.textContent='Upscaled';
    if(source){draw();report(filename+' · '+source.width+' × '+source.height);}
    describe();
  }
  ui.architecture.onchange=ui.model.onchange=ui.scale.onchange=reset;
  ui.choose.onclick=()=>ui.file.click();
  ui.file.onchange=e=>{load(e.target.files[0]);e.target.value='';};
  async function load(file){
    if(!file||running)return;
    try{
      if(!/^image\/(png|jpeg|webp|bmp)$/.test(file.type))throw Error('Choose a supported image.');
      const image=await createImageBitmap(file);
      source?.close();source=image;filename=file.name;
      ui.empty.hidden=true;ui.picture.hidden=false;ui.zoom.disabled=false;
      reset();
    }catch(e){report(e.message);}
  }
  ui.box.ondragover=e=>{e.preventDefault();ui.box.classList.add('drag');};
  ui.box.ondragleave=()=>ui.box.classList.remove('drag');
  ui.box.ondrop=e=>{e.preventDefault();ui.box.classList.remove('drag');load(e.dataTransfer.files[0]);};
  ui.wipe.oninput=draw;
  const slide=e=>{
    if(!output)return;
    const b=ui.picture.getBoundingClientRect();ui.wipe.value=100*(e.clientX-b.left)/b.width;draw();
  };
  ui.picture.onpointerdown=e=>{ui.picture.setPointerCapture(e.pointerId);slide(e);};
  ui.picture.onpointermove=e=>{if(ui.picture.hasPointerCapture(e.pointerId))slide(e);};
  ui.zoom.onclick=()=>{zoom=!zoom;ui.zoom.textContent=zoom?'Fit':'100%';layout();};
  ui.save.onclick=()=>output.toBlob(blob=>{
    if(!blob){report('PNG export failed.');return;}
    const link=document.createElement('a');
    link.href=URL.createObjectURL(blob);
    link.download=filename.replace(/\.[^.]+$/,'')+'-'+ui.architecture.value+'-'+ui.model.value+'-'+ui.scale.value+'x.png';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);
  },'image/png');

  const surface=(w,h)=>{
    const canvas=document.createElement('canvas');
    canvas.width=w;canvas.height=h;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    if(!ctx)throw Error('Unable to allocate the output image.');
    return [canvas,ctx];
  };
  // Each tile is finished on its own. The caller draws the result.
  async function withTransformer(factor){
    const engine=await FrameRefineTransformer.create(loaded[ui.model.value]);
    try{
      let picture=source,first=true;
      const passes=factor===2?1:2;
      for(let pass=0;pass<passes;pass++){
        const w=picture.width,h=picture.height,[small,from]=surface(w,h);
        // Transparent pixels would bring their hidden color into the edges.
        if(first){from.fillStyle='#808080';from.fillRect(0,0,w,h);first=false;}
        from.drawImage(picture,0,0);
        const pixels=from.getImageData(0,0,w,h).data;
        const [large,to]=surface(w*2,h*2);
        const finished=await engine.double(pixels,w,h,(bytes,size,edge,x,y,cw,ch)=>
          to.putImageData(new ImageData(bytes,size,size),x-edge,y-edge,edge,edge,cw,ch),async(done,total)=>{
          ui.progress.max=total*passes;ui.progress.value=done+pass*total;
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
  async function withCnn(factor){
    let problem;
    const gpu=document.createElement('canvas'),name=ui.model.value,level=FrameRefineEngine.levelFor(name,3);
    const engine=await FrameRefineEngine.create(gpu,false,reason=>problem=reason);
    let texture;
    try{
      if(level){
        const width=level===1?8:16;
        engine.prepareModel(width);
        while(engine.networks[width].status==='compiling'&&!cancelled&&!problem)await wait(30);
        if(cancelled)return null;
        if(engine.networks[width].status!=='ready')throw Error('Neural model unavailable.');
      }
      if(level===3 && state?.residual)await engine.setResidual(state.residual);
      const w=source.width,h=source.height,[result,ctx]=surface(w*factor,h*factor);
      const span=320,pad=32,nx=Math.ceil(w/span),ny=Math.ceil(h/span);
      const tw=Math.min(w,span+2*pad),th=Math.min(h,span+2*pad),d=engine.device;
      texture=d.createTexture({size:[tw,th],format:'rgba8unorm',
        usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT});
      const player={view:texture.createView()};
      ui.progress.max=nx*ny;
      for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
        if(cancelled)return null;
        if(problem)throw Error(problem);
        const x=i*span,y=j*span,sx=Math.max(0,Math.min(w-tw,x-pad)),sy=Math.max(0,Math.min(h-th,y-pad));
        d.queue.copyExternalImageToTexture({source,origin:[sx,sy]},{texture},[tw,th]);
        engine.resetHistory();
        engine.process({videoWidth:tw,videoHeight:th},{level,effort:2,player,ow:tw*factor,oh:th*factor,upscale:true,trial:false,interval:40,rate:1,compare:false});
        const cw=Math.min(span,w-x)*factor,ch=Math.min(span,h-y)*factor;
        ctx.drawImage(gpu,(x-sx)*factor,(y-sy)*factor,cw,ch,x*factor,y*factor,cw,ch);
        await d.queue.onSubmittedWorkDone();
        ui.progress.value=j*nx+i+1;
        report('Processing tile '+ui.progress.value+' / '+ui.progress.max);
        if(i%3===0)await wait(0);
      }
      if(problem)throw Error(problem);
      return result;
    }finally{texture?.destroy();engine.destroy();}
  }
  ui.run.onclick=async()=>{
    if(running){cancelled=true;return;}
    cancelled=false;running=true;ui.run.textContent='Cancel';
    const controls=[ui.architecture,ui.model,ui.scale,ui.choose];
    controls.forEach(el=>el.disabled=true);
    reset();ui.progress.hidden=false;ui.progress.value=0;
    const factor=Number(ui.scale.value),label=ui.architecture.selectedOptions[0].textContent+' '+names[ui.model.value];
    let text='Cancelled';
    try{
      const w=source.width,h=source.height,peak=transformer() && factor===3?4:factor;
      if(Math.max(w,h)*peak>32767||w*h*peak*peak>90000000)throw Error('Output exceeds the canvas limit. Choose a smaller scale or crop the input.');
      report('Preparing GPU…');
      const start=performance.now(),result=await (transformer()?withTransformer:withCnn)(factor);
      if(result && !cancelled){
        const ctx=result.getContext('2d');
        ctx.globalCompositeOperation='destination-in';
        ctx.drawImage(source,0,0,result.width,result.height);
        ctx.globalCompositeOperation='source-over';
        output=result;ui.wipe.disabled=ui.save.disabled=false;ui.right.textContent=label;draw();
        text=w+' × '+h+' → '+result.width+' × '+result.height+' · '+label+' · '+((performance.now()-start)/1000).toFixed(1)+' s';
      }
    }catch(e){text=e.message||'Processing failed.';}
    controls.forEach(el=>el.disabled=false);
    running=false;ui.progress.hidden=true;ui.run.textContent='Upscale';
    describe();report(text);
  };
  page.refresh();
};
