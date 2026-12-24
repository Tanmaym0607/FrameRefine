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
  let state,dragging,fixed='max',plain=false,shown='',lite=false;
  // The modes of Transformer Lite. Those of the CNN are in entries.
  const liteModes={always:'Always on',auto:'Adaptive'};
  const entries={
    architecture:{lite:'Transformer Lite',cnn:'CNN'},
    mode:{adaptive:'Adaptive',efficient:'Efficient',balanced:'Balanced',max:'Quality',aggressive:'Aggressive'},
    cadence:{off:'Off',adaptive:'Adaptive frame gen',fixed:'Fixed'},
    multiplier:{2:'2×',3:'3×',4:'4×',5:'5×',6:'6×'},
    power:{ac:'Plugged in only',always:'Always allow',off:'Disabled'}
  };
  const descriptions={
    architecture:{
      lite:'The small model for live video, taught by your own Transformer.',
      cnn:'The built-in network. Never switches to Transformer Lite.'
    },
    mode:{
      always:'Transformer Lite stays on, also when your PC cannot keep up. Then it gives up generated frames first.',
      auto:'Holds your frame rate first. Uses Transformer Lite when your PC can keep up, and the CNN when it cannot.',
      adaptive:'Holds your frame rate first. Uses the best CNN mode that your PC can keep up with.',
      efficient:'Small filters that follow the direction of each edge, with light cleanup. Lowest GPU load.',
      balanced:'An eight-channel neural network restores luminance detail when enlarging a source.',
      max:'16-channel reconstruction. Larger network with crisp edges and fine texture.',
      aggressive:'Combines neural predictions, corrects luminance and synthesizes fine texture using nearby patterns. Detail can be invented, particularly around text.'
    },
    saveNative:{default:'Leaves a video as it is when it already has as many pixels as the player, or more. No cleanup and no sharpening, so the graphics card can rest. Frame generation still works. Without the extension the size of a video is often unknown, and then it is still cleaned up.'},
    cadence:{
      off:'Play at the original frame rate. Scaling can stay on.',
      adaptive:'Adds as many frames as it takes to reach the target FPS. Auto follows the display refresh rate.',
      fixed:'Multiplies the frame rate of the video. The actual rate depends on your display and GPU.'
    }
  };
  const label=(id,name)=>'<span class="caption"><label for="'+id+'">'+name+'</label>'+(descriptions[id]?'<button class="info" aria-expanded="false" data-info="'+id+'" aria-label="About '+name+'">i</button>':'')+'</span>';
  const row=(id,name,control)=>'<div class="row" id="'+id+'Row">'+label(id,name)+'<div class="control">'+control+'</div></div><p hidden class="help" id="'+id+'Help"></p>';
  const options=id=>Object.entries(entries[id]).map(([v,title])=>'<option value="'+v+'">'+title+'</option>').join('');
  const select=(id,title)=>row(id,title,'<select name="'+id+'" id="'+id+'">'+options(id)+'</select>');
  const check=(id,name)=>'<label class="check">'+name+'<input type="checkbox" id="'+id+'"></label>';
  // Architecture and model side by side.
  const pair=(first,second)=>'<div class="pair">'+[first,second].map(([id,name])=>'<div id="'+id+'Row">'+label(id,name)+'<select name="'+id+'" id="'+id+'">'+options(id)+'</select></div>').join('')+'</div>'+
    [first,second].map(([id])=>'<p hidden class="help" id="'+id+'Help"></p>').join('');
  const slider=(id,name,min,max,step)=>row(id,name,'<input id="'+id+'" type="range" min="'+min+'" max="'+max+'" step="'+step+'"><output id="'+id+'Pct"></output>');
  const head=(title,key,shortcut)=>'<header><h2>'+title+'</h2>'+(key?'<button id="'+key+'" title="Toggle '+title+'"><span></span> · '+shortcut+'</button>':'')+'</header>';
  const scaleButton='<button id="scale" hidden>Scale</button>';
  if(!desktop)document.body.classList.add('popup');
  document.body.innerHTML=
    '<nav><button id="upscalingTab" aria-selected="true">'+(desktop?'Playback':'Upscaling')+'</button>'+
    '<button id="generationTab" aria-selected="false">'+(desktop?'Image & video':'Frame generation')+'</button>'+
    '<button id="settingsTab" aria-selected="false">Settings</button>'+
    '<span class="end"><kbd>Shift + Alt + S</kbd><button id="togglePair">Pause</button>'+(desktop?'<button id="update" hidden>Restart to update</button>'+scaleButton:'')+'</span></nav>'+
    '<main id="video" data-tab="quality"><div class="status"><b id="status">Connecting…</b><span id="info"></span><button id="resume" hidden>Start FrameRefine</button>'+(desktop?'':scaleButton)+'</div>'+
    '<section class="grid" id="settings"><div class="stack generation"><article>'+
    head('Frame generation','toggleFG','Ctrl+Shift+F')+select('cadence','Type')+
    select('multiplier','Multiplier')+row('dynamicFps','Target FPS','<input type="number" placeholder="Auto" id="dynamicFps" min="1" max="1000" step="1"><button id="autoCap">Auto</button>')+
    check('fgIndicator','Show indicator')+'<p class="note" id="generationInfo"></p></article></div>'+
    '<div class="stack quality"><article>'+head('Scaling','toggleUpscale','Ctrl+Shift+X')+
    pair(['architecture','Architecture'],['mode','Mode'])+row('saveNative','Save compute at native resolution','<input type="checkbox" id="saveNative">')+check('compare','Split preview')+slider('split','Original side',1,99,1)+check('indicator','Show indicator')+
    '<p id="qualityNote" class="note"></p></article></div></section></main>'+
    '<main id="options" hidden><section class="grid" id="optionCards"><div class="stack">'+
    '<article>'+head('General')+select('power','Power')+check('showFps','Show FPS (input / output)')+
    (desktop?check('startup','Open on Windows startup'):'')+'</article>'+
    (desktop?'<article>'+head('Updates')+check('autoUpdate','Update automatically')+
    '<div class="row"><span class="caption" id="version"></span><button id="checkUpdate">Check now</button></div>'+
    '<div id="updateProgress" hidden><i></i></div><p class="note" id="updateNote" role="status"></p></article>':'')+'</div>'+
    '<div class="stack"><article>'+head('Video sources')+
    (desktop?check('players','Enhance videos without the extension'):check('hdrPriority','RTX Video HDR compatibility'))+
    check('nativeHdr','Upscale native HDR in fullscreen')+
    '<p id="hdrNote" class="note"></p></article></div></section>'+
    '<div class="links"><span id="connection"></span>'+(desktop?'<button id="folder">Open extension folder ↗</button>':'')+'</div>'+
    (desktop?'<details><summary>Playback details & shortcuts</summary><p class="note" id="gpu"></p><p class="note" id="shortcuts"></p></details>':'')+
    '</main><main id="studio" hidden></main>';
  const show=(id,on)=>$(id).hidden=!on;
  // 0: playback, 1: image and video files or frame generation, 2: settings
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
  // Lite can be chosen when its file is there.
  const option=$('architecture').querySelector('[value=lite]');
  const offer=()=>{option.disabled=!lite;option.textContent='Transformer Lite'+(lite?'':' · file missing');};
  offer();
  fetch('models/lite.frl',{cache:'no-store'}).then(r=>{lite=r.ok;offer();if(state)render(state);}).catch(()=>{});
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
      if(id==='architecture'){
        // See liteWish in engine.js for what the host keeps.
        change('architecture',v==='lite'?'transformer':plain?'plain':'cnn');
        change('mode',v==='lite' || plain?'adaptive':fixed);
      }
      else if(id==='mode'){
        change('architecture',{always:'transformer',auto:'cnn',adaptive:'plain'}[v]||'cnn');
        change('mode',['always','auto','adaptive'].includes(v)?'adaptive':v);
      }
      else if(id==='cadence')change('frames',v==='off'?1:v==='adaptive'?0:Math.max(2,state.settings.lastFrames||2));
      else if(id==='multiplier')change('frames',+v);
      else if(id==='startup'||id==='hdrPriority')post(id,null,v);
      else if(id==='compare'){
        // Start a comparison in the middle. At 99% the picture looks unprocessed.
        if(v && (state.settings.split>85 || state.settings.split<15))change('split',50);
        change(id,v);
      }
      else change(id,['dynamicFps','split'].includes(id)?+v:v);
    };
  }
  $('dynamicFps').onkeydown=e=>{
    if(e.key==='Enter'&&e.target.reportValidity())e.target.blur();
    if(e.key==='Escape'){e.target.value=state.settings.dynamicFps||'';e.target.blur();}
  };
  // Laptops with two graphics chips can run the browser on the slower one.
  const chip=name=>({nvidia:'NVIDIA graphics',amd:'AMD graphics',intel:'Intel graphics',qualcomm:'Qualcomm graphics'})[String(name||'').split(' · ').pop().toLowerCase()]||'';
  // Whether the video is enlarged. A player in a page is often smaller than its
  // video, and then there is nothing to enlarge.
  const numbers=text=>(String(text||'').match(/\d+/g)||[]).map(Number);
  function picture(m){
    const [w,h]=numbers(m.source),[ow,oh]=numbers(m.output),[pw]=numbers(m.viewport);
    if(!w || !ow)return '';
    if(m.mode==='FG')return m.source+(state.settings.upscale?', already as sharp as the player':', scaling is off');
    if(ow>w*1.01 || oh>h*1.01)return 'Upscaled '+m.source+' → '+m.output+(pw && pw<ow*.98?', shown at '+m.viewport:'');
    return 'Not upscaled, only sharpened: the video has '+m.source+(pw && pw<w*.99?' and the player '+m.viewport:', as many as the player');
  }
  const route=m=>({'SDR video output':'Extension, video output for RTX Video HDR',
    'Screen capture':'Screen capture'+(m.hdr?' in HDR':'')})[m.path]||m.path||m.mode;
  function render(data){
    state=data;
    const s=data?.settings,m=data?.stats;
    show('settings',!!s);show('optionCards',!!s);show('resume',!s&&!desktop);
    // The desktop app owns the countdown, so it keeps running if this closes.
    const scale=s&&data.scale;
    // Another program can own Shift + Alt + S. Then show the one that works.
    const usual='Shift + Alt + S',key=scale?.key??usual;
    const badge=document.querySelector('kbd');
    badge.textContent=key;badge.style.display=key?'':'none';
    const how=key===usual?'':usual+' is in use by another app. ';
    show('scale',!!scale && (!desktop || $('studio').hidden));
    if(scale){
      $('scale').textContent=scale.count?'Cancel · '+scale.count:scale.on?'Unscale':'Scale';
      $('scale').classList.toggle('on',scale.on && !scale.count);
      $('scale').title=scale.count?'Cancel':scale.on?'Stop scaling':'Scale the window in front after 5 seconds';
    }
    if(!s){$('status').textContent='Disconnected';$('info').textContent='Start the desktop app.';return;}
    const fg=s.frames!==1,on=!!s.upscale||fg;
    // Without the file, show what really runs.
    const adaptive=s.mode==='adaptive',architecture=adaptive && s.architecture!=='plain' && lite?'lite':'cnn';
    if(!adaptive)fixed=s.mode==='experimental'?'aggressive':s.mode;
    // What the CNN goes back to after a time with Lite.
    if(architecture==='cnn')plain=adaptive;
    const mode=architecture==='lite'?s.architecture==='transformer'?'always':'auto':adaptive?'adaptive':fixed;
    if(shown!==architecture){
      shown=architecture;
      $('mode').innerHTML=Object.entries(architecture==='lite'?liteModes:entries.mode).map(([v,title])=>'<option value="'+v+'">'+title+'</option>').join('');
    }
    const fields={...s,architecture,mode,cadence:!fg?'off':s.frames===0?'adaptive':'fixed',
      multiplier:Math.max(2,s.frames),dynamicFps:s.dynamicFps||'',showFps:s.showFps??s.indicator,fgIndicator:s.fgIndicator??s.indicator,startup:data.startup,hdrPriority:data.hdrPriority};
    for(const [key,value] of Object.entries(fields)){
      const input=$(key);if(!input||dragging===key)continue;
      if(input.type==='checkbox')input.checked=!!value;
      else if(input.matches('select,input') && !(input.type==='number'&&input===document.activeElement)){
        if(input.value!==String(value))input.value=value;
        if(input.type==='range')$(key+'Pct').textContent=value+'%';
      }
    }
    for(const key of Object.keys(descriptions))if($(key) && !$(key+'Help').hidden)hint(key);
    for(const [id,enabled] of [['toggleUpscale',s.upscale],['toggleFG',fg]]){
      $(id).querySelector('span').textContent=enabled?'On':'Off';
      $(id).setAttribute('aria-pressed',enabled);
    }
    $('togglePair').disabled=!on;
    $('togglePair').textContent=s.suspended?'Resume':'Pause';
    show('splitRow',s.upscale && s.compare);
    show('multiplierRow',s.frames>1);show('dynamicFpsRow',s.frames===0);
    for(const key of Object.keys(descriptions))if($(key+'Row')?.hidden){$(key+'Help').hidden=true;document.querySelector('[data-info="'+key+'"]').setAttribute('aria-expanded',false);}
    $('generationInfo').textContent=!fg?'Original frame rate':m?.interpolating?'Generating intermediate frames':'Built-in motion interpolation';
    $('qualityNote').textContent=descriptions.mode[mode];
    if(s.upscale && architecture!=='cnn'){
      const playing=m?.state==='Active' && !!m.model;
      $('qualityNote').textContent=playing && (m.note || m.model.startsWith('Transformer') && 'Transformer Lite is running.') || descriptions.mode[mode];
    }
    $('hdrNote').textContent=s.nativeHdr?'HDR videos are upscaled in full screen only.':'HDR videos are left as they are.';
    const active=data.enabled && m?.state==='Active';
    $('status').classList.toggle('on',!!active);
    $('status').textContent=s.suspended?'Paused':!data.enabled?'Inactive':m?.state||'Ready';
    $('info').textContent=data.error|| (s.suspended?how+'Press Scale'+(key?', or '+key+' over your video.':'.'):s.power==='off'?'Power policy disabled':s.power==='ac'&&!data.online?'Waiting for AC power':!on?'Both effects off':
      m?.state==='Active'?[picture(m),m.fps+' → '+m.rendered+' FPS',route(m),chip(m.adapter)].filter(Boolean).join('   ·   '):
      m?.state==='Paused' && picture(m)?[m.reason,picture(m)].filter(Boolean).join(' · '):
      m?.reason||(desktop&&data.connections?'Browser connected. Bring a playing video into view.':'Waiting for visible video'));
    if(active && s.compare && s.upscale && s.split>=85)$('info').textContent='Split preview shows the original on '+s.split+'% of the picture. Turn it off to see the upscaling.';
    if(scale?.count){
      $('status').textContent='Scaling in '+scale.count;
      $('info').textContent='Switch to your video or game now.';
    }else if(scale?.notice && !scale.on && !data.error)$('info').textContent=scale.notice;
    $('connection').textContent=(data.online?'Plugged in':'On battery')+'   ·   '+(desktop?(data.connections?'Browser connected':'Desktop ready'):key?key+' scales or unscales':'');
    if(desktop){
      show('update',!!data.updateReady);
      const u=data.update||{};
      $('version').textContent='Version '+(u.current||'');
      $('checkUpdate').disabled=u.state==='checking'||u.state==='downloading';
      show('updateProgress',u.state==='downloading');
      $('updateProgress').firstChild.style.width=(u.percent||0)+'%';
      $('updateNote').textContent=u.text || (s.autoUpdate?'New versions from GitHub install on their own when no video is playing.':'New versions are not installed on their own.');
      $('gpu').textContent=[m?.model,m?.adapter,m?.ms?m.ms+' ms':'',m?.viewport?'Player '+m.viewport:'',data.gpu].filter(Boolean).join(' · ');
      $('shortcuts').textContent=data.captureHint;
    }
  }
  if(desktop){
    port?.addEventListener('message',event=>{if(!event.data?.ai)render(event.data);});post('ready');
  }else{
    port.onMessage.addListener(render);
    port.onDisconnect.addListener(()=>render({offline:true}));
  }
})();
