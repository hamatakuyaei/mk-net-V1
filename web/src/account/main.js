import {loadSession} from '../session.js';
import '../navigation.js';
import '../document.css';
import './style.css';
import {accountFetch} from './api.js';
import {realtimeBase} from '../endpoints.js';
const $=id=>document.getElementById(id),form=$('station-form');
const creating=document.body.dataset.accountPage==='new';
let stations=[],editing=null,credential=null,busy=false;
const field=name=>form.elements.namedItem(name);
function status(message){$('account-status').textContent=message;}
function synced(result,message){status(result.synced===false?message+' ただし自鯖への反映を確認できません。非公開・削除・キー変更も反映待ちの可能性があります。しばらく待って再度保存するか、運営者へ連絡してください。':message);}
async function run(work){if(busy)return;busy=true;try{await work();}catch(e){status(e.message);}finally{busy=false;}}
function closeKey(){credential=null;$('station-token').value='';$('key-id').value='';$('key-box').hidden=true;}
function showKey(station,token){
  credential={stationId:station.id,token,baseUrl:realtimeBase,station};$('key-id').value=station.id;$('station-token').value=token;$('device-endpoint').textContent=realtimeBase+'/api/v1/';$('key-box').hidden=false;$('key-heading').focus();
}
function edit(station=null){
  editing=station?.id||null;form.reset();$('form-status').textContent='';
  $('editor-heading').textContent=station?'地震計の編集・公開設定':'新しい地震計を登録';
  $('save-station').textContent=station?'変更・公開設定を保存':'非公開の下書きとして登録';
  $('publication-fields').hidden=!station;
  for(const key of ['name','latitude','longitude','locationLabel','groundAmplification','groundAmplificationSource','installation','notes'])field(key).value=station?.[key]??'';
  field('sampleRate').value=station?.sampleRate??120;
  for(const key of ['model','rangeG','resolutionBits','noiseDensityUgSqrtHz','accuracyMg','specificationNote'])field(key).value=station?.sensor?.[key]??(key==='rangeG'?2:'');
  field('demo').checked=station?.demo===true;field('isPublic').checked=stations.find(s=>s.station.id===editing)?.isPublic===true;field('consent').checked=false;
  $('station-editor').hidden=false;$('editor-heading').focus();
}
function button(label,action,secondary=true){const b=document.createElement('button');b.type='button';b.className='document-button'+(secondary?' secondary-button':'');b.textContent=label;b.onclick=action;return b;}
function confirmAction(title,description,action){
  $('confirm-title').textContent=title;$('confirm-description').textContent=description;
  $('confirm-accept').textContent=title;$('confirm-accept').onclick=()=>{$('confirm-dialog').close();void run(action);};$('confirm-dialog').showModal();$('confirm-cancel').focus();
}
function render(){
  if(creating)return;
  $('station-list').replaceChildren();
  if(!stations.length){const box=document.createElement('p');box.className='empty-state';box.textContent='登録した地震計はまだありません。「新しい地震計を登録」から最初の1台を追加してください。';$('station-list').append(box);}
  for(const row of stations){
    const s=row.station,card=document.createElement('article');card.className='station-card';
    const badge=document.createElement('span');badge.className='publication-badge'+(row.isPublic?' public':'');badge.textContent=row.isPublic?'公開中':'下書き・非公開';
    const title=document.createElement('h3');title.textContent=s.name;
    const id=document.createElement('small');id.textContent=s.id;
    const location=document.createElement('p');location.textContent=`${s.locationLabel||'地点'} · 緯度 ${s.latitude} / 経度 ${s.longitude}`;
    const sensor=document.createElement('p');sensor.textContent=`${s.sensor.model} · ${s.sampleRate} Hz · ±${s.sensor.rangeG} g`;
    const controls=document.createElement('div');controls.className='button-row';
    controls.append(button('編集・公開設定',()=>edit(s)));
    controls.append(button('投稿キーを再発行',()=>confirmAction('投稿キーを再発行',`${s.name} の現在の投稿キーは無効になります。送信機器にも新しいキーを設定する必要があります。`,async()=>{const r=await accountFetch(`account/stations/${s.id}/key`,{method:'POST'});showKey(s,r.token);synced(r,'新しい投稿キーを発行しました。送信機器の設定を変更してください。');})));
    controls.append(button('削除',()=>confirmAction('地震計を削除',`${s.name} を管理一覧・公開観測網から削除します。投稿キーも無効になり、この画面から復元できません。`,async()=>{const r=await accountFetch(`account/stations/${s.id}`,{method:'DELETE'});if(editing===s.id)$('station-editor').hidden=true;if(credential?.stationId===s.id)closeKey();await load();synced(r,'地震計を削除しました。');})));
    if(row.isPublic){const a=document.createElement('a');a.href='/?station='+encodeURIComponent(s.id);a.textContent='観測画面で見る';controls.append(a);}
    card.append(badge,title,id,location,sensor,controls);$('station-list').append(card);
  }
  $('new-station').disabled=stations.length>=20;
}
async function load(){const r=await accountFetch('account/stations');stations=r.stations;render();}
function payload(){
  const n=name=>field(name).value===''?null:Number(field(name).value),text=name=>field(name).value.trim();
  return {name:text('name'),locationLabel:text('locationLabel'),latitude:n('latitude'),longitude:n('longitude'),groundAmplification:n('groundAmplification'),groundAmplificationSource:text('groundAmplificationSource'),sampleRate:n('sampleRate'),sensor:{model:text('model'),rangeG:n('rangeG'),resolutionBits:n('resolutionBits'),noiseDensityUgSqrtHz:n('noiseDensityUgSqrtHz'),accuracyMg:n('accuracyMg'),specificationNote:text('specificationNote')},installation:text('installation'),notes:text('notes'),demo:field('demo').checked,isPublic:field('isPublic').checked,consent:field('consent').checked};
}
form.onsubmit=async event=>{
  event.preventDefault();if(busy)return;
  const data=payload();if(editing&&data.isPublic&&!data.consent){$('form-status').textContent='公開される情報を確認し、確認欄にチェックしてください。';field('consent').focus();return;}
  busy=true;$('save-station').disabled=true;$('form-status').textContent='保存しています。';
  try{
    const r=await accountFetch(editing?`account/stations/${editing}`:'account/stations',{method:editing?'PUT':'POST',body:data});
    $('station-editor').hidden=true;await load();synced(r,editing?'地震計の情報と公開設定を保存しました。':'地震計を非公開の下書きとして登録しました。内容を確認してから公開してください。');
    if(r.token)showKey(r.station,r.token);else $('list-heading').scrollIntoView({block:'start'});
  }catch(e){$('form-status').textContent=e.message;}finally{busy=false;$('save-station').disabled=false;}
};
if($('new-station'))$('new-station').onclick=()=>{location.assign('/account/stations/new/');};
$('cancel-editor').onclick=()=>{if(creating)location.assign('/account/');else $('station-editor').hidden=true;};
if($('confirm-cancel'))$('confirm-cancel').onclick=()=>$('confirm-dialog').close();
$('close-key').onclick=()=>{closeKey();if(creating)location.assign('/account/');};
$('download-key').onclick=()=>{if(!credential)return;const u=URL.createObjectURL(new Blob([JSON.stringify(credential,null,2)+'\n'],{type:'application/json'})),a=document.createElement('a');a.href=u;a.download=`mk-net-${credential.stationId}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);};
$('logout').onclick=()=>run(async()=>{await accountFetch('auth/session',{method:'DELETE'});closeKey();location.replace('/participate/');});
async function start(){try{const r=await loadSession();if(!r.user){location.replace('/participate/');return;}$('user-email').textContent=r.user.email;await load();if(creating){if(stations.length>=20){status('地震計の登録上限に達しています。1アカウント20台まで登録できます。');}else edit();}}catch(e){status(e.message);}}
void start();
