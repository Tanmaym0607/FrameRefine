// The AI cores of an RTX card, for pictures and video files. The app runs them
// in a process of their own. This side only fills and reads shared memory.
globalThis.FrameRefineAi=(()=>{
  const host=window.chrome?.webview,waiting=[],changed=new Set();
  const own={card:false,installed:false,percent:null,problem:'',kind:''};
  let input,output,opened='',busy=Promise.resolve();
  const post=value=>host.postMessage({type:'ai',value});
  const tell=()=>{for(const f of changed)f();};
  // The next answer that ends a step. Others only report progress.
  const answer=(...states)=>new Promise((resolve,reject)=>waiting.push({states,resolve,reject}));
  const fail=text=>{opened='';for(const w of waiting.splice(0))w.reject(Error(text));};
  host?.addEventListener('message',event=>{
    const m=event.data?.ai;
    if(!m)return;
    if(m.state==='state')Object.assign(own,{card:m.card,installed:m.installed});
    if(m.state==='installing')own.percent=m.percent;
    if(m.state==='installed')Object.assign(own,{installed:true,percent:null});
    if(m.state==='closed')opened='';
    if(m.state==='part')own.part?.(m.part,m.parts);
    if(m.state==='failed'){own.percent=null;fail(m.text || 'The AI engine stopped.');}
    const at=waiting.findIndex(w=>w.states.includes(m.state));
    if(at>=0)waiting.splice(at,1)[0].resolve(m);
    tell();
  });
  host?.addEventListener('sharedbufferreceived',event=>{
    const which=event.additionalData?.ai;
    if(which==='input'){release(input);input=event.getBuffer();}
    if(which==='output'){release(output);output=event.getBuffer();}
  });
  // One thing after the other.
  const line=f=>busy=busy.catch(()=>{}).then(f);
  const release=buffer=>{if(buffer)host.releaseBuffer?.(buffer);};
  Object.defineProperty(own,'usable',{get:()=>own.card && own.installed && !own.problem});
  Object.assign(own,{
    onchange(f){changed.add(f);},
    ask(){if(host)post({cmd:'state'});},
    async install(){
      own.problem='';own.percent=0;tell();
      const done=answer('installed');post({cmd:'install'});
      try{await done;}catch(e){own.problem=e.message;tell();throw e;}
    },
    stop(){if(opened)post({cmd:'stop'});},
    // passes: 1 for twice the size, 2 for four times. any: sizes change from
    // picture to picture, so use one of a few prepared ones, not an exact one.
    prepare(width,height,passes,any){
      return line(async()=>{
        const key=[width,height,passes,any].join();
        if(opened===key)return;
        opened='';
        const ready=answer('ready');
        post({cmd:'open',width,height,passes,any});
        own.kind=(await ready).kind;opened=key;
      });
    },
    // pixels: RGBA of width x height. The answer is valid until the next call,
    // and null when stopped.
    async enlarge(pixels,width,height,passes,any,part){
      await own.prepare(width,height,passes,any);
      return line(async()=>{
        new Uint8Array(input).set(pixels);
        own.part=part;
        const done=answer('done','stopped');post({cmd:'frame'});
        return (await done).state==='done'?new Uint8ClampedArray(output,0,width*height*(passes===1?16:64)):null;
      });
    }
  });
  return own;
})();
