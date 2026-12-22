// A browser enlarges a video before a screen capture can see it. The enlargement
// is linear, so the small original frame can be computed back from the picture.
// fit() finds the original size and exact place, weights() inverts one axis.
globalThis.FrameRefineRestore=(()=>{
  const bins=new Uint32Array(400);
  const heights=[144,240,270,288,360,480,540,576,720,1080,1440];
  // Shown sample i lies between source samples lo and lo+1. The video covers
  // a..b on this axis, in shown pixels.
  function place(i,a,b,m){
    const p=Math.min(m-1,Math.max(0,(i+.5-a)*m/(b-a)-.5)),lo=Math.min(m-2,Math.floor(p));
    return [lo,p-lo];
  }
  // Solve the least squares fit of m source samples to each line, then return
  // the median over lines of the mean error. A line is {data,n}.
  // With edges, only judge both ends, without leaving anything out.
  function error(lines,n,a,b,m,edges){
    const from=Math.max(0,Math.ceil(a)+(edges?0:1)),to=Math.min(n,Math.floor(b)-(edges?0:1));
    const D=new Float64Array(m).fill(1e-4),O=new Float64Array(m),L=new Int32Array(n),T=new Float64Array(n);
    for(let i=from;i<to;i++){
      const [lo,t]=place(i,a,b,m);L[i]=lo;T[i]=t;
      D[lo]+=(1-t)*(1-t);D[lo+1]+=t*t;O[lo]+=t*(1-t);
    }
    for(let j=1;j<m;j++){O[j-1]/=D[j-1];D[j]-=O[j-1]*O[j-1]*D[j-1];}
    const all=[],x=new Float64Array(m);
    for(const y of lines){
      x.fill(0);
      for(let i=from;i<to;i++){x[L[i]]+=(1-T[i])*y[i];x[L[i]+1]+=T[i]*y[i];}
      for(let j=1;j<m;j++)x[j]-=O[j-1]*x[j-1];
      for(let j=0;j<m;j++)x[j]/=D[j];
      for(let j=m-2;j>=0;j--)x[j]-=O[j]*x[j+1];
      // Subtitles and buttons sit on top of the video. Leave out the worst fifth.
      const off=new Float64Array(to-from);
      for(let i=from;i<to;i++)off[i-from]=Math.abs(x[L[i]]+(x[L[i]+1]-x[L[i]])*T[i]-y[i]);
      if(edges){
        const k=Math.ceil(1.6*(b-a)/m)+1;let e=0;
        for(let i=0;i<k;i++)e+=off[i]+off[off.length-1-i];
        all.push(e/k/2);continue;
      }
      // Mean without the worst part, using bins instead of a full sort.
      bins.fill(0);
      for(let i=0;i<off.length;i++)bins[Math.min(399,off[i]*20400|0)]++;
      let e=0,left=Math.floor(off.length*.8);const keep=left;
      for(let i=0;i<400 && left>0;i++){const k=Math.min(left,bins[i]);e+=k*(i+.5)/20400;left-=k;}
      all.push(e/keep);
    }
    return all.sort((p,q)=>p-q)[all.length>>1];
  }
  // Move both ends until the fit is best. A few lines find the place, all
  // lines settle it.
  async function align(lines,n,m,rest,reach=4){
    const few=lines.filter((_,i)=>i%3===1),scale=n/m;
    let best=[1e9,0,n];
    const test=(set,a,b)=>{const e=error(set,n,a,b,m)*(1+.03*(Math.abs(a)+Math.abs(b-n)));if(e<best[0])best=[e,a,b];};
    const step=Math.max(.5,Math.min(1,scale/5));
    for(let a=-reach;a<=reach;a+=step){for(let b=-reach;b<=reach;b+=step)test(few,a,n+b);await rest();}
    best[0]=1e9;
    for(const fine of [step/2,step/4,step/8]){
      const [,a0,b0]=best;
      for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++)test(lines,a0+a*fine,b0+b*fine);
      await rest();
    }
    return best;
  }
  // A shift by a whole source pixel fits just as well inside. At the ends it
  // either reaches into the page or leaves picture out.
  function settle(lines,n,[e,a,b],m){
    const scale=(b-a)/m;let best=null;
    for(const k of [0,-1,1]){
      const at=[a+k*scale,b+k*scale];
      if(at[0]<-6 || at[1]>n+6)continue;
      const score=error(lines,n,at[0],at[1],m,true)+(Math.max(0,at[0])+Math.max(0,n-at[1]))*.1/255;
      if(!best || score<best[0]*.8)best=[score,...at];
    }
    return [e,best[1],best[2]];
  }
  // The true size stands out: slightly different sizes fit much worse.
  function dip(lines,n,[e,a,b],m){
    const near=[.94,.965,1.035,1.06].map(k=>error(lines,n,a,b,Math.round(m*k))).sort((p,q)=>p-q);
    return e/((near[1]+near[2])/2+1e-9);
  }
  // columns and rows hold gamma coded brightness, 0 to 1.
  async function fit(columns,rows,width,height,rest=async()=>{}){
    const busy=lines=>lines.filter(y=>{let c=0;for(let i=1;i<y.length;i++)c+=Math.abs(y[i]-y[i-1]);return c>.6;});
    columns=busy(columns);rows=busy(rows);
    if(columns.length<5 || rows.length<5)return null;
    let found=null;
    for(const m of heights){
      if(height/m<1.12)break;
      const at=await align(columns,height,m,rest);
      // The true size leaves little more than rounding, about .2 of 255 levels.
      if(at[0]>.35/255)continue;
      const score=dip(columns,height,at,m);
      if(score<.9 && (!found || score<found.score*.85))found={m,at,score};
    }
    if(!found)return {none:true};
    const {m}=found,at=settle(columns,height,found.at,m),guess=m*width/(at[2]-at[1]);
    let best=null;
    // Common sizes first. One column more or less fits almost as well.
    const usual={144:256,240:426,360:640,480:854,720:1280,1080:1920,1440:2560}[m];
    for(const w of new Set([...(Math.abs(usual-guess)<4?[usual]:[]),Math.round(guess/2)*2,Math.floor(guess),Math.ceil(guess),Math.round(guess/2)*2-2,Math.round(guess/2)*2+2])){
      const x=await align(rows,width,w,rest,3);
      if(!best || x[0]<best.x[0]*.8)best={w,x};
    }
    if(best.x[0]>.45/255 || dip(rows,width,best.x,best.w)>.93)return {none:true};
    best.x=settle(rows,width,best.x,best.w);
    return {w:best.w,h:m,x:[best.x[1],best.x[2]],y:[at[1],at[2]],error:at[0],score:found.score};
  }
  // One row of weights per source sample: which shown samples to add, and how
  // much. The exact inverse fades within a few source samples.
  function weights(n,a,b,m){
    const scale=(b-a)/m,taps=Math.min(n,2*Math.ceil(4*scale)+2);
    const D=new Float64Array(m).fill(1e-4),O=new Float64Array(m),cells=Array.from({length:m},()=>[]);
    for(let i=Math.max(0,Math.ceil(a-.25));i<Math.min(n,Math.floor(b+.25));i++){
      const [lo,t]=place(i,a,b,m);
      D[lo]+=(1-t)*(1-t);D[lo+1]+=t*t;O[lo]+=t*(1-t);
      cells[lo].push([i,1-t]);cells[lo+1].push([i,t]);
    }
    for(let j=1;j<m;j++){O[j-1]/=D[j-1];D[j]-=O[j-1]*O[j-1]*D[j-1];}
    const data=new Float32Array(m*(taps+1)),x=new Float64Array(m);
    for(let j=0;j<m;j++){
      // Column j of the inverse normal matrix, limited to its neighbours.
      const lo=Math.max(0,j-6),hi=Math.min(m-1,j+6);
      x.fill(0,lo,hi+1);x[j]=1;
      for(let k=j+1;k<=hi;k++)x[k]=-O[k-1]*x[k-1];
      for(let k=lo;k<=hi;k++)x[k]/=D[k];
      for(let k=hi-1;k>=lo;k--)x[k]-=O[k]*x[k+1];
      const start=Math.max(0,Math.min(n-taps,Math.round(a+(j+.5)*scale-taps/2)));
      const row=j*(taps+1);data[row]=start;
      let sum=0;
      for(let k=lo;k<=hi;k++)for(const [i,w] of cells[k])if(i>=start && i<start+taps){data[row+1+i-start]+=x[k]*w;sum+=x[k]*w;}
      for(let i=1;i<=taps;i++)data[row+i]/=sum;
    }
    return {data,taps};
  }
  return {fit,weights,error,align,dip,heights};
})();
