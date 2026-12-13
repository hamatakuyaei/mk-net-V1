export function parseSerialSample(line){
  if(!line.startsWith('{')) return null;
  const p=JSON.parse(line);
  if(p.type!=='sample') return null;
  if(p.unit!=='gal'||p.sampleRate!==120||!Number.isSafeInteger(p.us)||!Number.isSafeInteger(p.index)||![p.x,p.y,p.z].every(Number.isFinite)) throw new Error('Invalid serial sample');
  return p;
}
export class SampleBatcher{
  constructor(rate,emit){this.rate=rate;this.emit=emit;this.reset();}
  reset(){this.samples=[];this.previous=null;this.anchor=null;this.nextUs=null;}
  add(p){
    // Sensor ready polling is timestamped on the ESP, not on arrival at the PC.
    if(this.previous&&(p.index!==this.previous.index+1||p.us<=this.previous.us||Math.abs(p.us-this.previous.us-1e6/this.rate)>3000))this.reset();
    if(!this.anchor){this.anchor={us:p.us,utc:Date.now()};this.nextUs=p.us;}
    // Convert the measured ESP timestamps onto a uniform grid. The sensor's
    // nominal ODR can differ by several percent. Never bridge a missing index.
    const prev=this.previous||p;
    while(this.nextUs<=p.us){
      if(!this.samples.length)this.startedAt=this.anchor.utc+(this.nextUs-this.anchor.us)/1000;
      const alpha=p.us===prev.us?1:(this.nextUs-prev.us)/(p.us-prev.us);
      this.samples.push(['x','y','z'].map(a=>prev[a]+alpha*(p[a]-prev[a])));
      this.nextUs+=1e6/this.rate;
      if(this.samples.length===this.rate){this.emit({startedAt:this.startedAt,sampleRate:this.rate,unit:'gal',samples:this.samples});this.samples=[];}
    }
    this.previous=p;
  }
}
