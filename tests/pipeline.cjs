// The real player.js, content.js and engine.js in virtual time, between a
// simulated source and a simulated GPU. Every actor has its own clock: capture
// thread, main thread of the page, GPU and display. Nothing is drawn.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const turn=()=>new Promise(r=>setImmediate(r));
const texture=()=>({createView(){return{of:this}},destroy(){this.dead=true;}});
// Transformer Lite at 1920 x 1080 on an RTX 5060 laptop: ms of its 17 steps,
// 6.67 together, and of what a real frame with Lite does besides.
const liteSteps=[.25,.35,.45,.45,.45,.45,...Array(7).fill(.38),.45,.45,.45,.5].map((n,_,all)=>n*6.67/all.reduce((a,b)=>a+b));
const besides={decode:.4,playerDecode:.4,playerPacked:.4,fgTidy:.4,liteCarry:.2,liteShow:.7,fgFinish:.3};

// lite: ms of each step of Transformer Lite at 1920 x 1080, in a playing video.
// ack: ms until the page hears that the GPU is done.
// guess: what its test on the idle card says. whole: not in pieces.
// gpu is then the price of the CNN, before Lite is ready and after it gave up.
function world({dir,hz,gpu,extra,draw,transfer,lite,guess=lite,whole,ack=.3,slow=transfer*.1,fast=transfer*.1}){
  const w={main:0,free:0,raf:[],renders:[],pictures:[],pieces:[],problems:new Set(),open:0,saved:0,tests:0,source:0,shownSource:0,upload(){}};
  let events=[],order=0,work=0,drew=false;
  w.at=(time,run)=>{events.push({time,run,order:order++});};
  w.pump=async until=>{
    for(;;){
      let next=null;
      for(const e of events)if(!next || e.time<next.time || e.time===next.time && e.order<next.order)next=e;
      if(!next || next.time>until)break;
      events.splice(events.indexOf(next),1);
      w.main=Math.max(w.main,next.time);
      await next.run();
      await turn();
    }
  };
  w.frame=async now=>{
    w.main=Math.max(w.main,now);
    for(const f of w.raf.splice(0))f?.(now);
    await turn();
  };
  // Acts once a real frame with Lite is on its way in pieces.
  w.act=(time,run)=>w.at(time,function look(){
    if(w.engine?.job)return run();
    // A frame can also go at once, when there is enough time before a refresh.
    if(w.main>time+150)return run();
    w.at(w.main+.1,look);
  });
  // No new pictures. Everything that was started has to end.
  w.hung=async end=>{
    const {engine}=w,tick=1000/hz;
    for(let t=end;t<end+500;t+=tick){await w.pump(t);await w.frame(t);}
    return [engine.job && 'job',engine.pending && 'pending '+engine.pending,engine.busy && 'busy',w.open && w.open+' finished()'].filter(Boolean).join();
  };
  // What one submission reads and writes. The shader says which binding is which.
  const pipeline=({label,compute})=>({label,writes:compute?.module.writes||[],getBindGroupLayout:()=>({})});
  const unfinished=new Set();
  function check(sent){
    const show=!sent.dispatches || sent.names.has('fgMoment');
    for(const {pipeline:{label,writes},group} of sent.steps){
      const own=group.map(({binding,resource})=>({t:resource.of,out:writes.includes(binding)})).filter(({t})=>t);
      if(own.some(({t})=>t.dead))w.problems.add(label+' uses a texture that is gone');
      if(own.some(({t,out})=>out && own.some(o=>!o.out && o.t===t)))w.problems.add(label+' reads and writes the same texture');
      if(show && own.some(({t,out})=>!out && unfinished.has(t)))w.problems.add(label+' shows an unfinished picture');
      if(sent.lite)for(const {t,out} of own)if(out)unfinished.add(t);
    }
  }
  const device={limits:{maxTextureDimension2D:16384},features:new Set(lite?['shader-f16']:[]),lost:new Promise(()=>{}),destroy(){},
    createTexture:texture,createBuffer:()=>({destroy(){},unmap(){},getMappedRange:()=>new ArrayBuffer(0),mapAsync:()=>new Promise(r=>w.at(w.free+.3,()=>r()))}),createSampler:()=>({}),createShaderModule:({code})=>({writes:[...code.matchAll(/@binding\((\d+)\)\s*var\s+\w+\s*:\s*texture_storage/g)].map(m=>+m[1])}),
    createBindGroup:({entries})=>entries,createComputePipelineAsync:async o=>pipeline(o),createRenderPipelineAsync:async o=>pipeline(o),
    importExternalTexture:()=>({}),
    createCommandEncoder:()=>{
      const sent={dispatches:0,lite:0,names:new Set(),steps:[]};
      let now;
      const note=()=>{sent.names.add(now.pipeline.label);sent.steps.push(now);};
      const pass={setPipeline(pipeline){now={pipeline};},setBindGroup(_,group){now.group=group;},dispatchWorkgroups(){sent.dispatches++;note();},draw:note,end(){},
        lite(ms){sent.lite+=ms;sent.dispatches++;}};
      return {copyBufferToTexture(){sent.upload=true;},beginComputePass:()=>pass,beginRenderPass:()=>pass,finish:()=>sent};
    },
    // One queue, in order. A submission is priced by what it holds.
    queue:{writeBuffer(){},
      writeTexture(_,memory,layout){
        // Copies on the page's thread, then again on the GPU's own queue.
        w.main+=transfer*.5;work+=slow;w.upload(layout);
      },
      submit([sent]){
        if(sent.upload){w.main+=transfer*.5;work+=fast;return;}
        const end=sent.names.has('liteShow'),piece=sent.lite>0 || end,real=piece || sent.dispatches>3;
        if(sent.names.has('liteCarry'))unfinished.clear();
        check(sent);
        if(end)unfinished.clear();
        let price=real?gpu*(w.engine.views>1?extra:1):draw;
        if(piece){
          price=sent.lite+(end && drew?draw:0);
          for(const name of sent.names)price+=besides[name]||0;
          w.pieces.push(price);
        }
        w.free=Math.max(w.free,w.main)+price+work;work=0;
        if(piece?end:real)w.renders.push(w.main);
        if(!real || drew)w.pictures.push(w.free);
        drew=false;
      },
      onSubmittedWorkDone:()=>{const done=w.free;return new Promise(r=>w.at(Math.max(done,w.main)+ack,()=>r()));}}};
  const context={configure(c){this.config=c;},getConfiguration(){return this.config;},unconfigure(){},getCurrentTexture:()=>{drew=true;return texture();}};
  w.canvas=()=>({width:0,height:0,style:{cssText:''},getContext:()=>context});
  const store=new Map();
  const scope=w.scope={atob,console:{log(){},warn(){},error:console.error},setTimeout:(f,ms=0)=>w.at(w.main+Math.max(ms,.1),f),clearTimeout(){},queueMicrotask,
    requestAnimationFrame:f=>w.raf.push(f),cancelAnimationFrame(){},performance:{now:()=>w.main},
    localStorage:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)},addEventListener(){},
    matchMedia:()=>({matches:true,addEventListener(){}}),navigator:{gpu:{
      getPreferredCanvasFormat:()=>'bgra8unorm',requestAdapter:async()=>({info:{vendor:'model'},features:device.features,requestDevice:async()=>device})}},
    GPUTextureUsage:{COPY_DST:2,TEXTURE_BINDING:4,STORAGE_BINDING:8,COPY_SRC:1},GPUBufferUsage:{UNIFORM:64,COPY_DST:8,STORAGE:128,MAP_WRITE:2,COPY_SRC:4},GPUMapMode:{WRITE:2},
    FrameRefineIndicator:class{constructor(){this.counter={remove(){}};}update(){}remove(){}}};
  const wait=ms=>new Promise(r=>w.at(w.main+ms,()=>r()));
  // lite.js without shaders. The file itself comes the usual way, from fetch or
  // from the worker of the extension.
  if(lite)Object.assign(scope,{atob,fetch:async()=>({ok:true,arrayBuffer:async()=>new ArrayBuffer(8)}),FrameRefineLite:class{
    static parse(data){if(!data.byteLength)throw Error('Empty');return {};}
    constructor(device,model,width,height){Object.assign(this,{width,height,share:width*height/(1920*1080),steps:lite});}
    async prepare(){await wait(30);if(this.closed)throw Error('Closed');this.result=texture();return this;}
    async measure(){w.tests++;await wait(80);if(this.closed)throw Error('Closed');return guess.map(ms=>ms*this.share);}
    record(pass,feed,from=0,to=lite.length){
      for(let i=from;i<to;i++)pass.lite(lite[i]*this.share);
      if([...Object.values(feed).map(view=>view.of),this.result].some(t=>t.dead))w.problems.add('Lite uses a texture that is gone');
    }
    destroy(){this.closed=true;this.result?.destroy();}
  }});
  scope.window=scope.globalThis=scope;
  vm.createContext(scope);
  // Notes which slot goes to the GPU instead of copying it.
  w.fill=layout=>w.upload(layout);
  vm.runInContext('globalThis.Uint8Array=class extends Uint8Array{subarray(offset){return {offset};}set(v,at){if(v.offset===undefined)super.set(v,at);else fill(v);}}',Object.assign(scope,{fill:v=>w.fill(v)}));
  w.load=name=>vm.runInContext(fs.readFileSync(path.join(dir,name),'utf8'),scope,{filename:name});
  for(const name of ['models.js','shaders.js','engine.js','restore.js'])w.load(name);
  vm.runInContext('globalThis.Engine=FrameRefineEngine',scope);
  const create=scope.Engine.create;
  scope.Engine.create=async(...a)=>{
    w.engine=await create.apply(scope.Engine,a);
    if(lite){
      const {engine}=w,{process,cutLite}=engine;
      engine.process=function(...a){
        process.apply(this,a);
        if(this.lite)w.saved=Math.max(w.saved,this.relief||0);
        w.open++;this.finished().then(()=>w.open--);
      };
      if(whole)engine.cutLite=net=>cutLite.call(engine,net,Infinity);
    }
    return w.engine;
  };
  // The last seconds. The first two never count.
  w.result=(end,last,report)=>{
    const from=end-last*1000,span=(end-from)/1000;
    const refresh=new Set(w.pictures.filter(t=>t>=from && t<end).map(t=>Math.ceil(t*hz/1000)));
    const times=[...refresh].sort((a,b)=>a-b),steps=times.slice(1).map((t,i)=>(t-times[i])*1000/hz);
    const mean=steps.reduce((a,b)=>a+b,0)/steps.length;
    return {uneven:Math.sqrt(steps.reduce((a,b)=>a+(b-mean)**2,0)/steps.length),source:w.renders.filter(t=>t>=from).length/span,screen:refresh.size/span,counter:report.fps,counted:report.rendered,
      views:w.engine.views,relief:w.engine.relief,ms:report.ms,model:w.engine.modelName,note:report.note,
      // The longest piece at the end, the most that was saved while Lite ran, and
      // how often Lite was loaded and tested.
      piece:Math.max(0,...w.pieces.slice(-300)),saved:w.saved,tests:w.tests,pieces:w.pieces.length,renders:w.renders,problems:[...w.problems].join(),report};
  };
  return w;
}
// The real FrameFilter.cs. It only uses arithmetic, so a few words turn it into
// JavaScript. A statement that this does not know is a syntax error.
function frameFilter(file=path.join(__dirname,'../desktop/FrameFilter.cs')){
  const body=fs.readFileSync(file,'utf8').replace(/\/\/.*/g,'').match(/sealed class FrameFilter\s*\{([\s\S]*)\}/)[1]
    .replace(/\(int\)\(/g,'Math.trunc(').replace(/new double\[(\d+)\]/g,'Array($1).fill(0)')
    .replace(/\[\.\.(.*)\];/g,'.slice(0,$1);').replace(/Array\.Sort\((\w+)\)/g,'$1.sort((a,b)=>a-b)')
    .replace(/Math\.(Min|Max|Round)/g,(_,name)=>'Math.'+name.toLowerCase()).replace(/\.Length/g,'.length')
    .replace(/(?:public |static |readonly )*(?:double\[\]|double|int|bool|void) (\w+)\(([^)]*)\)(?=\s*\{)/g,(_,name,list)=>'function '+name+'('+list.replace(/(?:double\[\]|double|int|bool) /g,'')+')')
    .replace(/(?:public |readonly )*\b(?:double\[\]|double|int|bool) (?=\w)/g,'let ');
  return Function(body+';return {Extra,Missed:typeof Missed==="undefined"?null:Missed,get Period(){return Period;}};')();
}
const options=(target,frames,rest)=>({preset:'detail',compare:false,split:50,indicator:true,fgIndicator:true,showFps:true,frames,dynamicFps:target,fgEngine:'builtin',...rest});

// source, hz, target: frames a second. gpu: ms for one real frame, extra: how
// much more the slower path for 30 FPS takes, draw: ms for one refresh.
// transfer: ms to read a picture back (.4), upload it on the page (.5) and copy
// it on the GPU (.1). shared: capture and rendering use the same GPU.
async function run({dir=path.join(__dirname,'../extension'),source=60,hz=165,target=90,frames=0,gpu=8,draw=1,transfer=8,
    width=2560,height=1440,native=[2560,1440],browser=false,hdr=true,upscale=true,shared=false,rules,
    extra=1.7,seconds=6,start=100,twins=0,updates=0,repeats=0,late=0,change=()=>.6,small=.04,packed=false,slow,fast,lite,guess,whole,ack,mode=lite?'adaptive':'aggressive',architecture,acts=[],tail=seconds-2,factor=1}={}){
  const w=world({dir,hz,gpu,extra,draw,transfer,slow,fast,lite,guess,whole,ack});
  const listeners={},sent=[],intervals=[];
  const legacy=!/slot/.test(fs.readFileSync(path.join(dir,'player.js'),'utf8'));
  const slots=legacy?1:3,size=Math.ceil(width*(hdr?8:4)/(legacy?1:256))*(legacy?1:256)*height;
  Object.assign(w.scope,{setInterval:(f,ms)=>intervals.push([f,ms]),document:{querySelector:()=>canvas},
    chrome:{webview:{postMessage:m=>{sent.push(m);toHost(m);},addEventListener:(name,f)=>listeners[name]=f}}});
  const canvas=w.canvas();
  w.load('player.js');

  // --- Capture thread. PlayerCapture.cs in the same steps.
  const slotFree=Array(slots).fill(true),slotOwner=Array(slots).fill(-1);
  let hostFree=0,lost=0,pending=false,waiting=null,showing=-1,stale=0;
  if(!legacy)w.upload=layout=>stale+=slotOwner[layout.offset/size]!==showing;
  const settings=options(target,frames,{mode,upscale,architecture});
  let hold=0;
  const host={w,settings,pause(ms){hold=w.main+ms;},grid(next){factor=next;}};
  for(const [time,run] of acts)w.act(time,()=>run(host));
  function send(when,index,time,slot,gone){
    slotOwner[slot]=index;
    const data={timestamp:time*1000,settings:{...settings},half:false,factor,packed:hdr && !legacy && packed};
    if(!legacy)Object.assign(data,{slot,lost:gone});
    arrivals.push([time,index]);
    w.at(when+1,async()=>{showing=index;await listeners.message({data});});
  }
  // The GPU copies the picture, then the CPU reads it into shared memory.
  const read=now=>Math.max(now,hostFree,shared?w.free:0)+transfer*.4;
  const queue=[],arrivals=[],filter=frameFilter(rules);
  // The part of the picture that differs from the last one sent. A whole number
  // is a new video frame, the rest counts other updates since that frame.
  let last=-1,sent0=-1e9;
  const differs=index=>index===last?0:Math.floor(index)===Math.floor(last)?small:change(Math.floor(index));
  function capture(index,time,now){
    if(legacy){
      if(pending){waiting=[index,time];return;}
      pending=true;waiting=null;
      send(hostFree=read(now),index,time,0);
      return;
    }
    // One picture being read and two behind it. The newest one is replaced.
    if(queue.length>=3){queue[2]=[index,time,queue[2][2]+1];return;}
    queue.push([index,time,0]);
    if(queue.length===1)readNext(now);
  }
  function readNext(now){
    const done=hostFree=read(now),next=at=>{queue.shift();if(queue.length)readNext(at);};
    w.at(done,()=>{
      const [index,time,skipped]=queue[0],share=differs(index);
      lost+=skipped;
      if(!share){next(done);return;}
      if(!filter.Extra(time,share,!lost)){deliver();return;}
      // An extra update is only sent when nothing follows it.
      const limit=done+Math.min(60,Math.max(8,filter.Period*1.3));
      (function hold(){
        if(queue.length>1)next(w.main);
        else if(w.main>=limit)deliver();
        else w.at(w.main+.1,hold);
      })();
      function deliver(){
        const slot=slotFree.indexOf(true),at=Math.max(done,w.main);
        if(slot<0 && queue.length===1){w.at(w.main+1,deliver);return;}
        last=index;
        if(slot<0)lost++;
        else{
          slotFree[slot]=false;
          send(at,index,time,slot,filter.Missed?filter.Missed(time-sent0,lost):lost);
          sent0=time;lost=0;
        }
        next(at);
      }
    });
  }
  function toHost(m){
    if(m.type==='error')throw Error(m.reason);
    if(m.type!=='consumed')return;
    const now=w.main+1;
    w.at(now,()=>{
      if(!legacy){slotFree[m.slot]=true;return;}
      pending=false;
      if(waiting)capture(...waiting,now);
    });
  }

  await turn();
  const end=1000+seconds*1000,tick=1000/hz;
  listeners.sharedbufferreceived({getBuffer:()=>new ArrayBuffer(browser?size*slots:16),
    additionalData:{width,height,hdr,white:2.5,nativeWidth:native?.[0]||0,nativeHeight:native?.[1]||0,browser}});
  for(let i=0;i<5;i++)await turn();
  let n=0,seed=11,other=0,due=start,held=0;
  const random=()=>(seed=seed*16807%2147483647)/2147483647;
  for(const [f,ms] of intervals)for(let t=ms;t<end;t+=ms)w.at(t,f);
  for(let v=1;v*tick<end;v++){
    const now=v*tick;
    if(now<hold)due=Math.max(due,hold);
    // The browser puts a new source frame on the first refresh after it is due,
    // or for the share "late" of frames one refresh after that.
    if(now>=due && !held && random()<late)held=v+1;
    if(now>=due && v>=held){
      const index=++n;held=0;other=0;due+=1000/source;w.at(now+.2,()=>capture(index,now,now+.2));
      // The window changes once more a refresh later, for this share of frames.
      if(twins && Math.floor(index*twins)>Math.floor((index-1)*twins))w.at(now+tick+.2,()=>capture(index+.5,now+tick,now+tick+.2));
    }else if(n && random()<updates){
      // Other updates of the window: "repeats" of them change nothing at all.
      if(random()>=repeats)other+=.01;
      const index=n+other;
      w.at(now+.2,()=>capture(index,now,now+.2));
    }
    await w.pump(now);
    await w.frame(now);
  }
  const late1=arrivals.filter(([t])=>t>=end-(seconds-2)*1000);
  const result={inputs:sent.filter(m=>m.type==='stats').map(m=>m.metrics.fps),generated:w.engine.extra||0,
    extras:late1.filter(([,i])=>i%1).length/(seconds-2),pictures:new Set(late1.map(([,i])=>Math.floor(i))).size/(seconds-2),
    ...w.result(end,tail,sent.filter(m=>m.type==='stats').map(m=>m.metrics).at(-1)||{}),stale};
  if(lite)result.hung=await w.hung(end);
  return result;
}

// The extension on a playing video. late(n) delays the page's callback for
// source frame n by that many refreshes, as a busy page does.
async function runExtension({dir=path.join(__dirname,'../extension'),source=60,hz=165,target=90,frames=0,gpu=8,draw=1,
    width=1920,height=1080,extra=1.7,seconds=6,late=()=>0,lite,guess,whole,ack,mode=lite?'adaptive':'aggressive',architecture,acts=[],tail=seconds-2}={}){
  const w=world({dir,hz,gpu,extra,draw,transfer:0,lite,guess,whole,ack});
  const {scope}=w,none=()=>{},box={left:0,top:0,right:2560,bottom:1440,width:2560,height:1440};
  let callback,id=0,visit,link,stats,scan;
  const heard={},fire=name=>heard[name]?.forEach(f=>f());
  const element=()=>({...w.canvas(),isConnected:true,setAttribute:none,hasAttribute:()=>false,removeAttribute:none,remove:none,matches:()=>false,getBoundingClientRect:()=>box});
  const video=Object.assign(element(),{videoWidth:width,videoHeight:height,readyState:4,paused:false,playbackRate:1,currentSrc:'v',volume:1,textTracks:[],
    offsetWidth:2560,checkVisibility:()=>true,contains:()=>false,after:none,closest:()=>null,addEventListener:(name,f)=>(heard[name]??=[]).push(f),
    getRootNode:()=>({elementsFromPoint:()=>[video]}),getVideoPlaybackQuality:()=>({droppedVideoFrames:0}),
    requestVideoFrameCallback:f=>{callback=f;return ++id;},cancelVideoFrameCallback:()=>{callback=null;}});
  Object.assign(scope,{innerWidth:2560,innerHeight:1440,outerWidth:2560,outerHeight:1440,screenX:0,screenY:0,scrollX:0,scrollY:0,devicePixelRatio:1,
    screen:{width:2560,height:1440},location:{href:''},setInterval:f=>{scan=f;},clearInterval:none,requestIdleCallback:none,AbortController,DOMMatrix:none,
    HTMLVideoElement:none,ShadowRoot:none,VideoFrame:class{colorSpace={transfer:'bt709',primaries:'bt709',matrix:'bt709'};close(){}},
    IntersectionObserver:class{constructor(f){visit=f;}observe(target){w.at(1,()=>visit([{target,isIntersecting:true,boundingClientRect:box,intersectionRect:box}]));}unobserve(){}disconnect(){}},
    getComputedStyle:()=>({opacity:'1',transform:'none',objectFit:'contain',objectPosition:'50% 50%',zIndex:'auto',borderRadius:'0px',backgroundColor:'',backgroundImage:'',position:'static',pointerEvents:'auto'}),
    document:{hidden:false,hasFocus:()=>true,addEventListener:none,querySelectorAll:()=>[video],querySelector:()=>video,createElement:element,body:{},fullscreenElement:null},
    chrome:{runtime:{id:'x',sendMessage:async()=>'AAAA',getManifest:()=>({version:'test'}),connect:()=>({postMessage:m=>{if(m.stats)stats=m.stats;},disconnect:none,
      onMessage:{addListener:f=>link=f},onDisconnect:{addListener:none}})}}});
  scope.top=scope;
  w.load('content.js');
  await w.pump(2);
  let settings=options(target,frames,{mode,upscale:true,architecture});
  const tell=()=>link({settings,active:true,hdrPriority:false,display:{hdr:false,width:2560,height:1440}});
  tell();
  for(let i=0;i<8;i++)await turn();
  const end=1000+seconds*1000,tick=1000/hz;
  let shown=0,seen=0,due=0,begin=100,jump=0;
  const host={w,video,set(change){settings={...settings,...change};tell();},
    pause(ms){video.paused=true;fire('pause');w.at(w.main+ms,()=>{video.paused=false;});},
    seek(){jump+=30;fire('seeking');},
    // Another quality of the video, or another size of the player.
    quality(wide,high){video.videoWidth=wide;video.videoHeight=high;fire('resize');},
    box(wide,high){Object.assign(box,{right:wide,bottom:high,width:wide,height:high});}};
  for(const [time,run] of acts)w.act(time,()=>run(host));
  for(let v=1;v*tick<end;v++){
    const now=v*tick;
    if(video.paused)begin+=tick;
    else if(now>=begin+shown*1000/source){shown++;due=v+late(shown);}
    await w.pump(now);
    w.main=Math.max(w.main,now);
    if(shown>seen && v>=due && callback){
      const f=callback;callback=null;seen=shown;
      f(now,{presentedFrames:shown,mediaTime:shown/source+jump});
      await turn();
    }
    if(v%Math.round(hz/2)===0)scan();
    await w.frame(now);
  }
  const result={...w.result(end,tail,stats||{}),state:stats?.state,reason:stats?.reason};
  if(lite)result.hung=await w.hung(end);
  return result;
}
module.exports={run,runExtension,frameFilter,liteSteps};
