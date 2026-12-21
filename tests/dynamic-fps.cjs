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
console.log('PASS Dynamic targets, fractional steps, refresh limit, Auto, source FPS, fixed multipliers and reset');
