// RTX Video HDR needs exactly one video in the browser's frame. NVIDIA and AMD
// cards get one video plane, and Chromium gives up on all of them when two
// videos are drawn. So the original must leave the frame, not only be covered.
// Needs Playwright and Chrome: node tests/video-plane.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.PLAYWRIGHT||'/opt/npm-tools/node_modules/playwright');
const code=path.join(process.env.FR_EXTENSION||path.join(__dirname,'..','extension'),'/');
const settings={mode:'balanced',preset:'detail',upscale:true,compare:false,split:50,indicator:true,fgIndicator:true,
  showFps:true,frames:1,dynamicFps:0,fgEngine:'builtin',architecture:'cnn'};
// The structure of the player on x.com: a rounded, clipped card around a video
// that is enlarged a little to hide its edges.
const page=o=>`<!doctype html><style>body{margin:0;background:#fff}
  .card{position:relative;overflow:hidden;border-radius:16px;border:1px solid #333;width:516px;margin:40px}
  .fill{position:relative;overflow:hidden;width:100%;height:645px}
  video{width:100%;height:100%;position:absolute;top:0;left:0;background:#000;transform:rotate(0deg) scale(1.005)}
  .time{position:absolute;left:12px;bottom:12px;background:#000c;color:#fff}${o.css||''}</style>
  <div class="card"><div class="fill"><video muted playsinline ${o.attributes||''}></video><div class="time">0:12</div></div></div>`;
let browser;
async function open(o={}){
  const context=await browser.newContext({viewport:{width:900,height:800},deviceScaleFactor:o.dpr||1.5});
  const tab=await context.newPage();
  tab.on('pageerror',e=>{throw e;});
  await context.route('**/*',r=>r.fulfill({contentType:'text/html',body:new URL(r.request().url()).pathname==='/'?page(o):''}));
  await tab.goto('http://localhost/');
  await tab.evaluate(async([w,h])=>{
    const c=document.createElement('canvas');c.width=w;c.height=h;
    const x=c.getContext('2d',{alpha:false});let n=0;
    setInterval(()=>{x.fillStyle='#269';x.fillRect(0,0,w,h);x.fillStyle='#fc3';x.fillRect(n++*7%w,h/3,90,90);},33);
    const v=document.querySelector('video');v.srcObject=c.captureStream();await v.play();
    window.said=[];const heard=[];
    window.chrome={runtime:{id:'test',getManifest:()=>({version:'test'}),sendMessage:async()=>null,
      connect:()=>({postMessage:m=>said.push(m),disconnect(){},onMessage:{addListener:f=>heard.push(f)},onDisconnect:{addListener(){}}})}};
    window.push=m=>heard.forEach(f=>f(m));
  },o.source||[720,900]);
  for(const file of ['models','shaders','engine','indicator'])await tab.addScriptTag({path:code+file+'.js'});
  // What is drawn does not matter here, only where it goes.
  await tab.evaluate(o=>{
    if(o.noStream)HTMLCanvasElement.prototype.captureStream=()=>{throw Error('unavailable');};
    FrameRefineEngine.create=async canvas=>{
      const x=canvas.getContext('2d',{alpha:false});
      const e={canvas,networks:{16:{},8:{}},pending:0,submitted:0,extra:0,views:1,adapter:o.adapter||'nvidia',modelName:'test',
        setResidual(){},setSplit(){},resetHistory(){},interpolate(){},destroy(){},finished:async()=>{},
        process(v,p){const [w,h]=p.plane||[p.ow,p.oh];if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h;
          x.drawImage(v,0,0,w,h);e.submitted++;}};
      return e;};
  },{noStream:!!o.noStream,adapter:o.adapter});
  await tab.addScriptTag({path:code+'content.js'});
  await tab.waitForFunction(()=>said.length>0);
  await tab.evaluate(m=>push(m),{active:true,hdrPriority:o.hdrPriority??true,display:{width:2560,height:1600,hdr:o.hdr??true},settings:{...settings,...o.settings}});
  await tab.waitForTimeout(o.wait||2300);
  return tab;
}
const last=tab=>tab.evaluate(()=>said.at(-1).stats);
// The usual number of pictures, boxes and texts drawn in one frame.
async function drawn(tab){
  await browser.startTracing(tab,{categories:['viz']});
  await tab.waitForTimeout(900);
  const events=JSON.parse((await browser.stopTracing()).toString()).traceEvents.sort((a,b)=>a.ts-b.ts);
  const frames=[];
  for(const e of events){
    if(e.name==='DirectRenderer::DrawFrame')frames.push(0);
    else if(e.name.includes('DoDrawQuad') && frames.length)frames[frames.length-1]++;
  }
  const times={};
  for(const n of frames)times[n]=(times[n]||0)+1;
  return +Object.entries(times).sort((a,b)=>b[1]-a[1])[0][0];
}
// How many quads fewer without the original in the page's own frame.
async function originalDrawn(tab){
  const before=await drawn(tab);
  await tab.evaluate(()=>{const v=document.querySelector('video');v.checkVisibility=()=>true;v.style.setProperty('opacity','0','important');});
  await tab.waitForTimeout(250);
  return before-await drawn(tab);
}
const cases={
  async 'one video in the frame, with x.com\'s enlarged video'(){
    for(const dpr of [1,1.5]){
      const tab=await open({dpr});
      const stats=await last(tab);
      assert.equal(stats.path,'SDR video output');
      assert.equal(stats.state,'Active');
      assert(stats.fps>=25,'the original still delivers its frames: '+stats.fps);
      // Its black background may stay. The background and the video are two.
      assert((await originalDrawn(tab))<=1,'the original video is still drawn at '+dpr);
      await tab.context().close();
    }
  },
  async 'the original comes back when the output waits, stops or leaves a gap'(){
    const tab=await open();
    const place=()=>tab.evaluate(()=>getComputedStyle(document.querySelector('video')).objectPosition);
    assert.match(await place(),/^-100000px/);
    await tab.evaluate(()=>document.querySelector('video').dispatchEvent(new Event('waiting')));
    assert.equal(await place(),'50% 50%');
    await tab.waitForTimeout(700);
    assert.match(await place(),/^-100000px/);
    await tab.evaluate(()=>{document.querySelector('video').addTextTrack('captions').mode='showing';});
    await tab.waitForTimeout(300);
    assert.equal(await place(),'50% 50%','captions need the picture behind them');
    await tab.evaluate(()=>{document.querySelector('video').textTracks[0].mode='hidden';});
    await tab.waitForTimeout(300);
    assert.match(await place(),/^-100000px/);
    await tab.evaluate(()=>push({active:false,hdrPriority:true,display:{width:2560,height:1600,hdr:true},settings:{}}));
    assert.equal(await place(),'50% 50%');
    assert.equal(await tab.evaluate(()=>document.querySelectorAll('[data-framerefine]').length),0);
    await tab.context().close();
  },
  async 'a letterboxed video keeps its place and its black bars'(){
    const css='video{object-fit:contain;object-position:0 0;transform:none!important}';
    const tab=await open({css,source:[900,500]});
    const box=await tab.evaluate(()=>{const v=document.querySelector('video').getBoundingClientRect(),h=document.querySelector('[data-framerefine]').getBoundingClientRect();
      return {top:h.top-v.top,left:h.left-v.left,bars:getComputedStyle(document.querySelector('video')).backgroundColor,path:said.at(-1).stats.path};});
    assert(Math.abs(box.top)<=1 && Math.abs(box.left)<=1,JSON.stringify(box));
    assert.equal(box.bars,'rgb(0, 0, 0)');
    assert.equal(box.path,'SDR video output');
    await tab.context().close();
  },
  async 'fullscreen has one video too'(){
    const tab=await open();
    await tab.evaluate(()=>document.querySelector('.card').requestFullscreen()).catch(()=>{});
    await tab.waitForTimeout(1500);
    assert.equal((await last(tab)).path,'SDR video output');
    assert((await originalDrawn(tab))<=1);
    await tab.context().close();
  },
  async 'without the video output an RTX card keeps the original and says so'(){
    const tab=await open({noStream:true});
    const stats=await last(tab);
    assert.equal(stats.state,'Original');
    assert.equal(stats.path,'RTX Video HDR');
    assert.match(stats.reason,/cannot be upscaled and keep RTX Video HDR/);
    assert.equal(await tab.evaluate(()=>document.querySelectorAll('[data-framerefine]').length),0);
    await tab.context().close();
  },
  async 'save compute leaves a video at native resolution alone'(){
    const on={saveNative:true},state=(tab,more={},settingsNow)=>tab.evaluate(([m,s])=>push({active:true,hdrPriority:m.hdrPriority??false,
      display:{width:2560,height:1600,hdr:false},settings:s}),[more,{...settings,...settingsNow}]);
    const pictures=tab=>tab.evaluate(()=>document.querySelectorAll('[data-framerefine]').length);
    // The player shows about 778 x 972 pixels.
    const tab=await open({source:[1080,1350],hdrPriority:false,settings:on});
    let stats=await last(tab);
    assert.equal(stats.state,'Original');assert.equal(stats.path,'Native resolution');assert.equal(await pictures(tab),0);
    await state(tab,{},{});await tab.waitForTimeout(2300);
    stats=await last(tab);
    assert.equal(stats.state,'Active','off: cleaned up as before');assert.notEqual(stats.mode,'FG');
    await state(tab,{},on);await tab.waitForTimeout(900);
    assert.equal((await last(tab)).state,'Original','while it plays');assert.equal(await pictures(tab),0);
    await state(tab,{},{...on,frames:2});await tab.waitForTimeout(2300);
    stats=await last(tab);
    assert.equal(stats.state,'Active');assert.equal(stats.mode,'FG','frame generation goes on alone');
    // A larger player than the video: upscaling comes back on its own.
    await state(tab,{},on);await tab.waitForTimeout(700);
    await tab.evaluate(()=>{document.querySelector('.card').style.cssText='width:800px;margin:0';document.querySelector('.fill').style.height='1000px';});
    await tab.waitForTimeout(2500);
    stats=await last(tab);
    assert.equal(stats.state,'Active','a larger player');assert.notEqual(stats.mode,'FG');
    await tab.context().close();
    const small=await open({hdrPriority:false,settings:on});
    assert.equal((await last(small)).state,'Active','a video smaller than its player');
    await small.context().close();
  },
  async 'other cards, SDR displays and compatibility off still upscale'(){
    for(const [o,path] of [[{noStream:true,adapter:'amd'},'Video path unavailable'],[{hdr:false},'Windows HDR off'],[{hdrPriority:false},'SDR']]){
      const tab=await open(o);
      const stats=await last(tab);
      assert.equal(stats.state,'Active',path);
      assert.equal(stats.path,path);
      assert.equal(await tab.evaluate(()=>getComputedStyle(document.querySelector('video')).objectPosition),'50% 50%');
      assert.equal(await tab.evaluate(()=>document.querySelector('[data-framerefine]').style.visibility),'visible');
      await tab.context().close();
    }
  }
};
module.exports={open,last,drawn,originalDrawn};
if(require.main===module)(async()=>{
  browser=await chromium.launch({executablePath:process.env.CHROME||'/usr/bin/google-chrome',args:['--no-sandbox','--autoplay-policy=no-user-gesture-required']});
  let failed=0;
  for(const [name,run] of Object.entries(cases)){
    try{await run();console.log('PASS '+name);}catch(e){failed++;console.log('FAIL '+name+': '+e.message);}
  }
  await browser.close();
  process.exit(failed?1:0);
})();
