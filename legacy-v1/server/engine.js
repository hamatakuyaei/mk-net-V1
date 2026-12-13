import { calculateIntensity } from '../shared/intensity.js';
export class Engine {
  constructor() { this.states = new Map(); }
  ingest(station,batch) {
    let s = this.states.get(station.id);
    const dt=1000/station.sampleRate;
    const gap = s && (batch.sequence!==s.sequence+1 || Math.abs(batch.startedAt-s.nextAt)>dt*2);
    if (!s || gap) s={samples:[],sequence:-1,lastCalculated:0,result:null};
    s.samples.push(...batch.samples);
    s.samples=s.samples.slice(-Math.round(station.sampleRate*60));
    s.sequence=batch.sequence; s.nextAt=batch.startedAt+batch.samples.length*dt;
    s.lastReceived=Date.now(); s.lastSampleAt=s.nextAt-dt;
    if (s.samples.length>=station.sampleRate*5 && s.lastReceived-s.lastCalculated>=900) {
      s.result=calculateIntensity(s.samples,station.sampleRate); s.lastCalculated=s.lastReceived;
    }
    const means=[0,1,2].map(a=>s.samples.reduce((sum,p)=>sum+p[a],0)/s.samples.length);
    s.pgaGal=Math.max(...batch.samples.map(p=>Math.hypot(...p.map((v,a)=>v-means[a]))));
    s.ready=s.samples.length>=station.sampleRate*60;
    s.clipped=batch.samples.some(p=>p.some(x=>Math.abs(x)>=station.sensor.rangeG*980.665*.98));
    s.gap=Boolean(gap); this.states.set(station.id,s);
    return this.summary(station.id);
  }
  summary(id) {
    const s=this.states.get(id); if(!s) return {online:false,intensity:null,class:null,ready:false};
    const online=Date.now()-s.lastReceived<10000 && Date.now()-s.lastSampleAt<10000;
    return {...s.result,online,lastReceived:s.lastReceived,lastSampleAt:s.lastSampleAt,pgaGal:s.pgaGal,ready:s.ready,clipped:s.clipped,gap:s.gap,quality:s.clipped?'clipped':s.ready?'uncalibrated':'warming-up'};
  }
}
