// A sibling of the rendered picture, independent of site controls.
globalThis.FrameRefineIndicator = class {
  constructor(canvas,changeSplit){
    this.changeSplit=changeSplit;
    this.canvas=canvas;
    const badge=this.badge=document.createElement('span');
    badge.setAttribute('aria-hidden','true');
    badge.setAttribute('data-framerefine-indicator','');
    badge.style.cssText='all:initial;pointer-events:none;user-select:none;position:absolute;box-sizing:border-box;'+
      'z-index:2147483646;border:1px solid #d7ffff33;background:rgba(7,17,25,.64);color:#edfffb;'+
      'font:600 12px/18px "Segoe UI",sans-serif;letter-spacing:.25px;padding:3px 9px;'+
      'border-radius:7px;margin:0;white-space:nowrap;text-shadow:0 1px 2px #0008;'+
      'box-shadow:0 2px 8px #0002;';
    this.mode=document.createTextNode('');
    badge.append(this.mode);
    const counter=this.counter=document.createElement('span');
    counter.setAttribute('aria-hidden','true');
    counter.setAttribute('data-framerefine-fps','');
    counter.style.cssText='all:initial;pointer-events:none;user-select:none;position:absolute;'+
      'z-index:2147483646;color:white;font:bold 15px/20px Consolas,monospace;white-space:pre;'+
      'text-shadow:0 1px 2px black,0 0 3px black;margin:0;padding:0;border:0;direction:ltr;';
  }
  // rates: {fps, rendered, generating}, measured once a second.
  update(settings,level,rates,cropX=0,cropY=0,lite=false){
    const {badge,canvas,counter}=this;
    const width=(canvas.clientWidth||canvas.width)-2*cropX;
    const small=width<130 || (canvas.clientHeight||canvas.height)<72;
    this.divider(small?null:settings,cropX,cropY);
    if(small || !canvas.isConnected){
      badge.remove();counter.remove();
      return;
    }
    const parts=[],lsfg=settings.fgEngine==='lsfg';
    if(settings.indicator && settings.upscale!==false)
      parts.push((settings.mode==='adaptive' && settings.architecture!=='transformer'?'Auto · ':'')+(lite?'Transformer Lite':['Eco','Balanced','Quality','Aggressive','Experimental'][level]));
    if((settings.fgIndicator??settings.indicator) && settings.frames!==1)
      parts.push(lsfg?(settings.lsfgActive?'LSFG 4.0':'LSFG waiting'):
        !rates?'FG':rates.generating?'FG '+Math.round(10*rates.rendered/rates.fps)/10+'×':'FG idle');
    const label=parts.join(' · ');
    if(this.mode.data!==label)this.mode.data=label;
    // Active LSFG draws the same pair itself, on the final output.
    const pair=(settings.showFps??settings.indicator) && !settings.lsfgActive && rates?.fps>0 && rates.rendered>0
      ? rates.fps+' / '+rates.rendered : '';
    if(counter.textContent!==pair)counter.textContent=pair;
    // Roughly 8 px a letter. Leave room for the counter.
    if(label && 8*label.length+34+(pair?9*pair.length+12:0)<width)this.place(badge,cropX,cropY,false);else badge.remove();
    if(pair)this.place(counter,cropX,cropY,true);else counter.remove();
  }
  place(badge,cropX,cropY,left){
    const canvas=this.canvas;
    if(!badge.isConnected)canvas.after(badge);
    // Keep the FPS digits above fullscreen controls and outside clipped video parents.
    const fullscreen=left && document.fullscreenElement?.contains(canvas);
    const topLayer=fullscreen || document.fullscreenElement===canvas || canvas.matches(':popover-open');
    if(topLayer && !badge.matches(':popover-open')){
      badge.popover='manual';
      badge.showPopover();
    }else if(!topLayer && badge.hasAttribute('popover')){
      if(badge.matches(':popover-open'))badge.hidePopover();
      badge.removeAttribute('popover');
    }
    const box=canvas.getBoundingClientRect();
    // NVIDIA draws its own status in the video plane, underneath page UI.
    // Leave the top-right corner clear on the SDR video output path.
    const videoPlane=canvas.localName==='video' || canvas.getAttribute('data-framerefine')==='video';
    const room=box.width-2*cropX;
    const x=left?(topLayer?6:box.left+cropX+6):box.right-cropX-12-(videoPlane && room>=440?190:0);
    const y=left?(topLayer?4:box.top+cropY+4):box.top+cropY+12+(videoPlane && room<440 && box.height-2*cropY>=135?52:0);
    const parent=topLayer?null:badge.offsetParent;
    const rect=parent?.getBoundingClientRect();
    const body=parent===document.body && getComputedStyle(parent).position==='static';
    const dx=body?scrollX:-(rect?.left||0)+(parent?.scrollLeft||0)-(parent?.clientLeft||0);
    const dy=body?scrollY:-(rect?.top||0)+(parent?.scrollTop||0)-(parent?.clientTop||0);
    Object.assign(badge.style,{position:topLayer?'fixed':'absolute',left:(x+dx)+'px',top:(y+dy)+'px',
      right:'auto',bottom:'auto',transform:left?'none':'translateX(-100%)'});
  }
  divider(settings,cropX,cropY){
    const canvas=this.canvas;
    if(!this.changeSplit||!settings?.compare||settings.upscale===false||!canvas.isConnected){
      this.handle?.remove();this.handle=null;return;
    }
    if(!this.handle){
      const h=this.handle=document.createElement('button');
      h.textContent='↔';
      h.setAttribute('data-framerefine-divider','');
      h.setAttribute('aria-label','Drag to compare original and enhanced video');
      h.setAttribute('role','slider');h.setAttribute('aria-valuemin','1');h.setAttribute('aria-valuemax','99');
      h.style.cssText='all:initial;box-sizing:border-box;z-index:2147483647;position:absolute;cursor:ew-resize;touch-action:none;user-select:none;pointer-events:auto;transform:translate(-50%,-50%);text-align:center;background:#171923de;color:white;border:1px solid #8cfbe0;border-radius:20px;width:40px;height:32px;font:20px/28px Segoe UI;margin:0';
      h.onpointerdown=e=>{e.preventDefault();e.stopPropagation();h.setPointerCapture(e.pointerId);};
      h.onpointermove=e=>{
        if(!h.hasPointerCapture(e.pointerId))return;
        const b=canvas.getBoundingClientRect();
        const x=Math.max(1,Math.min(99,100*(e.clientX-b.left)/b.width));
        if(this.next!==x){this.next=x;this.changeSplit(x);this.moveHandle?.();}
        e.stopPropagation();
      };
      h.onlostpointercapture=()=>this.released=performance.now();
      h.onkeydown=e=>{
        if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
          const v=+h.getAttribute('aria-valuenow');
          this.next=null;
          this.changeSplit(e.key==='Home'?1:e.key==='End'?99:Math.max(1,Math.min(99,v+(e.key==='ArrowLeft'?-1:1))));
          e.preventDefault();e.stopPropagation();
        }
      };
      for(const type of ['click','dblclick','mousedown','mouseup','pointerup'])h.addEventListener(type,e=>{e.preventDefault();e.stopPropagation();});
    }
    const h=this.handle;
    // Keep the exact position after a drag. The saved value is a whole percent.
    if(this.next!=null && !h.matches(':active') && performance.now()-(this.released||0)>1500 && settings.split!==Math.round(this.next))this.next=null;
    this.moveHandle=()=>this.divider(settings,cropX,cropY);
    if(!h.isConnected)canvas.after(h);
    const top=canvas.matches(':popover-open');
    if(top&&!h.matches(':popover-open')){h.popover='manual';h.showPopover();}
    if(!top&&h.hasAttribute('popover')){if(h.matches(':popover-open'))h.hidePopover();h.removeAttribute('popover');}
    const box=canvas.getBoundingClientRect();
    const pos=top?null:h.offsetParent,b=pos?.getBoundingClientRect();
    const x=box.left+Math.max(cropX+4,Math.min(box.width-cropX-4,box.width*(this.next??settings.split??50)/100));
    const dx=pos===document.body&&getComputedStyle(pos).position==='static'?scrollX:-(b?.left||0)+(pos?.scrollLeft||0)-(pos?.clientLeft||0);
    const dy=pos===document.body&&getComputedStyle(pos).position==='static'?scrollY:-(b?.top||0)+(pos?.scrollTop||0)-(pos?.clientTop||0);
    h.setAttribute('aria-valuenow',settings.split??50);
    Object.assign(h.style,{position:top?'fixed':'absolute',left:x+dx+'px',top:box.top+box.height*.5+dy+'px',right:'auto',bottom:'auto'});
  }
  remove(){this.handle?.remove();this.badge.remove();this.counter.remove();}
};
