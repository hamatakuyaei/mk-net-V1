import {accountFetch} from './account/api.js';
let pending;
export function loadSession({refresh=false}={}){
  if(!pending||refresh)pending=accountFetch('auth/session');
  return pending;
}
