// Refresh the bundled official JMA station coordinates. Run: node scripts/update-intensity-stations.mjs
import { writeFile, mkdir } from 'node:fs/promises';
const source='https://www.jma.go.jp/jma/kishou/know/jishin/intens-st/stations.json';
const response=await fetch(source);
if(!response.ok)throw Error(`JMA HTTP ${response.status}`);
const stations=await response.json();
if(!Array.isArray(stations)||stations.length<4000||stations.some(s=>!s.name||!Number.isFinite(Number(s.lat))||!Number.isFinite(Number(s.lon))))throw Error('Unexpected JMA station catalog');
await mkdir('web/public/data',{recursive:true});
await writeFile('web/public/data/intensity-stations.json',JSON.stringify({source,retrievedAt:new Date().toISOString(),stations:stations.map(s=>({name:s.name,pref:Number(s.pref),lat:Number(s.lat),lon:Number(s.lon)}))}));
console.log(`Saved ${stations.length} JMA stations`);
