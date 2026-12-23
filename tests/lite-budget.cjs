// Adaptive of Transformer Lite decides by time: what Lite takes for a picture of
// this size against what the video leaves for one.
const assert=require('node:assert/strict');
const {run,runExtension,liteSteps}=require('./pipeline.cjs');
const total=liteSteps.reduce((a,b)=>a+b),isLite=r=>r.model==='Transformer Lite';
// ms: for one picture of 2560 x 1440. The simulation counts in 1920 x 1080.
const steps=ms=>liteSteps.map(n=>n*ms/total*1920*1080/(2560*1440));
const wrong=[];
(async()=>{
  // On a 4K screen, because nothing is enlarged on one of 2560 pixels.
  // The test on the idle card can also say half of it. With generated frames the
  // clock of the card corrects that, which this simulation does not have.
  // Render time, frames a second of the video, target, and whether Lite stays.
  const cases=[[20,60,60,false],[20,30,30,true],[20,24,24,true],[20,60,120,false],[20,30,60,true],[12,60,60,true],[12,60,120,false],[40,30,30,false],[7,60,120,true]];
  for(const [ms,source,target,stays] of cases)for(const guess of target>source?[steps(ms)]:[steps(ms),steps(ms/2)]){
    const r=await run({width:3840,height:2160,native:[2560,1440],hz:165,transfer:3,draw:1,gpu:4,lite:steps(ms),guess,architecture:'cnn',mode:'adaptive',
      source,target,frames:target>source?0:1,seconds:14,tail:4});
    const text=`${ms} ms, ${source} FPS${target>source?' to '+target:''}, the test says ${Math.round(guess.reduce((a,b)=>a+b)*16/9)+' ms'}: ${r.model}, ${r.source.toFixed(1)} real, ${r.screen.toFixed(1)} shown, ${r.note||'no note'}`;
    if(process.argv[2]==='--table')console.log(text);
    if(isLite(r)!==stays || r.source<source*.97 || r.screen<target*.97)wrong.push(text);
  }
  // The decision alone, with a clock on the card.
  const vm=require('node:vm'),fs=require('node:fs');let now=1e4;
  const scope=vm.createContext({performance:{now:()=>now},console,globalThis:null});scope.globalThis=scope;
  vm.runInContext(fs.readFileSync(__dirname+'/../extension/engine.js','utf8')+';globalThis.Engine=FrameRefineEngine',scope);
  const make=()=>{const e=Object.create(scope.Engine.prototype);Object.assign(e,{liteModel:{},refused:{},real:{},known:{},device:{features:new Set(['shader-f16'])},relief:0,settled:0});
    e.prepareLite=async(w,h)=>{e.net={key:w+'x'+h,ms:12,times:[12],pieces:[],destroy(){}};};e.cutLite=()=>[1];e.release=()=>{};return e;};
  const ask=(e,fps,rate=1,w=2560,h=1440,lite='auto')=>{const x=e.liteFor(w,h,{lite,interval:1000/fps,rate,ow:2560,oh:1440});e.lite=x;return !!x;};
  const play=(e,seconds,...a)=>{let on;for(let t=0;t<seconds*30;t++){now+=33;on=ask(e,...a);}return on;};
  let e=make();play(e,1,60);e.gpuMs=20;
  assert.equal(play(e,1,60),true,'one second over the limit may be anything');
  assert.equal(play(e,3,60),false,'20 ms do not fit into 60 FPS');
  assert.match(e.liteNote,/20 ms.*17 ms/);
  assert.equal(play(e,1,30),true,'20 ms fit into 30 FPS, at once');
  e.gpuMs=20;assert.equal(play(e,4,30),true,'and stay there');
  assert.equal(play(e,4,60),false,'back at 60 FPS it is known to be too slow');
  now+=400000;assert.equal(play(e,1,60),true,'a new attempt after five minutes');
  e=make();play(e,1,30,4);e.gpuMs=30;
  assert.equal(play(e,3,30,4),false,'30 ms leave no room for generated frames');
  assert.equal(play(e,1,30,1),true,'without them they fit');
  e=make();play(e,1,60,1,2560,1440,'first');e.gpuMs=20;
  assert.equal(play(e,9,60,1,2560,1440,'first'),true,'Always on stays');
  e=make();assert.equal(play(e,1,30,1,3840,2160),false,'larger than 1440p');
  assert.equal(wrong.length,0,wrong.length+' wrong:\n'+wrong.join('\n'));
  console.log('PASS Adaptive keeps Lite as long as its render time fits the video and the target');
})().catch(error=>{console.error(error.message);process.exit(1);});
