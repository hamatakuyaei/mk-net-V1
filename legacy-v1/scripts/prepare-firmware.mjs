// Run: node --env-file=.env scripts/prepare-firmware.mjs
import {writeFileSync} from 'node:fs';
for(const k of ['WIFI_SSID','WIFI_PASSWORD','STATION_TOKEN'])if(!process.env[k])throw Error(`${k} missing`);
const c=JSON.stringify;
const publicBase=new URL(process.env.PUBLIC_BASE_URL||'https://mk-net2.nittc.jp');
if(publicBase.protocol!=='https:'||publicBase.username||publicBase.password||publicBase.search||publicBase.hash||publicBase.pathname!=='/')throw Error('PUBLIC_BASE_URL must be an HTTPS origin');
const stationId=process.env.STATION_ID||'mk-001';
const wsEntryUrl=process.env.MKNET_WS_ENTRY_URL||`wss://${publicBase.host}/v1/mknet`;
// Deterministic non-zero 32-bit FNV-1a numeric station_id for MK-Net v2 binary frames.
let fnv=0x811c9dc5;
for(let i=0;i<stationId.length;i++){fnv^=stationId.charCodeAt(i);fnv=Math.imul(fnv,0x01000193)>>>0;}
const numericId=(fnv||1)>>>0;
writeFileSync('firmware/mk-net/config.h',`// Private file: never publish or commit. Generated locally.\n#pragma once\n#define MK_WIFI_SSID ${c(process.env.WIFI_SSID)}\n#define MK_WIFI_PASSWORD ${c(process.env.WIFI_PASSWORD)}\n#define MK_STATION_ID ${c(stationId)}\n#define MK_STATION_NUMERIC_ID 0x${numericId.toString(16).padStart(8,'0')}u\n#define MK_STATION_TOKEN ${c(process.env.STATION_TOKEN)}\n#define MK_API_BASE ${c(publicBase.origin)}\n#define MK_WS_ENTRY_URL ${c(wsEntryUrl)}\n#define MK_BUILD_EPOCH ${Math.floor(Date.now()/1000)}LL\n`,{mode:0o600});
console.log('Private firmware configuration prepared');
