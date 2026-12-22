const assert=require('node:assert/strict');
require('../extension/engine.js');
const engine=Object.create(FrameRefineEngine.prototype);
assert.equal(FrameRefineEngine.levelFor('experimental',3),3);
for(const [i,mode] of ['efficient','balanced','max','aggressive'].entries()){
  for(const limit of [3,2,1,0,1,2,3]){
    assert.equal(FrameRefineEngine.levelFor(mode,limit),i);
    assert.equal(FrameRefineEngine.levelFor('adaptive',limit),limit);
  }
}
for(let n=0;n<=6;n++)assert.equal(FrameRefineEngine.rateFor({fgEngine:'lsfg',frames:n,dynamicFps:165},165,16),1);
function count(source,refresh,cap,frames=0){
  engine.resetHistory();
  const rate=FrameRefineEngine.rateFor({frames,dynamicFps:cap},refresh,1000/source);
  let total=0;
  for(let i=0;i<source*10;i++)total+=engine.dynamicSteps(rate);
  return total/10;
}
for(const [fps,hz,cap,want] of [
  [24,165,60,60],[30,165,45,45],[30,165,72,72],[24,165,0,165],
  [30,165,undefined,165],[60,165,30,60],[60,120,240,120],[60,165,60,60],
  [30,165,120,120],[25,144,80,80],[24,60,1,24]
])assert.equal(count(fps,hz,cap),want);
for(let n=1;n<=6;n++)assert.equal(count(24,165,30,n),24*n);
engine.resetHistory();
assert.equal(engine.dynamicSteps(2.5),2);
assert.equal(engine.dynamicSteps(2.5),3);
engine.resetHistory();
assert.equal(engine.dynamicSteps(2.5),2);

// The real clock on a simulated display: what reaches the screen, and when.
let T=0;
Object.defineProperty(globalThis,'performance',{value:{now:()=>T},configurable:true});
function play({source,hz=165,target=165,frames=0,jitter=0,browser=false,busy}){
  const e=Object.create(FrameRefineEngine.prototype);
  e.resetHistory();
  e.values=[];
  e.device={queue:{writeBuffer(){}},createCommandEncoder:()=>({})};
  e.draw=()=>{};
  const shown=[],tick=1000/hz;
  let seed=7,arrived=0,extra=0;
  const random=()=>(seed=seed*16807%2147483647)/2147483647-.5;
  e.motion={levels:[{}],moment:{}};
  const show=e.show;
  e.show=function(phase){
    this.values[7]=phase;this.shown=phase;this.lastShow=T;this.due=false;
    if(phase>0 && phase<1)extra++;
    shown.push([T,arrived-1+phase]);
  };
  assert.equal(typeof show,'function');
  for(let v=0;v<hz*8;v++){
    const now=1000+v*tick;
    for(;;){
      const due=1003+arrived*1000/source+jitter*random();
      const at=browser?1000+Math.ceil((due-1000)/tick)*tick:due;
      if(at>now)break;
      arrived++;T=at;
      const rate=e.allowed(FrameRefineEngine.rateFor({frames,dynamicFps:target},hz,1000/source));
      if(!e.schedule(arrived>1?rate:1,1000/source))shown.push([now,arrived-(rate>1.05 && arrived>1?1:0)]);
    }
    T=now;
    e.syntheticBusy=!!busy?.(v);
    e.interpolate(now);
  }
  const late=shown.filter(([time])=>time>3000);
  const gaps=late.slice(1).map(([time],i)=>time-late[i][0]);
  const steps=late.slice(1).map(([,content],i)=>content-late[i][1]);
  return {rate:(late.length-1)*1000/(late.at(-1)[0]-late[0][0]),gap:Math.max(...gaps)/tick,back:Math.min(...steps),extra};
}
for(const browser of [false,true])for(const jitter of [0,3])for(const source of [24,30,60]){
  const got=play({source,browser,jitter});
  assert.ok(Math.abs(got.rate-165)<1,'165 Hz from '+source+': '+got.rate);
  assert.ok(got.gap<1.01,'even spacing from '+source+': '+got.gap);
  assert.ok(got.back>=0,'time never runs back');
}
for(const [source,target,frames,hz,want] of [[24,60,0,165,60],[30,120,0,165,120],[60,72,0,165,72],[24,0,3,165,72],[30,0,2,165,60],[60,0,2,165,120],[10,0,3,60,30],[12,60,0,60,60]]){
  const got=play({source,target,frames,hz});
  assert.ok(Math.abs(got.rate-want)<want*.02,source+' to '+want+': '+got.rate);
}
// Nothing is generated when the source meets the target.
for(const [source,target,hz] of [[60,60,165],[60,30,165],[165,165,165],[60,165,60]])
  assert.equal(play({source,target,hz}).extra,0);
// A busy GPU loses generated frames. Every pair still reaches the screen.
assert.ok(play({source:30,busy:v=>v%6!==0}).rate>=27);

// Saving under load: coarser motion, half the frames, none. Then back, slowly.
const e=Object.create(FrameRefineEngine.prototype);
e.fgOnly=true;
const rates=[];
T=1e6;
// The start-up burst and single late frames do not count as an overload.
{const e=Object.create(FrameRefineEngine.prototype);for(let i=0;i<40;i++){T+=33;e.pressure(3);}for(let i=0;i<200;i++){T+=33;e.pressure(i%8?.6:1.4);}assert.equal(e.allowed(5),5);}
for(let i=0;i<140;i++){T+=33;e.pressure(1.2);if(rates.at(-1)!==e.allowed(5))rates.push(e.allowed(5));}
assert.deepEqual(rates,[5,3,1]);
for(let i=0;i<400;i++){T+=33;e.pressure(.3);}
assert.ok(e.allowed(5)>1,'recovers when the GPU has room');
console.log('PASS Dynamic targets, fractional steps, refresh limit, Auto, source FPS, fixed multipliers, reset, even spacing and load');
