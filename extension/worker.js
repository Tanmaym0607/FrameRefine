// One host port per browser profile. Send local playback metrics and geometry,
 // never pixels, document content or URLs.
const hostName='com.framerefine.desktop';
const clients=new Map();
const hdrKey=chrome.runtime.getURL('hdr-video-output-v2');
let hdrPriority=true;
const hdrCache=caches.open('frame-refine-options');
hdrCache.then(c=>c.match(hdrKey)).then(v=>{hdrPriority=v?.status!==204;broadcast();}).catch(()=>{broadcast();});
const popups=new Set();
let host, snapshot, primary, reconnect, activeTab, retry=1000;
const windowStates=new Map();
const selectedTabs=new Map();
const checks=new Map();
// An unpacked extension update does not reload existing documents. Reattach
// only to loaded pages covered by the same origins as the content script.
async function attachOpenPages(){
  const script=chrome.runtime.getManifest().content_scripts[0];
  const tabs=await chrome.tabs.query({discarded:false,status:'complete',url:script.matches});
  for(const tab of tabs){
    if(tab.id==null)continue;
    try{
      await chrome.scripting.executeScript({target:{tabId:tab.id,allFrames:true},files:script.js});
    }catch{/* Site permission denied, browser-managed page, or closed tab. */}
  }
}
chrome.runtime.onInstalled.addListener(()=>attachOpenPages().catch(()=>{}));
// The installer replaces this folder while the browser keeps the previous
// extension in memory. Load the new files as soon as the version changes.
async function updateFromDisk(){
  try{
    const disk=await (await fetch(chrome.runtime.getURL('manifest.json'),{cache:'no-store'})).json();
    if(disk.version && disk.version!==chrome.runtime.getManifest().version)chrome.runtime.reload();
  }catch{/* The folder is being replaced. Check again later. */}
}
setInterval(updateFromDisk,20000);
async function checkWindow(id){
  const token={};
  checks.set(id,token);
  try {
    const [window,tabs]=await Promise.all([
      chrome.windows.get(id),chrome.tabs.query({windowId:id,active:true})
    ]);
    if(checks.get(id)!==token)return;
    const visible=window.state!=='minimized';
    const tab=tabs[0]?.id;
    if(windowStates.get(id)!==visible || selectedTabs.get(id)!==tab){
      windowStates.set(id,visible);
      selectedTabs.set(id,tab);
      update();
    }
  } catch {
    if(checks.get(id)===token){
      windowStates.delete(id);
      selectedTabs.delete(id);
      update();
    }
  } finally {if(checks.get(id)===token)checks.delete(id);}
}
function checkWindows(){
  for(const id of new Set([...clients.keys()].map(port=>port.sender.tab.windowId)))checkWindow(id);
}
chrome.windows.onBoundsChanged?.addListener(window=>checkWindow(window.id));
chrome.windows.onRemoved.addListener(id=>{
  checks.delete(id);
  selectedTabs.delete(id);
  windowStates.delete(id);
  update();
});
chrome.windows.onFocusChanged.addListener(checkWindows);
setInterval(checkWindows,400);
chrome.tabs.onActivated.addListener(({tabId,windowId})=>{
  // Some Chromium builds keep a background document "visible" briefly.
  // Invalidate pending snapshots so they cannot reselect the previous tab.
  checks.delete(windowId);
  selectedTabs.set(windowId,tabId);
  activeTab=tabId;
  update();
  checkWindow(windowId);
});
chrome.windows.onFocusChanged.addListener(async windowId=>{
  if(windowId<0)return;
  const tabs=await chrome.tabs.query({windowId,active:true});
  activeTab=tabs[0]?.id;
  update();
});
function send(port,data) {
  try { port.postMessage(data); } catch { /* disconnected during navigation */ }
}
function broadcast() {
  for(const port of popups) send(port,snapshot?{...snapshot,hdrPriority}:{offline:true});
  for(const port of clients.keys()) {
    const active=port===primary && snapshot?.selected && snapshot.enabled;
    // The desktop LSFG preference applies to local players. Browsers generate
    // directly on the decoded frames, without a second display capture.
    send(port,{active:!!active,hdrPriority,display:snapshot?.display,settings:snapshot?.settings ? {...snapshot.settings,fgEngine:'builtin',lsfgActive:false}:undefined,residual:active?snapshot.residual:null});
  }
}
function connect() {
  if(host || reconnect || (!clients.size && !popups.size)) return;
  if(typeof chrome.runtime.connectNative!=='function'){
    snapshot={offline:true,noNative:true};
    broadcast();
    return;
  }
  let port;
  try {port=host=chrome.runtime.connectNative(hostName);}
  catch {
    snapshot={offline:true,noNative:true};
    broadcast();
    return;
  }
  port.onMessage.addListener(state=>{
    snapshot=state;
    retry=1000;
    broadcast();
  });
  port.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError;
    snapshot=host=null;
    broadcast();
    reconnect=setTimeout(()=>{reconnect=null;connect();},retry);
    retry=Math.min(retry*2,15000);
  });
  update();
}
function update() {
  let winner, best=0;
  for(const [port,report] of clients){
    const tab=port.sender.tab;
    if(!windowStates.get(tab.windowId) || selectedTabs.get(tab.windowId)!==tab.id)continue;
    const priority=report.score+(port.sender.tab.id===activeTab && report.score>1 ? 200e6 : 0);
    if(priority>best && Date.now()-report.time<2200) {
      best=priority;
      winner=port;
    }
  }
  if(winner!==primary) {
    primary=winner;
    broadcast();
  }
  if(host) send(host,{type:'report',score:best,stats:clients.get(primary)?.stats || null,
    bounds:clients.get(primary)?.bounds || null});
}
// Pages cannot read the files of the extension, and should not. Messages carry
// text, so the weights of Transformer Lite travel as base64.
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(message?.type!=='lite' || sender.id!==chrome.runtime.id)return;
  fetch(chrome.runtime.getURL('models/lite.frl')).then(async r=>{
    const bytes=new Uint8Array(await r.arrayBuffer());
    let text='';
    for(let i=0;i<bytes.length;i+=8192)text+=String.fromCharCode(...bytes.subarray(i,i+8192));
    reply(btoa(text));
  }).catch(()=>reply(null));
  return true;
});
chrome.runtime.onConnect.addListener(port=>{
  if(port.name==='popup' && port.sender.url===chrome.runtime.getURL('popup.html')){
    popups.add(port);
    port.onMessage.addListener(settings=>{
      if(settings.type==='hdrPriority'){
        hdrPriority=settings.value;
        hdrCache.then(c=>c.put(hdrKey,new Response(null,{status:hdrPriority?200:204})));
        broadcast();return;
      }
      if(settings.type==='reconnect'){
        clearTimeout(reconnect);
        reconnect=null;
        connect();
        update();
        return;
      }
      if(host) send(host,settings.type?settings:{type:'settings',settings});
    });
    send(port,snapshot?{...snapshot,hdrPriority}:{offline:true});
    port.onDisconnect.addListener(()=>popups.delete(port));
    connect();
    return;
  }
  if(port.name!=='video' || !port.sender.tab) return;
  checkWindow(port.sender.tab.windowId);
  port.onMessage.addListener(report=>{
    if(['toggleUpscale','toggleFG','togglePair','split'].includes(report.type)){
      const tab=port.sender.tab;
      if(host && windowStates.get(tab.windowId) && selectedTabs.get(tab.windowId)===tab.id &&
         clients.get(port)?.score>0){
        if(report.type==='split'){
          if(Number.isInteger(report.value) && report.value>0 && report.value<100)
            send(host,{type:'change',field:'split',value:report.value});
        }else send(host,{type:report.type,field:'shortcut'});
      }
      return;
    }
    if(!Number.isFinite(report.score))return;
    clients.set(port,{score:Math.max(0,Math.min(1e9,report.score)),time:Date.now(),
      stats:report.stats,bounds:report.bounds});
    connect();
    update();
  });
  port.onDisconnect.addListener(()=>{clients.delete(port);update();});
});
setInterval(update,350);
