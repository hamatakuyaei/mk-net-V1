// Operator tool for the original, secret-backed station. Never prints credentials.
// Run using the Wrangler-compatible Node runtime and --env-file=.env.
import {mkdirSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const mode=process.argv[2]?.toLowerCase();
if(!['adxl335','lsm6dsv16xtr'].includes(mode))throw Error('Specify adxl335 or lsm6dsv16xtr');
if(!process.env.ORIGIN_SECRET)throw Error('ORIGIN_SECRET missing');
const stationId=process.env.STATION_ID||'mk-001';
const registryBase=process.env.REGISTRY_URL||'https://mk-net.mk-net.workers.dev';
const response=await fetch(new URL('/internal/registry',registryBase),{headers:{Authorization:'Bearer '+process.env.ORIGIN_SECRET},redirect:'manual',signal:AbortSignal.timeout(10000)});
if(!response.ok)throw Error('Registry unavailable: '+response.status);
const {rows}=await response.json();
const legacy=rows.filter(row=>!Object.hasOwn(row,'is_public')).map(row=>({station:JSON.parse(row.metadata),tokenHash:row.token_hash}));
const target=legacy.find(row=>row.station.id===stationId);
if(!target)throw Error('Not an original secret-backed station; edit the owned station through its management page');
mkdirSync('data',{recursive:true});
writeFileSync('data/sensor-profile-before-'+Date.now()+'.json',JSON.stringify(legacy),{mode:0o600});
target.station.sensor=mode==='adxl335'
  ?{model:'ADXL335',rangeG:3,resolutionBits:12,noiseDensityUgSqrtHz:null,accuracyMg:null,specificationNote:'Temporary analog sensor; 3.3V nominal, 330mV/g, 1650mV zero, 50Hz module filter; ESP32 ADC1 12-bit; per-axis gain/offset and ADC accuracy unverified. IC typical noise X/Y 150, Z 300 ug/sqrt(Hz).'}
  :{model:'LSM6DSV16XTR',rangeG:2,resolutionBits:16,noiseDensityUgSqrtHz:null,accuracyMg:null,specificationNote:'120Hz FIFO with sensor timestamps; gain, offset and mounting calibration unverified.'};
target.station.sampleRate=120;
const child=spawn(process.execPath,['node_modules/wrangler/bin/wrangler.js','secret','bulk','--profile','mk-net-next'],{stdio:['pipe','inherit','inherit'],windowsHide:true});
child.stdin.end(JSON.stringify({STATION_REGISTRY_SNAPSHOT:JSON.stringify(legacy)}));
const exit=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});
if(exit!==0)throw Error('Worker profile update failed');
console.log('Updated station sensor profile:',stationId,target.station.sensor.model,'range',target.station.sensor.rangeG);
let propagated=false;
for(let attempt=0;attempt<5;attempt++){
  const r=await fetch(new URL('/internal/registry',registryBase),{headers:{Authorization:'Bearer '+process.env.ORIGIN_SECRET},redirect:'manual',signal:AbortSignal.timeout(10000)});
  if(r.ok){const current=await r.json();const row=current.rows?.find(row=>row.id===stationId);if(row&&JSON.parse(row.metadata).sensor.model===target.station.sensor.model){propagated=true;break;}}
  else await r.body?.cancel();
  await new Promise(resolve=>setTimeout(resolve,3000));
}
if(!propagated)throw Error('Worker propagation pending; keep the device stopped and sync again after propagation');
// Prompt the local origin to reload and discard calculations from the previous sensor.
try{const r=await fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/internal/registry-sync',{method:'POST',headers:{Authorization:'Bearer '+process.env.ORIGIN_SECRET},signal:AbortSignal.timeout(15000)});await r.body?.cancel();console.log('Local registry sync:',r.status);}catch{console.log('Local origin unavailable; metadata will reload on next start/sync');}
