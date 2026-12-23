// Transformer Lite needs longer than one refresh of a 165 Hz display. Sent in
// one go it holds up the generated frames, in short pieces it does not. Runs
// the real player.js, content.js and engine.js in virtual time. The price of
// Lite is a measured one (RTX 5060 laptop, 1080p) plus the rest of a real frame.
// "--limit" prints how slow Lite may be.
const assert=require('node:assert/strict');
const {run,runExtension}=require('./pipeline.cjs');
const lite=[1.8,1.85,1.6,1.7,1.5],total=lite.reduce((a,b)=>a+b);
const pieces=ms=>lite.map(n=>n*ms/total);
const desktop={native:[1920,1080],hz:165,target:165,transfer:3,draw:1};
(async()=>{
  if(process.argv[2]==='--limit'){
    for(const draw of [.5,1])for(let ms=8;ms<=14;ms+=.5){
      const row=[draw,ms];
      for(const r of [await run({...desktop,draw,lite:pieces(ms)}),await run({...desktop,draw,shared:true,lite:pieces(ms)}),await runExtension({hz:165,target:165,draw,lite:pieces(ms)})])
        row.push(r.source.toFixed(1)+'/'+r.screen.toFixed(1)+' '+r.ms+'ms');
      console.log(row.join('\t'));
    }
    return;
  }
  for(const [name,go] of [['overlay',o=>run({...desktop,...o})],['overlay, one GPU',o=>run({...desktop,shared:true,...o})],['extension',o=>runExtension({hz:165,target:165,...o})]]){
    const whole=await go({gpu:total}),split=await go({lite});
    assert.ok(whole.screen<120,name+': one go shows '+whole.screen.toFixed(1));
    assert.ok(split.source>58.5,name+': '+split.source.toFixed(1)+' real frames a second in pieces');
    assert.ok(split.screen>163,name+': '+split.screen.toFixed(1)+' pictures a second in pieces');
    assert.ok(split.uneven<.5 && !split.relief,name+': uneven '+split.uneven.toFixed(2)+', saving '+split.relief);
    // Less than one frame of the video later than in one go.
    assert.ok(split.ms-whole.ms<1000/60,name+': '+(split.ms-whole.ms).toFixed(1)+' ms later');
    // Without frame generation every frame of the video is there as well.
    const plain=await go({lite,target:60});
    assert.ok(plain.source>58.5 && plain.screen>58.5,name+': '+plain.source.toFixed(1)+' without frame generation');
  }
  console.log('PASS Lite in pieces holds 60 to 165 FPS, one go does not');
})().catch(e=>{console.error(e);process.exit(1);});
