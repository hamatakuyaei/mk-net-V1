import {loadSession} from '../session.js';
import '../navigation.js';
import '../document.css';
import './style.css';
import {accountFetch} from '../account/api.js';
const $=id=>document.getElementById(id);let challengeId;
loadSession().then(r=>{if(r.user)location.replace('/account/');}).catch(()=>{});
$('email-form').onsubmit=async e=>{
  e.preventDefault();$('login-status').textContent='';$('send-code').disabled=true;$('send-code').textContent='送信しています…';
  try{
    const email=$('email').value.trim();
    const r=await accountFetch('auth/start',{method:'POST',body:{email,consent:$('email-consent').checked}});
    challengeId=r.challengeId;$('email-form').hidden=true;$('code-form').hidden=false;
    $('login-heading').textContent='確認コードを入力';$('login-intro').hidden=true;
    $('sent-to').textContent=email+' に確認コードを送信しました。';$('login-code').focus();
  }catch(e){$('login-status').textContent=e.message;}
  finally{$('send-code').disabled=false;$('send-code').textContent='確認コードを送信する';}
};
$('code-form').onsubmit=async e=>{
  e.preventDefault();$('login-status').textContent='';$('verify-code').disabled=true;$('verify-code').textContent='確認しています…';
  try{await accountFetch('auth/verify',{method:'POST',body:{challengeId,code:$('login-code').value.trim()}});location.replace('/account/');}
  catch(e){$('login-status').textContent=e.message;}
  finally{$('verify-code').disabled=false;$('verify-code').textContent='確認してログイン';}
};
$('change-email').onclick=()=>{
  $('email-form').hidden=false;$('code-form').hidden=true;$('login-code').value='';$('login-status').textContent='';
  $('login-heading').textContent='ログイン';$('login-intro').hidden=false;$('email').focus();
};
