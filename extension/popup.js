(() => {
  const desktop=location.hostname==='dashboard.framerefine.local';
  const $=id=>document.getElementById(id);
  // This page always comes from disk. Restart an older worker after an update.
  if(!desktop)fetch(chrome.runtime.getURL('manifest.json'),{cache:'no-store'}).then(r=>r.json()).then(disk=>{
    if(disk.version && disk.version!==chrome.runtime.getManifest().version)chrome.runtime.reload();
  }).catch(()=>{});
  const port=desktop?window.chrome?.webview:chrome.runtime.connect({name:'popup'});
  const post=(type,field,value)=>port?.postMessage({type,field,value});
  const change=(field,value)=>post('change',field,value);
  let state,dragging;
  const entries={
    mode:{off:'Off',efficient:'Efficient',balanced:'Balanced',max:'Max Quality',aggressive:'Aggressive',adaptive:'Adaptive'},
    preset:{detail:'Prioritize detail',stability:'Prioritize stability'},
    fgEngine:{off:'Off',builtin:'FrameRefine',lsfg:'LSFG 4.0 · local players'},
    cadence:{fixed:'Fixed',adaptive:'Adaptive'},
    multiplier:{2:'2×',3:'3×',4:'4×',5:'5×',6:'6×'},
    power:{ac:'Plugged in only',always:'Always allow',off:'Disabled'},
    captureApi:{1:'DXGI',0:'Windows capture'},
    latency:{1:'1 frame',2:'2 frames',3:'3 frames'}
  };
  const descriptions={
    mode:{
      off:'Keep the source picture. Frame generation can stay enabled.',
      efficient:'Fast spatial reconstruction with light cleanup. Lowest GPU load.',
      balanced:'An eight-channel neural network restores luminance detail when enlarging a source.',
      max:'16-channel reconstruction with a choice of texture detail or temporal stability.',
      aggressive:'Combines neural predictions, corrects luminance and synthesizes fine texture using nearby patterns. Detail can be invented, particularly around text.',
      adaptive:'Automatically switches between Efficient, Balanced, Max Quality and Aggressive according to GPU time. Fixed presets stay locked.'
    },
    fgEngine:{
      off:'Play at the original frame rate while retaining your selected upscaler.',
      builtin:'FrameRefine estimates motion between frames. Supports windowed and fullscreen playback.',
      lsfg:'LSFG runs in focused fullscreen local players. Exit its separate tray app first. Browsers use FrameRefine with the same FPS target to prevent black screens.'
    },
    cadence:{fixed:'Request an integer number of output frames per input frame. The actual rate depends on your display and GPU.',adaptive:'Set a target FPS. Auto follows display refresh. This controls frame generation independently from upscaling.'},
    preset:{detail:'Emphasize edges and fine texture.',stability:'Blend more motion-aligned history to reduce shimmer.'},
    captureApi:{0:'Windows Graphics Capture gets the selected window. Use DXGI to include a separate local enhancement overlay.',1:'Desktop Duplication captures the visible display. Use this for layered local video players.'},
    latency:{default:'Maximum queued frames. A shorter queue can reduce delay. A longer queue can help pacing.'},
    flowScale:{default:'Resolution used for motion estimation. Higher values may improve boundaries at a higher GPU cost.'}
  };
  const label=(id,name)=>'<span class="caption"><label for="'+id+'">'+name+'</label>'+(descriptions[id]?'<button class="info" aria-expanded="false" data-info="'+id+'" aria-label="About '+name+'">i</button>':'')+'</span>';
  const row=(id,name,control)=>'<div class="row" id="'+id+'Row">'+label(id,name)+'<div class="control">'+control+'</div></div><p hidden class="help" id="'+id+'Help"></p>';
  const options=id=>Object.entries(entries[id]).map(([v,title])=>'<option value="'+v+'">'+title+'</option>').join('');
  const select=(id,title)=>row(id,title,'<select name="'+id+'" id="'+id+'">'+options(id)+'</select>');
  const check=(id,name)=>'<label class="check">'+name+'<input type="checkbox" id="'+id+'"></label>';
  const slider=(id,name,min,max,step)=>row(id,name,'<input id="'+id+'" type="range" min="'+min+'" max="'+max+'" step="'+step+'"><output id="'+id+'Pct"></output>');
  const head=(title,key,shortcut)=>'<header><h2>'+title+'</h2>'+(key?'<button id="'+key+'" title="Toggle '+title+'"><span></span> · '+shortcut+'</button>':'')+'</header>';
  const scaleButton='<button id="scale" hidden>Scale</button>';
  if(!desktop)document.body.classList.add('popup');
  document.body.innerHTML=
    '<nav><button id="upscalingTab" aria-selected="true">'+(desktop?'Playback':'Upscaling')+'</button>'+
    '<button id="generationTab" aria-selected="false">'+(desktop?'Image processing':'Frame generation')+'</button>'+
    '<button id="settingsTab" aria-selected="false">Settings</button>'+
    '<span class="end"><kbd>Shift + Alt + S</kbd><button id="togglePair">Pause</button>'+(desktop?'<button id="update" hidden>Restart to update</button>'+scaleButton:'')+'</span></nav>'+
    '<main id="video" data-tab="quality"><div class="status"><b id="status">Connecting…</b><span id="info"></span><button id="resume" hidden>Start FrameRefine</button>'+(desktop?'':scaleButton)+'</div>'+
    '<section class="grid" id="settings"><div class="stack generation"><article>'+
    head('Frame generation','toggleFG','Ctrl+Shift+F')+select('fgEngine','Type')+select('cadence','Mode')+
    select('multiplier','Multiplier')+row('dynamicFps','Target FPS','<input type="number" placeholder="Auto" id="dynamicFps" min="1" max="1000" step="1"><button id="autoCap">Auto</button>')+
    slider('flowScale','Flow scale',25,100,5)+check('fgIndicator','Show indicator')+'<p class="note" id="generationInfo"></p></article></div>'+
    '<div class="stack quality"><article>'+head('Scaling','toggleUpscale','Ctrl+Shift+X')+
    select('mode','Type')+select('preset','Priority')+check('compare','Split preview')+slider('split','Original side',1,99,1)+check('indicator','Show indicator')+
    '<p id="qualityNote" class="note"></p></article></div></section></main>'+
    '<main id="options" hidden><section class="grid" id="optionCards"><div class="stack">'+
    '<article>'+head('General')+select('power','Power')+check('showFps','Show FPS (input / output)')+
    (desktop?check('startup','Open on Windows startup'):'')+'</article>'+
    (desktop?'<article>'+head('Updates')+check('autoUpdate','Update automatically')+
    '<div class="row"><span class="caption" id="version"></span><button id="checkUpdate">Check now</button></div>'+
    '<div id="progress" hidden><i></i></div><p class="note" id="updateNote" role="status"></p></article>':'')+'</div>'+
    '<div class="stack"><article>'+head('Video sources')+
    (desktop?check('players','Enhance players and browsers without the extension'):check('hdrPriority','RTX Video HDR compatibility'))+
    check('nativeHdr','Upscale native HDR in fullscreen')+check('originalSdr','Original video on HDR displays')+
    '<p id="hdrNote" class="note"></p></article>'+
    '<article id="nativeCards">'+head('LSFG capture')+select('captureApi','Capture API')+select('latency','Max latency')+
    check('lsHdr','HDR support')+'<p class="note">For LSFG 4.0 with local players. Default sync, queue target 1, G-Sync support.</p></article></div></section>'+
    '<div class="links"><span id="connection"></span>'+(desktop?'<button id="folder">Open extension folder ↗</button>':'')+'</div>'+
    (desktop?'<details><summary>Playback details & shortcuts</summary><p class="note" id="gpu"></p><p class="note" id="shortcuts"></p></details>':'')+
    '</main><main id="studio" hidden></main>';
  const show=(id,on)=>$(id).hidden=!on;
  // 0: playback, 1: image processing or frame generation, 2: settings
  function tab(index){
    ['upscalingTab','generationTab','settingsTab'].forEach((id,i)=>$(id).setAttribute('aria-selected',i===index));
    const studio=desktop && index===1;
    show('video',index!==2 && !studio);show('options',index===2);show('studio',studio);
    if(desktop){
      show('togglePair',!studio);show('scale',!studio&&!!state?.scale);
      document.querySelector('kbd').hidden=studio;
      if(studio)window.openImageStudio(state);
    }else if(index!==2)$('video').dataset.tab=index?'generation':'quality';
  }
  $('upscalingTab').onclick=()=>tab(0);
  $('generationTab').onclick=()=>tab(1);
  $('settingsTab').onclick=()=>tab(2);
  $('scale').onclick=()=>post('scale');
  if(desktop){$('update').onclick=()=>post('update');$('checkUpdate').onclick=()=>post('checkUpdate');}
  for(const key of ['toggleFG','toggleUpscale','togglePair','folder'])if($(key))$(key).onclick=()=>post(key);
  $('resume').onclick=async()=>{
    try{
      const reply=await chrome.runtime.sendNativeMessage('com.framerefine.desktop',{type:'resume'});
      if(reply?.settings){render(reply);post('reconnect');}
    }catch{$('info').textContent='Start FrameRefine from the Windows Start menu.';}
  };
  function hint(id){
    const help=descriptions[id];
    $(id+'Help').textContent=help[$(id).value]||help.default;
  }
  for(const button of document.querySelectorAll('[data-info]'))button.onclick=()=>{
    const id=button.dataset.info;
    const help=$(id+'Help');hint(id);help.hidden=!help.hidden;
    button.setAttribute('aria-expanded',!help.hidden);
  };
  $('autoCap').onclick=()=>change('dynamicFps',0);
  for(const el of document.querySelectorAll('#settings select,#settings input,#options select,#options input')){
    const id=el.id;
    if(el.type==='range'){
      el.onpointerdown=()=>dragging=id;
      el.onlostpointercapture=()=>dragging=null;
      el.oninput=()=>{$(id+'Pct').textContent=el.value+'%';if(id==='split')change(id,+el.value);};
    }
    el.onchange=()=>{
      if(!el.reportValidity())return;
      const v=el.type==='checkbox'?el.checked:el.value;
      if(id==='mode' && v==='off')change('upscale',false);
      else if(id==='fgEngine' && v==='off')change('frames',1);
      else if(id==='fgEngine'){
        change(id,v);
        if(state.settings.frames===1)change('frames',state.settings.lastFrames??0);
      }
      else if(id==='cadence')change('frames',v==='adaptive'?0:Math.max(2,state.settings.lastFrames||2));
      else if(id==='multiplier')change('frames',+v);
      else if(id==='startup'||id==='hdrPriority')post(id,null,v);
      else if(id==='compare'){
        // Start a comparison in the middle. At 99% the picture looks unprocessed.
        if(v && (state.settings.split>85 || state.settings.split<15))change('split',50);
        change(id,v);
      }
      else change(id,['flowScale','dynamicFps','split','latency','captureApi'].includes(id)?+v:v);
    };
  }
  $('dynamicFps').onkeydown=e=>{
    if(e.key==='Enter'&&e.target.reportValidity())e.target.blur();
    if(e.key==='Escape'){e.target.value=state.settings.dynamicFps||'';e.target.blur();}
  };
  function render(data){
    state=data;
    const s=data?.settings,m=data?.stats;
    show('settings',!!s);show('optionCards',!!s);show('resume',!s&&!desktop);
    // The desktop app owns the countdown, so it keeps running if this closes.
    const scale=s&&data.scale;
    show('scale',!!scale && (!desktop || $('studio').hidden));
    if(scale){
      $('scale').textContent=scale.count?'Cancel · '+scale.count:scale.on?'Unscale':'Scale';
      $('scale').classList.toggle('on',scale.on && !scale.count);
      $('scale').title=scale.count?'Cancel':scale.on?'Stop scaling':'Scale the window in front after 5 seconds';
    }
    if(!s){$('status').textContent='Disconnected';$('info').textContent='Start the desktop app.';return;}
    const fg=s.frames!==1,external=s.fgEngine==='lsfg',on=!!s.upscale||fg;
    const fields={...s,mode:s.upscale?(s.mode==='experimental'?'aggressive':s.mode):'off',cadence:s.frames===0?'adaptive':'fixed',
      multiplier:Math.max(2,s.frames),dynamicFps:s.dynamicFps||'',showFps:s.showFps??s.indicator,fgIndicator:s.fgIndicator??s.indicator,fgEngine:fg?s.fgEngine:'off',startup:data.startup,hdrPriority:data.hdrPriority};
    for(const [key,value] of Object.entries(fields)){
      const input=$(key);if(!input||dragging===key)continue;
      if(input.type==='checkbox')input.checked=!!value;
      else if(input.matches('select,input') && !(input.type==='number'&&input===document.activeElement)){
        if(input.value!==String(value))input.value=value;
        if(input.type==='range')$(key+'Pct').textContent=value+'%';
      }
    }
    for(const key of Object.keys(descriptions))if(!$(key+'Help').hidden)hint(key);
    for(const [id,enabled] of [['toggleUpscale',s.upscale],['toggleFG',fg]]){
      $(id).querySelector('span').textContent=enabled?'On':'Off';
      $(id).setAttribute('aria-pressed',enabled);
    }
    $('togglePair').disabled=!on;
    $('togglePair').textContent=s.suspended?'Resume':'Pause';
    show('presetRow',s.upscale && s.mode==='max');
    show('splitRow',s.upscale && s.compare);
    show('cadenceRow',fg);show('multiplierRow',fg && s.frames>1);
    show('dynamicFpsRow',s.frames===0);show('flowScaleRow',fg && external);
    show('nativeCards',desktop || external);
    for(const key of Object.keys(descriptions))if($(key+'Row').hidden){$(key+'Help').hidden=true;document.querySelector('[data-info="'+key+'"]').setAttribute('aria-expanded',false);}
    $('generationInfo').textContent=!fg?'Original frame rate':external?data.lsfgStatus||'Use a focused fullscreen video.':m?.interpolating?'Generating intermediate frames':'Built-in motion interpolation';
    $('qualityNote').textContent=s.compare&&s.upscale?s.split+'% of the picture is the original, '+(100-s.split)+'% is enhanced. Turn off Split preview to enhance everything.':descriptions.mode[fields.mode];
    $('hdrNote').textContent=s.originalSdr?'Both effects pause on HDR displays.':s.nativeHdr?'Fullscreen HDR uses Windows HDR capture. SDR uses the separate RTX Video HDR path.':'Native HDR stays in the original player.';
    const active=data.enabled && (m?.state==='Active'||data.lsfgActive);
    $('status').classList.toggle('on',!!active);
    $('status').textContent=s.suspended?'Paused':!data.enabled?'Inactive':data.lsfgActive?'LSFG active':m?.state||'Ready';
    $('info').textContent=data.error|| (s.suspended?'Press Shift + Alt + S in the player to resume.':s.power==='off'?'Power policy disabled':s.power==='ac'&&!data.online?'Waiting for AC power':!on?'Both effects off':
      m?.state==='Active'?[m.source+' → '+m.output,data.lsfgActive?'LSFG external':m.fps+' → '+m.rendered+' FPS',m.path||m.mode].join('   ·   '):
      m?.reason||(desktop&&data.connections?'Browser connected. Bring a playing video into view.':'Waiting for visible video'));
    if(active && s.compare && s.upscale && s.split>=85)$('info').textContent='Split preview shows the original on '+s.split+'% of the picture. Turn it off to see the upscaling.';
    if(scale?.count){
      $('status').textContent='Scaling in '+scale.count;
      $('info').textContent='Switch to your video or game now.';
    }else if(scale?.notice && !scale.on && !data.error)$('info').textContent=scale.notice;
    $('connection').textContent=(data.online?'Plugged in':'On battery')+'   ·   '+(desktop?(data.connections?'Browser connected':'Desktop ready'):'Shift + Alt + S toggles both effects');
    if(desktop){
      show('update',!!data.updateReady);
      const u=data.update||{};
      $('version').textContent='Version '+(u.current||'');
      $('checkUpdate').disabled=u.state==='checking'||u.state==='downloading';
      show('progress',u.state==='downloading');
      $('progress').firstChild.style.width=(u.percent||0)+'%';
      $('updateNote').textContent=u.text || (s.autoUpdate?'New versions from GitHub install on their own when no video is playing.':'New versions are not installed on their own.');
      $('gpu').textContent=[m?.model,m?.adapter,m?.ms?m.ms+' ms':'',m?.viewport?'Player '+m.viewport:'',data.gpu].filter(Boolean).join(' · ');
      $('shortcuts').textContent=data.captureHint;
    }
  }
  if(desktop){
    port?.addEventListener('message',event=>render(event.data));post('ready');
  }else{
    port.onMessage.addListener(render);
    port.onDisconnect.addListener(()=>render({offline:true}));
  }
})();
