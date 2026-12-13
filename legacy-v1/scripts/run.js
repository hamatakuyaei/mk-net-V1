import {spawn} from 'node:child_process';
import {appendFileSync,mkdirSync,existsSync} from 'node:fs';
mkdirSync('data',{recursive:true});let stopping=false;
const children=new Set();
function start(command,args,name){
  if(stopping)return;
  const child=spawn(command,args,{env:process.env,stdio:['ignore','pipe','pipe'],windowsHide:true});children.add(child);
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{const line=`[${name}] ${data}`;process.stdout.write(line);appendFileSync('data/runtime.log',line);});
  child.on('error',e=>console.error(name+': '+e.message));
  child.on('close',()=>{children.delete(child);if(!stopping)setTimeout(()=>start(command,args,name),3000);});
}
start(process.execPath,['server/index.js'],'server');
const connector=process.env.CLOUDFLARED_PATH||(process.platform==='win32'&&existsSync('tools/cloudflared.exe')?'tools/cloudflared.exe':'cloudflared');
start(connector,['tunnel','--config',process.env.TUNNEL_CONFIG||'tools/tunnel.yml','run'],'tunnel');
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{stopping=true;for(const child of children)child.kill();setTimeout(()=>process.exit(0),500);});
