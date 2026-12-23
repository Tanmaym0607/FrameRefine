// Transformer Lite needs longer than one refresh of a 165 Hz display. Sent in
// one go it holds up the generated frames, in short pieces it does not. Runs
// the real player.js, content.js and engine.js in virtual time. The price of
// each step is a measured one (RTX 5060 laptop, 1080p), see pipeline.cjs.
// "--limit" prints how slow Lite may be.
const assert=require('node:assert/strict');
const {run,runExtension,liteSteps}=require('./pipeline.cjs');
const slower=k=>liteSteps.map(ms=>ms*k),total=liteSteps.reduce((a,b)=>a+b);
// gpu: the CNN, before Lite is ready and after it gave up.
const base={native:[1920,1080],hz:165,target:165,transfer:3,draw:1,gpu:4,lite:liteSteps,architecture:'transformer'};
const ways={overlay:o=>run({...base,...o}),'overlay, one GPU':o=>run({...base,shared:true,...o}),extension:o=>runExtension({...base,...o})};
const isLite=r=>r.model==='Transformer Lite';
const full=r=>r.source>58.5 && r.screen>163 && r.uneven<.5;
const text=r=>`${r.source.toFixed(1)} real, ${r.screen.toFixed(1)} shown, uneven ${r.uneven.toFixed(2)}, saving ${r.relief}, ${r.model}`;
const wrong=[];
const check=(good,name,r)=>{if(!good)wrong.push(name+(r?': '+text(r):''));};

async function limit(){
  for(const architecture of ['transformer','cnn'])for(const draw of [.5,1]){
    console.log(`\n${architecture==='cnn'?'Adaptive':'Lite first'}, ${draw} ms for one refresh. Real/shown frames a second.`);
    console.log(['Lite',...Object.keys(ways)].map(n=>n.padEnd(18)).join(''));
    const best=Object.fromEntries(Object.keys(ways).map(n=>[n,0])),lost=new Set();
    for(let ms=6;ms<=14;ms+=.5){
      const row=[ms.toFixed(1)+' ms'];
      for(const [name,go] of Object.entries(ways)){
        const r=await go({architecture,draw,lite:slower(ms/total),seconds:14,tail:6});
        row.push(r.source.toFixed(1)+'/'+r.screen.toFixed(1)+(isLite(r)?'':' CNN'));
        if(!isLite(r) || !full(r))lost.add(name);
        else if(!lost.has(name))best[name]=ms;
      }
      console.log(row.map(n=>n.padEnd(18)).join(''));
    }
    console.log('All frames with Lite up to: '+Object.entries(best).map(([name,ms])=>name+' '+ms+' ms').join(', '));
  }
}

// Each of these happens while a real frame is on its way in pieces.
const later=(h,ms,run)=>h.w.at(h.w.main+ms,run);
function reset({w}){
  const {engine}=w;
  engine.resetHistory();
  if(engine.job || engine.pending || engine.busy)w.problems.add('resetHistory() leaves a frame behind');
}
function noLite({w}){if(w.engine.lite)w.problems.add('Lite still runs with the CNN chosen');}
const cnn={mode:'max',architecture:'cnn'},back={mode:'adaptive',architecture:'transformer'};
const both={'history reset':reset,'pause':h=>h.pause(1500),'reset and pause':h=>{reset(h);h.pause(1500);}};
const overlay={...both,
  'short gap':h=>h.pause(200),
  'another size and back':h=>{h.grid(1.6);later(h,700,()=>h.grid(1.4));},
  'CNN and back':h=>{Object.assign(h.settings,cnn);later(h,900,()=>noLite(h));later(h,1000,()=>Object.assign(h.settings,back));},
  'upscaling off and on':h=>{h.settings.upscale=false;later(h,1000,()=>{h.settings.upscale=true;});}};
const extension={...both,
  'seek':h=>h.seek(),
  'seek and pause':h=>{h.seek();h.pause(1200);},
  'another quality and back':h=>{h.quality(1280,720);later(h,700,()=>h.quality(1920,1080));},
  'another player size and back':h=>{h.box(2000,1126);later(h,30,()=>h.box(2560,1440));},
  'CNN and back':h=>{h.set(cnn);later(h,900,()=>noLite(h));later(h,1000,()=>h.set(back));},
  'upscaling off and on':h=>{h.set({upscale:false});later(h,1000,()=>h.set({upscale:true}));}};

(async()=>{
  if(process.argv[2]==='--limit')return limit();
  for(const [way,go] of Object.entries(ways)){
    const test=async(name,options)=>{
      const r=await go(options);
      check(!r.hung,`${way}, ${name}: never ends: ${r.hung}`);
      check(!r.problems,`${way}, ${name}: ${r.problems}`);
      return r;
    };
    const whole=await test('in one go',{whole:true});
    check(whole.screen<120,way+': one go should lose frames',whole);
    // The page hears late that the GPU is done. That must not cost frames.
    for(const ack of [1.5,3,5])for(const target of [165,120,60]){
      const r=await test('late news',{ack,target});
      check(r.source>58.5 && r.screen>target-2 && isLite(r) && !r.saved,`${way}, ${target} FPS, news after ${ack} ms`,r);
    }
    for(const architecture of ['transformer','cnn']){
      const split=await test('60 FPS',{architecture});
      check(full(split) && isLite(split) && !split.saved && split.tests===1,way+' 60 to 165',split);
      check(split.piece<2.6,`${way}: a piece of ${split.piece.toFixed(1)} ms`);
      // Less than one frame of the video later than in one go.
      check(split.ms-whole.ms<1000/60,`${way}: ${(split.ms-whole.ms).toFixed(1)} ms later`);
      // Without frame generation every frame of the video is there as well.
      // Adaptive of the CNN alone, on a card that could run Lite.
      const only=await run({...base,architecture:'plain',mode:'adaptive',seconds:6,tail:3});
      check(!isLite(only) && full(only),'Adaptive of the CNN never takes Lite',only);
      const plain=await test('no frame generation',{architecture,target:60});
      check(plain.source>58.5 && plain.screen>58.5 && isLite(plain),way+' without frame generation',plain);
      for(const source of [24,30]){
        const r=await test(source+' FPS',{architecture,source});
        check(Math.abs(r.source-source)<.5 && r.screen>163 && r.uneven<.5 && !r.saved && isLite(r),`${way} ${source} to 165`,r);
      }
    }
    // Too slow. Either the test on the idle card says so, or only the video does.
    for(const k of [2,3])for(const guess of [slower(k),liteSteps]){
      const name=`${k}x the time, ${guess===liteSteps?'found in the video':'found by the test'}`;
      const auto=await test('Adaptive, '+name,{architecture:'cnn',lite:slower(k),guess,seconds:9,tail:4});
      check(full(auto) && !isLite(auto) && !auto.saved && auto.note,`${way}, Adaptive, ${name}`,auto);
      // A chosen Lite stays. It stops generating and says why frames are lost.
      const first=await test('Lite chosen, '+name,{lite:slower(k),guess,seconds:14,tail:4});
      check(isLite(first) && (first.relief===3 || first.source>55) && first.source>(k===2?45:28),`${way}, Lite chosen, ${name}`,first);
      if(k===3)check(first.note,`${way}, Lite chosen, ${name}: no word about it`);
    }
    // A little too slow for all frames. Real ones are never lost, and what works
    // without frame generation also works when frame generation has to stop.
    for(const k of [1.4,1.45,1.5,1.6]){
      const options={lite:slower(k),seconds:20,tail:12},name=`${way}, Lite first, ${k}x the time`;
      const r=await test(k+'x the time',options),alone=await test(k+'x the time alone',{...options,target:60});
      check(r.source>58.5,name+' loses real frames',r);
      const auto=await test(k+'x the time, Adaptive',{...options,architecture:'cnn'});
      check(auto.source>58.5,`${way}, Adaptive, ${k}x the time loses real frames`,auto);
      if(isLite(alone) && alone.source>58.5)check(isLite(r),name+' gives up on Lite, which works without generated frames',r);
    }
    for(const [name,act] of Object.entries(way==='extension'?extension:overlay)){
      let at;
      // The overlay changes its size only without a known original size.
      const size=/another/.test(name) && way!=='extension'?{native:null,width:1920,height:1080,factor:1.4}:{};
      const r=await test(name,{...size,seconds:8,tail:2.5,acts:[[3000,h=>{at=h.w.main;return act(h);}]]});
      check(full(r) && isLite(r) && !r.saved,`${way}, after ${name}`,r);
      const times=r.renders.filter(t=>t>at-50),gap=Math.max(...times.slice(1).map((t,i)=>t-times[i]));
      if(!/pause|gap/.test(name))check(gap<60,`${way}, ${name}: ${gap.toFixed(0)} ms without a real frame`);
    }
  }
  assert.equal(wrong.length,0,wrong.length+' wrong:\n'+wrong.join('\n'));
  console.log('PASS Lite in pieces holds 60 to 165 FPS, 24 and 30 FPS, hands over to the CNN, survives seeking, pauses, sizes and settings');
})().catch(e=>{console.error(e.message);process.exit(1);});
