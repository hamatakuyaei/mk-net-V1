// Provider timestamps without a zone are Japan Standard Time.
export function historyUrl(){const url=new URL('https://api.p2pquake.net/v2/history');for(const code of [551,552,554,556])url.searchParams.append('codes',code);url.searchParams.set('limit','20');return url.href;}
export function issuedAt(e){const value=e.issue?.time||e.time;return typeof value==='string'?Date.parse(value.includes('T')?value:value.replace(/\//g,'-').replace(' ','T')+'+09:00'):NaN;}
export function eventKey(e){return e.code===556&&e.issue?.eventId?`556:${e.test?'test':'real'}:${e.issue.eventId}`:e.id||`${e.code}:${e.time}`;}
export function rememberEvent(events,e){
  if(!e||![551,552,554,556].includes(e.code)||typeof e.time!=='string'||!e.id)return false;
  const key=eventKey(e),old=events.get(key);
  if(old?.id===e.id)return false;
  if(old&&e.code===556){const a=Number(old.issue?.serial),b=Number(e.issue?.serial);if(Number.isFinite(a)&&Number.isFinite(b)&&b<a)return false;if(a===b&&(old.cancelled||issuedAt(e)<issuedAt(old)))return false;}
  events.set(key,e);
  if(events.size>40){const oldest=[...events].sort((a,b)=>issuedAt(a[1])-issuedAt(b[1]))[0];events.delete(oldest[0]);}
  return true;
}
export function activeWarnings(events,now=Date.now()){return [...events.values()].filter(e=>e.code===556&&!e.cancelled&&now-issuedAt(e)>=-10000&&now-issuedAt(e)<180000).sort((a,b)=>issuedAt(b)-issuedAt(a));}
const grade={MajorWarning:'大津波警報',Warning:'津波警報',Watch:'津波注意報',Unknown:'津波情報'};
export function eventText(e){
  const drill=e.test||e.issue?.type==='練習';
  if(e.code===556){return {title:`${drill?'【訓練】':''}緊急地震速報（警報）${e.cancelled?'【取消】':''}`,lines:[e.cancelled?'この緊急地震速報は取り消されました。':`震源：${e.earthquake?.hypocenter?.name||'情報なし'}`,`発表：${e.issue?.time||e.time}${e.issue?.serial?` · 第${e.issue.serial}報`:''}`,...(!e.cancelled?[`警報対象地域：${Array.isArray(e.areas)&&e.areas.length?e.areas.filter(a=>a&&typeof a==='object').map(a=>[a.pref,a.name].filter(Boolean).join(' ')).join('、'):'情報なし'}`]:[])]};}
  if(e.code===554)return {title:'緊急地震速報の発表検出',lines:[`発表検出：${e.time}`,'警報本文・対象地域はこの情報に含まれません。']};
  return {title:`${drill?'【訓練】':''}津波情報${e.cancelled?'【解除】':''}`,lines:[e.cancelled?'津波警報・注意報は解除されました。':'津波の詳細と最新状況は気象庁で確認してください。',`発表：${e.issue?.time||e.time}`,...(!e.cancelled&&Array.isArray(e.areas)?e.areas.filter(a=>a&&typeof a==='object').map(a=>`${grade[a.grade]||'津波情報'}：${a.name||'地域不明'}${a.maxHeight?.description?` / 予想高さ ${a.maxHeight.description}`:''}${a.firstHeight?.condition?` / ${a.firstHeight.condition}`:a.firstHeight?.arrivalTime?` / 第1波予想 ${a.firstHeight.arrivalTime}`:''}`):[])]};
}
