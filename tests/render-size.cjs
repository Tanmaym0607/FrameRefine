const assert=require('node:assert/strict');
require('../extension/engine.js');
const size=FrameRefineEngine.renderSize;
for(const stream of [true,false]){
  assert.deepEqual(size(1920,1080,1757,988,2560,1600,true,stream),[2560,1440]);
  assert.deepEqual(size(1920,1080,2478,1394,2560,1600,true,stream),[2478,1394]);
  assert.deepEqual(size(3840,2160,1757,988,2560,1600,true,stream),[3840,2160]);
  assert.deepEqual(size(1920,1080,1757,988,2560,1600,false,stream),[1920,1080]);
  assert.deepEqual(size(1080,1920,494,878,2560,1600,true,stream),[1080,1920]);
  assert.deepEqual(size(640,360,1280,720,2560,1600,true,stream),[1280,720]);
  assert.deepEqual(size(1920,1080,1920,1080,1920,1080,true,stream),[1920,1080]);
}
assert.deepEqual(FrameRefineEngine.videoSize(2560,1440,1757,988,true),[1756,988]);
assert.deepEqual(FrameRefineEngine.videoSize(1920,1080,1757,988,false),[1920,1080]);
assert.deepEqual(FrameRefineEngine.videoSize(2560,1440,2560,1440,true),[2560,1440]);
const spared=(...a)=>FrameRefineEngine.spared({upscale:true,saveNative:true},...a);
assert.equal(spared(2560,1440,2560,1440),true);
assert.equal(spared(2560,1440,2561,1441),true,'one pixel of rounding');
assert.equal(spared(3840,2160,2560,1440),true);
assert.equal(spared(1920,1080,1757,988),true,'a small player');
assert.equal(spared(1920,1080,2560,1440),false);
assert.equal(spared(1920,1080,0,0),false);
assert.equal(FrameRefineEngine.spared({upscale:true},2560,1440,2560,1440),false,'off unless chosen');
assert.equal(FrameRefineEngine.spared({upscale:false,saveNative:true},2560,1440,2560,1440),false);
console.log('PASS render size, HDR video plane, high DPI, portrait, native, 4K and FG-only');
