// A 60 FPS source stays at 60 when the GPU can do it. Runs the real player.js
// and engine.js in virtual time. "--table" prints every combination, and
// "--table folder" does that for another copy of the extension folder.
const assert=require('node:assert/strict');
const path=require('node:path');
const {run,runExtension}=require('./pipeline.cjs');
const table=process.argv[2]==='--table';
const dir=process.argv[3] || path.join(__dirname,'../extension');
(async()=>{
  if(table){
    for(const hz of [60,120,165])for(const target of [60,90,120,165].filter(n=>n<=hz || n===60))for(const gpu of [4,10,14,20])for(const transfer of [3,8,15,25]){
      const r=await run({dir,hz,target,gpu,transfer});
      console.log([hz,target,gpu,transfer,r.source.toFixed(1),r.screen.toFixed(1),r.counter+'>'+r.counted].join('\t'));
    }
    return;
  }
  // 1080p HDR video on a 1440p area. The first frames were taken for 30 FPS video,
  // which picked the slower path, which lost every second frame, for good.
  for(const hz of [60,120,165])for(const [gpu,transfer] of [[4,3],[10,15],[14,3],[14,15]])for(const native of [[2560,1440],[1920,1080]])for(const shared of [false,true]){
    const name=`${native} on ${hz} Hz, GPU ${gpu} ms, transfer ${transfer} ms${shared?', one GPU':''}: `;
    const r=await run({dir,hz,gpu,transfer,native,shared});
    assert.ok(r.source>58.5,name+r.source.toFixed(1)+' real frames a second');
    assert.ok(Math.abs(r.counter-60)<=2,name+'counter says '+r.counter);
    // Without spare refreshes, a finish time close to a refresh decides this.
    if(hz>60)assert.ok(r.screen>(shared?55:58.5),name+r.screen.toFixed(1)+' pictures a second');
    assert.equal(r.stale,0,name+'a picture was replaced before its upload');
  }
  // Without the extension, from a browser window.
  assert.ok((await run({dir,browser:true,native:null,gpu:14,transfer:15})).source>58.5);
  // Frame generation alone, 2x, with times measured on an RTX 5060 laptop. One
  // 2560 x 1600 HDR picture took 28 ms through writeTexture, so 72 / 33 was on
  // screen. Upload buffers take 2.6 ms, as 10-bit. Some updates of the window
  // show the same video frame again and must not count as motion.
  for(const [width,height,slow,fast,transfer] of [[1774,996,12,1.2,2],[2560,1600,28,2.6,4]])for(const frames of [2,0])for(const twins of [0,.2]){
    const r=await run({dir,browser:true,native:null,upscale:false,frames,target:120,width,height,gpu:2,transfer,twins,slow,fast,packed:true});
    const name=`${width} x ${height}, frames ${frames}, twins ${twins}: `;
    assert.ok(r.source>58.5 && r.screen>117,name+r.source.toFixed(1)+' real, '+r.screen.toFixed(1)+' shown');
    assert.ok(Math.abs(r.counter-60)<=2 && !r.relief && !r.stale,name+'counter '+r.counter+', saving '+r.relief);
  }
  // A GPU that needs 20 ms gives about 50, not 30, and generates nothing.
  for(const transfer of [3,15]){
    const slow=await run({dir,gpu:20,transfer});
    assert.ok(slow.source>45,'GPU 20 ms: '+slow.source);
    assert.ok(slow.counted<=slow.source+2,'nothing generated under load');
    assert.ok(Math.abs(slow.counter-60)<=2,'the counter still knows the source: '+slow.counter);
  }
  // Generated frames appear when there is room.
  assert.ok((await run({dir,gpu:4,transfer:3,target:165})).screen>160);
  // 24 and 30 FPS keep the better path.
  for(const source of [24,30]){
    const r=await run({dir,source,gpu:8,transfer:8,native:[1920,1080]});
    assert.equal(r.views,2);
    assert.ok(Math.abs(r.source-source)<1 && Math.abs(r.counter-source)<=1,source+': '+r.source+' '+r.counter);
  }
  // The extension. A page that sees every second picture still gets the target.
  // Before, each missed picture stopped frame generation: 60 FPS played at 30.
  assert.ok((await runExtension({dir,gpu:14})).source>58.5);
  for(const [late,want] of [[()=>0,90],[n=>n%30?0:4,85],[n=>n%8?0:4,78],[n=>n%2?0:3,85]]){
    const r=await runExtension({dir,gpu:4,late});
    assert.ok(r.screen>=want-1 && r.screen<=91,'extension: '+r.screen.toFixed(1)+' pictures a second for '+want);
    assert.ok(Math.abs(r.counter-60)<=1);
  }
  console.log('PASS 60 FPS from capture to screen, input counter under loss, load order, 24 and 30 FPS');
})().catch(error=>{console.error(error.message);process.exit(1);});
