import { defineConfig, loadEnv } from 'vite';
import {readFileSync} from 'node:fs';
export default defineConfig(({mode})=>{
  const env=loadEnv(mode,process.cwd(),'');
  const cloud=env.MK_PREVIEW_CLOUD==='true';
  const target=cloud?(env.PUBLIC_BASE_URL||'https://mk-net2.nittc.jp'):'http://127.0.0.1:3000';
  const headers=!cloud&&env.ORIGIN_SECRET?{'X-MK-Origin-Secret':env.ORIGIN_SECRET}:{};
  return {plugins:[{name:'document-header',transformIndexHtml(html){
    html=html.replace('<!-- document-header -->',readFileSync(new URL('./web/document-header.html',import.meta.url),'utf8'));
    let tags='<link rel="apple-touch-icon" href="/icon-192.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="MK-NET">';
    if(!html.includes('rel="manifest"'))tags+='<link rel="manifest" href="/manifest.webmanifest">';
    if(!html.includes('name="theme-color"'))tags+='<meta name="theme-color" content="#0017c1">';
    return html.replace('</head>',tags+'</head>');
  }}],root:'web',envDir:process.cwd(),build:{outDir:'../dist',emptyOutDir:true,minify:false,rollupOptions:{input:{monitor:'web/index.html',about:'web/about/index.html',api:'web/api-docs/index.html',participate:'web/participate/index.html',account:'web/account/index.html',newStation:'web/account/stations/new/index.html'}}},server:{proxy:{'/v1/':{target,ws:true,changeOrigin:cloud},'/healthz':{target,changeOrigin:cloud},'/metrics':{target,changeOrigin:cloud},'/api/':{target,headers,changeOrigin:cloud},'/ws':{target:target.replace(/^http/,'ws'),ws:true,headers,changeOrigin:cloud}}}};
});
