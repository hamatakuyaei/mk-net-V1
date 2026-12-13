import { writeFileSync, readFileSync } from 'node:fs';
const base=process.env.API_BASE||'http://127.0.0.1:3000';
const response=await fetch(base+'/api/v1/stations',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${process.env.ADMIN_TOKEN}`,...(process.env.ORIGIN_SECRET?{'X-MK-Origin-Secret':process.env.ORIGIN_SECRET}:{})},body:JSON.stringify({id:'mk-001',name:'東京高専電子科フロア',latitude:35.6393414,longitude:139.2980431,sampleRate:120,sensor:{model:'LSM6DSV16X',rangeG:2,resolutionBits:16,noiseDensityUgSqrtHz:null},installation:'東京高専電子科フロア・固定方法と校正は未確認'})});
const result=await response.json();
if(!response.ok) throw new Error(JSON.stringify(result));
writeFileSync('.env',readFileSync('.env','utf8').replace(/^STATION_TOKEN=.*$/m,`STATION_TOKEN=${result.token}`),{mode:0o600});
console.log('Registered mk-001; station token saved privately in .env.');
