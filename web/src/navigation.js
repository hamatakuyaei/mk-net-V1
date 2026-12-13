import './pwa.js';
import {loadSession} from './session.js';

async function updateAccountLink(refresh=false){
  try{
    const {user}=await loadSession({refresh});
    for(const link of document.querySelectorAll('[data-account-link]')){
      link.textContent=user?'マイページへ':'ログイン';
      link.href=user?'/account/':'/participate/';
    }
  }catch{/* Keep the existing link when the session service is temporarily unavailable. */}
  for(const link of document.querySelectorAll('.document-header nav a')){
    const active=location.pathname===link.pathname||(link.pathname==='/account/'&&location.pathname.startsWith('/account/'));
    if(active)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
  }
}
void updateAccountLink();
// Refresh on return from another tab or the back/forward cache, without polling.
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')void updateAccountLink(true);});
window.addEventListener('pageshow',event=>{if(event.persisted)void updateAccountLink(true);});
