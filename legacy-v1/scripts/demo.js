// Explicit synthetic station; never used for push notifications.
const base=process.env.API_BASE||'http://127.0.0.1:3000';
const headers={'Content-Type':'application/json',...(process.env.ORIGIN_SECRET?{'X-MK-Origin-Secret':process.env.ORIGIN_SECRET}:{})};
const id='demo-'+Date.now().toString(36);
const r=await fetch(`${base}/api/v1/stations`,{method:'POST',headers:{...headers,Authorization:`Bearer ${process.env.ADMIN_TOKEN}`},body:JSON.stringify({id,name:'合成波テスト（実観測ではありません）',latitude:36,longitude:138,sampleRate:120,sensor:{model:'Synthetic sine',rangeG:2,resolutionBits:16,noiseDensityUgSqrtHz:null},installation:'ソフトウェアによる試験信号',demo:true})});
if(!r.ok)throw new Error('Cannot register demo');const {token}=await r.json();let sequence=0;const start=Date.now();
console.log('Synthetic test started. Ctrl+C to stop.');
setInterval(async()=>{
  const seq=sequence++,startedAt=start+seq*1000;const samples=Array.from({length:120},(_,i)=>{const t=seq+i/120,a=2+25*(.5+.5*Math.sin(t/12));return [a*Math.sin(2*Math.PI*t),a*.3*Math.sin(4*Math.PI*t),980.665];});
  try{const res=await fetch(`${base}/api/v1/stations/${id}/samples`,{method:'POST',headers:{...headers,Authorization:`Bearer ${token}`},body:JSON.stringify({sequence:seq,startedAt,sampleRate:120,unit:'gal',samples}),signal:AbortSignal.timeout(3000)});if(!res.ok)console.warn('Upload:',res.status);}catch{console.warn('Server unavailable');}
},1000);
