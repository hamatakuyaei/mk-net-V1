// Diagnostic reader only. It never forwards USB data to the cloud.
import {SerialPort} from 'serialport';
import {appendFileSync,mkdirSync} from 'node:fs';
const port=new SerialPort({path:process.env.SERIAL_PORT||'COM8',baudRate:460800,autoOpen:false,rtscts:false});
mkdirSync('data',{recursive:true});
port.on('data',chunk=>{const text=chunk.toString();process.stdout.write(text);appendFileSync('data/device-wifi.log',text);});
await new Promise((resolve,reject)=>port.open(e=>e?reject(e):resolve()));
await new Promise((resolve,reject)=>port.set({dtr:false,rts:false},e=>e?reject(e):resolve()));
if(process.argv.includes('--reset')){
  await new Promise((resolve,reject)=>port.set({dtr:false,rts:true},e=>e?reject(e):resolve()));
  await new Promise(resolve=>setTimeout(resolve,100));
  await new Promise((resolve,reject)=>port.set({dtr:false,rts:false},e=>e?reject(e):resolve()));
}
const seconds=Math.max(5,Math.min(120,Number(process.argv[2])||45));
setTimeout(()=>port.close(),seconds*1000);
