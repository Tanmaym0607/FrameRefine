const assert = require('node:assert/strict');
require('../extension/engine.js');
const Engine = globalThis.FrameRefineEngine;

for (const name of ['amd', 'AMD Radeon Graphics', 'Advanced Micro Devices, Inc.', 'ATI', '0x1002', '1002'])
  assert.equal(Engine.isAmdVendor(name), true, name);
for (const name of [undefined, '', 'nvidia', 'NVIDIA Corporation', 'intel', '0x10de', 'apple', 'unknown'])
  assert.equal(Engine.isAmdVendor(name), false, name);

// A mock texture ledger checks the allocation plan without requiring drivers.
for (const amd of [false,true]) {
  const e = Object.assign(Object.create(Engine.prototype), {
    amd, resources:[], networks:{}, pipelines:{},
    texture(width,height) {
      const t = {width,height,destroy(){ this.destroyed=true; }};
      this.resources.push(t);
      return t;
    }
  });
  const allocate = fgOnly => {
    e.fgOnly=fgOnly;
    e.allocate(1920,1080,3840,2160,0);
  };
  allocate(false);
  const initial=e.resources.slice();
  allocate(true);
  assert.ok(initial.every(t=>t.destroyed));
  assert.equal(e.resources.length,amd?3:7);
  assert.notEqual(e.old,e.current);
  assert.equal(e.current.width,3840);
  assert.equal(e.flow.width,320);
  assert.equal(e.passes.length,0);
  const fg=e.resources.slice();
  allocate(false);
  assert.ok(fg.every(t=>t.destroyed));
  assert.ok(e.raw && e.older && e.fresh && e.inverse && e.priorFlow);
  assert.equal(e.resources.length,9);
}
console.log('PASS vendor identification and full-resolution frame generation toggles');
