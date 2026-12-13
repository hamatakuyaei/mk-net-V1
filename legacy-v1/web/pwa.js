// Shared by the monitor and document pages; imported modules run once per page.
export const swReady='serviceWorker' in navigator&&!import.meta.env.DEV
  ?navigator.serviceWorker.register('/sw.js',{updateViaCache:'none'}).then(()=>navigator.serviceWorker.ready):null;
// Document pages do not have the monitor's push-status element.
swReady?.catch(()=>{});

const install=document.getElementById('install-app');
let installPrompt;
window.addEventListener('beforeinstallprompt',event=>{
  if(install){event.preventDefault();installPrompt=event;install.hidden=false;}
});
if(install)install.onclick=async()=>{
  if(!installPrompt)return;
  const prompt=installPrompt;installPrompt=null;install.hidden=true;
  try{await prompt.prompt();await prompt.userChoice;}catch{/* Browser menu remains available. */}
};
window.addEventListener('appinstalled',()=>{installPrompt=null;if(install)install.hidden=true;});

const offline=document.getElementById('offline-notice');
if(offline){
  const update=()=>{offline.hidden=navigator.onLine;};
  window.addEventListener('online',update);window.addEventListener('offline',update);update();
}
