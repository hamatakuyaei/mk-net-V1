export function requireValid(condition, message) { if (!condition) throw Object.assign(new Error(message), { status: 400 }); }
const finite = x => typeof x === 'number' && Number.isFinite(x);
export function validateStation(s) {
  requireValid(s && /^[a-z0-9-]{3,40}$/.test(s.id), 'id: 3–40 lowercase letters, digits or hyphens');
  requireValid(typeof s.name === 'string' && s.name.length > 0 && s.name.length <= 80, 'name required (max 80)');
  requireValid(finite(s.latitude) && Math.abs(s.latitude)<=90 && finite(s.longitude) && Math.abs(s.longitude)<=180, 'invalid coordinates');
  requireValid(finite(s.sampleRate) && s.sampleRate>=50 && s.sampleRate<=240, 'sampleRate must be 50–240 Hz');
  requireValid(s.sensor && typeof s.sensor.model==='string' && s.sensor.model.length<=80, 'sensor.model required');
  for (const key of ['rangeG','resolutionBits','noiseDensityUgSqrtHz']) requireValid(s.sensor[key] === null || (finite(s.sensor[key]) && s.sensor[key]>0), `sensor.${key}: positive number or null (unknown)`);
  requireValid(typeof s.installation === 'string' && s.installation.length<=200, 'installation required (max 200)');
  const extras={};for(const [key,max] of [['locationLabel',200],['groundAmplificationSource',200],['notes',1000]]){requireValid(s[key]===undefined||typeof s[key]==='string'&&s[key].length<=max,`invalid ${key}`);if(s[key]!==undefined)extras[key]=s[key];}
  requireValid(s.groundAmplification===undefined||s.groundAmplification===null||finite(s.groundAmplification)&&s.groundAmplification>0&&s.groundAmplification<=100,'groundAmplification must be >0 and <=100, or null');
  if(s.groundAmplification!==undefined)extras.groundAmplification=s.groundAmplification;
  requireValid(s.sensor.accuracyMg===undefined||s.sensor.accuracyMg===null||finite(s.sensor.accuracyMg)&&s.sensor.accuracyMg>0,'invalid sensor.accuracyMg');
  requireValid(s.sensor.specificationNote===undefined||typeof s.sensor.specificationNote==='string'&&s.sensor.specificationNote.length<=300,'invalid sensor.specificationNote');
  return {id:s.id,name:s.name,latitude:s.latitude,longitude:s.longitude,sampleRate:s.sampleRate,sensor:{model:s.sensor.model,rangeG:s.sensor.rangeG,resolutionBits:s.sensor.resolutionBits,noiseDensityUgSqrtHz:s.sensor.noiseDensityUgSqrtHz,...(s.sensor.accuracyMg!==undefined?{accuracyMg:s.sensor.accuracyMg}:{}),...(s.sensor.specificationNote!==undefined?{specificationNote:s.sensor.specificationNote}:{})},installation:s.installation, demo: s.demo === true,...extras};
}
export function validateBatch(b, station, now=Date.now()) {
  requireValid(b && Number.isSafeInteger(b.sequence) && b.sequence>=0, 'invalid sequence');
  requireValid(b.unit === 'gal', 'unit must be gal');
  const model=x=>x==='LSM6DSV16XTR'?'LSM6DSV16X':x;
  requireValid(b.sensorModel===undefined||typeof b.sensorModel==='string'&&model(b.sensorModel)===model(station.sensor.model),'sensor model differs from registration');
  requireValid(b.sampleRate === station.sampleRate, 'sample rate differs from registration');
  requireValid(finite(b.startedAt) && Math.abs(now-b.startedAt)<120000, 'startedAt must be UTC epoch ms within 120s');
  requireValid(Array.isArray(b.samples) && b.samples.length>=1 && b.samples.length<=Math.ceil(station.sampleRate*2), 'batch must contain at most 2 seconds');
  requireValid(b.samples.every(p=>Array.isArray(p)&&p.length===3&&p.every(v=>finite(v)&&Math.abs(v)<=station.sensor.rangeG*980.665)), 'samples must be three finite gal values within sensor range');
  requireValid(b.startedAt + b.samples.length*1000/b.sampleRate <= now+5000, 'samples extend into future');
  return b;
}
