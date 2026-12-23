(() => {
  if(globalThis.frameRefineAttached)return;
  globalThis.frameRefineAttached=true;
  let port, selected, settings, residual, active=false, session, stats, lastVideo;
  let lastScore=0, lastInteraction=0, failedSource, failedUntil=0;
  const blocked=new WeakSet();
  const watched=new Set();
  const played=new WeakSet();
  const intersections=new WeakMap();
  const observer=new IntersectionObserver(entries=>{
    for(const entry of entries)intersections.set(entry.target,entry);
    scan();
  },{threshold:[0,.01,.1,.5,1]});
  let bounds=null;
  // The canvas ignores pointer events. Check several points on the picture so
  // controls or captions on one part of it do not suppress the whole player.
  function exposed(v,x,y){
    const root=v.getRootNode();
    for(const el of root.elementsFromPoint(x,y)){
      if(el===v || el.contains(v))return true;
      if(el===session?.canvas)continue;
      const css=getComputedStyle(el);
      if(Number(css.opacity)<.98)continue;
      if(el.matches('img,video,iframe') || css.backgroundColor.startsWith('rgb(') ||
         css.backgroundImage.startsWith('url('))return false;
    }
    return getComputedStyle(v).pointerEvents==='none';
  }
  function picture(v){
    const entry=intersections.get(v);
    if(!entry?.isIntersecting || !v.checkVisibility({opacityProperty:true,visibilityProperty:true,
        contentVisibilityAuto:true}))return null;
    const r=v.getBoundingClientRect();
    const clip=entry.intersectionRect;
    const moved=Math.abs(entry.boundingClientRect.top-r.top)>1 || Math.abs(entry.boundingClientRect.left-r.left)>1;
    const left=Math.max(0,r.left,moved?0:clip.left),top=Math.max(0,r.top,moved?0:clip.top);
    const right=Math.min(innerWidth,r.right,moved?innerWidth:clip.right);
    const bottom=Math.min(innerHeight,r.bottom,moved?innerHeight:clip.bottom);
    if(right-left<2 || bottom-top<2)return null;
    const points=[];
    for(const fy of [.5,.15,.85])for(const fx of [.5,.1,.9]){
      const x=left+fx*(right-left),y=top+fy*(bottom-top);
      if(exposed(v,x,y))points.push([Math.round(x*devicePixelRatio),Math.round((innerHeight-y)*devicePixelRatio)]);
    }
    if(!points.length)return null;
    return {area:(right-left)*(bottom-top),screen:window===window.top?
      {left:screenX,top:screenY,width:outerWidth,height:outerHeight,points}:null};
  }
  const levels=FrameRefineEngine.modes;
  const modeIndex=FrameRefineEngine.levels;
  // One copy of Transformer Lite for this page, read when a setting asks for it.
  let lite;
  const wish=()=>FrameRefineEngine.liteWish(settings);
  function loadLite(engine){
    if(!wish() || engine.liteModel!==undefined)return;
    engine.liteModel=null;
    lite??=FrameRefineEngine.lite(async()=>{
      const text=await chrome.runtime.sendMessage({type:'lite'});
      return text?Uint8Array.from(atob(text),c=>c.charCodeAt(0)).buffer:null;
    });
    lite.then(model=>{engine.liteModel=model;if(session?.engine===engine)session.stillKey=null;});
  }

  function stop() {
    if(session){
      session.closed=true;
      session.abort.abort();
      session.restoreCorners?.();
      if(session.callback) session.video.cancelVideoFrameCallback(session.callback);
      cancelAnimationFrame(session.animation);
      session.disposeOutput?.();
      session.engine?.destroy();
      session.indicator?.remove();
      session.canvas.remove();
      session=null;
    }
    stats=null;
  }

  function fail(s,reason) {
    if(s!==session)return;
    stop();
    failedSource=selected.currentSrc;
    failedUntil=Date.now()+15000;
    stats={state:'Unsupported',reason};
    report();
  }

  function report() {
    if(!port)return;
    // Only grant the Windows hotkey while this fullscreen player has focus.
    // Inline players use the DOM key handler to avoid stealing browser shortcuts.
    if(bounds)bounds.shortcut=!!(selected && !document.hidden && document.hasFocus() &&
      document.fullscreenElement?.contains(selected) && !selected.mediaKeys && !blocked.has(selected) &&
      !editing(document.activeElement));
    try {port.postMessage({score:lastScore,stats,bounds});}
    catch {stop();port=null;active=false;}
  }

  // Keep listening when both effects are off. Only consume trusted shortcuts
  // directed at the current visible player, never a page's editor or search.
  function editing(el){
    return el?.isContentEditable || el?.matches?.('input,textarea,select,[role=textbox],[role=searchbox],[role=combobox]');
  }
  for(const event of ['focusin','focusout','fullscreenchange','visibilitychange'])
    document.addEventListener(event,()=>{if(selected)queueMicrotask(report);},true);
  let pointerOnVideo=false;
  document.addEventListener('pointerdown',e=>{
    const r=selected?.getBoundingClientRect();
    pointerOnVideo=!!r && e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom;
  },true);
  window.addEventListener('keydown',e=>{
    const pair=e.shiftKey && e.altKey && !e.ctrlKey && (e.code==='KeyS'||e.key?.toLowerCase()==='s');
    const single=e.ctrlKey && e.shiftKey && !e.altKey && ['KeyX','KeyF'].includes(e.code);
    if(!e.isTrusted || (!pair && !single) || e.metaKey || e.isComposing || !port || !settings || !selected || document.hidden ||
       !document.hasFocus() || selected.mediaKeys || blocked.has(selected) || !picture(selected))return;
    if(e.composedPath().some(editing))return;
    const root=selected.closest('#movie_player,.video-js,.plyr,[data-player]') || selected.parentElement;
    const target=e.composedPath()[0];
    const full=document.fullscreenElement?.contains(selected);
    if(!full && target!==selected && !(root!==document.body && root?.contains(target)) &&
       !(target===document.body && (pointerOnVideo || selected.controls && document.querySelectorAll('video').length===1)))return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if(!e.repeat)port.postMessage({type:pair?'togglePair':e.code==='KeyX'?'toggleUpscale':'toggleFG'});
  },true);

  let preferHDR=false, display;
  const client=chrome.runtime?.getManifest?.()?.version||'test';
  const hdrAvailable=()=>display?.hdr ?? hdrScreen.matches;
  const outputPath=s=>!preferHDR?'SDR':!hdrAvailable()?'Windows HDR off':
    s.output?'SDR video output':'Video path unavailable';
  const presentation=s=>({fullscreen:!!document.fullscreenElement?.contains(s.video),focused:document.hasFocus(),viewport:s.pw+' × '+s.ph,path:outputPath(s),client});
  const hdrScreen=matchMedia('(dynamic-range: high)');
  const streamFailed=new WeakMap();
  hdrScreen.addEventListener('change',()=>{stop();scan();});

  // Keep the GPU canvas private. Chromium can present the processed frames
  // on a video surface eligible for driver video effects. No audio is copied.
  function revealSurface(s){
    s.canvas.style.visibility='visible';
    if(s.output && !s.canvas.hasAttribute('data-fr-ready'))s.canvas.setAttribute('data-fr-ready','');
  }

  const away='-100000px';
  // Try the video output again later, and less often when it keeps failing.
  function streamFail(v){
    const tries=(streamFailed.get(v)?.tries||0)+1;
    streamFailed.set(v,{tries,until:Date.now()+Math.min(300000,5000*2**tries)});
  }
  const streamWaits=v=>Date.now()<(streamFailed.get(v)?.until||0);
  // Only a video element gets RTX Video HDR, never a canvas. Without the video
  // output the picture of the browser stays, unless this is not an RTX card.
  let vendor='';
  const holdHDR=v=>preferHDR && hdrAvailable() && vendor==='nvidia' && streamWaits(v);
  function keepHDR(v){
    preserve(v,'RTX Video HDR','This video cannot be upscaled and keep RTX Video HDR, so it plays without FrameRefine. '+
      'Turn off RTX Video HDR compatibility to upscale it in SDR.');
  }

  // A rounded overflow clip makes Chromium composite YouTube's video as
  // an ordinary page texture. Remove that clip only for matching video
  // wrappers during SDR video output. Never rewrite the site's inline CSS.
  function videoCorners(s){
    const root=s.video.getRootNode();
    if(!root.adoptedStyleSheets || !globalThis.CSSStyleSheet || !CSS.supports('selector(:has(*))'))return;
    const marked=[];
    const picture=s.video.getBoundingClientRect();
    for(let el=s.video.parentElement;el && el!==document.body;el=el.parentElement){
      const css=getComputedStyle(el);
      if(el.matches('ytd-player') || !/hidden|clip|auto|scroll/.test(css.overflow) || css.borderRadius==='0px')continue;
      const box=el.getBoundingClientRect();
      if(!el.matches('#movie_player') &&
        (Math.abs(box.width-picture.width)>4 || Math.abs(box.height-picture.height)>4))continue;
      if(!el.hasAttribute('data-framerefine-square'))marked.push(el);
    }
    // YouTube can mount the player under a different clipping wrapper
    // after playback has started, especially during early fullscreen.
    // Match the current ancestor for the lifetime of the output surface.
    const sheet=new CSSStyleSheet();
    sheet.replaceSync(`
      :is(ytd-player,[data-framerefine-square]):has([data-framerefine="video"]){border-radius:0!important}
      /* Covering the original is not enough. Chromium still draws it when the
         site scales it, as x.com does, and with two videos in a frame it gives
         none of them to the video processor, where RTX Video HDR runs. Moving
         the picture out of its own box keeps the frames, the clicks and the
         background of the player. */
      video:has(+ [data-framerefine="video"][data-fr-ready][data-fr-whole]) {
        object-position:${away} 0!important;transition:none!important
      }
      /* Two overlapping video candidates can force an ordinary composited
         texture. Keep the decoder live and relinquish only its presentation
         once the processed plane is visible. Reversible on seek or stop. */
      .html5-video-container:has(> [data-framerefine="video"][data-fr-ready]) > video.ambientlight__chromium-bug-direct-video-overlay-workaround,
      :fullscreen .html5-video-container:has(> [data-framerefine="video"][data-fr-ready]) > video.html5-main-video {
        filter:none!important;clip-path:none!important;opacity:0.001!important;transform:none!important
      }
    `);
    root.adoptedStyleSheets.push(sheet);
    for(const el of marked)el.setAttribute('data-framerefine-square','');
    s.restoreCorners=()=>{
      for(const el of marked)el.removeAttribute('data-framerefine-square');
      const index=root.adoptedStyleSheets.indexOf(sheet);
      if(index!==-1)root.adoptedStyleSheets.splice(index,1);
      s.restoreCorners=null;
    };
  }
  function videoOutput(s){
    const render=s.canvas;
    const host=document.createElement('div');
    const out=document.createElement('video');
    host.attachShadow({mode:'closed'}).append(out);
    host.setAttribute('data-framerefine','video');
    host.ariaHidden='true';
    out.style.cssText='display:block;width:100%;height:100%;object-fit:fill;pointer-events:none';
    out.muted=true;
    out.playsInline=true;
    out.disablePictureInPicture=true;
    out.disableRemotePlayback=true;
    // Start capture at actual display size. Chromium may lock the initial
    // stream format before the first WebGPU dispatch.
    [render.width,render.height]=s.plane;
    const stream=render.captureStream();
    s.canvas=host;
    s.output=out;
    s.outputStarted=performance.now();
    s.disposeOutput=()=>{
      if(s.outputCallback)out.cancelVideoFrameCallback(s.outputCallback);
      out.srcObject=null;
      stream.getTracks().forEach(t=>t.stop());
    };
    function fallback(){
      if(session!==s)return;
      streamFail(s.video);
      stop();
      begin();
    }
    out.addEventListener('error',fallback,{signal:s.abort.signal});
    stream.getVideoTracks()[0].addEventListener('ended',fallback,{signal:s.abort.signal});
    out.srcObject=stream;
    // Measure frames the browser hands to the compositor. The playback
    // quality counter includes frames dropped before presentation.
    const presented=(_,meta)=>{
      if(s.closed)return;
      s.presented=meta.presentedFrames;
      s.lastPresentation=performance.now();
      if(!s.video.seeking && s.video.readyState>=2)revealSurface(s);
      s.outputCallback=out.requestVideoFrameCallback(presented);
    };
    s.outputCallback=out.requestVideoFrameCallback(presented);
    out.play().catch(fallback);
  }
  function attach() {
    if(port || !chrome.runtime?.id)return;
    const link=port=chrome.runtime.connect({name:'video'});
    link.onMessage.addListener(message=>{
      if(port!==link)return;
      if(session && message.settings && settings && (settings.upscale!==message.settings.upscale || settings.saveNative!==message.settings.saveNative || settings.frames!==message.settings.frames ||
         settings.dynamicFps!==message.settings.dynamicFps || settings.flowScale!==message.settings.flowScale ||
         settings.mode!==message.settings.mode || settings.preset!==message.settings.preset)){
        if(settings.mode!==message.settings.mode){
          session.limit=3;session.effort=2;
        }
        session.miss=session.good=session.overloaded=0;
        session.confirmed=false;session.rates=null;
        session.lastExtra=session.engine?.extra||0;
        session.lastSubmitted=session.output?(session.presented||0):(session.engine?.submitted||0);
        session.lastStats=performance.now();
        session.engine?.resetHistory();
      }
      const wasHDR=hdrAvailable();
      display=message.display;
      if(preferHDR!==message.hdrPriority || wasHDR!==hdrAvailable() || settings?.originalSdr!==message.settings?.originalSdr){
        if(selected)streamFailed.delete(selected);
        stop();preferHDR=message.hdrPriority;
      }
      residual=message.residual;
      session?.engine?.setResidual(residual);
      settings=message.settings;
      active=message.active;
      if(!active){
        // A desktop fallback can temporarily own this player. Retain its
        // failure report so the coordinator does not switch back and forth.
        if(session || stats?.state!=='Unsupported')stop();
      }
      else begin();
    });
    link.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError;
      if(port===link){port=null;active=false;stop();}
    });
  }

  const roots=new Set();
  function candidates(root, videos) {
    videos.push(...root.querySelectorAll('video'));
    for(const shadow of roots){
      if(!shadow.host.isConnected)roots.delete(shadow);
      else videos.push(...shadow.querySelectorAll('video'));
    }
  }
  // Discover shadow players on demand instead of walking every element on
  // every site for the lifetime of the tab.
  function findPlayers(){
    function visit(node){
      for(const el of node.querySelectorAll('*')){
        if(el.shadowRoot){
          if(el.shadowRoot.querySelector('video'))roots.add(el.shadowRoot);
          visit(el.shadowRoot);
        }
      }
    }
    if(!document.hidden && !document.querySelector('video'))visit(document);
  }
  window.requestIdleCallback(findPlayers);
  document.addEventListener('visibilitychange',()=>{
    if(!document.hidden)window.requestIdleCallback(findPlayers);
  });
  document.addEventListener('pointerdown',event=>{
    for(const el of event.composedPath()){
      if(el instanceof ShadowRoot)roots.add(el);
    }
  },true);
  function scan(){
    if(!chrome.runtime?.id){stop();observer.disconnect();clearInterval(timer);return;}
    const videos=[];
    if(!document.hidden)candidates(document,videos);
    for(const v of watched){
      if(!videos.includes(v)){
        observer.unobserve(v);
        watched.delete(v);
        intersections.delete(v);
      }
    }
    let best, score=0;
    bounds=null;
    for(const v of videos){
      if(!watched.has(v)){watched.add(v);observer.observe(v);}
      const transition=session?.video===v && session.source===v.currentSrc && performance.now()<session.transitionUntil;
      if((!transition && (v.seeking || v.readyState<2)) || v.ended || !v.videoWidth || document.pictureInPictureElement===v)continue;
      const full=document.fullscreenElement?.contains(v);
      if(v.paused && !played.has(v) && !(full && v.currentTime>0))continue;
      const visible=picture(v);
      if(!visible)continue;
      const rank=v.paused?1:(full?500e6:0)+(document.hasFocus()?100e6:0)
        +(lastVideo===v && Date.now()-lastInteraction<15000?40e6:0)
        +(!v.muted && v.volume?20e6:0)+Math.min(19e6,visible.area);
      if(rank>score){best=v;score=rank;bounds=visible.screen;}
    }
    if(best!==selected){
      stop();
      selected=best;
      failedUntil=0;
    }
    lastScore=score;
    if(best){
      if(!best.paused)played.add(best);
      attach();
      if(active)begin();
      report();
    }else if(port){
      port.disconnect();
      port=null;
      active=false;
    }
  }

  // The size of the whole picture on the display, in its pixels.
  function shown(v,rect=v.getBoundingClientRect(),css=getComputedStyle(v)){
    const fit=css.objectFit;
    // Some players promote the source with translateZ(1px). Its screen
    // rectangle is still valid. Reject perspective, rotation and skew.
    let translated=true;
    if(css.transform!=='none'){
      const matrix=new DOMMatrix(css.transform);
      matrix.m41=matrix.m42=matrix.m43=0;
      // Zoom controls and responsive players scale the element. Its screen
      // rectangle already includes that. Mirrored pictures stay original.
      const {m11,m22,m12,m21,m13,m31,m23,m32,m14,m24,m34}=matrix;
      translated=m11>0 && Math.abs(m11-m22)<.001 && ![m12,m21,m13,m31,m23,m32,m14,m24,m34].some(Boolean);
    }
    if(!translated)throw Error('Custom video layout');
    const fitScale=fit==='cover'?Math.max:Math.min;
    let scale=fit==='none'?rect.width/(v.offsetWidth||rect.width):fitScale(rect.width/v.videoWidth,rect.height/v.videoHeight);
    if(fit==='scale-down')scale=Math.min(1,scale);
    // Fractional zoom can turn a native 2560px picture into a 2561px canvas,
    // blurring fine detail as it gets filtered again by the compositor.
    const ratio=devicePixelRatio;
    const native=Math.abs(scale*ratio-1)*Math.max(v.videoWidth,v.videoHeight)<=2.5;
    let pw=native?v.videoWidth:Math.round(v.videoWidth*scale*ratio);
    let ph=native?v.videoHeight:Math.round(v.videoHeight*scale*ratio);
    if(display && document.fullscreenElement?.contains(v)){
      // The fractional Windows DPI round trip can add a physical pixel.
      const fit=Math.min(display.width/v.videoWidth,display.height/v.videoHeight);
      if(Math.abs(pw-v.videoWidth*fit)<=2 && Math.abs(ph-v.videoHeight*fit)<=2){
        pw=Math.round(v.videoWidth*fit);ph=Math.round(v.videoHeight*fit);
      }
    }
    return [pw,ph];
  }
  // Nothing to do for this video: "Save compute" spares it and no frames are
  // generated. Then the browser plays it alone, without a copy on the GPU.
  const untouched=v=>settings.saveNative && settings.frames===1 && FrameRefineEngine.spared(settings,v.videoWidth,v.videoHeight,...shown(v));
  const leave=v=>preserve(v,'Native resolution','This video already has as many pixels as the player. Save compute leaves it as it is.');

  function position(s) {
    const {video:v,canvas:c}=s;
    const rect=v.getBoundingClientRect();
    const css=getComputedStyle(v);
    if(!rect.width || !rect.height || !v.videoWidth || !v.videoHeight || rect.right<=0 || rect.bottom<=0 ||
       rect.left>=innerWidth || rect.top>=innerHeight || !intersections.get(v)?.isIntersecting ||
       !v.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
    const full=document.fullscreenElement===v;
    if(full && c.isConnected && !c.matches(':popover-open')){
      c.popover='manual';
      c.showPopover();
    } else if(!full && c.hasAttribute('popover')){
      if(c.matches(':popover-open'))c.hidePopover();
      c.removeAttribute('popover');
    }
    [s.pw,s.ph]=shown(v,rect,css);
    if(!s.pw || !s.ph)return false;
    const ratio=devicePixelRatio;
    s.view=FrameRefineEngine.spared(settings,v.videoWidth,v.videoHeight,s.pw,s.ph)?{...settings,upscale:false}:settings;
    [s.ow,s.oh]=FrameRefineEngine.renderSize(v.videoWidth,v.videoHeight,s.pw,s.ph,
      display?.width||Math.round(screen.width*ratio),display?.height||Math.round(screen.height*ratio),
      s.view.upscale!==false,s.videoSurface);
    s.plane=s.videoSurface?FrameRefineEngine.videoSize(s.ow,s.oh,s.pw,s.ph,s.view.upscale!==false):null;
    const width=s.pw/ratio, height=s.ph/ratio;
    const snap=coord=>Math.round(coord*ratio)/ratio;
    // Honor object-position while the whole picture fits. A cropped picture
    // needs an uneven clip, so only the centered case is supported there.
    const place=(value,room)=>{
      const n=parseFloat(value);
      const offset=/^-?[\d.]+%$/.test(value)?room*n/100:/^-?[\d.]+px$/.test(value)?n:NaN;
      if(Math.abs(offset-room/2)<1)return room/2;
      if(!Number.isFinite(offset) || offset<-1 || offset>room+1)throw Error('Custom video layout');
      return offset;
    };
    if(!css.objectPosition.startsWith(away))s.objectPosition=css.objectPosition;
    const [px,py='50%']=(s.objectPosition||'50% 50%').split(' ');
    const offsetX=place(px,rect.width-width),offsetY=place(py,rect.height-height);
    const parent=full?null:c.offsetParent;
    const box=parent?.getBoundingClientRect();
    const rootLayout=parent===document.body && getComputedStyle(parent).position==='static';
    const x=snap(rect.left+offsetX)+(rootLayout?scrollX:-(box?.left || 0)+(parent?.scrollLeft || 0)-(parent?.clientLeft || 0));
    const y=snap(rect.top+offsetY)+(rootLayout?scrollY:-(box?.top || 0)+(parent?.scrollTop || 0)-(parent?.clientTop || 0));
    const nativeCaptions=Array.from(v.textTracks).some(t=>t.mode==='showing');
    const clip=nativeCaptions?'32%':v.controls && (v.matches(':hover,:focus-visible')||Date.now()-s.lastMove<2500)?'min(85px, 40%)':'0px';
    // Cover fills the player by cropping the centered picture. Keep the canvas
    // at the uncropped aspect ratio, then clip it to the original video box.
    // Snapping to physical pixels can overshoot the CSS rectangle by a
    // fraction of a pixel. A clip path for that rounding error can force
    // video through browser compositing instead of the driver video plane.
    // Match the native-size and fullscreen snapping tolerances above.
    const cropX=width-rect.width>2.5/ratio?(width-rect.width)/2:0;
    const cropY=height-rect.height>2.5/ratio?(height-rect.height)/2:0;
    const style=`position:${full?'fixed':'absolute'};left:${x}px;top:${y}px;width:${width}px;height:${height}px;`+
      `clip-path:inset(${cropY}px ${cropX}px calc(${cropY}px + ${clip}) ${cropX}px);z-index:${css.zIndex};border-radius:${css.borderRadius};`+
      'padding:0;margin:0;border:0;pointer-events:none;background:transparent;max-width:none;max-height:none;right:auto;bottom:auto;';
    if(style!==s.style) {
      const visibility=c.style.visibility;
      c.style.cssText=style;
      if(s.videoSurface){
        c.style.display='block';
        c.style.borderRadius='0';
        // An opaque backing lets the compositor cull the underlying video.
        c.style.backgroundColor='black';
        if(!cropX && !cropY && clip==='0px')c.style.clipPath='none';
      }
      c.style.visibility=visibility;
      s.style=style;
    }
    // The site's own captions and controls show through a gap in the output,
    // and there the original picture has to stay.
    if(s.output)c.toggleAttribute('data-fr-whole',clip==='0px');
    s.cropX=cropX;s.cropY=cropY;
    return s.ow>0 && s.oh>0;
  }

  // Inspect the decoded picture, not the monitor or the player's HDR logo.
  // MSE players can change transfer function without changing currentSrc.
  function originalPath(video) {
    if(video.mediaKeys || blocked.has(video))throw Error('Protected video');
    let frame;
    try {
      frame=new VideoFrame(video);
      const {transfer,primaries,matrix}=frame.colorSpace;
      if(['pq','hlg','smpte2084','arib-std-b67'].includes(transfer))return 'Native HDR';
      if(primaries==='bt2020'||primaries==='smpte432'||matrix==='bt2020-ncl')return 'Wide color';
      if(settings.originalSdr && hdrAvailable())return 'Original SDR';
      return '';
    } finally {frame?.close();}
  }

  // Keep HDR metadata, tone mapping and HDR/SDR display adaptation in the
  // browser. Do not leave a canvas, captured stream or FG badge on top.
  function preserve(video,path,reason=path+' · Browser playback. FrameRefine effects paused.'){
    const changed=session || stats?.path!==path;
    if(session)stop();
    stats={state:'Original',path,client,hdr:path==='Native HDR',playing:!video.paused && !video.seeking,
      fullscreen:!!document.fullscreenElement?.contains(video),focused:document.hasFocus(),
      source:video.videoWidth+' × '+video.videoHeight,
      reason};
    if(changed)report();
  }

  // Present the actual paused frame once, including after a seek or resize.
  // No animation loop, FG or repeated inference while the still is on screen.
  function still(s){
    const {video:v,engine}=s;
    if(!engine || s.closed || !v.paused || v.seeking || v.ended || v.readyState<2)return;
    if(s.callback)v.cancelVideoFrameCallback(s.callback);
    cancelAnimationFrame(s.animation);
    s.frozen=true;
    if(engine.busy)return;
    try{
      if(v.mediaKeys || s.source!==v.currentSrc || !position(s)){stop();return;}
      const original=originalPath(v);
      if(original){preserve(v,original);return;}
      if(untouched(v)){leave(v);return;}
      const {view}=s;
      loadLite(engine);
      const level=modeIndex[settings.mode];
      const key=[v.currentTime,s.ow,s.oh,s.plane,level,settings.preset,view.upscale,settings.compare,wish(),engine.net?.ms,engine.liteNote,engine.refiner?.hash,engine.networks[level===1?8:16]?.status].join('/');
      const split=s.indicator?.next??settings.split;
      if(s.stillKey===key){
        if(s.shownSplit!==split){s.shownSplit=split;engine.setSplit(split);}
        s.indicator.update(view,level,null,s.cropX,s.cropY,!!engine.lite);
        return;
      }
      s.stillKey=key;s.shownSplit=split;
      engine.resetHistory();
      engine.process(v,{upscale:view.upscale,lite:wish(),ow:s.ow,oh:s.oh,plane:s.plane,level,interval:s.interval,rate:1,compare:settings.compare,split});
      engine.finished().then(()=>{
        if(s.closed || !v.paused || s.stillKey!==key)return;
        if(!s.output)revealSurface(s);
        s.indicator.update(view,level,null,s.cropX,s.cropY,!!engine.lite);
        stats={...presentation(s),state:'Paused',reason:view.upscale===false?'FG on standby':'Enhanced still · '+engine.modelName,mode:view.upscale===false?'FG':levels[level],
          model:engine.modelName+(s.output?' · Video output':''),adapter:engine.adapter,source:v.videoWidth+' × '+v.videoHeight,
          output:s.ow+' × '+s.oh,rendered:0,interpolating:false,note:engine.liteNote||''};
        report();
      });
    }catch(err){fail(s,err.name==='SecurityError'?'Video access restricted':err.message);}
  }

  async function begin(){
    if(!selected || !active)return;
    // The drawing without the video output only stands in for it.
    if(session?.standIn && !streamWaits(selected))stop();
    if(session?.frozen && !selected.paused)session.resume();
    if(session){if(selected.paused)still(session);return;}
    if(failedSource===selected.currentSrc && Date.now()<failedUntil)return;
    const v=selected;
    if(v.seeking || v.readyState<2)return;
    try{
      const path=originalPath(v);
      if(path){preserve(v,path);return;}
      if(untouched(v)){leave(v);return;}
      if(holdHDR(v)){keepHDR(v);return;}
    }catch(err){
      if(err.name==='InvalidStateError')return;
      fail(session,err.name==='SecurityError'?'Video access restricted':err.message);
      return;
    }
    const s=session={video:v,canvas:document.createElement('canvas'),abort:new AbortController(),
      interval:1000/30,fastUntil:performance.now()+2000,limit:3,effort:2,renderHz:60,miss:0,count:0,lastMove:0,delays:[]};
    const signal=s.abort.signal;
    stats={state:'Starting',reason:'Preparing GPU'};
    try {
      if(!v.requestVideoFrameCallback)throw Error('Video timing unavailable');
      for(const event of ['ended','emptied','enterpictureinpicture']){
        v.addEventListener(event,()=>{if(session===s){stop();report();}},{signal});
      }
      // A short seek, loop or quality switch can invalidate a picture without
      // invalidating the player. Reset the counter across the discontinuity.
      for(const event of ['seeking','waiting','resize']){
        v.addEventListener(event,()=>{
          if(session!==s || !s.engine)return;
          s.transitionUntil=performance.now()+1200;
          s.stillKey=null;
          s.generation=(s.generation||0)+1;
          s.canvas.removeAttribute('data-fr-ready');
          s.canvas.style.visibility='hidden';
          s.confirmed=false;s.rates=null;
          s.lastPresentation=0;s.outputStarted=performance.now();s.count=0;
          s.lastStats=performance.now();
          s.lastExtra=s.engine.extra||0;
          s.lastSubmitted=s.output?(s.presented||0):(s.engine.submitted||0);
          s.engine.resetHistory();
          s.mediaTime=s.lastNumber=undefined;
          stats={...presentation(s),state:'Starting',reason:'Measuring playback after a video change'};
          s.indicator.update(settings,FrameRefineEngine.levelFor(settings.mode,s.limit),null,s.cropX,s.cropY);
          report();
        },{signal});
      }
      v.addEventListener('pause',()=>still(s),{signal});
      v.addEventListener('encrypted',()=>{blocked.add(v);fail(s,'Protected video');},{signal});
      v.addEventListener('pointermove',()=>s.lastMove=Date.now(),{signal});
      s.canvas.ariaHidden='true';
      s.canvas.setAttribute('data-framerefine','');
      const engine=await FrameRefineEngine.create(s.canvas,false,reason=>fail(s,reason));
      if(s.closed || document.hidden || !picture(v)){
        engine.destroy();
        if(!s.closed)stop();
        return;
      }
      s.engine=engine;
      vendor=engine.adapter;
      engine.setResidual(residual);
      s.standIn=preferHDR && hdrAvailable();
      if(s.standIn && !streamWaits(v)){
        s.standIn=false;
        try{
          s.videoSurface=true;
          if(!position(s)){stop();return;}
          s.style=null;
          videoOutput(s);
        }catch{
          streamFail(v);s.disposeOutput?.();s.disposeOutput=s.output=null;s.videoSurface=false;s.canvas=engine.canvas;
          s.standIn=true;
          if(holdHDR(v)){keepHDR(v);return;}
        }
      }
      s.indicator=new FrameRefineIndicator(s.canvas,value=>{
        s.engine?.setSplit(value);
        value=Math.round(value);
        if(port && s.sentSplit!==value)port.postMessage({type:'split',value:s.sentSplit=value});
      });
      s.source=v.currentSrc;
      v.after(s.canvas);
      if(s.output){
        try{videoCorners(s);}catch{/* Older browsers can still present the video. */}
      }
      s.canvas.style.position='absolute';
      s.canvas.style.visibility='hidden';
      s.canvas.style.pointerEvents='none';
      s.lastStats=performance.now();
      s.lastDropped=v.getVideoPlaybackQuality().droppedVideoFrames;
      function refresh(now) {
        if(s.closed || s.frozen)return;
        if(s.tick){
          const ms=now-s.tick;
          if(ms>=3 && ms<45){
            s.delays.push(ms);
            if(s.delays.length>80)s.delays.shift();
            if(s.delays.length%10===0){
              const sorted=s.delays.slice().sort((a,b)=>a-b);
              s.renderHz=Math.round(1000/sorted[Math.floor(sorted.length*.3)]);
            }
          }
        }
        s.tick=now;
        try {engine.interpolate(now);}catch {fail(s,'Interpolation unavailable');return;}
        s.animation=requestAnimationFrame(refresh);
      }
      function frame(now,m){
        if(s.closed || s.frozen)return;
        if(!v.isConnected || document.hidden || s.source!==v.currentSrc){stop();return;}
        if(v.paused){still(s);return;}
        s.callback=v.requestVideoFrameCallback(frame);
        if(v.seeking || v.readyState<2)return;
        s.transitionUntil=0;
        try {
          if (!s.canvas.isConnected || v.mediaKeys)throw Error('Player changed');
          const original=originalPath(v);
          if(original){preserve(v,original);return;}
          if(!position(s)){stop();return;}
          if(untouched(v)){leave(v);return;}
          const {view}=s;
          const distance=m.presentedFrames-(s.lastNumber??m.presentedFrames);
          const elapsed=(m.mediaTime-s.mediaTime)*1000/v.playbackRate;
          const delta=elapsed/distance;
          // A slow resize or a dropped decode must not turn a 60 Hz source
          // into the much costlier double evaluation path mid-transition.
          if(delta>=4 && delta<22)s.fastUntil=now+3000;
          if(delta>=4 && delta<=160)s.interval=s.mediaTime===undefined?s.interval:s.interval*.8+delta*.2;
          // A busy page gets its callback late and misses a picture. The history
          // bridges that. Starting over each time would stop frame generation,
          // and a 60 FPS video would play at the 30 that the page still sees.
          if(!(distance>=1 && distance<=3) || elapsed>(distance+1)*s.interval || elapsed<0)engine.resetHistory();
          else s.steps=.9*(s.steps||1)+.1*distance;
          // The usual time between two pictures that reach the renderer.
          const pace=s.interval*Math.max(1,Math.round(s.steps||1));
          s.lastNumber=m.presentedFrames;
          s.mediaTime=m.mediaTime;
          loadLite(engine);
          const level=FrameRefineEngine.levelFor(settings.mode,s.limit);
          const rate=FrameRefineEngine.rateFor(settings,s.renderHz,pace);
          if(engine.pending>=2) {
            s.miss++;s.skipped=(s.skipped||0)+1;engine.pressure?.(2);
          } else {
            const start=performance.now(),generation=s.generation;
            engine.process(v,{upscale:view.upscale,lite:wish(),ow:s.ow,oh:s.oh,plane:s.plane,level,effort:s.effort,interval:pace,fastSource:now<s.fastUntil,rate,dynamic:settings.frames===0,
              compare:settings.compare,split:s.indicator?.next??settings.split});
            if(s.layout!==engine.allocation){
              s.layout=engine.allocation;s.warm=true;s.ms=0;s.overloaded=s.badDecode=0;
            }
            engine.finished().then(()=>{
              if(s.closed || generation!==s.generation)return;
              if(v.paused){still(s);return;}
              if(!s.output)revealSurface(s);
              s.indicator.update(view,level,s.rates,s.cropX,s.cropY,!!engine.lite);
              const cost=performance.now()-start;
              s.ms=s.ms?s.ms*.85+cost*.15:cost;
            });
          }
          if(distance>1){s.miss+=distance-1;s.unseen=(s.unseen||0)+distance-1;}
          s.count++;
          const duration=now-s.lastStats;
          if(s.output && now-(s.lastPresentation||s.outputStarted)>900 && s.count>=4){
            streamFail(v);stop();begin();return;
          }
          if(duration<1000)return;
          const count=s.output?(s.presented||0):(engine.submitted||0);
          if(s.output && (s.output.videoWidth!==s.plane[0] || s.output.videoHeight!==s.plane[1])){
            if((s.wrongSize=(s.wrongSize||0)+1)>=3){streamFail(v);stop();begin();return;}
          }else s.wrongSize=0;
          const actual=Math.max(0,Math.round((count-(s.lastSubmitted||0))*1000/duration));
          s.lastSubmitted=count;
          const inputFps=Math.round(1000/s.interval);
          const extra=Math.round(((engine.extra||0)-(s.lastExtra||0))*1000/duration);
          s.lastExtra=engine.extra||0;
          // A GPU submission by itself does not prove a visible FPS gain.
          const added=Math.max(0,Math.min(extra,actual-inputFps));
          s.confirmed=rate>1.02 && added>=2;
          s.rates=actual>0?{fps:inputFps,rendered:actual,generating:s.confirmed}:null;
          if(s.output && s.count>2 && !actual){
            if((s.stalled=(s.stalled||0)+1)>=2){streamFail(v);stop();begin();return;}
          }else s.stalled=0;
          stats={...presentation(s),state:'Active',source:v.videoWidth+' × '+v.videoHeight,output:s.ow+' × '+s.oh,
            fps:inputFps,rendered:actual,generated:s.confirmed?added:0,ms:Math.round((s.ms||0)*10)/10,
            mode:view.upscale===false?'FG':levels[level],model:engine.modelName+(s.output?' · Video output':''),
            note:engine.liteNote||'',hdr:false,refresh:s.renderHz,adapter:engine.adapter,interpolating:s.confirmed,
            timing:'real '+((s.count-(s.skipped||0))*1000/duration).toFixed(1)+'/s, not seen by the page '+(s.unseen||0)+', skipped '+(s.skipped||0)+
              ', render '+(s.ms||0).toFixed(1)+' ms, views '+engine.views+', saving '+(engine.relief||0)+(engine.gpuMs?', GPU '+engine.gpuMs.toFixed(1)+' ms':'')+(engine.anatomy?' ('+engine.anatomy+')':'')+(engine.net?.ms?', Lite test '+engine.net.ms.toFixed(1)+' ms in '+(engine.net.pieces?.length||0)+' pieces':'')};
          s.unseen=s.skipped=0;
          if(s.output && now-s.outputStarted>30000)streamFailed.delete(v);
          report();
          // Only explicit Adaptive mode is allowed to switch reconstruction
          // presets. FG independently skips expired presentation slots.
          if(view.upscale===false || engine.lite || settings.mode!=='adaptive'){
            s.lastStats=now;s.count=s.miss=0;s.warm=false;
            return;
          }
          const dropped=v.getVideoPlaybackQuality().droppedVideoFrames;
          const decoderLoss=Math.max(0,dropped-s.lastDropped);
          s.lastDropped=dropped;
          s.badDecode=decoderLoss>Math.max(1,s.count*.06) ? (s.badDecode||0)+1 : 0;
          // Compiling shaders and changing fullscreen surfaces can take a
          // few frames. Reduce cost on sustained pressure, not a single resize.
          const pressure=s.miss>=Math.max(2,s.count*.06) || s.ms>s.interval*.88;
          s.overloaded=pressure && !s.warm ? (s.overloaded||0)+1 : 0;
          if(!s.warm && (s.badDecode>=2 || s.overloaded>=2 || s.ms>s.interval*1.35)){
            s.good=0;
            if(level===3 && engine.cascade)s.effort=1;
            else if(level===3 && engine.views===4)s.effort=0;
            else if(level>0)s.limit=level-1;
            else if(s.badDecode>=3 || s.overloaded>=3){fail(s,'Playback overloaded · retrying');return;}
          }else if(!s.miss && s.ms<s.interval*.52){
            s.good=(s.good||0)+1;
            if(s.good>=8){
              if(s.limit<modeIndex[settings.mode])s.limit++;
              else if(level===3 && s.effort<2)s.effort++;
              s.good=0;
            }
          }else s.good=0;
          s.warm=false;s.lastStats=now;s.count=s.miss=0;
        }catch(err){fail(s,err.name==='SecurityError'?'Video access restricted':err.message);}
      }
      s.resume=()=>{
        s.frozen=false;
        s.lastPresentation=0;s.outputStarted=performance.now();
        s.stillKey=null;
        s.lastStats=performance.now();s.lastExtra=engine.extra||0;s.confirmed=false;s.rates=null;s.lastSubmitted=s.output?(s.presented||0):(engine.submitted||0);
        s.mediaTime=s.lastNumber=s.tick=undefined;
        s.count=s.miss=0;
        engine.resetHistory();
        s.animation=requestAnimationFrame(refresh);
        s.callback=v.requestVideoFrameCallback(frame);
      };
      if(v.paused)still(s);
      else s.resume();
    }catch(err){
      if(err.name==='InvalidStateError' && s===session) {
        stop();
        failedSource=v.currentSrc;
        failedUntil=Date.now()+450;
        return;
      }
      fail(s,err.name==='SecurityError'?'Video access restricted':err.message);
    }
  }
  document.addEventListener('pointerdown',e=>{
    if(e.target instanceof HTMLVideoElement){lastVideo=e.target;lastInteraction=Date.now();scan();}
  },true);
  for(const event of ['playing','seeked','fullscreenchange','visibilitychange','leavepictureinpicture']){
    document.addEventListener(event,scan,true);
  }
  window.addEventListener('pagehide',()=>{stop();port?.disconnect();port=null;active=false;});
  let scanPending=false;
  function scheduleScan(){
    if(scanPending || !selected)return;
    scanPending=true;
    requestAnimationFrame(()=>{scanPending=false;scan();});
  }
  document.addEventListener('scroll',scheduleScan,{capture:true,passive:true});
  window.addEventListener('resize',scheduleScan);
  const timer=setInterval(scan,500);
  scan();
})();
