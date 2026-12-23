// The input rate is that of the video, not that of the window. In full screen
// HDR on a 165 Hz display, Brave delivered about 100 updates a second for one
// video: extra ones came one or two refreshes after a real frame, with a small
// change. FrameFilter.cs has to leave them out. "--table" prints the numbers.
const assert=require('node:assert/strict');
const {run,frameFilter}=require('./pipeline.cjs');
const table=process.argv[2]==='--table';
const setup={native:[1920,1080],mode:'balanced',hz:165,target:165,gpu:5,transfer:4,fast:1.2,packed:true,seconds:7};
// Share of refreshes without a new frame that still update the window, how many
// of those change nothing, and the share of frames that come a refresh late.
const windows={
  'no extra updates':{},
  'as on the PC':{updates:.4,repeats:.1},
  'busy GPU':{updates:.4,repeats:.1,late:.25,gpu:9},
  'update on every refresh':{updates:1,late:.1}
};
// Slow and fast scenes in turn, a quarter of a second to two seconds long. The
// quiet ones change 10 to 17 percent of the picture, extra updates 2.
const scenes=index=>[.7,.14,.5,.12,.9][Math.floor(index/37)%5]*(1+.2*Math.sin(index*7));
(async()=>{
  const wrong=[];
  for(const [name,window] of Object.entries(windows))for(const source of [24,25,30,50,60,120])for(const change of [undefined,scenes]){
    const r=await run({...setup,...window,source,change,small:change?.02:.04}),title=`${source} FPS, ${name}${change?', changing scenes':''}: `;
    const inputs=r.inputs.slice(1),off=Math.max(...inputs.map(f=>Math.abs(f-source)/source));
    const text=title+`input ${r.inputs.join(' ')}, ${r.extras.toFixed(1)} extra and ${r.pictures.toFixed(1)} real a second, ${r.screen.toFixed(0)} shown, saving ${r.relief}`;
    if(table)console.log(text);
    // A scene that turns quiet may cost one frame and let a few extras through.
    if(off>(change?source>60?.35:.25:.16) || r.extras>Math.max(1.5,source*(change?.15:.03)) || r.pictures<source*(change?.9:.98))wrong.push(text);
    // The goal: a 165 Hz picture from 60 FPS video.
    if(source===60 && window.gpu===undefined && r.screen<(change?150:160))wrong.push(text+' (frame generation)');
  }
  assert.equal(wrong.length,0,wrong.length+' wrong:\n'+wrong.join('\n'));
  // Pictures lost before the reader are counted once, extra updates never.
  const lossy=frameFilter();
  for(let i=0;i<60;i++)lossy.Extra(i*1000/60,.6,true);
  assert.equal(lossy.Missed(1000/60,1),0,'only an extra update was skipped');
  assert.equal(lossy.Missed(2000/60,2),1,'a frame and an extra update were skipped');
  assert.equal(lossy.Missed(5000/60,1),1,'never more than were skipped');
  console.log('PASS Input rate at 24 to 120 FPS with extra window updates, late frames and quiet scenes');
})().catch(error=>{console.error(error.message);process.exit(1);});
