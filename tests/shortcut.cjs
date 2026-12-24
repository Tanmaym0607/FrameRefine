// The background script tells a shortcut on the page from a switch in the
// popup, and never starts scaling itself.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const event=()=>{const all=[];return {addListener:f=>all.push(f),fire:(...a)=>all.map(f=>f(...a))};};
const port=(name,sender)=>({name,sender,sent:[],onMessage:event(),onDisconnect:event(),postMessage(m){this.sent.push(structuredClone(m));}});
const connect=event(),host=port('host'),timers=[];
const tab={id:7,windowId:1};
const chrome={
  runtime:{id:'x',getURL:p=>'chrome-extension://x/'+p,getManifest:()=>({version:'1',content_scripts:[{}]}),
    connectNative:()=>host,onConnect:connect,onInstalled:event(),onMessage:event()},
  windows:{onBoundsChanged:event(),onRemoved:event(),onFocusChanged:event(),get:async()=>({state:'normal'})},
  tabs:{onActivated:event(),query:async()=>[tab]},scripting:{}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../extension/worker.js'),'utf8'),{chrome,Response,setTimeout,clearTimeout,
  setInterval:f=>timers.push(f),fetch:async()=>({json:async()=>({version:'1'})}),caches:{open:async()=>({match:async()=>null,put(){}})}});
(async()=>{
  const video=port('video',{tab}),popup=port('popup',{url:chrome.runtime.getURL('popup.html')});
  connect.fire(video);
  await new Promise(r=>setTimeout(r,20));
  const report={score:100e6,stats:null,bounds:null};
  video.onMessage.fire(report);
  // The desktop app starts paused. Its tab may not become active.
  host.onMessage.fire({settings:{suspended:true},enabled:false,selected:true});
  for(const f of timers)f();
  await new Promise(r=>setTimeout(r,20));
  assert(host.sent.length && host.sent.every(m=>m.type==='report'));
  assert(video.sent.length && video.sent.every(m=>m.active===false));
  const last=()=>host.sent.at(-1);
  for(const type of ['togglePair','toggleUpscale','toggleFG']){
    video.onMessage.fire({type});
    assert.deepEqual(last(),{type,field:'shortcut'});
  }
  connect.fire(popup);
  popup.onMessage.fire({type:'togglePair'});
  assert.deepEqual(last(),{type:'togglePair'});
  popup.onMessage.fire({type:'scale'});
  assert.deepEqual(last(),{type:'scale'});
  console.log('PASS shortcut');
})().catch(e=>{console.error(e);process.exit(1);});
